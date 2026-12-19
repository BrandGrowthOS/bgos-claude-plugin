/** The owner's lock holder is the only writer of the pending list. A person
 * daemon sees only its own addressed envelopes and acknowledges each after
 * handoff. Both stores live outside the folders available to the model. */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { laneUserKey, personLaneVerdict, ownerLaneVerdict } from './lane-core.mjs'

export type LaneKind = 'message' | 'edit' | 'reaction' | 'tap'
export type LaneRow = Record<string, any>
export type Envelope = { kind: LaneKind; chatId: string; messageId: number; raw: LaneRow }
// A corrected row may arrive as a history message or a live edit. Both
// daemons must use the same revision for the queue head and the receipt.
export function eventKind(kind: LaneKind, raw: LaneRow): LaneKind {
  return kind === 'message' && (raw.editedAt || raw.edited_at) ? 'edit' : kind
}

export function eventKey({ kind, chatId, messageId, raw }: Envelope): string {
  kind = eventKind(kind, raw)
  const revision = kind === 'edit' ? raw.editedAt ?? raw.edited_at ?? raw.updatedAt ?? raw.updated_at :
    kind === 'reaction' ? raw.reactionId ?? raw.reaction_id : ''
  return JSON.stringify([chatId, kind, messageId, String(revision ?? '')])
}

function write(path: string, body: unknown) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = path + '.' + process.pid + '.tmp'
  writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 })
  renameSync(tmp, path)
}

const digest = (key: string) => createHash('sha256').update(key).digest('hex')

// A person can also hear the next row directly on its own socket. Only
// publish digests here. Checking order must not read another chat's content.
export function behindLaneHead(dir: string, row: Envelope): boolean {
  const path = join(dir, 'heads.json')
  if (!existsSync(path)) return false
  const heads = JSON.parse(readFileSync(path, 'utf8'))
  const head = heads[digest(row.chatId)]
  return !!head && head !== digest(eventKey(row))
}

type Pending = Envelope & { since: number; warned?: boolean; person?: string }
type Deps = {
  dir: string
  active: () => boolean
  route: (row: Envelope) => 'OWNER' | 'PERSON' | 'UNSURE'
  refresh: () => Promise<unknown>
  history: (row: Envelope) => Promise<LaneRow | null>
  deliver: (row: Envelope) => Promise<void>
  done: (row: Envelope) => void
  log: (line: string) => void
}

export class LaneDeliveryLine {
  private queues = new Map<string, Pending[]>()
  private running = new Set<string>()
  private wake = new Map<string, () => void>()
  private seen = new Set<string>()
  private path: string
  private deps: Deps
  on = false

  constructor(deps: Deps) {
    this.deps = deps
    this.path = join(deps.dir, 'delivery.json')
    this.restore()
  }

  restore() {
    if (!existsSync(this.path)) return
    const state = JSON.parse(readFileSync(this.path, 'utf8'))
    if (state.v !== 1 || typeof state.on !== 'boolean' || !Array.isArray(state.rows)) throw new Error('Unreadable lane delivery record')
    this.on = state.on
    this.seen = new Set(state.seen)
    this.queues.clear()
    for (const row of state.rows) this.add(row)
  }

  private publishHeads() {
    const heads = [...this.queues].map(([chat, rows]) => [digest(chat), digest(eventKey(rows[0]!))])
    write(join(this.deps.dir, 'heads.json'), Object.fromEntries(heads))
  }

  private save() {
    write(this.path, { v: 1, on: this.on, rows: [...this.queues.values()].flat(), seen: [...this.seen] })
  }

  confirm(on: boolean) {
    if (this.on === on) return
    this.on = on
    this.save()
    for (const wake of this.wake.values()) wake()
    this.resume()
  }

  resume() {
    if (this.deps.active() && existsSync(this.path)) this.publishHeads()
    for (const chat of this.queues.keys()) this.start(chat)
  }

  clamp(chat: string, id: number) {
    for (const row of this.queues.get(chat) ?? []) if (row.kind === 'message') id = Math.min(id, row.messageId - 1)
    return id
  }

  private remember(key: string) {
    this.seen.add(key)
    if (this.seen.size > 4096) this.seen.delete(this.seen.values().next().value!)
  }

  private add(row: Pending) {
    const line = this.queues.get(row.chatId) ?? []
    line.push(row)
    this.queues.set(row.chatId, line)
  }

  /** Synchronous admission, before any transport claims the id or changes a
   * cursor. Clear owner traffic keeps its normal delivery path. */
  hold(row: Envelope): boolean {
    const key = eventKey(row)
    if (this.seen.has(key)) return true
    const line = this.queues.get(row.chatId)
    if (!this.on && !line) return !ownerLaneVerdict(row.raw).deliver
    const route = this.deps.route(row)
    if (!line && route === 'OWNER') {
      if (row.kind === 'reaction') {
        this.remember(key)
        if (this.on) this.save()
      }
      return false
    }
    const existing = line?.find(e => eventKey(e) === key)
    if (!existing) this.add({ ...row, since: Date.now() })
    else if (!existing.person && route === 'PERSON') existing.raw = row.raw
    else return true
    this.save()
    if (!line) this.publishHeads()
    if (existing) this.wake.get(row.chatId)?.()
    this.start(row.chatId)
    return true
  }

  private start(chat: string) {
    if (!this.deps.active() || this.running.has(chat)) return
    this.running.add(chat)
    void this.drain(chat).finally(() => {
      this.running.delete(chat)
      if (this.queues.has(chat)) this.start(chat)
    })
  }

  private async drain(chat: string) {
    const rows = this.queues.get(chat)!
    let wait = 250
    while (rows.length && this.deps.active() && this.queues.get(chat) === rows) {
      const row = rows[0]!
      try {
        if (!row.warned && Date.now() - row.since >= 600_000) {
          row.warned = true
          this.save()
          this.deps.log('A chat is waiting for a confirmed destination. Retrying.')
        }
        if (await this.place(row)) {
          rows.shift()
          if (row.warned && rows[0] && Date.now() - rows[0].since >= 600_000) rows[0].warned = true
          this.remember(eventKey(row))
          if (!rows.length) this.queues.delete(chat)
          this.save()
          this.publishHeads()
          this.deps.done(row)
          wait = 250
          continue
        }
      } catch { /* Keep the head. Neither a failed read nor an interrupted handoff is a receipt. */ }
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, wait)
        timer.unref()
        this.wake.set(chat, () => { clearTimeout(timer); resolve() })
      })
      this.wake.delete(chat)
      wait = Math.min(wait * 2, row.person ? 2000 : 30_000)
    }
  }

  private async place(row: Pending) {
    const d = this.deps
    if (!row.person && d.route(row) === 'UNSURE') {
      await d.refresh()
      if (d.route(row) === 'UNSURE') {
        const fresh = await d.history(row)
        // A reaction belongs to the reactor, never to the author of the
        // message reacted to. Its destination must come from its own frame.
        if (fresh && row.kind !== 'reaction' && fresh.lane && !row.raw.lane?.startsWith?.('person:')) {
          const candidate = { ...row, raw: { ...row.raw, lane: fresh.lane } }
          if (d.route(candidate) !== 'UNSURE') row.raw = candidate.raw
        }
      }
    }
    if (!d.active()) return false
    if (!row.person) {
      const route = d.route(row)
      if (route === 'UNSURE') return false
      if (route === 'OWNER') { await d.deliver(row); return true }
      row.person = row.raw.lane.slice('person:'.length)
      this.save()
    }
    const path = join(d.dir, laneUserKey(row.person), digest(eventKey(row)) + '.json')
    if (existsSync(path + '.done')) {
      unlinkSync(path + '.done')
      return true
    }
    if (!existsSync(path)) write(path, row)
    return false
  }
}

/** An authenticated person daemon takes a handoff using the same per-chat
 * line and deduplication as its own socket and history poll. */
export async function pickUpLaneDeliveries(dir: string, lane: { userId: string; assistantId: string }, deliver: (row: Envelope) => Promise<void>) {
  const folder = join(dir, laneUserKey(lane.userId))
  if (!existsSync(folder)) return
  for (const name of readdirSync(folder)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
    const path = join(folder, name)
    const row: Envelope = JSON.parse(readFileSync(path, 'utf8'))
    if (!personLaneVerdict(row.raw, lane).deliver) continue
    await deliver(row)
    renameSync(path, path + '.done')
  }
}
