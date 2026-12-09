-- Login pelo Supabase Auth, etapa 1 (aditiva): perfis por usuário e regras para quem entra com
-- login. A chave pública (anon) continua funcionando como antes, pelas políticas "transicao_anon"
-- (e a allow_anon da app_data), até a virada: depois que todos tiverem acesso novo, a migração da
-- virada apaga essas políticas e tira os grants do anon.
--
-- Papéis (iguais aos da tela): GABRIEL grava tudo; ADMIN também; GERENCIA e SELLER só leem pedidos,
-- notas e entradas. O estado compartilhado (app_data: solicitações, avisos, histórico...) todos
-- os perfis ativos leem e gravam, como hoje.

create table if not exists public.perfis (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text not null unique,
  usuario text unique,
  nome text not null,
  papel text not null default 'SELLER' check (papel in ('GABRIEL', 'ADMIN', 'GERENCIA', 'SELLER')),
  ativo boolean not null default true,
  trocar_senha boolean not null default true,
  whatsapp text,
  criado_em timestamptz not null default now()
);
alter table public.perfis enable row level security;
revoke all on table public.perfis from anon, authenticated;
grant select on table public.perfis to authenticated;

-- Papel de quem está logado (null: sem perfil ou inativo). security definer: lê perfis sem RLS.
create or replace function public.meu_papel() returns text
  language sql stable security definer set search_path = public
as $$ select papel from public.perfis where user_id = auth.uid() and ativo $$;
revoke all on function public.meu_papel() from public, anon;
grant execute on function public.meu_papel() to authenticated;

create or replace function public.pode_gravar() returns boolean
  language sql stable security definer set search_path = public
as $$ select coalesce(public.meu_papel() in ('GABRIEL', 'ADMIN'), false) $$;
revoke all on function public.pode_gravar() from public, anon;
grant execute on function public.pode_gravar() to authenticated;

-- Depois do primeiro acesso: a pessoa trocou a senha temporária pela dela.
create or replace function public.senha_trocada() returns void
  language sql security definer set search_path = public
as $$ update public.perfis set trocar_senha = false where user_id = auth.uid() $$;
revoke all on function public.senha_trocada() from public, anon;
grant execute on function public.senha_trocada() to authenticated;

drop policy if exists perfis_leitura on public.perfis;
create policy perfis_leitura on public.perfis for select to authenticated
  using (user_id = auth.uid() or public.meu_papel() = 'GABRIEL');

-- Tabelas de dados: RLS ligado em todas.
alter table public.pedidos enable row level security;
alter table public.pedido_itens enable row level security;
alter table public.notas_fiscais enable row level security;
alter table public.nf_itens enable row level security;
alter table public.nf_pagamentos enable row level security;
alter table public.vinculo_log enable row level security;
alter table public.gmail_processed enable row level security;

do $$
declare t text;
begin
  foreach t in array array['pedidos','pedido_itens','notas_fiscais','nf_itens','nf_pagamentos','vinculo_log','gmail_processed'] loop
    -- Transição: a chave pública continua como antes (sai na virada).
    execute format('drop policy if exists transicao_anon on public.%I', t);
    execute format('create policy transicao_anon on public.%I for all to anon using (true) with check (true)', t);
    -- Com login: todos os perfis ativos leem; GABRIEL e ADMIN gravam.
    execute format('drop policy if exists login_leitura on public.%I', t);
    execute format('create policy login_leitura on public.%I for select to authenticated using (public.meu_papel() is not null)', t);
    execute format('drop policy if exists login_grava on public.%I', t);
    execute format('create policy login_grava on public.%I for insert to authenticated with check (public.pode_gravar())', t);
    execute format('drop policy if exists login_altera on public.%I', t);
    execute format('create policy login_altera on public.%I for update to authenticated using (public.pode_gravar()) with check (public.pode_gravar())', t);
  end loop;
end $$;
-- Apagar: só pedidos e itens de pedido (a tela só apaga esses).
drop policy if exists login_apaga on public.pedidos;
create policy login_apaga on public.pedidos for delete to authenticated using (public.pode_gravar());
drop policy if exists login_apaga on public.pedido_itens;
create policy login_apaga on public.pedido_itens for delete to authenticated using (public.pode_gravar());

-- Entradas do ERP: com login, todos os perfis ativos leem (só a função grava).
drop policy if exists login_leitura on public.erp_entradas;
create policy login_leitura on public.erp_entradas for select to authenticated using (public.meu_papel() is not null);
drop policy if exists login_leitura on public.erp_entradas_meta;
create policy login_leitura on public.erp_entradas_meta for select to authenticated using (public.meu_papel() is not null);

-- Estado compartilhado: todos os perfis ativos leem e gravam, como hoje.
drop policy if exists login_tudo on public.app_data;
create policy login_tudo on public.app_data for all to authenticated
  using (public.meu_papel() is not null) with check (public.meu_papel() is not null);
