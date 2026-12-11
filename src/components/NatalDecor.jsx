// Decoração de Natal — some sozinha depois de NATAL_ATE (horário local do navegador).
// Estilos: 'luzes' (pisca-pisca sob a barra), 'neve' (pisca-pisca + neve leve), 'festa' (neve + faixa de boas festas).
// Para testar outro estilo sem publicar: ?natal=luzes | neve | festa | off
import { useMemo } from 'react'

export const NATAL_ESTILO = 'festa'
const NATAL_ATE = new Date(2026, 11, 18, 23, 59, 59)   // aparece até o fim do dia 18/12/2026

function estiloAtivo() {
  const q = new URLSearchParams(window.location.search).get('natal')
  if (q === 'off') return null
  if (q && ['luzes', 'neve', 'festa'].includes(q)) return q
  return new Date() <= NATAL_ATE ? NATAL_ESTILO : null
}

const CORES = ['#e53935', '#43a047', '#1e88e5', '#fdd835', '#fb8c00', '#8e24aa']

function PiscaPisca() {
  const n = 48
  return (
    <div className="natal-luzes" aria-hidden="true">
      <svg className="natal-fio" viewBox="0 0 1000 20" preserveAspectRatio="none">
        <path d={Array.from({ length: n }, (_, i) => {
          const x0 = i * 1000 / n, x1 = (i + 1) * 1000 / n
          return `${i ? '' : 'M0 2 '}Q${(x0 + x1) / 2} 14 ${x1} 2`
        }).join(' ')} fill="none" stroke="#2e3b2e" strokeWidth="1.5" vectorEffect="non-scaling-stroke"/>
      </svg>
      {Array.from({ length: n }, (_, i) => (
        <span key={i} className="natal-lampada"
          style={{ left: `${(i + .5) * 100 / n}%`, '--c': CORES[i % CORES.length], animationDelay: `${(i % 3) * .5}s` }}/>
      ))}
    </div>
  )
}

function Neve() {
  const flocos = useMemo(() => Array.from({ length: 40 }, () => ({
    left: Math.random() * 100, size: 4 + Math.random() * 5, dur: 9 + Math.random() * 10,
    delay: -Math.random() * 19, drift: (Math.random() - .5) * 60, op: .35 + Math.random() * .4,
  })), [])
  return (
    <div className="natal-neve" aria-hidden="true">
      {flocos.map((f, i) => (
        <span key={i} style={{ left: `${f.left}%`, width: f.size, height: f.size, opacity: f.op,
          animationDuration: `${f.dur}s`, animationDelay: `${f.delay}s`, '--drift': `${f.drift}px` }}/>
      ))}
    </div>
  )
}

export function NatalLuzes() {
  const e = estiloAtivo()
  return e ? <PiscaPisca/> : null
}

export function NatalFundo() {
  const e = estiloAtivo()
  if (!e) return null
  return (
    <>
      {(e === 'neve' || e === 'festa') && <Neve/>}
      {e === 'festa' && (
        <div className="natal-faixa">
          🎄 Boas festas, equipe YES MOCELIN! Obrigado pelo ano de trabalho. 🎁
        </div>
      )}
    </>
  )
}

export function NatalGorro() {
  return estiloAtivo() ? <span className="natal-gorro" aria-hidden="true">🎅</span> : null
}
