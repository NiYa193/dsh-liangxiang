import { useEffect, useRef, useState, type ReactElement } from 'react'
import { RADIO_PRICE, RADIO_TEXT_LIMIT, type RadioCommand, type RadioState } from '../shared/studio-radio.ts'
import { parseTheaterWallet, type TheaterWallet } from '../shared/theater.ts'
import { randomRequestId } from './request-id.ts'
import { formatMarketIncense } from './market/market-presentation.ts'

const endpoint = '/liangxiang/api/theater'
const labels = {pending:'待审核',approved:'已通过，等播出',aired:'已播出',rejected:'已退稿',cancelled:'已撤回',expired:'名额已释放'}

export function StudioRadio({wallet,onWallet}:{wallet:TheaterWallet | null;onWallet:(next:TheaterWallet)=>void}): ReactElement {
  const [text,setText] = useState(''), [notice,setNotice] = useState(''), [busy,setBusy] = useState(false)
  const revision = useRef(0)
  const pending = useRef<{day:string;text:string;id:string} | null>(null), lock = useRef(false)
  const radio = wallet?.radio
  async function send(command:RadioCommand):Promise<void> {
    if (lock.current) return
    lock.current = true;revision.current++;setBusy(true);setNotice('')
    try {
      const res = await fetch(endpoint+'/radio',{method:'POST',headers:{'content-type':'application/json','x-liangxiang-theater':'radio'},body:JSON.stringify(command)})
      const data = await res.json()
      if (!res.ok) throw Error(typeof data.error === 'string' ? data.error : '未收到回执，请刷新后重试。')
      onWallet(parseTheaterWallet(data))
      if (command.action === 'submit') {setText('');pending.current=null}
    } catch(error) {setNotice(error instanceof Error && !(error instanceof TypeError) ? error.message : '连接中断，重试会核对同一笔。')}
    finally {lock.current=false;setBusy(false)}
  }
  function submit(r:RadioState):void {
    const message = text.trim()
    if (!pending.current || pending.current.day !== r.day || pending.current.text !== message) pending.current={day:r.day,text:message,id:randomRequestId()}
    void send({action:'submit',day:r.day,request_id:pending.current.id,message})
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
    return () => {stop.abort();clearInterval(timer)}
  },[onWallet])
  const reserved = radio?.own?.status === 'pending' || radio?.own?.status === 'approved'
  return <section className="radio-sheet" aria-label="梁友捎话">
    <header><h3>梁友捎话</h3><span>主面板 · 梁小号广播</span></header>
    <p>全社区每天一条。先预留 {formatMarketIncense(RADIO_PRICE)} 炷，审核通过并播出时扣香。</p>
    {!radio ? <p>正在等试演广播台开门。</p> : <>
      <label className="radio-input">想给梁友捎句话<textarea rows={2} maxLength={RADIO_TEXT_LIMIT * 2} value={text} disabled={reserved || radio.used || busy}
        onChange={event => setText([...event.target.value].slice(0,RADIO_TEXT_LIMIT).join(''))}/></label>
      <button className="buy" disabled={busy || !text.trim() || reserved || radio.used || (wallet?.balance ?? 0)<RADIO_PRICE} onClick={() => submit(radio)}>预留 100 万炷并送审</button>
      <p role="status">{notice || (radio.own ? labels[radio.own.status]+' · '+radio.own.message : radio.used ? '今天的广播已播出' : '今天仍可投稿')}</p>
      <p>已预留 {formatMarketIncense(radio.held)} 炷 · 累计实付 {formatMarketIncense(radio.paid)} 炷
        {reserved && radio.own && <button disabled={busy} onClick={() => void send({action:'cancel',day:radio.day,id:radio.own!.id})}>撤回并解冻</button>}</p>
      {radio.editor && <section aria-label="试演审核席"><h3>试演审核席</h3>
        {!radio.queue.length && <p>暂无待处理的捎话</p>}
        {radio.queue.map(item => <div key={item.id} className="radio-review"><p>{item.message}</p>
          {item.status === 'pending' ? <button disabled={busy} onClick={() => void send({action:'approve',id:item.id,day:radio.day})}>审核通过</button>
            : <button className="buy" disabled={busy} onClick={() => void send({action:'air',id:item.id,day:radio.day})}>播出并扣香</button>}
          <button disabled={busy} onClick={() => void send({action:'reject',id:item.id,day:radio.day})}>退稿并解冻</button></div>)}</section>}
    </>}
  </section>
}
