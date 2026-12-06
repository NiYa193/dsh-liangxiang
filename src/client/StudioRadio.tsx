import { useEffect, useRef, useState, type ReactElement } from 'react'
import {
  RADIO_PRICE, RADIO_NICKNAME_LIMIT, RADIO_TEXT_LIMIT, radioLength, radioLine,
  validRadioMessage, validRadioNickname, type RadioCommand, type RadioState,
} from '../shared/studio-radio.ts'
import { parseTheaterWallet, type TheaterWallet } from '../shared/theater.ts'
import { randomRequestId } from './request-id.ts'
import { formatMarketIncense } from './market/market-presentation.ts'

const endpoint = '/liangxiang/api/theater'
const labels = {pending:'待审核',approved:'已通过，等播出',aired:'已播出',rejected:'已退稿',cancelled:'已撤回',expired:'名额已释放'}
type Draft = {nickname:string; message:string; request?:{day:string; id:string}}

function readDraft(key: string): Draft {
  try {
    const saved = key && JSON.parse(localStorage.getItem(key) ?? 'null')
    if (saved && typeof saved.nickname === 'string' && typeof saved.message === 'string') {
      const request = saved.request
      return {nickname:saved.nickname, message:saved.message, ...(request && typeof request.day === 'string' &&
        typeof request.id === 'string' && /^[\w-]{8,80}$/.test(request.id) ? {request} : {})}
    }
  } catch { /* Browser storage may be unavailable. */ }
  return {nickname:'', message:''}
}

export function StudioRadio({wallet,onWallet,scope}:{wallet:TheaterWallet | null;onWallet:(next:TheaterWallet)=>void;scope:string}): ReactElement {
  const storageKey = scope ? 'liangxiang.studio.radio.draft.' + scope : ''
  const [draft,setDraft] = useState(() => readDraft(storageKey))
  const [notice,setNotice] = useState(''), [busy,setBusy] = useState(false)
  const latest = useRef(draft), lock = useRef(false), revision = useRef(0)
  const attached = useRef(true)
  const radio = wallet?.radio
  function save(next:Draft):void {
    latest.current = next
    setDraft(next)
    try { if (storageKey) localStorage.setItem(storageKey, JSON.stringify(next)) }
    catch { /* Edits remain available in this view. */ }
  }
  function edit(field:'nickname'|'message',value:string):void {
    setNotice('')
    save({nickname:latest.current.nickname,message:latest.current.message,[field]:value})
  }
  useEffect(() => {
    attached.current = true
    function sync(event:StorageEvent):void {
      if (storageKey && event.key === storageKey) {
        latest.current = readDraft(storageKey)
        setDraft(latest.current)
      }
    }
    window.addEventListener('storage',sync)
    return () => { attached.current = false; window.removeEventListener('storage',sync) }
  },[storageKey])
  async function send(command:RadioCommand):Promise<void> {
    if (lock.current) return
    lock.current = true
    revision.current++
    setBusy(true)
    setNotice('')
    try {
      const res = await fetch(endpoint+'/radio',{method:'POST',headers:{'content-type':'application/json','x-liangxiang-theater':'radio'},body:JSON.stringify(command)})
      const data = await res.json()
      if (!res.ok) throw Error(typeof data.error === 'string' ? data.error : '未收到回执，请刷新后重试。')
      const next = parseTheaterWallet(data)
      if (!attached.current) return
      onWallet(next)
      if (command.action === 'submit' && latest.current.request?.id === command.request_id) {
        save({nickname:latest.current.nickname, message:''})
      }
    } catch(error) {
      if (attached.current) setNotice(error instanceof Error && !(error instanceof TypeError) ? error.message : '连接中断，重试会核对同一笔。')
    } finally {
      lock.current=false
      if (attached.current) setBusy(false)
    }
  }
  function submit(r:RadioState):void {
    const current = latest.current
    if (lock.current || !validRadioNickname(current.nickname) || !validRadioMessage(current.message)) return
    const id = current.request?.day === r.day ? current.request.id : randomRequestId()
    save({...current,request:{day:r.day,id}})
    void send({action:'submit',day:r.day,request_id:id,nickname:current.nickname.trim(),message:current.message.trim()})
  }
  useEffect(() => {
    const stop = new AbortController()
    async function refresh():Promise<void> {
      if (lock.current || document.hidden) return
      const requested = ++revision.current
      try {
        const res = await fetch(endpoint,{signal:stop.signal,cache:'no-store'})
        if (res.ok) {
          const data = parseTheaterWallet(await res.json())
          if (requested === revision.current && !stop.signal.aborted) onWallet(data)
        }
      } catch { /* Keep the last verified receipt. */ }
    }
    const timer=setInterval(() => void refresh(),8000)
    document.addEventListener('visibilitychange',refresh)
    return () => {stop.abort();clearInterval(timer);document.removeEventListener('visibilitychange',refresh)}
  },[onWallet])
  const reserved = radio?.own?.status === 'pending' || radio?.own?.status === 'approved'
  const nickname = draft.nickname.trim(), message = draft.message.trim()
  const badName = !!nickname && !validRadioNickname(draft.nickname)
  const badMessage = !!message && !validRadioMessage(draft.message)
  const status = !radio ? '正在读取今日名额' : radio.used ? '今日已播出，可先写明日草稿' :
    radio.booked ? '今日已有定稿，可先写下一条' : reserved ? '稿件已送审，可另写下一条' :
    (wallet?.balance ?? 0) < RADIO_PRICE ? '试演余香不足，可先留草稿' : '今日可投稿'
  const ready = !!radio && !busy && !reserved && !radio.used && !radio.booked &&
    (wallet?.balance ?? 0) >= RADIO_PRICE && validRadioNickname(draft.nickname) && validRadioMessage(draft.message)
  return <section className="radio-sheet" aria-label="梁友捎话">
    <header><h3>梁友捎话</h3><span>主面板 · 梁小号广播</span></header>
    <p>全社区每天一条。送审预留 {formatMarketIncense(RADIO_PRICE)} 炷，播出时扣香。</p>
    <div className="radio-fields">
      <label className="radio-input"><span>昵称 <small>{radioLength(nickname)}/{RADIO_NICKNAME_LIMIT}</small></span>
        <input aria-label="广播昵称" autoComplete="off" maxLength={128} aria-invalid={badName} value={draft.nickname}
          onChange={event => edit('nickname',event.target.value)}/></label>
      <label className="radio-input"><span>捎话内容 <small>{radioLength(message)}/{RADIO_TEXT_LIMIT}</small></span>
        <input aria-label="捎话内容" autoComplete="off" maxLength={512} aria-invalid={badMessage} value={draft.message}
          onChange={event => edit('message',event.target.value)}/></label>
    </div>
    <p className="radio-preview" aria-label="播出预览"><span>播出预览</span> {radioLine({nickname:nickname || '昵称',message:message || '你的捎话'})}</p>
    <p className="radio-status" role="status">{notice || (badName ? '昵称限 8 个字，请避开冒号。' : badMessage ? '正文限 24 个字，请精简后送审。' : status)}</p>
    <button className="buy" disabled={!ready} onClick={() => radio && submit(radio)}>{busy ? '正在核对…' : '预留 100 万炷并送审'}</button>
    {radio && <>
      <p>已预留 {formatMarketIncense(radio.held)} 炷 · 累计实付 {formatMarketIncense(radio.paid)} 炷</p>
      {radio.own && <p className="radio-receipt">{labels[radio.own.status]} · {radioLine(radio.own)}{' '}
        {reserved && <button disabled={busy} onClick={() => void send({action:'cancel',day:radio.day,id:radio.own!.id})}>撤回并解冻</button>}</p>}
      {radio.editor && <section aria-label="试演审核席"><h3>试演审核席</h3>
        {!radio.queue.length && <p>暂无待处理的捎话</p>}
        {radio.queue.map(item => <div key={item.id} className="radio-review"><p>{radioLine(item)}</p>
          {item.status === 'pending' ? <button disabled={busy} onClick={() => void send({action:'approve',id:item.id,day:radio.day})}>审核通过</button>
            : <button className="buy" disabled={busy} onClick={() => void send({action:'air',id:item.id,day:radio.day})}>播出并扣香</button>}
          <button disabled={busy} onClick={() => void send({action:'reject',id:item.id,day:radio.day})}>退稿并解冻</button></div>)}</section>}
    </>}
  </section>
}
