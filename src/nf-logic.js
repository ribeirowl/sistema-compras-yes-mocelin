import { normCnpj, UF_DAYS, DIAS_TOLERANCIA } from './constants.js'
import { sb, sbFetchAll } from './supabase.js'
import { addBizDays, todayStr } from './utils.js'

// Janela em que a NF continua na lista de trânsito: previsão + DIAS_MAX_ATRASO dias úteis.
// A decisão fina (já chegou ou não) é feita em rules.js: depois de previsão + DIAS_TOLERANCIA
// a NF só sai da conta se houve entrada no ERP a partir da data da NF. Antes ela sumia em
// previsão + 3 dias úteis mesmo sem ter chegado, e o item voltava para a sugestão.
export const DIAS_MAX_ATRASO = 15
const isoLocal = d => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`
function emTransito(previsao) {
  if (!previsao) return false
  return todayStr() <= isoLocal(addBizDays(String(previsao).slice(0,10), Math.max(DIAS_TOLERANCIA, DIAS_MAX_ATRASO)))
}

// Cache de pedidos Supabase para status dos vendedores (código__cityGroup → {status, previsao_entrega})
export let _supabasePedidosCodeMap = new Map()
// Ordens faturadas com previsão de entrega futura — descontam da sugestão de compra
// (cada item é uma "ordem" sintética: {code, cityGroup, qty, arrivalDate, source:'faturado', pedido})
export let _supabaseFaturadoOrders = []
// Mapeamento direto CNPJ → cityGroup (mesmo padrão usado em getProductStatus)
export const CNPJ_TO_CITYGROUP = {
  '35369505000102': 'BELTRAO', // Francisco Beltrão
  '35369505000374': 'TOLEDO',  // Toledo
}
// ── Entradas de mercadoria do ERP (integração da Central, servidor 210 → tabela erp_entradas) ──
// Camada por cima da lógica antiga: quando a integração está ativa, ela decide se uma NF
// faturada já deu entrada; quando não está (parada, sem cobertura para a data), tudo continua
// como antes (subida de estoque / DT Ult Compra / previsão).
// Só é consultada pelo que o sistema já conhece (NFs importadas e pedidos): entradas de itens
// que não existem aqui (material de uso/estoque interno) simplesmente nunca são procuradas.
export let _entradasErp = null   // { coberturaDesde, notas: Map, porCodigo: Map } ou null
const ERP_EMPRESA_CITY = { 1: 'BELTRAO', 2: 'BELTRAO', 3: 'TOLEDO' }
const raizCnpj = c => normCnpj(c || '').slice(0, 8)        // Intelbras fatura de várias filiais (mesma raiz)
const numNF    = n => String(n || '').replace(/\D/g, '').replace(/^0+/, '')
const ERP_MAX_HORAS_SEM_SYNC = 96                            // cobre fim de semana + feriado
export async function loadEntradasErp() {
  try {
    const { data: meta, error } = await sb.from('erp_entradas_meta').select('cobertura_desde, sincronizado_em').maybeSingle()
    if (error || !meta?.sincronizado_em || !meta.cobertura_desde) return (_entradasErp = null)
    if ((Date.now() - new Date(meta.sincronizado_em).getTime()) / 36e5 > ERP_MAX_HORAS_SEM_SYNC) return (_entradasErp = null)
    const desde = new Date(); desde.setDate(desde.getDate() - 120)
    const rows = await sbFetchAll(() => sb.from('erp_entradas')
      .select('id, empresa_id, nota, data_entrada, fornecedor_cnpj, itens')
      .eq('cancelada', false)
      .gte('data_entrada', isoLocal(desde))
      .order('id', { ascending: true }))
    const notas = new Map(), porCodigo = new Map()
    for (const e of rows) {
      const cg = ERP_EMPRESA_CITY[e.empresa_id]; if (!cg) continue
      const k = `${raizCnpj(e.fornecedor_cnpj)}__${numNF(e.nota)}__${cg}`
      notas.set(k, [...(notas.get(k) || []), e])
      for (const it of (e.itens || [])) {
        const kc = `${String(it.codigo)}__${cg}`
        if (!porCodigo.has(kc)) porCodigo.set(kc, [])
        porCodigo.get(kc).push({ data: e.data_entrada, qty: Number(it.quantidade) || 0 })
      }
    }
    _entradasErp = { coberturaDesde: meta.cobertura_desde, notas, porCodigo }
  } catch { _entradasErp = null }
  return _entradasErp
}

// A NF (do fornecedor, na loja) deu entrada no ERP?
//  → data da entrada: deu entrada
//  → false: integração cobre a data da NF e não há entrada = ainda não chegou
//  → null: sem informação (integração parada ou NF anterior à cobertura): usar a lógica antiga
export function entradaDaNF(emitCnpj, numero, cityGroup, dataEmissao, codigos = []) {
  const E = _entradasErp
  if (!E) return null
  const cands = E.notas.get(`${raizCnpj(emitCnpj)}__${numNF(numero)}__${cityGroup}`) || []
  // Número igual em outra filial do fornecedor: exige ao menos um código em comum
  const e = cands.find(x => !codigos.length || !(x.itens || []).length ||
    x.itens.some(i => codigos.includes(String(i.codigo))))
  if (e) return e.data_entrada
  const em = String(dataEmissao || '').slice(0, 10)
  if (!em || em < E.coberturaDesde) return null
  return false
}

// Pedidos sem NF (manuais / solicitações): recebido quando entrou no ERP, na loja, o código
// pedido com data de entrada a partir da data do pedido — ao menos metade da quantidade
// (mesma régua da subida de estoque). Cada entrada é consumida uma vez, do pedido mais antigo
// ao mais novo. Só marca recebido; pedido sem entrada segue as regras de prazo de antes.
export function receberPedidosPelaEntradaErp(orders) {
  const E = _entradasErp
  if (!E || !orders?.length) return orders
  const resto = new Map()   // código__loja → [{data, qty}] ainda não consumidas
  const out = orders.map(o => o)
  const idx = orders.map((o, i) => i)
    .filter(i => { const o = orders[i]; return !o.receivedAt && o.source !== 'carteira' && o.source !== 'faturado' && o.date && String(o.date).slice(0,10) >= E.coberturaDesde })
    .sort((a, b) => String(orders[a].date).localeCompare(String(orders[b].date)))
  for (const i of idx) {
    const o = orders[i], k = `${o.code}__${o.cityGroup}`
    if (!resto.has(k)) resto.set(k, (E.porCodigo.get(k) || []).map(x => ({ ...x })).sort((a,b)=>a.data.localeCompare(b.data)))
    const ent = resto.get(k).filter(x => x.qty > 0 && x.data >= String(o.date).slice(0,10))
    const total = ent.reduce((s, x) => s + x.qty, 0)
    if (total < Math.max(1, Math.ceil((o.qty || 0) * 0.5))) continue
    let falta = o.qty || 0
    for (const x of ent) { const u = Math.min(x.qty, falta); x.qty -= u; falta -= u; if (falta <= 0) break }
    out[i] = { ...o, receivedAt: ent[0].data, receivedBy: 'Entrada no ERP' }
  }
  return out
}

export async function loadSupabasePedidosForStatus() {
  await loadEntradasErp()
  const since = new Date(); since.setDate(since.getDate() - 90)
  const sinceIso = since.toISOString().slice(0,10)
  const map = new Map()

  const faturadoOrders = []

  // Pedidos mais recentes primeiro; status pendente tem prioridade sobre faturado
  const STATUS_PRIORITY = { aguardando: 0, parcial: 1, faturado: 2 }
  const pedidos = await sbFetchAll(() => sb.from('pedidos')
    .select('id, numero, status, loja_cnpj, data_pedido, previsao_entrega, pedido_itens(codigo, quantidade), notas_fiscais(numero, emit_cnpj, data_emissao, previsao_chegada, nf_itens(codigo, quantidade))')
    .in('status', ['aguardando','parcial','faturado'])
    .gte('data_pedido', sinceIso)
    .order('id', { ascending: true }))
  // sbFetchAll pagina por id crescente (ordem estável); para a regra "mais recente primeiro"
  // valer de verdade, reordena do mais novo para o mais antigo antes de montar o mapa.
  pedidos.sort((a,b) => String(b.data_pedido||'').localeCompare(String(a.data_pedido||'')) || ((b.id||0)-(a.id||0)))
  for (const p of (pedidos||[])) {
    const cityGroup = CNPJ_TO_CITYGROUP[normCnpj(p.loja_cnpj||'')] || ''
    if (!cityGroup) continue
    // Data de faturamento = emissão da NF vinculada mais recente (fallback: data do pedido)
    const nfDates = (p.notas_fiscais||[]).map(n=>n.data_emissao).filter(Boolean).sort()
    const faturadoEm = nfDates.length ? nfDates[nfDates.length-1] : (p.data_pedido || null)
    for (const it of (p.pedido_itens||[])) {
      if (!it.codigo) continue
      const key = `${it.codigo}__${cityGroup}`
      const ex = map.get(key)
      const exPri = ex ? (STATUS_PRIORITY[ex.status] ?? 99) : 99
      const newPri = STATUS_PRIORITY[p.status] ?? 99
      // Pendente bate faturado; dentro do mesmo status, o mais recente (DESC) já vem primeiro
      if (!ex || newPri < exPri) map.set(key, { status: p.status, previsao_entrega: p.previsao_entrega, faturado_em: faturadoEm })
    }
    // Desconto: o que está em trânsito é o que a NF faturou — por NF e por item.
    // Antes usava os itens do PEDIDO e só quando status = 'faturado':
    //  - pedido 'parcial' com NF emitida não descontava nada;
    //  - faturamento parcial descontava a quantidade do pedido inteiro, não a da NF.
    const nfs = (p.notas_fiscais||[]).filter(n => n.nf_itens?.length)
    if (nfs.length) {
      for (const nf of nfs) {
        const previsao = nf.previsao_chegada || p.previsao_entrega || null
        if (!emTransito(previsao)) continue
        const entradaErp = entradaDaNF(nf.emit_cnpj, nf.numero, cityGroup, nf.data_emissao, nf.nf_itens.map(i=>String(i.codigo)))
        for (const it of nf.nf_itens) {
          if (!it.codigo || !(it.quantidade > 0)) continue
          faturadoOrders.push({
            id: `faturado_nf_${nf.numero}_${it.codigo}`,
            code: it.codigo, cityGroup, qty: it.quantidade,
            arrivalDate: previsao, source: 'faturado', pedido: String(p.numero||''), nf: String(nf.numero||''),
            date: nf.data_emissao || faturadoEm || p.data_pedido || null,
            entradaErp,
          })
        }
      }
    } else if (p.status === 'faturado' && emTransito(p.previsao_entrega)) {
      // Pedido marcado como faturado sem NF importada: usa os itens do pedido
      for (const it of (p.pedido_itens||[])) {
        if (!it.codigo || !(it.quantidade > 0)) continue
        faturadoOrders.push({
          id: `faturado_${p.numero}_${it.codigo}`,
          code: it.codigo, cityGroup, qty: it.quantidade,
          arrivalDate: p.previsao_entrega, source: 'faturado', pedido: String(p.numero||''),
          date: faturadoEm || p.data_pedido || null,
        })
      }
    }
  }

  // NFs sem pedido vinculado — também geram previsão de chegada
  const nfsSemPedido = await sbFetchAll(() => sb.from('notas_fiscais')
    .select('numero, emit_cnpj, loja_cnpj, data_emissao, previsao_chegada, nf_itens(codigo, quantidade)')
    .eq('status_vinculo', 'sem_pedido')
    .gte('data_emissao', sinceIso)
    .order('id', { ascending: true }))
  for (const nf of (nfsSemPedido||[])) {
    const cityGroup = CNPJ_TO_CITYGROUP[normCnpj(nf.loja_cnpj||'')] || ''
    if (!cityGroup) continue
    for (const it of (nf.nf_itens||[])) {
      if (!it.codigo) continue
      const key = `${it.codigo}__${cityGroup}`
      if (!map.has(key)) map.set(key, { status: 'faturado', previsao_entrega: nf.previsao_chegada, faturado_em: nf.data_emissao||null })
    }
    // Desconto: NF sem pedido ainda em trânsito (com a mesma tolerância dos demais)
    if (emTransito(nf.previsao_chegada)) {
      const entradaErp = entradaDaNF(nf.emit_cnpj, nf.numero, cityGroup, nf.data_emissao, (nf.nf_itens||[]).map(i=>String(i.codigo)))
      for (const it of (nf.nf_itens||[])) {
        if (!it.codigo || !(it.quantidade > 0)) continue
        faturadoOrders.push({
          id: `faturado_nf_${nf.numero}_${it.codigo}`,
          code: it.codigo, cityGroup, qty: it.quantidade,
          arrivalDate: nf.previsao_chegada, source: 'faturado', pedido: `NF${nf.numero}`, nf: String(nf.numero||''),
          date: nf.data_emissao || null,
          entradaErp,
        })
      }
    }
  }

  // NFs recentes vinculadas a pedido ANTIGO (data do pedido > 90 dias, ex.: item em backorder
  // faturado meses depois) ou a pedido com outro status: o filtro acima é pela data do PEDIDO,
  // então essas NFs ficavam fora do trânsito. A janela aqui é a data da NF.
  const pedidosVistos = new Set((pedidos||[]).map(p => p.id))
  const idsFat = new Set(faturadoOrders.map(f => f.id))
  const nfsPedAntigo = await sbFetchAll(() => sb.from('notas_fiscais')
    .select('numero, emit_cnpj, loja_cnpj, data_emissao, previsao_chegada, pedido_id, pedidos(numero, previsao_entrega), nf_itens(codigo, quantidade)')
    .eq('status_vinculo', 'vinculado')
    .gte('data_emissao', sinceIso)
    .order('id', { ascending: true }))
  for (const nf of (nfsPedAntigo||[])) {
    if (!nf.pedido_id || pedidosVistos.has(nf.pedido_id)) continue
    const cityGroup = CNPJ_TO_CITYGROUP[normCnpj(nf.loja_cnpj||'')] || ''
    if (!cityGroup || !nf.nf_itens?.length) continue
    const previsao = nf.previsao_chegada || nf.pedidos?.previsao_entrega || null
    if (!emTransito(previsao)) continue
    const entradaErp = entradaDaNF(nf.emit_cnpj, nf.numero, cityGroup, nf.data_emissao, nf.nf_itens.map(i=>String(i.codigo)))
    for (const it of nf.nf_itens) {
      if (!it.codigo || !(it.quantidade > 0)) continue
      const id = `faturado_nf_${nf.numero}_${it.codigo}`
      if (idsFat.has(id)) continue
      faturadoOrders.push({
        id, code: it.codigo, cityGroup, qty: it.quantidade,
        arrivalDate: previsao, source: 'faturado', pedido: String(nf.pedidos?.numero||''), nf: String(nf.numero||''),
        date: nf.data_emissao || null,
        entradaErp,
      })
    }
  }

  _supabasePedidosCodeMap = map
  _supabaseFaturadoOrders = faturadoOrders
  return faturadoOrders
}

// Dias úteis recentes sem NF da Intelbras no sistema, por loja.
// A importação é diária (arquivo de faturamento do dia anterior): se um dia é pulado, as NFs
// dele nunca entram, não descontam da sugestão e o item é comprado de novo. Foi o que houve
// com 30/11/2026 (27 NFs). Mas a Intelbras não fatura todo dia para toda loja, então um dia
// sem NF é normal: só avisa quando a loja fica DIAS_SEM_NF_ALERTA dias úteis seguidos sem nenhuma.
const INTELBRAS_RAIZ = '82901000'
const DIAS_SEM_NF_ALERTA = 7
export async function diasSemNFIntelbras(diasUteis = 20) {
  const hoje = new Date(); hoje.setHours(0,0,0,0)
  const dias = []
  const d = new Date(hoje)
  while (dias.length < diasUteis) {
    d.setDate(d.getDate() - 1)
    // Feriados nacionais fixos: a Intelbras não fatura
    const feriado = ['01-01','04-21','05-01','09-07','10-12','11-02','11-15','11-20','12-25'].includes(isoLocal(d).slice(5))
    if (d.getDay() !== 0 && d.getDay() !== 6 && !feriado) dias.push(isoLocal(d))
  }
  const desde = dias[dias.length - 1]
  const nfs = await sbFetchAll(() => sb.from('notas_fiscais')
    .select('id, loja_cnpj, data_emissao')
    .like('emit_cnpj', `${INTELBRAS_RAIZ}%`)          // todas as filiais da Intelbras
    .gte('data_emissao', desde)
    .order('id', { ascending: true }))
  const tem = new Set(nfs.map(n => `${CNPJ_TO_CITYGROUP[normCnpj(n.loja_cnpj)] || ''}__${String(n.data_emissao).slice(0,10)}`))
  // Último dia útil (ontem) ainda pode não ter sido importado hoje cedo: não entra na conta
  const cronologico = dias.slice(1).reverse()
  const lojas = [...new Set(Object.values(CNPJ_TO_CITYGROUP))]
  const alertas = []
  for (const cityGroup of lojas) {
    let seq = []
    const fecha = () => { if (seq.length >= DIAS_SEM_NF_ALERTA) alertas.push({ cityGroup, de: seq[0], ate: seq[seq.length-1], dias: seq.length }); seq = [] }
    for (const dia of cronologico) { if (tem.has(`${cityGroup}__${dia}`)) fecha(); else seq.push(dia) }
    fecha()
  }
  // [{cityGroup, de, ate, dias}] — períodos de DIAS_SEM_NF_ALERTA+ dias úteis seguidos sem NF
  return alertas.sort((x,y)=>x.de.localeCompare(y.de))
}

// CNPJ de fornecedores conhecidos → UF (fallback quando XML não traz enderEmit)
export const CNPJ_UF_MAP = {
  '82901000000127': 'SC', // Intelbras São José SC (fábrica)
  '82901000000208': 'AM', // Intelbras Manaus AM (ZFM)
  '82901000001441': 'SC', // Intelbras filial SC
  '82901000001522': 'SC', // Intelbras filial SC
  '82901000001603': 'SC', // Intelbras filial SC
  '82901000002413': 'SC', // Intelbras filial SC
  '82901000002928': 'SC', // Intelbras filial SC
}

export function detectarUF(emitCnpj, emitUfXml) {
  if (emitUfXml) return emitUfXml.toUpperCase()
  return CNPJ_UF_MAP[normCnpj(emitCnpj||'')] || 'SC'
}

export function addDiasUteis(dataIso, dias) {
  if (!dataIso) return null
  let d = new Date(dataIso + 'T12:00:00')
  let added = 0
  while (added < dias) {
    d.setDate(d.getDate() + 1)
    if (d.getDay() !== 0 && d.getDay() !== 6) added++
  }
  return d.toISOString().slice(0,10)
}

export function calcPrevisaoChegada(dataEmissao, emitUf) {
  if (!dataEmissao) return null
  const uf = (emitUf||'SC').toUpperCase()
  return addDiasUteis(dataEmissao, UF_DAYS[uf] || UF_DAYS.SC)
}

export function calcScoreVinculo(nf, pedido) {
  let score = 0; const motivos = []

  const nfCods  = new Set((nf.nf_itens||[]).map(i=>i.codigo).filter(Boolean))
  const pedCods = new Set((pedido.pedido_itens||[]).map(i=>i.codigo).filter(Boolean))
  const match   = [...nfCods].filter(c=>pedCods.has(c))
  if (match.length === 0) return { score: 0, motivos: [], codsMatch: [] }
  score += 50; motivos.push(`Código(s) ${match.slice(0,3).join(',')}`)

  const nfQ={}, pedQ={}
  ;(nf.nf_itens||[]).forEach(i=>{ if(i.codigo) nfQ[i.codigo]=(nfQ[i.codigo]||0)+(parseFloat(i.quantidade)||0) })
  ;(pedido.pedido_itens||[]).forEach(i=>{ if(i.codigo) pedQ[i.codigo]=(pedQ[i.codigo]||0)+(parseFloat(i.quantidade)||0) })
  const qtdOk = match.every(c => nfQ[c] > 0 && nfQ[c] <= (pedQ[c]||0) * 1.05)
  if (qtdOk) { score += 30; motivos.push('Qtd ≤ pedido') }
  else        { motivos.push('Qtd excede pedido') }

  if (nf.data_emissao && pedido.data_pedido) {
    const diff = (new Date(nf.data_emissao) - new Date(pedido.data_pedido)) / 86400000
    if (diff >= 0 && diff <= 90) { score += 20; motivos.push(`Data +${Math.round(diff)}d`) }
  }

  return { score, motivos, codsMatch: match }
}

export function calcScoreManual(nf, pedido) {
  let score = 0; const motivos = []

  if (!nf.data_emissao || !pedido.data_pedido) return { score: 0, motivos: [] }
  const diff = (new Date(nf.data_emissao) - new Date(pedido.data_pedido)) / 86400000
  if (diff < 0 || diff > 90) return { score: 0, motivos: [] }
  score += 40; motivos.push(`Data +${Math.round(diff)}d após pedido`)

  const nfQtd  = (nf.nf_itens||[]).reduce((s,i)=>s+(parseFloat(i.quantidade)||0), 0)
  const pedQtd = (pedido.pedido_itens||[]).reduce((s,i)=>s+(parseFloat(i.quantidade)||0), 0)
  if (nfQtd > 0 && pedQtd > 0 && Math.abs(nfQtd-pedQtd)/pedQtd <= 0.05) {
    score += 60; motivos.push(`Qtd total ${nfQtd}/${pedQtd}`)
  }

  return { score, motivos }
}

export function checkFaturamentoParcial(nf, pedidoItens) {
  const nfQ = {}
  ;(nf.nf_itens||[]).forEach(i=>{ if(i.codigo) nfQ[i.codigo]=parseFloat(i.quantidade)||0 })
  return (pedidoItens||[]).some(pi=>{
    const q = nfQ[pi.codigo]||0
    return q > 0 && q < (parseFloat(pi.quantidade)||0)
  })
}

export async function aplicarFaturamentoParcial(nf, pedido) {
  const nfQ = {}
  ;(nf.nf_itens||[]).forEach(i=>{ if(i.codigo) nfQ[i.codigo]=parseFloat(i.quantidade)||0 })
  const itensA=[], itensB=[]
  for (const it of (pedido.pedido_itens||[])) {
    const q = nfQ[it.codigo]||0, qp = parseFloat(it.quantidade)||0
    if (q >= qp)       itensA.push({...it})
    else if (q > 0)  { itensA.push({...it,quantidade:q}); itensB.push({...it,quantidade:qp-q}) }
    else               itensB.push({...it})
  }
  const previsao = calcPrevisaoChegada(nf.data_emissao, detectarUF(nf.emit_cnpj, nf.emit_uf))
  await sb.from('pedidos').update({ status:'faturado', previsao_entrega:previsao, updated_at:new Date().toISOString() }).eq('id',pedido.id)
  if (itensB.length) {
    const { data:pedB } = await sb.from('pedidos').insert({
      numero: pedido.numero+'-R', data_pedido:pedido.data_pedido,
      loja_cnpj:pedido.loja_cnpj, fornecedor:pedido.fornecedor,
      fornecedor_cnpj:pedido.fornecedor_cnpj||'', status:'aguardando',
      observacoes:`Restante do pedido ${pedido.numero} após faturamento parcial em ${new Date().toLocaleDateString('pt-BR')}`,
      created_by:pedido.created_by||'',
    }).select('id').maybeSingle()
    if (pedB?.id) await sb.from('pedido_itens').insert(itensB.map(i=>({
      pedido_id:pedB.id, codigo:i.codigo||'', descricao:i.descricao||'',
      quantidade:i.quantidade, valor_unit_centavos:i.valor_unit_centavos||0,
    })))
  }
  await sb.from('vinculo_log').insert({ nf_id:nf.id, pedido_id:pedido.id,
    evento:'faturamento_parcial', detalhe:`NF ${nf.numero} faturamento parcial — restante criado como ${pedido.numero}-R` })
}

export async function executarMotorVinculo(onProgress, incluirSemPedido=true, incluirVinculados=false) {
  const statusFiltro = incluirVinculados
    ? ['pendente','sem_pedido','sugerido','vinculado']
    : ['pendente','sem_pedido']
  const pedidoStatus = incluirVinculados
    ? ['aguardando','parcial','faturado']
    : ['aguardando','parcial']

  const sinceNf  = new Date(); sinceNf.setDate(sinceNf.getDate() - 90)
  const sincePed = new Date(); sincePed.setDate(sincePed.getDate() - 120)

  const notas = await sbFetchAll(() => sb.from('notas_fiscais')
    .select('*, nf_itens(*)')
    .in('status_vinculo', statusFiltro)
    .gte('data_emissao', sinceNf.toISOString().slice(0,10))
    .not('data_emissao','is',null)
    .order('id',{ascending:true}))

  const todosPedidos = await sbFetchAll(() => sb.from('pedidos')
    .select('*, pedido_itens(*)')
    .gte('data_pedido', sincePed.toISOString().slice(0,10))
    .in('status', pedidoStatus)
    .order('id',{ascending:true}))

  const pedidosPDF     = (todosPedidos||[]).filter(p =>  p.fornecedor_cnpj)
  const pedidosManuais = (todosPedidos||[]).filter(p => !p.fornecedor_cnpj)

  const results = []; const total = (notas||[]).length
  for (let i=0; i<total; i++) {
    const nf = notas[i]
    onProgress?.(i+1, total, nf.numero||'?')

    const nfLoja   = normCnpj(nf.loja_cnpj||'')
    const uf       = detectarUF(nf.emit_cnpj, nf.emit_uf)
    const previsao = calcPrevisaoChegada(nf.data_emissao, uf)
    const byLoja   = p => { const pl = normCnpj(p.loja_cnpj||''); return !nfLoja || !pl || pl === nfLoja }

    const scores1 = pedidosPDF.filter(byLoja)
      .map(p => ({ pedido:p, ...calcScoreVinculo(nf,p) }))
      .filter(s => s.score > 0)
      .sort((a,b) => b.score - a.score)

    const melhor1  = scores1[0]
    const score1   = melhor1?.score || 0

    let statusVinculo, pedidoId=null, acaoNecessaria='', faturamentoParcial=false
    let scoreEf=0, motivoEf='Sem candidato', pedidoEf=null

    const ambiguo1 = score1 >= 40 && scores1[1]?.score === score1

    if (ambiguo1) {
      statusVinculo = 'sugerido'; pedidoId = melhor1.pedido.id
      acaoNecessaria = `Múltiplos candidatos PDF (score ${score1}) — escolha manual`
      scoreEf = score1; motivoEf = melhor1.motivos.join(' + '); pedidoEf = melhor1.pedido
    } else if (score1 >= 80) {
      pedidoId = melhor1.pedido.id; pedidoEf = melhor1.pedido
      faturamentoParcial = checkFaturamentoParcial(nf, melhor1.pedido.pedido_itens)
      if (faturamentoParcial) {
        await aplicarFaturamentoParcial(nf, melhor1.pedido)
      } else {
        await sb.from('pedidos').update({ status:'faturado', previsao_entrega:previsao, updated_at:new Date().toISOString() }).eq('id',pedidoId)
      }
      statusVinculo = 'vinculado'; acaoNecessaria = ''
      scoreEf = score1; motivoEf = melhor1.motivos.join(' + ')
    } else if (score1 >= 40) {
      pedidoId = melhor1.pedido.id; statusVinculo = 'sugerido'
      acaoNecessaria = 'Confirmar vínculo (xPed encontrado)'
      scoreEf = score1; motivoEf = melhor1.motivos.join(' + '); pedidoEf = melhor1.pedido
    } else {
      const scores2 = pedidosManuais.filter(byLoja)
        .map(p => ({ pedido:p, ...calcScoreManual(nf,p) }))
        .filter(s => s.score >= 60)
        .sort((a,b) => b.score - a.score)

      const melhor2 = scores2[0]
      if (melhor2) {
        pedidoId = melhor2.pedido.id; statusVinculo = 'sugerido'
        acaoNecessaria = 'Pedido manual — data e qtd batem, confirme'
        scoreEf = melhor2.score; motivoEf = melhor2.motivos.join(' + ') + ' [manual]'
        pedidoEf = melhor2.pedido
        await sb.from('pedidos').update({ previsao_entrega: previsao, updated_at:new Date().toISOString() }).eq('id',pedidoId)
      } else {
        statusVinculo = 'sem_pedido'; acaoNecessaria = ''
      }
    }

    await sb.from('notas_fiscais').update({
      pedido_id: pedidoId, status_vinculo: statusVinculo,
      score_confianca: scoreEf, vinculo_motivo: motivoEf,
      previsao_chegada: previsao, acao_necessaria: acaoNecessaria,
      emit_uf: uf,
    }).eq('id',nf.id)
    await sb.from('vinculo_log').insert({ nf_id:nf.id, pedido_id:pedidoId,
      evento:statusVinculo, score_confianca:scoreEf, detalhe:motivoEf })

    results.push({ nf_numero:`${nf.numero}/${nf.serie}`, status:statusVinculo,
      pedido_vinculado:pedidoEf?.numero||null, score_confianca:scoreEf, motivo:motivoEf,
      faturamento_parcial:faturamentoParcial, previsao_chegada:previsao,
      acao_necessaria:acaoNecessaria||null })
  }
  return results
}
