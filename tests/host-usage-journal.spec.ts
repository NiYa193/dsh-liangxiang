import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBackendHttpApi } from '../src/backend/http.ts'
import type { SettledUsageBatch } from '../src/compat/dsh/settled-usage.ts'
import type { DshSessionPersistence } from '../src/compat/dsh/durable-usage.ts'
import { BackendLiangService } from '../src/host/backend-service.ts'
import { BackendClientError, createBackendClient, type BackendClient } from '../src/host/backend-client.ts'
import { generateCommunityKeypair } from '../src/host/community-keys.ts'
import { UsageJournal, withIdentityLock } from '../src/host/usage-journal.ts'
import type { OnlineDailyUsage } from '../src/host/usage-projection.ts'
import { createBackendFixture, DAY_MS, FIXED_NOW } from './helpers/backend.ts'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const done of cleanups.splice(0).reverse()) await done()
})

function batch(tokens = 50_000, offset = 1, endedAt = FIXED_NOW, model = 'deepseek-v4-pro'): SettledUsageBatch {
  return { kind: 'settled-requests', sessionFormat: 4, throughOffset: offset + 2,
    requests: [{ coordinates: [1, Math.ceil(offset / 3), 0], startOffset: offset, endOffset: offset + 2, endedAt, model, provider: 'local-fixture', inputTokens: tokens, outputTokens: 0 }] }
}

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'liangxiang-usage-'))
  const f = createBackendFixture({ LIANGXIANG_STARTER_INCENSE: '0' })
  const { clock, service } = f
  const identity = generateCommunityKeypair('test-installation')
  const id = identity.installationId
  const day = () => service.businessDate()
  const state = () => service.dailyState(id).authoritative_personal_state
  const legacy = (n: number) => service.applyTokenClaim(id, { claim_business_date: day(), claimed_effective_tokens: n })
  const claims = () => service.retentionFootprint().usage_attempt_receipt
  cleanups.push(() => rmSync(home, { recursive: true, force: true }), f.close)
  function host(desktop = false, options: Partial<BackendClient> = {}, previous?: OnlineDailyUsage) {
    const client = {
      baseUrl: 'http://127.0.0.1:1',
      bootstrap: async owner => service.bootstrap(owner),
      dailyState: async owner => service.dailyState(owner),
      submitClaim: vi.fn(async (owner, n, date) => service.applyTokenClaim(owner, { claimed_effective_tokens: n, claim_business_date: date })),
      submitAttempts: vi.fn(async (owner, claim) => service.applyUsageAttempts(owner, claim)),
      dispose: () => {},
      ...options,
    } as BackendClient
    const journal = new UsageJournal(home, desktop, clock)
    const h = new BackendLiangService({ client, timezone: 'Asia/Shanghai', clock, claimDebounceMs: 60_000, warn() {}, requireJournal: true })
    const close = () => { h.dispose(); journal.close() }
    cleanups.push(close)
    h.attachCommunityIdentity(identity)
    h.hydrateUsage(new Map([['known', { inputHwm: 0, outputHwm: 0, settledOffset: 0, baselineOffset: 0, sessionFormat: 4 }]]),
      previous ? new Map([[day(), previous]]) : new Map(), { putDailyUsage() {}, putWatermark() {}, deleteDailyUsage() {} })
    h.coordinateUsage(journal, clock.now())
    return {
      h, client, journal, close,
      ready: () => h.refreshBootstrap(),
      flush: () => h['flushClaim'](),
      use: (session: string, usage = batch(50_000, 1, clock.now()), inherited = 0) =>
        h.observeUsage(session, usage, { kind: 'live', firstLiveSeq: inherited }),
    }
  }
  return { ...f, identity, id, day, state, legacy, home, host, claims }
}

function persistence(at: number, session = 'legacy') {
  const header = { version: 4, createdAt: at, id: session }
  const events = [
    { seq: 0, time: at, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 1, time: at, type: 'request/context', data: { model: 'deepseek-v4-pro' } },
    { seq: 2, time: at, type: 'assistant/message', data: { turn: 1, step: 1, usage: { inputTokens: 50_000, outputTokens: 0 } } },
  ]
  return {
    async list() { return [{ header, formatStatus: 'current', revision: '1' }] },
    async open(id, access) { return { id, access, header, inheritedEventCount: 0, read: async () => ({ events }), close: async () => {} } },
  } satisfies DshSessionPersistence
}

describe('shared Web/Desktop settlement', () => {
  it('recovers undated requests when a follower exits before its first bootstrap', async () => {
    const f = fixture(), desktop = f.host(true)
    await desktop.ready()
    await desktop.flush()
    const web = f.host(false, { bootstrap: () => new Promise(() => {}) })
    web.use('yesterday')
    f.clock.advance(DAY_MS)
    await desktop.ready()
    web.use('today')
    web.close()
    await desktop.flush()
    expect(f.claims()).toBe(1)
    expect(f.state().remaining_incense).toBe(1)
  })

  it('keeps Desktop active when Web switches to local and back before closing', async () => {
    const f = fixture(), desktop = f.host(true), web = f.host()
    await Promise.all([desktop.ready(), web.ready()])
    await desktop.flush()
    web.journal.offline()
    web.journal.offlineBatch('local', batch())
    desktop.use('online')
    desktop.use('local')
    await desktop.flush()
    expect(f.state().remaining_incense).toBe(1)
    web.journal.bind(f.identity, web.client.baseUrl)
    web.close()
    desktop.use('alone')
    await desktop.flush()
    expect(f.state().remaining_incense).toBe(2)
  })

  it('arbitrates simultaneous first opens without blocking the event loop', async () => {
    const { home } = fixture()
    const order: number[] = []
    await Promise.all([1, 2].map(i => withIdentityLock(home, async () => {
      order.push(i)
      await new Promise(resolve => setTimeout(resolve, 10))
      order.push(i)
    })))
    expect(order).toEqual([1, 1, 2, 2])
  })

  it('lets Desktop take over, forwards Web work and coalesces a replay seen after personal refresh', async () => {
    const f = fixture(), web = f.host()
    await web.ready()
    await web.flush()
    const desktop = f.host(true)
    await desktop.ready()
    await desktop.flush()
    web.use('one')
    desktop.use('two')
    await web.flush()
    expect(f.claims()).toBe(0)
    await desktop.flush()
    expect(f.claims()).toBe(2)
    await web.h.refreshPersonal()
    web.use('two')
    desktop.use('one')
    await desktop.flush()
    expect(web.client.submitAttempts).not.toHaveBeenCalled()
    expect(f.state()).toMatchObject({ claimed_effective_tokens: 100_000, remaining_incense: 2 })
    expect(web.h.getWireState().personal.effectiveTokensToday).toBe(100_000)
    desktop.close()
    web.use('three')
    await web.flush()
    expect(f.state().remaining_incense).toBe(3)
  })

  it('replays a stale JSON cursor before and after bootstrap without paying the same request twice', async () => {
    const f = fixture(), a = f.host(), b = f.host(true)
    await Promise.all([a.ready(), b.ready()])
    a.use('known')
    b.use('other')
    await b.flush()
    a.close(); b.close()
    const restarted = f.host()
    restarted.h.observeUsage('known', batch(), { kind: 'catchup' })
    await restarted.ready()
    restarted.h.observeUsage('known', batch(), { kind: 'catchup' })
    await restarted.flush()
    expect(f.state().remaining_incense).toBe(2)
    expect(f.claims()).toBe(2)
  })

  it.each([false, true])('survives crash with unconfirmed delivery (committed = %s)', async committed => {
    const f = fixture()
    const send = vi.fn<NonNullable<BackendClient['submitAttempts']>>(async (id, claim) => {
      if (committed) f.service.applyUsageAttempts(id, claim)
      throw new Error('connection reset')
    })
    const first = f.host(true, { submitAttempts: send })
    first.use('local-private-session')
    await first.ready()
    await first.flush()
    expect(f.state().remaining_incense).toBe(committed ? 1 : 0)
    first.close()
    const retry = f.host()
    await retry.ready()
    retry.use('other')
    await retry.flush()
    const original = send.mock.calls[0]![1].attempts[0]!
    expect(vi.mocked(retry.client.submitAttempts!).mock.calls[0]![1].attempts[0]).toEqual(original)
    expect(Object.keys(original).sort()).toEqual(['attempt_id', 'half_tokens'])
    expect(f.state().remaining_incense).toBe(2)
    expect(f.claims()).toBe(2)
    const file = readFileSync(join(f.home, 'storages', 'liangxiang-usage', 'settlements.sqlite'))
    for (const privateText of [f.identity.privateKeyPem, 'local-private-session', 'deepseek-v4-pro']) {
      expect(file.includes(privateText)).toBe(false)
    }
  })

  it('keeps a receipt mismatch pending even when another Host advances the wallet', async () => {
    const f = fixture()
    let corrupt = true
    const first = f.host(true, { async submitAttempts(id, claim) {
      const reply = f.service.applyUsageAttempts(id, claim)
      return corrupt ? { ...reply, attempt_ids: [] } : reply
    } })
    await first.ready()
    first.use('a'); await first.flush()
    expect(first.h.getWireState().authorityAvailable).toBe(false)
    corrupt = false
    f.clock.advance(3_000)
    await first.ready()
    first.use('b'); await first.flush()
    expect(f.state().remaining_incense).toBe(2)
    expect(f.claims()).toBe(2)
    expect(first.journal.next(f.day(), 100_000, f.day)).toBeNull()
  })

  it('takes over a stalled network request after lease expiry, including a late reply', async () => {
    const f = fixture(), delayed = Promise.withResolvers<void>()
    const desktop = f.host(true, { async submitAttempts(id, claim) {
      const reply = f.service.applyUsageAttempts(id, claim)
      await delayed.promise
      return reply
    } })
    const web = f.host()
    await Promise.all([desktop.ready(), web.ready()])
    desktop.use('a')
    const pending = desktop.flush()
    f.clock.advance(9_000)
    web.use('b')
    await web.flush()
    delayed.resolve()
    await pending
    await desktop.h.refreshPersonal()
    expect(f.state().remaining_incense).toBe(2)
    expect(desktop.h.getWireState().personal.remainingIncense).toBe(2)
  })

  it('holds offline attempts before bootstrap, after server rollover and across process restart', async () => {
    const f = fixture(), a = f.host()
    a.use('yesterday')
    a.close()
    f.clock.advance(DAY_MS)
    const next = f.host()
    next.use('today')
    await next.ready(); await next.flush()
    expect(f.state().claimed_effective_tokens).toBe(50_000)
    expect(f.claims()).toBe(1)
    next.use('late-previous-day', batch())
    await next.flush()
    expect(f.state().remaining_incense).toBe(1)
  })

  it('does not replay a previous-day in-flight claim into the new day', async () => {
    const f = fixture(), delayed = Promise.withResolvers<void>()
    const first = f.host(false, { async submitAttempts(id, claim) {
      await delayed.promise
      return f.service.applyUsageAttempts(id, claim)
    } })
    await first.ready()
    first.use('old')
    const request = first.flush()
    f.clock.advance(DAY_MS)
    first.use('new')
    delayed.resolve()
    await request
    await first.ready(); await first.flush()
    expect(f.state().claimed_effective_tokens).toBe(50_000)
    expect(f.claims()).toBe(1)
  })

  it('isolates an identity switch and fences inherited requests and old sessions', async () => {
    const f = fixture(), a = f.host()
    await a.ready()
    a.use('known')
    a.use('fork', batch(), 3)
    await a.flush()
    f.clock.advance(1000)
    const other = generateCommunityKeypair()
    a.h.attachCommunityIdentity(other)
    await a.ready()
    a.use('known', batch())
    a.use('untouched-old-session', batch())
    a.use('fresh')
    await a.flush()
    expect(f.state().remaining_incense).toBe(1)
    expect(f.service.dailyState(other.installationId).authoritative_personal_state.remaining_incense).toBe(1)
  })

  it('keeps request identity through offset renumbering and preserves a billed retry', async () => {
    const f = fixture(), a = f.host(true)
    await a.ready()
    const original = batch()
    const moved = { ...original.requests[0]!, startOffset: 4, endOffset: 6 }
    a.use('migrated', original)
    await a.flush()
    a.use('migrated', { ...original, sessionFormat: 5, throughOffset: 9, requests: [
      moved, { ...moved, startOffset: 7, endOffset: 9, coordinates: [1, 1, 1] },
    ] })
    await a.flush()
    expect(f.claims()).toBe(2)
    expect(f.state().remaining_incense).toBe(2)
  })

  it('uses half units across senders and paginates a large catch-up without losing tails', async () => {
    const f = fixture(), a = f.host(true), b = f.host()
    await Promise.all([a.ready(), b.ready()])
    a.use('half', batch(1, 1, FIXED_NOW, 'unknown'))
    b.use('half-too', batch(99_999, 1, FIXED_NOW, 'deepseek-flash'))
    for (let i = 0; i < 129; i++) b.use('queue', batch(50_000, 1 + i * 3))
    await a.flush()
    expect(f.claims()).toBe(131)
    expect(f.state().remaining_incense).toBe(130)
    expect(vi.mocked(a.client.submitAttempts!).mock.calls.map(x => x[1].attempts.length)).toEqual([64, 64, 3])
  })

  it('prevents duplicate credit between offline and online including a stale JSON write', async () => {
    const f = fixture(), a = f.host()
    await a.ready()
    a.use('first')
    await a.flush()
    a.journal.offline()
    expect(a.journal.offlineBatch('first', batch()).requests).toEqual([])
    expect(a.journal.offlineBatch('second', batch()).requests).toHaveLength(1)
    const next = f.host()
    await next.ready()
    next.use('second')
    await next.flush()
    expect(f.state().remaining_incense).toBe(1)
  })

  it('imports an unsubmitted legacy suffix only once, preserving the Flash carry', async () => {
    const f = fixture()
    const row = { inputTokens: 49_999, outputTokens: 0, weightCarry: 5000, observedAt: FIXED_NOW }
    for (let i = 0; i < 2; i++) {
      const h = f.host(false, {}, row)
      await h.ready()
      h.use('half', batch(1, 1, FIXED_NOW, 'unknown'))
      await h.flush(); h.close()
    }
    expect(f.state().remaining_incense).toBe(1)
    expect(f.state().claimed_effective_tokens).toBe(50_000)
  })
})

describe('compatibility with cumulative claims', () => {
  it('does not reserve the day if a user opens and closes Desktop without usage', async () => {
    const f = fixture(), desktop = f.host(true)
    await desktop.ready(); await desktop.flush()
    desktop.close()
    expect(f.legacy(50_000).claim_applied).toBe(true)
    expect(f.state().remaining_incense).toBe(1)
  })

  it.each([false, true])('does not add recovered old work to an already advanced ledger after slow bootstrap (overnight=%s)', async overnight => {
    const f = fixture(), delay = Promise.withResolvers<void>()
    let blocked = !overnight
    const next = f.host(true, { async bootstrap(id) {
      if (blocked) await delay.promise
      return f.service.bootstrap(id)
    } })
    if (overnight) {
      await next.ready()
      blocked = true
      f.clock.advance(DAY_MS)
      void next.ready()
    }
    f.clock.advance(1_000)
    const t = f.clock.now()
    f.legacy(50_000)
    next.h.followDurableUsage(persistence(t, 'known'))
    next.h.observeUsage('known', batch(50_000, 1, t), { kind: 'catchup' })
    next.use('new-offline')
    if (overnight) f.clock.advance(1_000)
    delay.resolve()
    await next.ready(); await next.flush()
    await vi.waitFor(() => expect(next.h['scanning']).toBe(false))
    await next.flush()
    expect(f.state().claimed_effective_tokens).toBe(100_000)
    expect(f.state().remaining_incense).toBe(2)
  })

  it('keeps pending work during server throttling without locking voting', async () => {
    const f = fixture()
    let busy = true
    const a = f.host(true, { async submitAttempts(id, claim) {
      if (busy) throw new BackendClientError('busy', 429, 'identity_rate_limited', 10_000)
      return f.service.applyUsageAttempts(id, claim)
    } })
    await a.ready()
    a.use('busy')
    await a.flush()
    expect(a.h['authorityAvailable']).toBe(true)
    busy = false
    f.clock.advance(9_000)
    await a.flush()
    expect(f.claims()).toBe(0)
    f.clock.advance(1_000)
    await a.flush()
    expect(f.state().remaining_incense).toBe(1)
  })

  it('does not import and recover the same offline legacy suffix after a night away', async () => {
    const f = fixture(), a = f.host(true)
    await a.ready(); await a.flush(); a.close()
    f.clock.advance(DAY_MS)
    const morning = f.clock.now()
    f.clock.advance(5_000)
    const next = f.host(true, {}, { inputTokens: 50_000, outputTokens: 0, weightCarry: 0, observedAt: morning })
    next.h.observeUsage('known', batch(50_000, 1, morning), { kind: 'catchup' })
    next.h.followDurableUsage(persistence(morning, 'known'))
    await next.ready(); await next.flush()
    await vi.waitFor(() => expect(next.h['scanning']).toBe(false))
    await next.flush()
    expect(f.state().claimed_effective_tokens).toBe(50_000)
    expect(f.claims()).toBe(1)
    next.h.followDurableUsage(persistence(morning + 1, 'different'))
    await next.flush()
    await vi.waitFor(() => expect(next.h['scanning']).toBe(false))
    await next.flush()
    expect(f.state().claimed_effective_tokens).toBe(100_000)
    expect(f.claims()).toBe(2)
  })

  it('uses the same locked target with a server lacking the new capability and a lost response', async () => {
    const f = fixture()
    const old = { bootstrap: async () => {
      const frame = f.service.bootstrap(f.id)
      delete frame.usage_protocol
      return frame
    } }
    const a = f.host(true, { ...old, async submitClaim(_, amount) {
      f.legacy(amount)
      throw new Error('response lost')
    } })
    await a.ready()
    a.use('a')
    await a.flush()
    a.close()
    const b = f.host(false, old)
    await b.ready()
    b.use('b')
    await b.flush(); await b.flush()
    expect(b.client.submitAttempts).not.toHaveBeenCalled()
    expect(f.state().remaining_incense).toBe(2)
  })

  it('keeps a day with earlier legacy claims cumulative and switches at the next clean day', async () => {
    const f = fixture()
    f.legacy(50_000)
    const a = f.host()
    await a.ready()
    a.use('today')
    await a.flush()
    expect(a.client.submitAttempts).not.toHaveBeenCalled()
    expect(f.state().remaining_incense).toBe(2)
    f.clock.advance(DAY_MS)
    await a.ready()
    a.use('tomorrow')
    await a.flush()
    expect(f.state().remaining_incense).toBe(3)
    expect(f.claims()).toBe(1)
  })

  it('does not import a legacy-only morning twice after the new Host was closed overnight', async () => {
    const f = fixture(), a = f.host(true)
    await a.ready(); await a.flush(); a.close()
    f.clock.advance(DAY_MS)
    const morning = f.clock.now()
    f.legacy(50_000)
    f.clock.advance(5_000)
    const next = f.host(true)
    next.h.observeUsage('known', batch(50_000, 1, morning), { kind: 'catchup' })
    next.h.followDurableUsage(persistence(morning, 'known'))
    await next.ready()
    next.use('new')
    await next.flush()
    await vi.waitFor(() => expect(next.h['scanning']).toBe(false))
    await next.flush()
    expect(f.state().claimed_effective_tokens).toBe(100_000)
    expect(f.state().remaining_incense).toBe(2)
  })

  it('handles an older writer winning the race after bootstrap without replaying the shared event', async () => {
    const f = fixture(), a = f.host()
    await a.ready()
    a.use('overlap')
    f.legacy(50_000)
    await a.flush()
    expect(f.state().remaining_incense).toBe(1)
    a.use('other')
    await a.flush()
    expect(f.state().remaining_incense).toBe(2)
  })

  it('recovers the completed attempt only visible in an older Host via the read-only DSH seam', async () => {
    const f = fixture(), a = f.host(true)
    await a.ready()
    a.use('own')
    await a.flush()
    expect(f.legacy(100_000).claim_applied).toBe(false)
    a.h.followDurableUsage(persistence(FIXED_NOW))
    await a.flush()
    await vi.waitFor(() => expect(a.h['scanning']).toBe(false))
    await a.flush()
    expect(f.state().remaining_incense).toBe(2)
    a.use('legacy')
    await a.flush()
    expect(f.claims()).toBe(2)
  })

  it('signs the real Host request and checks the wallet returned over HTTP', async () => {
    const f = fixture()
    f.store.upsertIdentity({ installation_id: f.id, public_key: f.identity.publicKey,
      device_fingerprint: f.identity.deviceFingerprint, created_at: FIXED_NOW, last_seen_at: FIXED_NOW })
    const api = createBackendHttpApi({ ...f, voteRateLimitPerMinute: 500, log() {} })
    await new Promise<void>(resolve => api.server.listen(0, '127.0.0.1', resolve))
    cleanups.push(async () => { api.reset(); await new Promise<void>(resolve => api.server.close(() => resolve())) })
    const address = api.server.address()
    if (!address || typeof address === 'string') throw new Error('missing test server')
    const client = createBackendClient({ baseUrl: 'http://127.0.0.1:' + address.port, signer: () => f.identity })
    delete client.subscribeEvents
    const h = f.host(true, client)
    await h.ready()
    h.use('a')
    await h.flush()
    expect(f.claims()).toBe(1)
    expect(h.h.getWireState().personal.remainingIncense).toBe(1)
  })
})
