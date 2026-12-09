import { useEffect, useState } from 'react'
import { adminUsuarios } from '../supabase.js'

const CARGOS = { SELLER:'Vendedor', GERENCIA:'Gerência', GABRIEL:'Gabriel', ADMIN:'Admin' }
const LINK_SISTEMA = 'https://sistema-compras-yes-mocelin.onrender.com/app/'

// Acessos do login novo (e-mail da empresa, Supabase Auth). Só o Gabriel, logado pelo e-mail,
// administra: a função admin-usuarios confere isso no servidor.
export default function AcessosEmail({ usuariosAntigos }) {
  const [perfis,  setPerfis]  = useState(null)
  const [erro,    setErro]    = useState('')
  const [form,    setForm]    = useState(null)
  const [senha,   setSenha]   = useState(null) // { nome, email, whatsapp, senha }
  const [salvando,setSalvando]= useState(false)

  const carregar = () => adminUsuarios('listar').then(r=>{ setPerfis(r.perfis); setErro('') }).catch(e=>{ setPerfis(null); setErro(e.message) })
  useEffect(()=>{ carregar() },[])

  const ligados = new Set((perfis||[]).map(p=>p.usuario).filter(Boolean))
  const semAcesso = (usuariosAntigos||[]).filter(u=>u.active!==false && !ligados.has(u.username))

  const abrir = u => setForm({ nome:u?.name||'', email:'', papel:u?.role||'SELLER', usuario:u?.username||'', whatsapp:u?.whatsapp||'' })

  const criar = async () => {
    setSalvando(true)
    try {
      const r = await adminUsuarios('criar', form)
      setSenha({ nome:form.nome, email:form.email.trim().toLowerCase(), whatsapp:form.whatsapp, senha:r.senhaTemporaria })
      setForm(null); carregar()
    } catch (e) { setErro(e.message) } finally { setSalvando(false) }
  }
  const novaSenha = async p => {
    if (!window.confirm(`Gerar uma nova senha temporária para ${p.nome}? A senha atual dele deixa de valer.`)) return
    try { const r = await adminUsuarios('nova_senha', { user_id:p.user_id }); setSenha({ nome:p.nome, email:p.email, whatsapp:p.whatsapp, senha:r.senhaTemporaria }) }
    catch (e) { setErro(e.message) }
  }
  const atualizar = async (p, mudar) => {
    try { await adminUsuarios('atualizar', { user_id:p.user_id, ...mudar }); carregar() } catch (e) { setErro(e.message) }
  }

  const textoZap = s => `Olá, ${s.nome.split(' ')[0]}! Seu acesso ao Sistema de Compras: ${LINK_SISTEMA} · e-mail: ${s.email} · senha temporária: ${s.senha} (no primeiro acesso você cria a sua).`

  if (erro && !perfis) return (
    <div className="page-header" style={{marginBottom:16}}>
      <div>
        <h3 className="page-title" style={{fontSize:16}}>Acessos com e-mail (login novo)</h3>
        <p className="page-subtitle">{/401|Entre/.test(erro) ? 'Para criar e gerenciar os acessos novos, saia e entre com o seu e-mail da empresa.' : erro}</p>
      </div>
    </div>
  )
  if (!perfis) return <p className="page-subtitle" style={{marginBottom:16}}>Carregando acessos…</p>

  return (
    <div style={{marginBottom:28}}>
      <div className="page-header">
        <div>
          <h3 className="page-title" style={{fontSize:16}}>Acessos com e-mail (login novo)</h3>
          <p className="page-subtitle">{perfis.length} com acesso novo · {semAcesso.length} ainda só no login antigo</p>
        </div>
        <button className="btn btn-yellow" onClick={()=>abrir(null)}>+ Novo acesso</button>
      </div>
      {erro && <div className="login-error" style={{marginBottom:8}}>{erro}</div>}

      <div className="table-scroll">
        <table className="product-table">
          <thead><tr><th>Nome</th><th>E-mail</th><th>Cargo</th><th>Situação</th><th>Ativo</th><th>Ações</th></tr></thead>
          <tbody>
            {perfis.map((p,i)=>(
              <tr key={p.user_id} style={{background:i%2===0?'var(--card)':'var(--surface)',opacity:p.ativo?1:.5}}>
                <td><strong>{p.nome}</strong>{p.usuario&&<div className="mono" style={{fontSize:11}}>antes: {p.usuario}</div>}</td>
                <td className="mono">{p.email}</td>
                <td>
                  <select className="filter-select" value={p.papel} onChange={e=>atualizar(p,{papel:e.target.value})}>
                    {Object.entries(CARGOS).map(([k,v])=><option key={k} value={k}>{v}</option>)}
                  </select>
                </td>
                <td>{p.trocar_senha?'Ainda não criou a senha':'Senha criada'}</td>
                <td><input type="checkbox" checked={p.ativo} onChange={()=>atualizar(p,{ativo:!p.ativo})}/></td>
                <td><button className="btn btn-sm btn-ghost" onClick={()=>novaSenha(p)}>Nova senha temporária</button></td>
              </tr>
            ))}
            {semAcesso.map((u,i)=>(
              <tr key={'a'+u.id} style={{background:(perfis.length+i)%2===0?'var(--card)':'var(--surface)'}}>
                <td><strong>{u.name}</strong><div className="mono" style={{fontSize:11}}>usuário antigo: {u.username}</div></td>
                <td>—</td><td>{CARGOS[u.role]||u.role}</td><td>Só no login antigo</td><td/>
                <td><button className="btn btn-sm btn-yellow" onClick={()=>abrir(u)}>Criar acesso</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {form && (
        <div className="modal-overlay" onClick={e=>e.target===e.currentTarget&&setForm(null)}>
          <div className="modal">
            <div className="modal-header">
              <div><h2 className="modal-title">Novo acesso com e-mail</h2></div>
              <button className="modal-close" onClick={()=>setForm(null)}>✕</button>
            </div>
            <div className="modal-body">
              {[['nome','Nome completo','text'],['email','E-mail da empresa','email'],['whatsapp','WhatsApp (DDD + número)','text']].map(([k,l,t])=>(
                <div className="form-field" key={k}>
                  <label>{l}{k!=='whatsapp'&&<span style={{color:'var(--danger)'}}> *</span>}</label>
                  <input className="login-input" type={t} value={form[k]} placeholder={k==='email'?'nome@yesmocelin.com.br':l}
                    onChange={e=>setForm(f=>({...f,[k]:e.target.value}))}/>
                </div>
              ))}
              <div className="form-field">
                <label>Cargo</label>
                <select className="filter-select" style={{width:'100%'}} value={form.papel} onChange={e=>setForm(f=>({...f,papel:e.target.value}))}>
                  {Object.entries(CARGOS).map(([k,v])=><option key={k} value={k}>{v}</option>)}
                </select>
              </div>
              {form.usuario && <p className="page-subtitle">Vai substituir o usuário antigo “{form.usuario}”.</p>}
            </div>
            <div className="modal-actions">
              <button className="btn btn-yellow" onClick={criar} disabled={salvando||!form.nome.trim()||!form.email.trim()}>{salvando?'Criando…':'Criar acesso'}</button>
              <button className="btn btn-ghost" onClick={()=>setForm(null)}>Cancelar</button>
            </div>
          </div>
        </div>
      )}

      {senha && (
        <div className="modal-overlay">
          <div className="modal">
            <div className="modal-header"><div><h2 className="modal-title">Senha temporária de {senha.nome.split(' ')[0]}</h2></div></div>
            <div className="modal-body">
              <p>Passe para a pessoa. Ela entra com <strong>{senha.email}</strong> e esta senha, e cria a dela no primeiro acesso. Ela não aparece de novo.</p>
              <p className="mono" style={{fontSize:22,letterSpacing:'0.08em',userSelect:'all'}}>{senha.senha}</p>
            </div>
            <div className="modal-actions">
              <button className="btn btn-yellow" onClick={()=>navigator.clipboard?.writeText(textoZap(senha)).catch(()=>{})}>Copiar mensagem</button>
              {senha.whatsapp && <a className="btn btn-ghost" href={`https://wa.me/55${senha.whatsapp.replace(/\D/g,'')}?text=${encodeURIComponent(textoZap(senha))}`} target="_blank" rel="noreferrer">Enviar no WhatsApp</a>}
              <button className="btn btn-ghost" onClick={()=>setSenha(null)}>Fechar</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
