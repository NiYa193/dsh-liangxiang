/**
 * Shared by the Web and Desktop Hosts for one DSH home. DSH's storage-domain
 * JSON is an in-process snapshot, so it cannot arbitrate between processes.
 * No identity credentials, session names, model IDs or event bodies on disk.
 */
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import type { SettledRequestUsage, SettledUsageBatch } from '../compat/dsh/settled-usage.ts'
import { INCENSE_WEIGHT_SCALE, incenseWeightBpsForModel } from '../domain/index.ts'
import { USAGE_ATTEMPT_BATCH_MAX, type V1Bootstrap, type V1UsageAttempt } from '../shared/backend-v1.ts'
import type { Clock } from '../shared/business-date.ts'
import type { CommunityKeypair } from './community-keys.ts'

const LEASE_MS = 8_000
const hash = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const location = (home: string) => join(home, 'storages', 'liangxiang-usage')
export const usageHome = () => process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')

/** Serialize the initial JSON read and key mint across two cold starts.
 * Use a separate file so no network or asynchronous work blocks settlement.
 * A process exit releases SQLite's lock even on an interrupted first run. */
export async function withIdentityLock<T>(home: string, action: () => Promise<T>): Promise<T> {
  mkdirSync(location(home), { recursive: true, mode: 0o700 })
  const lock = new DatabaseSync(join(location(home), 'startup.sqlite'))
  try {
    for (let i = 0; ; i++) {
      try {
        lock.exec('BEGIN IMMEDIATE')
        break
      } catch (error) {
        if (i >= 200 || (error as { errcode?: number }).errcode !== 5) throw error
        await delay(25)
      }
    }
    return await action()
  } finally {
    lock.close()
  }
}

const schema = `
CREATE TABLE IF NOT EXISTS active (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), scope TEXT NOT NULL,
  since INTEGER NOT NULL, epoch TEXT NOT NULL,
  holder TEXT, desktop INTEGER, until_ms INTEGER
);
CREATE TABLE IF NOT EXISTS attempts (
  slot TEXT PRIMARY KEY, scope TEXT NOT NULL, ended INTEGER NOT NULL,
  half INTEGER NOT NULL, day TEXT, done INTEGER NOT NULL DEFAULT 0, recovered INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS due ON attempts(scope,day,done);
CREATE TABLE IF NOT EXISTS days (
  scope TEXT NOT NULL, day TEXT NOT NULL, mode TEXT NOT NULL,
  floor_ms INTEGER NOT NULL, anchor INTEGER NOT NULL, sent INTEGER, before_send INTEGER, last_row INTEGER,
  PRIMARY KEY(scope,day)
);
`

interface Day {
  floor_ms: number
  mode: 'opening' | 'attempts' | 'legacy'
  anchor: number
  sent: number | null
  before_send: number | null
  last_row: number | null
}
interface Lease { scope: string, since: number, epoch: string, holder: string | null, desktop: number, until_ms: number }
export type Delivery =
  | { kind: 'legacy', date: string, target: number, through: number }
  | { kind: 'attempts', date: string, attempts: V1UsageAttempt[], slots: string[] }

function slot(session: string, format: number, request: SettledRequestUsage): string {
  // The ordinal advances on retry-started, never on a scheduled retry.
  // Older synthetic batches only supply offsets within a session format.
  return request.coordinates ? hash([session, ...request.coordinates])
    : hash([session, 'offsets', format, request.startOffset, request.endOffset])
}

export class UsageJournal {
  private readonly db: DatabaseSync
  private readonly instance = randomUUID()
  private scope = ''
  private epoch = ''
  private secret = Buffer.alloc(0)
  private closed = false
  private since = 0
  private recoveryFloor = 0

  constructor(home: string, private readonly desktop: boolean, private readonly clock: Clock) {
    mkdirSync(location(home), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(join(location(home), 'settlements.sqlite'))
    try {
      this.db.exec('PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL;')
      this.db.exec(schema)
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private write<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = action()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private active(): Lease | undefined {
    return this.db.prepare('SELECT * FROM active').get() as unknown as Lease | undefined
  }

  bind(identity: CommunityKeypair, backend: string, started = this.clock.now()): void {
    this.scope = hash([backend, identity.installationId])
    this.secret.fill(0)
    this.secret = createHmac('sha256', identity.privateKeyPem).update('liangxiang/usage/attempts-v1').digest()
    const row = this.write(() => {
      this.db.prepare(`INSERT INTO active(singleton,scope,since,epoch) VALUES(1,?,?,?)
        ON CONFLICT(singleton) DO UPDATE SET scope=excluded.scope, since=excluded.since,
        epoch=excluded.epoch, holder=NULL WHERE scope<>excluded.scope`).run(this.scope, started, randomUUID())
      return this.active()!
    })
    this.epoch = row.epoch
    this.since = row.since
    this.recoveryFloor = row.since
  }

  /** One renewable dispatcher. Followers can still durably enqueue work.
   * Delayed replies after handoff are safe because the IDs are unchanged. */
  lead(): boolean {
    if (this.closed) return false
    const now = this.clock.now()
    const lease = this.active()
    if (lease?.epoch !== this.epoch) return false
    if (lease.holder && lease.until_ms > now && lease.until_ms <= now + LEASE_MS) {
      if (lease.holder === this.instance && lease.until_ms > now + LEASE_MS / 2) return true
      if (lease.holder !== this.instance && (!this.desktop || lease.desktop)) return false
    }
    return this.db.prepare(`UPDATE active SET holder=?,desktop=?,until_ms=? WHERE epoch=? AND
      (holder IS NULL OR holder=? OR until_ms<=? OR until_ms>? OR desktop<?)`)
      .run(this.instance, +this.desktop, now + LEASE_MS, this.epoch, this.instance, now, now + LEASE_MS, +this.desktop).changes === 1
  }

  release(): void {
    if (!this.closed) this.db.prepare('UPDATE active SET holder=NULL WHERE holder=?').run(this.instance)
  }

  close(): void {
    if (this.closed) return
    try { this.release() } finally {
      this.secret.fill(0)
      this.closed = true
      this.db.close()
    }
  }

  /** A mode choice is local to this running Host. Do not invalidate the
   * other process's identity or lease. Offline work is fenced below. */
  offline(): void {
    this.release()
  }

  /** Keep the shared mode fence even when a stale JSON file is written last. */
  offlineBatch(session: string, batch: SettledUsageBatch): SettledUsageBatch {
    return this.write(() => {
      const save = this.db.prepare(`INSERT OR IGNORE INTO attempts(slot,scope,ended,half,done) VALUES(?,'offline',?,0,1)`)
      const requests = batch.requests.filter(r => save.run(slot(session, batch.sessionFormat ?? 0, r), r.endedAt).changes === 1)
      return { ...batch, requests }
    })
  }

  scanSince(dayStart: number): number {
    return Math.max(this.since, this.recoveryFloor, dayStart)
  }

  /** Commit before touching any JSON cursor. Even work arriving during the
   * first bootstrap survives a crash, without guessing a business timezone. */
  enqueue(session: string, batch: SettledUsageBatch, inherited: number, dayOf?: (at: number) => string, recovered = false): boolean {
    const eligible = batch.requests.filter(r => r.startOffset > inherited && (r.startedAt ?? r.endedAt) >= this.since
      && (!recovered || r.endedAt >= this.recoveryFloor))
    if (!eligible.length) return false
    return this.write(() => {
      const active = this.active()
      if (active?.epoch !== this.epoch) return false
      this.since = active.since
      const save = this.db.prepare('INSERT OR IGNORE INTO attempts(slot,scope,ended,half,day,recovered) VALUES(?,?,?,?,?,?)')
      let changed = false
      for (const r of eligible) {
        if ((r.startedAt ?? r.endedAt) < this.since) continue
        const half = (r.inputTokens + r.outputTokens) * (incenseWeightBpsForModel(r.model) / (INCENSE_WEIGHT_SCALE / 2))
        if (!Number.isSafeInteger(half) || half <= 0) continue
        const result = save.run(slot(session, batch.sessionFormat ?? 0, r), this.scope, r.endedAt, half, dayOf?.(r.endedAt) ?? null, +recovered)
        if (result.changes) changed = true
      }
      return changed
    })
  }

  private day(date: string): Day | undefined {
    return this.db.prepare('SELECT * FROM days WHERE scope=? AND day=?').get(this.scope, date) as unknown as Day | undefined
  }

  /** Import the pre-upgrade suffix exactly once. The old daily JSON is a
   * compatibility mirror after this point, never an outbox for this day. */
  confirmDay(bootstrap: V1Bootstrap, dayOf: (at: number) => string, legacyHalf: number, legacyThrough = 0): void {
    const date = bootstrap.business_date
    this.write(() => {
      if (this.active()?.epoch !== this.epoch) return
      const existing = this.day(date)
      if (!existing) {
        const mode = bootstrap.usage_protocol === 'attempts-v1' ? 'opening' : 'legacy'
        const personal = bootstrap.authoritative_personal_state
        // When an old Host has run alone today, its pre-attachment history
        // already belongs to the cumulative anchor. Keep this boundary on disk.
        // The old JSON may also contain unsent observations. Even with an
        // empty server ledger these must not re-enter via the read handle.
        // Apply the cut to historical recovery only, never a live attempt.
        const anchored = mode === 'legacy' && personal.claimed_effective_tokens > (personal.starter_tokens ?? 0)
        const imported = Number.isSafeInteger(legacyHalf) && legacyHalf > 0
        const floor = Math.max(this.since, anchored ? this.clock.now() + 1 : 0,
          imported && legacyThrough > 0 ? Math.min(this.clock.now(), legacyThrough) + 1 : 0)
        this.db.prepare('INSERT INTO days(scope,day,mode,anchor,floor_ms) VALUES(?,?,?,?,?)')
          .run(this.scope, date, mode, personal.claimed_effective_tokens, floor)
        if (imported) {
          this.db.prepare('INSERT INTO attempts(slot,scope,ended,half,day) VALUES(?,?,?,?,?)')
            .run(hash(['migration', this.scope, date]), this.scope, this.clock.now(), legacyHalf, date)
        }
        // Never reassign a closed day's work to today. The replay lower bound
        // advances with cleanup so a subsequent rescan cannot regenerate it.
        const cutoff = this.clock.now() - 7 * 86_400_000
        this.db.prepare('DELETE FROM attempts WHERE ended<? AND (done=1 OR (scope=? AND day<?))').run(cutoff, this.scope, date)
        this.db.prepare('UPDATE active SET since=MAX(since,?) WHERE epoch=?').run(cutoff, this.epoch)
        this.since = Math.max(this.since, cutoff)
      }
      this.recoveryFloor = this.day(date)!.floor_ms
      this.assignDays(date, dayOf)
    })
  }

  private assignDays(date: string, dayOf: (at: number) => string): void {
    const assign = this.db.prepare('UPDATE attempts SET day=? WHERE rowid=?')
    for (const row of this.db.prepare('SELECT rowid,ended FROM attempts WHERE scope=? AND day IS NULL AND done=0').all(this.scope)) {
      assign.run(dayOf(Number(row.ended)), Number(row.rowid))
    }
    // A local catch-up may run before the first bootstrap disclosed that
    // the old Host already settled this day. Keep real queued work intact.
    this.db.prepare('UPDATE attempts SET done=1 WHERE scope=? AND day=? AND recovered=1 AND ended<? AND done=0')
      .run(this.scope, date, this.recoveryFloor)
  }

  /** The legacy path persists a single absolute target before I/O. A newer
   * Host can repeat that exact number, even if the old leader disappeared. */
  next(date: string, ledger: number, dayOf: (at: number) => string): Delivery | null {
    if (!this.lead()) return null
    return this.write(() => {
      if (this.active()?.holder !== this.instance) return null
      const day = this.day(date)
      if (!day) return null
      // A follower may commit an undated request and exit before its first
      // bootstrap. The elected sender always resolves these before batching.
      this.recoveryFloor = day.floor_ms
      this.assignDays(date, dayOf)
      if (day.mode === 'legacy') {
        if (day.sent !== null) {
          if (ledger <= day.before_send!) return { kind: 'legacy', date, target: day.sent, through: day.last_row! }
          this.finishLegacy(date, day.sent, day.last_row!, ledger)
          return null
        }
        const row = this.db.prepare(`SELECT SUM(half) AS total, MAX(rowid) AS last FROM attempts
          WHERE scope=? AND day=? AND done=0`).get(this.scope, date)!
        const total = Number(row.total)
        const target = day.anchor + Math.floor(total / 2)
        if (total < 2 || !Number.isSafeInteger(target)) return null
        const through = Number(row.last)
        this.db.prepare('UPDATE attempts SET done=2 WHERE scope=? AND day=? AND done=0').run(this.scope, date)
        this.db.prepare('UPDATE days SET sent=?,before_send=?,last_row=? WHERE scope=? AND day=?')
          .run(target, ledger, through, this.scope, date)
        if (target <= ledger) {
          this.finishLegacy(date, target, through, ledger)
          return null
        }
        return { kind: 'legacy', date, target, through }
      }
      const rows = this.db.prepare(`SELECT slot,half FROM attempts WHERE scope=? AND day=? AND done=0
        ORDER BY rowid LIMIT ?`).all(this.scope, date, USAGE_ATTEMPT_BATCH_MAX)
      if (!rows.length) return null
      const slots = rows.map(r => String(r.slot))
      return { kind: 'attempts', date, slots, attempts: rows.map((r, i) => ({
        attempt_id: createHmac('sha256', this.secret).update(slots[i]!).digest('hex'), half_tokens: Number(r.half),
      })) }
    })
  }

  private finishLegacy(date: string, target: number, through: number, ledger: number): void {
    const args = [this.scope, date, through] as const
    const half = this.db.prepare('SELECT SUM(half) AS total FROM attempts WHERE scope=? AND day=? AND rowid<=? AND done=2')
      .get(...args)!.total
    if (this.db.prepare(`UPDATE days SET anchor=?,sent=NULL,before_send=NULL,last_row=NULL
      WHERE scope=? AND day=? AND last_row=? AND sent=?`).run(Math.min(target, ledger), ...args, target).changes !== 1) return
    this.db.prepare('UPDATE attempts SET done=1 WHERE scope=? AND day=? AND rowid<=? AND done=2').run(...args)
    if (Number(half) % 2) this.db.prepare('INSERT INTO attempts(slot,scope,ended,half,day) VALUES(?,?,?,?,?)')
      .run(randomUUID(), this.scope, this.clock.now(), 1, date)
  }

  complete(delivery: Delivery, ledger: number, legacy = false): void {
    this.write(() => {
      if (this.active()?.epoch !== this.epoch) return
      if (delivery.kind === 'legacy') {
        this.finishLegacy(delivery.date, delivery.target, delivery.through, ledger)
      } else if (legacy) {
        this.db.prepare("UPDATE days SET mode='legacy' WHERE scope=? AND day=? AND mode='opening'").run(this.scope, delivery.date)
      } else {
        this.db.prepare("UPDATE days SET mode='attempts' WHERE scope=? AND day=?").run(this.scope, delivery.date)
        const ack = this.db.prepare('UPDATE attempts SET done=1 WHERE slot=? AND scope=? AND day=?')
        for (const key of delivery.slots) ack.run(key, this.scope, delivery.date)
      }
    })
  }

  discard(): void {
    this.write(() => {
      if (this.active()?.epoch !== this.epoch) return
      this.db.prepare('UPDATE attempts SET done=1 WHERE scope=?').run(this.scope)
      this.db.prepare('UPDATE days SET sent=NULL,before_send=NULL,last_row=NULL WHERE scope=?').run(this.scope)
      this.since = this.clock.now()
      this.db.prepare('UPDATE active SET since=? WHERE epoch=?').run(this.since, this.epoch)
    })
  }
}
