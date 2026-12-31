import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { buildButtonClickedMeta, readTapperUserId } from '../lib/inbound-channel.ts'
import { createPostedButtons, privateTapCard, PRIVATE_TURN_REFUSAL } from '../lib/private-turn.mjs'
import { isHumanClick } from '../lib/skill-origins.ts'
import { AGENT, OWN_CHAT, OWNER, actsFor, agentHost, lastMessageId, readFiresOf } from './helpers/private-turn-host.ts'

type Lane = 'poll' | 'boot' | 'stream'

function announce(t: TestContext, lane: Lane, humanPrincipal = true) {
  // Use the default poll setting even when the test process inherited an explicit override.
  if (lane === 'poll' && process.env.BGOS_UPDATE_STREAM !== undefined) {
    const previous = process.env.BGOS_UPDATE_STREAM
    delete process.env.BGOS_UPDATE_STREAM
    t.after(() => { process.env.BGOS_UPDATE_STREAM = previous })
  }

  // The tracker captures Date.now at construction. Leave the hook and file clocks running normally.
  let now = Date.now()
  const clock = t.mock.method(Date, 'now', () => now)
  const host = agentHost(t)
  clock.mock.restore()

  const receivedAt = Date.now()
  now = receivedAt
  const messageId = lastMessageId()
  const chatId = String(OWN_CHAT)
  const question = 'Set a reminder?'
  const button = { text: 'Go ahead', callbackData: 'plan:go' }
  const buttons = createPostedButtons()
  // The boot sweep reads a card posted by the previous process.
  if (lane !== 'boot') buttons.note(messageId, [button], question)
  const row = {
    answeredAt: new Date(receivedAt - 12_200).toISOString(),
    humanPrincipal,
    text: question,
    answerPayload: { answeredByUserId: OWNER, buttonText: button.text, callbackData: button.callbackData },
  }
  const { buttonText, callbackData } = row.answerPayload
  const tapperUserId = readTapperUserId(row.answerPayload)
  const tap = {
    tracker: host.tracker, lane, ownerUserId: OWNER, chatId, messageId, tapperUserId,
    humanPrincipal: isHumanClick(row), answeredAt: row.answeredAt, receivedAt, callbackData, customText: undefined,
    posted: buttons.posted(messageId, callbackData, buttonText, row.text),
    content: `[button_clicked] Clicked: ${buttonText}\n(in reply to message_id=${messageId})`,
  }
  const card = host.raw(privateTapCard(tap), buildButtonClickedMeta({
    chatId, messageId, callbackData, buttonText, tapperUserId, assistantId: AGENT, ts: row.answeredAt,
  }))
  return { host, card, messageId, after(ms: number) { now = receivedAt + ms } }
}

for (const lane of ['poll', 'stream'] as const) {
  test(`${lane} keeps the owner's verified tap usable for later work in the same turn`, async (t) => {
    const { host, card, messageId, after } = announce(t, lane)
    host.submit(card)
    after(126_000)
    assert.equal(await actsFor(host, 'schedule'), 'owner', host.explain())
    assert.equal(await actsFor(host, 'vault_items'), 'owner')
    assert.equal(host.browser(), 'owner')
    assert.deepEqual(Object.keys(readFiresOf(host)), [`tap:${messageId}`])
    host.stop()
    assert.equal(await actsFor(host, 'schedule'), `refused: ${PRIVATE_TURN_REFUSAL}`)
    assert.equal(host.browser(), 'nobody')
  })
}

test('the boot sweep refuses a tap on a card posted before restart', async (t) => {
  const { host, card, after } = announce(t, 'boot')
  host.submit(card)
  after(126_000)
  assert.equal(await actsFor(host, 'schedule'), `refused: ${PRIVATE_TURN_REFUSAL}`)
  assert.equal(await actsFor(host, 'vault_items'), `refused: ${PRIVATE_TURN_REFUSAL}`)
  assert.equal(host.browser(), 'nobody')
})

for (const lane of ['poll', 'boot', 'stream'] as const) {
  test(`${lane} refuses the same delayed call for a machine tap on the owner's account`, async (t) => {
    const { host, card, after } = announce(t, lane, false)
    host.submit(card)
    after(126_000)
    assert.equal(await actsFor(host, 'schedule'), `refused: ${PRIVATE_TURN_REFUSAL}`)
    assert.equal(host.browser(), 'nobody')
  })
}

test('a tap submitted at fifteen minutes stays usable while the turn is live', async (t) => {
  const onTime = announce(t, 'stream')
  onTime.after(15 * 60_000)
  onTime.host.submit(onTime.card)
  assert.equal(await actsFor(onTime.host, 'schedule'), 'owner')
  onTime.after(16 * 60_000)
  assert.equal(await actsFor(onTime.host, 'schedule'), 'owner')

  const late = announce(t, 'stream')
  late.after(15 * 60_000 + 1)
  late.host.submit(late.card)
  assert.equal(await actsFor(late.host, 'schedule'), `refused: ${PRIVATE_TURN_REFUSAL}`)
  assert.match(late.host.explain(), /expired/)
})
