-- Segurança da chave pública (anon): o que dá para fechar sem quebrar a tela.
-- A tela fala com o banco pela chave anon (sem login do Supabase), então leitura e gravação
-- dela continuam; aqui sai só o que ela nunca usa. O que exige login/servidor fica para depois.

-- 1) sync_entradas_erp: arquivo vazio não cancela o período inteiro, e nota sem id é recusada
--    (com id nulo, o "id <> all(...)" não casaria nada e o cancelamento falharia calado).
create or replace function public.sync_entradas_erp(p_segredo text, p_arquivo jsonb)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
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
  if v_de is null or v_ate is null then raise exception 'periodo ausente'; end if;
  if jsonb_array_length(coalesce(p_arquivo->'notas','[]'::jsonb)) = 0 and coalesce((p_arquivo->>'total_notas')::int, 0) > 0 then
    raise exception 'arquivo sem notas, mas total_notas = %: nada foi alterado', p_arquivo->>'total_notas';
  end if;
  if exists (select 1 from jsonb_array_elements(coalesce(p_arquivo->'notas','[]'::jsonb)) n where n->>'id' is null) then
    raise exception 'nota sem id no arquivo: nada foi alterado';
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
   where data_entrada between v_de and v_ate and not cancelada
     and id <> all (v_ids) and id <> all (v_erro);
  get diagnostics v_canc = row_count;

  insert into erp_entradas_meta (id, gerado_em, periodo_de, periodo_ate, cobertura_desde, total_notas, notas_com_erro, sincronizado_em)
  values (1, (p_arquivo->>'gerado_em')::timestamp at time zone 'America/Sao_Paulo', v_de, v_ate, v_de,
          (p_arquivo->>'total_notas')::int, coalesce(p_arquivo->'notas_com_erro','[]'::jsonb), now())
  on conflict (id) do update set
    gerado_em = excluded.gerado_em, periodo_de = excluded.periodo_de, periodo_ate = excluded.periodo_ate,
    cobertura_desde = least(erp_entradas_meta.cobertura_desde, excluded.cobertura_desde),
    total_notas = excluded.total_notas, notas_com_erro = excluded.notas_com_erro, sincronizado_em = now();

  return jsonb_build_object('gravadas', v_up, 'canceladas', v_canc, 'periodo', jsonb_build_array(v_de, v_ate));
end $function$;

-- 2) Segredos: só a função (que roda como dona) lê.
revoke all on table public.integracao_segredos from anon, authenticated;

-- 3) Entradas do ERP: só a função grava; a tela só lê.
revoke insert, update, delete, truncate on table public.erp_entradas, public.erp_entradas_meta from anon, authenticated;

-- 4) Meta: a tela lê só cobertura_desde e sincronizado_em (src/nf-logic.js).
revoke select on table public.erp_entradas_meta from anon, authenticated;
grant select (cobertura_desde, sincronizado_em) on table public.erp_entradas_meta to anon, authenticated;

-- 5) Tabelas que a tela nunca apaga: a chave pública não apaga nem esvazia mais.
--    (Exclusões em cascata de pedidos continuam: rodam com o dono da tabela.)
revoke delete, truncate on table public.notas_fiscais, public.nf_itens, public.nf_pagamentos,
  public.vinculo_log, public.gmail_processed from anon, authenticated;
revoke truncate on table public.pedidos, public.pedido_itens, public.app_data from anon, authenticated;
