import { joinDir } from '../bin/hoai-core.mjs'
import { messageIdOf } from './settled-store.ts'
import { agentStateDir } from './update-readiness.ts'

/**
 * THE GATE: the one question asked before anything reaches the session.
 *
 *   settled   the daemon dealt with this message itself: nobody gets it
 *   held      the owner's /new is pending: this waits for the session /new
 *             leaves running, whichever that is
 *   go        hand it over
 *
 * server.ts asks it in one function, deliverToSession, which every message,
 * edit, tap, spoken question, notice and replay goes through. A rail that
 * claims a message asks it before the claim too, so nothing held is claimed.
 *
 * WHAT IS HELD OUTLIVES THIS PROCESS, because in the normal case /new ends it.
 * Every delivery states what the next session gets:
 *
 *   message   its chat and id. The words are not saved: they are read back from
 *             the server, so its author is known for certain and an edit or a
 *             deletion since then counts.
 *   tap       its card's chat and id, read back the same way.
 *   saved     its card as text, for what no server row can give back: a task
 *             from a voice call, a reaction, a line in a meeting. Read from a
 *             file the agent's own shell can write, so it opens no owner turn.
 *             Its author is saved too: the card names the owner's account.
 *   only      nothing. 'session' is about this session (a reminder, a probe).
 *             'now' is refused at once, because its sender deals with that: a
 *             caller waits on a voice question, and the answers to a question
 *             card stay in the ask file, which offers them again.
 *
 * When /new is called off, this process goes on with what it holds in memory.
 */

const FILE_NAME = 'held-input.json'
const CHAT_ID = /^[1-9]\d*$/
/** As far back as a restart looks for an unanswered message. */
const KEEP_MS = 24 * 60 * 60_000
/** HOAI gives up on a voice task nobody reported on after this long. */
const VOICE_TASK_KEEP_MS = 15 * 60_000

export type SavedCard = { content: string; meta: Record<string, string>; author?: CardAuthor }
export type HeldRecord = { at: number } & (
  | { kind: 'message'; chatId: string; messageId: number; edit?: true }
  | { kind: 'tap'; chatId: string; messageId: number }
  | ({ kind: 'card'; chatId: string; messageId: number } & SavedCard)
)

/** Whose words a message is: somebody other than the owner, as its row says,
 *  or an agent the owner's list of peers may know. Null when neither. */
export type CardAuthor = { other: 'human' | 'peer' | null; assistantId: string | null }

/** What a delivery is to the gate. Every one names at least one of the first four. */
export type GateSubject = {
  message?: { chatId: string; messageId: number; edit?: boolean }
  tap?: { chatId: string; messageId: number }
  saved?: () => { content: string; meta?: unknown }
  only?: 'session' | 'now'
  author?: CardAuthor | null
}

export interface HeldInput {
  /** Null for what only this process knows. */
  record: HeldRecord | null
  /** How this process hands it over. Absent on one read back from the file. */
  again?: () => unknown
  /** A rail had claimed its message, so no rail reads it again. */
  claimed: boolean
  /** It is being handed over right now. */
  leaving?: boolean
  failures: number
  nextAtMs: number
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function readRecord(value: unknown): HeldRecord | null {
  if (!isRecord(value) || typeof value.at !== 'number') return null
  const { kind, at } = value
  const chatId = String(value.chatId ?? '')
  const messageId = messageIdOf(value.messageId)
  if (kind === 'message' || kind === 'tap') {
    if (!CHAT_ID.test(chatId) || !messageId) return null
    return kind === 'tap' ? { kind, chatId, messageId, at } : { kind, chatId, messageId, at, ...(value.edit === true && { edit: true }) }
  }
  if (kind !== 'card' || typeof value.content !== 'string' || !isRecord(value.meta)) return null
  const meta = Object.fromEntries(Object.entries(value.meta).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  const author = readAuthor(value.author)
  return { kind, chatId, messageId, at, content: value.content, meta, ...(author && { author }) }
}

function readAuthor(value: unknown): CardAuthor | null {
  if (!isRecord(value)) return null
  const other = value.other === 'human' || value.other === 'peer' ? value.other : null
  const assistantId = typeof value.assistantId === 'string' ? value.assistantId : null
  return other || assistantId ? { other, assistantId } : null
}

function parse(raw: string | null): HeldRecord[] {
  try {
    const body: unknown = JSON.parse(raw ?? 'null')
    return isRecord(body) && Array.isArray(body.held) ? body.held.map(readRecord).filter((record) => record !== null) : []
  } catch {
    return []
  }
}

function recordOf({ message, tap, saved, only, author }: GateSubject, at: number): HeldRecord | null {
  if (only) return null
  if (saved) {
    const { content, meta } = saved()
    const plain = Object.fromEntries(Object.entries(isRecord(meta) ? meta : {})
      .flatMap(([key, value]) => (value === undefined || value === null ? [] : [[key, String(value)]])))
    const from = readAuthor(author)
    return { kind: 'card', chatId: String(message?.chatId ?? plain.chat_id ?? ''), messageId: messageIdOf(message?.messageId), at, content, meta: plain, ...(from && { author: from }) }
  }
  const row = message ?? tap
  if (!row || !CHAT_ID.test(row.chatId) || !messageIdOf(row.messageId)) return null
  const { chatId, messageId } = row
  return message ? { kind: 'message', chatId, messageId, at, ...(message.edit && { edit: true }) } : { kind: 'tap', chatId, messageId, at }
}

export type SessionGate = ReturnType<typeof sessionGate>

export function sessionGate(deps: {
  home: string
  assistantId: string | number
  read(path: string): string | null
  write(path: string, body: string): boolean
  now(): number
  log(line: string): void
  /** The owner's /new is not finished. */
  pending(): boolean
  settled(chatId: string, messageId: number): boolean
}) {
  const dir = agentStateDir(deps.home, deps.assistantId)
  const path = dir && joinDir(dir, FILE_NAME)
  let held: HeldInput[] = []

  const save = (): boolean => {
    const records = held.flatMap(({ record }) => (record ? [record] : []))
    return !!path && deps.write(path, JSON.stringify({ held: records }))
  }
  /** The held copy of the same row. One that is on its way out does not count,
   *  and neither does a claimed edit: the next one has other words. */
  const waiting = (row: HeldRecord | null): HeldInput | undefined => {
    if (!row || row.kind === 'card') return undefined
    const edit = row.kind === 'message' && row.edit === true
    return held.find(({ record, leaving, claimed }) => record !== null && !leaving && !(edit && claimed) &&
      record.kind === row.kind && record.chatId === row.chatId && record.messageId === row.messageId &&
      (record.kind === 'message' && record.edit === true) === edit)
  }
  const expired = ({ record }: HeldInput) => record !== null &&
    deps.now() - record.at > (record.kind === 'card' && record.meta.event_type === 'voice_task_dispatch' ? VOICE_TASK_KEEP_MS : KEEP_MS)

  return {
    /** Throws for a delivery that is refused rather than held. */
    ask(subject: GateSubject, again: () => unknown, { claimed = false } = {}): 'go' | 'settled' | 'held' {
      const { message, only } = subject
      // An edit is new words, whatever became of the old ones.
      if (message && !message.edit && deps.settled(message.chatId, message.messageId)) return 'settled'
      if (!deps.pending()) return 'go'
      if (only === 'now') throw new Error('a fresh session is starting')
      const record = recordOf(subject, deps.now())
      // One wait per row, however often the rails bring it. A copy no rail has
      // claimed goes by the latest words.
      const same = waiting(record)
      if (same) {
        if (!same.claimed) same.again = again
        return 'held'
      }
      held.push({ record, again, claimed, failures: 0, nextAtMs: 0 })
      if (record && !save()) deps.log('WARN /new: an input that waits for the fresh session could not be saved')
      return 'held'
    },

    held: (): readonly HeldInput[] => held,

    /** Does this message, or this edit of it, wait here already? */
    holds: (message: { chatId: string; messageId: number; edit?: boolean }): boolean =>
      waiting(recordOf({ message }, 0)) !== undefined,

    /** Take one out with `hand`. It stays in the file until it has gone, and
     *  stays held when that fails and it is worth another try. */
    async release(item: HeldInput, hand: () => unknown): Promise<void> {
      item.leaving = true
      try {
        await hand()
      } catch (err) {
        deps.log(`/new: a held input was not handed over: ${err}`)
        if (item.record) {
          item.failures++
          item.nextAtMs = deps.now() + Math.min(60_000, 1_000 * 2 ** item.failures)
          return
        }
      } finally {
        item.leaving = false
      }
      held = held.filter((other) => other !== item)
      if (item.record) save()
    },

    /** What is too old to be worth anything now. */
    dropExpired(): void {
      const old = held.filter(expired)
      if (old.length === 0) return
      held = held.filter((item) => !old.includes(item))
      save()
      deps.log(`/new: ${old.length} held input(s) dropped as too old`)
    },

    /** At each arm the file is what counts: another daemon may have handed over
     *  what this one held, and a notice about an earlier spell means nothing. */
    reload(): readonly HeldInput[] {
      held = parse(path ? deps.read(path) : null).map((record) => ({ record, claimed: false, failures: 0, nextAtMs: 0 }))
      return held
    },
  }
}
