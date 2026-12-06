import { fileURLToPath } from 'node:url'
import { expect, test, type Locator, type Page } from '@playwright/test'
import catalog from '../../src/backend/theater-catalog.json' with {type:'json'}
import { LEGACY_PROGRAMS, type TheaterTicket } from '../../src/shared/theater.ts'
import { bootInstalledLiangxiang, openPanel } from './helpers.ts'

async function openDesk(page: Page) {
  await bootInstalledLiangxiang(page)
  const panel = await openPanel(page)
  await panel.locator('[data-liangxiang-market-entry]').click()
  const market = page.locator('[data-liangxiang-market-dialog]')
  const entry = market.getByRole('button',{name:/梁友放映台/})
  const [sound,close] = await Promise.all([panel.getByRole('button',{name:/^声音/}),panel.getByRole('button',{name:'关闭面板'})].map(b=>b.boundingBox()))
  expect(sound!.y).toBeCloseTo(close!.y,0)
  await entry.focus(); await entry.press('Enter')
  return {desk:page.getByRole('dialog',{name:'梁友放映台'}),entry}
}
const layout = (desk:Locator) => Promise.all([desk,desk.locator('.stage'),desk.locator('.actions'),desk.locator('.foot')].map(el=>el.boundingBox()))
const clip = fileURLToPath(new URL('../fixtures/theater-cue.webm',import.meta.url))

test('browsing the first and last films fetches no MP4, and an unplayable purchase cannot debit the wallet', async ({page}) => {
  let orders = 0, media = 0
  if ((page.viewportSize()?.width ?? 1000) <= 500) await page.setViewportSize({width:320,height:640})
  await page.route('**/liangxiang/api/theater',r=>r.fulfill({json:{catalog,balance:100_000_000,tickets:[]}}))
  await page.route('**/liangxiang/api/theater/media?*',r=>{media++;return r.fulfill({status:503})})
  await page.route('**/liangxiang/api/theater/order',r=>{orders++;return r.fulfill({status:409})})
  const {desk,entry} = await openDesk(page)
  const cards = desk.locator('.shows button')
  await expect(cards).toHaveCount(6)
  expect(await cards.evaluateAll(nodes=>new Set(nodes.map(n=>n.getBoundingClientRect().x)).size)).toBe(page.viewportSize()!.width<410?1:2)
  await cards.last().click();await cards.first().click()
  expect(media).toBe(0)
  await desk.getByRole('button',{name:/确认点这场/}).click()
  await expect(desk.getByRole('status')).toContainText('样片暂时无法播放')
  await desk.getByRole('button',{name:'重试播放或核对回执'}).click()
  await expect.poll(()=>media).toBe(2)
  expect(orders).toBe(0)
  expect(await desk.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true)
  await page.keyboard.press('Escape')
  await expect(desk).toBeHidden();await expect(entry).toBeFocused()
})

test('a seventh entry, explicit sixth-film queue, archived ticket and a lost purchase response use one stable stage', async ({page}) => {
  if ((page.viewportSize()?.width ?? 1000) <= 500) await page.setViewportSize({width:320,height:640})
  const extra={...catalog.programs[0]!,id:'extra',name:'第七场'}, current={...catalog,programs:[...catalog.programs,extra]}
  const first = catalog.programs[0]!, sixth=catalog.programs[5]!, old=LEGACY_PROGRAMS[1]
  const tickets:TheaterTicket[]=[{program:old.id,version:old.sha256,paid:10,at:1,id:'old-stub'}]
  const wallet=()=>({balance:100_000_000-tickets.reduce((n,t)=>n+t.paid,0),tickets,catalog:current,editions:[old]})
  const orders:string[]=[], films:string[]=[]
  await page.route('**/liangxiang/api/theater',r=>r.fulfill({json:wallet()}))
  await page.route('**/liangxiang/api/theater/media?*',r=>{
    const q=new URL(r.request().url()).searchParams;films.push(q.get('id')+'@'+q.get('version'))
    return r.fulfill({contentType:'video/webm',path:clip})
  })
  await page.route('**/liangxiang/api/theater/order',r=>{
    const body=r.request().postDataJSON();orders.push(body.request_id)
    if (orders.length===1) {
      tickets.push({program:first.id,version:first.sha256,paid:first.price,at:2,id:'01234567-test-ticket'})
      return r.abort()
    }
    return r.fulfill({json:wallet()})
  })
  const {desk}=await openDesk(page)
  const cards=desk.locator('.shows button'), queue=desk.getByRole('combobox',{name:'排下一场'})
  await expect(cards).toHaveCount(7)
  const initial=await layout(desk)
  await desk.getByRole('button',{name:'梁友广播'}).click()
  await expect(desk.getByRole('region',{name:'梁友捎话'})).toBeVisible()
  expect(await desk.boundingBox()).toEqual(initial[0])
  await desk.getByRole('button',{name:'节目点播'}).click()
  await queue.selectOption({label:sixth.name})
  expect(films).toHaveLength(0)
  await desk.getByRole('button',{name:'看引子'}).click()
  await expect(desk.getByRole('status')).toHaveText('引子放完了')
  expect(orders).toHaveLength(0)
  await desk.getByRole('button',{name:/确认点这场/}).click()
  await expect(desk.getByRole('status')).toContainText('回执待确认')
  await desk.getByRole('button',{name:'重试播放或核对回执'}).click()
  await expect(cards.filter({hasText:sixth.name})).toHaveAttribute('aria-pressed','true')
  expect(new Set(orders).size).toBe(1);expect(orders).toHaveLength(2)
  expect(films).toEqual([first.id+'@'+first.sha256])
  expect(await layout(desk)).toEqual(initial)
  await desk.getByRole('button',{name:/我的票根/}).click()
  await desk.getByRole('button',{name:new RegExp(old.name)}).click()
  await expect(desk.locator('.foot')).toContainText('已付 10 炷')
  await desk.getByRole('button',{name:'凭票重看'}).click()
  await expect(desk.getByRole('status')).toHaveText('谢幕')
  expect(films.at(-1)).toBe(old.id+'@'+old.sha256);expect(orders).toHaveLength(2)
})


test('decode failure and browser playback refusal leave the real purchase action unsent', async ({page}) => {
  let corrupt = true, orders = 0
  await page.route('**/liangxiang/api/theater',r=>r.fulfill({json:{catalog,balance:100_000,tickets:[]}}))
  await page.route('**/liangxiang/api/theater/media?*',r=>corrupt ? r.fulfill({contentType:'video/mp4',body:'unplayable'}) :
    r.fulfill({contentType:'video/webm',path:clip}))
  await page.route('**/liangxiang/api/theater/order',r=>{orders++;return r.fulfill({status:409})})
  const {desk}=await openDesk(page)
  await desk.getByRole('button',{name:/确认点这场/}).click()
  await expect(desk.getByRole('status')).toContainText('样片暂时无法播放')
  corrupt = false
  await desk.locator('video').evaluate((node:HTMLVideoElement)=>{
    node.play=()=>Promise.reject(new DOMException('Gesture required','NotAllowedError'))
  })
  await desk.getByRole('button',{name:'重试播放或核对回执'}).click()
  await expect(desk.getByRole('status')).toContainText('已备片，请再点播放')
  expect(orders).toBe(0)
})
