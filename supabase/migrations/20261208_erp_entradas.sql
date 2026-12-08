-- Entradas de mercadoria do ERP (integração da Central de Automações, servidor 210).
-- O arquivo entradas_mercadoria.json é um retrato dos últimos 30 dias de data de entrada,
-- regravado de hora em hora. Um script no próprio 210 (conta compras.fb) lê o arquivo e
-- chama sync_entradas_erp(segredo, arquivo). Só essa função grava; o app só lê.
--
-- Uso no sistema de compras: saber se uma NF faturada pela Intelbras já deu entrada no ERP
-- (por número da nota + raiz do CNPJ do emitente + loja), em vez de adivinhar pela subida
-- de estoque ou pela "DT Ult Compra".
-- Razão social do fornecedor não é guardada (não precisa; a tabela é lida com a chave pública).

create table if not exists erp_entradas (
  id               bigint primary key,          -- notas[].id (chave interna do ERP)
  empresa_id       int not null,                -- 1 FB, 2 DV, 3 Toledo
  nota             text not null,
  serie            text,
  natureza_id      int,
  data_entrada     date not null,
  fornecedor_cnpj  text,
  itens            jsonb not null default '[]', -- [{codigo, quantidade}]
  cancelada        boolean not null default false,
  atualizado_em    timestamptz not null default now()
);
create index if not exists erp_entradas_nota_idx on erp_entradas (ltrim(nota, '0'));
create index if not exists erp_entradas_data_idx on erp_entradas (data_entrada);

-- Situação da integração (uma linha): última geração do arquivo e desde quando há cobertura.
create table if not exists erp_entradas_meta (
  id                 int primary key default 1 check (id = 1),
  gerado_em          timestamptz,
  periodo_de         date,
  periodo_ate        date,
  cobertura_desde    date,       -- menor periodo_de já sincronizado: antes disso, ausência não prova nada
  total_notas        int,
  notas_com_erro     jsonb,
  sincronizado_em    timestamptz
);

-- Segredo do script de sincronização (sem política: anon não lê)
create table if not exists integracao_segredos (
  nome    text primary key,
  segredo text not null
);

alter table erp_entradas        enable row level security;
alter table erp_entradas_meta   enable row level security;
alter table integracao_segredos enable row level security;
drop policy if exists erp_entradas_leitura on erp_entradas;
create policy erp_entradas_leitura on erp_entradas for select to anon using (true);
drop policy if exists erp_entradas_meta_leitura on erp_entradas_meta;
create policy erp_entradas_meta_leitura on erp_entradas_meta for select to anon using (true);

-- Importação conforme o documento da integração:
-- upsert por id; itens substituídos; nota do período que não veio = cancelada
-- (exceto notas_com_erro); notas antes de periodo.de ficam como estão.
create or replace function sync_entradas_erp(p_segredo text, p_arquivo jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_de  date := (p_arquivo->'periodo'->>'de')::date;
  v_ate date := (p_arquivo->'periodo'->>'ate')::date;
  v_erro bigint[] := coalesce(array(select jsonb_array_elements_text(coalesce(p_arquivo->'notas_com_erro','[]'::jsonb))::bigint), '{}');
  v_ids  bigint[];
  v_up int; v_canc int;
begin
  if not exists (select 1 from integracao_segredos where nome = 'entradas_erp' and segredo = p_segredo) then
    raise exception 'segredo invalido' using errcode = '28000';
  end if;
  if coalesce((p_arquivo->>'layout')::int, 0) <> 1 then
    raise exception 'layout % nao suportado', p_arquivo->>'layout';
  end if;
  if v_de is null or v_ate is null then
    raise exception 'periodo ausente';
  end if;

  insert into erp_entradas (id, empresa_id, nota, serie, natureza_id, data_entrada, fornecedor_cnpj, itens, cancelada, atualizado_em)
  select (n->>'id')::bigint, (n->>'empresa_id')::int, n->>'nota', n->>'serie', (n->>'natureza_id')::int,
         (n->>'data_entrada')::date, n->'fornecedor'->>'cnpj',
         coalesce((select jsonb_agg(jsonb_build_object('codigo', i->>'codigo', 'quantidade', (i->>'quantidade')::numeric))
                   from jsonb_array_elements(coalesce(n->'itens','[]'::jsonb)) i), '[]'::jsonb),
         false, now()
  from jsonb_array_elements(coalesce(p_arquivo->'notas','[]'::jsonb)) n
  on conflict (id) do update set
    empresa_id = excluded.empresa_id, nota = excluded.nota, serie = excluded.serie,
    natureza_id = excluded.natureza_id, data_entrada = excluded.data_entrada,
    fornecedor_cnpj = excluded.fornecedor_cnpj, itens = excluded.itens,
    cancelada = false, atualizado_em = now();
  get diagnostics v_up = row_count;

  v_ids := array(select (n->>'id')::bigint from jsonb_array_elements(coalesce(p_arquivo->'notas','[]'::jsonb)) n);
  update erp_entradas set cancelada = true, atualizado_em = now()
   where data_entrada between v_de and v_ate
     and not cancelada
     and id <> all (v_ids)
     and id <> all (v_erro);
  get diagnostics v_canc = row_count;

  insert into erp_entradas_meta (id, gerado_em, periodo_de, periodo_ate, cobertura_desde, total_notas, notas_com_erro, sincronizado_em)
  values (1, (p_arquivo->>'gerado_em')::timestamp at time zone 'America/Sao_Paulo', v_de, v_ate, v_de,
          (p_arquivo->>'total_notas')::int, coalesce(p_arquivo->'notas_com_erro','[]'::jsonb), now())
  on conflict (id) do update set
    gerado_em = excluded.gerado_em, periodo_de = excluded.periodo_de, periodo_ate = excluded.periodo_ate,
    cobertura_desde = least(erp_entradas_meta.cobertura_desde, excluded.cobertura_desde),
    total_notas = excluded.total_notas, notas_com_erro = excluded.notas_com_erro, sincronizado_em = now();

  return jsonb_build_object('gravadas', v_up, 'canceladas', v_canc, 'periodo', jsonb_build_array(v_de, v_ate));
end $$;

revoke all on function sync_entradas_erp(text, jsonb) from public;
grant execute on function sync_entradas_erp(text, jsonb) to anon;

-- O segredo é inserido fora deste arquivo (o repositório é público):
-- insert into integracao_segredos (nome, segredo) values ('entradas_erp', '<segredo>');
