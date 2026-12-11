import { useState, useEffect, useCallback, useMemo } from 'react'
import { ROLE_CAPS, TABS_CFG, LOGO_KEY, HISTORY_KEY, ORDERS_KEY, REQUESTS_KEY, USERS_KEY, NOTIFS_KEY, TRANSFERS_KEY, FAT_RECEBIDOS_KEY, SUBS_KEY } from './constants.js'
import { fmtBRL, todayStr, normStr } from './utils.js'
import {
  sb, dbPull, dbRefresh, dbPush,
  getRawItems, saveRawItems, getPriceMap, savePriceMap, saveFullPriceMap, getDiscMap, saveDiscMap,
  getHistory, saveHistory, getRequests, saveRequests, getTransfers, saveTransfers, getOverrides, saveOverrides,
  getAvailMap, saveAvailMap, getOrders, saveOrders, getDataDate, saveDataDate,
  getUsers, saveUsers, getNotifs, saveNotifs, getFatRecebidos, saveFatRecebidos, getSubs, saveSubs,
  sairDoAuth,
} from './supabase.js'
import { loadSupabasePedidosForStatus, _supabaseFaturadoOrders, receberPedidosPelaEntradaErp } from './nf-logic.js'
import { ColumnPrefsProvider } from './columnPrefs.jsx'
import { TabIcon, GroupIcon, Bell, UploadSimple, CaretDown, WarningCircle, CloudSlash } from './icons.jsx'
import ErrorBoundary from './components/ErrorBoundary.jsx'
import { readWb, parseStockReport, parsePriceTable } from './parsers.js'
import { prioridadesCompra } from './analise/indicadores.js'
import { applyRules, comSubsManuais, consolidateRawItems, getCityGroup, lastEntryOf, previsaoAntesFaturar, isIntelbrasItem, isIntelbrasBrand } from './rules.js'
import LoginScreen from './components/LoginScreen.jsx'
import UploadPanel from './components/UploadPanel.jsx'
import Dashboard from './components/Dashboard.jsx'
import FilterBar from './components/FilterBar.jsx'
import ProductTable from './components/ProductTable.jsx'
import ExportModal from './components/ExportModal.jsx'
import PurchaseOrderModal from './components/PurchaseOrderModal.jsx'
import ProductSearchTab from './components/ProductSearchTab.jsx'
import DisponibilidadeTab from './components/DisponibilidadeTab.jsx'
import PedidosTab from './components/PedidosTab.jsx'
import SolicitacoesTab from './components/SolicitacoesTab.jsx'
import TransferenciasTab from './components/TransferenciasTab.jsx'
import FinancialTab from './components/FinancialTab.jsx'
import EncerramentosTab from './components/EncerramentosTab.jsx'
import UsuariosTab from './components/UsuariosTab.jsx'
import ConfirmModal from './components/ConfirmModal.jsx'
import NotificationsPanel from './components/NotificationsPanel.jsx'
import NFeTab from './components/NFeTab.jsx'
import PedidosIntelbrasTab from './components/PedidosIntelbrasTab.jsx'
import RelatoriosTab from './components/RelatoriosTab.jsx'
import FichaPanel from './components/FichaPanel.jsx'
import { NatalLuzes, NatalFundo, NatalGorro } from './components/NatalDecor.jsx'

// Mescla ordens faturadas (Supabase) com sc_orders evitando desconto em dobro:
// - pula faturado já coberto por carteira ativa (mesmo nº de pedido E mesmo item/loja)
// - pula faturado já coberto por solicitação/manual (mesmo código+cidade+qtd e data ~4 dias)
// - marca como recebido o faturado que a subida de estoque já deu baixa (fatRecebidos)
const numPedido = s => String(s||'').trim().replace(/^0+/, '')
function mergeOrdersWithFaturado(baseOrdersIn, faturadoOrders, fatRecebidos = {}, rawItems = []) {
  // Pedidos sem NF (manuais/solicitações) com entrada no ERP já contam como recebidos
  const baseOrders = receberPedidosPelaEntradaErp(baseOrdersIn)
  if (!faturadoOrders?.length) return baseOrders
  const now = Date.now()
  // Antes a chave era só o nº do pedido: um pedido com 3 itens faturado em NFs separadas,
  // ainda com UM item na carteira, fazia TODAS as NFs dele sumirem do desconto.
  const carteiraItens = new Set(
    baseOrders.filter(o=>o.source==='carteira' && !o.receivedAt &&
      (!o.arrivalDate || new Date(o.arrivalDate).getTime() > now))
      .map(o=>`${numPedido(o.pedidoParceiro)}__${o.code}__${o.cityGroup}`)
  )
  const localOrders = baseOrders.filter(o => o.source!=='carteira' && !o.receivedAt)
  const dnum = s => s ? new Date(String(s).slice(0,10)+'T00:00:00').getTime() : NaN
  const near = (a,b) => { const x=dnum(a), y=dnum(b); return !isNaN(x)&&!isNaN(y)&&Math.abs(x-y)/86400000<=4 }
  const fat = faturadoOrders.filter(f=>{
    if (carteiraItens.has(`${numPedido(f.pedido)}__${f.code}__${f.cityGroup}`)) return false
    const dup = localOrders.some(o => o.code===f.code && o.cityGroup===f.cityGroup &&
      Number(o.qty)===Number(f.qty) && near(o.date, f.date))
    return !dup
  }).map(f => {
    // Entrada no ERP (integração) vale por cima da marcação por subida de estoque
    if (f.entradaErp) return { ...f, receivedAt: f.entradaErp, receivedBy: 'Entrada no ERP' }
    if (f.entradaErp === false) return f
    if (!fatRecebidos[f.id]) return f
    // Marcação de "recebido" contradita pelo ERP (última entrada ANTES da NF) é ignorada:
    // corrige marcações antigas feitas por subida de estoque que não era essa NF.
    const ult = lastEntryOf(f.code, f.cityGroup, rawItems)
    if (ult && f.date && ult < String(f.date).slice(0,10)) return f
    return { ...f, receivedAt: fatRecebidos[f.id], receivedBy: 'Subida de estoque' }
  })
  return fat.length ? [...baseOrders, ...fat] : baseOrders
}

// Navegação da barra: "tab" = item solto; "group" = menu suspenso.
// Os ids são resolvidos contra visibleTabs, então as permissões continuam sendo
// as de TABS_CFG[].roles — um grupo sem filhos visíveis simplesmente não aparece.
const NAV = [
  { kind:'tab',   id:'dashboard', label:'Visão geral' },
  { kind:'group', key:'sugestoes', label:'Sugestões',
    ids:['BELTRAO','TOLEDO','OUTROS','MANUAL','SEM_PRECO'] },
  { kind:'group', key:'consultas', label:'Consultas',
    ids:['disponibilidade','pesquisa','encerramentos','pedidos'] },
  { kind:'tab',   id:'solicitacoes' },
  { kind:'tab',   id:'transferencias' },
  { kind:'group', key:'compras', label:'Compras',
    ids:['pedidos-intelbras','financeiro'] },
  { kind:'tab',   id:'relatorios' },
]

export default function App() {

  // Falha ao gravar no servidor (dbPush esgotou as tentativas) → aviso visível no topo
  const [saveError, setSaveError] = useState(null)
  useEffect(()=>{
    const onErr = e => setSaveError({ key: e.detail?.key, at: new Date().toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'}) })
    window.addEventListener('sc-sync-error', onErr)
    return () => window.removeEventListener('sc-sync-error', onErr)
  },[])

  const [dbReady, setDbReady] = useState(false)

  // role comes only from sessionStorage (per-tab, cleared on logout)
  // sc_remember in localStorage is used only to pre-fill the username field — never for auto-login
  const [role,     setRole]     = useState(()=> sessionStorage.getItem('sc_role')||null)
  const [userName, setUserName] = useState(()=> sessionStorage.getItem('sc_name')||'')
  const caps = ROLE_CAPS[role] || ROLE_CAPS.SELLER

  const [rawItems,        setRawItems]        = useState([])
  const [priceMap,        setPriceMap]        = useState(new Map())
  const [discontinuedMap, setDiscontinuedMap] = useState(new Map())
  const [processed,       setProcessed]       = useState(false)
  const [loading,         setLoading]         = useState(false)
  const [error,           setError]           = useState(null)
  const [showUploadPanel, setShowUploadPanel] = useState(false)

  const [purchaseHistory,  setPurchaseHistory]  = useState([])
  const [purchaseRequests, setPurchaseRequests] = useState([])
  const [transferRequests, setTransferRequests] = useState([])
  const [productOverrides, setProductOverrides] = useState({})
  const [availMap,         setAvailMap]         = useState(new Map())
  const [orders,           setOrders]           = useState([])
  const [savedFeedback,    setSavedFeedback]    = useState(false)
  const [logo,             setLogo]             = useState(null)
  const [users,            setUsers]            = useState([])
  const [notifs,           setNotifs]           = useState([])
  const [showNotifPanel,   setShowNotifPanel]   = useState(false)
  const [syncError,        setSyncError]        = useState(false)
  const [receivedNotif,    setReceivedNotif]    = useState(null)
  const [faturadoOrders,   setFaturadoOrders]   = useState([])
  const [fatRecebidos,     setFatRecebidos]     = useState({})
  const [resumoIA,         setResumoIA]         = useState(null)
  const [subsManuais,      setSubsManuais]      = useState({})
  const [openMenu,         setOpenMenu]         = useState(null)

  // Fecha os menus da barra com Esc ou clique fora
  useEffect(()=>{
    if (!openMenu) return
    const onDown = e => { if (!e.target.closest('.bar-group, .bar-user-wrap')) setOpenMenu(null) }
    const onKey  = e => { if (e.key==='Escape') setOpenMenu(null) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey) }
  },[openMenu])

  useEffect(()=>{
    dbPull().then(ok => {
      if (!ok) setSyncError(true)
    }).finally(()=>{
      const ri = getRawItems()
      setRawItems(ri)
      setPriceMap(getPriceMap())
      setDiscontinuedMap(getDiscMap())
      setProcessed(ri.length>0)
      const hist = getHistory()
      const ords = getOrders()
      setPurchaseHistory(hist)
      setPurchaseRequests(getRequests())
      setTransferRequests(getTransfers())
      setProductOverrides(getOverrides())
      setAvailMap(getAvailMap())
      // Migrate: history entries not in orders (added via Financeiro before fix) within 30 days
      const orderIds = new Set(ords.map(o=>o.id))
      const now = Date.now()
      const missing = hist.filter(h => !h.fromRequest && !orderIds.has(h.id) && ((now - new Date(h.date).getTime()) / 86400000) <= 30)
      const allOrders = missing.length ? [...ords, ...missing] : ords
      if (missing.length) saveOrders(allOrders)
      setOrders(allOrders)
      setFatRecebidos(getFatRecebidos())
      setSubsManuais(getSubs())
      setUsers(getUsers())
      setNotifs(getNotifs())
      setLogo(localStorage.getItem(LOGO_KEY)||null)
      setDbReady(true)
      loadSupabasePedidosForStatus().then(fo=>setFaturadoOrders(fo||[])).catch(()=>{})
    })
  },[])

  useEffect(()=>{
    const onStorage = () => setLogo(localStorage.getItem(LOGO_KEY)||null)
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  },[])

  // Re-sync shared state from Supabase when user returns to the tab
  useEffect(()=>{
    const SHARED = [HISTORY_KEY, ORDERS_KEY, REQUESTS_KEY, USERS_KEY, NOTIFS_KEY, TRANSFERS_KEY, FAT_RECEBIDOS_KEY, SUBS_KEY]
    const onFocus = async () => {
      const changed = await dbRefresh(SHARED)
      if (changed[HISTORY_KEY])  setPurchaseHistory(()=>{ try{return JSON.parse(changed[HISTORY_KEY])}catch{return []} })
      if (changed[ORDERS_KEY])   setOrders(()=>{ try{return JSON.parse(changed[ORDERS_KEY])}catch{return []} })
      if (changed[REQUESTS_KEY]) setPurchaseRequests(()=>{ try{return JSON.parse(changed[REQUESTS_KEY])}catch{return []} })
      if (changed[TRANSFERS_KEY])setTransferRequests(()=>{ try{return JSON.parse(changed[TRANSFERS_KEY])}catch{return []} })
      if (changed[USERS_KEY])    setUsers(()=>{ try{return JSON.parse(changed[USERS_KEY])}catch{return []} })
      if (changed[NOTIFS_KEY])   setNotifs(()=>{ try{return JSON.parse(changed[NOTIFS_KEY])}catch{return []} })
      if (changed[SUBS_KEY]) setSubsManuais(()=>{ try{return JSON.parse(changed[SUBS_KEY])}catch{return {}} })
      if (changed[FAT_RECEBIDOS_KEY]) setFatRecebidos(()=>{ try{return JSON.parse(changed[FAT_RECEBIDOS_KEY])}catch{return {}} })
      loadSupabasePedidosForStatus().then(fo=>setFaturadoOrders(fo||[])).catch(()=>{})
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  },[])

  const [activeTab,    setActiveTab]    = useState(()=>sessionStorage.getItem('sc_tab')||'dashboard')
  const [selections,   setSelections]   = useState({})
  const [filters,      setFilters]      = useState({search:'',priority:'',brand:'',onlySelected:false,onlyRupturaCritica:false})
  const [sort,         setSort]         = useState({col:'priority',dir:'asc'})
  const [showExport,   setShowExport]   = useState(false)
  const [showOrder,    setShowOrder]    = useState(false)
  const [groupByBrand, setGroupByBrand] = useState(false)

  const handleLogin  = (r,n) => {
    setRole(r); setUserName(n)
    if (r==='SELLER') setActiveTab('pedidos')
  }
  const handleLogout = async () => {
    sessionStorage.clear()
    await sairDoAuth()
    window.location.href = '/'
  }

  const handleNewRequest = useCallback(req => {
    setPurchaseRequests(prev => {
      const reqs = [...prev, req]
      saveRequests(reqs)
      return reqs
    })
  }, [])

  const handleNewTransfer = useCallback(tr => {
    setTransferRequests(prev => {
      const list = [...prev, tr]
      saveTransfers(list)
      return list
    })
  }, [])

  const handleUpdateTransfers = useCallback(list => {
    setTransferRequests(list)
    saveTransfers(list)
  }, [])

  const handleSaveOrder = useCallback((tabItemsArg, selectionsArg, activeTabArg, availMapArg, priceMapArg) => {
    const enteredBy = userName || 'Gabriel Ribeiro'
    const selected = tabItemsArg.filter(i => selectionsArg[i.id]?.selected)
    if (!selected.length) return
    try {
      const now = todayStr()
      const cityGroup = activeTabArg === 'TOLEDO' ? 'TOLEDO' : activeTabArg === 'BELTRAO' ? 'BELTRAO' : (selected[0]?.cityGroup||'BELTRAO')
      const newOrders = selected.map(item => {
        // Disponibilidade Intelbras só vale para item Intelbras (código de outro fabricante pode coincidir)
        const av = availMapArg instanceof Map && isIntelbrasBrand(item.brand) ? availMapArg.get(item.code) : undefined
        const availType = av?.origemImediato ? 'DISPONIVEL_IMEDIATO'
                        : av?.origemMes      ? 'DISPONIVEL_MES'
                        : 'SEM_DISPONIBILIDADE'
        const qty = selectionsArg[item.id]?.qty ?? item.adjustedQty
        const pv  = selectionsArg[item.id]?.pv ?? item.pv ?? 0
        return { id: Date.now().toString()+Math.random().toString(36).slice(2), code:item.code, description:item.description, brand:item.brand, cityGroup:item.cityGroup||cityGroup, qty, pv, date:now, availType, ufOrigem:item.ufOrigem||'' }
      })
      setOrders(prev => {
        const allOrders = [...prev, ...newOrders]
        saveOrders(allOrders)
        return allOrders
      })
      setPurchaseHistory(prev => {
        const allHistory = [...prev, ...newOrders.map(o=>({...o, enteredBy}))]
        saveHistory(allHistory)
        return allHistory
      })
      setSavedFeedback(true); setTimeout(()=>setSavedFeedback(false), 2500)
    } catch(e) {
      console.error('Erro ao salvar pedido:', e)
      alert('Erro ao salvar pedido: ' + e.message)
    }
  }, [userName])

  const handleProcess = useCallback(async (stockFile, priceFile) => {
    setLoading(true); setError(null)
    try {
      let ri = getRawItems()
      let pm = getPriceMap()
      let dm = getDiscMap()

      if (stockFile) {
        const prevItems = ri   // relatório ANTERIOR, antes de ser substituído
        const swb = await readWb(stockFile)
        ri = parseStockReport(swb)
        if (ri.length===0) throw new Error('Nenhum item encontrado. Verifique se é o Relatório de Sugestão de Compras correto.')

        // Recebimento: compara o estoque do relatório ANTERIOR com o do novo.
        // O pedido é dado como recebido quando o estoque subiu pelo menos METADE
        // da quantidade comprada. (A "DT Ult Compra" do ERP nao e confiavel.)
        // Sem relatório anterior nao ha base de comparacao — nao marca nada.
        let autoReceived = 0
        if (prevItems.length > 0) {
          // Estoque por loja somando cada filial com piso 0: um negativo sendo zerado (ex.: DV -13 → 0)
          // NÃO é mercadoria chegando — antes isso "recebia" NFs que ainda estavam na estrada.
          const estoquePorLoja = itens => {
            const m = new Map()
            for (const i of itens) {
              const k = `${i.code}__${getCityGroup(i.empresa)}`
              m.set(k, (m.get(k) || 0) + Math.max(0, i.stock || 0))
            }
            return m
          }
          const prevByKey = estoquePorLoja(prevItems)
          const newByKey  = estoquePorLoja(ri)
          // Última entrada no ERP (DT Ult Compra) do relatório NOVO. Ela não prova que uma NF
          // específica chegou (é uma data só por produto), mas se é ANTERIOR à NF/compra prova
          // que ela ainda NÃO chegou — então a subida de estoque veio de outra coisa.
          const ultEntrada = new Map(consolidateRawItems(ri).map(i => [`${i.code}__${i.cityGroup}`, i.lastEntry || '']))
          const semEntradaDesde = (k, data) => {
            const ult = ultEntrada.get(k)
            return !!ult && ult >= '2000' && !!data && ult < String(data).slice(0, 10)
          }
          const agora = new Date().toISOString()
          const currentOrders = getOrders()
          const updatedOrders = currentOrders.map(o => {
            if (o.receivedAt) return o
            const k = `${o.code}__${o.cityGroup}`
            if (semEntradaDesde(k, o.date)) return o
            const delta  = (newByKey.get(k) ?? 0) - (prevByKey.get(k) ?? 0)
            const minimo = Math.max(1, Math.ceil((o.qty||0) * 0.5))
            if (delta >= minimo) {
              autoReceived++
              return { ...o, receivedAt: agora, receivedBy: 'Subida de estoque' }
            }
            return o
          })
          if (autoReceived > 0) {
            saveOrders(updatedOrders)
            setOrders(updatedOrders)
          }

          // Mesma regra para as NFs faturadas em trânsito (vêm do Supabase, não de sc_orders):
          // registra o recebimento quando o estoque da loja subiu ao menos metade da qtd da NF.
          // Cada subida de estoque "paga" uma NF só uma vez (consome o delta), da mais antiga p/ a mais nova.
          const fatRec = { ...getFatRecebidos() }
          const deltaRest = new Map()
          let fatMarcados = 0
          const pendentes = [..._supabaseFaturadoOrders]
            .filter(f => !fatRec[f.id])
            // NF que a integração de entradas do ERP já decide (entrou / não entrou) não usa a subida de estoque
            .filter(f => f.entradaErp === undefined || f.entradaErp === null)
            .sort((a,b) => String(a.date||'').localeCompare(String(b.date||'')))
          for (const f of pendentes) {
            const k = `${f.code}__${f.cityGroup}`
            if (semEntradaDesde(k, f.date)) continue
            if (!deltaRest.has(k)) deltaRest.set(k, (newByKey.get(k) ?? 0) - (prevByKey.get(k) ?? 0))
            const minimo = Math.max(1, Math.ceil((f.qty||0) * 0.5))
            if (deltaRest.get(k) >= minimo) {
              fatRec[f.id] = agora
              deltaRest.set(k, deltaRest.get(k) - (f.qty||0))
              fatMarcados++
            }
          }
          // Limpa marcações de NFs que já saíram do trânsito (evita a lista crescer para sempre)
          // (só quando a lista de trânsito já carregou — senão apagaria tudo)
          if (_supabaseFaturadoOrders.length) {
            const ativos = new Set(_supabaseFaturadoOrders.map(f => f.id))
            for (const id of Object.keys(fatRec)) if (!ativos.has(id)) delete fatRec[id]
          }
          if (fatMarcados > 0 || Object.keys(fatRec).length !== Object.keys(getFatRecebidos()).length) {
            saveFatRecebidos(fatRec)
            setFatRecebidos(fatRec)
          }
          autoReceived += fatMarcados
        }
        if (autoReceived > 0) {
          setReceivedNotif(autoReceived)
          setTimeout(() => setReceivedNotif(null), 15000)
        }

        saveRawItems(ri)
        saveDataDate(todayStr())
      }
      if (priceFile) {
        const pwb = await readWb(priceFile)
        const p = parsePriceTable(pwb)
        pm=p.priceMap; dm=p.discontinuedMap
        savePriceMap(pm, ri)
        saveFullPriceMap(pm)
        saveDiscMap(dm)
      }
      if (!stockFile && !priceFile) throw new Error('Nenhum arquivo selecionado.')

      setRawItems(ri); setPriceMap(pm); setDiscontinuedMap(dm)

      const tabItems = applyRules(ri, pm, comSubsManuais(dm, getSubs()), mergeOrdersWithFaturado(getOrders(), _supabaseFaturadoOrders, getFatRecebidos()))
      const allItems = [...tabItems.BELTRAO,...tabItems.TOLEDO,...tabItems.OUTROS,...tabItems.MANUAL,...tabItems.SEM_PRECO]
      const initSel  = {}
      allItems.forEach(i=>{
        initSel[i.id] = { selected: i.suggestion>0 && (i.priority==='ALTA'||i.priority==='MEDIA'), qty: i.adjustedQty }
      })
      setSelections(initSel)
      setProcessed(true); setShowUploadPanel(false)
      setActiveTab('dashboard')
      setFilters({search:'',priority:'',brand:'',onlySelected:false,onlyRupturaCritica:false})
    } catch(err) { setError(err.message) }
    finally { setLoading(false) }
  }, [])

  // Encerramentos da planilha + substituições cadastradas à mão (aba Encerramentos)
  const discMap = useMemo(()=>comSubsManuais(discontinuedMap, subsManuais),[discontinuedMap,subsManuais])

  // Último resumo do turno (IA): os itens citados na ruptura ganham destaque na sugestão
  useEffect(() => {
    if (activeTab !== 'BELTRAO' && activeTab !== 'TOLEDO') return
    sb.from('app_data').select('value').eq('key','sc_ia_resumos').maybeSingle()
      .then(({ data }) => {
        try {
          const todos = JSON.parse(data?.value || '{}')
          const ultimo = Object.keys(todos).sort().pop()
          setResumoIA(ultimo ? todos[ultimo] : null)
        } catch { setResumoIA(null) }
      }, () => {})
  }, [activeTab])
  const handleSaveSubs = useCallback(v => { setSubsManuais(v); saveSubs(v) }, [])

  // Mescla pedidos faturados (Supabase) com sc_orders, deduplicando contra carteira e
  // solicitações/manuais para não descontar o mesmo pedido duas vezes da sugestão.
  const ordersForRules = useMemo(()=>
    mergeOrdersWithFaturado(orders, faturadoOrders, fatRecebidos, rawItems)
  ,[orders,faturadoOrders,fatRecebidos,rawItems])

  const tabItems = useMemo(()=>
    processed ? applyRules(rawItems,priceMap,discMap,ordersForRules) : {BELTRAO:[],TOLEDO:[],OUTROS:[],MANUAL:[],SEM_PRECO:[]}
  ,[processed,rawItems,priceMap,discMap,ordersForRules])

  // Itens que a análise aponta como prioridade de compra (destaque na sugestão)
  const prioridades = useMemo(()=>
    processed ? prioridadesCompra(rawItems, priceMap, tabItems, discMap, resumoIA) : new Map()
  ,[processed,rawItems,priceMap,tabItems,discMap,resumoIA])

  const allItems = useMemo(()=>
    [...tabItems.BELTRAO,...tabItems.TOLEDO,...tabItems.OUTROS,...tabItems.MANUAL,...tabItems.SEM_PRECO]
  ,[tabItems])

  const tabSummary = useMemo(()=>{
    const r={}
    for (const [tab,items] of Object.entries(tabItems)) {
      const selItems=items.filter(i=>selections[i.id]?.selected)
      r[tab]={
        total:       items.length,
        totalValue:  items.reduce((s,i)=>s+i.adjustedQty*i.pv,0),
        selectedValue:selItems.reduce((s,i)=>s+(selections[i.id]?.qty??i.adjustedQty)*(selections[i.id]?.pv??i.pv),0),
      }
    }
    return r
  },[tabItems,selections])

  const SPECIAL_TABS = ['dashboard','pesquisa','solicitacoes','transferencias','financeiro','disponibilidade','pedidos','usuarios','pedidos-intelbras','relatorios']
  const isSpecialTab = t => SPECIAL_TABS.includes(t)

  const pendingNotifs = useMemo(()=>{
    const today = todayStr()
    const sentIds = new Set((notifs||[]).map(n=>n.histId))
    return purchaseHistory
      .filter(h => {
        if (!h.fromRequest) return false
        if (!isIntelbrasItem(h.code, rawItems, priceMap, h.brand)) return false   // só Intelbras
        if (sentIds.has(h.id)) return false
        let arr = h.arrivalDate
        if (!arr && h.date && isIntelbrasItem(h.code, rawItems, priceMap, h.brand)) {
          arr = previsaoAntesFaturar(h.date, h.ufOrigem, h.brand).toISOString().slice(0,10)
        }
        if (!arr || arr > today) return false
        const req  = (purchaseRequests||[]).find(r=>r.id===h.fromRequest)
        const name = req?.createdBy || null
        if (!name) return false
        const seller = (users||[]).find(u=>normStr(u.name)===normStr(name))
        return seller && seller.whatsapp
      })
      .map(h => {
        const req = (purchaseRequests||[]).find(r=>r.id===h.fromRequest)
        const seller = (users||[]).find(u=>normStr(u.name)===normStr(req?.createdBy||''))
        let arr = h.arrivalDate
        if (!arr && h.date && isIntelbrasItem(h.code, rawItems, priceMap, h.brand)) {
          arr = previsaoAntesFaturar(h.date, h.ufOrigem, h.brand).toISOString().slice(0,10)
        }
        return { histId:h.id, code:h.code, description:h.description, qty:h.qty, arrivalDate:arr, sellerName:seller.name, whatsapp:seller.whatsapp }
      })
  },[purchaseHistory,purchaseRequests,users,notifs,rawItems,priceMap])

  const curTabItems = useMemo(()=>
    isSpecialTab(activeTab) ? [] : (tabItems[activeTab]||[])
  ,[activeTab,tabItems])

  const toggleSelect = useCallback(id=>setSelections(prev=>({...prev,[id]:{...prev[id],selected:!prev[id]?.selected}})),[])
  const setQty       = useCallback((id,qty)=>setSelections(prev=>({...prev,[id]:{...prev[id],qty:Math.max(0,qty)}})),[])
  const setPv        = useCallback((id,pv)=>setSelections(prev=>({...prev,[id]:{...prev[id],pv:Math.max(0,parseFloat(pv)||0)}})),[])
  const selectAll    = useCallback((ids,val)=>setSelections(prev=>{const n={...prev};ids.forEach(id=>{n[id]={...n[id],selected:val}});return n}),[])

  useEffect(()=>{ if(activeTab==='OUTROS') setGroupByBrand(true) },[activeTab])

  const tabBrands  = useMemo(()=>[...new Set(curTabItems.map(i=>i.brand).filter(Boolean))].sort(),[curTabItems])
  const selInTab   = useMemo(()=>curTabItems.filter(i=>selections[i.id]?.selected).length,[curTabItems,selections])
  const curTabCfg  = TABS_CFG.find(t=>t.id===activeTab)
  const pendingCnt = purchaseRequests.filter(r=>r.status==='PENDENTE').length

  if (!dbReady) return (
    <div style={{display:'flex',alignItems:'center',justifyContent:'center',height:'100vh',background:'var(--bg)',flexDirection:'column',gap:16}}>
      <div style={{width:44,height:44,border:'4px solid var(--border)',borderTopColor:'var(--accent)',borderRadius:'50%',animation:'spin 0.8s linear infinite'}}/>
      <span style={{color:'var(--muted)',fontSize:14}}>Sincronizando dados...</span>
      {syncError && <span style={{color:'var(--warning)',fontSize:12,maxWidth:320,textAlign:'center'}}>⚠ Falha ao conectar com o servidor — usando dados locais</span>}
    </div>
  )

  if (!role) return <LoginScreen onLogin={handleLogin}/>

  const visibleTabs = TABS_CFG.filter(t=>t.roles.includes(role))

  // Mesmos contadores que a sidebar usava — nenhuma contagem nova
  const navBadge = id => {
    if (id==='solicitacoes')   return pendingCnt
    if (id==='transferencias') return transferRequests.filter(t=>t.status==='PENDENTE').length
    if (id==='financeiro')     return purchaseHistory.filter(h=>h.fromRequest).length + orders.filter(o=>o.source==='carteira').length
    if (id==='pedidos')        return purchaseHistory.filter(h=>Math.floor((Date.now()-new Date(h.date).getTime())/86400000)<=90).length
    if (isSpecialTab(id) || !tabSummary[id]) return 0
    return tabSummary[id]?.total ?? 0
  }

  const initials = (userName||'?').trim().split(/\s+/).map(w=>w[0]||'').slice(0,2).join('').toUpperCase() || '?'

  const goTab = tab => {
    setActiveTab(tab)
    sessionStorage.setItem('sc_tab', tab)
    setFilters({search:'',priority:'',brand:'',onlySelected:false,onlyRupturaCritica:false})
    setGroupByBrand(false)
    setShowExport(false)
    setShowOrder(false)
  }

  const SELLER_TABS_NO_DATA = ['pedidos','solicitacoes','transferencias']

  const renderContent = () => {
    if (!processed && role==='GABRIEL') {
      return <UploadPanel onProcess={handleProcess} loading={loading} error={error} dataDate={getDataDate()}/>
    }
    if (!processed && !(role==='SELLER' && SELLER_TABS_NO_DATA.includes(activeTab))) {
      return (
        <div className="table-empty" style={{marginTop:80}}>
          <div className="table-empty-icon">⏳</div>
          <p>Aguardando carregamento dos dados pelo administrador.</p>
          <p style={{marginTop:8,color:'var(--muted2)',fontSize:12}}>Peça ao Gabriel para carregar o relatório de estoque.</p>
        </div>
      )
    }
    if (showUploadPanel) {
      return <UploadPanel onProcess={handleProcess} loading={loading} error={error}
        onCancel={()=>{setShowUploadPanel(false);setError(null)}} dataDate={getDataDate()}/>
    }
    if (activeTab==='dashboard')
      return <Dashboard tabSummary={tabSummary} onGoTab={goTab} caps={caps} purchaseHistory={purchaseHistory} orders={orders}
        tabItems={tabItems} rawItems={rawItems} availMap={availMap} priceMap={priceMap}
        purchaseRequests={purchaseRequests} transferRequests={transferRequests}
        role={role} userName={userName}
        discMap={discMap} faturadoOrders={faturadoOrders} fatRecebidos={fatRecebidos}/>
    if (activeTab==='pesquisa')
      return <ProductSearchTab rawItems={rawItems} priceMap={priceMap} discontinuedMap={discMap}
        purchaseHistory={purchaseHistory} purchaseRequests={purchaseRequests}
        productOverrides={productOverrides} availMap={availMap} role={role} caps={caps}
        orders={orders} onNewTransfer={handleNewTransfer}/>
    if (activeTab==='transferencias')
      return <TransferenciasTab transferRequests={transferRequests}
        onUpdate={handleUpdateTransfers} caps={caps} userName={userName}
        rawItems={rawItems} priceMap={priceMap} discMap={discMap}
        logo={logo||`${import.meta.env.BASE_URL}logo-yes-mocelin.png`}/>
    if (activeTab==='solicitacoes')
      return <SolicitacoesTab purchaseRequests={purchaseRequests}
        onUpdateRequests={reqs=>{setPurchaseRequests(reqs)}} caps={caps} role={role}
        purchaseHistory={purchaseHistory} onUpdateHistory={setPurchaseHistory} priceMap={priceMap} userName={userName} users={users}
        orders={orders}/>
    if (activeTab==='financeiro')
      return <FinancialTab purchaseHistory={purchaseHistory} onUpdateHistory={setPurchaseHistory}
        caps={caps} onDeleteOrder={updated=>setOrders(updated)}
        onAddToOrders={entries=>setOrders(prev=>{const all=[...prev,...entries];saveOrders(all);return all})}
        rawItems={rawItems} priceMap={priceMap} userName={userName}
        orders={orders}/>
    if (activeTab==='disponibilidade')
      return <DisponibilidadeTab rawItems={rawItems} priceMap={priceMap} discontinuedMap={discMap}
        purchaseHistory={purchaseHistory} purchaseRequests={purchaseRequests}
        productOverrides={productOverrides} onUpdateOverrides={setProductOverrides}
        availMap={availMap} onUpdateAvailMap={setAvailMap} onNewRequest={handleNewRequest} caps={caps}/>
    if (activeTab==='encerramentos')
      return <EncerramentosTab discontinuedMap={discMap} rawItems={rawItems} priceMap={priceMap} subsManuais={subsManuais} onSaveSubs={caps.canEdit ? handleSaveSubs : null} userName={userName}/>
    if (activeTab==='pedidos')
      return <PedidosTab purchaseHistory={purchaseHistory} productOverrides={productOverrides} rawItems={rawItems} priceMap={priceMap} purchaseRequests={purchaseRequests} availMap={availMap} orders={orders}/>
    if (activeTab==='usuarios')
      return <UsuariosTab users={users} onUpdateUsers={u=>{setUsers(u);saveUsers(u)}} role={role}/>
    if (activeTab==='pedidos-intelbras')
      return <PedidosIntelbrasTab userName={userName} rawItems={rawItems} priceMap={priceMap}
        orders={orders} onUpdateOrders={updated=>{setOrders(updated);saveOrders(updated)}}
        onUpdateHistory={setPurchaseHistory}
        onRefreshFaturado={()=>loadSupabasePedidosForStatus().then(fo=>setFaturadoOrders(fo||[])).catch(()=>{})}/>
    if (activeTab==='relatorios')
      return <RelatoriosTab role={role} rawItems={rawItems}/>
    return (
      <>
        <div className="page-header">
          <div>
            <h2 className="page-title">{curTabCfg?.icon} {curTabCfg?.label}</h2>
            <p className="page-subtitle">
              {tabSummary[activeTab]?.total??0} itens
              {caps.seePrices&&(tabSummary[activeTab]?.totalValue??0)>0&&` · ${fmtBRL(tabSummary[activeTab].totalValue)}`}
              {caps.seePrices&&(tabSummary[activeTab]?.selectedValue??0)>0&&` · Sel: ${fmtBRL(tabSummary[activeTab].selectedValue)}`}
            </p>
          </div>
          <div style={{display:'flex',gap:8,alignItems:'center'}}>
            {activeTab==='OUTROS'&&(
              <label className="filter-toggle">
                <input type="checkbox" checked={groupByBrand} onChange={e=>setGroupByBrand(e.target.checked)}/>
                <span>Por marca</span>
              </label>
            )}
            {selInTab>0&&activeTab!=='SEM_PRECO'&&caps.canExport&&(
              <>
                <button className="btn btn-secondary btn-sm" onClick={()=>setShowOrder(true)}>🧾 Ordem de compra</button>
                <button className="btn btn-yellow" onClick={()=>setShowExport(true)}>
                  Exportar ({selInTab})
                </button>
                <button
                  className={`btn btn-sm ${savedFeedback?'btn-success':'btn-secondary'}`}
                  onClick={()=>handleSaveOrder(curTabItems,selections,activeTab,availMap,priceMap)}
                  title="Salva o pedido no banco — desconta da sugestão de compra">
                  {savedFeedback?'✅ Salvo!':'💾 Salvar Pedido'}
                </button>
              </>
            )}
          </div>
        </div>
        <FilterBar filters={filters} sort={sort} brands={tabBrands}
          qtdPrioridade={curTabItems.filter(i=>prioridades.has(i.id)).length}
          onFilterChange={setFilters} onSortChange={setSort}
          showBrandFilter={activeTab==='OUTROS'||activeTab==='MANUAL'||activeTab==='SEM_PRECO'}/>
        <ProductTable items={curTabItems} selections={selections}
          filters={filters} sort={sort}
          activeTab={activeTab} groupByBrand={groupByBrand&&activeTab==='OUTROS'}
          caps={caps}
          onToggleSelect={toggleSelect} onSetQty={setQty} onSetPv={setPv} onSelectAll={selectAll}
          prioridades={prioridades}/>
      </>
    )
  }

  return (
    <ColumnPrefsProvider user={userName || role || 'default'}>
    <div className="app">
      <header className="topbar">
        <div className="bar">
          <div className="bar-brand">
            {/* Logo oficial da Yes Mocelin — versão branca, para contraste sobre a barra amarela */}
            <img src={`${import.meta.env.BASE_URL}logo-yes-mocelin-barra-branca.png`} alt="Yes Mocelin" className="bar-logo"/>
            <span className="bar-brand-sub">Compras</span>
            <NatalGorro/>
          </div>

          {(processed || role==='SELLER')&&!showUploadPanel&&(
            <nav className="bar-nav" aria-label="Navegação principal">
              {NAV.map(item=>{
                if (item.kind==='tab') {
                  const tab = visibleTabs.find(t=>t.id===item.id)
                  if (!tab) return null
                  const b = navBadge(tab.id)
                  return (
                    <button key={tab.id} className={`bar-tab${activeTab===tab.id?' active':''}`}
                      onClick={()=>{setOpenMenu(null);goTab(tab.id)}}>
                      <TabIcon id={tab.id} weight={activeTab===tab.id?'bold':'regular'}/>
                      <span>{item.label||tab.label}</span>
                      {b>0&&<span className="bar-badge">{b}</span>}
                    </button>
                  )
                }
                const children = visibleTabs.filter(t=>item.ids.includes(t.id))
                if (!children.length) return null
                const anyActive = children.some(t=>t.id===activeTab)
                const open = openMenu===item.key
                return (
                  <div key={item.key} className="bar-group">
                    <button className={`bar-tab${anyActive?' active':''}`}
                      aria-haspopup="menu" aria-expanded={open}
                      onClick={()=>setOpenMenu(m=>m===item.key?null:item.key)}>
                      <GroupIcon id={item.key} weight={anyActive?'bold':'regular'}/>
                      <span>{item.label}</span>
                      <CaretDown size={12} weight="bold" className="bar-caret"/>
                    </button>
                    {open&&(
                      <div className="bar-menu" role="menu">
                        {children.map(t=>{
                          const b  = navBadge(t.id)
                          const sv = tabSummary[t.id]?.selectedValue??0
                          return (
                            <button key={t.id} role="menuitem"
                              className={`bar-menu-item${activeTab===t.id?' active':''}`}
                              onClick={()=>{setOpenMenu(null);goTab(t.id)}}>
                              <TabIcon id={t.id} size={16}/>
                              <span className="bar-menu-label">{t.label}</span>
                              {b>0&&<span className="bar-menu-count">{b}</span>}
                              {caps.seePrices&&sv>0&&<span className="bar-menu-value">{fmtBRL(sv)}</span>}
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })}
            </nav>
          )}

          <div className="bar-spacer"/>

          <div className="bar-right">
            {saveError&&(
              <button className="bar-alert" onClick={()=>setSaveError(null)}
                aria-label="Falha ao salvar no servidor"
                title={`Falha ao salvar no servidor às ${saveError.at}. Refaça a última ação ou recarregue a página. Clique para ocultar.`}>
                <WarningCircle size={18} weight="fill"/>
              </button>
            )}
            {syncError&&(
              <span className="bar-alert bar-alert-off" aria-label="Offline"
                title="Sem conexão com o servidor — os dados podem estar desatualizados">
                <CloudSlash size={18} weight="fill"/>
              </span>
            )}
            {caps.canUpload&&processed&&!showUploadPanel&&(
              <button className="bar-btn" onClick={()=>{setShowUploadPanel(true);setError(null)}}>
                <UploadSimple size={16}/> Dados
              </button>
            )}
            {caps.canApprove&&(
              <button className="bar-icon" onClick={()=>setShowNotifPanel(true)} title="Notificações de chegada">
                <Bell size={18}/>
                {pendingNotifs.length>0&&<span className="bar-notif-badge">{pendingNotifs.length}</span>}
              </button>
            )}
            <div className="bar-user-wrap">
              <button className="bar-avatar" title={`${userName} · ${role}`}
                aria-haspopup="menu" aria-expanded={openMenu==='user'}
                onClick={()=>setOpenMenu(m=>m==='user'?null:'user')}>
                {initials}
              </button>
              {openMenu==='user'&&(
                <div className="bar-menu bar-menu-right" role="menu">
                  <div className="bar-menu-head">
                    <div className="bar-menu-name">{userName}</div>
                    <div className="bar-menu-role">{role}</div>
                  </div>
                  {visibleTabs.some(t=>t.id==='usuarios')&&(
                    <button className="bar-menu-item" role="menuitem"
                      onClick={()=>{setOpenMenu(null);goTab('usuarios')}}>Usuários</button>
                  )}
                  <button className="bar-menu-item" role="menuitem"
                    onClick={()=>{setOpenMenu(null);handleLogout()}}>Sair</button>
                </div>
              )}
            </div>
          </div>
        </div>
        <NatalLuzes/>
      </header>
      <NatalFundo/>

      <div className="main-layout">
        <main className="content">
          {receivedNotif && (
            <div style={{background:'var(--success-bg)',border:'1px solid var(--success)',borderRadius:'var(--r)',padding:'10px 16px',marginBottom:12,fontSize:13,color:'var(--success)',display:'flex',justifyContent:'space-between',alignItems:'center'}}>
              <span>✅ {receivedNotif} pedido{receivedNotif>1?'s':''} marcado{receivedNotif>1?'s':''} como <strong>recebido{receivedNotif>1?'s':''}</strong> automaticamente: o estoque subiu pelo menos metade da quantidade comprada.</span>
              <button style={{background:'none',border:'none',cursor:'pointer',color:'var(--success)',fontSize:16}} onClick={()=>setReceivedNotif(null)}>✕</button>
            </div>
          )}
          <ErrorBoundary resetKey={activeTab}>{renderContent()}</ErrorBoundary>
          <FichaPanel/>
        </main>
      </div>

      {showExport&&(
        <ExportModal items={curTabItems} selections={selections}
          tabLabel={curTabCfg?.label??''} activeTab={activeTab}
          cityGroup={activeTab==='BELTRAO'?'BELTRAO':activeTab==='TOLEDO'?'TOLEDO':null}
          caps={caps} onClose={()=>setShowExport(false)}/>
      )}
      {showOrder&&(
        <PurchaseOrderModal items={curTabItems} selections={selections}
          tabLabel={curTabCfg?.label??''} activeTab={activeTab} showPrices={!!caps.seePrices}
          logo={logo||`${import.meta.env.BASE_URL}logo-yes-mocelin.png`}
          onClose={()=>setShowOrder(false)}/>
      )}
      {showNotifPanel&&(
        <NotificationsPanel
          pendingNotifs={pendingNotifs}
          onSent={histId=>{
            const n=[...notifs,{histId,sentAt:new Date().toISOString()}]
            setNotifs(n); saveNotifs(n)
          }}
          onClose={()=>setShowNotifPanel(false)}/>
      )}
    </div>
    </ColumnPrefsProvider>
  )
}
