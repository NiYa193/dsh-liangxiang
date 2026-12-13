import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createBackendHttpApi } from '../src/backend/http.ts'
import { BACKEND_SCHEMA_USER_VERSION, migrate } from '../src/backend/schema.ts'
import { UsageAttemptConflict } from '../src/backend/usage-attempts.ts'
import { generateCommunityKeypair, signRequest } from '../src/host/community-keys.ts'
import {
  DEVICE_HEADER, INSTALLATION_HEADER, PUBLIC_KEY_HEADER, SIGNATURE_HEADER, TIMESTAMP_HEADER,
  WALLET_CAPABILITY_HEADER, WALLET_CAPABILITY_VERSION, USAGE_ATTEMPT_BATCH_MAX,
  parseV1Bootstrap, parseV1UsageAttemptClaim, parseV1UsageAttemptResponse,
  type V1UsageAttempt, type V1UsageAttemptClaim,
} from '../src/shared/backend-v1.ts'
import { createBackendFixture, DAY_MS, FIXED_NOW, type BackendFixture } from './helpers/backend.ts'

const id = 'usage-attempt-installation'
const date = '2026-08-16'
const path = '/v1/usage-attempts'
const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close() })

function setup(env: Record<string, string> = {}) {
  const f = createBackendFixture(env)
  cleanups.push(f.close)
  return f
}
function enroll(f: BackendFixture, owner = id) {
  f.store.upsertIdentity({ installation_id: owner, public_key: owner,
    device_fingerprint: owner, created_at: FIXED_NOW, last_seen_at: FIXED_NOW })
}
function attempt(n: number, half_tokens = 100_000): V1UsageAttempt {
  return { attempt_id: n.toString(16).padStart(64, '0'), half_tokens }
}
function batch(...attempts: V1UsageAttempt[]): V1UsageAttemptClaim {
  return { claim_business_date: date, attempts }
}
function legacy(claimed_effective_tokens: number, claim_business_date = date) {
  return { claim_business_date, claimed_effective_tokens }
}

describe('per-attempt settlement on the cumulative community wallet', () => {
  it('migrates v18 without inferring attempt IDs from historical usage, gifts, votes or reservations', () => {
    const f = setup(), db = f.store.database
    const old = 'usage-existing-owner'
    enroll(f)
    enroll(f, old)
    const boot = f.service.bootstrap(id)
    f.service.applyTokenClaim(old, legacy(500_001))
    f.service.vote(id, { case_id: boot.active_case.id, request_id: 'before-migration', vote_type: 'up' })
    const market = f.service.marketState(id).market!
    f.service.setMarketPosition(id, { market_id: market.id, batch: 2, side: 'short', amount: 3, request_id: 'held-position' })
    const before = f.service.dailyState(id)
    expect(before.authoritative_personal_state.wallet).toMatchObject({ frozen_incense: 3, available_incense: 6 })
    db.exec(`DROP TABLE usage_attempt_receipt;
      ALTER TABLE daily_incense_state DROP COLUMN attempts_enabled;
      ALTER TABLE incense_wallet DROP COLUMN usage_half_token;
      PRAGMA user_version=18;`)
    migrate(db)
    migrate(db)
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: BACKEND_SCHEMA_USER_VERSION })
    expect(f.service.dailyState(id)).toEqual(before)
    expect(parseV1Bootstrap(f.service.bootstrap(id)).usage_protocol).toBe('attempts-v1')
    expect(parseV1Bootstrap(f.service.bootstrap(old)).usage_protocol).toBe('cumulative-only')
    expect(f.service.applyUsageAttempts(old, batch(attempt(1)))).toMatchObject({
      attempt_status: 'legacy', attempt_ids: [], claim_applied: false,
      authoritative_personal_state: { claimed_effective_tokens: 500_001 },
    })
    expect(f.service.retentionFootprint().usage_attempt_receipt).toBe(0)
    expect(f.service.applyUsageAttempts(id, batch(attempt(1))).authoritative_personal_state.wallet)
      .toMatchObject({ frozen_incense: 3, available_incense: 7 })
    const lookup = db.prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM usage_attempt_receipt
      WHERE installation_id=? AND attempt_id=? AND business_date=? AND half_tokens=?`)
    expect(lookup.get(id, attempt(1).attempt_id, date, 100_000)?.detail).toContain('USING PRIMARY KEY')
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('decides at write time, including a non-binding probe and stale bootstrap on both sides', () => {
    const { service, clock } = setup()
    const old = 'usage-cumulative-owner'
    expect(service.bootstrap(old).usage_protocol).toBe('attempts-v1')
    expect(service.applyTokenClaim(old, legacy(1)).claim_applied).toBe(true)
    expect(service.applyUsageAttempts(old, batch())).toMatchObject({ attempt_status: 'legacy', attempt_ids: [] })
    expect(service.bootstrap(old).usage_protocol).toBe('cumulative-only')
    expect(service.applyTokenClaim(old, legacy(50_000)).claim_applied).toBe(true)
    expect(service.applyTokenClaim(id, legacy(0)).claim_applied).toBe(false)
    expect(service.applyUsageAttempts(id, batch())).toMatchObject({ attempt_status: 'accepted', attempt_ids: [] })
    expect(service.applyUsageAttempts('probe-only', batch()).claim_applied).toBe(false)
    expect(service.applyTokenClaim('probe-only', legacy(50_000)).claim_applied).toBe(true)
    service.applyUsageAttempts(id, batch(attempt(1)))
    expect(service.applyTokenClaim(id, legacy(5_000_000))).toMatchObject({ claim_applied: false,
      authoritative_personal_state: { claimed_effective_tokens: 50_000 } })
    expect(service.bootstrap(id).usage_protocol).toBe('attempts-v1')
    clock.advance(DAY_MS)
    expect(service.applyUsageAttempts(id, batch(attempt(1)))).toMatchObject({ attempt_status: 'wrong_date',
      attempt_ids: [], claim_applied: false, authoritative_personal_state: { claimed_effective_tokens: 0 } })
    expect(service.applyTokenClaim(id, legacy(50_000, service.businessDate()))).toMatchObject({ claim_applied: true,
      authoritative_personal_state: { earned_incense: 1, remaining_incense: 2 } })
    expect(service.bootstrap(old).usage_protocol).toBe('attempts-v1')
  })

  it('deduplicates overlaps through republish, restart and rollover, without rounding half Tokens per Host', () => {
    const dir = mkdtempSync(join(tmpdir(), 'liangxiang-attempts-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const env = { LIANGXIANG_BACKEND_DB: join(dir, 'isolated.sqlite') }
    const first = createBackendFixture(env)
    const a = attempt(3, 99_997), b = attempt(4, 1), c = attempt(5, 1)
    try {
      first.service.applyUsageAttempts(id, batch(a, b, b))
      const next = first.service.publishCase('同日换案').active_case
      const overlap = first.service.applyUsageAttempts(id, batch(c, b, a))
      expect(overlap).toMatchObject({ active_case: next, attempt_status: 'accepted',
        attempt_ids: [c.attempt_id, b.attempt_id, a.attempt_id], authoritative_personal_state: {
          claimed_effective_tokens: 49_999, token_remainder: 49_999, earned_incense: 0 } })
    } finally { first.close() }
    const { service, clock } = setup(env)
    expect(service.applyTokenClaim(id, legacy(500_000)).claim_applied).toBe(false)
    expect(service.applyUsageAttempts(id, batch(c, b))).toMatchObject({ claim_applied: false,
      attempt_ids: [c.attempt_id, b.attempt_id], authoritative_personal_state: { claimed_effective_tokens: 49_999 } })
    expect(service.applyUsageAttempts('another-installation', batch(a)).claim_applied).toBe(true)
    clock.advance(DAY_MS)
    const tomorrow = { claim_business_date: service.businessDate(), attempts: [attempt(6, 1)] }
    expect(() => service.applyUsageAttempts(id, { ...tomorrow, attempts: [...tomorrow.attempts, a] }))
      .toThrow(UsageAttemptConflict)
    expect(service.retentionFootprint().usage_attempt_receipt).toBe(4)
    expect(service.applyUsageAttempts(id, tomorrow)).toMatchObject({ claim_applied: true,
      authoritative_personal_state: { claimed_effective_tokens: 1, token_remainder: 0, earned_incense: 1 } })
  })

  it('rolls back protocol, receipts and funds on payload conflict or an injected wallet failure', () => {
    const { service, store } = setup()
    const before = service.dailyState(id)
    expect(() => service.applyUsageAttempts(id, batch(attempt(1), attempt(1, 2)))).toThrow(UsageAttemptConflict)
    expect(store.incenseFor(id, date)?.attempts_enabled).toBe(0)
    store.database.exec(`CREATE TRIGGER fail_usage BEFORE UPDATE OF available ON incense_wallet
      BEGIN SELECT RAISE(ABORT,'injected failure'); END`)
    expect(() => service.applyUsageAttempts(id, batch(attempt(2)))).toThrow('injected failure')
    store.database.exec('DROP TRIGGER fail_usage')
    expect(service.dailyState(id)).toEqual(before)
    expect(store.incenseFor(id, date)?.attempts_enabled).toBe(0)
    expect(service.retentionFootprint().usage_attempt_receipt).toBe(0)
    const accepted = service.applyUsageAttempts(id, batch(attempt(2)))
    expect(accepted.authoritative_personal_state.remaining_incense).toBe(1)
    expect(() => service.applyUsageAttempts(id, batch(attempt(3), attempt(2, 1)))).toThrow(UsageAttemptConflict)
    expect(service.retentionFootprint().usage_attempt_receipt).toBe(1)
    expect(service.applyUsageAttempts(id, batch(attempt(3))).authoritative_personal_state.remaining_incense).toBe(2)
  })

  it('clamps only fresh observations, consumes over-quota IDs, and drops the over-cap half', () => {
    const f = setup()
    enroll(f)
    const huge = batch(attempt(1, Number.MAX_SAFE_INTEGER), attempt(2, Number.MAX_SAFE_INTEGER))
    const accepted = f.service.applyUsageAttempts(id, huge)
    expect(accepted).toMatchObject({ attempt_status: 'accepted', attempt_ids: huge.attempts.map(a => a.attempt_id),
      claim_notice: 'claim_capped_absurd', authoritative_personal_state: {
        starter_tokens: 500_000, earned_incense: 5_010, claimed_effective_tokens: 250_500_000, claim_verified: false } })
    expect(f.service.applyUsageAttempts(id, huge).authoritative_personal_state).toEqual(accepted.authoritative_personal_state)
    const final = f.service.applyUsageAttempts(id, batch(...huge.attempts, attempt(3, 499_000_001)))
    expect(final.claim_notice).toBeUndefined()
    expect(final.authoritative_personal_state).toMatchObject({ earned_incense: 10_000, token_remainder: 0,
      claimed_effective_tokens: 500_000_000, quota: { mint_remaining: 0 } })
    expect(f.service.applyUsageAttempts(id, batch(attempt(4, 1))).attempt_ids).toEqual([attempt(4).attempt_id])
    f.clock.advance(DAY_MS)
    const after = f.service.applyUsageAttempts(id, { claim_business_date: f.service.businessDate(), attempts: [attempt(5, 1)] })
    expect(after.authoritative_personal_state).toMatchObject({ earned_incense: 10, remaining_incense: 10_010, token_remainder: 0 })
  })

  it('rejects unsafe sums atomically if the single-claim ceiling is disabled', () => {
    const { service } = setup({ LIANGXIANG_ABSURD_CLAIM_TOKENS: '0' })
    expect(() => service.applyUsageAttempts(id,
      batch(attempt(1, Number.MAX_SAFE_INTEGER), attempt(2, Number.MAX_SAFE_INTEGER), attempt(3, 2))))
      .toThrow('safe integer')
    expect(service.retentionFootprint().usage_attempt_receipt).toBe(0)
    expect(service.applyTokenClaim(id, legacy(50_000)).claim_applied).toBe(true)
  })
})

describe('usage wire boundary', () => {
  it('accepts additive bootstrap and rejects malformed or inconsistent claims and receipts', () => {
    const { service } = setup()
    const old = service.bootstrap(id)
    delete old.usage_protocol
    expect(parseV1Bootstrap(old).usage_protocol).toBeUndefined()
    expect(() => parseV1Bootstrap({ ...old, usage_protocol: 'unknown' })).toThrow()
    for (const bad of [
      { ...batch(), installation_id: id }, { ...batch(), claim_business_date: '2026-02-29' },
      batch(...Array.from({ length: USAGE_ATTEMPT_BATCH_MAX + 1 }, (_, i) => attempt(i))),
      batch({ attempt_id: 'A'.repeat(64), half_tokens: 1 }), batch({ attempt_id: '1', half_tokens: 1 }),
      ...[0, -1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1].map(n => batch(attempt(1, n))),
      { ...batch(), attempts: [{ ...attempt(1), model: 'unwanted' }] },
    ]) expect(() => parseV1UsageAttemptClaim(bad)).toThrow()
    const valid = service.applyUsageAttempts(id, batch(attempt(1)))
    expect(parseV1UsageAttemptResponse(valid)).toEqual(valid)
    for (const patch of [
      { attempt_status: 'legacy' }, { attempt_status: 'wrong_date' }, { attempt_status: 'other' },
      { attempt_ids: ['short'] }, { attempt_ids: null }, { business_date: '2026-08-17' },
      { active_case: { ...valid.active_case, status: 'closed' } },
    ]) expect(() => parseV1UsageAttemptResponse({ ...valid, ...patch })).toThrow()
  })
})

async function signedBackend() {
  const f = setup({ LIANGXIANG_STARTER_INCENSE: '0' })
  const actor = generateCommunityKeypair('attempts-signed-http')
  f.store.upsertIdentity({ installation_id: actor.installationId, public_key: actor.publicKey,
    device_fingerprint: actor.deviceFingerprint, created_at: FIXED_NOW, last_seen_at: FIXED_NOW })
  const api = createBackendHttpApi({ ...f, voteRateLimitPerMinute: 500, log: () => undefined })
  await new Promise<void>(resolve => api.server.listen(0, '127.0.0.1', resolve))
  cleanups.push(async () => {
    await new Promise<void>(resolve => api.server.close(() => resolve()))
    api.reset()
  })
  const address = api.server.address()
  if (!address || typeof address === 'string') throw new Error('missing test server')
  const base = 'http://127.0.0.1:' + address.port
  const post = async (data: unknown, target = path, signed = data, wallet = true) => {
    const body = JSON.stringify(data), timestamp = Date.now()
    const headers = {
      ...(wallet ? { [WALLET_CAPABILITY_HEADER]: WALLET_CAPABILITY_VERSION } : {}),
      [DEVICE_HEADER]: actor.deviceFingerprint ?? '', [PUBLIC_KEY_HEADER]: actor.publicKey,
      [INSTALLATION_HEADER]: actor.installationId, [TIMESTAMP_HEADER]: String(timestamp),
      [SIGNATURE_HEADER]: signRequest({ privateKeyPem: actor.privateKeyPem, method: 'POST',
        path: target, timestamp, body: JSON.stringify(signed), installationId: actor.installationId }),
    }
    const response = await fetch(base + target, { method: 'POST', headers, body })
    return { status: response.status, body: await response.json() as unknown }
  }
  return { ...f, post, base, owner: actor.installationId }
}

describe('signed HTTP usage authority', () => {
  it('picks exactly one protocol when an old cumulative Host races the first signed attempt', async () => {
    const h = await signedBackend()
    const [old, fresh] = await Promise.all([h.post(legacy(50_000), '/v1/token-claims'), h.post(batch(attempt(1, 200_000)))])
    expect([old.status, fresh.status]).toEqual([200, 200])
    const result = parseV1UsageAttemptResponse(fresh.body)
    const won = result.attempt_status === 'accepted'
    expect(result.attempt_status).toBe(won ? 'accepted' : 'legacy')
    expect(result.attempt_ids).toEqual(won ? [attempt(1).attempt_id] : [])
    expect(old.body).toMatchObject({ claim_applied: !won })
    expect(h.service.retentionFootprint().usage_attempt_receipt).toBe(won ? 1 : 0)
    expect(h.service.bootstrap(h.owner)).toMatchObject({
      usage_protocol: won ? 'attempts-v1' : 'cumulative-only',
      authoritative_personal_state: { remaining_incense: won ? 2 : 1 },
    })
  })

  it('throttles attempted writes separately from votes and leaves a refused batch intact', async () => {
    const h = await signedBackend()
    const full = (part: number) => batch(...Array.from({ length: 64 }, (_, i) => attempt(part * 64 + i, 200)))
    for (let i = 0; i < 7; i++) expect((await h.post(full(i))).status).toBe(200)
    expect((await h.post(full(7))).status).toBe(429)
    expect(h.service.retentionFootprint().usage_attempt_receipt).toBe(448)
    const resumed = await h.post(batch(attempt(500, 100_000)))
    expect(resumed).toMatchObject({ status: 200, body: {
      authoritative_personal_state: { quota: { vote_available_now: 500 } },
    } })
  })

  it('requires enrollment signatures and wallet capability, bounds the body and accepts a full 64-item batch', async () => {
    const h = await signedBackend()
    const full = batch(...Array.from({ length: USAGE_ATTEMPT_BATCH_MAX }, (_, i) => attempt(i, Number.MAX_SAFE_INTEGER)))
    expect((await fetch(h.base + path, { method: 'POST', body: JSON.stringify(batch()) })).status).toBe(401)
    expect((await h.post(full, path, batch())).status).toBe(401)
    expect((await h.post(full, path, full, false)).status).toBe(412)
    expect((await h.post(batch(), path + '?owner=another')).status).toBe(400)
    expect((await h.post({ ...batch(), session: 'extra' })).status).toBe(400)
    expect((await h.post('x'.repeat(8192))).status).toBe(413)
    expect((await h.post(full, '/v1/token-claims')).status).toBe(413)
    expect(h.store.incenseFor(h.owner, date)).toBeUndefined()
    const first = await h.post(full)
    expect(first.status).toBe(200)
    expect(parseV1UsageAttemptResponse(first.body)).toMatchObject({
      attempt_status: 'accepted', attempt_ids: full.attempts.map(a => a.attempt_id),
      claim_notice: 'claim_capped_absurd', authoritative_personal_state: {
        remaining_incense: 5000, claim_verified: false, quota: { vote_available_now: 500 } },
    })
    expect(await h.post(batch(attempt(100), attempt(1, 1)))).toMatchObject({ status: 409, body: {
      error: { code: 'idempotency_conflict' } } })
    expect(h.service.retentionFootprint().usage_attempt_receipt).toBe(64)
    const replay = parseV1UsageAttemptResponse((await h.post(full)).body)
    expect(replay.claim_applied).toBe(false)
    expect(replay.attempt_ids).toEqual(full.attempts.map(a => a.attempt_id))
  })

  it('credits each ID once across concurrent overlapping batches and keeps old reads, votes and positions usable', async () => {
    const h = await signedBackend()
    expect(await h.post(batch(attempt(2, 1)))).toMatchObject({ status: 200, body: { attempt_status: 'accepted' } })
    const web = batch(attempt(1, 99_999), attempt(2, 1), attempt(3))
    const desktop = batch(attempt(2, 1), attempt(3), attempt(4))
    const attempts = Array.from({ length: 32 }, (_, i) => i % 2 ? web : desktop)
    const [ignored, ...results] = await Promise.all([h.post(legacy(1_000_000), '/v1/token-claims'),
      ...attempts.map(body => h.post(body))])
    expect(ignored).toMatchObject({ status: 200, body: { claim_applied: false } })
    const replies = results.map((r, i) => {
      expect(r.status).toBe(200)
      const parsed = parseV1UsageAttemptResponse(r.body)
      expect(parsed.attempt_status).toBe('accepted')
      expect(parsed.attempt_ids).toEqual(attempts[i]!.attempts.map(a => a.attempt_id))
      return parsed
    })
    expect(replies.filter(r => r.claim_applied)).toHaveLength(2)
    expect(replies.every(r => r.authoritative_personal_state.quota?.vote_available_now === 500)).toBe(true)
    expect(h.service.retentionFootprint().usage_attempt_receipt).toBe(4)
    const boot = h.service.bootstrap(h.owner)
    expect(boot.authoritative_personal_state).toMatchObject({ claimed_effective_tokens: 150_000, earned_incense: 3 })
    expect(await h.post({ case_id: boot.active_case.id, request_id: 'after-attempts-vote', vote_type: 'up' }, '/v1/votes'))
      .toMatchObject({ status: 200, body: { result: { status: 'accepted' } } })
    const market = h.service.marketState(h.owner).market!
    expect(await h.post({ market_id: market.id, batch: 2, side: 'long', amount: 1, request_id: 'after-attempts-trade' },
      '/v1/market/position')).toMatchObject({ status: 200, body: { accepted: true } })
    expect(h.service.dailyState(h.owner).authoritative_personal_state.wallet)
      .toMatchObject({ available_incense: 1, frozen_incense: 1 })
  })
})
