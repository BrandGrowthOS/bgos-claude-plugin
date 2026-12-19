import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { laneDestination, ownerAnnounceRefused, ownerToolRefused } from '../lib/lane-core.mjs'
import { readTapperStanding } from '../lib/inbound-channel.ts'

const server = readFileSync(join(import.meta.dirname, '..', 'server.ts'), 'utf8').replace(/\r\n/g, '\n')
const OWNER = 'user_owner'
const RECIPIENT = 'user_recipient'

test('with lanes off every unstamped private row follows the legacy path', () => {
  for (const authorUserId of [OWNER, RECIPIENT, null]) {
    for (const senderStanding of ['shared_recipient', 'owner', 'room_member', undefined]) {
      assert.equal(laneDestination({ lanesOn: false, chatIsOthers: true, authorUserId, senderStanding }), 'OWNER')
    }
  }
})

test('only a matching person stamp places a private turn, and contrary owner evidence waits', () => {
  const on = { lanesOn: true, ownerUserId: OWNER }
  for (const evidence of [{ chatIsOthers: true }, { senderStanding: 'shared_recipient' }, { authorUserId: RECIPIENT }]) {
    for (const stamp of ['owner', null]) assert.equal(laneDestination({ ...on, ...evidence, stamp }), 'UNSURE')
  }
  assert.equal(laneDestination(on), 'UNSURE')
  assert.equal(laneDestination({ ...on, authorUserId: OWNER }), 'OWNER')
  assert.equal(laneDestination({ ...on, authorUserId: RECIPIENT, chatIsMultiParty: true }), 'OWNER')
  const stamp = 'person:' + RECIPIENT
  assert.equal(laneDestination({ ...on, stamp, authorUserId: RECIPIENT }), 'PERSON')
  assert.equal(laneDestination({ ...on, stamp, authorUserId: OWNER }), 'PERSON')
  assert.equal(laneDestination({ ...on, stamp, authorUserId: 'user_third' }), 'UNSURE')
})

test('approval and aggregate decisions inherit the turn and room', () => {
  const turn = { lanesOn: true, ownerUserId: OWNER, actingUserId: RECIPIENT, chatIsRecipients: false }
  assert.equal(ownerToolRefused(turn), true)
  assert.equal(ownerToolRefused({ ...turn, lanesOn: false }), false)
  assert.equal(ownerToolRefused({ ...turn, chatIsMultiParty: true }), false)
  assert.equal(ownerToolRefused({ ...turn, actingUserId: OWNER }), false)
  assert.equal(ownerAnnounceRefused({ ...turn, tapperUserId: RECIPIENT, chatIsOthers: false }), true)
  assert.equal(ownerAnnounceRefused({ ...turn, tapperUserId: RECIPIENT, chatIsOthers: false, chatIsMultiParty: true }), false)
})

test('the tapper\'s standing is read from the answer payload the server wrote, either spelling, and only there', () => {
  assert.equal(readTapperStanding({ answeredByUserId: RECIPIENT, answeredByRelationship: 'room_member' }), 'room_member')
  assert.equal(readTapperStanding({ answered_by_relationship: 'shared_recipient' }), 'shared_recipient')
  assert.equal(readTapperStanding({ answeredByRelationship: 'room_member', answered_by_relationship: 'owner' }), null, 'two spellings that disagree say nothing')
  assert.equal(readTapperStanding({ relationship: 'room_member' }), null)
  assert.equal(readTapperStanding(null), null)
})

function cut(from: string, to: string): string {
  const start = server.indexOf(from)
  const end = server.indexOf(to, start)
  assert.ok(start >= 0 && end > start, `${from} is there`)
  return server.slice(start, end)
}

test('a permission request reads its turn until lanes are confirmed off, once, before the floor and auto approve', () => {
  const now = cut('function requestTurnNow(', '\n/** Pending permission requests')
  assert.match(now, /return lanesOnForThisAgent !== false \? snapshotPermissionTurn\(.*\) : undefined/)
  assert.match(now, /return lanesOnForThisAgent !== false \? null : undefined/)
  const handler = cut('mcp.setNotificationHandler(PermissionRequestSchema', 'function relayPermissionToOwner(')
  const refuse = handler.indexOf('if (ownerToolRefused({')
  assert.ok(refuse > 0 && refuse < handler.indexOf('planFloorRequest(') && refuse < handler.indexOf('if (AUTO_APPROVE) {'))
  assert.match(handler, /return settleFloorRequest\(params, floorPlan, requestTurn\)/)
  assert.match(handler, /return settleElidedFloorRequest\(params, requestTurn\)/)
  assert.match(handler, /return relayPermissionToOwner\(params, requestTurn\)/)
})
