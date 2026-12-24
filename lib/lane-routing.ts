/** Waiting messages live on the server. The only retry position is the
 * chat number (filename) and its lowest skipped id (contents). */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { LANE_KEY_RE } from './lane-core.mjs'

export type LaneKind = 'message' | 'edit' | 'reaction' | 'tap'
export type Envelope = { kind: LaneKind; chatId: string; messageId: number; raw: Record<string, any> }
export function eventKind(kind: LaneKind, raw: Envelope['raw']): LaneKind {
  return kind === 'message' && (raw.editedAt || raw.edited_at) ? 'edit' : kind
}

/** The server names a reaction, its removal and its final count by one reaction id: three actions, as in groupReactionKey (lib/heard-reaction.ts). */
function reactionRevision(raw: Envelope['raw']): string {
  return String(raw.reactionId ?? raw.reaction_id ?? '') + (raw.removed === true ? ':removed' : '') + (raw.reactionCount === undefined ? '' : ':summary')
}

export function eventKey({ kind, chatId, messageId, raw }: Envelope): string {
  kind = eventKind(kind, raw)
  const revision = kind === 'edit' ? raw.editedAt ?? raw.edited_at ?? raw.updatedAt ?? raw.updated_at :
    kind === 'reaction' ? reactionRevision(raw) : ''
  return JSON.stringify([chatId, kind, messageId, String(revision ?? '')])
}

/** How long the sharing question must go on being refused before the refusal counts as an answer. */
export const LASTING_REFUSAL_MS = 5_000

/**
 * What a 401 or 403 to the sharing question means. The server refuses it to a
 * connection that runs no private sessions, so a refusal that lasts is an off:
 * otherwise a share recipient's messages would wait for good. One that may
 * still pass is no answer, and after the server said that sharing is on, no
 * refusal is one: only a clear answer opens that person's messages.
 */
export class SharingRefusal {
  private since: number | null = null

  /** A clear answer ends the run of refusals. */
  answered() { this.since = null }

  /** Refused again: does that count as off? */
  refused(wasOn: boolean, now = Date.now()): boolean {
    this.since ??= now
    return !wasOn && now - this.since >= LASTING_REFUSAL_MS
  }
}

function write(path: string, value: string | number) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = path + '.' + process.pid + '.tmp'
  writeFileSync(tmp, String(value), { mode: 0o600 })
  renameSync(tmp, path)
}

export function setAside(path: string, log: (line: string) => void) {
  try { renameSync(path, path + '.' + Date.now() + '.bad') } catch { /* still start */ }
  log('Unreadable delivery position. Checking with the server.')
}

// The lane can verify a forward without reading the owner's credentials.
export const ownerDigest = (user: string) => createHash('sha256').update(user).digest('hex')

export function noteTaken(dir: string, chat: string, id: number) {
  const path = join(dir, chat + '.taken')
  if (!existsSync(path) || !(Number(readFileSync(path, 'utf8')) >= id)) write(path, id)
}

export class LanePositions {
  readonly skipped = new Map<string, number>()
  // A stamp is a permanent privacy boundary even if a later history read
  // omits it. A positive position still needs a switch-off check.
  readonly stamped = new Map<string, number>()
  constructor(readonly dir: string, private log: (line: string) => void) {}

  restore() {
    this.skipped.clear()
    this.stamped.clear()
    if (!existsSync(this.dir)) return
    for (const name of readdirSync(this.dir)) {
      const path = join(this.dir, name)
      if (/^(delivery|heads)\.json(\.\d+\.tmp)?$/.test(name) || LANE_KEY_RE.test(name)) {
        try { rmSync(path, { recursive: true, force: true }) } catch { this.log('Could not remove obsolete lane state.') }
        continue
      }
      const match = /^([1-9]\d*)\.(wait|stamp)$/.exec(name)
      if (!match) continue
      try {
        const id = Number(readFileSync(path, 'utf8'))
        if (!Number.isSafeInteger(id) || !id || (id < 0 && match[2] !== 'stamp')) throw new Error()
        if (match[2] === 'wait') this.skipped.set(match[1]!, id)
        if (match[2] === 'stamp') this.stamped.set(match[1]!, id)
      } catch { setAside(path, this.log) }
    }
    this.refreshTaken()
  }

  skip(chat: string, id: number) {
    const before = this.skipped.get(chat)
    if (before && id >= before) return
    this.skipped.set(chat, id)
    const path = join(this.dir, chat + '.wait')
    const since = before && existsSync(path) ? statSync(path).mtime : null
    write(path, id)
    if (since) utimesSync(path, since, since)
  }

  forget(chat: string) {
    for (const suffix of ['wait', 'owner', 'person']) rmSync(join(this.dir, chat + '.' + suffix), { force: true })
    this.skipped.delete(chat)
  }

  stamp(chat: string, id: number) {
    if (id <= Math.abs(this.stamped.get(chat) ?? 0)) return
    this.stamped.set(chat, id)
    write(join(this.dir, chat + '.stamp'), id)
  }

  // A private socket or poll may have reached only the person's daemon.
  refreshTaken() {
    if (!existsSync(this.dir)) return
    for (const name of readdirSync(this.dir)) {
      const chat = /^([1-9]\d*)\.taken$/.exec(name)?.[1]
      if (chat) this.checkTaken(chat)
    }
  }

  checkTaken(chat: string) {
    const path = join(this.dir, chat + '.taken')
    if (!existsSync(path)) return
    try {
      const id = Number(readFileSync(path, 'utf8'))
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error()
      if (id >= Math.abs(this.stamped.get(chat) ?? 0)) this.stamped.set(chat, -id)
    } catch { setAside(path, this.log) }
  }

  async switchedOff(chat: string, id: number, send: (chat: string, text: string) => Promise<void>) {
    this.checkTaken(chat)
    if (this.stamped.get(chat) !== id) return
    await send(chat, 'Your last message did not reach the agent. Please send it again.')
    if (this.stamped.get(chat) !== id) return
    write(join(this.dir, chat + '.stamp'), -id)
    this.stamped.set(chat, -id)
  }

  async warn(chat: string, owner: string | undefined, send: (chat: string, text: string) => Promise<void>) {
    const base = join(this.dir, chat)
    if (Date.now() - statSync(base + '.wait').mtimeMs < 600_000) return
    if (owner && !existsSync(base + '.owner')) {
      await send(owner, 'A chat is waiting for sharing to be confirmed. I will keep checking.')
      if (this.skipped.has(chat)) write(base + '.owner', 1)
    }
    if (this.skipped.has(chat) && !existsSync(base + '.person')) {
      await send(chat, 'I am still checking sharing for this chat. Your message is on the server.')
      if (this.skipped.has(chat)) write(base + '.person', 1)
    }
  }

  /** The server's last clear word on sharing, kept for the next start (see SharingRefusal). */
  confirmed(on: boolean) {
    const path = join(this.dir, 'sharing-on')
    try {
      if (on) write(path, 1)
      else rmSync(path, { force: true })
    } catch { this.log('Could not save whether sharing is on.') }
  }

  /** Did the server last say that sharing is on, or send a message that only a shared agent gets? */
  wasOn(): boolean {
    return existsSync(join(this.dir, 'sharing-on')) || [...this.stamped.values()].some(id => id > 0)
  }

  publishOwner(user: string) {
    write(join(this.dir, 'owner'), ownerDigest(user))
  }
}
