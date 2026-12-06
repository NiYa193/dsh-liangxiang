import {describe, it, expect} from 'vitest'
import {mkdtempSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {marketLockRefunds, distributeMarketPool, type PoolPosition} from '../src/domain/market.ts'
import {RehearsalTheater} from '../src/backend/rehearsal-theater.ts'
import {RADIO_PRICE} from '../src/shared/studio-radio.ts'
import {THEATER_PROGRAMS} from '../src/shared/theater.ts'

describe('five times net profit at lock', () => {
  it('refunds 7,500 at lock, limits rare-side net profit to 2,500 and preserves every whole stick', () => {
    const orders:PoolPosition[]=[{id:1,side:'long',count:10_000},{id:2,side:'short',count:500}]
    const refunds=marketLockRefunds(orders)
    expect([...refunds]).toEqual([[1,7500]])
    const live=orders.map(p=>({...p,count:p.count-(refunds.get(p.id)??0)}))
    expect([...distributeMarketPool(live,'short').values()]).toEqual([0,3000])
    expect([...distributeMarketPool(live,'long').values()]).toEqual([3000,0])
    expect([...distributeMarketPool(live,null).values()]).toEqual([2500,500])
  })
  it('keeps proportional whole-stick exposure and bounds every winning share regardless of iteration order',()=>{
    for(let n=1;n<80;n++){
      const positions:PoolPosition[]=[{id:1,side:'long',count:n},{id:2,side:'long',count:n+3},{id:3,side:'short',count:2},{id:4,side:'short',count:1}]
      const ret=marketLockRefunds(positions),again=marketLockRefunds([...positions].reverse())
      const effective=positions.map(p=>({...p,count:p.count-(ret.get(p.id)??0)}))
      for(const p of positions) expect(ret.get(p.id)).toBe(again.get(p.id))
      for(const win of ['short','long',null] as const){
        const settled=distributeMarketPool(effective,win)
        let sum=0
        for(const p of positions){const out=(ret.get(p.id)??0)+settled.get(p.id)!;sum+=out;expect(out).toBeLessThanOrEqual(6*p.count)}
        expect(sum).toBe(positions.reduce((s,p)=>s+p.count,0))
      }
    }
  })
})

describe('private station daily broadcast',()=>{
  it('keeps a reservation distinct from a debit, restricts review and airs exactly once across connections and replay',()=>{
    const dir=mkdtempSync(join(tmpdir(),'liangxiang-radio-')),file=join(dir,'trial.db')
    let day='2026-12-28',now=1000,operatorOnAir=false
    const options={editor:'editor',day:()=>day,now:()=>now,operatorOnAir:()=>operatorOnAir}
    const a=new RehearsalTheater(file,1_005_000,options), b=new RehearsalTheater(file,1_005_000,options)
    const msg={action:'submit',day,request_id:'test-proposal',message:'今晚准点收工。'}
    try{
      const first=a.broadcast('alice',msg),id=first.radio!.own!.id
      expect(first).toMatchObject({balance:5000,radio:{held:RADIO_PRICE,paid:0,editor:false,queue:[],live:null}})
      expect(b.broadcast('alice',msg)).toEqual(first)
      expect(()=>b.broadcast('alice',{...msg,message:'不同稿件'})).toThrow()
      const p=THEATER_PROGRAMS[0]
      expect(()=>a.order('alice',{program:p.id,version:p.sha256,price:p.price,request_id:'buy-ticket'},now)).toThrow(/不足/)
      expect(b.broadcast('bob',msg).radio!.held).toBe(RADIO_PRICE)
      expect(()=>a.broadcast('bob',{action:'approve',day,id})).toThrow(/无权/)
      expect(()=>a.broadcast('editor',{action:'air',day,id})).toThrow()
      expect(a.broadcast('editor',{action:'approve',day,id}).radio!.live).toBeNull()
      expect(a.state('alice').radio!.paid).toBe(0)
      operatorOnAir=true
      expect(()=>b.broadcast('editor',{action:'air',day,id})).toThrow(/社区公告/)
      expect(a.state('alice').radio!.paid).toBe(0)
      operatorOnAir=false
      b.broadcast('editor',{action:'air',day,id})
      expect(b.liveBroadcast(now)).toMatchObject({message:'梁友捎话 · '+msg.message,starts_at:now,expires_at:now+600_000})
      a.broadcast('editor',{action:'air',day,id})
      expect(a.state('alice')).toMatchObject({balance:5000,radio:{held:0,paid:RADIO_PRICE,used:true,own:{status:'aired'}}})
      expect(a.state('bob')).toMatchObject({balance:1_005_000,radio:{paid:0,held:0,live:{message:msg.message},queue:[]}})
      expect(()=>a.broadcast('other',msg)).toThrow(/名额/)
      now+=600_001;expect(b.liveBroadcast(now)).toBeNull();expect(a.state('bob').radio!.live).toBeNull()
      day='2026-12-29';expect(()=>a.broadcast('bob',msg)).toThrow(/换日/)
      const pending=b.broadcast('bob',{...msg,day,request_id:'another-proposal'}).radio!.own!
      b.broadcast('editor',{action:'reject',id:pending.id,day});expect(b.state('bob').balance).toBe(1_005_000)
      const next=b.broadcast('bob',{...msg,day,request_id:'again-proposal'}).radio!.own!
      a.broadcast('bob',{action:'cancel',id:next.id,day});expect(b.state('bob').radio!.held).toBe(0)
      a.broadcast('bob',{...msg,day,request_id:'future-proposal'});day='2026-12-30'
      expect(b.state('bob')).toMatchObject({balance:1_005_000,radio:{held:0,used:false}})
    }finally{a.close();b.close();rmSync(dir,{recursive:true,force:true})}
  })
})
