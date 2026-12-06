import { parseRadioState, type RadioCommand, type RadioState } from './studio-radio.ts'
/** Test prices belong to the private rehearsal box office. */
export const THEATER_PROGRAMS = [
  { id: 'bell', name: '多响了一声', description: '手已经收好，尾巴又碰响了桌铃。', seconds: 7, price: 10_000, bytes: 708701,
    sha256: '8cfe6699497f254a56c148a0896bfcc4fc1cc31df510a34296b61f699d60cc56',
    gitcodeFile: '01-多响了一声.mp4', githubFile: 'liangxiang-fish-bell-v1.mp4' },
  { id: 'bubble', name: '一口吹个大的', description: '大肥鱼攒足一口气，用指尖戳破彩泡。', seconds: 6, price: 10_000, bytes: 826398,
    sha256: '723cde6a123eba07672094ecbd874397df936ad877282e2fc3e1b972847983c8',
    gitcodeFile: '02-一口吹个大的.mp4', githubFile: 'liangxiang-fish-bubble-v1.mp4' },
] as const
export type TheaterProgram = (typeof THEATER_PROGRAMS)[number]
export type ProgramId = TheaterProgram['id']
export interface TheaterOrder { program: ProgramId; version: string; price: number; request_id: string }
export interface TheaterTicket { program: ProgramId; version: string; paid: number; at: number; id: string }
export type StudioIntent = TheaterOrder | RadioCommand
export interface TheaterWallet { balance: number; tickets: TheaterTicket[]; radio?: RadioState }
export function parseTheaterOrder(value: unknown): TheaterOrder {
  if (typeof value !== 'object' || value === null) throw new Error('无效的点播单。')
  const order = value as Partial<TheaterOrder>
  const show = THEATER_PROGRAMS.find(p => p.id === order.program)
  if (!show || Object.keys(order).length !== 4 || typeof order.version !== 'string' || !/^[a-f0-9]{64}$/.test(order.version)
      || !Number.isSafeInteger(order.price) || order.price! <= 0) throw new Error('场次或票价无效。')
  if (typeof order.request_id !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(order.request_id)) throw new Error('点播单号无效。')
  return { program: show.id, version: order.version, price: order.price!, request_id: order.request_id }
}
export function parseTheaterWallet(value: unknown): TheaterWallet {
  const wallet = value as Partial<TheaterWallet> | null
  if (!wallet || !Number.isSafeInteger(wallet.balance) || wallet.balance! < 0 || !Array.isArray(wallet.tickets) ||
      wallet.tickets.some(ticket => !ticket || !THEATER_PROGRAMS.some(p => p.id === ticket.program && p.sha256 === ticket.version)
        || !Number.isSafeInteger(ticket.at) || !Number.isSafeInteger(ticket.paid) || ticket.paid < 0 || typeof ticket.id !== 'string')) throw new Error('放映台钱包暂时无法读取。')
  return { balance: wallet.balance!, tickets: wallet.tickets, ...(wallet.radio === undefined ? {} : {radio:parseRadioState(wallet.radio)}) }
}
export const THEATER_MEDIA_TAG = 'media-test-20261205-01'
