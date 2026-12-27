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
 * @param {{ fireKey: unknown, question?: { chatId: string, basis: unknown, askedAt?: number } | null, chatId: string, tapAt: unknown,
 *   at: number, questionWindowMs: number }} tap
 *   `fireKey` the tap's ledger key; `question` the card's noted question (its owner message), if any; `chatId` the
 *   delivery's chat; `tapAt` when it was tapped (privateTapMoment), `at` when it was delivered; `questionWindowMs` the
 *   window of the earlier rule.
 * @returns {{ tapBasis: unknown, tapUntil: number, tapQuestion?: unknown, tapQuestionUntil?: number, tapAskedAt?: number } | null}
 *   For a card tap, also the basis the card's own question was noted with (`tapQuestion`, null for none) and the end
 *   of the earlier window from the tap (`tapQuestionUntil`): copied now, at the delivery, so an edit of the card or a
 *   full question list later cannot take it away (questionBasis). For an answer, when its question was asked
 *   (`tapAskedAt`).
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
  if (question && question.chatId === chatId) return { tapBasis: question.basis, tapUntil: from + questionWindowMs, tapAskedAt: question.askedAt }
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

/**
 * What a delivery keeps for newestOwnerTurn in the list of every delivery (private-turn.mjs `remember`). A tap: its
 * basis, its window end, what its card was noted with and when its question was asked. A line the owner just typed:
 * when it arrived. An edit of an earlier line is delivered with no fire key of its own and the OLD line's id, so it is
 * never a line just typed. Nothing for anything else.
 * @param {{ ownerTap?: boolean, tapBasis?: unknown, tapUntil?: number, tapQuestion?: unknown, tapQuestionUntil?: number,
 *   tapAskedAt?: number, emailBasis?: any, fireKey?: string, at?: number }} delivery
 */
export function tapCarried(delivery) {
  if (delivery?.ownerTap) {
    if (!delivery.tapBasis) return {}
    const { tapBasis, tapUntil, tapQuestion, tapQuestionUntil, tapAskedAt } = delivery
    return { tapBasis, tapUntil, tapQuestion, tapQuestionUntil, tapAskedAt }
  }
  const basis = delivery?.emailBasis
  return basis?.kind === 'owner_message' && delivery.fireKey === `owner:${basis.id}` ? { typedAt: delivery.at } : {}
}

/**
 * The entry whose owner message is the newest, by message id, never by arrival: an old question can be answered late,
 * and where the server still takes an older message of the owner's it takes a newer one too. Null for none.
 */
const newestMessage = (entries, messageOf) => entries.reduce((last, entry) =>
  (last && Number(messageOf(last).id) > Number(messageOf(entry).id) ? last : entry), null)

/**
 * The owner turn a turn opened by the owner's tap names for the vault and the browser, whether the CLI ran the later
 * ones as prompts of the turn or injected them with none. On the server (vault-owner-turn.ts) a card tap ends at
 * anything newer from the owner, and a message of the owner's never ends at the owner's own later lines and presses.
 * The order two of them were made in is not always known here (a tap waits for the poll, an answer for its group to
 * be complete), so this names what still counts where the order is in doubt:
 *  1. the newest line typed since the tap. Once its 30 minutes are over, a card tapped after it takes its place;
 *  2. the message behind an answer to a question card, inside the answer's short window: the answer that opened the
 *     turn, any answer while no card was tapped, or one whose question was asked after the last card tap, so it is
 *     surely newer than that tap. Of several, the newest message;
 *  3. the card tapped last, by when it was tapped, never by arrival. For a question asked now (questionBasis) it also
 *     carries the newest message any card of the turn was noted with, while that still counts.
 * An edit of an earlier line, and an answer with nothing noted, name nothing and change nothing. Anything else (a wake,
 * which may come from another chat, a line that is no reason, anyone else's) keeps the opener, so the turn's look-back
 * judges it as before and a later line never skips that check. A turn opened by a typed line keeps it.
 * @param {any} opener the entry the turn was opened with
 * @param {any[]} deliveries every delivery, oldest first, each with what tapCarried kept
 * @param {number} at now
 */
export function newestOwnerTurn(opener, deliveries, at) {
  if (!opener?.ownerTap) return opener
  const isCard = (entry) => entry.tapBasis?.kind === 'owner_tap'
  const cards = isCard(opener) ? [opener] : []
  const answers = isCard(opener) ? [] : [opener]
  let line = null
  for (const entry of deliveries) {
    if (!(entry.seq > opener.seq)) continue
    if (entry.actingUserId !== opener.actingUserId || entry.chatId !== opener.chatId) return opener
    if (entry.ownerTap) (isCard(entry) ? cards : answers).push(entry)
    else if (Number.isFinite(entry.typedAt)) line = entry
    else if (entry.emailBasis?.kind !== 'owner_message') return opener
  }
  const card = cards.reduce((last, entry) => (last && last.tapUntil > entry.tapUntil ? last : entry), null)
  const tappedAt = card ? card.tapUntil - OWNER_TAP_WINDOW_MS : -Infinity
  if (line && !(tappedAt > line.typedAt && at > line.typedAt + OWNER_TAP_WINDOW_MS)) return line
  const answer = newestMessage(answers.filter((entry) => entry.tapBasis && at <= entry.tapUntil &&
    (entry === opener || !card || entry.tapAskedAt > tappedAt)), (entry) => entry.tapBasis)
  if (answer || !card) return answer ?? opener
  const noted = newestMessage(cards.filter((entry) => liveTapQuestion(entry, at)), (entry) => entry.tapQuestion)
  return !noted || noted === card ? card : { ...card, tapQuestion: noted.tapQuestion, tapQuestionUntil: noted.tapQuestionUntil }
}
