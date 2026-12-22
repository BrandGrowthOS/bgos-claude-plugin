/**
 * THE GATE: the one question asked before anything reaches the session.
 *
 *   settled    the daemon dealt with this itself: nobody gets it
 *   starting   the owner's /new is not finished: nobody gets it, and whoever
 *              sent it is told so in one line
 *   go         hand it over
 *
 * THERE IS NO HOLD. While a fresh session starts, the old one is about to end
 * and the new one is not there yet, so nothing is given to either and nothing
 * is kept for later. The person sends it again. Only the owner's Stop goes
 * through: it asks the running session to do less, never more.
 *
 * server.ts asks this in one function, deliverToSession, which everything that
 * goes to the session passes, and once more where a tool call returns answers
 * it waited for (askAnswersResult).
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
  /** `notice`: the daemon's own words, so there is nobody to answer. `stop`: the owner's Stop. */
  only: 'notice' | 'stop'
}
type One<K extends keyof Words> = Pick<Words, K> & { [Other in Exclude<keyof Words, K>]?: undefined }

/** Whose words a delivery carries, which says where the line goes. Exactly one, always. */
export type GateSubject = One<'message'> | One<'tap'> | One<'asked'> | One<'only'>

export function askGate(
  { message, tap, only }: GateSubject,
  now: { starting: boolean; settled(chatId: string, messageId: number): boolean },
): 'go' | 'settled' | 'starting' {
  // An edit is new words, whatever became of the old ones.
  const row = message?.edit ? undefined : message ?? tap
  if (row && now.settled(row.chatId, row.messageId)) return 'settled'
  return now.starting && only !== 'stop' ? 'starting' : 'go'
}
