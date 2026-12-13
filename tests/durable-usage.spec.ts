import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { DurableUsageReader, type DshSessionPersistence } from '../src/compat/dsh/durable-usage.ts'
import { isSettledUsageBatch, type DshUsageEvent, type SettledUsageBatch } from '../src/compat/dsh/settled-usage.ts'
import { finalMessage, nativeUsageSession, sample, usageStream } from './helpers/dsh-usage.ts'

const since = Date.UTC(2026, 10, 30, 16)
const step = { turn: 1, step: 1 }
const route = { provider: 'deepseek-official', model: 'deepseek-pro' }
const attempt = (time: number, tokens: number): DshUsageEvent[] => [
  { seq: 0, time: time - 1, type: 'step/start', data: step },
  { seq: 1, time, type: 'assistant/message', data: finalMessage(sample(tokens)) },
]

function log(id: string, events: readonly DshUsageEvent[], inherited = 0) {
  return {
    header: { id, version: 4, createdAt: since - 86400000, cwd: 'private-path' },
    revision: 'a',
    formatStatus: 'current' as 'current' | 'migration-required' | undefined,
    inherited,
    events: events.map((event, seq) => ({ ...event, seq })),
  }
}

function fixture(...logs: ReturnType<typeof log>[]) {
  const reads: { id: string, offset: number }[] = []
  const close = vi.fn(async () => {})
  const warn = vi.fn()
  const receive = vi.fn((_id: string, _batch: SettledUsageBatch) => {})
  const persistence: DshSessionPersistence = {
    list: async () => logs.map(({ header, formatStatus, revision }) => ({
      header: { ...header }, revision, ...(formatStatus ? { formatStatus } : {}),
    })),
    open: async (id, access) => {
      const stored = logs.find(row => row.header.id === id)!
      return {
        id, access, header: { ...stored.header }, inheritedEventCount: stored.inherited,
        read: async (offset = 0, length = Infinity) => {
          reads.push({ id, offset })
          return { events: stored.events.slice(offset, offset + length) }
        },
        close,
      }
    },
  }
  const reader = new DurableUsageReader(persistence, warn)
  const scan = (from = since) => reader.scan(from, receive)
  const requests = () => receive.mock.calls.flatMap(([, batch]) => batch.requests)
  return { reader, scan, logs, requests, reads, close, warn, receive, persistence }
}

describe('optional DSH durable usage reader', () => {
  it('reads another DSH instance’s compressed log while its writer stays open', async () => {
    const dsh = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json'))
    const jsonl = await import(dsh.resolve('@deepseek-ai/dsh-session-persistence-jsonl'))
    const root = await mkdtemp(join(tmpdir(), 'liangxiang-durable-usage-'))
    const disposers: (() => Promise<void>)[] = []
    const mount = async () => {
      const ctx = new Context()
      const fiber = ctx.plugin(jsonl, { root, compression: 'zstd' })
      disposers.push(fiber.dispose)
      await fiber.await()
      return (ctx as unknown as { sessionPersistence: DshSessionPersistence }).sessionPersistence
    }
    try {
      const session = nativeUsageSession('durable-usage')
      const web = await mount() as DshSessionPersistence & {
        create(header: unknown): Promise<{ append(events: DshUsageEvent[]): Promise<void>, close(): Promise<void> }>
      }
      const writer = await web.create(session.header)
      const desktop = await mount()
      const warn = vi.fn()
      const receive = vi.fn()
      const reader = new DurableUsageReader(desktop, warn)
      try {
        const start = Date.now()
        await writer.append([session.append('turn/start', { turn: 1 }), session.append('step/start', step)])
        await reader.scan(start, receive)
        expect(receive).not.toHaveBeenCalled()
        await writer.append([session.append('assistant/message', finalMessage(sample(123)), { surfaceOp: 'append' })])
        await reader.scan(start, receive)
        await reader.scan(start, receive)
        expect(warn).not.toHaveBeenCalled()
        expect(receive).toHaveBeenCalledTimes(1)
        expect(receive.mock.calls[0]?.[1].requests).toMatchObject([{ startOffset: 2, endOffset: 3, inputTokens: 123 }])
      } finally {
        reader.dispose()
        await writer.close()
      }
    } finally {
      try { await Promise.all(disposers.map(dispose => dispose())) }
      finally { await rm(root, { recursive: true, force: true }) }
    }
  })

  it('uses final provider samples from a native Session, with no content in either output or errors', async () => {
    const session = nativeUsageSession('persisted')
    session.append('step/start', step)
    session.append('request/context', route)
    session.append('assistant/attempt', { ...step, stream: usageStream(sample(80), sample(12)) })
    session.append('llm/retry', step)
    session.append('llm/retry-started', { ...step, retry: 1 })
    session.append('assistant/message', {
      ...finalMessage(sample(10, 15, 20, 5)), stream: usageStream(sample(1000)),
    }, { surfaceOp: 'append' })
    const stored = log(session.id, session.snapshotEvents().map(event => ({ ...event, time: since })))
    const f = fixture(stored)
    await Promise.all([f.scan(), f.scan()])
    expect(f.receive).toHaveBeenCalledTimes(1)
    const [id, batch] = f.receive.mock.calls[0]!
    expect(id).toBe(session.id)
    expect(isSettledUsageBatch(batch)).toBe(true)
    expect(batch).toMatchObject({
      sessionFormat: 4, throughOffset: 6,
      requests: [
        { startOffset: 1, endOffset: 3, model: 'deepseek-pro', inputTokens: 12, outputTokens: 0 },
        { startOffset: 5, endOffset: 6, model: 'deepseek-flash', inputTokens: 35, outputTokens: 15 },
      ],
    })
    expect(JSON.stringify(batch)).not.toMatch(/mock|private-path|stream|chunk|message|content/)
    expect(f.close).toHaveBeenCalledTimes(1)
    expect(f.warn).not.toHaveBeenCalled()
    f.reader.dispose()
  })

  it('fences old history, forked attempts and unsupported formats, but recovers new work in resumed sessions', async () => {
    const prior = log('prior', attempt(since - 1, 100))
    const child = log('child', [...attempt(since, 200), ...attempt(since + 1, 300), ...attempt(since + 2, 400)], 3)
    const future = log('future', attempt(since, 500))
    future.formatStatus = undefined
    const historical = log('historical', attempt(since, 600))
    historical.formatStatus = 'migration-required'
    const f = fixture(prior, child, historical, future)
    await f.scan()
    expect(f.reads.map(item => item.id)).toEqual(['prior', 'child'])
    expect(f.requests().map(row => row.inputTokens)).toEqual([400])
    prior.events.push(...attempt(since, 70).map(event => ({ ...event, seq: event.seq + 2 })))
    prior.revision = 'b'
    future.header.version = 5
    future.formatStatus = 'current'
    await f.scan()
    expect(f.requests().map(row => row.inputTokens)).toEqual([400, 70, 500])
    expect(f.receive.mock.calls.at(-1)?.[1].sessionFormat).toBe(5)
    expect(f.reads[2]).toEqual({ id: 'prior', offset: 2 })
  })

  it('keeps an incomplete request through a page boundary and a later scan, ignoring unchanged revisions', async () => {
    const stored = log('desktop', [
      ...Array.from({ length: 1023 }, (_, seq) => ({ seq, time: since, type: 'step/end', data: step })),
      ...attempt(since, 10),
      { seq: 0, time: since, type: 'step/start', data: step },
      { seq: 0, time: since, type: 'request/context', data: route },
    ])
    const f = fixture(stored)
    await f.scan()
    await f.scan()
    expect(f.requests().map(row => row.inputTokens)).toEqual([10])
    stored.events.push({ seq: 1027, time: since + 1, type: 'assistant/attempt', data: { ...step, stream: usageStream(sample(20)) } })
    stored.revision = 'b'
    await f.scan()
    expect(f.requests()[1]).toMatchObject({ startOffset: 1026, endOffset: 1028, inputTokens: 20, model: route.model })
    expect(f.reads.map(item => item.offset)).toEqual([0, 1024, 1027])
    expect(f.close).toHaveBeenCalledTimes(2)
  })

  it('retries interrupted list/read/consumer work without repeating an earlier successful batch', async () => {
    const stored = log('web', attempt(since, 10))
    const f = fixture(stored)
    const privateError = new Error('private-path private-content')
    vi.spyOn(f.persistence, 'list').mockRejectedValueOnce(privateError)
    await f.scan()
    await f.scan()
    stored.events.push(...attempt(since + 1, 20).map(event => ({ ...event, seq: event.seq + 2 })))
    stored.revision = 'b'
    const open = f.persistence.open
    vi.spyOn(f.persistence, 'open').mockImplementationOnce(async (...args) => ({
      ...await open(...args), read: async () => { throw privateError },
    }))
    await f.scan()
    expect(f.close).toHaveBeenCalledTimes(2)
    f.receive.mockImplementationOnce(() => { throw privateError })
    await f.scan()
    await f.scan()
    await f.scan()
    expect(f.receive.mock.calls.map(([, batch]) => batch.requests.map(row => row.inputTokens))).toEqual([[10], [20], [20]])
    expect(f.warn).toHaveBeenCalled()
    expect(JSON.stringify(f.warn.mock.calls)).not.toMatch(/private|web/)
    expect(f.close).toHaveBeenCalledTimes(4)
  })

  it('rejects partial or non-contiguous logs without blocking other sessions, and invalidates removed sessions', async () => {
    const broken = log('broken', attempt(since, 10))
    broken.events[1]!.seq = 3
    const other = log('other', attempt(since, 20))
    const f = fixture(broken, other)
    await f.scan()
    expect(f.requests().map(row => row.inputTokens)).toEqual([20])
    broken.events[1]!.seq = 1
    f.logs.pop()
    await f.scan()
    f.logs.push(log('other', attempt(since, 30)))
    await f.scan()
    expect(f.requests().map(row => row.inputTokens)).toEqual([20, 10, 30])
    expect(f.close).toHaveBeenCalledTimes(4)
  })

  it('retries a missing tail and refuses a replacement between list and open until relisted', async () => {
    const stored = log('resumed', attempt(since, 70))
    const f = fixture(stored)
    const list = f.persistence.list
    vi.spyOn(f.persistence, 'list').mockImplementationOnce(async () => [
      { ...(await list())[0]!, eventCount: 3 },
    ])
    await f.scan()
    const open = f.persistence.open
    vi.spyOn(f.persistence, 'open').mockImplementationOnce(async (...args) => {
      stored.header.version++
      return open(...args)
    })
    await f.scan()
    expect(f.receive).not.toHaveBeenCalled()
    await f.scan()
    expect(f.requests().map(row => row.inputTokens)).toEqual([70])
    expect(f.close).toHaveBeenCalledTimes(3)
  })

  it('aborts an active read on dispose, closes the handle and drops later scans and outputs', async () => {
    const f = fixture(log('first', attempt(since, 10)), log('second', attempt(since, 20)))
    const list = vi.spyOn(f.persistence, 'list')
    const open = f.persistence.open
    let aborted = false
    const opened = vi.spyOn(f.persistence, 'open').mockImplementationOnce(async (...args) => ({
      ...await open(...args),
      read: async (_offset, _length, options) => {
        f.reader.dispose()
        aborted = options?.signal?.aborted === true
        return { events: attempt(since, 10) }
      },
    }))
    await Promise.all([f.scan(), f.scan()])
    await f.scan()
    expect(aborted).toBe(true)
    expect(list).toHaveBeenCalledTimes(1)
    expect(opened).toHaveBeenCalledTimes(1)
    expect(opened.mock.calls[0]?.[1]).toBe('read')
    expect(f.close).toHaveBeenCalledTimes(1)
    expect(f.warn).not.toHaveBeenCalled()
    expect(f.receive).not.toHaveBeenCalled()
  })
})
