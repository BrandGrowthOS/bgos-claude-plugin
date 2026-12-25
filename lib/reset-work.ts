/**
 * HAS THE OLD SESSION FINISHED? After an accepted /new the session that is there keeps everything it was sent, and
 * answers it (lib/owner-reset.ts). Once the fresh one is up it lets go of the channel, but only when nothing is in its
 * hands any more. This is that question, and server.ts asks it once a second.
 *
 * The CLI's hooks say when a turn begins and ends. A card that was just handed over has not begun its turn yet, and one
 * may be queued behind the turn that just ended, so both get a few quiet seconds. Without hooks nobody says when a turn
 * ends, so a question with no answer is given longer. A goal that keeps working starts its next turn by itself, for
 * ever: it is let go between two turns, once a turn has ended after the last thing anybody sent.
 */

/** A turn begins within this of its card, and so does the next one after a turn. */
export const QUIET_SECONDS = 10
/** So long is waited for a session that shows no sign of what it was given. */
const SILENT_TIMES = 12
/**
 * The most the old session gets to finish, from the moment the fresh one is up. A turn can hang for good, and the
 * owner asked for a fresh session. What it still holds then is handed to the fresh one, or its sender is told.
 */
export const FINISH_SECONDS = 600

export interface SessionWork {
  /** The hooks report a turn, or a child agent of one, that runs. */
  turnLive: boolean
  /** The hooks speak for this session, so `turnLive` false means that no turn runs. */
  hooks: boolean
  /** A goal is armed: the end of a turn is the start of the next one. */
  looping: boolean
  /** Deliveries and tool calls under way, and threads that work. */
  operations: number
  /** Permission prompts the owner has not answered. */
  permissions: number
  /** Chats whose last message has no answer. */
  unanswered: number
  /** When the last card went to the session, and when it last did anything: a tool call, or a hook. */
  handedAt: number | null
  actedAt: number | null
  /** When its last turn ended, by the hooks. */
  turnEndedAt: number | null
}

export function stillWorking(work: SessionWork, now: number, quietSeconds: number = QUIET_SECONDS): boolean {
  if (work.operations > 0 || work.permissions > 0) return true
  if (work.looping && work.unanswered === 0 && work.turnEndedAt !== null && work.turnEndedAt > (work.handedAt ?? 0)) return false
  if (work.turnLive) return true
  const last = Math.max(work.handedAt ?? 0, work.actedAt ?? 0)
  if (last === 0) return false
  const unseen = (work.handedAt ?? 0) > (work.actedAt ?? 0)
  const open = unseen || (!work.hooks && work.unanswered > 0)
  return now - last < quietSeconds * 1_000 * (open ? SILENT_TIMES : 1)
}
