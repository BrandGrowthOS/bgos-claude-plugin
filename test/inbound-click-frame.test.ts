/**
 * The socket's `inbound_click` frame, read as the stream's buttons_answered.
 *
 * The frame is flat and names the tapper `userId`; the stream, like the stored
 * row, nests the answer and names the tapper `answeredByUserId`. One intake
 * (applyStreamButtonsAnswered) serves both, so the two shapes of one tap must
 * give it the same view.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { inboundClickUpdate, streamCardRowId, viewStreamMessage } from '../lib/stream-apply.ts'
import { groupRouteOf, groupTapKey } from '../lib/group-delivery.ts'
import { isHumanClick } from '../lib/skill-origins.ts'

const WHEN = '2026-12-30T10:11:00.000Z'
const TAPPER = 'sample-member'
const base = { assistantId: 42, userId: TAPPER, humanPrincipal: true, chatId: 33600, messageId: 7001, answeredAt: WHEN }
const streamOf = (answerPayload: Record<string, unknown>) => ({
  seq: 5, kind: 'buttons_answered', chatId: 33600, messageId: 7001,
  payload: { answeredAt: WHEN, humanPrincipal: true, answerPayload: { ...answerPayload, answeredByUserId: TAPPER } },
})

const cases: Array<[string, Record<string, unknown>]> = [
  ['a button', { optionId: 1, callbackData: 'u:yes', buttonText: 'Yes' }],
  ['a typed answer', { optionId: null, callbackData: '__custom__', buttonText: 'on Friday', customText: 'on Friday' }],
  ['a permission card with its send approval', { optionId: 2, callbackData: 'ea:once:abcde', buttonText: 'Allow once', emailSendApproval: { id: 'sample', expiresAt: WHEN } }],
  ['a card with values', { optionId: 3, callbackData: 'ui:save', buttonText: 'Saved', values: { size: 'L' }, actionId: 'save', actionValues: { step: 2 }, answeredByPerson: true }],
]
for (const [name, answer] of cases) {
  test(`${name}: the frame gives the view the stream gives`, () => {
    const update = inboundClickUpdate({ ...base, ...answer })
    const fromFrame = viewStreamMessage(update)
    const fromStream = viewStreamMessage(streamOf(answer))
    assert.ok(fromFrame?.answerPayload)
    assert.deepEqual(fromFrame.answerPayload, fromStream?.answerPayload)
    assert.equal(fromFrame.answerPayload.tapperUserId, TAPPER)
    assert.equal(fromFrame.answerPayload.card !== undefined, 'values' in answer)
    assert.equal(fromFrame.chatId, '33600')
    assert.equal(fromFrame.messageId, 7001)
    assert.equal(streamCardRowId(update), 7001)
    assert.equal(update.payload.answeredAt, WHEN)
    assert.equal(isHumanClick(fromFrame.raw), true)
  })
}

test("the group's lane stamp stays on the record the group route reads, and the tap keeps the poll's key", () => {
  const update = inboundClickUpdate({ ...base, callbackData: 'u:yes', buttonText: 'Yes', lane: 'group:33600', groupThread: { chatId: 33600 } })
  const view = viewStreamMessage(update)!
  assert.equal(groupRouteOf([view.raw], true), '33600')
  assert.equal(groupTapKey(view.messageId, view.answerPayload?.callbackData, view.answerPayload?.customText), groupTapKey(7001, 'u:yes', null))
})

test('a frame that is no object, or names no message, is no tap', () => {
  for (const frame of [null, undefined, 'x', 7, [], {}, { chatId: 1, callbackData: 'u:yes' }]) {
    assert.equal(viewStreamMessage(inboundClickUpdate(frame)), null)
  }
})

test('a person is never read into a frame that does not say so', () => {
  const view = viewStreamMessage(inboundClickUpdate({ ...base, humanPrincipal: undefined, callbackData: 'u:yes', buttonText: 'Yes' }))!
  assert.equal(isHumanClick(view.raw), false)
})
