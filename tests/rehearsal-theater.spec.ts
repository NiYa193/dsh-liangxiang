import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { RehearsalTheater } from '../src/backend/rehearsal-theater.ts'
import { fetchTheaterMedia, theaterMedia } from '../src/host/theater-media.ts'
import { LEGACY_PROGRAMS, parseTheaterWallet, type TheaterProgram } from '../src/shared/theater.ts'

import catalog from '../src/backend/theater-catalog.json' with {type:'json'}
const openingFilm = catalog.programs[0]!, secondFilm = catalog.programs[1]!
const order = (show: TheaterProgram, request_id: string) => ({program:show.id, version:show.sha256, price:show.price, request_id})
describe('private rehearsal box office', () => {
  it('deduplicates intent retries and concurrent tabs, preserves private tickets after reopening and rejects insufficient funds atomically', () => {
    const dir = mkdtempSync(join(tmpdir(),'liangxiang-theater-')), file = join(dir,'tickets.sqlite')
    let desk = new RehearsalTheater(file,15_000)
    try {
      const first = desk.order('one',order(openingFilm,'purchase-1'),100)
      expect(first).toMatchObject({balance:5_000,tickets:[{program:openingFilm.id,paid:10_000,at:100}]})
      expect(desk.order('one',order(openingFilm,'purchase-1'),101)).toEqual(first)
      expect(desk.order('one',order(openingFilm,'another-tab'),102)).toEqual(first)
      expect(() => desk.order('one',order(secondFilm,'purchase-1'),103)).toThrow(/单号/)
      expect(() => desk.order('one',order(secondFilm,'not-enough'),103)).toThrow(/不足/)
      expect(() => desk.order('one',{...order(openingFilm,'bad-price'),price:0},104)).toThrow(/票价/)
      expect(desk.state('two')).toEqual({balance:15_000,tickets:[]})
      desk.close(); desk = new RehearsalTheater(file,15_000)
      expect(desk.state('one')).toEqual(first)
    } finally { desk.close(); rmSync(dir,{recursive:true,force:true}) }
  })
  it('keeps exact integer balances up to the safe-integer boundary and across two connections', () => {
    const dir = mkdtempSync(join(tmpdir(),'liangxiang-large-')), file = join(dir,'trial.sqlite')
    const a = new RehearsalTheater(file,Number.MAX_SAFE_INTEGER), b = new RehearsalTheater(file,Number.MAX_SAFE_INTEGER)
    try {
      a.order('large',order(openingFilm,'large-one'),1)
      b.order('large',order(openingFilm,'second-tab'),2)
      b.order('large',order(secondFilm,'large-two'),3)
      expect(a.state('large')).toMatchObject({balance:Number.MAX_SAFE_INTEGER-20_000})
      expect(a.state('large').tickets).toHaveLength(2)
    } finally {a.close(); b.close(); rmSync(dir,{recursive:true,force:true})}
  })
  it('recovers a pre-price-change purchase and preserves the amount recorded on its ticket', () => {
    const dir = mkdtempSync(join(tmpdir(),'liangxiang-upgrade-')), file = join(dir,'trial.sqlite')
    const oldFilm = LEGACY_PROGRAMS[0]
    const old = new DatabaseSync(file)
    old.exec(`CREATE TABLE ticket(owner TEXT,program TEXT,version TEXT,paid INTEGER,at INTEGER,id TEXT PRIMARY KEY, UNIQUE(owner,program,version));
      CREATE TABLE purchase(owner TEXT,request TEXT,ticket TEXT, PRIMARY KEY(owner,request));`)
    old.prepare('INSERT INTO ticket VALUES(?,?,?,?,?,?)').run('guest',oldFilm.id,oldFilm.sha256,10,1,'old-ticket')
    old.prepare('INSERT INTO purchase VALUES(?,?,?)').run('guest','old-request','old-ticket')
    old.close()
    const desk = new RehearsalTheater(file)
    try {
      const preserved = desk.order('guest',{...order(oldFilm,'old-request'),price:10},3,true)
      expect(preserved).toMatchObject({balance:99_999_990,tickets:[{paid:10,id:'old-ticket'}]})
      expect(() => desk.order('other',{...order(oldFilm,'stale-new'),price:10},4,true)).toThrow(/票价已变化/)
      expect(desk.order('guest',order(oldFilm,'current-quote'),5,true)).toEqual(preserved)
      expect(desk.order('guest',order(oldFilm,'current-quote'),6,true)).toEqual(preserved)
    } finally {desk.close();rmSync(dir,{recursive:true,force:true})}
  })
  it('resumes a short primary transfer at the precise byte and caches only verified content', async () => {
    const raw = Buffer.from('sample verified bytes')
    const program = {...openingFilm, bytes:raw.length, sha256:createHash('sha256').update(raw).digest('hex')} as TheaterProgram
    const req = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(raw.subarray(0,5)))
      .mockResolvedValueOnce(new Response(raw.subarray(5),{status:206,headers:{'content-range':'bytes 5-20/21'}}))
    const dir = mkdtempSync(join(tmpdir(),'liangxiang-media-'))
    try {
      expect(await Promise.all([theaterMedia(program,dir,req),theaterMedia(program,dir,req)])).toEqual([raw,raw])
      expect(req.mock.calls[1]?.[1]?.headers).toEqual({Range:'bytes=5-'})
      expect(await theaterMedia(program,dir,req)).toEqual(raw)
      expect(req).toHaveBeenCalledTimes(2)
      await expect(fetchTheaterMedia(program,async () => new Response(Buffer.alloc(raw.length)))).rejects.toThrow(/下载失败/)
    } finally { rmSync(dir,{recursive:true,force:true}) }
  })
})

it('serves catalog updates, retains the last valid revision and replays receipts for replaced and retired editions', () => {
  const dir = mkdtempSync(join(tmpdir(),'liangxiang-catalog-')), file = join(dir,'wallet.sqlite'), source = join(dir,'catalog.json')
  let desk = new RehearsalTheater(file,100_000,undefined,source)
  const before = desk.order('me',order(openingFilm,'old-show-intent'),1)
  const old = LEGACY_PROGRAMS[0]
  desk.order('me',order(old,'legacy-ticket'),2,true)
  const seventh = {...secondFilm,id:'seventh-program',name:'第七支'}
  const replacement = {...openingFilm,sha256:'a'.repeat(64),price:12_000}
  try {
    const programs = [replacement,...catalog.programs.slice(1),seventh]
    const save = (revision:number, shows:TheaterProgram[]) => writeFileSync(source, JSON.stringify({revision,programs:shows}))
    save(catalog.revision+1,programs)
    expect(() => desk.order('me',order(openingFilm,'stale-read-first'),3)).toThrow(/变化/)
    const current = () => parseTheaterWallet(desk.forClient(desk.state('me'),true))
    expect(current().catalog?.programs).toHaveLength(7)
    expect(current().editions).toEqual(expect.arrayContaining([openingFilm,old]))
    expect(desk.order('me',order(openingFilm,'old-show-intent'),3).tickets[0]).toEqual(before.tickets[0])
    expect(() => desk.order('me',order(openingFilm,'different-intent'),3)).toThrow(/变化/)
    desk.order('me',order(replacement,'new-show-intent'),4)
    desk.order('me',order(seventh,'seventh-intent'),5)
    expect(desk.forClient(desk.state('me'),false)).toMatchObject({balance:58_000,tickets:[{program:old.id}]})
    expect(desk.forClient(desk.state('other'),true).editions).toEqual([])
    save(catalog.revision+2,[seventh,seventh])
    expect(current().catalog?.revision).toBe(catalog.revision+1)
    writeFileSync(source,'{')
    desk.close();desk=new RehearsalTheater(file,100_000,undefined,source)
    expect(current().catalog?.programs).toHaveLength(7)
    save(catalog.revision+2,[seventh])
    expect(current().catalog?.programs).toEqual([seventh])
    expect(current().editions).toEqual(expect.arrayContaining([replacement,openingFilm,old]))
    save(catalog.revision+1,programs)
    expect(current().catalog?.programs).toEqual([seventh])
    expect(current().tickets).toHaveLength(4)
    expect(parseTheaterWallet({balance:9,tickets:[{program:'forgotten',version:'f'.repeat(64),paid:1,id:'original-ticket',at:3}]}).balance).toBe(9)
  } finally {desk.close();rmSync(dir,{recursive:true,force:true})}
})

it('discards a complete file with a mismatched digest and retries the same pinned edition on GitHub', async () => {
  const raw = Buffer.from('second mirror')
  const show = {...openingFilm,bytes:raw.length,sha256:createHash('sha256').update(raw).digest('hex')}
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(Buffer.alloc(raw.length)))
    .mockResolvedValueOnce(new Response(raw))
  expect(await fetchTheaterMedia(show,request)).toEqual(raw)
  const sources=request.mock.calls.map(([url])=>new URL(String(url)))
  expect(sources.map(u=>u.hostname)).toEqual(['gitcode.com','github.com'])
  expect(decodeURIComponent(sources[1]!.pathname)).toContain(show.tag+'/'+show.githubFile)
  expect(request.mock.calls[1]?.[1]?.headers).toEqual({})
})
