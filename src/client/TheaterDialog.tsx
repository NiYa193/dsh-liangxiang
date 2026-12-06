import { StudioRadio } from './StudioRadio.tsx'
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
[data-liangxiang-theater] header{display:flex;gap:8px;align-items:center;justify-content:space-between}
[data-liangxiang-theater] header h2{margin:0;white-space:nowrap;font-size:18px}
[data-liangxiang-theater] .balance{margin-inline-start:auto;color:var(--liangxiang-main-sub);font-variant-numeric:tabular-nums;text-align:end}
[data-liangxiang-theater] .balance b{white-space:nowrap}
[data-liangxiang-theater] .shows{margin:12px 0 10px;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px}
[data-liangxiang-theater] button:not([data-liangxiang-dialog-close]){font:inherit;cursor:pointer;padding:5px 9px;border:1px solid var(--liangxiang-main-line);border-radius:7px;color:var(--liangxiang-main-deep);background:var(--liangxiang-main-soft)}
[data-liangxiang-theater] .shows button{text-align:start}
[data-liangxiang-theater] .shows span{display:block;color:var(--liangxiang-main-sub);font-size:11px}
[data-liangxiang-theater] button[aria-pressed=true]{outline:1px solid var(--liangxiang-main-blue)}
[data-liangxiang-theater] button.buy{background:var(--liangxiang-main-fill);color:white}
[data-liangxiang-theater] button:disabled{opacity:.55;cursor:default}
[data-liangxiang-theater] .stage{position:relative;background:#1c293b;border-radius:9px;overflow:hidden;display:grid;place-items:center;aspect-ratio:4/3;width:100%;max-height:44dvh;color:#d5e5fa}
[data-liangxiang-theater] video{position:absolute;inset:0;display:block;width:100%;height:100%;object-fit:contain}
[data-liangxiang-theater] .actions{display:grid;grid-template-columns:minmax(0,.85fr) minmax(0,1.65fr) minmax(0,1fr);gap:6px;margin:10px 0}
[data-liangxiang-theater] .actions button{min-width:0;padding:5px 2px;white-space:nowrap;font-size:12px}
[data-liangxiang-theater] p{margin:6px 0}
[data-liangxiang-theater] .foot{display:grid;grid-template-columns:minmax(0,1fr) max-content;align-items:center;gap:6px;box-sizing:content-box;height:26px;border-top:1px solid var(--liangxiang-main-line);padding-top:5px;color:var(--liangxiang-main-sub);font-size:12px;line-height:16px}
[data-liangxiang-theater] .foot small{color:var(--liangxiang-main-deep);font:inherit}
[data-liangxiang-theater] .foot button{padding:2px 5px;font-size:12px}
[data-liangxiang-theater] .studio-sections{display:flex;gap:4px;margin:8px 0 0;border-bottom:1px solid var(--liangxiang-main-line)}
[data-liangxiang-theater] .studio-sections button{border:0;border-bottom:2px solid transparent;border-radius:0;background:transparent;outline:0}
[data-liangxiang-theater] .studio-sections button[aria-pressed=true]{border-color:var(--liangxiang-main-blue);font-weight:650}
[data-liangxiang-theater] .studio-sections button:focus-visible{outline:2px solid var(--liangxiang-main-blue);outline-offset:-2px}
[data-liangxiang-theater] .studio-body{position:relative;display:flow-root}
[data-liangxiang-theater] .radio-sheet{position:absolute;inset:0;overflow:auto;padding:10px 2px}
[data-liangxiang-theater] .radio-sheet h3{margin:3px 0;font-size:14px}
[data-liangxiang-theater] .radio-sheet label{font-size:12px}
[data-liangxiang-theater] .radio-fields{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.8fr);gap:9px;margin:10px 0}
[data-liangxiang-theater] .radio-input{display:grid;gap:4px;min-width:0}
[data-liangxiang-theater] .radio-input>span{display:flex;justify-content:space-between;align-items:baseline;gap:4px}
[data-liangxiang-theater] .radio-input small,[data-liangxiang-theater] .radio-sheet header>span{color:var(--liangxiang-main-sub);font-variant-numeric:tabular-nums}
[data-liangxiang-theater] .radio-input input{box-sizing:border-box;width:100%;min-width:0;padding:6px 8px;border:1px solid var(--liangxiang-main-line);border-radius:7px;background:var(--liangxiang-main-paper);color:inherit;font:inherit}
[data-liangxiang-theater] .radio-input input:focus-visible{outline:2px solid var(--liangxiang-main-blue);outline-offset:1px}
[data-liangxiang-theater] .radio-preview{padding:5px 8px;border-radius:6px;background:var(--liangxiang-main-soft);overflow-wrap:anywhere}
[data-liangxiang-theater] .radio-preview span,[data-liangxiang-theater] .radio-status{color:var(--liangxiang-main-sub);font-size:12px}
[data-liangxiang-theater] .radio-receipt,[data-liangxiang-theater] .radio-review{overflow-wrap:anywhere}
[data-liangxiang-theater] .radio-review{border-top:1px solid var(--liangxiang-main-line);padding:4px 0}
[data-liangxiang-theater] .radio-sheet button+button{margin-inline-start:6px}
@media(max-width:400px){[data-liangxiang-theater] header h2{font-size:16px}[data-liangxiang-theater] .balance{display:grid;font-size:12px;line-height:16px}[data-liangxiang-theater] .foot{height:32px}[data-liangxiang-theater] .actions{gap:4px}}

`

export function TheaterDialog({ sound, onClose, scope }: { sound: SoundLevel; onClose(): void; scope:string }): ReactElement {
  const dialog = useRef<HTMLDialogElement>(null), video = useRef<HTMLVideoElement>(null)
  const [section,setSection] = useState<'film'|'radio'>('film')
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
    void player.play().catch(() => setMessage('请再点播放'))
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
      setMessage('已出票'); play(false)
    } catch { setMessage('回执待确认，可重试') }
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
    <header><h2 id="liangxiang-theater-title">梁友放映台</h2><span className="balance" title={wallet?.balance.toLocaleString('zh-CN')}><span>试演可用</span> <b>{wallet ? formatMarketIncense(wallet.balance) : '—'} 炷</b></span><DialogCloseButton label="关闭放映台" onClose={onClose}/></header>
    <nav className="studio-sections" aria-label="放映台栏目"><button aria-pressed={section==='film'} onClick={() => setSection('film')}>节目点播</button>
      <button aria-pressed={section==='radio'} onClick={() => {video.current?.pause();setSection('radio')}}>梁友广播</button></nav>
    <div className="studio-body"><div className="film-sheet" aria-hidden={section!=='film'} ref={el => {if (el) el.inert = section !== 'film'}} style={{visibility:section==='film'?'visible':'hidden'}}>
    <div className="shows">{THEATER_PROGRAMS.map(p => <button key={p.id} disabled={busy} aria-pressed={p.id === selected} onClick={() => change(p.id)}>
      <b>{p.name}</b><span>{p.seconds} 秒 · {wallet?.tickets.some(t => t.program === p.id) ? '已有票根' : formatMarketIncense(p.price) + ' 炷'}</span></button>)}</div>
    <div className="stage"><video key={selected + attempt} ref={video} style={{visibility:ready && section==='film' ? 'visible' : 'hidden'}} src={url || undefined} playsInline preload="auto" controls={!!ticket && ready}
      aria-label={show.name} onLoadedData={event => {if (url && event.currentTarget.currentSrc === url) setReady(true)}} onError={() => {if (url) {setMediaError(true); setReady(false)}}}
      onPlaying={() => setMessage(preview.current ? '引子开演' : '正在放映')}
      onTimeUpdate={() => {
        if (preview.current && video.current && video.current.currentTime >= 1.5) {
          video.current.pause(); preview.current = false; setMessage('引子放完了')
        }
      }}
      onEnded={() => {if (queue) change(queue); else setMessage('谢幕')}}/>
      {!ready && <span role="status">{mediaError ? '样片暂时无法播放' : '正在备片…'}</span>}</div>
    <p>{show.description}</p>
    <div className="actions"><button disabled={!ready || busy} onClick={() => play(true)}>看引子</button>
      {ticket ? <button className="buy" disabled={!ready} onClick={() => play(false)}>凭票重看</button>
        : <button className="buy" disabled={!ready || busy || !wallet || wallet.balance < show.price} onClick={() => void order()}>{busy ? '正在出票…' : '确认点这场 · ' + formatMarketIncense(show.price) + ' 炷'}</button>}
      <button disabled={busy} aria-pressed={queue !== null} aria-label={`${queue ? '移出待播' : '排下一场'}：${other.name}`}
        onClick={() => setQueue(queue ? null : other.id)}>{queue ? '移出待播' : '排下一场'}</button>
    </div>
    <footer className="foot">
      <span title={ticket?.id ?? (wallet ? '购票后余 ' + Math.max(0,wallet.balance - show.price).toLocaleString('zh-CN') + ' 炷' : undefined)}>
        {ticket ? <>私人票根 · {ticket.id.slice(0,8)} · 已付 {formatMarketIncense(ticket.paid)} 炷</> :
          wallet ? <>购票后试演钱包余 {formatMarketIncense(Math.max(0,wallet.balance - show.price))} 炷</> :
          walletError ? '试演钱包暂时无法连接' : '正在读取私人票根…'}
      </span>
      {mediaError || walletError
        ? <button onClick={() => retry(n => n+1)}>重新载入</button>
        : <small role="status" aria-live="polite">{message}</small>}
    </footer></div>
      {section==='radio' && <StudioRadio wallet={wallet} scope={scope} onWallet={setWallet}/>}
    </div>
  </dialog>
}
