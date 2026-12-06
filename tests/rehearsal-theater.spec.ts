import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { RehearsalTheater } from '../src/backend/rehearsal-theater.ts'
import { fetchTheaterMedia, theaterMedia } from '../src/host/theater-media.ts'
import { THEATER_PROGRAMS, type TheaterProgram } from '../src/shared/theater.ts'

const [bell,bubble] = THEATER_PROGRAMS
const order = (show: TheaterProgram, request_id: string) => ({program:show.id, version:show.sha256, price:show.price, request_id})
describe('private rehearsal box office', () => {
  it('deduplicates intent retries and concurrent tabs, preserves private tickets after reopening and rejects insufficient funds atomically', () => {
    const dir = mkdtempSync(join(tmpdir(),'liangxiang-theater-')), file = join(dir,'tickets.sqlite')
    let desk = new RehearsalTheater(file,15_000)
    try {
      const first = desk.order('one',order(bell,'purchase-1'),100)
      expect(first).toMatchObject({balance:5_000,tickets:[{program:'bell',paid:10_000,at:100}]})
      expect(desk.order('one',order(bell,'purchase-1'),101)).toEqual(first)
      expect(desk.order('one',order(bell,'another-tab'),102)).toEqual(first)
      expect(() => desk.order('one',order(bubble,'purchase-1'),103)).toThrow(/单号/)
      expect(() => desk.order('one',order(bubble,'not-enough'),103)).toThrow(/不足/)
      expect(() => desk.order('one',{...order(bell,'bad-price'),price:0},104)).toThrow(/票价/)
      expect(desk.state('two')).toEqual({balance:15_000,tickets:[]})
      desk.close(); desk = new RehearsalTheater(file,15_000)
      expect(desk.state('one')).toEqual(first)
    } finally { desk.close(); rmSync(dir,{recursive:true,force:true}) }
  })
  it('keeps exact integer balances up to the safe-integer boundary and across two connections', () => {
    const dir = mkdtempSync(join(tmpdir(),'liangxiang-large-')), file = join(dir,'trial.sqlite')
    const a = new RehearsalTheater(file,Number.MAX_SAFE_INTEGER), b = new RehearsalTheater(file,Number.MAX_SAFE_INTEGER)
    try {
      a.order('large',order(bell,'large-one'),1)
      b.order('large',order(bell,'second-tab'),2)
      b.order('large',order(bubble,'large-two'),3)
      expect(a.state('large')).toMatchObject({balance:Number.MAX_SAFE_INTEGER-20_000})
      expect(a.state('large').tickets).toHaveLength(2)
    } finally {a.close(); b.close(); rmSync(dir,{recursive:true,force:true})}
  })
  it('recovers a pre-price-change purchase and preserves the amount recorded on its ticket', () => {
    const dir = mkdtempSync(join(tmpdir(),'liangxiang-upgrade-')), file = join(dir,'trial.sqlite')
    const old = new DatabaseSync(file)
    old.exec(`CREATE TABLE ticket(owner TEXT,program TEXT,version TEXT,paid INTEGER,at INTEGER,id TEXT PRIMARY KEY, UNIQUE(owner,program,version));
      CREATE TABLE purchase(owner TEXT,request TEXT,ticket TEXT, PRIMARY KEY(owner,request));`)
    old.prepare('INSERT INTO ticket VALUES(?,?,?,?,?,?)').run('guest',bell.id,bell.sha256,10,1,'old-ticket')
    old.prepare('INSERT INTO purchase VALUES(?,?,?)').run('guest','old-request','old-ticket')
    old.close()
    const desk = new RehearsalTheater(file)
    try {
      const preserved = desk.order('guest',{...order(bell,'old-request'),price:10},3)
      expect(preserved).toMatchObject({balance:99_999_990,tickets:[{paid:10,id:'old-ticket'}]})
      expect(() => desk.order('other',{...order(bell,'stale-new'),price:10},4)).toThrow(/票价已变化/)
      expect(desk.order('guest',order(bell,'current-quote'),5)).toEqual(preserved)
      expect(desk.order('guest',order(bell,'current-quote'),6)).toEqual(preserved)
    } finally {desk.close();rmSync(dir,{recursive:true,force:true})}
  })
  it('resumes a short primary transfer at the precise byte and caches only verified content', async () => {
    const raw = Buffer.from('sample verified bytes')
    const program = {...bell, bytes:raw.length, sha256:createHash('sha256').update(raw).digest('hex')} as TheaterProgram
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
