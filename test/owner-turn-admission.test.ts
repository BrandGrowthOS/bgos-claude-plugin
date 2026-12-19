/**
 * ADMISSION TO THE OWNER'S SESSION on an agent its owner shares.
 *
 * The rule: while person lanes do not run for this agent, everything said to
 * it is delivered, since no other session could take it. While they run, a
 * message, an edit, a tap or a reaction stays out only when it is shown to
 * belong in a person's own lane; in doubt it is delivered, and the log says so.
 *
 * WHAT THESE TESTS HOLD.
 *   - ownerTurnAdmission, ownerAnnounceRefused and ownerToolRefused, as pure
 *     rules, with lanes off and on;
 *   - the daemon's own check, run out of server.ts: lanes off reads and notes
 *     nothing; a row with no lane is kept out only after the server said again
 *     that lanes run; a provider guest still gets the direct notice;
 *   - the wiring: every inbound site asks before anything is handed over.
 *
 * The same rule is driven on the real daemon, beside 0.92.58, in
 * test/shared-person-delivery.e2e.test.ts.
 *
 * Run with: npx tsx --test test/owner-turn-admission.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

import { isGroupChatDelivery } from '../lib/channel-liveness.ts'
import { createChatOwnership } from '../lib/chat-ownership.ts'
import { readMeetingContext } from '../lib/meeting-card.ts'
import { readServerSenderMeta, readTapperStanding } from '../lib/inbound-channel.ts'
import { ownerAnnounceRefused, ownerLaneVerdict, ownerToolRefused, ownerTurnAdmission, readLaneStamp } from '../lib/lane-core.mjs'
import { privateSenderUserId } from '../lib/private-turn.mjs'

const server = readFileSync(join(import.meta.dirname, '..', 'server.ts'), 'utf8').replace(/\r\n/g, '\n')
const OWNER = 'user_owner'
const RECIPIENT = 'user_recipient'

// ── the rules ────────────────────────────────────────────────────────────────

test('with lanes off every row is delivered, whatever it and its chat say', () => {
  for (const chatIsOthers of [true, false]) {
    for (const senderStanding of ['shared_recipient', 'owner', 'room_member', undefined]) {
      for (const authorUserId of [OWNER, RECIPIENT, null]) {
        assert.equal(ownerTurnAdmission({ lanesOn: false, chatIsMain: true, chatIsOthers, senderStanding, senderIsRecipient: true, authorUserId, ownerUserId: OWNER }), 'deliver')
      }
    }
  }
})

test("with lanes on, a row with no lane in a person's own chat is refused, and one the server gave to the owner is not", () => {
  const on = { lanesOn: true, ownerUserId: OWNER }
  for (const evidence of [
    { chatIsMain: true, chatIsOthers: true, authorUserId: null },
    { chatIsMain: true, chatIsOthers: true, authorUserId: OWNER },
    { chatIsMain: true, authorUserId: RECIPIENT },
    { senderStanding: 'shared_recipient', authorUserId: RECIPIENT },
    { senderIsRecipient: true, authorUserId: RECIPIENT },
  ]) {
    assert.equal(ownerTurnAdmission({ ...on, ...evidence }), 'refuse', JSON.stringify(evidence))
    assert.equal(ownerTurnAdmission({ ...on, ...evidence, stampedOwner: true }), 'unsure', `${JSON.stringify(evidence)}, stamped`)
    assert.equal(ownerTurnAdmission({ ...on, ...evidence, chatIsMultiParty: true }), 'deliver', `${JSON.stringify(evidence)}, in a group or a meeting`)
  }
})

test('with lanes on, what nobody can place is delivered and marked', () => {
  const on = { lanesOn: true, ownerUserId: OWNER }
  assert.equal(ownerTurnAdmission({ ...on, authorUserId: RECIPIENT }), 'unsure', 'a chat of an unread kind')
  assert.equal(ownerTurnAdmission({ ...on, authorUserId: RECIPIENT, chatIsOthers: true }), 'unsure')
  assert.equal(ownerTurnAdmission({ ...on, authorUserId: RECIPIENT, stampedOwner: true }), 'deliver')
  assert.equal(ownerTurnAdmission({ ...on, authorUserId: RECIPIENT, senderStanding: 'room_member' }), 'deliver', 'the server says the chat is a room')
  assert.equal(ownerTurnAdmission({ ...on, authorUserId: OWNER, chatIsMain: true, chatIsOwners: true }), 'deliver')
  assert.equal(ownerTurnAdmission({ ...on, authorUserId: RECIPIENT, chatIsMain: true, chatIsOwners: true }), 'unsure', "the owner's own chat stays the owner's")
  assert.equal(ownerTurnAdmission({ ...on, authorUserId: null }), 'deliver')
  // An owner the daemon cannot name never turns the owner's own message into somebody else's.
  assert.equal(ownerTurnAdmission({ lanesOn: true, chatIsMain: true, authorUserId: OWNER, ownerUserId: '' }), 'deliver')
})

test('taps and reactions: nothing is refused with lanes off; with lanes on only what is a recipient\'s', () => {
  for (const chatIsOthers of [true, false]) {
    assert.equal(ownerAnnounceRefused({ lanesOn: false, chatIsOthers, chatIsMain: true, tapperUserId: RECIPIENT, tapperStanding: 'shared_recipient', ownerUserId: OWNER }), false)
  }
  const on = { lanesOn: true, chatIsOthers: false, ownerUserId: OWNER }
  assert.equal(ownerAnnounceRefused({ lanesOn: true, chatIsOthers: true }), true)
  assert.equal(ownerAnnounceRefused({ lanesOn: true, chatIsOthers: true, tapperStanding: 'room_member' }), false, 'a group the agent has not listed yet, where a member spoke')
  assert.equal(ownerAnnounceRefused({ ...on, tapperUserId: RECIPIENT, tapperStanding: 'shared_recipient' }), true)
  assert.equal(ownerAnnounceRefused({ ...on, chatIsMain: true, tapperUserId: RECIPIENT }), true)
  assert.equal(ownerAnnounceRefused({ ...on, tapperUserId: RECIPIENT }), false, 'a chat nobody has placed')
  assert.equal(ownerAnnounceRefused({ ...on, chatIsMain: true, tapperUserId: OWNER }), false)
  assert.equal(ownerAnnounceRefused({ ...on, chatIsMain: true }), false, 'a tap that names nobody')
  assert.equal(ownerAnnounceRefused({ ...on, chatIsMultiParty: true, tapperUserId: RECIPIENT }), false)
  assert.equal(ownerAnnounceRefused({ ...on, chatIsMain: true, tapperUserId: RECIPIENT, tapperStanding: 'room_member' }), false)
  assert.equal(ownerAnnounceRefused({ ...on, chatIsMain: true, tapperUserId: OWNER, ownerUserId: '' }), false)
})

test('the tapper\'s standing is read from the answer payload the server wrote, either spelling, and only there', () => {
  assert.equal(readTapperStanding({ answeredByUserId: RECIPIENT, answeredByRelationship: 'room_member' }), 'room_member')
  assert.equal(readTapperStanding({ answered_by_relationship: 'shared_recipient' }), 'shared_recipient')
  assert.equal(readTapperStanding({ answeredByRelationship: 'room_member', answered_by_relationship: 'owner' }), null, 'two spellings that disagree say nothing')
  assert.equal(readTapperStanding({ relationship: 'room_member' }), null)
  assert.equal(readTapperStanding(null), null)
})

test("the owner's tools: only a turn left over from a recipient's own chat is denied, and only with lanes on", () => {
  const theirs = { chatIsRecipients: true, actingUserId: RECIPIENT, ownerUserId: OWNER }
  assert.equal(ownerToolRefused({ lanesOn: true, ...theirs }), true)
  assert.equal(ownerToolRefused({ lanesOn: false, ...theirs }), false)
  assert.equal(ownerToolRefused({ lanesOn: true, ...theirs, chatIsRecipients: false }), false, 'a member in a group, or a chat nobody listed')
  assert.equal(ownerToolRefused({ lanesOn: true, ...theirs, actingUserId: OWNER }), false)
  assert.equal(ownerToolRefused({ lanesOn: true, ...theirs, actingUserId: null }), false)
})

// ── the daemon's own check, run out of server.ts ─────────────────────────────

function cut(from: string, to: string): string {
  const start = server.indexOf(from)
  const end = server.indexOf(to, start)
  assert.ok(start >= 0 && end > start, `${from} is there`)
  return server.slice(start, end)
}

function intake(opts: { lanesOn?: boolean; serverSays?: boolean | null; provider?: boolean } = {}) {
  const lines: string[] = []
  const notices: unknown[] = []
  let asked = 0
  const chatOwnership = createChatOwnership(OWNER)
  const bindings: Record<string, unknown> = {
    lanesOnForThisAgent: opts.lanesOn ?? true, chatOwnership, mainChatIds: ['10', '20'], groupChatIds: new Set(['40']), meetingChatIds: new Set(['50']),
    USER_ID: OWNER, privateSenderUserId, readServerSenderMeta, readMeetingContext, isGroupChatDelivery, ownerTurnAdmission, ownerLaneVerdict, readLaneStamp,
    refreshLanesState: async () => { asked += 1; return opts.serverSays === undefined ? true : opts.serverSays },
    log: (line: string) => lines.push(line),
    hasProviderBridge: () => opts.provider === true,
    channelNotify: async (build: () => unknown, options: unknown) => { notices.push([build(), options]) },
  }
  const js = ts.transpileModule(`${cut('function ownerSessionDoubts(', '\n/**\n * The second lock (person lanes) for taps')}\nreturn [ownerSessionDoubts, ownerSessionRefuses];`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
  const [doubts, refuses] = new Function(...Object.keys(bindings), js)(...Object.values(bindings))
  return {
    lines, notices, chatOwnership, asked: () => asked,
    /** Both halves, as every site asks them. */
    kept: async (chatId: string, record: unknown, transport = 'socket', id = 1): Promise<boolean> => doubts(chatId, record, transport, id) && await refuses(chatId, record, transport, id),
  }
}

test('lanes off: nothing is kept out, asked, noted or logged', async () => {
  const g = intake({ lanesOn: false })
  g.chatOwnership.noteRow({ chatId: '20', kind: 'main', userId: RECIPIENT })
  assert.equal(await g.kept('20', { senderUserId: RECIPIENT, sender: { userId: RECIPIENT, relationship: 'shared_recipient' } }), false)
  assert.equal(await g.kept('99', { senderUserId: RECIPIENT }), false)
  assert.equal(g.asked(), 0)
  assert.deepEqual(g.lines, [])
  assert.equal(g.chatOwnership.isOthers('99'), false)
})

test("lanes on: a row with no lane in a recipient's chat stays out once the server says lanes still run", async () => {
  for (const transport of ['socket', 'poll', 'stream', 'poll edit']) {
    const g = intake()
    g.chatOwnership.noteRow({ chatId: '20', kind: 'main', userId: RECIPIENT })
    // Whatever a sender can write on a row (its kind, its type, whose it says it is) does not let it in.
    for (const row of [
      { senderUserId: RECIPIENT },
      { senderUserId: OWNER },
      { sender: 'system', messageType: 'event', eventMeta: { source: 'voice-call' } },
      {},
    ]) assert.equal(await g.kept('20', row, transport), true, `${transport} ${JSON.stringify(row)}`)
    assert.match(g.lines[0], new RegExp(`^lane_refused ${transport} message 1 in chat 20`))
    assert.equal(await g.kept('20', { senderUserId: RECIPIENT, lane: 'owner' }, transport), false, "the server gave it to the owner's lane")
  }
})

test('lanes on, but the server says they are off now, or does not answer: the row is delivered and logged', async () => {
  for (const serverSays of [false, null]) {
    const g = intake({ serverSays })
    assert.equal(await g.kept('20', { senderUserId: RECIPIENT, senderRelationship: 'shared_recipient' }), false)
    assert.equal(g.asked(), 1)
    assert.match(g.lines[0], /^lane_unsure socket message 1 in chat 20/)
  }
})

test('lanes on: a group, a meeting and their first message, listed or not, are never kept out', async () => {
  const g = intake()
  const member = { senderUserId: RECIPIENT, isSharedRecipient: true }
  assert.equal(await g.kept('40', member), false)
  assert.equal(await g.kept('50', member), false)
  assert.equal(await g.kept('70', { ...member, chatKind: 'group' }), false)
  assert.equal(await g.kept('71', { ...member, meetingContext: { meetingId: 3, title: 'Plan', participants: [] } }), false)
  assert.equal(await g.kept('72', { ...member, sender: { userId: RECIPIENT, relationship: 'room_member' } }), false)
  assert.equal(g.asked(), 0)
})

test('a refused provider guest gets the direct notice without the guest text or a channel card, and an edit gets none', async () => {
  for (const transport of ['poll', 'socket', 'stream']) {
    const g = intake({ provider: true })
    const guest = { senderUserId: RECIPIENT, text: 'private text' }
    assert.equal(await g.kept('20', guest, transport, 10), true)
    assert.equal(await g.kept('20', guest, `${transport} edit`, 10), true)
    assert.deepEqual(g.notices, [[null, { message: { chatId: '20', messageId: 10, payload: { senderUserId: RECIPIENT }, fromHuman: true } }]])
    const ordinary = intake()
    assert.equal(await ordinary.kept('20', guest, transport, 12), true)
    assert.deepEqual(ordinary.notices, [])
  }
})

test('whether lanes run is asked again: a 404 or an answer without this agent is off, any other failure changes nothing', async () => {
  const run = async (answer: () => unknown) => {
    const states: unknown[] = []
    const lanes = { on: true }
    const js = ts.transpileModule(`${cut('async function refreshLanesState(', '\n// Old person supervisors')}\nreturn refreshLanesState;`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
      .replace('return lanesOnForThisAgent', 'return lanes.on')
    const { lanesOnFor } = await import('../lib/lane-owner.ts')
    const refresh = new Function('bgosGet', 'lanesOnFor', 'ASSISTANT_ID', 'onLanesState', 'lanes', 'log', js)(
      async () => answer(), lanesOnFor, '7', async (s: any) => { states.push(s); lanes.on = lanesOnFor(s, '7') === true }, lanes, () => {})
    return { result: await refresh(), states: states.length }
  }
  assert.deepEqual(await run(() => ({ assistants: [{ assistantId: 7, lanesOn: true }] })), { result: true, states: 1 })
  assert.deepEqual(await run(() => ({ assistants: [{ assistantId: 7, lanesOn: false }] })), { result: false, states: 1 })
  assert.deepEqual(await run(() => ({ assistants: [] })), { result: false, states: 1 })
  assert.deepEqual(await run(() => { throw new Error('GET 404: Not Found') }), { result: false, states: 1 })
  assert.deepEqual(await run(() => { throw new Error('GET 500: see GET 404: ') }), { result: null, states: 0 })
})

// ── the wiring, in server.ts ─────────────────────────────────────────────────

test('every inbound site asks before the sign-in code gate, and an edit asks like a new message', () => {
  for (const [name, guard, gate] of [
    ['poll', "if (ownerSessionDoubts(chatId, msg.message, 'poll', msg.message.id) && await ownerSessionRefuses(chatId, msg.message, 'poll', msg.message.id)) continue", "via: 'poll',"],
    ['stream', 'if (ownerSessionDoubts(chatId, view.raw, transport, view.messageId) && await ownerSessionRefuses(chatId, view.raw, transport, view.messageId)) return', "via: 'stream',"],
    ['socket', "if (!admitted && ownerSessionDoubts(doubtChatId, payload, 'socket', messageId)) {", "via: 'ws',"],
  ]) {
    const at = server.indexOf(guard)
    assert.ok(at > 0, `${name}: the check is wired`)
    const until = server.indexOf(gate, at)
    assert.ok(until > at, `${name}: before the sign-in code gate`)
    assert.doesNotMatch(server.slice(at, until), /channelNotify\(|deliverInbound\(/, `${name}: nothing handed over before the check`)
  }
  const edit = cut('async function forwardHumanEdit(', 'async function applyHumanEdit(')
  assert.match(edit, /if \(ownerSessionDoubts\(view\.chatId, view\.raw, `\$\{transport\} edit`, view\.messageId\) && await ownerSessionRefuses\(/)
})

test('every door that reads a tapper hands it over', () => {
  assert.match(server, /if \(announceRefusedIn\(chatId, pollTapperOf\(id\), readTapperStanding\(pollAnswerOf\(id\)\)\)\) \{/)
  assert.match(server, /askAnswered\.filter\(\(id\) => announceRefusedIn\(chatId, pollTapperOf\(id\), readTapperStanding\(pollAnswerOf\(id\)\)\)\)/)
  assert.match(server, /if \(!tapLaneVerdict\.deliver \|\| announceRefusedIn\(chatId, view\.answerPayload\?\.tapperUserId \?\? null, readTapperStanding\(view\.raw\.answerPayload \?\? view\.raw\.answer_payload\)\)\) \{/)
  assert.match(server, /if \(!lane\.deliver \|\| announceRefusedIn\(chatId, readTapperUserId\(mm\.answerPayload\), readTapperStanding\(mm\.answerPayload\)\)\) \{/)
  assert.match(server, /if \(announceRefusedIn\(String\(frame\.chatId\), card\.meta\.user_id \?\? null, card\.meta\.sender_relationship\)\) \{/)
})

test('a permission request reads its turn only while lanes run, once, before the floor and auto approve', () => {
  const now = cut('function requestTurnNow(', '\n/** Pending permission requests')
  assert.match(now, /return lanesOnForThisAgent \? snapshotPermissionTurn\(.*\) : undefined/)
  assert.match(now, /return lanesOnForThisAgent \? null : undefined/)
  const handler = cut('mcp.setNotificationHandler(PermissionRequestSchema', 'function relayPermissionToOwner(')
  const refuse = handler.indexOf('if (ownerToolRefused({')
  assert.ok(refuse > 0 && refuse < handler.indexOf('planFloorRequest(') && refuse < handler.indexOf('if (AUTO_APPROVE) {'))
  assert.match(handler, /return settleFloorRequest\(params, floorPlan, requestTurn\)/)
  assert.match(handler, /return settleElidedFloorRequest\(params, requestTurn\)/)
  assert.match(handler, /return relayPermissionToOwner\(params, requestTurn\)/)
})
