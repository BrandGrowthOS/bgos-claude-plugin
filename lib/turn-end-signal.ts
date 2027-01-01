/**
 * The turn end HOAI is told at every Stop (lane workingstuck1).
 *
 * HOAI derives the agent's live status from the rows arriving: a reply ends a
 * turn, and so does the turn's tool card settling. A turn that ended with only
 * a reaction, or with no output at all, wrote neither, so the agent read
 * "working" until the next message. finishHookTurn now sends this body on the
 * status route at every Stop: the server ends the turn in that chat only when
 * it is a chat of this agent, and leaves a status the person owns (a question
 * waiting) alone. An older server strips the unknown field and answers as
 * before, so the call is safe on every backend.
 *
 * Null (send nothing) when:
 *  - a card is kept for a child agent still working (`keepCard`): the agent is
 *    still working, and its card settling later ends the turn;
 *  - the turn is not attributed to a chat: a guess would end the wrong one;
 *  - the id is not a positive whole number (the server would refuse it).
 *
 * `lastMessageAgeMs` is how long ago this host got the last message from that
 * chat that the turn took, one folded into the running turn included
 * (`turnLastMessageAgeMs`). Without it the server cannot tell this turn's end
 * from the late end of an earlier one: after "On it" and a second message
 * folded into the same turn, an end with no age reads as late and the agent
 * stays "working". It is a length, so a host clock that is off does not
 * matter. Left out when unknown or not a length of time; the server then falls
 * back to its timeout.
 */
export function turnEndBody(
  chatId: string | number | null | undefined,
  keepCard: boolean,
  lastMessageAgeMs?: number | null,
): { turnEndedChatId: number; turnLastMessageAgeMs?: number } | null {
  if (keepCard) return null
  if (chatId === null || chatId === undefined || chatId === '') return null
  const id = Number(chatId)
  if (!Number.isInteger(id) || id <= 0) return null
  if (typeof lastMessageAgeMs !== 'number' || !Number.isFinite(lastMessageAgeMs) || lastMessageAgeMs < 0) {
    return { turnEndedChatId: id }
  }
  return { turnEndedChatId: id, turnLastMessageAgeMs: Math.round(lastMessageAgeMs) }
}
