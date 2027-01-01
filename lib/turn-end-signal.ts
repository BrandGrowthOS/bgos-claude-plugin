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
 */
export function turnEndBody(
  chatId: string | number | null | undefined,
  keepCard: boolean,
): { turnEndedChatId: number } | null {
  if (keepCard) return null
  if (chatId === null || chatId === undefined || chatId === '') return null
  const id = Number(chatId)
  if (!Number.isInteger(id) || id <= 0) return null
  return { turnEndedChatId: id }
}
