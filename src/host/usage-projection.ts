import { mergeDailyUsage } from './usage-ledger.ts'
/**
 * Local request-settlement ledger. Real DSH feeds finalized per-attempt
 * provider usage; the cumulative entry remains for isolated legacy/dev tests.
 *
 * LOCAL OBSERVATION only. The shared journal owns delivery for real Hosts.
 * This projection maintains DSH cursors, legacy upgrade state and diagnostics.
 * The backend applies all credits under the A3 soft-trust model.
 */
import { isDshTokenUsageBuckets, normalizeDshTokenUsage } from '../compat/dsh/token-usage.ts'
import type { UsageObservationOrigin } from '../compat/dsh/usage-observer.ts'
import { isSettledUsageBatch, type SettledUsageBatch } from '../compat/dsh/settled-usage.ts'
import { computeEffectiveTokens, DEFAULT_INCENSE_WEIGHT_POLICY, INCENSE_WEIGHT_SCALE, type IncenseWeightPolicy } from '../domain/index.ts'
import type { BusinessDateProvider, Clock } from '../shared/business-date.ts'
import {
  creditObservedUsage,
  EMPTY_DAILY_USAGE,
  foldUsageObservation,
  creditSettledUsageBatch,
  mergeUsageWatermark,
  type DailyUsageRecord,
  type SessionUsageWatermark,
} from './usage-ledger.ts'

/** Local positions in a single owner's daily row, never sent to the server.
 * Through may exceed confirmed only while a reply is uncertain. */
export interface OnlineDailyUsage extends DailyUsageRecord {
  claim?: { confirmed: number, through: number, ledgerBefore: number | null }
}

export interface UsageProjectionSink {
  putWatermark: (sessionId: string, watermark: SessionUsageWatermark) => void
  putDailyUsage: (businessDate: string, record: OnlineDailyUsage) => void
  saveClaim?: (businessDate: string, record: OnlineDailyUsage) => Promise<void>
  deleteDailyUsage: (businessDate: string) => void
}

export interface UsageProjectionDeps {
  dates: BusinessDateProvider
  clock: Clock
  warn: (message: string) => void
}

export class UsageProjection {
  private dates: BusinessDateProvider
  private readonly clock: Clock
  private readonly warn: (message: string) => void

  private watermarks = new Map<string, SessionUsageWatermark>()
  private daily = new Map<string, OnlineDailyUsage>()
  private sink: UsageProjectionSink | null = null
  // The first clock read can straddle either the local or server midnight.
  private readonly provisional = new Map<string, { base: DailyUsageRecord, rows: DailyUsageRecord[] }>()

  baselineFor(session: string, batch: SettledUsageBatch): number {
    const previous = this.watermarks.get(session)
    if (!previous || (batch.sessionFormat !== undefined && (previous.sessionFormat ?? 0) !== batch.sessionFormat)) {
      return batch.throughOffset
    }
    return previous.baselineOffset ?? batch.throughOffset
  }

  retentionFootprint(): { sessionCursors: number, dailyRows: number } {
    return { sessionCursors: this.watermarks.size, dailyRows: this.daily.size }
  }

  constructor(deps: UsageProjectionDeps) {
    this.dates = deps.dates
    this.clock = deps.clock
    this.warn = deps.warn
  }

  /**
   * Adopt persisted state and the write-behind sink.
   *
   * MUST merge, never replace: usage observation starts in a separate DSH
   * inject from persistence, so catch-up can baseline live sessions before
   * this runs. Replacing the maps rewound those high-water marks; the next
   * `firstLiveSeq === 0` live event then credited the whole session again.
   */
  hydrate(
    watermarks: Map<string, SessionUsageWatermark>,
    daily: Map<string, DailyUsageRecord>,
    sink: UsageProjectionSink,
  ): void {
    this.sink = sink
    for (const [sessionId, persisted] of watermarks) {
      const current = this.watermarks.get(sessionId)
      this.watermarks.set(sessionId, current === undefined
        ? { ...persisted }
        : mergeUsageWatermark(current, persisted))
    }
    for (const [date, persisted] of daily) {
      const current = this.daily.get(date)
      const merged = current === undefined ? { ...persisted } : mergeDailyUsage(current, persisted)
      this.daily.set(date, merged)
      // A restored row that supersedes the in-memory projection also
      // supersedes its provisional deltas. Future observations start here.
      if (this.provisional.has(date) && merged.inputTokens === persisted.inputTokens
        && merged.outputTokens === persisted.outputTokens && merged.weightCarry === persisted.weightCarry) {
        this.provisional.delete(date)
      }
    }
    for (const [sessionId, watermark] of this.watermarks) sink.putWatermark(sessionId, watermark)
    for (const [date, record] of this.daily) sink.putDailyUsage(date, record)
    const retained = this.retentionFootprint()
    if (retained.sessionCursors >= 10_000) this.warn(`[dsh-liangxiang] retained usage cursors=${retained.sessionCursors} daily_rows=${retained.dailyRows}; preserve replay fences`)
  }

  /**
   * Fold a final-request batch, or a legacy cumulative observation for dev.
   * @param modelId - only used by the legacy/dev entry; real batches carry
   *   each individual request's own route and final usage.
   * @param bucketDate - observation bucket from the last server clock/zone
   *   anchor. Only the backend-confirmed business_date is actually claimable;
   *   a projected next-day bucket waits for rollover confirmation.
   * @returns true when today's total actually grew (worth re-claiming).
   */
  observe(
    sessionId: string,
    value: unknown,
    origin: UsageObservationOrigin,
    modelId?: string | null,
    bucketDate?: string,
    journaled = false,
  ): boolean {
    if (isSettledUsageBatch(value)) {
      const date = bucketDate || this.localBusinessDate()
      const previous = this.watermarks.get(sessionId)
      const day = this.recordFor(date)
      // A live delivery can replay several completed attempts spanning the
      // boundary. Keep the full cursor while crediting only today's requests.
      const batch = bucketDate !== undefined && origin.kind === 'live'
        ? { ...value, requests: value.requests.filter(request => this.dates.businessDateOf(request.endedAt) === date) }
        : value
      const settled = creditSettledUsageBatch(
        previous, day, batch, origin, date,
        instant => this.dates.businessDateOf(instant),
        bucketDate === undefined && !journaled ? row => this.rememberProvisional(date, row) : undefined,
      )
      this.watermarks.set(sessionId, settled.watermark)
      this.sink?.putWatermark(sessionId, settled.watermark)
      if (settled.record === day) return false
      // Do not produce a second recoverable claim in the old JSON file.
      // The journal commits attempt IDs before this diagnostic projection.
      if (journaled) this.daily.set(date, settled.record)
      else this.saveObservation(date, settled.record)
      return true
    }
    if (!isDshTokenUsageBuckets(value)) {
      this.warn(`[dsh-liangxiang] ignoring malformed tokenUsage projection for session ${sessionId}`)
      return false
    }
    const cumulative = normalizeDshTokenUsage(value)
    // Unknown-session rule (docs/041): a fresh live session credits from zero,
    // catch-up and borrowed history baseline instead.
    const previous = this.watermarks.get(sessionId)
      ?? (origin.kind === 'live' && origin.firstLiveSeq === 0 ? { inputHwm: 0, outputHwm: 0 } : undefined)
    const fold = foldUsageObservation(previous, cumulative)
    const moved = previous === undefined
      || fold.watermark.inputHwm !== previous.inputHwm
      || fold.watermark.outputHwm !== previous.outputHwm
    if (moved) {
      this.watermarks.set(sessionId, fold.watermark)
      this.sink?.putWatermark(sessionId, fold.watermark)
    }
    if (fold.deltaInput === 0 && fold.deltaOutput === 0) return false
    const now = this.clock.now()
    const businessDate = bucketDate === undefined || bucketDate === ''
      ? this.dates.businessDateOf(now)
      : bucketDate
    const updated = creditObservedUsage(
      this.daily.get(businessDate) ?? EMPTY_DAILY_USAGE,
      fold.deltaInput,
      fold.deltaOutput,
      modelId,
      now,
    )
    if (bucketDate === undefined) this.rememberProvisional(businessDate, updated)
    this.saveObservation(businessDate, updated)
    return true
  }

  private saveObservation(date: string, row: DailyUsageRecord): void {
    const previous = this.daily.get(date)
    // Rows written before claim checkpoints used the local total as an
    // upper bound on what might have been sent. Never extend it with new work.
    const claim = previous?.claim ?? { confirmed: 0, through: previous ? computeEffectiveTokens(previous) : 0, ledgerBefore: null }
    // If every provisional delta moved to a different business date,
    // restore the original row unchanged, including legacy metadata.
    const updated = row === this.provisional.get(date)?.base ? row : { ...row, claim }
    this.daily.set(date, updated)
    this.sink?.putDailyUsage(date, updated)
  }

  private rememberProvisional(date: string, record: DailyUsageRecord): void {
    let group = this.provisional.get(date)
    if (!group) {
      group = { base: this.recordFor(date), rows: [] }
      this.provisional.set(date, group)
      // Retain the preceding local day during a delayed first connection.
      if (this.provisional.size > 2) this.provisional.delete(this.provisional.keys().next().value!)
    }
    group.rows.push(record)
  }

  /** Reassign only the unanchored deltas. Seed every source day before
   * adding anything, as one day's destination may be another day's source. */
  alignDailyBucket(authoritativeDate: string, dateOf?: (at: number) => string): void {
    if (authoritativeDate === '') return
    const groups = this.provisional
    if (!dateOf) {
      // Explicit whole-bucket repair, independent of the startup path.
      const localDate = this.localBusinessDate()
      const source = this.daily.get(localDate)
      if (!source || localDate === authoritativeDate) return
      groups.clear()
      groups.set(localDate, { base: EMPTY_DAILY_USAGE, rows: [source] })
    }
    const corrected = new Map<string, DailyUsageRecord>()
    for (const [date, group] of groups) corrected.set(date, group.base)
    let moved = false
    for (const [sourceDate, group] of groups) {
      let before = group.base
      for (const after of group.rows) {
        const date = dateOf?.(after.observedAt) ?? authoritativeDate
        if (date !== sourceDate) moved = true
        const dest = corrected.get(date) ?? this.recordFor(date)
        // A Flash token may have consumed a half-token from a different
        // day. Restore the original carry and normalize it on the actual day.
        const carry = dest.weightCarry + after.weightCarry - before.weightCarry
        const whole = Math.floor(carry / INCENSE_WEIGHT_SCALE)
        const input = after.inputTokens - before.inputTokens
        const output = after.outputTokens - before.outputTokens
        corrected.set(date, {
          ...after,
          inputTokens: dest.inputTokens + input + (output === 0 ? whole : 0),
          outputTokens: dest.outputTokens + output + (output > 0 ? whole : 0),
          weightCarry: carry - whole * INCENSE_WEIGHT_SCALE,
          observedAt: Math.max(dest.observedAt, after.observedAt),
        })
        before = after
      }
    }
    if (!moved) {
      groups.clear()
      return
    }
    for (const [date, row] of corrected) {
      if (row === EMPTY_DAILY_USAGE) {
        this.daily.delete(date)
        this.sink?.deleteDailyUsage(date)
      } else {
        this.saveObservation(date, row)
      }
    }
    groups.clear()
  }

  /** The host's local business date (its own timezone configuration). */
  localBusinessDate(now = this.clock.now()): string {
    return this.dates.businessDateOf(now)
  }

  recordFor(businessDate: string): DailyUsageRecord {
    return this.daily.get(businessDate) ?? EMPTY_DAILY_USAGE
  }

  /** Persisted rule metadata never overrides the static earning rates. */
  weightPolicyFor(): IncenseWeightPolicy {
    return DEFAULT_INCENSE_WEIGHT_POLICY
  }

  setBusinessDates(dates: BusinessDateProvider, serverTime?: number): void {
    this.provisional.clear()
    const offset = serverTime === undefined ? 0 : serverTime - this.clock.now()
    this.dates = {
      timezone: dates.timezone,
      businessDateOf: instant => dates.businessDateOf(instant + offset),
    }
  }

  /** Preserve the exact range that could have reached the server. An
   * unrelated existing balance cannot acknowledge unsent observations. */
  initialBaseline(date: string, claimedUsage: number): number {
    const row = this.daily.get(date)
    return restoredClaimBaseline(row, claimedUsage)
  }

  /** Save the pending range before dispatch so recovery can compare it with
   * the authoritative ledger, even after an interrupted response. */
  checkpoint(date: string, confirmed: number, through = confirmed, ledgerBefore = 0): Promise<void> | undefined {
    const row = this.daily.get(date)
    if (!row || !this.sink) return
    const updated = { ...row, claim: { confirmed, through, ledgerBefore } }
    this.daily.set(date, updated)
    if (this.sink.saveClaim) return this.sink.saveClaim(date, updated)
    this.sink.putDailyUsage(date, updated)
  }

  /** Drop the previous owner's projection, including pending half tokens.
   * Keep session replay fences and leave the owner's stored records intact. */
  detachDailyTotals(): void {
    this.provisional.clear()
    this.daily.clear()
  }

  /** Explicit repair also discards the stored observations. */
  discardDailyTotals(): void {
    const dates = [...this.daily.keys()]
    this.detachDailyTotals()
    for (const date of dates) this.sink?.deleteDailyUsage(date)
  }

  /** Effective Token = Input + Output for one business date (AGENTS.md §5). */
  effectiveTokensFor(businessDate: string): number {
    const record = this.recordFor(businessDate)
    return computeEffectiveTokens({
      inputTokens: record.inputTokens,
      outputTokens: record.outputTokens,
    })
  }
}

export function restoredClaimBaseline(row: OnlineDailyUsage | undefined, claimedUsage: number): number {
  if (!row) return 0
  if (!row.claim) return Math.min(claimedUsage, computeEffectiveTokens(row))
  const { confirmed, through, ledgerBefore } = row.claim
  // Legacy rows lack an anchored submission. New rows record one atomic
  // request. Any partial advance can be a terminal cap with a lost reply.
  if (ledgerBefore === null) return Math.min(through, claimedUsage)
  return claimedUsage > ledgerBefore ? through : confirmed
}
