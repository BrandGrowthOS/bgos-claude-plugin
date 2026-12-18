// The basis an owner's own button tap names, for the vault and the browser (never for email).
//
// A tap writes no message row: the server stamps the card. So a tap names THE CARD, { kind: 'owner_tap', id: <card
// message id> }, and the server judges that card row: the owner pressed it signed in as a person, it is this agent's
// own message in the owner's own main chat with it, the option pressed is one the card offers, and nothing newer from
// the owner replaced it. The window is a typed line's: 30 minutes, counted from the tap.
//
// Only an ordinary button tap (`tap:<message id>`, privateTapFireKey) names its card. An answer to a question card
// (`ask:<ask id>`) names no card id here, so it keeps the earlier rule: the owner's message the card was posted in,
// for the earlier window.

/** How long the owner's tap names its card: a typed line's window (the server's OWNER_TURN_MINUTES). */
export const OWNER_TAP_WINDOW_MS = 30 * 60_000

const CARD_FIRE = /^tap:([1-9][0-9]{0,14})$/

/**
 * The basis and window end an owner's tap delivery carries, or null for none.
 * @param {{ fireKey: unknown, question?: { chatId: string, basis: unknown } | null, chatId: string, tapAt: unknown,
 *   at: number, questionWindowMs: number }} tap
 *   `fireKey` the tap's ledger key; `question` the card's noted question (its owner message), if any; `chatId` the
 *   delivery's chat; `tapAt` when it was tapped (privateTapMoment), `at` when it was delivered; `questionWindowMs` the
 *   window of the earlier rule.
 * @returns {{ tapBasis: unknown, tapUntil: number, tapQuestion?: unknown, tapQuestionUntil?: number } | null}
 *   For a card tap, also the basis the card's own question was noted with (`tapQuestion`, null for none) and the end
 *   of the earlier window from the tap (`tapQuestionUntil`): copied now, at the delivery, so an edit of the card or a
 *   full question list later cannot take it away (questionBasis).
 */
export function ownerTapBasis({ fireKey, question, chatId, tapAt, at, questionWindowMs }) {
  const from = Math.min(Number.isFinite(tapAt) ? tapAt : at, at)
  const card = typeof fireKey === 'string' ? CARD_FIRE.exec(fireKey) : null
  if (card) {
    return {
      tapBasis: Object.freeze({ kind: 'owner_tap', id: card[1] }),
      tapUntil: from + OWNER_TAP_WINDOW_MS,
      tapQuestion: question && question.chatId === chatId ? question.basis : null,
      tapQuestionUntil: from + questionWindowMs,
    }
  }
  if (question && question.chatId === chatId) return { tapBasis: question.basis, tapUntil: from + questionWindowMs }
  return null
}

/**
 * The tapped card's question basis while it still counts, judged when the turn is read (current(), which server.ts
 * calls for a question before any await): the earlier window from the tap, as a tap turn named before a tap named its
 * own card. Null when the entry is no tap, the card had no question noted, or the window ended.
 * @param {{ ownerTap?: boolean, tapQuestion?: unknown, tapQuestionUntil?: number } | null | undefined} entry
 * @param {number} at now
 */
export function liveTapQuestion(entry, at) {
  if (!entry?.ownerTap || !Number.isFinite(entry.tapQuestionUntil) || at > entry.tapQuestionUntil) return null
  return entry.tapQuestion ?? null
}

/**
 * The basis a question posted in this turn is noted with (noteQuestion), so the owner's later answer to it names the
 * owner message as before. In a tap turn that is the basis the TAPPED card's own question was noted with, copied at
 * the tap and kept only inside the earlier window (liveTapQuestion, read with the turn): exactly what the tap turn
 * itself named before a tap named its own card.
 * @param {{ basis?: { kind?: string } | null, tapQuestion?: unknown } | null | undefined} turn the turn current()
 *   answered when the question was asked
 */
export function questionBasis(turn) {
  const basis = turn?.basis
  if (basis?.kind !== 'owner_tap') return basis ?? null
  return turn.tapQuestion ?? null
}
