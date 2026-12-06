export const RADIO_PRICE = 1_000_000
export const RADIO_NICKNAME_LIMIT = 8
export const RADIO_TEXT_LIMIT = 24
const LEGACY_TEXT_LIMIT = 40
const statuses = ['pending', 'approved', 'aired', 'rejected', 'cancelled', 'expired'] as const
export type RadioStatus = typeof statuses[number]
export interface RadioCopy { nickname?: string; message: string }
export type RadioCommand =
  | ({ action:'submit'; day:string; request_id:string } & RadioCopy)
  | { action:'cancel' | 'approve' | 'reject' | 'air'; day:string; id:string }
export interface RadioItem extends RadioCopy { id:string; status:RadioStatus }
export interface RadioState {
  day:string; held:number; paid:number; used:boolean; booked?:boolean; editor:boolean
  own:RadioItem | null; live:RadioItem | null; queue:RadioItem[]
}

export function radioLength(value: string): number {
  return [...value.normalize('NFC')].length
}
function validLine(value: unknown, limit: number): value is string {
  return typeof value === 'string' && !!value.trim() && radioLength(value.trim()) <= limit &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
}
export function validRadioNickname(value: unknown): value is string {
  return validLine(value, RADIO_NICKNAME_LIMIT) && !/[:：]/u.test(value)
}
export function validRadioMessage(value: unknown): value is string {
  return validLine(value, RADIO_TEXT_LIMIT)
}
export function radioLine(copy: RadioCopy): string {
  // Keep the presentation of a rehearsal recording made before signatures.
  return copy.nickname ? copy.nickname + '：' + copy.message : '梁友捎话 · ' + copy.message
}
export function parseRadioCommand(value: unknown): RadioCommand {
  const v = value as Record<string,unknown> | null
  if (!v || typeof v.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v.day)) throw Error('请刷新今天的广播。')
  if (v.action === 'submit') {
    if (typeof v.request_id !== 'string' || !/^[\w-]{8,80}$/.test(v.request_id)) throw Error('投稿单号无效。')
    if (!Object.hasOwn(v,'nickname') && Object.keys(v).length === 4 && validLine(v.message, LEGACY_TEXT_LIMIT)) {
      // The service accepts this shape only as a replay of a stored unsigned receipt.
      return {action:'submit', day:v.day, request_id:v.request_id, message:v.message.trim()}
    }
    if (Object.keys(v).length !== 5 || !validRadioNickname(v.nickname)) throw Error('昵称请写 1 至 8 个字，避开冒号或换行。')
    if (!validRadioMessage(v.message)) throw Error('正文请写在一行内，最多 24 个字。')
    return {action:'submit', day:v.day, request_id:v.request_id, nickname:v.nickname.trim().normalize('NFC'), message:v.message.trim().normalize('NFC')}
  }
  if ((v.action === 'cancel' || v.action === 'approve' || v.action === 'reject' || v.action === 'air') &&
      Object.keys(v).length === 3 && typeof v.id === 'string' && /^[\w-]{8,80}$/.test(v.id)) return {action:v.action,day:v.day,id:v.id}
  throw Error('广播操作无效。')
}
export function parseRadioState(value: unknown): RadioState {
  const v = value as RadioState | null
  function item(x: RadioItem): boolean {
    return !!x && typeof x.id === 'string' && statuses.includes(x.status) &&
      (x.nickname === undefined ? validLine(x.message, LEGACY_TEXT_LIMIT) : validRadioNickname(x.nickname) && validRadioMessage(x.message))
  }
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v.day) || !Number.isSafeInteger(v.held) || v.held < 0 ||
    !Number.isSafeInteger(v.paid) || v.paid < 0 || typeof v.used !== 'boolean' || typeof v.editor !== 'boolean' ||
    (v.booked !== undefined && typeof v.booked !== 'boolean') ||
    (v.own !== null && !item(v.own)) || (v.live !== null && (!item(v.live) || v.live.status !== 'aired')) ||
    !Array.isArray(v.queue) || v.queue.length > 30 || !v.queue.every(item)) throw Error('广播状态暂时无法读取。')
  return v
}
