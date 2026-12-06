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
  const entry = panel.getByRole('button',{name:/打开大肥鱼点戏台/})
  await entry.focus()
  await entry.press('Enter')
  const desk = page.getByRole('dialog',{name:'大肥鱼点戏台'})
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
  const entry = panel.getByRole('button',{name:/打开大肥鱼点戏台/})
  const label = panel.getByRole('heading',{name:'今日梁案'})
  const sound = panel.getByRole('button',{name:/^声音/})
  const [s, e, h] = await Promise.all([sound,entry,label].map(el => el.boundingBox()))
  const title = await label.evaluate(el => {
    const range = document.createRange(); range.selectNodeContents(el)
    const {left,right} = range.getBoundingClientRect(); return {left,right}
  })
  expect(e!.x+e!.width).toBeLessThan(title.left)
  expect(title.right).toBeLessThan(s!.x)
  expect(e!.y).toBeCloseTo(h!.y,0)
  const panelBefore = await panel.boundingBox()
  await entry.click()
  const desk = page.getByRole('dialog',{name:'大肥鱼点戏台'})
  const buy = desk.getByRole('button',{name:/确认点这场/})
  await expect(buy).toBeEnabled()
  const initial = await layout(desk)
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
  await desk.getByRole('button',{name:'关闭点戏台'}).click()
  await expect(desk).toBeHidden()
  expect(await panel.boundingBox()).toEqual(panelBefore)
  expect(orders).toBe(1)
})
