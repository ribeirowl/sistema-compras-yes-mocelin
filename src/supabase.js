import { createClient } from '@supabase/supabase-js'
import {
  HISTORY_KEY, REQUESTS_KEY, AVAIL_MAP_KEY, RAW_ITEMS_KEY, PRICE_MAP_KEY,
  DISC_MAP_KEY, OVERRIDES_KEY, DATA_DATE_KEY, LOGO_KEY, ORDERS_KEY, USERS_KEY,
  NOTIFS_KEY, TRANSFERS_KEY, FAT_RECEBIDOS_KEY, SUBS_KEY, SYNC_KEYS, normCnpj, toCents,
} from './constants.js'

export const SUPABASE_URL = 'https://addqjohxtqypmtksbrrb.supabase.co'
export const SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFkZHFqb2h4dHF5cG10a3NicnJiIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzYxNDQ5MTIsImV4cCI6MjA5MTcyMDkxMn0.NLynQVmItk35-MeqtQdbDxtxwG11Hbe1k5LPxoKRTxo'
export const sb = createClient(SUPABASE_URL, SUPABASE_KEY)

// Busca TODOS os registros de uma consulta, paginando para contornar o
// teto de 1000 linhas do PostgREST/Supabase. makeQuery deve retornar um
// query builder já com filtros e .order aplicados (sem .range).
export async function sbFetchAll(makeQuery, page = 1000) {
  const out = []
  for (let from = 0; ; from += page) {
    const { data, error } = await makeQuery().range(from, from + page - 1)
    if (error) { console.warn('[sbFetchAll] erro:', error); break }
    if (!data || data.length === 0) break
    out.push(...data)
    if (data.length < page) break
  }
  return out
}

export async function dbPull() {
  try {
    const { data, error } = await sb.from('app_data').select('key,value').in('key', SYNC_KEYS)
    if (error) throw error
    const fetched = new Set((data||[]).map(r => r.key))
    ;(data||[]).forEach(({ key, value }) => { if (value != null) localStorage.setItem(key, value) })
    for (const key of SYNC_KEYS) {
      if (fetched.has(key)) continue
      const local = localStorage.getItem(key)
      if (!local) continue
      const { error: me } = await sb.from('app_data')
        .upsert({ key, value: local, updated_at: new Date().toISOString() })
      if (me) console.warn('[Supabase] migrate failed:', key, me)
      else console.log('[Supabase] migrated:', key, `(${(local.length/1024).toFixed(1)}KB)`)
    }
    return true
  } catch(e) { console.warn('[Supabase] pull failed:', e); return false }
}

// dbPush with 3-attempt retry — Supabase is the source of truth
export async function dbPush(key, strValue) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const { error } = await sb.from('app_data')
      .upsert({ key, value: strValue, updated_at: new Date().toISOString() })
    if (!error) return true
    if (attempt < 3) await new Promise(r => setTimeout(r, attempt * 800))
    else {
      console.warn('[Supabase] push failed after 3 attempts:', key, error)
      // Avisa a interface: sem isso a tela mostrava "Salvo" mesmo quando o servidor recusava
      try { window.dispatchEvent(new CustomEvent('sc-sync-error', { detail: { key, message: error?.message || String(error) } })) } catch {}
      return false
    }
  }
  return true
}

// dbSync: write to localStorage cache immediately, then persist to Supabase
// Large blobs (rawItems, priceMap, discMap) skip localStorage to avoid 5MB limit
const LARGE_KEYS = new Set([RAW_ITEMS_KEY, PRICE_MAP_KEY, DISC_MAP_KEY])

function dbSync(key, strValue) {
  if (!LARGE_KEYS.has(key)) {
    try { localStorage.setItem(key, strValue) } catch(e) { console.warn('[localStorage] write failed:', key, e) }
  }
  dbPush(key, strValue)
}

// dbRefresh: re-fetch shared state from Supabase and update React state
// Returns an object with updated values for keys that changed
export async function dbRefresh(keys) {
  try {
    const { data, error } = await sb.from('app_data').select('key,value').in('key', keys)
    if (error) throw error
    const result = {}
    ;(data||[]).forEach(({ key, value }) => {
      if (value == null) return
      const cached = localStorage.getItem(key)
      if (cached !== value) {
        localStorage.setItem(key, value)
        result[key] = value
      }
    })
    return result
  } catch(e) { console.warn('[Supabase] refresh failed:', e); return {} }
}

// ─── Storage helpers ─────────────────────────────────────
// Reads: localStorage first (fast startup), falls back to empty default
// Writes: localStorage cache + Supabase (via dbSync)

export const getHistory   = () => { try { return JSON.parse(localStorage.getItem(HISTORY_KEY)||'[]')  } catch { return [] } }
export const saveHistory  = v  => { const s=JSON.stringify(v); dbSync(HISTORY_KEY, s) }
export const getRequests  = () => { try { return JSON.parse(localStorage.getItem(REQUESTS_KEY)||'[]') } catch { return [] } }
export const saveRequests = v  => { const s=JSON.stringify(v); dbSync(REQUESTS_KEY, s) }
export const getTransfers  = () => { try { return JSON.parse(localStorage.getItem(TRANSFERS_KEY)||'[]') } catch { return [] } }
export const saveTransfers = v  => { const s=JSON.stringify(v); dbSync(TRANSFERS_KEY, s) }

// Large blobs: read from localStorage cache (populated by dbPull), write to Supabase only
export const getRawItems  = () => { try { return JSON.parse(localStorage.getItem(RAW_ITEMS_KEY)||'[]') } catch { return [] } }
export const saveRawItems = v  => { dbSync(RAW_ITEMS_KEY, JSON.stringify(v)) }
export const getPriceMap  = () => { try { return new Map(JSON.parse(localStorage.getItem(PRICE_MAP_KEY)||'[]')) } catch { return new Map() } }
export const savePriceMap = (map, ri) => { const codes=new Set((ri||[]).map(i=>i.code)); dbSync(PRICE_MAP_KEY, JSON.stringify([...map.entries()].filter(([k])=>codes.has(k)))) }
// Full price map (not filtered by rawItems) — stored only in localStorage, used for Carteira price lookups
const FULL_PRICE_KEY = 'sc_price_full'
export const getFullPriceMap  = () => { try { return new Map(JSON.parse(localStorage.getItem(FULL_PRICE_KEY)||'[]')) } catch { return new Map() } }
export const saveFullPriceMap = (map) => {
  const s = JSON.stringify([...map.entries()])
  try { localStorage.setItem(FULL_PRICE_KEY, s) } catch(e) { console.warn('[localStorage] saveFullPriceMap failed:', e) }
  dbPush(FULL_PRICE_KEY, s)
}
export const getDiscMap   = () => { try { return new Map(JSON.parse(localStorage.getItem(DISC_MAP_KEY)||'[]')) } catch { return new Map() } }
export const saveDiscMap  = v  => { dbSync(DISC_MAP_KEY, JSON.stringify([...v.entries()])) }

export const getOverrides = () => { try { return JSON.parse(localStorage.getItem(OVERRIDES_KEY)||'{}') } catch { return {} } }
export const saveOverrides= v  => { const s=JSON.stringify(v); dbSync(OVERRIDES_KEY, s) }
export const getDataDate  = () => localStorage.getItem(DATA_DATE_KEY)||null
export const saveDataDate = v  => { localStorage.setItem(DATA_DATE_KEY, v); dbPush(DATA_DATE_KEY, v) }
export const getAvailMap  = () => { try { return new Map(JSON.parse(localStorage.getItem(AVAIL_MAP_KEY)||'[]')) } catch { return new Map() } }
export const saveAvailMap = v  => { dbSync(AVAIL_MAP_KEY, JSON.stringify([...v.entries()])) }
export const getOrders    = () => { try { return JSON.parse(localStorage.getItem(ORDERS_KEY)||'[]') } catch { return [] } }
export const saveOrders   = v  => { const s=JSON.stringify(v); dbSync(ORDERS_KEY, s) }
export const getFatRecebidos  = () => { try { return JSON.parse(localStorage.getItem(FAT_RECEBIDOS_KEY)||'{}') } catch { return {} } }
export const saveFatRecebidos = v  => { const s=JSON.stringify(v); dbSync(FAT_RECEBIDOS_KEY, s) }
export const getSubs      = () => { try { return JSON.parse(localStorage.getItem(SUBS_KEY)||'{}') } catch { return {} } }
export const saveSubs     = v  => { const s=JSON.stringify(v); dbSync(SUBS_KEY, s) }
export const getUsers     = () => { try { return JSON.parse(localStorage.getItem(USERS_KEY)||'[]') } catch { return [] } }
export const saveUsers    = v  => { const s=JSON.stringify(v); dbSync(USERS_KEY, s) }
// Busca a lista de usuários mais recente direto do servidor (login não depende do cache da página).
// Retorna null se o servidor não responder — aí o login usa a lista local como fallback.
export async function fetchLiveUsers() {
  try {
    const { data, error } = await sb.from('app_data').select('value').eq('key', USERS_KEY).maybeSingle()
    if (error || !data?.value) return null
    const arr = JSON.parse(data.value)
    if (!Array.isArray(arr)) return null
    try { localStorage.setItem(USERS_KEY, data.value) } catch {}
    return arr
  } catch { return null }
}
export const getNotifs    = () => { try { return JSON.parse(localStorage.getItem(NOTIFS_KEY)||'[]') } catch { return [] } }
export const saveNotifs   = v  => { const s=JSON.stringify(v); dbSync(NOTIFS_KEY, s) }

// ─── Preferências de coluna por usuário ───────────────────
// Um blob por usuário cobrindo todas as planilhas: { [tableId]: {order,hidden,widths,density} }
const colPrefsKey = user =>
  `sc_colprefs__${String(user||'default').toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g,'_')}`

export async function dbGetColPrefs(user) {
  const key = colPrefsKey(user)
  try {
    const { data, error } = await sb.from('app_data').select('value').eq('key', key).maybeSingle()
    if (error) throw error
    if (data?.value) { try { localStorage.setItem(key, data.value) } catch {} ; return JSON.parse(data.value) }
  } catch(e) { console.warn('[colprefs] load failed:', e) }
  try { return JSON.parse(localStorage.getItem(key)||'{}') } catch { return {} }
}

export function saveColPrefs(user, prefs) {
  const key = colPrefsKey(user)
  const s = JSON.stringify(prefs||{})
  try { localStorage.setItem(key, s) } catch(e) { console.warn('[colprefs] cache failed:', e) }
  dbPush(key, s)
}

// ─── Pedidos (CRUD) ───────────────────────────────────────
export async function dbLoadPedidos(lojaCnpj) {
  const rows = await sbFetchAll(() => {
    let q = sb.from('pedidos')
      .select('*, pedido_itens(*), notas_fiscais(id,numero,data_emissao,valor_total_centavos,status_vinculo)')
      .order('id',{ascending:true})
    if (lojaCnpj) q = q.eq('loja_cnpj', lojaCnpj)
    return q
  })
  return rows.sort((a,b)=>String(b.created_at||'').localeCompare(String(a.created_at||'')))
}

export async function dbSavePedido(form, itens, editId) {
  const cnpjRaw = normCnpj(form.loja_cnpj)
  if (!cnpjRaw) throw new Error('Selecione a loja')
  if (!form.numero?.trim()) throw new Error('Número do pedido obrigatório')
  if (!itens.length || !itens.some(i=>i.descricao?.trim())) throw new Error('Adicione ao menos 1 item')

  const pedidoRow = {
    numero:          form.numero.trim(),
    data_pedido:     form.data_pedido || new Date().toISOString().slice(0,10),
    loja_cnpj:       cnpjRaw,
    fornecedor:      form.fornecedor?.trim() || '',
    status:          form.status || 'aguardando',
    previsao_entrega:form.previsao_entrega || null,
    observacoes:     form.observacoes?.trim() || '',
    created_by:      form.created_by || '',
  }

  let pedidoId = editId
  if (editId) {
    const { error } = await sb.from('pedidos').update(pedidoRow).eq('id', editId)
    if (error) throw error
  } else {
    const { data, error } = await sb.from('pedidos').insert(pedidoRow).select('id').maybeSingle()
    if (error) throw error
    pedidoId = data.id
  }

  await sb.from('pedido_itens').delete().eq('pedido_id', pedidoId)
  const itensFiltrados = itens.filter(i => i.descricao?.trim())
  if (itensFiltrados.length) {
    await sb.from('pedido_itens').insert(itensFiltrados.map(i => ({
      pedido_id: pedidoId,
      codigo:    i.codigo?.trim() || '',
      descricao: i.descricao.trim(),
      quantidade:     parseFloat(i.quantidade)  || 0,
      valor_unit_centavos: toCents(i.valor_unit || 0),
    })))
  }
  return pedidoId
}

export async function dbDeletePedido(id) {
  await sb.from('pedidos').delete().eq('id', id)
}

// ─── Notas Fiscais (leitura) ──────────────────────────────
export async function dbLoadNotas(lojaCnpj, statusVinculo) {
  const since = new Date(); since.setDate(since.getDate() - 90)
  const sinceIso = since.toISOString().slice(0,10)
  const rows = await sbFetchAll(() => {
    let q = sb.from('notas_fiscais')
      .select('*, nf_itens(*), nf_pagamentos(*), pedidos(numero,fornecedor,status)')
      .gte('data_emissao', sinceIso)
      .order('id',{ascending:true})
    if (lojaCnpj)      q = q.eq('loja_cnpj', lojaCnpj)
    if (statusVinculo)  q = q.eq('status_vinculo', statusVinculo)
    return q
  })
  return rows.sort((a,b)=>String(b.data_emissao||'').localeCompare(String(a.data_emissao||'')))
}

export async function dbVincularManual(nfId, pedidoId) {
  const { data: nf } = await sb.from('notas_fiscais').select('data_emissao,emit_cnpj,emit_uf').eq('id',nfId).maybeSingle()
  // Import here to avoid circular dependency issues at module load time
  const { calcPrevisaoChegada, detectarUF } = await import('./nf-logic.js')
  const previsao = nf ? calcPrevisaoChegada(nf.data_emissao, detectarUF(nf.emit_cnpj, nf.emit_uf)) : null
  await sb.from('notas_fiscais').update({
    pedido_id: pedidoId, status_vinculo:'vinculado', vinculo_motivo:'Vínculo manual',
    acao_necessaria: '', previsao_chegada: previsao,
  }).eq('id', nfId)
  await sb.from('pedidos').update({ status:'faturado', previsao_entrega: previsao, updated_at:new Date().toISOString() })
    .eq('id', pedidoId)
  await sb.from('vinculo_log').insert({ nf_id:nfId, pedido_id:pedidoId, evento:'confirmado', detalhe:'Vínculo manual pelo usuário' })
}

// ── Login pelo Supabase Auth (e-mail da empresa) ──
// Convive com o login antigo (usuário e senha da lista sc_users) até a virada. O papel vem da
// tabela perfis, protegida por RLS: quem não tem perfil ativo não vê nada no banco.

/** Perfil de quem está logado no Auth, ou null (sem sessão, sem perfil ou inativo). */
export async function perfilAtual() {
  const { data: { session } } = await sb.auth.getSession()
  if (!session) return null
  const { data, error } = await sb.from('perfis')
    .select('user_id, email, usuario, nome, papel, ativo, trocar_senha')
    .eq('user_id', session.user.id).maybeSingle()
  if (error || !data || !data.ativo) return null
  return data
}

/** Entra com e-mail e senha. Devolve o perfil ou lança um erro com mensagem para a tela. */
export async function entrarComEmail(email, senha) {
  const { error } = await sb.auth.signInWithPassword({ email: email.trim().toLowerCase(), password: senha })
  if (error) throw new Error(/invalid/i.test(error.message) ? 'E-mail ou senha inválidos' : 'Não foi possível entrar agora. Tente de novo.')
  const perfil = await perfilAtual()
  if (!perfil) { await sb.auth.signOut(); throw new Error('Este acesso está desativado ou ainda não foi liberado. Fale com o Gabriel.') }
  return perfil
}

/** Primeiro acesso: troca a senha temporária pela da pessoa. */
export async function definirSenha(nova) {
  const { error } = await sb.auth.updateUser({ password: nova })
  if (error) throw new Error(/should be different/i.test(error.message) ? 'A senha nova precisa ser diferente da temporária.' : error.message)
  await sb.rpc('senha_trocada')
}

export async function sairDoAuth() { try { await sb.auth.signOut() } catch {} }

/** Administração dos acessos (só o papel GABRIEL; a função confere no servidor). */
export async function adminUsuarios(acao, dados = {}) {
  const { data, error } = await sb.functions.invoke('admin-usuarios', { body: { acao, ...dados } })
  if (error) {
    let msg = error.message
    try { msg = (await error.context.json()).erro || msg } catch {}
    throw new Error(msg)
  }
  if (data?.erro) throw new Error(data.erro)
  return data
}
