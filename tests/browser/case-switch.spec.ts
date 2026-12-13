import { expect, test, type Page } from '@playwright/test'
import { FakeAuthoritativeLiangService } from '../../src/host/fake-service.ts'
import type { LiangxiangWireState, WireVoteRequest, WireVoteResponse } from '../../src/shared/wire.ts'
import { bootInstalledLiangxiang, openPanel } from './helpers.ts'

const today = '2026-11-06', tomorrow = '2026-11-07'

async function setup(page: Page) {
  const service = new FakeAuthoritativeLiangService({ timezone: 'UTC', tokenPerIncense: 50_000, snapshotRefreshSeconds: 300,
    seed: 'empty', caseTitle: '旧案' }, { now: () => Date.UTC(2026, 10, 6, 13) }, () => undefined)
  service.markReadyMemoryOnly('case-switch')
  service.setAccountingAvailable(true)
  let wire = service.getWireState()
  function frame(id: string, date: string, count: number): LiangxiangWireState {
    return { ...wire, revision: wire.revision + 1, businessDate: date,
      activeCase: { ...wire.activeCase, businessDate: date, id, title: id },
      personal: { ...wire.personal, effectiveTokensToday: 500_000, remainingIncense: 10 },
      global: { ...wire.global, caseId: id, upVotes: count, downVotes: 0, uniqueVoters: count,
        lifetimeIncense: 10_000, lifetimeVoters: 10_000, sequence: wire.global.sequence + 1 } }
  }
  wire = frame('旧案', today, 100)
  await page.addInitScript(() => {
    window.EventSource = new Proxy(window.EventSource, { construct(target, args) {
      if (new URL(String(args[0]), location.href).pathname !== '/liangxiang/api/events') return Reflect.construct(target, args)
      const source = { onmessage: null as ((e: MessageEvent) => void) | null,
        close() { window.removeEventListener('test-case-frame', emit) } }
      function emit(event: Event) { source.onmessage?.(new MessageEvent('message', { data: (event as CustomEvent).detail })) }
      window.addEventListener('test-case-frame', emit)
      return source
    } })
  })
  await page.route(/\/liangxiang\/api\/(?:state|refresh)(?:\?|$)/, route => route.fulfill({ json: wire }))
  await bootInstalledLiangxiang(page)
  const panel = await openPanel(page)
  await expect(panel.locator('[data-liangxiang-stat-value="incense"]')).toHaveText('100')
  async function push(id: string, date: string, count: number) {
    wire = frame(id, date, count)
    await page.evaluate(data => window.dispatchEvent(new CustomEvent('test-case-frame', { detail: data })), JSON.stringify(wire))
    return wire
  }
  return { panel, push }
}

test('a late manual receipt updates lifetime only after another tab voted on the new day', async ({ page }) => {
  const { panel, push } = await setup(page)
  const pending = page.waitForEvent('request', request => request.url().endsWith('/liangxiang/api/vote'))
  let release!: (wire: LiangxiangWireState) => void
  const next = new Promise<LiangxiangWireState>(resolve => { release = resolve })
  await page.route('**/liangxiang/api/vote', async route => {
    const { requestId, voteType } = route.request().postDataJSON() as WireVoteRequest
    const state = await next
    const response: WireVoteResponse = { schemaVersion: state.schemaVersion, state, result: {
      status: 'accepted', voteType, requestId, spentIncense: 1, remainingIncense: 9, usedIncenseToday: 1,
    } }
    await route.fulfill({ json: response })
  })
  await panel.locator('[data-liangxiang-vote="up"]').click()
  await pending
  const fresh = await push('次日', tomorrow, 2)
  await expect(panel.locator('[data-liangxiang-case-title]')).toHaveText('次日')
  await page.evaluate(businessDate => {
    localStorage.setItem('liangxiang:local-incense:v1', JSON.stringify({ businessDate,
      lifetimeUp: 3, lifetimeDown: 2, todayUp: 0, todayDown: 2 }))
    localStorage.setItem('liangxiang:local-epithet:v2', JSON.stringify({ businessDate, up: 0, down: 2 }))
  }, tomorrow)
  release(fresh)
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('liangxiang:local-incense:v1')!).lifetimeUp)).toBe(4)
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('liangxiang:local-incense:v1')!)))
    .toEqual({ businessDate: tomorrow, lifetimeUp: 4, lifetimeDown: 2, todayUp: 0, todayDown: 2 })
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('liangxiang:local-epithet:v2')!)))
    .toEqual({ businessDate: tomorrow, up: 0, down: 2 })
  await expect(panel.locator('[data-liangxiang-vote-feedback]')).not.toContainText('已上香')
})

test('animated counts switch on the first frame of each new case, even mid-tween', async ({ page }) => {
  const { panel, push } = await setup(page)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  // Allow the browser to deliver the preference change to React before the first update.
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const incense = panel.locator('[data-liangxiang-stat-value="incense"]')
  for (const [previous, title, date] of [['旧案', '新案', today], ['新案', '跨日', tomorrow]] as const) {
    await push(previous, today, 900)
    await expect.poll(async () => Number(await incense.textContent())).toBeGreaterThan(100)
    expect(Number(await incense.textContent())).toBeLessThan(900)
    await panel.evaluate((root, title) => {
      const observer = new MutationObserver(() => {
        if (root.querySelector('[data-liangxiang-case-title]')?.textContent !== title) return
        observer.disconnect()
        root.setAttribute('data-test-first-counts', [...root.querySelectorAll('[data-liangxiang-stat-value]')]
          .map(el => el.textContent).join('/'))
      })
      root.removeAttribute('data-test-first-counts')
      observer.observe(root, { childList: true, subtree: true, characterData: true })
    }, title)
    await push(title, date, 0)
    await expect(panel.locator('[data-liangxiang-case-title]')).toHaveText(title)
    expect(await panel.getAttribute('data-test-first-counts')).toBe('0/0')
    for (const kind of ['voters', 'incense']) {
      const stat = panel.locator('[data-liangxiang-stat="' + kind + '"]')
      await expect(stat).toHaveAttribute('aria-label', /今日 0/)
      await expect(stat.locator('[data-liangxiang-stat-value]')).toHaveText('0')
    }
  }
})
