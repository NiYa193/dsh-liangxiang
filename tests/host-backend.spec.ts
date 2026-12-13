/**
 * Host <-> Backend end to end over real HTTP: DSH usage observation becomes a
 * Token claim, the claim becomes authoritative incense, votes spend it
 * atomically, and the browser wire frame carries the backend's published
 * snapshot (never a locally invented ratio).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveBackendConfig } from '../src/backend/config.ts'
import { createBackendHttpApi } from '../src/backend/http.ts'
import { LiangxiangBackendService } from '../src/backend/service.ts'
import { openBackendStore } from '../src/backend/store.ts'
import { BackendClientError, createBackendClient, type BackendClient } from '../src/host/backend-client.ts'
import { AUTO_DUMP_PERIOD_MS, DayEndService } from '../src/host/day-end-service.ts'
import { DEFAULT_DAY_END, type DayEndState } from '../src/shared/day-end.ts'
import { BackendLiangService } from '../src/host/backend-service.ts'
import type { DailyUsageRecord, SessionUsageWatermark } from '../src/host/usage-ledger.ts'
import type { UsageProjectionSink } from '../src/host/usage-projection.ts'
import { generateCommunityKeypair, type CommunityKeypair } from '../src/host/community-keys.ts'
import { wireToViewState } from '../src/client/store.ts'
import { parseWireState } from '../src/shared/wire.ts'
import { createMutableClock, DAY_MS, FIXED_NOW } from './helpers/backend.ts'
import { parseV1HistoryResponse } from '../src/shared/index.ts'
import { DEFAULT_INCENSE_WEIGHT_POLICY } from '../src/domain/index.ts'
import { nativeUsageSession, sample, finalMessage } from './helpers/dsh-usage.ts'
import { attachUsageObservation } from '../src/compat/dsh/usage-observer.ts'
import type { DshSessionRef, DshSessionEventSource } from '../src/compat/dsh/host-services.ts'
import type { DshUsageEvent } from '../src/compat/dsh/settled-usage.ts'
import type { MarketStreamEvent } from '../src/shared/market-v1.ts'

const INSTALLATION = 'inst-e2e-000001'
const SESSION = 'session-e2e-1'

interface Stack {
  client: BackendClient
  host: BackendLiangService
  backend: LiangxiangBackendService
  clock: ReturnType<typeof createMutableClock>
  stopNetwork: () => Promise<void>
  startNetwork: () => Promise<void>
  close: () => Promise<void>
}

let stack: Stack | null = null

describe('final DSH usage with static model rates', () => {
  it('does not mistake the 10-stick gift for usage already claimed during cold startup', async () => {
    const identity = generateCommunityKeypair('c'.repeat(64))
    const s = await startStack({}, {
      start: Date.UTC(2026, 9, 12, 4), signedIdentity: identity,
      beforeBootstrap: (host, clock) => host.observeUsage('cold-start', {
        kind: 'settled-requests', throughOffset: 3,
        requests: [{ startOffset: 1, endOffset: 3, endedAt: clock.now(), provider: 'deepseek-official', model: 'deepseek-flash', inputTokens: 100_000, outputTokens: 0 }],
      }, { kind: 'live', firstLiveSeq: 0 }),
    })
    await waitFor(() => s.backend.dailyState(identity.installationId).authoritative_personal_state.remaining_incense === 11, 'cold startup usage plus gift')
    expect(frame(s).personal.effectiveTokensToday).toBe(550_000)
    expect(s.backend.dailyState(identity.installationId).authoritative_personal_state.starter_tokens).toBe(500_000)
  })

  it('carries the wallet through offline midnight and adds the new-day gift plus final usage', async () => {
    const identity = generateCommunityKeypair('d'.repeat(64))
    const s = await startStack({}, { start: Date.UTC(2026, 9, 12, 4), signedIdentity: identity })
    await s.stopNetwork()
    await s.host.refreshNow()
    expect(frame(s).authorityAvailable).toBe(false)
    s.clock.advance(DAY_MS)
    s.host.observeUsage('overnight', {
      kind: 'settled-requests', throughOffset: 3,
      requests: [{ startOffset: 1, endOffset: 3, endedAt: s.clock.now(), provider: 'deepseek-official', model: 'deepseek-flash', inputTokens: 100_000, outputTokens: 0 }],
    }, { kind: 'live', firstLiveSeq: 0 })
    await s.startNetwork()
    // The ordinary reconnect backoff remains in force.
    await waitFor(() => { s.host.tick(); return frame(s).authorityAvailable }, 'new-day reconnect', 3_000)
    await waitFor(() => s.backend.dailyState(identity.installationId).authoritative_personal_state.remaining_incense === 21, 'prior-day wallet plus new-day gift and final offline usage')
    expect(s.backend.dailyState(identity.installationId).authoritative_personal_state.earned_incense).toBe(11)
    expect(frame(s).businessDate).toBe('2026-10-13')
  })

  it('credits final per-request usage through real HTTP, keeps the gift and publishes the same rule for the tooltip', async () => {
    const identity = generateCommunityKeypair('b'.repeat(64))
    const policy = {
      ...DEFAULT_INCENSE_WEIGHT_POLICY, revision: 99, version: 'server-test-v99',
      rules: [{ label: '后台新模型', model: 'future-route', weightBps: 10_000 }, ...DEFAULT_INCENSE_WEIGHT_POLICY.rules],
    }
    const s = await startStack({ LIANGXIANG_INCENSE_WEIGHT_POLICY: JSON.stringify(policy) }, {
      start: Date.UTC(2026, 9, 12, 4), signedIdentity: identity,
      backendReportedWeights: policy,
    })
    const session = nativeUsageSession('final-http')
    let listener: ((session: DshSessionRef, event: DshUsageEvent) => void) | null = null
    const source: DshSessionEventSource = { on: (_name, callback) => {
      listener = callback
      return () => { listener = null }
    } }
    const dispose = attachUsageObservation(
      { onChanged: () => () => undefined, snapshot: () => ({ asOfSeq: -1, values: {} }) },
      { list: () => [session] }, (id, value, origin) => s.host.observeUsage(id, value, origin), source,
    )
    const append = (type: string, data: unknown) => {
      const event = type === 'assistant/message' ? session.append(type, data, { surfaceOp: 'append' }) : session.append(type, data)
      // The native session uses wall time. Deliver its events on this stack's fixed Host clock.
      listener?.(session, { ...event, time: s.clock.now() })
    }
    try {
      expect(frame(s).personal.remainingIncense).toBe(10)
      append('step/start', { turn: 1, step: 1 })
      append('assistant/chunk', { turn: 1, step: 1, chunk: { type: 'usage', usage: sample(200_000) } })
      expect(frame(s).personal.effectiveTokensToday).toBe(500_000)
      append('assistant/message', finalMessage(sample(100_000), 'future-route'))
      append('step/end', { turn: 1, step: 1 })
      await waitFor(() => s.backend.dailyState(identity.installationId).authoritative_personal_state.remaining_incense === 11, 'final usage claim')
      await s.host.refreshNow()
      const wire = frame(s)
      expect(wire.personal.remainingIncense).toBe(11)
      expect(wire.incenseWeightPolicy).toEqual(DEFAULT_INCENSE_WEIGHT_POLICY)
      expect(wireToViewState(wire, 'live').incenseWeightPolicy).toEqual(wire.incenseWeightPolicy)
      const accepted = await s.host.vote({ caseId: wire.activeCase.id, voteType: 'up', requestId: 'final-rule-vote-0001' })
      expect(accepted.result.status).toBe('accepted')
      expect(accepted.state.personal.remainingIncense).toBe(10)
    } finally { dispose() }
  })
})

/** Cumulative DSH `tokenUsage` projection value (four disjoint buckets). */
function usage(uncachedInput: number, cacheRead: number, cacheWrite: number, output: number): unknown {
  return {
    uncachedInputTokens: uncachedInput,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
  }
}

/** Most integration cases exercise transport/accounting, not fallback rates. */
function observePro(
  host: BackendLiangService,
  sessionId: string,
  value: unknown,
  origin: Parameters<BackendLiangService['observeUsage']>[2],
): void {
  host.observeUsage(sessionId, value, origin, 'deepseek-v4-pro')
}

async function startStack(
  env: Record<string, string | undefined> = {},
  hostOptions: {
    claimDebounceMs?: number
    clockOffsetMs?: number
    timezone?: string
    start?: number
    signedIdentity?: CommunityKeypair
    existingFingerprintOwner?: CommunityKeypair
    beforeBootstrap?: (host: BackendLiangService, clock: ReturnType<typeof createMutableClock>, client: BackendClient) => void
    backendReportedWeights?: typeof DEFAULT_INCENSE_WEIGHT_POLICY
    beforeClaimAcknowledgement?: (tokens: number) => Promise<void>
    disableCloudStream?: boolean
    onCloudEvent?: (event: MarketStreamEvent) => void
  } = {},
): Promise<Stack> {
  const config = resolveBackendConfig(
    {
      LIANGXIANG_BACKEND_DB: ':memory:',
      LIANGXIANG_SNAPSHOT_SECONDS: '300',
      LIANGXIANG_MAX_TOKENS_PER_MINUTE: '0',
      LIANGXIANG_ADMISSION_INVENTORY_TARGET: '0',
      ...env,
    },
    () => undefined,
  )
  // Exercise compatibility with a backend reporting a different rule policy.
  if (hostOptions.backendReportedWeights !== undefined) config.incenseWeightPolicy = hostOptions.backendReportedWeights
  const clock = createMutableClock(hostOptions.start ?? FIXED_NOW)
  const store = openBackendStore(config.databasePath)
  const backend = new LiangxiangBackendService({ store, config, clock, warn: () => undefined })
  if (hostOptions.existingFingerprintOwner !== undefined) {
    const owner = hostOptions.existingFingerprintOwner
    if (owner.deviceFingerprint === null) throw new Error('existing owner requires a fingerprint')
    store.upsertIdentity({
      installation_id: owner.installationId,
      public_key: owner.publicKey,
      device_fingerprint: owner.deviceFingerprint,
      created_at: clock.now(),
      last_seen_at: clock.now(),
    })
  }
  if (hostOptions.signedIdentity !== undefined) backend.issueAdmissionTickets(1)
  const api = createBackendHttpApi({
    service: backend,
    store,
    voteRateLimitPerMinute: 0,
    allowUnsigned: hostOptions.signedIdentity === undefined,
    log: () => undefined,
  })
  await new Promise<void>((resolve) => api.server.listen(0, '127.0.0.1', resolve))
  const address = api.server.address()
  if (address === null || typeof address === 'string') throw new Error('backend did not bind a port')

  const identityRef = { current: hostOptions.signedIdentity ?? null }
  const client = createBackendClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    signer: () => identityRef.current,
  })
  if (hostOptions.disableCloudStream) delete client.subscribeEvents
  if (hostOptions.onCloudEvent !== undefined && client.subscribeEvents !== undefined) {
    const subscribe = client.subscribeEvents
    client.subscribeEvents = (id, callbacks) => subscribe(id, { ...callbacks, onEvent: event => {
      hostOptions.onCloudEvent?.(event)
      callbacks.onEvent(event)
    } })
  }
  if (hostOptions.beforeClaimAcknowledgement !== undefined) {
    const submitClaim = client.submitClaim.bind(client)
    client.submitClaim = async (...args) => {
      const response = await submitClaim(...args)
      await hostOptions.beforeClaimAcknowledgement?.(args[1])
      return response
    }
  }
  const host = new BackendLiangService({
    client,
    timezone: hostOptions.timezone ?? config.timezone,
    clock: { now: () => clock.now() + (hostOptions.clockOffsetMs ?? 0) },
    warn: () => undefined,
    claimDebounceMs: hostOptions.claimDebounceMs ?? 0,
    identityRef,
  })
  host.setAccountingAvailable(true)
  hostOptions.beforeBootstrap?.(host, clock, client)
  if (hostOptions.signedIdentity === undefined) host.attachIdentity(INSTALLATION)
  else host.attachCommunityIdentity(hostOptions.signedIdentity)
  await host.refreshBootstrap()

  stack = {
    client,
    host,
    backend,
    clock,
    stopNetwork: async () => {
      if (!api.server.listening) return
      await new Promise<void>((resolve) => api.server.close(() => resolve()))
    },
    startNetwork: async () => {
      if (api.server.listening) return
      await new Promise<void>((resolve) => api.server.listen(address.port, '127.0.0.1', resolve))
    },
    close: async () => {
      host.dispose()
      if (api.server.listening) {
        await new Promise<void>((resolve) => api.server.close(() => resolve()))
      }
      store.close()
    },
  }
  return stack
}

/** Poll until `predicate` holds (claims are debounced + asynchronous). */
async function waitFor(predicate: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function claimAcknowledged(s: Stack, tokens: number): boolean {
  const backend = s.backend.dailyState(INSTALLATION).authoritative_personal_state
  const host = frame(s).personal
  return backend.claimed_effective_tokens === tokens
    && host.remainingIncense === backend.remaining_incense
    && host.usedIncenseToday === backend.used_incense
}

function frame(s: Stack) {
  // Parse through the browser boundary: the host must emit a valid wire frame.
  return parseWireState(JSON.parse(JSON.stringify(s.host.getWireState())) as unknown)
}

afterEach(async () => {
  await stack?.close()
  stack = null
})

describe('online bootstrap', () => {
  it('tries every ticket returned by the public list instead of stopping after five races', async () => {
    const identity = generateCommunityKeypair('host-ticket-list-device')
    const attempts: string[] = []
    const tickets = Array.from({ length: 6 }, (_unused, index) => ({
      ticket_id: `ticket_${String(index).padStart(16, '0')}`,
      secret: `LX-ticket-${index}`,
      remaining_claims: 1,
      expires_at: FIXED_NOW + 60_000,
    }))
    const client = {
      admissionTickets: async () => ({
        schema_version: 1,
        server_time: FIXED_NOW,
        available_claims: 6,
        tickets,
      }),
      claimAdmission: async (_installationId: string, secret: string) => {
        attempts.push(secret)
        if (attempts.length <= 5) {
          throw new BackendClientError('ticket raced', 409, 'admission_ticket_exhausted')
        }
        return {
          schema_version: 1,
          claimed: true,
          installation_id: identity.installationId,
          ticket_id: tickets[5]!.ticket_id,
          server_time: FIXED_NOW,
        }
      },
      dispose: () => undefined,
    } as unknown as BackendClient
    const identityRef = { current: identity }
    const host = new BackendLiangService({
      client,
      timezone: 'Asia/Shanghai',
      clock: createMutableClock(FIXED_NOW),
      identityRef,
    })
    await (host as unknown as { enrollWithPublicTicket(installationId: string): Promise<void> })
      .enrollWithPublicTicket(identity.installationId)
    expect(attempts).toHaveLength(6)
    expect(attempts.at(-1)).toBe(tickets[5]!.secret)
    host.dispose()
  })

  it('refreshes the public ticket list after a whole visible page loses its races', async () => {
    const identity = generateCommunityKeypair('host-ticket-refresh-device')
    const first = {
      ticket_id: 'ticket_0000000000000001',
      secret: 'LX-raced-page-ticket',
      remaining_claims: 1,
      expires_at: FIXED_NOW + 60_000,
    }
    const second = {
      ticket_id: 'ticket_0000000000000002',
      secret: 'LX-refreshed-ticket',
      remaining_claims: 1,
      expires_at: FIXED_NOW + 60_000,
    }
    let listReads = 0
    const attempts: string[] = []
    const client = {
      admissionTickets: async () => {
        listReads += 1
        return {
          schema_version: 1,
          server_time: FIXED_NOW,
          available_claims: 2,
          tickets: [listReads === 1 ? first : second],
        }
      },
      claimAdmission: async (_installationId: string, secret: string) => {
        attempts.push(secret)
        if (secret === first.secret) {
          throw new BackendClientError('ticket raced', 409, 'admission_ticket_exhausted')
        }
        return {
          schema_version: 1,
          claimed: true,
          installation_id: identity.installationId,
          ticket_id: second.ticket_id,
          server_time: FIXED_NOW,
        }
      },
      dispose: () => undefined,
    } as unknown as BackendClient
    const host = new BackendLiangService({
      client,
      timezone: 'Asia/Shanghai',
      clock: createMutableClock(FIXED_NOW),
      identityRef: { current: identity },
    })

    await (host as unknown as { enrollWithPublicTicket(installationId: string): Promise<void> })
      .enrollWithPublicTicket(identity.installationId)

    expect(listReads).toBe(2)
    expect(attempts).toEqual([first.secret, second.secret])
    host.dispose()
  })

  it('serves a connecting frame immediately while community bootstrap is still in flight', () => {
    const client = {
      baseUrl: 'http://127.0.0.1:9',
      bootstrap: () => new Promise(() => undefined),
      dispose: () => undefined,
    } as unknown as BackendClient
    const host = new BackendLiangService({
      client,
      timezone: 'Asia/Shanghai',
      clock: createMutableClock(FIXED_NOW),
      warn: () => undefined,
    })
    host.attachIdentity(INSTALLATION)
    expect(host.isReady).toBe(true)
    expect(host.hasCommunityAuthority).toBe(false)
    const wire = parseWireState(JSON.parse(JSON.stringify(host.getWireState())) as unknown)
    expect(wire.authorityAvailable).toBe(false)
    expect(wire.activeCase.id).toBe('connecting')
    expect(wire.authorityMode).toBe('DEV_STAGING_ONLY')
    host.dispose()
  })

  it('fails the first community contact in 3s and keeps serving the connecting frame', async () => {
    const client = createBackendClient({
      baseUrl: 'http://127.0.0.1:4180',
      fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        })
      }),
    })
    const host = new BackendLiangService({
      client,
      timezone: 'Asia/Shanghai',
      clock: createMutableClock(FIXED_NOW),
      warn: () => undefined,
    })
    host.attachIdentity(INSTALLATION)
    const started = Date.now()
    await host.refreshBootstrap({ startup: true })
    expect(Date.now() - started).toBeLessThan(4_500)
    expect(host.isReady).toBe(true)
    expect(host.hasCommunityAuthority).toBe(false)
    expect(host.getWireState().authorityAvailable).toBe(false)
    host.dispose()
    client.dispose()
  }, 8_000)

  it('automatically fetches and consumes a public ticket on a signed first install', async () => {
    const identity = generateCommunityKeypair('host-admission-device')
    const s = await startStack({}, { signedIdentity: identity })
    expect(s.host.isReady).toBe(true)
    expect(s.host.installation).toBe(identity.installationId)
    expect(s.backend.admissionInventory().remainingClaims).toBe(0)
    expect(frame(s).authorityAvailable).toBe(true)
    expect(frame(s).authorityReason).toBeNull()
  })

  it('keeps the previous key intact and explains lost-key recovery without consuming a ticket', async () => {
    const oldIdentity = generateCommunityKeypair('host-reinstall-device')
    const newIdentity = generateCommunityKeypair('host-reinstall-device')
    const s = await startStack(
      { LIANGXIANG_REKEY_COOLDOWN_MS: '0' },
      { signedIdentity: newIdentity, existingFingerprintOwner: oldIdentity },
    )
    expect(s.host.isReady).toBe(true)
    expect(s.backend.admissionInventory().remainingClaims).toBe(1)
    expect(frame(s).authorityAvailable).toBe(false)
    expect(frame(s).authorityReason).toContain('恢复原身份文件')
  })

  it('serves a DEV_STAGING_ONLY frame with the backend case and a waiting snapshot', async () => {
    const s = await startStack()
    expect(s.host.isReady).toBe(true)
    const wire = frame(s)
    expect(wire.authorityMode).toBe('DEV_STAGING_ONLY')
    expect(wire.businessDate).toBe('2026-08-16')
    expect(wire.activeCase.id).toBe('case-2026-08-16')
    expect(wire.global.sequence).toBe(1)
    expect(wire.personal.effectiveTokensToday).toBe(0)

    const view = wireToViewState(wire, 'live')
    expect(view.authorityMode).toBe('DEV_STAGING_ONLY')
    expect(view.snapshot.liangziState).toBe('waiting')
    expect(view.snapshot.upRatio).toBeNull()
    expect(view.personal.remainingIncense).toBe(0)
  })

  it('pushes an operator broadcast through the snapshot cadence and expires back to 梁小号', async () => {
    const s = await startStack()
    expect(frame(s).broadcast).toBeNull()
    const notice = s.backend.setBroadcast('QQ群 453683905 已开，来群里一起出梁案', 'important', 1)

    await s.host.refreshSnapshot()
    expect(frame(s).broadcast).toMatchObject({
      id: notice.id,
      level: 'important',
      message: 'QQ群 453683905 已开，来群里一起出梁案',
    })

    s.clock.advance(60 * 60 * 1000)
    await s.host.refreshSnapshot()
    expect(frame(s).broadcast).toBeNull()
  })

  it('keeps observing Token offline, disables authority, and recovers automatically on the next tick', async () => {
    const s = await startStack({}, { claimDebounceMs: 60_000 })
    expect(frame(s).authorityAvailable).toBe(true)
    await s.stopNetwork()
    await s.host.refreshSnapshot()
    expect(frame(s).authorityAvailable).toBe(false)

    observePro(s.host, SESSION, usage(50_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    const offline = wireToViewState(frame(s), 'live')
    expect(offline.observedEarnedIncenseToday).toBe(1)
    expect(offline.personal.remainingIncense).toBe(0)
    await expect(s.host.vote({
      caseId: offline.activeCase.id,
      voteType: 'up',
      requestId: 'req-offline-0001',
    })).rejects.toThrow('temporarily unavailable')

    await s.startNetwork()
    await new Promise((resolve) => setTimeout(resolve, 1_050))
    await s.host.refreshBootstrap()
    expect(frame(s).authorityAvailable).toBe(true)
  })

  it('paints and claims usage when the host TZ date disagrees with the backend', async () => {
    // 22:00 UTC 16 Aug is already 17 Aug in Asia/Shanghai. A UTC-configured
    // host used to bucket tokens under the 16th while the panel read the 17th.
    const s = await startStack({}, {
      claimDebounceMs: 0,
      timezone: 'UTC',
      start: Date.UTC(2026, 7, 16, 22, 0, 0),
    })
    expect(s.backend.businessDate()).toBe('2026-08-17')
    observePro(s.host, SESSION, usage(0, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    observePro(s.host, SESSION, usage(50_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    expect(frame(s).personal.effectiveTokensToday).toBe(50_000)
    await waitFor(() => claimAcknowledged(s, 50_000), 'the claim to land on the backend date')
  })

  it('paints local incense immediately, without waiting for the remote claim', async () => {
    const s = await startStack({}, { claimDebounceMs: 60_000 })
    observePro(s.host, SESSION, usage(0, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    observePro(s.host, SESSION, usage(10_000, 20_000, 5_000, 15_000), { kind: 'live', firstLiveSeq: 0 })
    const wire = frame(s)
    expect(wire.personal.effectiveTokensToday).toBe(50_000)
    expect(wire.accounting.inputTokensToday).toBe(35_000)
    const view = wireToViewState(wire, 'live')
    // Ring progress is optimistic (painted immediately); spendable incense is
    // authoritative and stays 0 until the debounced claim lands.
    expect(view.personal.tokensToNextIncense).toBe(50_000)
    expect(view.personal.remainingIncense).toBe(0)
  })

  it('lowers tokensToNextIncense as live usage arrives, without waiting for the claim', async () => {
    const s = await startStack({}, { claimDebounceMs: 60_000 })
    observePro(s.host, SESSION, usage(0, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    observePro(s.host, SESSION, usage(10_000, 0, 0, 6_600), { kind: 'live', firstLiveSeq: 0 })
    const before = wireToViewState(frame(s), 'live').personal
    expect(before.effectiveTokensToday).toBe(16_600)
    expect(before.tokensToNextIncense).toBe(33_400)
    observePro(s.host, SESSION, usage(10_000, 0, 0, 6_900), { kind: 'live', firstLiveSeq: 0 })
    const after = wireToViewState(frame(s), 'live').personal
    expect(after.effectiveTokensToday).toBe(16_900)
    expect(after.tokensToNextIncense).toBe(33_100)
    expect(after.liangQiFill).toBeGreaterThan(before.liangQiFill)
  })

  it('repair-only reconciliation drops inflated local observation so the panel follows the server ledger', async () => {
    const s = await startStack({}, { claimDebounceMs: 60_000 })
    observePro(s.host, SESSION, usage(0, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    observePro(s.host, SESSION, usage(200_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    expect(frame(s).personal.effectiveTokensToday).toBe(200_000)
    expect(s.backend.dailyState(INSTALLATION).authoritative_personal_state.claimed_effective_tokens).toBe(0)
    await s.host.reconcileNow()
    expect(frame(s).personal.effectiveTokensToday).toBe(0)
    expect(wireToViewState(frame(s), 'live').personal.remainingIncense).toBe(0)
  })

  it('keeps painting new tokens after repair reconciliation when the server claim is ahead', async () => {
    const s = await startStack({}, { claimDebounceMs: 0 })
    observePro(s.host, SESSION, usage(0, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    observePro(s.host, SESSION, usage(50_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    await waitFor(() => claimAcknowledged(s, 50_000), 'the first stick to be claimed')
    await s.host.reconcileNow()
    expect(frame(s).personal.effectiveTokensToday).toBe(50_000)
    observePro(s.host, SESSION, usage(50_000, 0, 0, 3_000), { kind: 'live', firstLiveSeq: 0 })
    const view = wireToViewState(frame(s), 'live')
    expect(view.personal.effectiveTokensToday).toBe(53_000)
    expect(view.personal.tokensToNextIncense).toBe(47_000)
    expect(view.personal.remainingIncense).toBe(1)
  })

  it('claims the local suffix on top of the server ledger after repair reconciliation', async () => {
    const s = await startStack({}, { claimDebounceMs: 0 })
    observePro(s.host, SESSION, usage(0, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    observePro(s.host, SESSION, usage(50_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    await waitFor(() => claimAcknowledged(s, 50_000), 'the first stick to be claimed')
    await s.host.reconcileNow()
    expect(s.backend.dailyState(INSTALLATION).authoritative_personal_state.claimed_effective_tokens).toBe(50_000)
    // Same session: watermarks keep the original 50k from being dumped again.
    // New output is a suffix that must raise the ledger, not replace it.
    observePro(s.host, SESSION, usage(50_000, 0, 0, 50_000), { kind: 'live', firstLiveSeq: 0 })
    // The backend updates its ledger before the HTTP response reaches the
    // host. Wait for both sides of that boundary before asserting the view.
    await waitFor(
      () => claimAcknowledged(s, 100_000)
        && wireToViewState(frame(s), 'live').personal.remainingIncense === 2,
      'the post-reconcile suffix to reach the backend ledger and host snapshot',
    )
    expect(wireToViewState(frame(s), 'live').personal.remainingIncense).toBe(2)
  })

  it('can vote with incense earned after repair reconciliation reset the local daily total', async () => {
    const s = await startStack({}, { claimDebounceMs: 0 })
    observePro(s.host, SESSION, usage(0, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    observePro(s.host, SESSION, usage(50_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    await waitFor(() => claimAcknowledged(s, 50_000), 'the first stick to be claimed')
    const caseId = frame(s).activeCase.id
    const spent = await s.host.vote({ caseId, voteType: 'up', requestId: 'req-e2e-spent01' })
    expect(spent.result.status).toBe('accepted')
    expect(s.backend.dailyState(INSTALLATION).authoritative_personal_state.remaining_incense).toBe(0)
    await s.host.reconcileNow()
    observePro(s.host, SESSION, usage(50_000, 0, 0, 50_000), { kind: 'live', firstLiveSeq: 0 })
    await waitFor(
      () => s.backend.dailyState(INSTALLATION).authoritative_personal_state.claimed_effective_tokens === 100_000,
      'the new stick to land after repair reconciliation',
    )
    const again = await s.host.vote({ caseId, voteType: 'down', requestId: 'req-e2e-spent02' })
    expect(again.result.status).toBe('accepted')
    expect(s.backend.dailyState(INSTALLATION).authoritative_personal_state.remaining_incense).toBe(0)
  })

  it('does not re-add the local daily total when the server ledger is already ahead', async () => {
    const s = await startStack({}, { claimDebounceMs: 0 })
    observePro(s.host, SESSION, usage(0, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    observePro(s.host, SESSION, usage(50_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    await waitFor(() => claimAcknowledged(s, 50_000), 'the first stick to be claimed')
    // Another host (or tab) raised the shared ledger to 200k out of band.
    s.backend.applyTokenClaim(INSTALLATION, {
      claimed_effective_tokens: 200_000,
      claim_business_date: s.backend.dailyState(INSTALLATION).business_date,
    })
    // Re-bootstrap re-reads the ledger and re-baselines the local daily total.
    // The local 50k is already inside the 200k ledger and must not be added
    // on top (that would double-count it to 250k).
    await s.host.refreshBootstrap()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(s.backend.dailyState(INSTALLATION).authoritative_personal_state.claimed_effective_tokens).toBe(200_000)
  })

  it('does not re-claim a catch-up session after a stale persist hydrate', async () => {
    const s = await startStack({}, { claimDebounceMs: 0 })
    const alreadyThere = usage(2_000_000, 0, 0, 150_000)
    observePro(s.host, SESSION, alreadyThere, { kind: 'catchup' })
    s.host.hydrateUsage(
      new Map([[SESSION, { inputHwm: 50_000, outputHwm: 0 }]]),
      new Map(),
      { putWatermark: () => undefined, putDailyUsage: () => undefined, deleteDailyUsage: () => undefined },
    )
    observePro(s.host, SESSION, alreadyThere, { kind: 'live', firstLiveSeq: 0 })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(s.backend.dailyState(INSTALLATION).authoritative_personal_state.claimed_effective_tokens).toBe(0)
    expect(frame(s).personal.effectiveTokensToday).toBe(0)
  })

  it('waits for the host acknowledgement even when the backend has already recorded the claim', async () => {
    let releaseResponse: () => void = () => undefined
    const responseHeld = new Promise<void>((resolve) => { releaseResponse = resolve })
    const s = await startStack({}, {
      beforeClaimAcknowledgement: async (tokens) => {
        if (tokens >= 50_000) await responseHeld
      },
    })
    try {
      observePro(s.host, SESSION, usage(0, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
      observePro(s.host, SESSION, usage(50_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
      await waitFor(
        () => s.backend.dailyState(INSTALLATION).authoritative_personal_state.claimed_effective_tokens === 50_000,
        'the server-side claim before delivering its response',
      )
      expect(frame(s).personal.remainingIncense).toBe(0)
      expect(claimAcknowledged(s, 50_000)).toBe(false)
      releaseResponse()
      await waitFor(() => claimAcknowledged(s, 50_000), 'the host acknowledgement')
      expect(wireToViewState(frame(s), 'live').personal.remainingIncense).toBe(1)
    } finally { releaseResponse() }
  })

  it('reconciles a committed claim after its HTTP response is lost without crediting a preceding SSE wallet twice', async () => {
    let release: () => void = () => undefined
    const held = new Promise<void>(resolve => { release = resolve })
    const targets: number[] = []
    let pushedCredit = false
    const s = await startStack({}, {
      onCloudEvent: event => { if ((event.market_state?.wallet.available_incense ?? 0) > 0) pushedCredit = true },
      beforeClaimAcknowledgement: async target => {
        targets.push(target)
        if (targets.length === 1) { await held; throw new BackendClientError('response was lost') }
      },
    })
    try {
      observePro(s.host, SESSION, usage(0, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
      observePro(s.host, SESSION, usage(50_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
      await waitFor(() => pushedCredit, 'the earlier cloud wallet event', 3_000)
      expect(frame(s).personal.remainingIncense).toBe(0)
      release()
      await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === 50_000
        && frame(s).personal.remainingIncense === 1, 'an explicit signed ledger read to acknowledge the committed claim')
      await s.host.refreshBootstrap()
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(targets).toEqual([50_000])
      expect(s.backend.dailyState(INSTALLATION).authoritative_personal_state.claimed_effective_tokens).toBe(50_000)
      expect(wireToViewState(frame(s), 'live').personal.tokensToNextIncense).toBe(50_000)
    } finally { release() }
  })

  it('does not swallow finalized usage that arrives while the preceding claim response is in flight', async () => {
    let release: () => void = () => undefined
    const held = new Promise<void>(resolve => { release = resolve })
    const targets: number[] = []
    const s = await startStack({}, { beforeClaimAcknowledgement: async target => {
      targets.push(target)
      if (targets.length === 1) await held
    } })
    try {
      observePro(s.host, SESSION, usage(0, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
      observePro(s.host, SESSION, usage(50_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
      await waitFor(() => s.backend.dailyState(INSTALLATION).authoritative_personal_state.claimed_effective_tokens === 50_000, 'the first claim commit')
      observePro(s.host, SESSION, usage(60_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
      expect(wireToViewState(frame(s), 'live').personal.tokensToNextIncense).toBe(40_000)
      release()
      await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === 60_000, 'both exact prefixes to be acknowledged')
      expect(targets).toEqual([50_000, 60_000])
      expect(s.backend.dailyState(INSTALLATION).authoritative_personal_state.claimed_effective_tokens).toBe(60_000)
      expect(frame(s).personal.remainingIncense).toBe(1)
      expect(wireToViewState(frame(s), 'live').personal.tokensToNextIncense).toBe(40_000)
    } finally { release() }
  })

  it('turns observed DSH usage into an authoritative claim (input+output, all buckets)', async () => {
    const s = await startStack()
    // 10k uncached + 20k cacheRead + 5k cacheWrite = 35k input; +15k output = 50k.
    observePro(s.host, SESSION, usage(0, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    observePro(s.host, SESSION, usage(10_000, 20_000, 5_000, 15_000), { kind: 'live', firstLiveSeq: 0 })
    await waitFor(() => claimAcknowledged(s, 50_000), 'the claim to be recorded')

    const wire = frame(s)
    expect(wire.accounting.inputTokensToday).toBe(35_000)
    expect(wire.accounting.outputTokensToday).toBe(15_000)
    const view = wireToViewState(wire, 'live')
    expect(view.personal.earnedIncenseToday).toBe(1)
    expect(view.personal.remainingIncense).toBe(1)
  })
})

describe('online voting', () => {
  async function stackWithIncense(count: number, extraTokens = 0): Promise<Stack> {
    const s = await startStack()
    observePro(s.host, SESSION, usage(0, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    observePro(s.host, SESSION, usage(count * 50_000 + extraTokens, 0, 0, 0), {
      kind: 'live',
      firstLiveSeq: 0,
    })
    await waitFor(
      () => claimAcknowledged(s, count * 50_000 + extraTokens),
      'the claim to be recorded',
    )
    return s
  }

  it('spends one incense and shows the new 梁位 on the same click', async () => {
    const s = await stackWithIncense(3, 47_000)
    const caseId = frame(s).activeCase.id
    const before = wireToViewState(frame(s), 'live')
    expect(before.personal.remainingIncense).toBe(3)
    expect(before.snapshot.liangziState).toBe('waiting')

    const outcome = await s.host.vote({ caseId, voteType: 'up', requestId: 'req-e2e-000001' })
    expect(outcome.result.status).toBe('accepted')
    const after = wireToViewState(frame(s), 'live')
    expect(after.personal.remainingIncense).toBe(2)
    // Ring fill (token progress) is untouched by spending.
    expect(after.personal.tokenRemainder).toBe(before.personal.tokenRemainder)
    // No extra round trip and no cadence wait: the vote's own snapshot is here.
    expect(after.snapshot.sequence).toBe(before.snapshot.sequence + 1)
    expect(after.snapshot.upVotes).toBe(1)
    expect(after.snapshot.uniqueVoters).toBe(1)
    expect(after.snapshot.liangziState).toBe('liang_zu')
  })

  it('is idempotent across a retry of the same request id', async () => {
    const s = await stackWithIncense(2)
    const caseId = frame(s).activeCase.id
    const first = await s.host.vote({ caseId, voteType: 'up', requestId: 'req-e2e-retry01' })
    const retry = await s.host.vote({ caseId, voteType: 'up', requestId: 'req-e2e-retry01' })
    expect(first.result.status).toBe('accepted')
    expect(retry.result.status).toBe('accepted')
    expect(frame(s).personal.usedIncenseToday).toBe(1)
    expect(wireToViewState(frame(s), 'live').personal.remainingIncense).toBe(1)
  })

  it('rejects a conflicting reuse of one request id', async () => {
    const s = await stackWithIncense(2)
    const caseId = frame(s).activeCase.id
    await s.host.vote({ caseId, voteType: 'up', requestId: 'req-e2e-conflic' })
    const conflict = await s.host.vote({ caseId, voteType: 'down', requestId: 'req-e2e-conflic' })
    expect(conflict.result).toMatchObject({ status: 'rejected', reason: 'idempotency_conflict' })
    expect(frame(s).personal.usedIncenseToday).toBe(1)
  })

  it('stops at the authoritative balance, not at a browser-side count', async () => {
    const s = await stackWithIncense(2)
    const caseId = frame(s).activeCase.id
    await s.host.vote({ caseId, voteType: 'up', requestId: 'req-e2e-spend01' })
    await s.host.vote({ caseId, voteType: 'down', requestId: 'req-e2e-spend02' })
    const denied = await s.host.vote({ caseId, voteType: 'up', requestId: 'req-e2e-spend03' })
    expect(denied.result).toMatchObject({ status: 'rejected', reason: 'insufficient_incense' })
    expect(wireToViewState(frame(s), 'live').personal.remainingIncense).toBe(0)
  })

  it('picks up an out-of-band balance change on the cadence', async () => {
    const s = await stackWithIncense(1)
    expect(frame(s).personal.effectiveTokensToday).toBe(50_000)
    // Someone else raised the claim for this installation (another tab/host).
    s.backend.applyTokenClaim(INSTALLATION, {
      claimed_effective_tokens: 200_000,
      claim_business_date: s.backend.businessDate(),
    })
    // The snapshot poll alone must not leave the panel on a stale balance.
    for (let i = 0; i < 5; i += 1) s.host.tick()
    await waitFor(() => frame(s).personal.effectiveTokensToday === 200_000, 'the balance to converge')
    expect(wireToViewState(frame(s), 'live').personal.remainingIncense).toBe(4)
  })

  it('converges two independent host-side callers on one authoritative pool', async () => {
    const s = await stackWithIncense(1)
    const caseId = frame(s).activeCase.id
    // Two tabs reach the same host and therefore the same backend ledger.
    const [a, b] = await Promise.all([
      s.host.vote({ caseId, voteType: 'up', requestId: 'req-e2e-tab-a01' }),
      s.host.vote({ caseId, voteType: 'down', requestId: 'req-e2e-tab-b01' }),
    ])
    const accepted = [a, b].filter((outcome) => outcome.result.status === 'accepted')
    expect(accepted).toHaveLength(1)
    expect(frame(s).personal.usedIncenseToday).toBe(1)
  })

  it('flushes a pending debounced claim before the vote is evaluated', async () => {
    const s = await startStack({}, { claimDebounceMs: 60_000 })
    observePro(s.host, SESSION, usage(0, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    observePro(s.host, SESSION, usage(50_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    // The panel already paints 1 炷 from local observation, but the claim is
    // debounced for a minute and has NOT reached the backend yet.
    expect(wireToViewState(frame(s), 'live').personal.effectiveTokensToday).toBe(50_000)
    expect(s.backend.dailyState(INSTALLATION).authoritative_personal_state.claimed_effective_tokens).toBe(0)

    const caseId = frame(s).activeCase.id
    const outcome = await s.host.vote({ caseId, voteType: 'up', requestId: 'req-e2e-flush01' })
    expect(outcome.result.status).toBe('accepted')
    // The vote flushed the claim first, so the backend recorded it.
    expect(s.backend.dailyState(INSTALLATION).authoritative_personal_state.claimed_effective_tokens).toBe(50_000)
  })
})

/** Pause delivery only after the backend has committed and the HTTP client has validated the reply. */
function holdReply<Args extends unknown[], Result>(request: (...args: Args) => Promise<Result>) {
  const received = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  return {
    received: received.promise,
    release: gate.resolve,
    request: async (...args: Args) => {
      const result = await request(...args)
      received.resolve()
      await gate.promise
      return result
    },
  }
}

describe('Host case consistency', () => {
  async function setup(signed = false) {
    // Exercise real HTTP in a fixed order. A concurrent SSE bootstrap would
    // mask which response first discovered the switch.
    const s = await startStack({}, {
      disableCloudStream: true,
      ...(signed ? { signedIdentity: generateCommunityKeypair('a'.repeat(64)) } : {}),
    })
    const owner = s.host.installation!
    const initial = frame(s)
    const frames = [initial]
    s.host.subscribe(() => frames.push(s.host.getWireState()))
    const observe = (total: number) => observePro(s.host, SESSION, usage(total, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    const held = holdReply(s.client.submitClaim)
    const claims = vi.spyOn(s.client, 'submitClaim').mockImplementationOnce(held.request)
    return { s, owner, initial, frames, observe, held, claims }
  }

  function checkFrames(frames: ReturnType<typeof frame>[]) {
    const dates = frames.map(wire => wire.businessDate)
    expect(dates).toEqual([...dates].sort())
    for (const wire of frames) {
      expect(wire.activeCase.businessDate).toBe(wire.businessDate)
      expect(wire.global.caseId).toBe(wire.activeCase.id)
    }
  }

  for (const signed of [false, true]) {
    const label = signed ? 'signed' : 'unsigned'

    it(label + ' adopts a same-day case discovered by a claim with its full published snapshot', async () => {
      const { s, initial, observe, held, frames, claims } = await setup(signed)
      const next = s.backend.publishCase('申报先看到新案').active_case
      const other = 'inst-other-case-voter'
      s.backend.applyTokenClaim(other, { claim_business_date: next.business_date, claimed_effective_tokens: 50_000 })
      const { global_snapshot: snapshot } = s.backend.vote(other, {
        case_id: next.id, vote_type: 'down', request_id: 'req-switch-other-vote',
      })
      observe(50_000)
      await held.received
      observe(51_234)
      held.release()
      const total = initial.personal.effectiveTokensToday + 51_234
      await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === total, 'both same-day claims')
      const current = frame(s)
      expect(current.activeCase).toMatchObject({ id: next.id, title: next.title })
      checkFrames(frames)
      expect(current.global).toMatchObject({ caseId: next.id, downVotes: 1, uniqueVoters: 1, sequence: snapshot.sequence })
      expect(claims.mock.calls.map(([, target]) => target)).toEqual([total - 1_234, total])
    })

    it(label + ' ignores a late previous-day claim and submits only the new-day suffix once', async () => {
      const { s, owner, initial, observe, held, frames, claims } = await setup(signed)
      observe(100_000)
      await held.received
      try {
        s.clock.advance(DAY_MS)
        await s.host.refreshBootstrap()
        expect(frame(s).businessDate).not.toBe(initial.businessDate)
        observe(101_234)
      } finally { held.release() }
      const today = s.backend.bootstrap(owner)
      const expected = (today.authoritative_personal_state.starter_tokens ?? 0) + 1_234
      const outcome = await s.host.vote({ caseId: today.active_case.id, voteType: 'up', requestId: 'req-switch-next-vote' })
      expect(outcome.result.status).toBe('accepted')
      checkFrames(frames)
      expect(claims.mock.calls).toEqual([
        [owner, initial.personal.effectiveTokensToday + 100_000, initial.businessDate],
        [owner, expected, today.business_date],
      ])
      expect(outcome.state.personal.confirmedEffectiveTokensToday).toBe(expected)
      expect(s.backend.dailyState(owner).authoritative_personal_state.claimed_effective_tokens).toBe(expected)
    })
  }

  it('preserves the newer same-day case and ledger after a delayed claim from the prior case', async () => {
    const { s, owner, observe, held, frames, claims } = await setup()
    observe(50_000)
    await held.received
    const next = s.backend.publishCase('申报晚到前已换案').active_case
    s.backend.applyTokenClaim(owner, { claim_business_date: next.business_date, claimed_effective_tokens: 150_000 })
    await s.host.refreshBootstrap()
    const start = frames.length
    observe(51_234)
    held.release()
    await s.host.vote({ caseId: next.id, voteType: 'up', requestId: 'req-switch-same-day' })
    checkFrames(frames)
    expect(frames.slice(start).every(wire => wire.activeCase.id === next.id
      && wire.personal.confirmedEffectiveTokensToday! >= 150_000)).toBe(true)
    expect(claims.mock.calls.map(([, target]) => target)).toEqual([50_000, 151_234])
    expect(frame(s).personal.confirmedEffectiveTokensToday).toBe(151_234)
  })

  it.each(['before', 'after'])('handles a pending bootstrap read %s publication but before the claim', async timing => {
    const { s, observe, held, frames, claims } = await setup()
    if (timing === 'after') s.backend.publishCase('刷新前换案')
    const older = holdReply(s.client.bootstrap)
    const reads = vi.spyOn(s.client, 'bootstrap').mockImplementationOnce(older.request)
    const pending = s.host.refreshBootstrap()
    await older.received
    if (timing === 'before') s.backend.publishCase('刷新期间换案')
    const next = s.backend.ensureActiveCase()
    observe(50_000)
    await held.received
    held.release()
    // Drain the claim continuations before allowing the pre-claim read to complete.
    await new Promise<void>(resolve => setImmediate(resolve))
    older.release()
    await pending
    await waitFor(() => frame(s).activeCase.id === next.id && frame(s).personal.confirmedEffectiveTokensToday === 50_000,
      'a complete fresh case after the stale read')
    checkFrames(frames)
    expect(reads).toHaveBeenCalledTimes(timing === 'before' ? 2 : 1)
    expect(claims).toHaveBeenCalledTimes(1)
  })

  it.each(['Asia/Shanghai', 'UTC'])('preserves usage at midnight during the first bootstrap in %s', async timezone => {
    const targets: number[] = []
    const s = await startStack({}, {
      start: Date.UTC(2026, 7, 16, 15, 59, 59), timezone, disableCloudStream: true,
      beforeBootstrap: (host, clock, client) => {
        const read = client.bootstrap
        vi.spyOn(client, 'bootstrap').mockImplementationOnce(async (...args) => {
          const yesterday = await read(...args)
          clock.advance(2_000)
          observePro(host, SESSION, usage(1_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
          return yesterday
        })
      },
      beforeClaimAcknowledgement: async tokens => { targets.push(tokens) },
    })
    expect(frame(s).businessDate).toBe('2026-08-17')
    expect(frame(s).accounting.inputTokensToday).toBe(1_000)
    await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === 1_000, 'first new-day credit')
    expect(targets).toEqual([1_000])
  })

  it('keeps hydrated usage on yesterday when fresh startup usage spans the backend midnight', async () => {
    const previous = { inputTokens: 50_000, outputTokens: 0, weightCarry: 0, observedAt: FIXED_NOW }
    const saved = new Map([['2026-08-16', previous]])
    const targets: number[] = []
    const s = await startStack({}, {
      start: Date.UTC(2026, 7, 16, 15, 59, 59), timezone: 'UTC', disableCloudStream: true,
      beforeBootstrap: (host, clock, client) => {
        host.hydrateUsage(new Map([[SESSION, { inputHwm: 50_000, outputHwm: 0 }]]), saved, {
          putWatermark: () => undefined,
          putDailyUsage: (day, record) => saved.set(day, record),
          deleteDailyUsage: day => saved.delete(day),
        })
        const read = client.bootstrap
        vi.spyOn(client, 'bootstrap').mockImplementationOnce(async (...args) => {
          const yesterday = await read(...args)
          clock.advance(2_000)
          observePro(host, SESSION, usage(51_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
          return yesterday
        })
      },
      beforeClaimAcknowledgement: async tokens => { targets.push(tokens) },
    })
    await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday !== 0, 'the startup suffix')
    expect(targets).toEqual([1_000])
    expect(saved.get('2026-08-16')).toEqual(previous)
    expect(saved.get('2026-08-17')?.inputTokens).toBe(1_000)
  })

  it.each([0, 2_000])('keeps both sides of local midnight in the same server day with %i later tokens', async later => {
    const targets: number[] = []
    const s = await startStack({}, {
      start: Date.UTC(2026, 7, 16, 23, 59, 59), timezone: 'UTC', disableCloudStream: true,
      beforeBootstrap: (host, clock, client) => {
        const observe = (total: number) => observePro(host, SESSION, usage(total, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
        const read = client.bootstrap
        vi.spyOn(client, 'bootstrap').mockImplementationOnce(async (...args) => {
          const response = await read(...args)
          observe(1_000)
          clock.advance(2_000)
          if (later) observe(1_000 + later)
          return response
        })
      },
      beforeClaimAcknowledgement: async tokens => { targets.push(tokens) },
    })
    expect(frame(s).businessDate).toBe('2026-08-17')
    expect(frame(s).accounting.inputTokensToday).toBe(1_000 + later)
    await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === 1_000 + later, 'both local days')
    expect(targets).toEqual([1_000 + later])
  })

  it('keeps a winning late hydrate out of the provisional usage suffix', async () => {
    const s = await startStack({}, {
      start: Date.UTC(2026, 7, 16, 16, 30), timezone: 'UTC', disableCloudStream: true,
      beforeBootstrap: host => {
        const observe = (total: number) => observePro(host, SESSION, usage(total, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
        observe(500)
        host.hydrateUsage(new Map([[SESSION, { inputHwm: 50_000, outputHwm: 0 }]]),
          new Map([['2026-08-16', { inputTokens: 50_000, outputTokens: 0, weightCarry: 0, observedAt: FIXED_NOW }]]),
          { putWatermark: () => undefined, putDailyUsage: () => undefined, deleteDailyUsage: () => undefined })
        observe(51_000)
      },
    })
    expect(frame(s).accounting.inputTokensToday).toBe(1_000)
  })

  it.each([
    ['UTC', false], ['Asia/Shanghai', false], ['UTC', true], ['Asia/Shanghai', true],
  ] as const)('splits a settlement batch at backend midnight in %s (anchored %s)', async (timezone, anchored) => {
    const observe = (host: BackendLiangService, clock: Stack['clock']) => {
      const request = { model: 'deepseek-v4-pro', provider: 'deepseek-official', outputTokens: 0 }
      host.observeUsage(SESSION, {
        kind: 'settled-requests', throughOffset: 6,
        requests: [
          { ...request, startOffset: 1, endOffset: 3, endedAt: clock.now() - 2_000, inputTokens: 50_000 },
          { ...request, startOffset: 4, endOffset: 6, endedAt: clock.now(), inputTokens: 1_000 },
        ],
      }, { kind: 'live', firstLiveSeq: 0 })
    }
    const s = await startStack({}, {
      start: Date.UTC(2026, 7, 16, 16, 0, 1), timezone, disableCloudStream: true,
      beforeBootstrap: (host, clock) => { if (!anchored) observe(host, clock) },
    })
    if (anchored) observe(s.host, s.clock)
    expect(frame(s).accounting.inputTokensToday).toBe(1_000)
    await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === 1_000, 'only the new-day request')
  })

  it('separates half-rate startup usage on either side of the backend midnight', async () => {
    const s = await startStack({}, {
      start: Date.UTC(2026, 7, 16, 15, 59, 59), timezone: 'UTC', disableCloudStream: true,
      beforeBootstrap: (host, clock, client) => {
        const read = client.bootstrap
        vi.spyOn(client, 'bootstrap').mockImplementationOnce(async (...args) => {
          const yesterday = await read(...args)
          const observe = (total: number) => host.observeUsage(SESSION, usage(total, 0, 0, 0),
            { kind: 'live', firstLiveSeq: 0 }, 'deepseek-flash')
          observe(5)
          clock.advance(2_000)
          observe(6)
          return yesterday
        })
      },
    })
    expect(frame(s).accounting.inputTokensToday).toBe(0)
    s.host.observeUsage(SESSION, usage(7, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 }, 'deepseek-flash')
    await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === 1, 'two new-day half-rate tokens')
    expect(frame(s).accounting.inputTokensToday).toBe(1)
  })

  it.each([2, 3])('bounds midnight confirmations after %i consecutive delayed reads', async delays => {
    let reads = 0
    const s = await startStack({}, {
      disableCloudStream: true,
      beforeBootstrap: (_host, clock, client) => {
        const read = client.bootstrap
        client.bootstrap = async (...args) => {
          const response = await read(...args)
          if (++reads <= delays) clock.advance(DAY_MS)
          return response
        }
      },
    })
    expect(reads).toBe(3)
    expect(frame(s).authorityAvailable).toBe(delays === 2)
    if (delays === 2) expect(frame(s).businessDate).toBe(s.backend.businessDate())
    else expect(s.host.hasCommunityAuthority).toBe(false)
  })

  it.each([
    ['bootstrap', 'snapshot', 0],
    ['snapshot', 'bootstrap', 0],
    ['bootstrap', 'push', 60_000],
    ['snapshot', 'push', 60_000],
  ] as const)('keeps the %s reply behind a later %s retitle at unchanged sequence (offset %i)', async (slow, fast, offset) => {
    let push!: (event: MarketStreamEvent) => void
    const s = await startStack({}, {
      clockOffsetMs: 3_600_000,
      beforeBootstrap: (_host, _clock, client) => {
        client.subscribeEvents = (_id, callbacks) => { push = callbacks.onEvent; return () => undefined }
      },
    })
    const initial = frame(s)
    // Only the bootstrap carries this independent, newer personal watermark.
    s.backend.applyTokenClaim(INSTALLATION, { claim_business_date: initial.businessDate, claimed_effective_tokens: 50_000 })
    const bootstrap = holdReply(s.client.bootstrap)
    const snapshot = holdReply(s.client.snapshot)
    const held = slow === 'bootstrap' ? bootstrap : snapshot
    if (slow === 'bootstrap') s.client.bootstrap = bootstrap.request
    else s.client.snapshot = snapshot.request
    s.clock.advance(offset)
    const pending = slow === 'bootstrap' ? s.host.refreshBootstrap() : s.host.refreshSnapshot()
    await held.received
    s.clock.advance(-offset)
    s.backend.retitleActiveCase('同日新标题')
    const notice = s.backend.setBroadcast('本次更新', 'important', 1)
    if (fast === 'push') {
      s.clock.advance(1) // Strictly newer than the initial HTTP frame, still behind the held read's clock.
      push({ schema_version: 1, epoch: 'retitle', revision: 1, server_time: s.clock.now(), snapshot: s.backend.snapshotResponse() })
    } else if (fast === 'bootstrap') await s.host.refreshBootstrap()
    else await s.host.refreshSnapshot()
    const current = frame(s)
    expect(current.global).toEqual(initial.global)
    expect(current.activeCase.title).toBe('同日新标题')
    expect(current.broadcast?.id).toBe(notice.id)
    const frames = [current]
    s.host.subscribe(() => frames.push(s.host.getWireState()))
    held.release()
    await pending
    for (const wire of [...frames, frame(s)]) {
      expect(wire.activeCase).toEqual(current.activeCase)
      expect(wire.broadcast).toEqual(current.broadcast)
    }
    expect(s.host.dayEndTiming()?.now).toBe(s.clock.now())
    expect(frame(s).personal.confirmedEffectiveTokensToday).toBe(slow === 'bootstrap' || fast === 'bootstrap' ? 50_000 : 0)
  })

  it.each([
    ['bootstrap', 1_000], ['snapshot', 1_000], ['bootstrap', 0], ['snapshot', 0],
  ] as const)('keeps a delayed push behind %s (lag %i) and accepts the next fresh revision', async (path, lag) => {
    let push!: (event: MarketStreamEvent) => void
    const s = await startStack({}, {
      beforeBootstrap: (_host, _clock, client) => {
        client.subscribeEvents = (_id, callbacks) => { push = callbacks.onEvent; return () => undefined }
      },
    })
    const capture = (revision: number): MarketStreamEvent => ({
      schema_version: 1, epoch: 'same-stream', revision, server_time: s.clock.now(), snapshot: s.backend.snapshotResponse(),
    })
    push(capture(1))
    const delayed = capture(2)
    s.clock.advance(lag)
    s.backend.retitleActiveCase('网络读取的新标题')
    const notice = s.backend.setBroadcast('新广播', 'important', 1)
    if (path === 'bootstrap') await s.host.refreshBootstrap()
    else await s.host.refreshSnapshot()
    const current = frame(s)
    expect(current.activeCase.title).toBe('网络读取的新标题')
    expect(current.broadcast?.id).toBe(notice.id)
    const confirmation = vi.spyOn(s.client, 'snapshot')
    push(delayed)
    expect(confirmation).toHaveBeenCalledTimes(lag === 0 ? 1 : 0)
    expect(frame(s).activeCase).toEqual(current.activeCase)
    if (lag === 0) await s.host.refreshSnapshot()
    expect(frame(s).activeCase).toEqual(current.activeCase)
    expect(frame(s).broadcast).toEqual(current.broadcast)
    expect(s.host.dayEndTiming()?.now).toBe(s.clock.now())
    s.clock.advance(lag)
    s.backend.retitleActiveCase('随后推送的新标题')
    push(capture(3))
    if (lag === 0) {
      expect(confirmation).toHaveBeenCalledTimes(2)
      await waitFor(() => frame(s).activeCase.title === '随后推送的新标题', 'same-time retitle confirmed')
    }
    expect(frame(s).activeCase.title).toBe('随后推送的新标题')
    expect(frame(s).global).toEqual(current.global)
    expect(s.host.dayEndTiming()?.now).toBe(s.clock.now())
  })

  it('settles a capped claim once across a same-day case change and sends only subsequent usage', async () => {
    const s = await startStack({ LIANGXIANG_ABSURD_CLAIM_TOKENS: '50000' }, { disableCloudStream: true })
    const held = holdReply(s.client.submitClaim)
    const claims = vi.spyOn(s.client, 'submitClaim').mockImplementationOnce(held.request)
    const oldCase = frame(s).activeCase.id
    const observe = (total: number) => observePro(s.host, SESSION, usage(total, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    observe(100_000)
    await held.received
    const next = s.backend.publishCase('限额后换案').active_case
    await s.host.refreshBootstrap()
    held.release()
    // Voting on the archived case drains the claim queue without spending.
    await s.host.vote({ caseId: oldCase, voteType: 'up', requestId: 'req-capped-old-case' })
    expect(claims.mock.calls.map(([, target]) => target)).toEqual([100_000])
    expect(frame(s).personal.confirmedEffectiveTokensToday).toBe(50_000)
    expect(frame(s).accounting.notice).toBe('claim_capped_absurd')
    expect(frame(s).activeCase.id).toBe(next.id)
    observe(101_234)
    await s.host.vote({ caseId: oldCase, voteType: 'up', requestId: 'req-capped-suffix' })
    expect(claims.mock.calls.map(([, target]) => target)).toEqual([100_000, 51_234])
    expect(s.backend.dailyState(INSTALLATION).authoritative_personal_state.claimed_effective_tokens).toBe(51_234)
  })

  it('keeps next-day usage observed on both sides of a delayed previous-day bootstrap', async () => {
    const s = await startStack({}, { disableCloudStream: true })
    const older = holdReply(s.client.bootstrap)
    const newer = holdReply(s.client.bootstrap)
    vi.spyOn(s.client, 'bootstrap').mockImplementationOnce(older.request).mockImplementationOnce(newer.request)
    const claims = vi.spyOn(s.client, 'submitClaim')
    const pending = s.host.refreshBootstrap()
    await older.received
    s.clock.advance(DAY_MS)
    observePro(s.host, SESSION, usage(1_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    older.release()
    await newer.received
    observePro(s.host, SESSION, usage(2_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    newer.release()
    await pending
    expect(frame(s).businessDate).toBe(s.backend.businessDate())
    expect(frame(s).accounting.inputTokensToday).toBe(2_000)
    await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === 2_000, 'the complete new-day suffix')
    expect(claims.mock.calls).toEqual([[INSTALLATION, 2_000, s.backend.businessDate()]])
  })

  it('waits for an authoritative date when the claim itself discovers midnight', async () => {
    const s = await startStack({}, { disableCloudStream: true, claimDebounceMs: 60_000 })
    const initial = frame(s)
    const frames = [initial]
    s.host.subscribe(() => frames.push(s.host.getWireState()))
    const claims = vi.spyOn(s.client, 'submitClaim')
    const observe = (total: number) => observePro(s.host, SESSION, usage(total, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    observe(150_000)
    s.clock.advance(DAY_MS)
    const outcome = await s.host.vote({ caseId: initial.activeCase.id, voteType: 'up', requestId: 'req-switch-midnight' })
    expect(outcome.result.status).toBe('rejected')
    checkFrames(frames)
    expect(outcome.state.businessDate).toBe(s.backend.businessDate())
    expect(outcome.state.personal.confirmedEffectiveTokensToday).toBe(0)
    observe(151_234)
    await s.host.vote({ caseId: outcome.state.activeCase.id, voteType: 'down', requestId: 'req-switch-midnight-2' })
    expect(claims.mock.calls).toEqual([
      [INSTALLATION, 150_000, initial.businessDate], [INSTALLATION, 1_234, outcome.state.businessDate],
    ])
  })

  for (const signed of [false, true]) {
    it((signed ? 'signed' : 'unsigned') + ' rebind credits only the new suffix despite a late old receipt', async () => {
      const { s, owner, initial, observe, held, claims } = await setup(signed)
      const next = generateCommunityKeypair('b'.repeat(64))
      observe(50_000)
      await held.received
      try {
        if (signed) {
          s.backend.issueAdmissionTickets(1)
          s.host.attachCommunityIdentity(next)
        } else s.host.attachIdentity(next.installationId)
        await s.host.refreshBootstrap()
        observe(50_000) // A replay of the old session must not move the new wallet.
        observe(51_234)
      } finally { held.release() }
      const before = signed ? 500_000 : 0
      await waitFor(() => claims.mock.calls.length >= 2, 'a claim from the new identity')
      expect(claims.mock.calls).toEqual([
        [owner, initial.personal.effectiveTokensToday + 50_000, initial.businessDate],
        [next.installationId, before + 1_234, initial.businessDate],
      ])
      await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === before + 1_234, 'only the new suffix')
      expect(s.backend.dailyState(owner).authoritative_personal_state.claimed_effective_tokens)
        .toBe(initial.personal.effectiveTokensToday + 50_000)
      expect(s.backend.dailyState(next.installationId).authoritative_personal_state.claimed_effective_tokens)
        .toBe(before + 1_234)
    })
  }

  it('rebind keeps new work observed during bootstrap on top of an existing ledger', async () => {
    const { s, initial, observe, held, claims } = await setup()
    const next = 'inst-existing-ledger'
    s.backend.applyTokenClaim(next, { claim_business_date: initial.businessDate, claimed_effective_tokens: 150_000 })
    observe(50_000)
    await held.received
    held.release()
    await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === 50_000, 'the first claim')
    s.host.attachIdentity(next)
    observe(51_234)
    s.host.attachIdentity(next) // An idempotent reattach must not reset that suffix.
    await s.host.refreshBootstrap()
    expect(frame(s).personal.effectiveTokensToday).toBe(151_234)
    await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === 151_234, 'the second claim')
    expect(claims.mock.calls.map(([, target]) => target)).toEqual([50_000, 151_234])
  })

  it('rebind fences settled request replays and keeps fractional model carry private', async () => {
    const s = await startStack({}, { disableCloudStream: true })
    const claims = vi.spyOn(s.client, 'submitClaim')
    const request = (start: number, tokens: number) => ({
      startOffset: start, endOffset: start + 2, endedAt: s.clock.now(), provider: 'deepseek-official',
      model: 'deepseek-flash', inputTokens: tokens, outputTokens: 0,
    })
    const old = request(1, 100_001)
    const live = { kind: 'live', firstLiveSeq: 0 } as const
    s.host.observeUsage(SESSION, { kind: 'settled-requests', throughOffset: 3, requests: [old] }, live)
    await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === 50_000, 'the old settled batch')
    s.host.attachIdentity('inst-settled-rebind')
    await s.host.refreshBootstrap()
    s.host.observeUsage(SESSION, {
      kind: 'settled-requests', throughOffset: 6, requests: [old, request(4, 2_469)],
    }, live)
    expect(frame(s).personal.effectiveTokensToday).toBe(1_234)
    await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === 1_234, 'the new settled batch')
    expect(claims.mock.calls.map(([, target]) => target)).toEqual([50_000, 1_234])
  })

  it.each(['before send', 'lost reply', 'capped', 'capped lost reply', 'confirmed'])('rebind and restart preserves exactly one suffix (%s)', async timing => {
    const capped = timing.startsWith('capped')
    const s = await startStack(capped ? { LIANGXIANG_ABSURD_CLAIM_TOKENS: '50000' } : {}, { disableCloudStream: true })
    const id = 'inst-rebind-restored'
    const date = frame(s).businessDate
    if (!capped) s.backend.applyTokenClaim(id, { claim_business_date: date, claimed_effective_tokens: 150_000 })
    const rows = new Map<string, DailyUsageRecord>()
    const marks = new Map<string, SessionUsageWatermark>()
    const sink: UsageProjectionSink = {
      putWatermark: (key, row) => marks.set(key, structuredClone(row)),
      putDailyUsage: (day, row) => rows.set(day, structuredClone(row)),
      deleteDailyUsage: day => rows.delete(day),
    }
    const live = { kind: 'live', firstLiveSeq: 0 } as const
    const held = holdReply(s.client.submitClaim)
    if (timing.endsWith('lost reply')) vi.spyOn(s.client, 'submitClaim').mockImplementationOnce(held.request)
    s.host.attachIdentity(id)
    s.host.hydrateUsage(marks, rows, sink)
    const total = capped ? 100_000 : 1_234
    observePro(s.host, SESSION, usage(total, 0, 0, 0), live)
    const expected = capped ? 50_000 : 151_234
    if (timing.endsWith('lost reply')) await held.received
    else if (timing !== 'before send') {
      await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === expected, 'the first receipt')
    }
    s.host.dispose()
    held.release()
    const client = createBackendClient({ baseUrl: s.client.baseUrl })
    delete client.subscribeEvents
    const claims = vi.spyOn(client, 'submitClaim')
    const restored = new BackendLiangService({ client, clock: s.clock, claimDebounceMs: 0, timezone: 'Asia/Shanghai' })
    try {
      restored.hydrateUsage(new Map(marks), new Map(rows), sink)
      restored.attachIdentity(id)
      await restored.refreshBootstrap()
      expect(restored.getWireState().personal.effectiveTokensToday).toBe(expected)
      await waitFor(() => restored.getWireState().personal.confirmedEffectiveTokensToday === expected, 'restored claim')
      observePro(restored, SESSION, usage(total + 77, 0, 0, 0), live)
      await waitFor(() => restored.getWireState().personal.confirmedEffectiveTokensToday === expected + 77, 'only fresh work')
      expect(claims.mock.calls.map(([, target]) => target)).toEqual(timing === 'before send' ? [expected, expected + 77] : [expected + 77])
    } finally { restored.dispose() }
  })

  it.each([false, true])('retires a capped claim after a lost reply (older read pending: %s)', async stale => {
    const targets: number[] = []
    const s = await startStack({ LIANGXIANG_ABSURD_CLAIM_TOKENS: '50000' }, {
      disableCloudStream: true,
      beforeClaimAcknowledgement: async target => {
        targets.push(target)
        if (targets.length === 1) throw new BackendClientError('response lost')
      },
    })
    const observe = (total: number) => observePro(s.host, SESSION, usage(total, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    const older = holdReply(s.client.dailyState)
    if (stale) {
      vi.spyOn(s.client, 'dailyState').mockImplementationOnce(older.request)
      void s.host.refreshPersonal()
      await older.received
    }
    try {
      observe(100_000)
      if (stale) await waitFor(() => !frame(s).authorityAvailable, 'the lost claim response')
    } finally { older.release() }
    await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === 50_000, 'a partial server advance')
    observe(100_077)
    await waitFor(() => targets.length >= 2, 'only the fresh suffix')
    expect(targets).toEqual([100_000, 50_077])
    await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === 50_077, 'the exact total')
  })

  it('rebases unsent usage if a second Host advances the ledger while saving', async () => {
    const s = await startStack({}, { disableCloudStream: true })
    const date = frame(s).businessDate
    const advance = (tokens: number) => s.backend.applyTokenClaim(INSTALLATION,
      { claim_business_date: date, claimed_effective_tokens: tokens })
    advance(150_000)
    await s.host.refreshPersonal()
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const claims = vi.spyOn(s.client, 'submitClaim')
    s.host.hydrateUsage(new Map(), new Map(), {
      putWatermark: () => undefined, putDailyUsage: () => undefined, deleteDailyUsage: () => undefined,
      saveClaim: async () => { started.resolve(); await gate.promise },
    })
    observePro(s.host, SESSION, usage(1_234, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    await started.promise
    try {
      advance(200_000)
      await s.host.refreshPersonal()
      expect(frame(s).personal.effectiveTokensToday).toBe(201_234)
    } finally { gate.resolve() }
    await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === 201_234, 'the rebased suffix')
    expect(claims.mock.calls).toEqual([[INSTALLATION, 201_234, date]])
  })

  it('rebind during a durable checkpoint never dispatches the old request with the new signer', async () => {
    const s = await startStack({}, { disableCloudStream: true })
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const claims = vi.spyOn(s.client, 'submitClaim')
    s.host.hydrateUsage(new Map(), new Map(), {
      putWatermark: () => undefined, putDailyUsage: () => undefined, deleteDailyUsage: () => undefined,
      saveClaim: async () => { started.resolve(); await gate.promise },
    })
    const observe = (total: number) => observePro(s.host, SESSION, usage(total, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    observe(50_000)
    await started.promise
    try {
      expect(claims).not.toHaveBeenCalled()
      s.host.attachIdentity('inst-new-during-write')
      await s.host.refreshBootstrap()
      observe(51_234)
    } finally { gate.resolve() }
    await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === 1_234, 'the new signer')
    expect(claims.mock.calls).toEqual([['inst-new-during-write', 1_234, frame(s).businessDate]])
  })

  it('rebind back to A waits for its old request to commit before claiming new usage', async () => {
    const s = await startStack({}, { disableCloudStream: true })
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const submit = s.client.submitClaim.bind(s.client)
    const claims = vi.spyOn(s.client, 'submitClaim').mockImplementationOnce(async (...args) => {
      started.resolve()
      await gate.promise
      return submit(...args)
    })
    const observe = (total: number) => observePro(s.host, SESSION, usage(total, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    observe(50_000)
    await started.promise
    try {
      s.host.attachIdentity('inst-rebind-transient')
      await s.host.refreshBootstrap()
      s.host.attachIdentity(INSTALLATION)
      observe(51_234)
    } finally { gate.resolve() }
    await s.host.refreshBootstrap()
    await waitFor(() => claims.mock.calls.length === 2, 'the second submission')
    expect(claims.mock.calls.map(([, target]) => target)).toEqual([50_000, 51_234])
    await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === 51_234, 'the current claim')
  })

  it('rebind blocks a pending reconciliation from discarding new usage', async () => {
    const { s, observe, held } = await setup()
    observe(50_000)
    await held.received
    const repair = s.host.reconcileNow()
    try {
      s.host.attachIdentity('inst-rebind-during-repair')
      await s.host.refreshBootstrap()
      observe(51_234)
    } finally { held.release() }
    await repair
    expect(frame(s).personal.effectiveTokensToday).toBe(1_234)
    await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === 1_234, 'the new claim after repair')
  })

  it('rebind back to the first identity cannot revive its pending vote', async () => {
    const { s, owner, initial, observe, held } = await setup()
    const votes = vi.spyOn(s.client, 'vote')
    observe(50_000)
    const pending = s.host.vote({ caseId: initial.activeCase.id, voteType: 'up', requestId: 'req-rebind-back' })
    await held.received
    try {
      s.host.attachIdentity('inst-rebind-transient')
      await s.host.refreshBootstrap()
      s.host.attachIdentity(owner)
      observe(51_234)
    } finally { held.release() }
    await expect(pending).rejects.toMatchObject({ code: 'authority_changed' })
    expect(votes).not.toHaveBeenCalled()
    await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === 51_234, 'the original identity and new suffix')
  })

  it('isolates a late claim and a vote awaiting it when the installation changes', async () => {
    const { s, initial, observe, held, claims } = await setup()
    const other = 'inst-e2e-replacement'
    s.backend.applyTokenClaim(other, { claim_business_date: initial.businessDate, claimed_effective_tokens: 150_000 })
    const votes = vi.spyOn(s.client, 'vote')
    observe(50_000)
    const pending = s.host.vote({ caseId: initial.activeCase.id, voteType: 'up', requestId: 'req-original-identity' })
    await held.received
    s.host.attachIdentity(other)
    await s.host.refreshBootstrap()
    const current = frame(s)
    held.release()
    await expect(pending).rejects.toMatchObject({ code: 'authority_changed' })
    expect(votes).not.toHaveBeenCalled()
    expect(claims).toHaveBeenCalledTimes(1)
    expect(frame(s).personal).toEqual(current.personal)
    expect(current.personal.confirmedEffectiveTokensToday).toBe(150_000)
    expect(s.backend.dailyState(INSTALLATION).authoritative_personal_state.used_incense).toBe(0)
  })

  it('applies a same-case claim without an extra bootstrap or reverting a newer title', async () => {
    const { s, observe, held, claims } = await setup()
    const reads = vi.spyOn(s.client, 'bootstrap')
    observe(50_000)
    await held.received
    const changed = s.backend.retitleActiveCase('同案新标题')
    await s.host.refreshSnapshot()
    held.release()
    await waitFor(() => frame(s).personal.confirmedEffectiveTokensToday === 50_000, 'the ordinary claim')
    expect(frame(s).activeCase.title).toEqual(changed.active_case.title)
    expect(reads).not.toHaveBeenCalled()
    expect(claims).toHaveBeenCalledTimes(1)
  })

  it('keeps an accepted vote receipt without restoring yesterday’s personal statistics', async () => {
    const s = await startStack({}, { disableCloudStream: true })
    const held = holdReply(s.client.vote)
    s.client.vote = held.request
    observePro(s.host, SESSION, usage(50_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    const pending = s.host.vote({ caseId: frame(s).activeCase.id, voteType: 'up', requestId: 'req-delayed-vote' })
    await held.received
    s.clock.advance(DAY_MS)
    await s.host.refreshBootstrap()
    const today = frame(s)
    const frames = [today]
    s.host.subscribe(() => frames.push(s.host.getWireState()))
    held.release()
    const outcome = await pending
    expect(outcome.result).toMatchObject({ status: 'accepted', spentIncense: 1 })
    expect(outcome.state.personal).toEqual(today.personal)
    for (const wire of frames) expect(wire.personal).toEqual(today.personal)
  })

  it('rejects older same-case personal reads after a newer claim and vote', async () => {
    const s = await startStack({}, { disableCloudStream: true })
    const held = holdReply(s.client.dailyState)
    s.client.dailyState = held.request
    const read = s.host.refreshPersonal()
    await held.received
    observePro(s.host, SESSION, usage(50_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    const latest = await s.host.vote({ caseId: frame(s).activeCase.id, voteType: 'down', requestId: 'req-newer-vote' })
    held.release()
    await read
    expect(frame(s).personal).toEqual(latest.state.personal)
  })
})

describe('online rollover', () => {
  it('caches one full 梁祠 archive and switches to immutable deltas after rollover', async () => {
    const s = await startStack()
    const initial = parseV1HistoryResponse(await s.host.history())
    expect(initial).toMatchObject({ full: true, archiveVersion: 0, days: [] })

    observePro(s.host, SESSION, usage(50_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    await waitFor(() => claimAcknowledged(s, 50_000), 'history test claim')
    const caseId = frame(s).activeCase.id
    await s.host.vote({ caseId, voteType: 'up', requestId: 'req-history-e2e1' })

    s.clock.advance(DAY_MS)
    await s.host.refreshSnapshot()
    const delta = parseV1HistoryResponse(await s.host.history(0))
    expect(delta).toMatchObject({ full: false, archiveVersion: 1 })
    expect(delta.days[0]).toMatchObject({
      businessDate: '2026-08-16',
      upVotes: 1,
      downVotes: 0,
      liangziState: 'liang_zu',
    })
    expect(frame(s).archiveVersion).toBe(1)
  })

  it('adopts the backend business date and starts the new day clean', async () => {
    const s = await startStack()
    observePro(s.host, SESSION, usage(0, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    observePro(s.host, SESSION, usage(100_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    await waitFor(() => claimAcknowledged(s, 100_000), 'the claim to be recorded')
    const yesterday = frame(s)
    await s.host.vote({ caseId: yesterday.activeCase.id, voteType: 'up', requestId: 'req-e2e-day1-01' })

    s.clock.advance(DAY_MS)
    await s.host.refreshSnapshot()
    const today = frame(s)
    expect(today.businessDate).toBe('2026-08-17')
    expect(today.activeCase.id).toBe('case-2026-08-17')
    expect(today.personal.effectiveTokensToday).toBe(0)
    expect(today.personal.usedIncenseToday).toBe(0)
    const view = wireToViewState(today, 'live')
    expect(view.snapshot.liangziState).toBe('waiting')
    expect(view.snapshot.totalIncense).toBe(0)

    // Yesterday's case id is no longer votable.
    const stale = await s.host.vote({
      caseId: yesterday.activeCase.id,
      voteType: 'up',
      requestId: 'req-e2e-stale01',
    })
    expect(stale.result.status).toBe('rejected')
  })

  it('resets the claim watermark on rollover so a small new-day claim is not skipped', async () => {
    const s = await startStack({}, { claimDebounceMs: 0 })
    observePro(s.host, SESSION, usage(0, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    observePro(s.host, SESSION, usage(6_000_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    await waitFor(() => claimAcknowledged(s, 6_000_000), 'day-1 claim to land')

    // Roll over. The host still holds day-1's watermark (6M) and business date.
    s.clock.advance(DAY_MS)

    // First new-day observation: the host submits for the stale day, the
    // backend reports the new day, and the host must reset its watermark.
    observePro(s.host, SESSION, usage(6_001_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    await waitFor(() => frame(s).businessDate === '2026-08-17', 'host to adopt day 2')

    // A second small delta must NOT be skipped by day-1's 6M watermark.
    observePro(s.host, SESSION, usage(6_002_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    // The first 1K may already have landed before the second observation.
    // Wait for both deltas, so a skipped second claim cannot pass this test.
    await waitFor(() => claimAcknowledged(s, 2_000), 'both day-2 claims to land')
  })

  it('picks up a published case on the existing snapshot poll', async () => {
    const s = await startStack()
    const previous = frame(s)
    s.backend.publishCase('Host 应在一秒内看到的新案')
    await s.host.refreshSnapshot()
    const next = frame(s)
    expect(next.activeCase.id).not.toBe(previous.activeCase.id)
    expect(next.activeCase.title).toBe('Host 应在一秒内看到的新案')
    expect(next.global.upVotes).toBe(0)
    expect(next.global.downVotes).toBe(0)
    expect(wireToViewState(next, 'live').snapshot.liangziState).toBe('waiting')
  })

  it('refreshNow re-bootstraps without waiting for the next tick', async () => {
    const s = await startStack()
    s.backend.publishCase('悬停应立刻看到')
    await s.host.refreshNow()
    expect(frame(s).activeCase.title).toBe('悬停应立刻看到')
  })
})


describe('signed online day-end authority', () => {
  it('runs periodic batches and one closing dump through signed HTTP with the existing server budget', async () => {
    const identity = generateCommunityKeypair('f'.repeat(64))
    const s = await startStack({ LIANGXIANG_BUSINESS_TZ: 'Asia/Shanghai' }, {
      start: Date.UTC(2026, 9, 19, 3), signedIdentity: identity, claimDebounceMs: 0,
    })
    observePro(s.host, SESSION, usage(0, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    observePro(s.host, SESSION, usage(1_440 * 50_000, 0, 0, 0), { kind: 'live', firstLiveSeq: 0 })
    await waitFor(() => frame(s).personal.remainingIncense === 1_450, 'the signed claim and gift')
    let state: DayEndState = { ...structuredClone(DEFAULT_DAY_END), enabled: true }
    const ritual = new DayEndService(s.host, s.clock, () => false, () => undefined)
    const personal = () => s.backend.dailyState(identity.installationId).authoritative_personal_state
    try {
      ritual.attachDayEndPersistence({ getDayEndState: () => state, setDayEndState: async next => { state = structuredClone(next) } })
      ritual.startDayEnd()
      expect(state.jobs.online).toBeUndefined()
      s.clock.advance(AUTO_DUMP_PERIOD_MS)
      // A settings/state emission reevaluates the existing deadline; HTTP and
      // SQLite still execute normally, without replacing network timers.
      await ritual.setDayEndPreferences({ enabled: true, voteType: 'up' })
      await waitFor(() => state.jobs.online?.done === true, 'first periodic receipt')
      expect(state.jobs.online).toMatchObject({ kind: 'periodic', count: 500 })
      expect(personal().used_incense).toBe(500)
      expect(ritual.getWireState().timedIncense).toMatchObject({ todayUp: 500, todayDown: 0, lifetimeUp: 500 })
      const first = state.jobs.online?.requestId
      s.clock.advance(AUTO_DUMP_PERIOD_MS)
      await ritual.setDayEndPreferences({ enabled: true, voteType: 'up' })
      await waitFor(() => state.jobs.online?.done === true && state.jobs.online.requestId !== first, 'next periodic receipt')
      expect(personal().used_incense).toBe(1_000)
      s.clock.set(Date.UTC(2026, 9, 19, 15, 59))
      await ritual.setDayEndPreferences({ enabled: true, voteType: 'up' })
      await waitFor(() => state.jobs.online?.kind === 'closing' && state.jobs.online.done, 'closing receipt')
      expect(personal().used_incense).toBe(1_450)
      expect(ritual.getWireState().timedIncense).toMatchObject({ todayUp: 1_450, todayDown: 0, lifetimeUp: 1_450 })
      expect(state.incense?.local).toBeUndefined()
      expect(personal().remaining_incense).toBe(0)
      expect(state.jobs.local).toBeUndefined()
    } finally { ritual.dispose() }
  })

  it('uses the backend business clock despite a different Host zone and wall-clock offset', async () => {
    const identity = generateCommunityKeypair('e'.repeat(64))
    const s = await startStack({ LIANGXIANG_BUSINESS_TZ: 'Europe/London', LIANGXIANG_SNAPSHOT_SECONDS: '17' }, {
      start: Date.UTC(2026, 9, 19, 22, 59, 1), timezone: 'Asia/Shanghai', clockOffsetMs: 6 * 3_600_000, signedIdentity: identity,
    })
    expect(frame(s).snapshotRefreshSeconds).toBe(17)
    expect(s.host.dayEndTiming()).toEqual({ now: s.clock.now(), endsAt: Date.UTC(2026, 9, 19, 23), businessDate: '2026-10-19' })
    let state: DayEndState = { ...structuredClone(DEFAULT_DAY_END), enabled: true }
    const ritual = new DayEndService(s.host, { now: () => s.clock.now() + 6 * 3_600_000 }, () => false, () => undefined)
    try {
      ritual.attachDayEndPersistence({ getDayEndState: () => state, setDayEndState: async next => { state = structuredClone(next) } })
      ritual.startDayEnd()
      await waitFor(() => state.jobs.online?.done === true, 'signed day-end receipt')
      const personal = s.backend.dailyState(identity.installationId).authoritative_personal_state
      expect(personal.used_incense).toBe(10)
      expect(personal.remaining_incense).toBe(0)
      expect(state.jobs.local).toBeUndefined()
    } finally { ritual.dispose() }
  })
})
