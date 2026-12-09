import { useState } from 'react'
import { getUsers, fetchLiveUsers, entrarComEmail, definirSenha, sairDoAuth } from '../supabase.js'

// Login: com e-mail (Supabase Auth, o novo) ou com o usuário antigo (lista sc_users), até a virada.
// No primeiro acesso por e-mail, a pessoa troca a senha temporária pela dela.
export default function LoginScreen({ onLogin }) {
  const [user,     setUser]     = useState(()=>{ try{return JSON.parse(localStorage.getItem('sc_remember')||'{}').username||''}catch{return ''} })
  const [pass,     setPass]     = useState('')
  const [err,      setErr ]     = useState('')
  const [remember, setRemember] = useState(()=>!!localStorage.getItem('sc_remember'))
  const [loading,  setLoading]  = useState(false)
  // Primeiro acesso: perfil que ainda precisa trocar a senha temporária.
  const [trocar,   setTrocar]   = useState(null)
  const [nova,     setNova]     = useState('')
  const [nova2,    setNova2]    = useState('')

  const lembrar = uKey => {
    if (remember) localStorage.setItem('sc_remember', JSON.stringify({ username:uKey }))
    else localStorage.removeItem('sc_remember')
  }
  const concluir = (role, name) => {
    sessionStorage.setItem('sc_role', role)
    sessionStorage.setItem('sc_name', name)
    onLogin(role, name)
  }

  const tryLogin = async () => {
    if (loading) return
    const uKey = user.trim().toLowerCase()
    if (!uKey || !pass) { setErr('Preencha o e-mail (ou usuário) e a senha'); return }
    setLoading(true)
    try {
      if (uKey.includes('@')) {
        const perfil = await entrarComEmail(uKey, pass)
        lembrar(uKey)
        if (perfil.trocar_senha) { setTrocar(perfil); setPass(''); return }
        concluir(perfil.papel, perfil.nome)
        return
      }
      // Login antigo (até todos terem o acesso por e-mail). Sessão nova esquecida no navegador
      // sai antes, para o banco não ver os pedidos como de outra pessoa.
      await sairDoAuth()
      const live = await fetchLiveUsers()
      const dynamicUsers = live || getUsers()
      const dynUser = dynamicUsers.find(u => u.active !== false && u.username === uKey)
      if (!dynUser || dynUser.password !== pass) { setErr('Usuário ou senha inválidos'); return }
      lembrar(uKey)
      concluir(dynUser.role || 'SELLER', dynUser.name)
    } catch (e) {
      setErr(e.message || 'Não foi possível entrar')
    } finally {
      setLoading(false)
    }
  }

  const salvarSenha = async () => {
    if (loading) return
    if (nova.length < 8) { setErr('A senha precisa de pelo menos 8 caracteres'); return }
    if (nova !== nova2) { setErr('As duas senhas não são iguais'); return }
    setLoading(true)
    try {
      await definirSenha(nova)
      concluir(trocar.papel, trocar.nome)
    } catch (e) {
      setErr(e.message || 'Não foi possível salvar a senha')
    } finally {
      setLoading(false)
    }
  }

  const cancelarTroca = async () => { await sairDoAuth(); setTrocar(null); setNova(''); setNova2(''); setErr('') }

  const campo = (rotulo, props) => (
    <div className="login-fg">
      <div className="login-fl-row"><span className="login-fl">{rotulo}</span></div>
      <input className="login-input" {...props}/>
    </div>
  )

  return (
    <div className="login-screen">
      <div className="login-card">
        <span className="hc hc-tl"/><span className="hc hc-tr"/>
        <span className="hc hc-bl"/><span className="hc hc-br"/>

        <div className="login-logo-area">
          {/* Logo só é trocado por admin, dentro do sistema (clique no logo do topo) */}
          <img src={`${import.meta.env.BASE_URL}logo-yes-mocelin.png`} alt="Yes Mocelin" className="login-logo-img"/>
        </div>

        {trocar ? (
          <>
            <h1 className="login-title">Crie sua senha</h1>
            <p className="login-sub">Olá, {trocar.nome.split(' ')[0]}. Troque a senha temporária pela sua.</p>
            <div className="login-form">
              {campo('NOVA SENHA', { type:'password', placeholder:'mínimo 8 caracteres', value:nova, autoComplete:'new-password',
                onChange:e=>{setNova(e.target.value);setErr('')}, onKeyDown:e=>e.key==='Enter'&&salvarSenha() })}
              {campo('REPITA A SENHA', { type:'password', placeholder:'••••••••', value:nova2, autoComplete:'new-password',
                onChange:e=>{setNova2(e.target.value);setErr('')}, onKeyDown:e=>e.key==='Enter'&&salvarSenha() })}
              {err && <div className="login-error">{err}</div>}
              <button className="login-btn" onClick={salvarSenha} disabled={loading}>{loading?'SALVANDO…':'SALVAR E ENTRAR'}</button>
              <button className="btn btn-ghost" style={{marginTop:8}} onClick={cancelarTroca} disabled={loading}>Voltar</button>
            </div>
          </>
        ) : (
          <>
            <h1 className="login-title">Bem-vindo</h1>
            <p className="login-sub">Sistema de Compras · Yes Mocelin</p>
            <p style={{fontSize:10,color:'rgba(245,194,0,0.4)',letterSpacing:'0.15em',marginBottom:4}}>v2.1</p>
            <div className="login-form">
              {campo('E-MAIL OU USUÁRIO', { type:'text', placeholder:'seu e-mail da empresa', value:user, autoComplete:'username',
                onChange:e=>{setUser(e.target.value);setErr('')}, onKeyDown:e=>e.key==='Enter'&&tryLogin() })}
              {campo('SENHA', { type:'password', placeholder:'••••••••', value:pass, autoComplete:'current-password',
                onChange:e=>{setPass(e.target.value);setErr('')}, onKeyDown:e=>e.key==='Enter'&&tryLogin() })}
              {err && <div className="login-error">{err}</div>}
              <button className="login-btn" onClick={tryLogin} disabled={loading}>{loading?'ENTRANDO…':'ENTRAR'}</button>
            </div>
          </>
        )}

        <div className="login-footer">
          <div className="ndots">
            <span className="nd nd-g"/>
            <span className="nd nd-y"/>
            <span style={{marginLeft:3,fontSize:10,letterSpacing:'0.1em',color:'var(--muted2)'}}>ONLINE</span>
          </div>
          {!trocar && (
            <label className="login-remember">
              <input type="checkbox" checked={remember} onChange={e=>setRemember(e.target.checked)}
                style={{accentColor:'var(--accent)'}}/>
              LEMBRAR ACESSO
            </label>
          )}
        </div>
      </div>
    </div>
  )
}
