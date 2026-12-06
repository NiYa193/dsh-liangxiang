import { fileURLToPath } from 'node:url'
import { expect, test, type Locator } from '@playwright/test'
import { THEATER_PROGRAMS } from '../../src/shared/theater.ts'
import { bootInstalledLiangxiang, openPanel } from './helpers.ts'

test('theater shows a large trial balance and waits for a playable film before selling a ticket', async ({page}) => {
  let purchases = 0
  await page.route('**/liangxiang/api/theater', route => route.fulfill({json:{balance:100_000_000,tickets:[]}}))
  await page.route('**/liangxiang/api/theater/media?*', route => route.fulfill({status:503,body:'unavailable'}))
  await page.route('**/liangxiang/api/theater/order', route => { purchases++; return route.fulfill({status:409}) })
  await bootInstalledLiangxiang(page)
  const panel = await openPanel(page)
  await panel.locator('[data-liangxiang-market-entry]').click()
  const market = page.locator('[data-liangxiang-market-dialog]')
  const entry = market.getByRole('button',{name:/梁友放映台/})
  await entry.focus()
  await entry.press('Enter')
  const desk = page.getByRole('dialog',{name:'梁友放映台'})
  await expect(desk).toContainText('1亿')
  const buy = desk.getByRole('button',{name:/确认点这场.*1万/})
  await expect(buy).toBeDisabled()
  await expect(desk).toContainText('样片暂时无法播放')
  await desk.getByRole('button',{name:/^一口吹个大的/}).click()
  await expect(desk.locator('video')).toBeHidden()
  await expect(desk).toContainText('购票后试演钱包余 9999万')
  expect(await desk.evaluate(el => el.scrollWidth <= el.clientWidth+1)).toBe(true)
  await desk.getByRole('button',{name:'重新载入'}).click()
  await expect(buy).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(desk).toBeHidden()
  await expect(entry).toBeFocused()
  expect(purchases).toBe(0)
})

async function layout(desk: Locator) {
  return Promise.all([desk, desk.locator('.stage'), desk.locator('.actions'), desk.locator('.foot')].map(el => el.boundingBox()))
}

test('theater keeps the stage, buttons and ticket still through ordering, queueing and curtain call', async ({page}) => {
  if ((page.viewportSize()?.width ?? 1000) <= 500) await page.setViewportSize({width:320,height:640})
  let orders = 0, failMedia = false
  const program = THEATER_PROGRAMS[0]
  const ticket = {program:program.id, version:program.sha256, paid:program.price, at:1, id:'01234567-test-ticket'}
  await page.route('**/liangxiang/api/theater', route => route.fulfill({json:{balance:100_000_000,tickets:[]}}))
  // Six frames of solid color allow the browser itself to decode, play, and emit ended.
  const clip = fileURLToPath(new URL('../fixtures/theater-cue.webm', import.meta.url))
  await page.route('**/liangxiang/api/theater/media?*', route => failMedia
    ? route.fulfill({status:503}) : route.fulfill({contentType:'video/webm', path:clip}))
  await page.route('**/liangxiang/api/theater/order', route => {
    orders++
    return route.fulfill({json:{balance:100_000_000-program.price,tickets:[ticket]}})
  })
  await bootInstalledLiangxiang(page)
  const panel = await openPanel(page)
  await panel.locator('[data-liangxiang-market-entry]').click()
  const market = page.locator('[data-liangxiang-market-dialog]')
  const entry = market.getByRole('button',{name:/梁友放映台/})
  const [sound,close] = await Promise.all([panel.getByRole('button',{name:/^声音/}),panel.getByRole('button',{name:'关闭面板'})].map(el => el.boundingBox()))
  expect(sound!.y).toBeCloseTo(close!.y,0)
  expect(sound!.x).toBeLessThan(close!.x)
  const [entryBox,full] = await Promise.all([entry,market.locator('[data-liangxiang-market-fullscreen]')].map(el => el.boundingBox()))
  expect(entryBox!.x+entryBox!.width).toBeLessThan(full!.x)
  const panelBefore = await panel.boundingBox()
  await entry.click()
  const desk = page.getByRole('dialog',{name:'梁友放映台'})
  const buy = desk.getByRole('button',{name:/确认点这场/})
  await expect(buy).toBeEnabled()
  const initial = await layout(desk)
  await desk.getByRole('button',{name:'梁友广播'}).click()
  await expect(desk.getByRole('region',{name:'梁友捎话'})).toBeVisible()
  expect(await desk.boundingBox()).toEqual(initial[0])
  await desk.getByRole('button',{name:'节目点播'}).click()
  await desk.getByRole('button',{name:/排下一场/}).click()
  expect(await layout(desk)).toEqual(initial)
  await desk.getByRole('button',{name:/移出待播/}).click()
  await buy.click()
  await expect(desk.locator('.foot')).toContainText('私人票根 · 01234567')
  await expect(desk.getByRole('status')).toHaveText('谢幕')
  expect(await layout(desk)).toEqual(initial)
  await desk.getByRole('button',{name:/排下一场/}).click()
  await desk.getByRole('button',{name:'凭票重看'}).click()
  await expect(desk.getByRole('button',{name:/^一口吹个大的/})).toHaveAttribute('aria-pressed','true')
  expect(await layout(desk)).toEqual(initial)
  failMedia = true
  await desk.getByRole('button',{name:/^多响了一声/}).click()
  await expect(desk.getByRole('button',{name:'重新载入'})).toBeVisible()
  expect(await layout(desk)).toEqual(initial)
  failMedia = false
  await desk.getByRole('button',{name:'重新载入'}).click()
  await expect(desk.getByRole('button',{name:'看引子'})).toBeEnabled()
  expect(await layout(desk)).toEqual(initial)
  expect(await desk.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await desk.getByRole('button',{name:'关闭放映台'}).click()
  await expect(desk).toBeHidden()
  expect(await panel.boundingBox()).toEqual(panelBefore)
  expect(orders).toBe(1)
})
