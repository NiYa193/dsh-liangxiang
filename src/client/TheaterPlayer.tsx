import { useEffect, useRef, useState, type ReactElement } from 'react'
import { type TheaterProgram, type TheaterTicket, type TheaterWallet, parseTheaterWallet } from '../shared/theater.ts'
import { LIANGZI_STATE_LABELS } from '../shared/index.ts'
import { LIANGZI_ART } from './liangzi-art.ts'
import { formatMarketIncense } from './market/market-presentation.ts'
import { randomRequestId } from './request-id.ts'
import { SOUND_LEVEL_GAIN, type SoundLevel } from './sound.ts'

const portraits = new Map(Object.entries(LIANGZI_ART).map(([state,src]) => [LIANGZI_STATE_LABELS[state as keyof typeof LIANGZI_ART],src]))
const endpoint = '/liangxiang/api/theater'
type Action = 'intro' | 'buy' | 'replay'
interface Props {
  show: TheaterProgram; ticket?: TheaterTicket | undefined; wallet: TheaterWallet | null; sound: SoundLevel
  scope: string; visible: boolean; queueControl: ReactElement; onEnded(): void
  onWallet(wallet: TheaterWallet): void; onOrdering(busy: boolean): void
}

function decode(player: HTMLVideoElement, url: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const listeners = new AbortController()
    const finish = (ok: boolean) => {
      clearTimeout(timer); listeners.abort()
      if (ok) resolve(); else reject(Error('样片暂时无法播放'))
    }
    const timer = setTimeout(() => finish(false), 20_000)
    player.addEventListener('error', () => finish(false), {once:true,signal:listeners.signal})
    player.addEventListener('loadeddata', () => finish(true), {signal:listeners.signal})
    signal.addEventListener('abort', () => finish(false), {signal:listeners.signal})
    player.src = url
  })
}

export function TheaterPlayer({show,ticket,wallet,sound,scope,visible,queueControl,onEnded,onWallet,onOrdering}:Props): ReactElement {
  const video = useRef<HTMLVideoElement>(null), url = useRef(''), active = useRef<AbortController | null>(null)
  const intro = useRef(false), request = useRef(''), sending = useRef(false)
  const [busy,setBusy] = useState(false), [ready,setReady] = useState(false), [notice,setNotice] = useState('')
  const [failed,setFailed] = useState<Action | null>(null)
  useEffect(() => {
    const player = video.current!
    const pause = () => { if (document.hidden) player.pause() }
    document.addEventListener('visibilitychange',pause)
    return () => {
      document.removeEventListener('visibilitychange',pause); active.current?.abort()
      player.pause(); player.removeAttribute('src'); player.load()
      if (url.current) URL.revokeObjectURL(url.current)
    }
  }, [])
  useEffect(() => {
    if (video.current) { video.current.volume = SOUND_LEVEL_GAIN[sound]; video.current.muted = sound === 0 }
  }, [sound])
  useEffect(() => {
    if (!visible) { video.current?.pause(); if (!sending.current && active.current) { active.current.abort(); setNotice('') } }
  }, [visible])
  async function start(action: Action): Promise<void> {
    const player = video.current
    if (action === 'buy' && ticket) action = 'replay'
    if (!player || document.hidden || !visible || active.current || (action === 'buy' && (!wallet || wallet.balance < show.price))) return
    const stop = new AbortController()
    active.current = stop; setBusy(true); setFailed(null)
    let issued = false
    try {
      if (!ready || !url.current) {
        setNotice('正在备片…')
        const query = new URLSearchParams({id:show.id,version:show.sha256})
        // A Host predating catalog support accepts only the two original IDs without a version parameter.
        if (wallet && !wallet.catalog) query.delete('version')
        const response = await fetch(endpoint + '/media?' + query, {signal:stop.signal})
        if (!response.ok) throw Error('样片暂时无法播放')
        const blob = await response.blob()
        stop.signal.throwIfAborted()
        if (url.current) URL.revokeObjectURL(url.current)
        url.current = URL.createObjectURL(blob)
        await decode(player,url.current,stop.signal)
        setReady(true)
      }
      stop.signal.throwIfAborted()
      if (document.hidden) { setNotice('已备片，请点播放'); return }
      intro.current = action === 'intro'
      player.currentTime = 0
      // A charge is sent only after the actual browser decoder and play() both succeed.
      await player.play()
      stop.signal.throwIfAborted()
      if (action !== 'buy') { setNotice(intro.current ? '引子开演' : '正在放映'); return }
      player.pause(); player.currentTime = 0
      if (document.hidden) { setNotice('已备片，请确认点播'); return }
      sending.current = true; onOrdering(true); setNotice('正在出票…')
      const key = ['liangxiang.theater.order',scope,show.id,show.sha256,show.price].join('.')
      try { if (scope) request.current ||= sessionStorage.getItem(key) ?? '' } catch { /* local fallback */ }
      request.current ||= randomRequestId()
      try { if (scope) sessionStorage.setItem(key,request.current) } catch { /* same intent stays in memory */ }
      const res = await fetch(endpoint + '/order', {method:'POST',signal:stop.signal,
        headers:{'content-type':'application/json','x-liangxiang-theater':'order'},
        body:JSON.stringify({program:show.id,version:show.sha256,price:show.price,request_id:request.current})})
      if (!res.ok) throw Error('回执待确认，可重试')
      const result = parseTheaterWallet(await res.json())
      if (!result.tickets.some(t => t.program === show.id && t.version === show.sha256)) throw Error('回执待确认，可重试')
      stop.signal.throwIfAborted()
      issued = true; onWallet(result)
      try { if (scope) sessionStorage.removeItem(key) } catch { /* server ticket is authoritative */ }
      request.current = ''
      if (!document.hidden) { await player.play(); setNotice('正在放映') }
      else setNotice('已出票')
    } catch (e) {
      if (!stop.signal.aborted) {
        if (issued) setNotice('已出票，点凭票重看')
        else {
          setFailed(action)
          setNotice(sending.current ? '回执待确认，可重试' :
            e instanceof DOMException && e.name === 'NotAllowedError' ? '已备片，请再点播放' : '样片暂时无法播放')
        }
      }
    } finally {
      if (active.current === stop) {
        active.current = null; setBusy(false)
        if (sending.current) { sending.current = false; onOrdering(false) }
      }
    }
  }
  return <>
    <div className="stage">
      {!ready && <div className="film-cover">{portraits.has(show.character) && <img alt="" src={portraits.get(show.character)}/>}<small>{show.character}</small><strong>{show.name}</strong><span>{show.description}</span></div>}
      <video ref={video} style={{visibility:ready && visible ? 'visible' : 'hidden'}} playsInline preload="none" controls={!!ticket && ready}
        aria-label={show.name} onError={() => { if (url.current && !active.current) {setReady(false);setNotice('样片暂时无法播放')} }}
        onTimeUpdate={() => {
          const p = video.current
          if (intro.current && p && p.currentTime >= 1.5) { p.pause(); intro.current=false; setNotice('引子放完了') }
        }} onEnded={() => { if (intro.current) setNotice('引子放完了'); else {setNotice('谢幕');onEnded()} }}/>
    </div>
    <div className="actions">
      <button disabled={busy} onClick={() => void start('intro')}>看引子</button>
      <button className="buy" disabled={busy || (!ticket && (!wallet || wallet.balance < show.price))}
        onClick={() => void start(ticket ? 'replay' : 'buy')}>{ticket ? '凭票重看' : '确认点这场 · ' + formatMarketIncense(show.price) + ' 炷'}</button>
      {queueControl}
    </div>
    <footer className="foot"><span title={ticket?.id}>{ticket
      ? <>私人票根 · {ticket.id.slice(0,8)} · 已付 {formatMarketIncense(ticket.paid)} 炷</>
      : wallet ? <>购票后试演钱包余 {formatMarketIncense(Math.max(0,wallet.balance-show.price))} 炷</> : '正在读取私人票根…'}</span>
      <small role="status" aria-live="polite">{notice}{failed && <button aria-label="重试播放或核对回执" onClick={() => void start(failed)}>重试</button>}</small>
    </footer>
  </>
}
