import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { privateContextPath, readPrivateJson } from '../lib/private-turn.mjs'
import { OWNER_TAP_WINDOW_MS as TAP_WINDOW_MS, liveTapQuestion, newestOwnerTurn, ownerTapBasis, questionBasis, tapCarried } from '../lib/tap-basis.mjs'
import {
  AGENT, OWN_CHAT, OWNER, admitCall, agentHost, ownerFrame, questionPosted, wakeFrame, type Host,
} from './helpers/private-turn-host.ts'

/**
 * The owner's own button tap names its card (`owner_tap`), so the server judges the card row: the owner pressed it
 * signed in as a person, on this agent's own card in the owner's own main chat, an option the card offers, nothing newer from
 * the owner since. Before, a tap named the owner's older message behind the card for 90 seconds, and nothing when the card was
 * posted in any other turn, so the vault and the browser refused the agent after a tap.
 */

const published = (host: Host) => readPrivateJson(privateContextPath(host.root, AGENT)).context
const yes = { buttons: [{ label: 'Yes', value: 'yes' }] }
const tapOf = (card: number) => ({ kind: 'owner_tap', id: String(card) })

/** The basis on both hops, without the window end it carries (checked, never sent). */
async function bothHops(host: Host) {
  const context = published(host)
  const call = await admitCall(host, 'vault_fill_prepare')
  assert.ok('privateCall' in call, 'the tap turn is admitted as the owner\'s')
  const admitted = (call.privateCall as { basis: any }).basis
  assert.equal(admitted?.until, context.basis?.until, 'the same window end on both hops')
  const strip = (basis: any) => {
    if (!basis || typeof basis !== 'object' || !('until' in basis)) return basis
    const { until: _until, ...rest } = basis
    return rest
  }
  return { signed: strip(context.basis), vault: strip(admitted), until: context.basis?.until }
}

/** The owner taps Yes on a card this daemon posted in `opening`'s turn, on a host whose tracker clock the test can stop. */
async function ownerTaps(t: TestContext, opening: 'owner' | 'wake', opts: { humanPrincipal?: unknown } = {}) {
  let stopped: number | null = null
  const real = Date.now.bind(Date)
  const clock = t.mock.method(Date, 'now', () => stopped ?? real())
  const host = agentHost(t)
  clock.mock.restore()
  host.submit(host.card(opening === 'owner' ? ownerFrame('Open my account') : wakeFrame(OWN_CHAT, randomInt(1, 1_000_000))))
  const post = await admitCall(host, 'reply', yes)
  assert.ok('questionTurn' in post)
  const card = randomInt(1_000_000, 2_000_000)
  questionPosted(host, post.questionTurn, 'reply', card)
  host.stop()
  const tappedAt = Date.now()
  host.submit(host.laneTap({
    lane: 'poll', tapperUserId: OWNER, messageId: card, text: 'Yes', answeredAt: new Date(tappedAt).toISOString(), receivedAt: tappedAt,
    ...('humanPrincipal' in opts ? { humanPrincipal: opts.humanPrincipal } : {}),
  }))
  return { host, card, tappedAt, at(ms: number) { stopped = tappedAt + ms } }
}

test('the tap window is the typed line\'s: 30 minutes', async () => {
  const { OWNER_TAP_WINDOW_MS } = await import('../lib/tap-basis.mjs')
  assert.equal(OWNER_TAP_WINDOW_MS, 30 * 60_000)
})

test('RED ON MAIN: the owner\'s tap names its own card on every hop, with the 30 minute window from the tap', async t => {
  const { host, card, tappedAt, at } = await ownerTaps(t, 'owner')
  at(1000)
  const hops = await bothHops(host)
  assert.deepEqual({ signed: hops.signed, vault: hops.vault }, { signed: tapOf(card), vault: tapOf(card) })
  assert.equal(hops.until, tappedAt + 30 * 60_000)
})

test('RED ON MAIN: ten minutes after the tap it still names the card (it named nothing past 90 seconds)', async t => {
  const { host, card, at } = await ownerTaps(t, 'owner')
  at(10 * 60_000)
  const hops = await bothHops(host)
  assert.deepEqual({ signed: hops.signed, vault: hops.vault }, { signed: tapOf(card), vault: tapOf(card) })
})

test('RED ON MAIN: a card posted in a wake turn (no owner message behind it) still names the card on a tap', async t => {
  const { host, card, at } = await ownerTaps(t, 'wake')
  at(1000)
  const hops = await bothHops(host)
  assert.deepEqual({ signed: hops.signed, vault: hops.vault }, { signed: tapOf(card), vault: tapOf(card) })
})

test('a tap made with a machine credential opens no turn and names nothing', async t => {
  const { host } = await ownerTaps(t, 'owner', { humanPrincipal: false })
  assert.notEqual(host.browser(), 'owner')
  const call = await admitCall(host, 'vault_fill_prepare')
  assert.ok('refused' in call, 'no private turn: the vault is refused before any request')
})

// The basis a question asked in a tap turn is noted with (lib/tap-basis.mjs), on its own: the owner message behind the
// tapped card, copied at the tap, only from the same chat and only while the earlier window from the tap runs.
test('a question in a tap turn takes the tapped card\'s own basis, only in its chat and inside the window', () => {
  const message = { kind: 'owner_message', id: '501' }
  const tappedAt = 1_000_000
  const window = 90_000
  const tap = (chatId: string, question: { chatId: string, basis: unknown } | null = { chatId: '7', basis: message }) =>
    ownerTapBasis({ fireKey: 'tap:900', question, chatId, tapAt: tappedAt, at: tappedAt + 5, questionWindowMs: window })
  const own = tap('7')!
  assert.deepEqual(own.tapBasis, { kind: 'owner_tap', id: '900' })
  assert.equal(own.tapUntil, tappedAt + TAP_WINDOW_MS)
  assert.deepEqual(own.tapQuestion, message)
  assert.equal(own.tapQuestionUntil, tappedAt + window)
  // The card noted in another chat is not this turn's card; a card noted with nothing gives nothing.
  assert.equal(tap('8')!.tapQuestion, null)
  assert.equal(tap('7', null)!.tapQuestion, null)
  // Judged when the turn is read: inside the earlier window from the tap, never after it.
  const entry = { ownerTap: true, ...own }
  assert.deepEqual(liveTapQuestion(entry, tappedAt + 60_000), message)
  assert.deepEqual(liveTapQuestion(entry, tappedAt + window), message)
  assert.equal(liveTapQuestion(entry, tappedAt + window + 1), null)
  assert.equal(liveTapQuestion({ ...entry, ownerTap: false }, tappedAt), null)
  assert.equal(liveTapQuestion({ ...entry, tapQuestionUntil: undefined }, tappedAt), null)
  // A tap turn notes what was read with it; any other turn keeps its own basis, as before.
  const tapTurn = { chatId: '7', basis: { kind: 'owner_tap', id: '900', until: own.tapUntil } }
  assert.deepEqual(questionBasis({ ...tapTurn, tapQuestion: message }), message)
  assert.equal(questionBasis({ ...tapTurn, tapQuestion: null }), null)
  assert.equal(questionBasis(tapTurn), null)
  assert.deepEqual(questionBasis({ chatId: '7', basis: message, tapQuestion: { kind: 'owner_message', id: '1' } }), message)
  assert.equal(questionBasis({ chatId: '7', basis: null }), null)
  assert.equal(questionBasis(null), null)
})

// One chat of the owner's: `s` is the second something happened, and the order of the list is the order it arrived in.
const owner = 'user_owner900'
const entry = (seq: number, rest: object): any => ({ seq, actingUserId: owner, chatId: '7', ownerTap: false, ...rest })
const tapped = (seq: number, id: string, s: number) =>
  entry(seq, { ownerTap: true, tapBasis: { kind: 'owner_tap', id }, tapUntil: s * 1000 + TAP_WINDOW_MS })
const typed = (seq: number, id: string, s: number) => entry(seq, { emailBasis: { kind: 'owner_message', id }, typedAt: s * 1000 })
/** An answer to a question card: the message it was noted with (or null) when the question was asked, live for 90 s. */
const answered = (seq: number, id: string | null, s = 0, asked = 0) => entry(seq, {
  ownerTap: true, ...(id ? { tapBasis: { kind: 'owner_message', id }, tapUntil: (s + 90) * 1000, tapAskedAt: asked * 1000 } : {}),
})
/** What the turn names at second `s`. */
const names = (opener: any, later: any[], s = 60) => newestOwnerTurn(opener, [opener, ...later], s * 1000)
const HALF_HOUR = TAP_WINDOW_MS / 1000

test('a tap turn names the owner\'s newest line or tap in its chat since the tap, and a typed opener keeps itself', () => {
  const opener = tapped(1, '100', 10)
  const line = typed(2, '200', 20)
  const second = tapped(3, '300', 30)
  const last = typed(4, '400', 40)
  assert.equal(names(opener, []), opener)
  assert.equal(names(opener, [line]), line)
  assert.equal(names(opener, [second]), second)
  assert.equal(names(opener, [line, second, last]), last)
  // Only what came after the opener.
  const late = tapped(5, '500', 50)
  assert.equal(newestOwnerTurn(late, [line, second, late], 60_000), late)
  // A turn opened by a typed line keeps it: later lines and presses of the owner never end it on the server.
  const typedOpener = typed(1, '100', 10)
  assert.equal(names(typedOpener, [second, last]), typedOpener)
  assert.equal(newestOwnerTurn(null, [line], 0), null)
})

test('a typed line stays the newest line or tap for its 30 minutes, then a card tapped after it takes over', () => {
  // No press of the owner's ends it on the server, so a tap near it in time, or one the server never counts, costs nothing.
  const opener = tapped(1, '100', 10)
  const line = typed(2, '200', 20)
  const after = tapped(3, '300', 1000)
  assert.equal(names(opener, [line, after], 1001), line)
  assert.equal(names(opener, [line, after], 20 + HALF_HOUR), line)
  assert.equal(names(opener, [line, after], 21 + HALF_HOUR), after)
  // A card tapped before the line, announced after it, never does: the line ended it.
  assert.equal(names(opener, [line, tapped(3, '300', 19)], 21 + HALF_HOUR), line)
  assert.equal(names(opener, [line], 21 + HALF_HOUR), line)
})

test('of several cards the newest line or tap is the one tapped last, not the one that arrived last', () => {
  // Two cards tapped within one poll: the page lists them by card id, so the later tap can arrive first.
  const opener = tapped(1, '100', 10)
  assert.equal(names(opener, [tapped(2, '300', 8)]), opener)
  const newer = tapped(2, '300', 12)
  assert.equal(names(opener, [newer, tapped(3, '301', 11)]), newer)
})

test('in a tap turn an edited earlier line is never the newest line or tap', () => {
  const opener = tapped(1, '100', 10)
  const line = typed(2, '200', 20)
  const edit = entry(3, { emailBasis: { kind: 'owner_message', id: '90' } })
  assert.equal(names(opener, [edit]), opener)
  assert.equal(names(opener, [line, edit]), line)
})

test('an answer is the newest line or tap only where it is surely newer, inside its own window', () => {
  const opener = tapped(1, '100', 10)
  // Asked after the last card tap: the answer ended that tap. Asked before it: which came last is not known.
  const asked = answered(2, '90', 30, 20)
  assert.equal(names(opener, [asked]), asked)
  assert.equal(names(opener, [asked], 121), opener, 'its window ended')
  assert.equal(names(opener, [answered(2, '90', 30, 5)]), opener)
  assert.equal(names(opener, [answered(2, null)]), opener, 'nothing noted: the server refuses the stale card')
  assert.equal(names(opener, [asked, answered(3, null)]), asked)
  const card = tapped(3, '300', 40)
  assert.equal(names(opener, [asked, card]), card)
  const line = typed(4, '200', 20)
  assert.equal(names(opener, [asked, line]), line)
  // The answer that opened the turn keeps its message for its window: no press ends that. Then a card counts.
  const first = answered(1, '90', 10, 5)
  assert.equal(names(first, []), first)
  assert.equal(names(first, [card]), first)
  assert.equal(names(first, [card], 101), card)
  assert.equal(names(first, [line]), line)
  // An old question answered late names an older message: the newest message counts, whichever answer came last.
  assert.equal(names(first, [answered(2, '40', 20, 1)]), first)
  assert.equal(names(first, [answered(2, '40', 20, 1)], 105)?.tapBasis.id, '40', 'the first answer\'s window ended')
  const newer = answered(2, '95', 20, 15)
  assert.equal(names(first, [newer, answered(3, '40', 25, 1)]), newer)
  const bare = answered(1, null)
  assert.equal(names(bare, []), bare)
  assert.equal(names(bare, [card]), card)
})

test('the newest line or tap keeps the newest message a card of the turn was noted with, while that counts', () => {
  const note = (id: string, until: number) => ({ tapQuestion: { kind: 'owner_message', id }, tapQuestionUntil: until * 1000 })
  const opener = { ...tapped(1, '100', 10), ...note('1', 100) }
  const plain = { ...tapped(2, '300', 30), tapQuestion: null, tapQuestionUntil: 120_000 }
  const noted = { ...tapped(2, '300', 30), ...note('2', 120) }
  assert.deepEqual(names(opener, [plain]), { ...plain, ...note('1', 100) })
  assert.equal(names(opener, [plain], 101), plain)
  assert.equal(names(opener, [noted]), noted)
  assert.equal(names(opener, [noted], 110), noted)
  // The card tapped last can be the older one, noted with an older message.
  const older = { ...tapped(2, '50', 30), ...note('0', 120) }
  assert.deepEqual(names(opener, [older]), { ...older, ...note('1', 100) })
})

test('anything else in a tap turn keeps the opener, whatever the newest line or tap', () => {
  // The turn's look-back then judges it exactly as before: a typed line after it can never skip that check.
  const opener = tapped(1, '100', 10)
  const line = typed(3, '300', 30)
  const wake = entry(2, { emailBasis: { kind: 'owner_task', id: '9' } })
  for (const other of [
    wake, { ...wake, chatId: '8' }, entry(2, { emailBasis: null }), { ...typed(2, '200', 20), actingUserId: 'user_other' },
    { ...typed(2, '200', 20), chatId: '8' }, { ...tapped(2, '200', 20), actingUserId: null },
  ]) assert.equal(names(opener, [other, line]), opener)
})

test('a delivery keeps for the newest line or tap its tap fields, or when it was typed, and nothing else', () => {
  const fields = { tapBasis: { kind: 'owner_tap', id: '300' }, tapUntil: 1, tapQuestion: { kind: 'owner_message', id: '1' }, tapQuestionUntil: 2, tapAskedAt: 3 }
  assert.deepEqual(tapCarried({ ownerTap: true, ...fields, content: 'words' } as any), fields)
  assert.deepEqual(tapCarried({ ownerTap: true }), {})
  assert.deepEqual(tapCarried({ ownerTap: false, ...fields }), {})
  const line = { ownerTap: false, emailBasis: { kind: 'owner_message', id: '200' }, fireKey: 'owner:200', at: 5, content: 'words' }
  assert.deepEqual(tapCarried(line), { typedAt: 5 })
  // An edit carries the earlier line's id and no fire key; a wake and a line that is no reason are no typed line either.
  assert.deepEqual(tapCarried({ ...line, fireKey: undefined }), {})
  assert.deepEqual(tapCarried({ ...line, emailBasis: { kind: 'owner_task', id: '200' } }), {})
  assert.deepEqual(tapCarried({ ...line, emailBasis: null }), {})
})
