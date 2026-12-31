import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { OWNER_TAP_WINDOW_MS } from '../lib/tap-basis.mjs'
import { OWNER, admitCall, agentHost, ownerFrame, questionPosted } from './helpers/private-turn-host.ts'

/**
 * The tracker's own answer for the browser and the vault (current(), which reads deliveryReason) keeps the tap's
 * 30 minute limit itself: a tap named past it gives no owner_tap reason, before any later hop checks the window end.
 */

const yes = { buttons: [{ label: 'Yes', value: 'yes' }] }
const minute = 60_000

/** An owner's Yes tap on the agent's own card, with the tracker clock stopped where the test says. */
async function tapTurn(t: TestContext) {
  let stopped: number | null = null
  const real = Date.now.bind(Date)
  const clock = t.mock.method(Date, 'now', () => stopped ?? real())
  const host = agentHost(t)
  // The tracker keeps the clock it was built with. The hook and file clocks run on the real one.
  clock.mock.restore()
  host.submit(host.card(ownerFrame('Open my account')))
  const post = await admitCall(host, 'reply', yes)
  assert.ok('questionTurn' in post)
  const card = randomInt(1_000_000, 2_000_000)
  questionPosted(host, post.questionTurn, 'reply', card)
  host.stop()
  const tappedAt = Date.now()
  host.submit(host.laneTap({ lane: 'poll', tapperUserId: OWNER, messageId: card, text: 'Yes', answeredAt: new Date(tappedAt).toISOString(), receivedAt: tappedAt }))
  const reasonAt = (ms: number) => {
    stopped = tappedAt + ms
    return host.tracker.current({ markerPaths: host.markerPaths })
  }
  return { card, tappedAt, reasonAt }
}

test('the tracker gives an owner_tap reason for a tap 29 minutes old and none for one 31 minutes old', async t => {
  assert.equal(OWNER_TAP_WINDOW_MS, 30 * minute)
  const { card, tappedAt, reasonAt } = await tapTurn(t)
  const fresh = reasonAt(29 * minute)
  assert.equal(fresh?.actingUserId, OWNER, 'the tap turn is the owner\'s')
  assert.deepEqual(fresh.basis, { kind: 'owner_tap', id: String(card), until: tappedAt + OWNER_TAP_WINDOW_MS })
  const stale = reasonAt(31 * minute)
  assert.equal(stale?.actingUserId, OWNER, 'the turn stays the owner\'s')
  assert.equal(stale.basis, null, 'a tap past its 30 minutes gives no owner_tap reason')
})
