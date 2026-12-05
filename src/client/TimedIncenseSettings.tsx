import { useRef, useState, type ReactElement } from 'react'
import { VOTE_COUNT_MAX } from '../domain/vote.ts'
import { MAX_INTERVAL_MINUTES, type IncenseSchedule } from '../shared/day-end.ts'
import { color } from './theme.ts'

export function TimedIncenseSettings({ schedule, disabled, onSave }: {
  schedule: IncenseSchedule, disabled: boolean, onSave: (plan: IncenseSchedule) => Promise<boolean>
}): ReactElement {
  const dialog = useRef<HTMLDialogElement>(null)
  const [error, setError] = useState(false)
  const field = { width: '5em', color: 'inherit', background: color.bgSubtle, border: `1px solid ${color.border}`, borderRadius: 5, padding: 3 }
  return <>
    <button type="button" disabled={disabled} aria-label="设置上香间隔和数量" aria-haspopup="dialog"
      style={{ position: 'absolute', right: 3, bottom: 3, padding: '2px 3px', border: 0, background: 'transparent', color: color.textSecondary, fontSize: 10 }}
      onClick={() => { setError(false); dialog.current?.querySelector('form')?.reset(); dialog.current?.showModal() }}>调节</button>
    <dialog ref={dialog} aria-label="定时上香设置" onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
      style={{ maxWidth: 'min(240px, 90vw)', color: color.textPrimary, background: color.bgLayer,
        border: `1px solid ${color.border}`, borderRadius: 12, padding: 14, fontSize: 12 }}>
      <form onSubmit={async event => {
        event.preventDefault()
        const data = new FormData(event.currentTarget)
        const saved = await onSave({ intervalMinutes: Number(data.get('minutes')), amount: Number(data.get('amount')) })
        if (saved) dialog.current?.close()
        else setError(true)
      }}>
        <strong>定时上香</strong>
        <p><label>每 <input name="minutes" type="number" required min={1} max={MAX_INTERVAL_MINUTES} defaultValue={schedule.intervalMinutes} style={field} /> 分钟</label></p>
        <p><label>最多 <input name="amount" type="number" required min={1} max={VOTE_COUNT_MAX} defaultValue={schedule.amount} style={field} /> 炷</label></p>
        <p>按余香和当时额度上香，错过的次数跳过。</p>
        {error && <p role="alert">设置未保存，请重试。</p>}
        <div style={{ display: 'flex', justifyContent: 'end', gap: 8 }}>
          <button type="button" onClick={() => dialog.current?.close()}>取消</button>
          <button type="submit" disabled={disabled}>保存</button>
        </div>
      </form>
    </dialog>
  </>
}
