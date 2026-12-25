/**
 * What the fresh session of a /new was handed, began, and never answered, because it ended before it had taken over. The
 * old session takes it back (server.ts chatLeftOff and offerTapsAgain). The ledger says that it was handled, and "already
 * handled" is the one thing the session must not read: it would leave the person without an answer.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PRIVATE_TURN_REFUSAL } from '../lib/private-turn.mjs'
import { OWNER, OTHER_CHAT, actsFor, agentHost, assertOwnerTurn, ownerFrame, recipientFrame } from './helpers/private-turn-host.ts'

/** Another session begins it, its turn stops with no word in the chat, and it is gone. */
function goesUnanswered(t: unknown, card: (host: ReturnType<typeof agentHost>) => string) {
  const host = agentHost(t)
  host.submit(card(host))
  return host
}

test('the owner\'s message comes back as an interrupted request and opens its turn once more, not as a replay', async (t) => {
  for (const sessionGone of [false, true]) {
    const frame = ownerFrame('Move the launch to Friday.')
    const host = goesUnanswered(t, (fresh) => fresh.card(frame))
    await assertOwnerTurn(host, 'the fresh session')
    host.stop()
    host.restart({ newClaude: true })
    const again = host.card(frame, { sessionGone })
    host.submit(again)
    if (sessionGone) {
      assert.match(again, /\[Interrupted request\. Check earlier work before continuing\.\]/)
      assert.doesNotMatch(again, /already handled/)
      await assertOwnerTurn(host, 'taken back', { kind: 'owner_message', id: String(frame.messageId) })
    } else {
      assert.match(again, /\[replayed: this message was already handled at /)
      assert.equal(await actsFor(host, 'schedule'), `refused: ${PRIVATE_TURN_REFUSAL}`)
    }
  }
})

test('one it never began, and one of another person, come back as they were', async (t) => {
  const host = agentHost(t)
  for (const frame of [ownerFrame('Nobody began this.'), recipientFrame('Nor this.', OTHER_CHAT)]) {
    assert.doesNotMatch(host.card(frame, { sessionGone: true }), /Interrupted|already handled/)
  }
})

test('the owner\'s tap comes back with the same words, and opens no second turn', async (t) => {
  const tap = { lane: 'poll' as const, tapperUserId: OWNER, messageId: 880_101 }
  const host = goesUnanswered(t, (fresh) => fresh.laneTap(tap))
  await assertOwnerTurn(host, 'the fresh session')
  host.stop()
  host.restart({ newClaude: true })
  const again = host.laneTap({ ...tap, sessionGone: true })
  assert.match(again, /\[Interrupted request: another session began this button tap at .* and ended\. Check earlier work before continuing\. It opens no private turn\.\]/)
  assert.doesNotMatch(again, /already handled/)
  host.submit(again)
  assert.equal(await actsFor(host, 'schedule'), `refused: ${PRIVATE_TURN_REFUSAL}`)
})
