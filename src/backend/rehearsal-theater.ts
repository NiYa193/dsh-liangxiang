import { RehearsalRadio, type RadioOptions } from './rehearsal-radio.ts'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { parseTheaterOrder, THEATER_PROGRAMS, type TheaterTicket, type TheaterWallet } from '../shared/theater.ts'

/** Rehearsal-only sqlite file. It never opens the community wallet or its tables. */
export class RehearsalTheater {
  private readonly db: DatabaseSync
  private readonly radio?: RehearsalRadio
  constructor(file: string, private readonly allowance = 100_000_000, radio?: RadioOptions) {
    if (!Number.isSafeInteger(allowance) || allowance < 0) throw new Error('invalid rehearsal allocation')
    this.db = new DatabaseSync(file)
    this.db.exec(`PRAGMA busy_timeout=4000;
      CREATE TABLE IF NOT EXISTS ticket(owner TEXT NOT NULL, program TEXT NOT NULL, version TEXT NOT NULL,
        paid INTEGER NOT NULL CHECK(paid>=0), at INTEGER NOT NULL, id TEXT PRIMARY KEY, UNIQUE(owner,program,version));
      CREATE TABLE IF NOT EXISTS purchase(owner TEXT NOT NULL, request TEXT NOT NULL, ticket TEXT NOT NULL REFERENCES ticket(id), quoted_price INTEGER, PRIMARY KEY(owner,request));`)
    if (radio) this.radio = new RehearsalRadio(this.db,radio)
    // Older rehearsal purchases used the original paid price as their quote.
    if (!this.db.prepare('PRAGMA table_info(purchase)').all().some(column => column.name === 'quoted_price')) {
      this.db.exec('ALTER TABLE purchase ADD COLUMN quoted_price INTEGER')
    }
  }
  liveBroadcast(at: number) { return this.radio?.liveBroadcast(at) ?? null }
  state(owner: string): TheaterWallet {
    const tickets = this.db.prepare('SELECT program,version,paid,at,id FROM ticket WHERE owner=? ORDER BY at,id').all(owner) as unknown as TheaterTicket[]
    const radio = this.radio?.state(owner)
    return { balance: this.allowance - tickets.reduce((total, t) => total + t.paid, 0) - (radio?.held ?? 0) - (radio?.paid ?? 0), tickets, ...(radio ? {radio} : {}) }
  }
  broadcast(owner: string, input: unknown): TheaterWallet {
    if (!this.radio) throw Error('广播尚未开放。')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.radio.apply(owner,input,this.state(owner).balance)
      const wallet = this.state(owner)
      this.db.exec('COMMIT')
      return wallet
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  order(owner: string, input: unknown, now: number): TheaterWallet {
    const order = parseTheaterOrder(input)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const prior = this.db.prepare('SELECT program,version,COALESCE(quoted_price,paid) AS quote FROM purchase JOIN ticket ON purchase.ticket=ticket.id WHERE purchase.owner=? AND request=?').get(owner, order.request_id)
      if (prior && (prior.program !== order.program || prior.version !== order.version || prior.quote !== order.price)) throw new Error('该单号已用于另一场演出。')
      const show = THEATER_PROGRAMS.find(program => program.id === order.program)!
      if (!prior && (order.price !== show.price || order.version !== show.sha256)) throw new Error('场次或票价已变化，请重新选节目。')
      let ticket = this.db.prepare('SELECT id FROM ticket WHERE owner=? AND program=? AND version=?').get(owner, order.program, order.version)
      if (!ticket) {
        if (this.state(owner).balance < order.price) throw new Error('试演香不足。')
        const id = randomUUID()
        this.db.prepare('INSERT INTO ticket(owner,program,version,paid,at,id) VALUES(?,?,?,?,?,?)').run(owner, order.program, order.version, order.price, now, id)
        ticket = { id }
      }
      if (!prior) this.db.prepare('INSERT INTO purchase(owner,request,ticket,quoted_price) VALUES(?,?,?,?)').run(owner, order.request_id, ticket.id!, order.price)
      const wallet = this.state(owner)
      this.db.exec('COMMIT')
      return wallet
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  close(): void { this.db.close() }
}
