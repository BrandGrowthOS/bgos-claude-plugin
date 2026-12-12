/**
 * Which turns get the live work line, and the one turn the line is on
 * (statuscheck, KC 5 Dec 2026).
 *
 * KC's rule: background work the person did not ask for stays silent; asked
 * work shows the usual status. A turn is ASKED when its prompt provably carries
 * a person's message this daemon delivered, and only then does the narrator
 * (lib/work-notes.ts) speak for it. Everything else, a scheduler wake, a
 * proactive check in, a peer or a meeting turn, an email, a prompt the agent
 * started itself (a cron wake, /loop, a helper's task notification), opens no
 * line.
 *
 * Two proofs, either one:
 *   1. the delivered text matched (lib/turn-chat.ts matchDelivered, the same
 *      proof the hook intake binds the session on);
 *   2. a message too short to match by text (under DELIVERED_MIN_CHARS), named
 *      by the message id of the channel tag that OPENS the prompt, equal to
 *      the newest delivery this daemon made. Only the opening tag: a person's
 *      text is not escaped, so a tag later in the prompt is somebody's words
 *      (lib/mission-turn.mjs promptChatId has the same rule).
 * The last delivery alone is never proof: a cron wake runs with a person's
 * old message as the last thing delivered, and narrating it would be exactly
 * the background noise KC ruled out.
 *
 * And a proof counts once, while fresh (statusfix1, the review's F1): a
 * delivery opens at most one asked turn, and none once it is older than
 * TURN_CHAT_STALE_MS. A cron wake or any prompt the agent wrote that repeats
 * a person's ask carries that delivery's text again; without this rule the
 * person's chat would narrate work they never asked for.
 *
 * The turn also ends at the answer (the review's F2): when the reply tool
 * posts to the turn's chat, `replied` ends it the way Gobot's finalizeTurn
 * does, so a held step or a step taken after the answer never lands under it.
 *
 * Pure apart from the narrator and the clock it is handed: no I/O of its own.
 */

import { TURN_CHAT_STALE_MS, type TurnChatRecord } from './turn-chat.ts'
import { baseToolName, isShellTool } from './hook-events.ts'
import type { WorkNoteNarrator, WorkNoteTurn } from './work-notes.ts'

/** The opening channel tag's message id, or null. */
function openingTagMessageId(prompt: unknown): number | null {
  if (typeof prompt !== 'string') return null
  const tag = /^\s*<channel\b[^>]*>/.exec(prompt)
  if (!tag) return null
  const id = /\bmessage_id="(\d+)"/.exec(tag[0])
  return id ? Number(id[1]) : null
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
    const id = openingTagMessageId(prompt)
    if (id !== null && id === latest.messageId) proven = latest
  }
  if (proven === null || proven.kind !== 'user') return null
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

export interface WorkNoteRail {
  /** A prompt began a turn; `delivery` is askedDelivery's answer. Ends the turn before it. */
  begin(delivery: TurnChatRecord | null): void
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
}): WorkNoteRail {
  const { assistantId, narrator } = options
  const now = options.now ?? (() => Date.now())
  let turn: WorkNoteTurn | null = null
  // A delivery opens at most one asked turn (the review's F1): a cron wake, a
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
    begin(delivery) {
      void end()
      if (delivery === null || !Number.isInteger(assistantId) || assistantId <= 0) return
      // Only while fresh: a person's ask older than the turn chat's own window
      // is not what this prompt is answering now.
      const age = now() - delivery.at
      if (!Number.isFinite(age) || age > TURN_CHAT_STALE_MS) return
      if (alreadyOpened(delivery)) return
      remember(delivery)
      turn = narrator.beginTurn(assistantId, Number(delivery.chatId))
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
