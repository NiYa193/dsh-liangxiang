import { RequestUsageSettler, type DshUsageEvent, type SettledRequestUsage, type SettledUsageBatch } from './settled-usage.ts'

// Public read-only subset of @deepseek-ai/dsh-session-persistence 0.2.1-rc.2
// (687f282e86), lib/types/{index,handle}.d.ts. No direct dependency on a
// particular storage backend or the physical representation of its revisions.
interface Header {
  readonly id: string
  readonly version: number
  readonly createdAt: number
}

interface Snapshot {
  readonly header: Header
  readonly formatStatus?: 'current' | 'migration-required'
  readonly revision: string
  readonly eventCount?: number
}

interface ReadOptions { readonly signal?: AbortSignal }

interface ReadHandle {
  readonly id: string
  readonly header: Header
  readonly access: 'read' | 'write'
  readonly inheritedEventCount: number
  read(offset?: number, length?: number, options?: ReadOptions): Promise<{ readonly events: readonly DshUsageEvent[] }>
  close(): Promise<void>
}

export interface DshSessionPersistence {
  list(options?: ReadOptions): Promise<readonly Snapshot[]>
  open(id: string, access: 'read', options?: ReadOptions): Promise<ReadHandle>
}

type OnBatch = (sessionId: string, batch: SettledUsageBatch) => void

interface Cursor {
  version: number
  createdAt: number
  revision: string
  inherited: number
  since: number
  throughOffset: number
  fold?: RequestUsageSettler
}

const PAGE_SIZE = 1024

function count(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

/**
 * Recover completed attempts invisible to the current process. A cursor is
 * only a local read optimization. The Host owns the durable activation cutoff
 * and request deduplication, including replays after leader changes/restart.
 */
export class DurableUsageReader {
  private readonly persistence: DshSessionPersistence
  private readonly warn: (message: string) => void
  private readonly stop = new AbortController()
  private readonly cursors = new Map<string, Cursor>()
  private pending = Promise.resolve()
  private warned = false

  constructor(persistence: DshSessionPersistence, warn: (message: string) => void) {
    this.persistence = persistence
    this.warn = warn
  }

  dispose(): void {
    this.stop.abort()
    this.cursors.clear()
  }

  scan(since: number, onBatch: OnBatch): Promise<void> {
    if (!count(since) || this.stop.signal.aborted) return Promise.resolve()
    // Never advance the same fold from overlapping list/read operations.
    this.pending = this.pending.then(() => this.run(since, onBatch))
    return this.pending
  }

  private async run(since: number, onBatch: OnBatch): Promise<void> {
    const { signal } = this.stop
    if (signal.aborted) return
    let failed = false
    try {
      const snapshots = await this.persistence.list({ signal })
      if (signal.aborted) return
      const current = new Set<string>()
      const changed: Snapshot[] = []
      for (const snapshot of snapshots) {
        const { header, formatStatus, revision, eventCount } = snapshot
        if (formatStatus !== 'current' || typeof header?.id !== 'string' || !header.id || !count(header.version) || !count(header.createdAt)
          || typeof revision !== 'string' || (eventCount !== undefined && !count(eventCount))) continue
        const { id, version, createdAt } = header
        current.add(id)
        const cursor = this.cursors.get(id)
        if (cursor && (cursor.version !== version || cursor.createdAt !== createdAt
          || (eventCount !== undefined && eventCount < cursor.throughOffset))) this.cursors.delete(id)
        else if (cursor?.revision === revision && since >= cursor.since) continue
        changed.push(snapshot)
      }
      for (const id of this.cursors.keys()) if (!current.has(id)) this.cursors.delete(id)

      // Old sessions can resume today. Creation time can prioritize the first
      // pass but cannot exclude a log. Open just one session at a time.
      changed.sort((a, b) => b.header.createdAt - a.header.createdAt)
      for (const snapshot of changed) {
        if (signal.aborted) return
        const previous = this.cursors.get(snapshot.header.id)
        try {
          await this.read(snapshot, previous, since, onBatch)
        } catch {
          // A failed page, close or consumer may have mutated the in-memory
          // fold. Rebuild it next time up to the last *delivered* cursor.
          if (previous) delete previous.fold
          failed = true
        }
      }
    } catch {
      failed = true
    }
    // Persistence errors can contain paths and raw log data.
    if (failed && !this.warned && !signal.aborted) this.warn('[dsh-liangxiang] durable usage scan incomplete; will retry')
    this.warned = failed
  }

  private async read(snapshot: Snapshot, previous: Cursor | undefined, since: number, onBatch: OnBatch): Promise<void> {
    const { signal } = this.stop
    const { header: { id, version, createdAt }, revision, eventCount } = snapshot
    const requests: SettledRequestUsage[] = []
    const handle = await this.persistence.open(id, 'read', { signal })
    let fold: RequestUsageSettler
    let inherited: number
    try {
      signal.throwIfAborted()
      inherited = handle.inheritedEventCount
      if (handle.access !== 'read' || handle.id !== id || handle.header.id !== id
        || handle.header.version !== version || handle.header.createdAt !== createdAt
        || !count(inherited)) throw new Error('Invalid DSH read handle')
      if (previous?.inherited !== inherited) previous = undefined
      fold = previous && since >= previous.since && previous.fold ? previous.fold : new RequestUsageSettler()
      for (;;) {
        const { events } = await handle.read(fold.throughOffset, PAGE_SIZE, { signal })
        signal.throwIfAborted()
        for (const event of events) {
          if (event.seq !== fold.throughOffset || !count(event.time)) throw new Error('Invalid DSH usage event')
          const request = fold.consume(event)
          if (!request || request.endedAt < since || request.startOffset <= inherited) continue
          if (previous && request.endOffset <= previous.throughOffset && request.endedAt >= previous.since) continue
          requests.push(request)
        }
        if (events.length === 0) break
        if (eventCount === undefined ? events.length < PAGE_SIZE : fold.throughOffset >= eventCount) break
      }
      if (fold.throughOffset < Math.max(inherited, eventCount ?? 0)) throw new Error('Incomplete DSH usage log')
    } finally {
      await handle.close()
    }
    if (signal.aborted) return
    const throughOffset = fold.throughOffset
    if (requests.length) await onBatch(id, { kind: 'settled-requests', sessionFormat: version, throughOffset, requests })
    if (!signal.aborted) this.cursors.set(id, { version, createdAt, revision, inherited, since, throughOffset, fold })
  }
}
