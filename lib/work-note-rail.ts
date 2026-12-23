/**
 * Which turns get the live work line, and the one turn the line is on
 * (5 Dec 2026).
 *
 * The owner's rule: background work the person did not ask for stays silent; asked
 * work shows the usual status. A turn is ASKED when its prompt provably carries
 * a person's message this daemon delivered, and only then does the narrator
 * (lib/work-notes.ts) speak for it. Everything else, a scheduler wake, a
 * proactive check in, a peer or a meeting turn, an email, a prompt the agent
 * started itself (a cron wake, /loop, a helper's task notification), opens no
 * line.
 *
 * The prompt must OPEN with the channel tag of the chat the message was
 * delivered in (tagRefuses), and it must carry the message. Two proofs of
 * that, either one:
 *   1. the delivered text matched (lib/turn-chat.ts matchDelivered, the same
 *      proof the hook intake binds the session on);
 *   2. a message too short to match by text (under DELIVERED_MIN_CHARS), named
 *      by the message id of the channel tag that OPENS the prompt, equal to
 *      the newest delivery this daemon made. Only the opening tag: a person's
 *      text is not escaped, so a tag later in the prompt is somebody's words
 *      (lib/mission-turn.mjs promptChatId has the same rule).
 * The last delivery alone is never proof: a cron wake runs with a person's
 * old message as the last thing delivered, and narrating it would be exactly
 * the background noise the owner ruled out.
 *
 * And a proof counts once, while fresh: a delivery opens at most one asked
 * turn, and none once it is older than TURN_CHAT_STALE_MS. A cron wake or any
 * prompt the agent wrote that repeats a person's ask carries that delivery's
 * text again; without this rule the person's chat would narrate work they never
 * asked for.
 *
 * And only in the agent's own one to one chat (`isOwnMainChat`): never in a
 * group, a channel, a shared chat or a meeting, whoever asked there.
 *
 * The turn also ends at the answer: when the reply tool posts to the turn's
 * chat, `replied` ends it the way Gobot's finalizeTurn does, so a held step or
 * a step taken after the answer never lands under it. And a held step is
 * dropped when the owner stopped the turn with Escape (interruptedSince), for
 * which Claude Code runs no Stop hook.
 *
 * Pure apart from the narrator and the clock it is handed: no I/O of its own.
 */

import { TURN_CHAT_STALE_MS, type TurnChatRecord } from './turn-chat.ts'
import { baseToolName, isShellTool } from './hook-events.ts'
import type { WorkNoteNarrator, WorkNoteTurn } from './work-notes.ts'

/** One attribute of the channel tag that OPENS the prompt, or null. */
function openingTagValue(prompt: unknown, name: 'chat_id' | 'message_id' | 'meeting_id' | 'sender_type'): string | null {
  if (typeof prompt !== 'string') return null
  const tag = /^\s*<channel\b[^>]*>/.exec(prompt)
  if (!tag) return null
  return new RegExp(`\\s${name}="([^"]*)"`).exec(tag[0])?.[1] ?? null
}

/**
 * Does the tag that opens the prompt fail to say this turn is that delivery's?
 * It has to name the delivery's chat. The text alone proves nothing here: the
 * same words can be delivered twice, once in the agent's own chat and once in a
 * group, and a prompt the agent started itself (a cron wake, a helper's task
 * notification) can hold the words of a message Claude Code put into a turn
 * that was already running, which no prompt ever used up. Every message this
 * daemon delivers opens its prompt with the tag; a self started one has none.
 */
function tagRefuses(prompt: unknown, delivery: TurnChatRecord): boolean {
  if (openingTagValue(prompt, 'meeting_id') !== null) return true
  const sender = openingTagValue(prompt, 'sender_type')
  if (sender !== null && sender !== 'user') return true
  return openingTagValue(prompt, 'chat_id') !== delivery.chatId
}

/**
 * The person's delivery this prompt carries, or null when the turn is not
 * asked work. `matched` is turnChat.matchDelivered(prompt); `latest` is the
 * newest delivery (turnChat.current right after beginTurn).
 */
export function askedDelivery(
  prompt: unknown,
  matched: TurnChatRecord | null,
  latest: TurnChatRecord | null,
): TurnChatRecord | null {
  let proven: TurnChatRecord | null = matched
  if (proven === null && latest !== null && latest.messageId !== null) {
    if (openingTagValue(prompt, 'message_id') === String(latest.messageId)) proven = latest
  }
  if (proven === null || proven.kind !== 'user' || tagRefuses(prompt, proven)) return null
  return /^\d+$/.test(proven.chatId) ? proven : null
}

/**
 * The one argument a step is told apart by: a shell tool's command (a test
 * run, an install, a build). Nothing else is read, and the command never
 * reaches the sentence.
 */
export function workNoteToolArgs(toolName: string, toolInput: unknown): string | null {
  if (!isShellTool(baseToolName(toolName))) return null
  const command = (toolInput as { command?: unknown } | null)?.command
  return typeof command === 'string' ? command : null
}

/** How the record starts that Claude Code writes when the owner stops a turn (Escape, or a refused permission). */
const INTERRUPT_TEXT = '[Request interrupted by user'

/**
 * Did the owner interrupt the main session after `sinceMs`? Read from the tail
 * of its transcript, because Claude Code runs no Stop hook for a turn stopped
 * with Escape. The record is a user record of its own whose text starts with
 * those words; the same words in a tool's result or a helper's record are not
 * it, and one with no time proves nothing.
 */
export function interruptedSince(tail: unknown, sinceMs: number): boolean {
  for (const line of String(tail ?? '').split('\n')) {
    if (!line.includes(INTERRUPT_TEXT)) continue
    let entry: { type?: unknown; isSidechain?: unknown; timestamp?: unknown; message?: { content?: unknown } | null } | null
    try {
      entry = JSON.parse(line)
    } catch {
      continue // The tail starts in the middle of a line.
    }
    if (entry?.type !== 'user' || entry.isSidechain === true) continue
    const content = entry.message?.content
    const said = Array.isArray(content) &&
      content.some((block) => block?.type === 'text' && typeof block.text === 'string' && block.text.startsWith(INTERRUPT_TEXT))
    if (said && typeof entry.timestamp === 'string' && Date.parse(entry.timestamp) > sinceMs) return true
  }
  return false
}

export interface WorkNoteRail {
  /**
   * A prompt began a turn; `delivery` is askedDelivery's answer. Ends the turn
   * before it. `promptAt` is when Claude Code submitted the prompt, epoch ms.
   */
  begin(delivery: TurnChatRecord | null, promptAt?: number): void
  /** A tool started (PreToolUse). */
  tool(toolName: unknown, toolInput: unknown): void
  /**
   * The reply tool is posting to `chatId`. When that is the turn's chat it is
   * the answer: the turn ends now (the hold is cancelled, the line cleared),
   * so no step lands under it. Resolves once the line is cleared.
   */
  replied(chatId: unknown): Promise<void>
  /** The turn ended (Stop, SessionEnd). Resolves once its line is cleared. */
  end(): Promise<void>
}

/** How many deliveries that opened a turn are remembered. Bounded: this is a daemon. */
export const OPENED_DELIVERIES_LIMIT = 256

export function createWorkNoteRail(options: {
  assistantId: number
  narrator: WorkNoteNarrator
  /** Injectable clock, epoch ms (the same clock the turn chat tracker is fed). */
  now?: () => number
  /**
   * Is this chat known to be the agent's own one to one chat? A group, a
   * channel, a shared chat, a meeting and a side thread answer false, and so
   * does a chat whose kind is not known: a note never goes out on a guess.
   */
  isOwnMainChat: (chatId: string) => boolean
  /**
   * Did the owner stop the running turn after `sinceMs` (interruptedSince)?
   * Asked once a turn at most, when a held first step is due.
   */
  wasInterrupted?: (sinceMs: number) => boolean
}): WorkNoteRail {
  const { assistantId, narrator, isOwnMainChat, wasInterrupted } = options
  const now = options.now ?? (() => Date.now())
  let turn: WorkNoteTurn | null = null
  // A delivery opens at most one asked turn: a cron wake, a
  // /loop or any prompt the agent started itself that repeats a person's ask
  // matches the same delivery again, and that work is background work. Keyed
  // by chat and message id; a delivery site without an id is remembered by
  // the record itself (the tracker hands back the same object for it).
  const opened = new Set<string>()
  const openedWithoutId = new WeakSet<TurnChatRecord>()

  const alreadyOpened = (delivery: TurnChatRecord): boolean =>
    delivery.messageId === null
      ? openedWithoutId.has(delivery)
      : opened.has(`${delivery.chatId}:${delivery.messageId}`)

  const remember = (delivery: TurnChatRecord): void => {
    if (delivery.messageId === null) {
      openedWithoutId.add(delivery)
      return
    }
    opened.add(`${delivery.chatId}:${delivery.messageId}`)
    // A Set iterates in insertion order: the oldest goes first.
    while (opened.size > OPENED_DELIVERIES_LIMIT) opened.delete(opened.values().next().value as string)
  }

  const end = (): Promise<void> => {
    const ending = turn
    turn = null
    return ending === null ? Promise.resolve() : narrator.endTurn(ending).catch(() => undefined)
  }

  return {
    begin(delivery, promptAt = now()) {
      void end()
      if (delivery === null || !Number.isInteger(assistantId) || assistantId <= 0) return
      // A person's message in a group or a meeting is a person's message too:
      // the chat decides, not only the sender.
      if (!isOwnMainChat(delivery.chatId)) return
      // Only while fresh: a person's ask older than the turn chat's own window
      // is not what this prompt is answering now.
      const age = now() - delivery.at
      if (!Number.isFinite(age) || age > TURN_CHAT_STALE_MS) return
      if (alreadyOpened(delivery)) return
      remember(delivery)
      turn = narrator.beginTurn(assistantId, Number(delivery.chatId), () => {
        try {
          return wasInterrupted?.(promptAt) ?? false
        } catch {
          return false // Not known: the step shows, as it did before this was asked.
        }
      })
    },
    replied(chatId) {
      if (turn === null || String(chatId ?? '').trim() !== String(turn.chatId)) return Promise.resolve()
      return end()
    },
    tool(toolName, toolInput) {
      if (turn === null) return
      const name = typeof toolName === 'string' ? toolName : ''
      void narrator.step(turn, name, workNoteToolArgs(name, toolInput)).catch(() => undefined)
    },
    end,
  }
}
