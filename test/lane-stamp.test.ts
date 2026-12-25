/**
 * PERSON LANES, the stamp check in EVERY daemon (shared agents Phase 3, P3;
 * design rule 5, 5.2 "The second lock").
 *
 * The backend stamps every delivery with the lane it is for once lanes are
 * on (`lane: 'owner' | 'person:<userId>'`). The receiving daemon refuses any
 * delivery not stamped for its own lane, so a routing bug needs two
 * independent failures before a turn runs in the wrong lane:
 *
 *   - the OWNER's daemon delivers an unstamped delivery (today's path, the
 *     switch off) and one stamped `owner`; it refuses a person's stamp and
 *     anything unreadable, on the socket, the poll and the stream, BEFORE
 *     the delivery claims its id or reaches the model;
 *   - a PERSON's lane daemon delivers only its own exact stamp, for its own
 *     agent; no stamp, the owner's stamp, another person's, a prefix or a
 *     case variant are all refused, and a refused delivery is never
 *     acknowledged (lane-server.ts acks only after the gate).
 *
 * Run with: npx tsx --test test/lane-stamp.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { ownerAnnounceRefused, ownerLaneVerdict, personLaneStamp, personLaneVerdict, readLaneStamp } from '../lib/lane-core.mjs'
import { laneDeliveryGate } from '../lib/lane-daemon.ts'

const ROOT = join(import.meta.dirname, '..')
const READER = { userId: 'user_reader', assistantId: '1076' }

test('the owner\'s daemon: no stamp and the owner\'s stamp deliver, as today', () => {
  assert.deepEqual(ownerLaneVerdict({ chatId: 501, messageId: 1, text: 'hi' }), { deliver: true })
  assert.deepEqual(ownerLaneVerdict({ chatId: 501, messageId: 1, lane: null }), { deliver: true })
  assert.deepEqual(ownerLaneVerdict({ chatId: 501, messageId: 1, lane: 'owner' }), { deliver: true })
})

test('the owner\'s daemon refuses a person\'s stamp and anything it cannot read', () => {
  assert.deepEqual(ownerLaneVerdict({ messageId: 1, lane: 'person:user_reader' }), { deliver: false, stamp: 'person:user_reader' })
  for (const lane of ['OWNER', 'owner ', 'person:', 'lane:1:2:3', '', 7, true, { kind: 'owner' }]) {
    const v = ownerLaneVerdict({ messageId: 1, lane })
    assert.equal(v.deliver, false, `stamp ${JSON.stringify(lane)} must be refused`)
  }
  assert.equal(readLaneStamp({ lane: 7 }), 'unreadable:number')
})

test('a person\'s lane delivers only its own exact stamp, for its own agent', () => {
  assert.deepEqual(personLaneVerdict({ messageId: 1, lane: 'person:user_reader', assistantId: 1076 }, READER), { deliver: true })
  assert.deepEqual(personLaneVerdict({ messageId: 1, lane: 'person:user_reader' }, READER), { deliver: true })
  const refused: Array<[unknown, string]> = [
    [{ messageId: 1 }, 'stamp'],
    [{ messageId: 1, lane: 'owner' }, 'stamp'],
    [{ messageId: 1, lane: 'person:user_visitor' }, 'stamp'],
    [{ messageId: 1, lane: 'person:user_an' }, 'stamp'],
    [{ messageId: 1, lane: 'person:user_reader2' }, 'stamp'],
    [{ messageId: 1, lane: 'person:USER_READER' }, 'stamp'],
    [{ messageId: 1, lane: ' person:user_reader' }, 'stamp'],
    [{ messageId: 1, lane: 'person:user_reader', assistantId: 1077 }, 'assistant'],
    [{ messageId: 1, lane: 'person:user_reader', assistant_id: '9' }, 'assistant'],
  ]
  for (const [delivery, reason] of refused) {
    const v = personLaneVerdict(delivery, READER)
    assert.equal(v.deliver, false, JSON.stringify(delivery))
    if (!v.deliver) assert.equal(v.reason, reason)
  }
  assert.equal(personLaneVerdict({ lane: personLaneStamp('x') }, { userId: '../x', assistantId: '1' }).deliver, false)
})

test('the lane daemon\'s gate reads the socket frame and the poll row alike', () => {
  const socketFrame = { assistantId: 1076, chatId: 777, messageId: 42, text: 'hello', lane: 'person:user_reader' }
  const pollRow = { id: 43, message_id: 43, chat_id: 777, text: 'again', chat_kind: 'main', lane: 'person:user_reader', created_at: '2026-10-17T10:00:00Z' }
  const a = laneDeliveryGate(socketFrame, READER)
  const b = laneDeliveryGate(pollRow, READER)
  assert.ok(a.deliver && a.delivery.messageId === 42 && a.delivery.chatId === '777')
  assert.ok(b.deliver && b.delivery.messageId === 43 && b.delivery.chatKind === 'main')
  const lane = { ...READER, isOwner: (author: string) => author === 'user_owner' }
  assert.ok(laneDeliveryGate({ ...pollRow, sender_user_id: 'user_owner' }, lane).deliver)
  assert.equal(laneDeliveryGate({ ...socketFrame, sender: { userId: 'user_visitor' } }, lane).deliver, false)
  assert.equal(laneDeliveryGate({ ...pollRow, sender_user_id: 'user_owner', senderUserId: 'user_visitor' }, lane).deliver, false)
  const wrong = laneDeliveryGate({ ...pollRow, lane: 'person:user_visitor' }, READER)
  assert.ok(!wrong.deliver && wrong.reason.startsWith('lane_misroute'))
  assert.equal(laneDeliveryGate({ lane: 'person:user_reader', chatId: 'x', messageId: 1 }, READER).deliver, false)
})

// ── The wiring: the check runs in every path, before the delivery ───────────

const SERVER = readFileSync(join(ROOT, 'server.ts'), 'utf8').replace(/\r\n/g, '\n')
const LANE_SERVER = readFileSync(join(ROOT, 'lane-server.ts'), 'utf8').replace(/\r\n/g, '\n')

function bodyAfter(source: string, marker: string, length = 1200): string {
  const at = source.indexOf(marker)
  assert.ok(at >= 0, `marker not found: ${marker}`)
  return source.slice(at, at + length)
}

test('owner socket: the check runs before the stream router and the legacy delivery', () => {
  const body = bodyAfter(SERVER, "realtimeSocket.on('inbound_message', whenArmed('inbound_message'")
  const check = body.indexOf("holdLaneRow('message'")
  assert.ok(check > 0, 'the socket inbound handler places the row')
  assert.ok(check < body.indexOf('routeStampedInbound(payload'), 'before the stamped stream router')
  assert.ok(check < body.indexOf('deliverWsInbound(payload)'), 'before the legacy delivery')
  assert.match(body.slice(check, body.indexOf('routeStampedInbound(payload')), /payload\)\) return/)
})

test('owner poll: the check runs before the message claims its id or reaches the model', () => {
  const body = bodyAfter(SERVER, 'for (const { row: msg, edit } of deliveries) {', 5000)
  const check = body.indexOf('ownerLaneVerdict(msg.message)')
  assert.ok(check > 0)
  assert.ok(check < body.indexOf('lastInboundAtMs = Date.now()'))
  assert.ok(check < body.indexOf('shouldSkipAlreadyForwarded'))
  assert.match(body.slice(check, check + 300), /continue/)
})

test('owner stream: the check runs before the id is claimed', () => {
  const body = bodyAfter(SERVER, 'async function forwardStreamInbound(', 1500)
  const check = body.indexOf('ownerLaneVerdict(view.raw)')
  assert.ok(check > 0)
  assert.ok(check < body.indexOf('rememberForwarded(view.messageId)'))
})

test('button taps: once lanes run, a tap in a share recipient\'s chat never reaches the owner\'s session', () => {
  assert.equal(ownerAnnounceRefused({ lanesOn: true, chatIsOthers: true }), true)
  assert.equal(ownerAnnounceRefused({ lanesOn: false, chatIsOthers: true }), false, 'lanes off: today\'s path')
  assert.equal(ownerAnnounceRefused({ lanesOn: true, chatIsOthers: false }), false, 'the owner\'s or an unknown chat: today\'s path')
  const poll = bodyAfter(SERVER, 'const announced = new Set(announce.filter(', 2400)
  const held = poll.indexOf("holdLaneRow('tap'")
  assert.ok(held > 0 && held < poll.indexOf('announced.delete(message.id)'))
  assert.ok(poll.indexOf('announced.delete(message.id)') < poll.indexOf('rememberAnnouncedClick'))
  const stream = bodyAfter(SERVER, 'function applyStreamButtonsAnswered(', 3200)
  const gate = stream.indexOf("holdLaneRow('tap'")
  assert.ok(gate > 0 && gate < stream.indexOf('decideButtonsAnswered('))
})

test('lane daemon: the gate runs first, and a refused delivery is never acknowledged or delivered', () => {
  const body = bodyAfter(LANE_SERVER, 'async function deliverRaw(', 3600)
  const gate = body.indexOf('laneDeliveryGate(raw, LANE)')
  const refusedReturn = body.indexOf('return', gate)
  assert.ok(gate > 0)
  assert.ok(refusedReturn < body.indexOf('mcp.notification('), 'refused before the channel event')
  // Since 0.71.0 the acknowledgement is ackDelivery() (a handled /new or /model
  // is acknowledged too); the first call to it comes after the refusal.
  assert.ok(body.indexOf('ackDelivery(') > 0, 'deliverRaw acknowledges through ackDelivery')
  assert.ok(refusedReturn < body.indexOf('ackDelivery('), 'refused before any acknowledgement')
  assert.match(LANE_SERVER, /async function ackDelivery\(messageId: number, chat: string\): Promise<void> \{\n\s*try \{ noteTaken\(deliveryDir, chat, messageId\)[^\n]+\n\s*try \{\n\s*await laneFetch\('POST', `integrations\/messages\/\$\{messageId\}\/ack`/)
  assert.match(LANE_SERVER, /void receive\(frame, 'lane-socket', kind\)/)
  assert.match(LANE_SERVER, /await receive\(r\.raw, 'lane-poll'/)
  const receive = bodyAfter(LANE_SERVER, 'function receive(', 2200)
  assert.ok(receive.indexOf('laneDeliveryGate(raw, LANE)') > 0)
  assert.ok(receive.indexOf('if (!gate.deliver) return') < receive.indexOf('return deliverRaw('))
})
