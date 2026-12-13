/**
 * Browser-only incense ledger. The community never sees these counts.
 * Today is keyed by the same business date as 梁小号; lifetime survives
 * the day change.
 */
import {
  EMPTY_LOCAL_INCENSE,
  deriveLocalIncenseStats,
  isBusinessDate,
  recordLocalIncenseVote,
  rollLocalIncenseDay,
  type LocalIncenseLedger,
  type LocalIncenseStats,
  type VoteType,
} from '../domain/index.ts'
import { LOCAL_EPITHET_STORAGE_KEY, saveLocalEpithetRecord } from './local-epithet-store.ts'

export const LOCAL_INCENSE_STORAGE_KEY = 'liangxiang:local-incense:v1'

interface StoredLocalIncense extends LocalIncenseLedger {
  businessDate: string
}

function storageOf(storage?: Storage | null): Storage | null {
  if (storage !== undefined) return storage
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

function asCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
}

function readStored(store: Storage): StoredLocalIncense | null {
  try {
    const raw = store.getItem(LOCAL_INCENSE_STORAGE_KEY)
    if (raw === null) return null
    const parsed = JSON.parse(raw) as Partial<StoredLocalIncense>
    if (typeof parsed.businessDate !== 'string' || !isBusinessDate(parsed.businessDate)) return null
    return {
      lifetimeUp: asCount(parsed.lifetimeUp),
      lifetimeDown: asCount(parsed.lifetimeDown),
      todayUp: asCount(parsed.todayUp),
      todayDown: asCount(parsed.todayDown),
      businessDate: parsed.businessDate,
    }
  } catch {
    return null
  }
}

function readLegacyToday(store: Storage): { up: number, down: number, businessDate: string } | null {
  try {
    const raw = store.getItem(LOCAL_EPITHET_STORAGE_KEY)
    if (raw === null) return null
    const parsed = JSON.parse(raw) as { up?: unknown, down?: unknown, businessDate?: unknown }
    if (typeof parsed.businessDate !== 'string' || !isBusinessDate(parsed.businessDate)) return null
    return { up: asCount(parsed.up), down: asCount(parsed.down), businessDate: parsed.businessDate }
  } catch {
    return null
  }
}

function loadStored(store: Storage): StoredLocalIncense | null {
  const saved = readStored(store)
  if (saved) return saved
  const legacy = readLegacyToday(store)
  if (!legacy) return null
  const migrated = {
    lifetimeUp: legacy.up, lifetimeDown: legacy.down,
    todayUp: legacy.up, todayDown: legacy.down, businessDate: legacy.businessDate,
  }
  persist(store, migrated, legacy.businessDate)
  return migrated
}

function persist(store: Storage, ledger: LocalIncenseLedger, businessDate: string): void {
  try {
    store.setItem(LOCAL_INCENSE_STORAGE_KEY, JSON.stringify({
      lifetimeUp: ledger.lifetimeUp,
      lifetimeDown: ledger.lifetimeDown,
      todayUp: ledger.todayUp,
      todayDown: ledger.todayDown,
      businessDate,
    } satisfies StoredLocalIncense))
  } catch {
    /* privacy mode / quota */
  }
}

export function loadLocalIncenseLedger(businessDate: string, storage?: Storage | null): LocalIncenseLedger {
  const store = storageOf(storage)
  if (store === null || !isBusinessDate(businessDate)) return { ...EMPTY_LOCAL_INCENSE }
  const stored = loadStored(store)
  if (stored === null) return { ...EMPTY_LOCAL_INCENSE }
  const { businessDate: date, ...ledger } = stored
  // An older tab must never roll another tab's new-day record backwards.
  const view = date === businessDate ? ledger : rollLocalIncenseDay(ledger)
  if (date < businessDate) persist(store, view, businessDate)
  return view
}

export function rememberLocalIncenseVote(
  voteType: VoteType,
  spent: number,
  voteDate: string,
  currentDate: string,
  storage?: Storage | null,
): LocalIncenseStats {
  // Inside the shared stats lock, either the current tab or a different
  // tab may already have advanced the day since this vote was submitted.
  const store = storageOf(storage)
  const saved = store && loadStored(store)
  const date = saved && saved.businessDate > currentDate ? saved.businessDate : currentDate
  const ledger = saved === null ? EMPTY_LOCAL_INCENSE
    : saved.businessDate === date ? saved : rollLocalIncenseDay(saved)
  const next = recordLocalIncenseVote(ledger, voteType, spent)
  if (voteDate !== date) {
    next.todayUp = ledger.todayUp
    next.todayDown = ledger.todayDown
  } else {
    saveLocalEpithetRecord({ up: next.todayUp, down: next.todayDown }, date, store)
  }
  if (store !== null && isBusinessDate(date)) persist(store, next, date)
  return deriveLocalIncenseStats(date === currentDate ? next : rollLocalIncenseDay(next))
}

export function readLocalIncenseStats(businessDate: string, storage?: Storage | null): LocalIncenseStats {
  return deriveLocalIncenseStats(loadLocalIncenseLedger(businessDate, storage))
}

export function combineLocalIncenseStats(manual: LocalIncenseStats, timed?: LocalIncenseLedger): LocalIncenseStats {
  return deriveLocalIncenseStats({
    lifetimeUp: manual.lifetime.up + (timed?.lifetimeUp ?? 0),
    lifetimeDown: manual.lifetime.down + (timed?.lifetimeDown ?? 0),
    todayUp: manual.today.up + (timed?.todayUp ?? 0),
    todayDown: manual.today.down + (timed?.todayDown ?? 0),
  })
}
