import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { privateContextPath, readPrivateJson } from '../lib/private-turn.mjs'
import { OWNER_TAP_WINDOW_MS as TAP_WINDOW_MS, liveTapQuestion, ownerTapBasis, questionBasis } from '../lib/tap-basis.mjs'
import {
  AGENT, OWN_CHAT, OWNER, admitCall, agentHost, ownerFrame, questionPosted, wakeFrame, type Host,
} from './helpers/private-turn-host.ts'

/**
 * The owner's own button tap names its card (`owner_tap`), so the server judges the card row: the owner pressed it
 * signed in as a person, on this agent's own card in his own main chat, an option the card offers, nothing newer from
 * him since. Before, a tap named the owner's older message behind the card for 90 seconds, and nothing when the card was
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
