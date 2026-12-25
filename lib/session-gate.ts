/**
 * THE GATE: the one question asked before anything reaches the session.
 *
 *   settled    the daemon dealt with this itself: nobody gets it
 *   starting   this session has let go of the channel for the fresh one the
 *              owner's /new asked for, which does not have it yet: nobody gets
 *              it, and whoever sent it is told so in one line
 *   go         hand it over
 *
 * THE LINE IS FOR WHAT WOULD BE LOST. After an accepted /new the session that
 * is there keeps everything it was sent and answers it (lib/reset-work.ts says
 * when it is done). Only then does it let go. From there until the fresh one
 * confirms, a message, a tap or a card answer waits in its chat, and the fresh
 * session reads it there: this gate never sees it. What comes only once is heard
 * by the old session's daemon (server.ts hearsBetween) and ends here. What asks
 * the running session to do less goes through all the time (OWNER_STOP): the
 * owner's Stop, and a mission they paused, set aside or closed.
 *
 * A person gets the line for something they did. What only happened by itself,
 * like a mission that ticked off a step, is a `notice`, and says nothing.
 *
 * A /new that is not decided yet, or will never run, starts nothing, so it
 * turns nothing away (server.ts ownerResetPending, waitsForReset).
 *
 * server.ts asks this in one function, deliverToSession, which everything that
 * goes to the session passes, once more where a tool call returns answers it
 * waited for (askAnswersResult), and where the daemon types into the session's
 * terminal (typeIntoSession).
 */

export const STARTING_LINE = 'Starting a fresh session. Send that again in a moment.'

type Row = { chatId: string; messageId: number }
interface Words {
  /** A message, or new words for one (`edit`): answered in its chat. */
  message: Row & { edit?: true }
  /** An answer on a card, by the card's own message: answered in its chat. */
  tap: Row
  /** Something said where no message holds it: answered there, by this. */
  asked: (line: string) => unknown
  /** `notice`: the daemon's own words, so there is nobody to answer. `stop`: OWNER_STOP, which is written only here. */
  only: 'notice' | 'stop'
}
type One<K extends keyof Words> = Pick<Words, K> & { [Other in Exclude<keyof Words, K>]?: undefined }

/** Whose words a delivery carries, which says where the line goes. Exactly one, always. */
export type GateSubject = One<'message'> | One<'tap'> | One<'asked'> | One<'only'>

/** The owner asks the running session to do less, never more. */
export const OWNER_STOP: One<'only'> = { only: 'stop' }

/** The cards that say so: a Stop on a call, and a mission that was paused, set aside or closed. */
const STOP_CARDS = ['stop_turn', 'mission_paused', 'mission_cleared']

/** Whose words a card with nobody to answer carries, read from the card itself, so nothing else can pass as a Stop. */
export function ownWords(meta: { event_type?: unknown }): One<'only'> {
  return STOP_CARDS.includes(String(meta.event_type)) ? OWNER_STOP : { only: 'notice' }
}

export function askGate(
  { message, tap, only }: GateSubject,
  now: { starting: boolean; settled(chatId: string, messageId: number): boolean },
): 'go' | 'settled' | 'starting' {
  // An edit is new words, whatever became of the old ones.
  const row = message?.edit ? undefined : message ?? tap
  if (row && now.settled(row.chatId, row.messageId)) return 'settled'
  return now.starting && only !== 'stop' ? 'starting' : 'go'
}
