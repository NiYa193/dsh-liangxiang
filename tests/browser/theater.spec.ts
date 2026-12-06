import { expect, test } from '@playwright/test'
import { bootInstalledLiangxiang, openPanel } from './helpers.ts'

test('theater shows a large trial balance and waits for a playable film before selling a ticket', async ({page}) => {
  let purchases = 0
  await page.route('**/liangxiang/api/theater', route => route.fulfill({json:{balance:100_000_000,tickets:[]}}))
  await page.route('**/liangxiang/api/theater/media?*', route => route.fulfill({status:503,body:'unavailable'}))
  await page.route('**/liangxiang/api/theater/order', route => { purchases++; return route.fulfill({status:409}) })
  await bootInstalledLiangxiang(page)
  const panel = await openPanel(page)
  await panel.locator('[data-liangxiang-utility-trigger]').click()
  await panel.getByRole('button',{name:/点戏/}).click()
  const desk = page.getByRole('dialog',{name:'大肥鱼点戏台'})
  await expect(desk).toContainText('1亿')
  const buy = desk.getByRole('button',{name:/确认点这场.*1万/})
  await expect(buy).toBeDisabled()
  await expect(desk).toContainText('样片暂时无法播放')
  await desk.getByRole('button',{name:/一口吹个大的/}).click()
  await expect(desk.locator('video')).toBeHidden()
  await expect(desk).toContainText('购票后试演钱包余 9999万')
  expect(await desk.evaluate(el => el.scrollWidth <= el.clientWidth+1)).toBe(true)
  await desk.getByRole('button',{name:'重新载入'}).click()
  await expect(buy).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(desk).toBeHidden()
  expect(purchases).toBe(0)
})
