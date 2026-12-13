import type { V1UsageAttempt } from '../shared/backend-v1.ts'
import type { BackendStore, IncenseRow } from './store.ts'

export class UsageAttemptConflict extends Error {
  constructor() {
    super('usage attempt already recorded for a different amount or business date')
  }
}

/** An old cumulative claim cannot be split into stable attempt IDs. */
export function usageProtocol(row: IncenseRow): 'attempts-v1' | 'cumulative-only' {
  return !row.attempts_enabled && row.claimed_effective_tokens > row.starter_tokens
    ? 'cumulative-only' : 'attempts-v1'
}

/**
 * Caller owns a BEGIN IMMEDIATE transaction spanning the protocol decision,
 * receipts, daily claim and wallet. Always compare the original amount, even
 * for an attempt whose credit was clamped. The same ID can occur twice in one
 * batch or in overlapping batches from two Hosts.
 */
export function recordUsageAttempts(store: BackendStore, row: IncenseRow, attempts: V1UsageAttempt[]): bigint {
  const { installation_id: owner, business_date: date } = row
  // A capability probe is not an observation. Merely starting the new
  // Host must not disable the old Host for the rest of the day.
  if (attempts.length === 0) return 0n
  if (!row.attempts_enabled) {
    store.database.prepare(`UPDATE daily_incense_state SET attempts_enabled=1
      WHERE installation_id=? AND business_date=?`).run(owner, date)
  }
  const insert = store.database.prepare(`INSERT INTO usage_attempt_receipt
    (installation_id,attempt_id,business_date,half_tokens) VALUES (?,?,?,?)
    ON CONFLICT(installation_id,attempt_id) DO NOTHING`)
  const replay = store.database.prepare(`SELECT 1 FROM usage_attempt_receipt
    WHERE installation_id=? AND attempt_id=? AND business_date=? AND half_tokens=?`)
  let fresh = 0n
  for (const { attempt_id: id, half_tokens: half } of attempts) {
    if (insert.run(owner, id, date, half).changes === 1) fresh += BigInt(half)
    else if (!replay.get(owner, id, date, half)) throw new UsageAttemptConflict()
  }
  return fresh
}
