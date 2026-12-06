export const RADIO_PRICE = 1_000_000
export const RADIO_TEXT_LIMIT = 40
const statuses = ['pending', 'approved', 'aired', 'rejected', 'cancelled', 'expired'] as const
export type RadioStatus = typeof statuses[number]
export type RadioCommand =
  | { action:'submit'; day:string; request_id:string; message:string }
  | { action:'cancel' | 'approve' | 'reject' | 'air'; day:string; id:string }
export interface RadioItem { id:string; message:string; status:RadioStatus }
export interface RadioState {
  day:string; held:number; paid:number; used:boolean; editor:boolean
  own:RadioItem | null; live:RadioItem | null; queue:RadioItem[]
}
export function parseRadioCommand(value: unknown): RadioCommand {
  const v = value as Record<string,unknown> | null
  if (!v || typeof v.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v.day)) throw Error('请刷新今天的广播。')
  if (v.action === 'submit') {
    if (Object.keys(v).length !== 4 || typeof v.request_id !== 'string' || !/^[\w-]{8,80}$/.test(v.request_id)
      || typeof v.message !== 'string' || !v.message.trim() || [...v.message.trim()].length > RADIO_TEXT_LIMIT
      || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v.message)) throw Error('请写一行 1 至 40 字的捎话。')
    return {action:'submit', day:v.day, request_id:v.request_id, message:v.message.trim()}
  }
  if ((v.action === 'cancel' || v.action === 'approve' || v.action === 'reject' || v.action === 'air') &&
      Object.keys(v).length === 3 && typeof v.id === 'string' && /^[\w-]{8,80}$/.test(v.id)) return {action:v.action,day:v.day,id:v.id}
  throw Error('广播操作无效。')
}
export function parseRadioState(value: unknown): RadioState {
  const v = value as RadioState | null
  function item(x: RadioItem): boolean {
    return !!x && typeof x.id === 'string' && typeof x.message === 'string' && [...x.message].length <= RADIO_TEXT_LIMIT && statuses.includes(x.status)
  }
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v.day) || !Number.isSafeInteger(v.held) || v.held < 0 ||
    !Number.isSafeInteger(v.paid) || v.paid < 0 || typeof v.used !== 'boolean' || typeof v.editor !== 'boolean' ||
    (v.own !== null && !item(v.own)) || (v.live !== null && (!item(v.live) || v.live.status !== 'aired')) ||
    !Array.isArray(v.queue) || v.queue.length > 30 || !v.queue.every(item)) throw Error('广播状态暂时无法读取。')
  return v
}
