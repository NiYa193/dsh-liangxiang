import { useEffect, useRef, useState, type ReactElement } from 'react'
import { THEATER_PROGRAMS, parseTheaterWallet, type ProgramId, type TheaterWallet } from '../shared/theater.ts'
import { DialogCloseButton } from './DialogCloseButton.tsx'
import { formatMarketIncense } from './market/market-presentation.ts'
import { randomRequestId } from './request-id.ts'
import { SOUND_LEVEL_GAIN, type SoundLevel } from './sound.ts'

const endpoint = '/liangxiang/api/theater'
const styles = `
[data-liangxiang-theater]{width:min(440px,calc(100vw - 24px));max-height:calc(100dvh - 28px);box-sizing:border-box;margin:auto;padding:16px;border:1px solid var(--liangxiang-main-line);border-radius:16px;background:var(--liangxiang-main-paper);color:var(--liangxiang-main-ink);font:13px/1.5 system-ui;box-shadow:0 12px 48px #10223d45;overflow:auto}
[data-liangxiang-theater]::backdrop{background:#15223868}
[data-liangxiang-theater] header,[data-liangxiang-theater] .ticket-line{display:flex;gap:8px;align-items:center;justify-content:space-between}
[data-liangxiang-theater] header h2{margin:0;font-size:18px}
[data-liangxiang-theater] .balance{margin-inline-start:auto;color:var(--liangxiang-main-sub);font-variant-numeric:tabular-nums}
[data-liangxiang-theater] .shows{margin:12px 0 10px;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px}
[data-liangxiang-theater] button:not([data-liangxiang-dialog-close]){font:inherit;cursor:pointer;padding:5px 9px;border:1px solid var(--liangxiang-main-line);border-radius:7px;color:var(--liangxiang-main-deep);background:var(--liangxiang-main-soft)}
[data-liangxiang-theater] .shows button{text-align:start}
[data-liangxiang-theater] .shows span{display:block;color:var(--liangxiang-main-sub);font-size:11px}
[data-liangxiang-theater] button[aria-pressed=true]{outline:1px solid var(--liangxiang-main-blue)}
[data-liangxiang-theater] button.buy{background:var(--liangxiang-main-fill);color:white}
[data-liangxiang-theater] button:disabled{opacity:.55;cursor:default}
[data-liangxiang-theater] .stage{background:#1c293b;border-radius:9px;overflow:hidden;display:grid;place-items:center;aspect-ratio:4/3;width:100%;color:#d5e5fa}
[data-liangxiang-theater] .stage>*{grid-area:1/1}
[data-liangxiang-theater] video{display:block;width:100%;height:100%;max-height:44dvh;object-fit:contain}
[data-liangxiang-theater] .actions{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0}
[data-liangxiang-theater] p{margin:6px 0}
[data-liangxiang-theater] .foot{border-top:1px solid var(--liangxiang-main-line);padding-top:6px;color:var(--liangxiang-main-sub)}
`

export function TheaterDialog({ sound, onClose }: { sound: SoundLevel; onClose(): void }): ReactElement {
  const dialog = useRef<HTMLDialogElement>(null), video = useRef<HTMLVideoElement>(null)
  const [selected, select] = useState<ProgramId>('bell'), [queue, setQueue] = useState<ProgramId | null>(null)
  const [wallet, setWallet] = useState<TheaterWallet | null>(null), [walletError, setWalletError] = useState(false)
  const [url, setUrl] = useState(''), [ready, setReady] = useState(false), [mediaError, setMediaError] = useState(false)
  const [message, setMessage] = useState(''), [busy, setBusy] = useState(false), [attempt, retry] = useState(0)
  const lock = useRef(false), preview = useRef(false), intent = useRef(new Map<ProgramId,string>())
  const show = THEATER_PROGRAMS.find(p => p.id === selected)!
  const ticket = wallet?.tickets.find(t => t.program === selected)
  const other = THEATER_PROGRAMS.find(p => p.id !== selected)!
  useEffect(() => {
    const modal = dialog.current!
    modal.showModal()
    const pause = (): void => { if (document.hidden) video.current?.pause() }
    document.addEventListener('visibilitychange', pause)
    return () => { document.removeEventListener('visibilitychange', pause); video.current?.pause(); modal.close() }
  }, [])
  useEffect(() => {
    const stop = new AbortController()
    setWalletError(false)
    void fetch(endpoint, {signal:stop.signal, cache:'no-store'}).then(async res => {
      if (!res.ok) throw Error()
      const result = parseTheaterWallet(await res.json())
      if (!stop.signal.aborted) setWallet(result)
    }).catch(() => { if (!stop.signal.aborted) setWalletError(true) })
    return () => stop.abort()
  }, [attempt])
  useEffect(() => {
    const stop = new AbortController()
    let objectUrl = ''
    setUrl(''); setReady(false); setMessage(''); setMediaError(false); preview.current = false
    void fetch(endpoint + '/media?id=' + selected, {signal:stop.signal}).then(async res => {
      if (!res.ok) throw Error()
      const file = await res.blob()
      if (!stop.signal.aborted) { objectUrl = URL.createObjectURL(file); setUrl(objectUrl) }
    }).catch(() => { if (!stop.signal.aborted) setMediaError(true) })
    return () => { stop.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [selected, attempt])
  useEffect(() => { if (video.current) { video.current.volume = SOUND_LEVEL_GAIN[sound]; video.current.muted = sound === 0 } }, [sound, url])
  function play(intro: boolean): void {
    const player = video.current
    if (!player || !ready || document.hidden) return
    preview.current = intro
    player.currentTime = 0
    void player.play().catch(() => setMessage('点播放键即可开演。'))
  }
  async function order(): Promise<void> {
    if (lock.current || !wallet || !ready || wallet.balance < show.price) return
    lock.current = true; setBusy(true)
    const request = intent.current.get(selected) ?? randomRequestId()
    intent.current.set(selected, request)
    try {
      const res = await fetch(endpoint + '/order', { method:'POST', headers:{'content-type':'application/json','x-liangxiang-theater':'order'},
        body:JSON.stringify({program:selected, price:show.price, version:show.sha256, request_id:request}) })
      if (!res.ok) throw Error()
      setWallet(parseTheaterWallet(await res.json()))
      setMessage('票根收好啦。'); play(false)
    } catch { setMessage('暂时没收到回执。可重新确认，同一张票只扣一次。') }
    finally { lock.current = false; setBusy(false) }
  }
  function change(id: ProgramId): void {
    if (lock.current || id === selected) return
    video.current?.pause(); setReady(false); setUrl(''); setQueue(q => q === id ? null : q); select(id)
  }
  return <dialog ref={dialog} data-liangxiang-theater="" aria-labelledby="liangxiang-theater-title"
    onCancel={event => {event.preventDefault(); onClose()}} onKeyDown={event => event.stopPropagation()}
    onClick={event => { if (event.target === dialog.current) { const box = dialog.current.getBoundingClientRect()
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) onClose() } }}>
    <style>{styles}</style>
    <header><h2 id="liangxiang-theater-title">大肥鱼点戏台</h2><span className="balance" title={wallet?.balance.toLocaleString('zh-CN')}>试演钱包 <b>{wallet ? formatMarketIncense(wallet.balance) : '—'}</b> 炷</span><DialogCloseButton label="关闭点戏台" onClose={onClose}/></header>
    <div className="shows">{THEATER_PROGRAMS.map(p => <button key={p.id} disabled={busy} aria-pressed={p.id === selected} onClick={() => change(p.id)}>
      <b>{p.name}</b><span>{p.seconds} 秒 · {wallet?.tickets.some(t => t.program === p.id) ? '已有票根' : formatMarketIncense(p.price) + ' 炷'}</span></button>)}</div>
    <div className="stage"><video key={selected + attempt} ref={video} style={{visibility:ready ? 'visible' : 'hidden'}} src={url || undefined} playsInline preload="auto" controls={!!ticket && ready}
      aria-label={show.name} onLoadedData={event => {if (url && event.currentTarget.currentSrc === url) setReady(true)}} onError={() => {if (url) {setMediaError(true); setReady(false)}}}
      onTimeUpdate={() => {if (preview.current && video.current && video.current.currentTime >= 1.5) {video.current.pause(); preview.current = false}}}
      onEnded={() => {if (queue) {change(queue); setQueue(null)} else setMessage('谢幕。凭票根可以随时重看。')}}/>
      {!ready && <span role="status">{mediaError ? '样片暂时无法播放' : '正在备片…'}</span>}</div>
    <p>{show.description}</p>
    <div className="actions"><button disabled={!ready || busy} onClick={() => play(true)}>看引子</button>
      {ticket ? <button className="buy" disabled={!ready} onClick={() => play(false)}>凭票重看</button>
        : <button className="buy" disabled={!ready || busy || !wallet || wallet.balance < show.price} onClick={() => void order()}>{busy ? '正在出票…' : '确认点这场 · ' + formatMarketIncense(show.price) + ' 炷'}</button>}
      <button disabled={busy} onClick={() => setQueue(queue ? null : other.id)}>{queue ? '移出待播' : '下一场排入待播'}</button>
      {(mediaError || walletError) && <button onClick={() => retry(n => n+1)}>重新载入</button>}</div>
    <p className="foot" title={wallet && !ticket ? '购票后余 ' + Math.max(0,wallet.balance - show.price).toLocaleString('zh-CN') + ' 炷' : undefined}>{ticket ? '私人票根 · ' + ticket.id.slice(0,8) + ' · 已付 ' + formatMarketIncense(ticket.paid) + ' 炷' :
      wallet ? '购票后试演钱包余 ' + formatMarketIncense(Math.max(0, wallet.balance - show.price)) + ' 炷 · 仅本人可重看' : walletError ? '试演钱包暂时无法连接。' : '正在读取私人票根…'}</p>
    {queue && <p>待播 · {other.name}</p>}<p role="status">{message}</p>
  </dialog>
}
