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
 * @returns {{ tapBasis: unknown, tapUntil: number } | null}
 */
export function ownerTapBasis({ fireKey, question, chatId, tapAt, at, questionWindowMs }) {
  const from = Math.min(Number.isFinite(tapAt) ? tapAt : at, at)
  const card = typeof fireKey === 'string' ? CARD_FIRE.exec(fireKey) : null
  if (card) return { tapBasis: Object.freeze({ kind: 'owner_tap', id: card[1] }), tapUntil: from + OWNER_TAP_WINDOW_MS }
  if (question && question.chatId === chatId) return { tapBasis: question.basis, tapUntil: from + questionWindowMs }
  return null
}
