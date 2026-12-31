/**
 * A thread hands the owner's request to the main chat.
 *
 * A thread runs as a restricted copy of the agent (lib/thread-lane-args.ts: no
 * MCP server, --restricted), and the main session never sees its messages, so
 * what the owner asked for there was never done. Now the lane answers one fixed
 * line when it cannot do what the message asks (THREAD_HANDOFF_INSTRUCTION),
 * and the lane manager (lib/thread-lanes.ts) calls handOff here.
 *
 * WHAT GOES OVER is the owner's own message, word for word, behind one framing
 * line with the thread and the message id. Never the lane's words, never the
 * line the thread hangs on, and never a message the server's payload gives to
 * anybody else (threadSender). The server hands the owner's daemon the threads
 * of the agent's signed in owner alone and stamps a share recipient's for their
 * own lane, so a turn that names nobody is the owner's.
 *
 * EXACTLY ONCE. A write to the session and a write to disk cannot be one step,
 * so a file (the ledger) holds each message before its card goes out, with the
 * session and the Claude process it went to, and that session's own transcript
 * settles what a restart left open (settleNow):
 *   - a prompt of the session holds the card: delivered, never sent again;
 *   - the same Claude process still queues it: it will read it, so wait;
 *   - the process that queued it is gone, or nothing holds it: sent again;
 *   - no transcript can be read: never sent twice on a guess, and the owner is
 *     told it may be missing.
 *
 * The main session answers into the thread with thread_reply (replyInThread).
 * Erasable TypeScript only.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { ownerLaneVerdict } from './lane-core.mjs'
import { clipThreadText, isFinalReply } from './thread-lane-args.ts'
import type { ThreadTurnInput } from './thread-lanes.ts'
import type { CardArrival } from './thread-transcript.ts'

/** Beside the lane state files; the dot in its name keeps it out of their sweep (`<root>.json`). */
export const THREAD_HANDOFF_LEDGER_FILE = 'handoff-ledger.v1.json'
/** How many finished messages the ledger remembers. An unfinished one is never dropped. */
const LEDGER_MAX = 500
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/

/**
 * `sent`: the main session has it. `unsure`: a restart left no proof either
 * way. `later`: the main session takes nothing now, the next reconnect sends
 * it. `refused`: not the owner's own message. `failed`: it could not be
 * written down first, so it did not go out.
 */
export type ThreadHandoffOutcome = 'sent' | 'unsure' | 'later' | 'refused' | 'failed'

export interface ThreadHandoffCard {
  content: string
  /** Every value a string: Claude Code silently drops a card with any other. */
  meta: Record<string, string>
}

export interface ThreadHandoffDeps {
  ownerUserId: string
  assistantId: string
  /** The owner's own chat with this agent, never one known to be somebody else's. */
  isOwnerChat(chatId: string): boolean
  /** The main session's id, null while unproven. */
  mainSession(): string | null
  /** The main session's process, so a restarted one reads as another; null when unknown. */
  claudeProcess(): string | null
  /** Whether that session took the card with this mark (lib/thread-transcript.ts cardInTranscript). */
  arrival(sessionId: string, mark: string): Promise<CardArrival>
  /** Give the card to the main session; rejects when it did not go out. */
  deliver(card: ThreadHandoffCard): Promise<unknown>
  post(path: string, body: Record<string, unknown>): Promise<unknown>
  ledgerPath: string
  log(msg: string): void
}

interface Entry {
  chatId: string
  rootId: string
  replyId: string
  /** The owner's words, dropped once the entry is finished. */
  text: string
  session: string | null
  claude: string | null
  /** `sending`: on its way. `sent`: written to the session. `read` and `unsure` are final. */
  state: 'sending' | 'sent' | 'read' | 'unsure'
  /** The thread was told. */
  told: boolean
}

type Named = Pick<Entry, 'rootId' | 'replyId'>
const same = (a: Named, b: Named) => a.rootId === b.rootId && a.replyId === b.replyId
const finished = (e: Entry) => e.told && (e.state === 'read' || e.state === 'unsure')
const id = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '')

/** The card's first words: what its session's transcript is searched for. No character of it is ever escaped. */
export function threadHandoffMark(turn: Named): string {
  return `[Thread hand off ${turn.rootId}/${turn.replyId}:`
}

/** Who a thread_turn frame or a pending row says sent it: a user id, words that are nobody's id, or undefined when it names no one. */
export function threadSender(payload: unknown): string | undefined {
  const p = (payload ?? {}) as Record<string, unknown>
  if (!ownerLaneVerdict(p).deliver) return "(a person's lane)"
  if (p.agentOrigin ?? p.agent_origin) return '(an agent)'
  const type = id(p.senderType ?? p.sender_type).toLowerCase()
  if (type !== '' && type !== 'user') return '(not a person)'
  const named = new Set([p.senderUserId, p.sender_user_id, p.actorUserId].map(id).filter(Boolean))
  return named.size === 0 ? undefined : [...named].join(' and ')
}

/** The lane's answer is the hand off line: its first line, whatever follows it. */
export function isThreadHandoff(answer: string): boolean {
  return /^[\s*_"'`]*sent to the main chat[*_"'`]*[ \t]*(?:$|[.:!\r\n])/i.test(answer)
}

export class ThreadHandoff {
  private readonly deps: ThreadHandoffDeps
  /** Hand offs under way in this process, so a second try joins the first. */
  private readonly live = new Map<string, Promise<ThreadHandoffOutcome>>()

  constructor(deps: ThreadHandoffDeps) {
    this.deps = deps
  }

  /** Give the main session this thread message, once however often it is asked. Never rejects. */
  async handOff(turn: ThreadTurnInput): Promise<ThreadHandoffOutcome> {
    const which = `thread ${turn.rootId} message ${turn.replyId || '(no id)'}`
    const refusal = this.refusal(turn)
    if (refusal !== null) {
      this.deps.log(`threads: ${which} was not handed to the main chat (${refusal})`)
      return 'refused'
    }
    try {
      const entries = this.read()
      const known = entries.some((e) => same(e, turn))
      if (!known) {
        const { chatId, rootId, replyId, text } = turn
        // On disk before anything goes out, or it does not go out.
        this.write([...entries, { chatId, rootId, replyId, text, ...this.target(), state: 'sending', told: false }])
      }
      return await this.settle(turn, !known)
    } catch (err) {
      this.deps.log(`threads: ${which} could not be written down, so it was not handed to the main chat (${errorName(err)})`)
      return 'failed'
    }
  }

  /** The message was handed over and its thread does not say so yet. */
  owes(turn: Named): boolean {
    return this.entry(turn)?.told === false
  }

  /** The thread now says what became of the message. */
  told(turn: Named): void {
    this.patch(turn, { told: true })
  }

  /**
   * A turn as the server hands it, without what was handed over before. A
   * reconnect's row joins every message the thread has not answered into one
   * text under the newest id, so a request whose "Sent" line was lost comes
   * back inside the next one. `owed`: those messages, whose line the thread
   * still owes. `rest`: what is left to run, null when that is nothing.
   */
  split(turn: ThreadTurnInput): { owed: ThreadTurnInput[]; rest: ThreadTurnInput | null } {
    let entries: Entry[] = []
    try {
      entries = this.read().filter((e) => e.chatId === turn.chatId && e.rootId === turn.rootId)
    } catch (err) {
      this.deps.log(`threads: the hand off ledger could not be read (${errorName(err)})`)
    }
    const owed: ThreadTurnInput[] = []
    let text = `\n\n${turn.text}`
    for (const e of entries) {
      if (e.told || same(e, turn)) continue
      // Only with more words after it: the newest message is never cut away.
      const at = text.indexOf(`\n\n${e.text}\n\n`)
      if (at < 0) continue
      owed.push({ ...turn, replyId: e.replyId, text: e.text })
      text = text.slice(0, at) + text.slice(at + 2 + e.text.length)
    }
    const self = entries.find((e) => same(e, turn))
    if (self && !self.told) owed.push({ ...turn, text: self.text })
    return { owed, rest: self ? null : { ...turn, text: text.slice(2) } }
  }

  /** After a restart or a reconnect: finish every hand off that is not proven yet. */
  async resume(): Promise<void> {
    let open: Entry[] = []
    try {
      open = this.read().filter((e) => e.state === 'sending' || e.state === 'sent')
    } catch (err) {
      this.deps.log(`threads: the hand off ledger could not be read (${errorName(err)})`)
    }
    await Promise.all(open.map((e) => this.settle(e, false)))
  }

  /** thread_reply: the main session's words into a thread of the owner's own chat. Throws with a sentence for the model. */
  async replyInThread(args: Record<string, unknown>): Promise<{ ok: true; final: boolean }> {
    const chatId = id(args.chat_id)
    const rootId = id(args.thread_root_id)
    const text = typeof args.text === 'string' ? args.text : ''
    if (!ID_RE.test(chatId) || !ID_RE.test(rootId) || text.trim() === '') {
      throw new Error("thread_reply needs the card's chat_id and thread_root_id, and text.")
    }
    if (!this.deps.isOwnerChat(chatId)) throw new Error("thread_reply writes only in a thread of the owner's own chat.")
    const final = typeof args.final === 'boolean' ? args.final : isFinalReply(text)
    try {
      await this.deps.post('integrations/threads/reply', { chatId, rootId, text: clipThreadText(text), final })
    } catch (err) {
      if ((err as { status?: unknown } | null)?.status === 409) throw new Error('That thread is closed, so the reply was not kept. Tell the owner in the main chat instead.')
      throw err
    }
    return { ok: true, final }
  }

  private refusal(turn: ThreadTurnInput): string | null {
    if (turn.mode === 'summary') return 'a summary asks for nothing'
    if (!ID_RE.test(turn.rootId) || !ID_RE.test(turn.replyId)) return 'it has no message id'
    if (turn.text.trim() === '') return 'it is empty'
    if (this.deps.ownerUserId === '' || (turn.sender !== undefined && turn.sender !== this.deps.ownerUserId)) return "it is not the owner's"
    if (!this.deps.isOwnerChat(turn.chatId)) return "it is not in the owner's own chat"
    return null
  }

  private settle(turn: Named, fresh: boolean): Promise<ThreadHandoffOutcome> {
    const key = `${turn.rootId}/${turn.replyId}`
    const under = this.live.get(key)
    if (under) return under
    const run = this.settleNow(turn, fresh)
      .catch((err): ThreadHandoffOutcome => {
        this.deps.log(`threads: thread ${turn.rootId} message ${turn.replyId} did not reach the main chat yet (${errorName(err)})`)
        return 'later'
      })
      .finally(() => this.live.delete(key))
    this.live.set(key, run)
    return run
  }

  private async settleNow(turn: Named, fresh: boolean): Promise<ThreadHandoffOutcome> {
    const entry = this.entry(turn)
    if (!entry) throw new Error('the ledger lost it')
    if (entry.state === 'unsure') return 'unsure'
    if (entry.state === 'read') return 'sent'
    if (!fresh) {
      const arrival = await this.arrived(entry)
      if (arrival === 'read') {
        this.patch(turn, { state: 'read' })
        return 'sent'
      }
      // Unless the process it was written to is known to be gone, that one reads it when it gets there.
      const now = this.deps.claudeProcess()
      const gone = entry.claude !== null && now !== null && entry.claude !== now
      if (!gone && (arrival === 'queued' || entry.state === 'sent')) return 'sent'
      if (arrival === 'unknown') {
        this.patch(turn, { state: entry.state === 'sent' ? 'read' : 'unsure' })
        return entry.state === 'sent' ? 'sent' : 'unsure'
      }
      this.write(this.read().map((e) => (same(e, turn) ? { ...e, ...this.target(), state: 'sending' as const } : e)))
    }
    await this.deps.deliver(this.card(entry))
    this.patch(turn, { state: 'sent' })
    this.deps.log(`threads: thread ${turn.rootId} message ${turn.replyId} was handed to the main chat`)
    return 'sent'
  }

  /** What the session it went to says, and the one that runs now (a /clear can change it while the card is out). */
  private async arrived(entry: Entry): Promise<CardArrival> {
    const sessions = new Set([entry.session, this.deps.mainSession()].filter((s): s is string => s !== null))
    const found: CardArrival[] = []
    for (const session of sessions) found.push(await this.deps.arrival(session, threadHandoffMark(entry)))
    // The session it went to is the one that can prove it is missing.
    if (entry.session === null) found.push('unknown')
    return (['read', 'queued', 'unknown'] as const).find((a) => found.includes(a)) ?? 'none'
  }

  private target(): Pick<Entry, 'session' | 'claude'> {
    return { session: this.deps.mainSession(), claude: this.deps.claudeProcess() }
  }

  private card(entry: Entry): ThreadHandoffCard {
    return {
      content:
        `${threadHandoffMark(entry)} your owner wrote the message below in a thread of this chat, and the thread cannot do it. ` +
        'Do it here. Then say in that thread what came of it, or why it could not be done, ' +
        `with thread_reply (chat_id "${entry.chatId}", thread_root_id "${entry.rootId}"), not with reply.]\n\n${entry.text}`,
      meta: {
        chat_id: entry.chatId,
        message_id: entry.replyId,
        user: 'User',
        user_id: this.deps.ownerUserId,
        assistant_id: this.deps.assistantId,
        ts: new Date().toISOString(),
        transport: 'thread',
        event_type: 'thread_handoff',
        thread_root_id: entry.rootId,
      },
    }
  }

  private entry(turn: Named): Entry | undefined {
    try {
      return this.read().find((e) => same(e, turn))
    } catch {
      return undefined
    }
  }

  /** A change that may be lost: what it says is found again in the transcript, or said again in the thread. */
  private patch(turn: Named, change: Partial<Entry>): void {
    try {
      const entries = this.read()
      if (entries.some((e) => same(e, turn))) this.write(entries.map((e) => (same(e, turn) ? { ...e, ...change } : e)))
    } catch (err) {
      this.deps.log(`threads: the hand off ledger could not be saved (${errorName(err)})`)
    }
  }

  /** Read every time: another daemon of this agent may have held the channel meanwhile. */
  private read(): Entry[] {
    let raw: string
    try {
      raw = readFileSync(this.deps.ledgerPath, 'utf8')
    } catch (err) {
      if ((err as { code?: unknown }).code === 'ENOENT') return []
      throw err
    }
    return (JSON.parse(raw) as { messages: Entry[] }).messages
  }

  private write(entries: Entry[]): void {
    let over = entries.length - LEDGER_MAX
    const kept = entries
      .filter((e) => !(finished(e) && over-- > 0))
      .map((e) => (finished(e) ? { ...e, text: '' } : e))
    mkdirSync(dirname(this.deps.ledgerPath), { recursive: true })
    // Renamed over the old one, so a crash while writing never leaves half a ledger.
    const temporary = `${this.deps.ledgerPath}.tmp`
    writeFileSync(temporary, `${JSON.stringify({ messages: kept })}\n`, { mode: 0o600 })
    renameSync(temporary, this.deps.ledgerPath)
  }
}

/** An error's kind for this machine's log. */
function errorName(err: unknown): string {
  return String((err as { code?: unknown } | null)?.code ?? (err instanceof Error ? err.name : 'error'))
}
