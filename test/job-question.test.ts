// mission_id on everything that asks the owner something: the field, what goes out on the row, and the one mission a
// turn works on (lib/job-question.ts). The ask, reply and plan cases of server.ts are run as they are in
// test/personal-feed.daemon.test.ts.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { JOB_MISSION_FIELD, TurnMissions, askedMission, jobQuestionMeta } from '../lib/job-question.ts'
import { buildPermissionRequestBody } from '../lib/permission-relay.ts'
import { buildPlanCardPayload, buildPlanSupersedeBody, isPlanCardPayload } from '../lib/plan-card.ts'
import { OWNER, agentHost, ownerFrame, recipientFrame } from './helpers/private-turn-host.ts'

const server = readFileSync('server.ts', 'utf8').replace(/\r\n/g, '\n')
const row = { eventMeta: { source: 'job-question', title: 'Question', payload: { missionId: 541 } } }

test('ask_user_input, reply and propose_plan each offer mission_id in the same words', () => {
  assert.equal(JOB_MISSION_FIELD.description, 'The mission this is about, when the feed gave you its number. Your owner then finds the question on that task.')
  assert.equal(JOB_MISSION_FIELD.type, 'integer')
  for (const [name, required] of [['reply', "required: ['chat_id'],"], ['propose_plan', "required: ['chat_id', 'title', 'steps'],"], ['ask_user_input', "required: ['chat_id', 'questions'],"]] as const) {
    const start = server.indexOf(`      name: '${name}',`)
    const schema = server.slice(start, server.indexOf(`        ${required}`, start))
    assert.ok(start > 0 && schema.length > 100, name)
    assert.match(schema, /\n          mission_id: JOB_MISSION_FIELD,\n/, name)
  }
})

test('a mission number is a whole number above 0 and nothing else', () => {
  assert.equal(askedMission(541), 541)
  for (const bad of [0, -1, 1.5, 1e30, '541', null, {}, Number.NaN]) assert.equal(askedMission(bad), null, String(bad))
})

test('the row carries the mission as the server reads it, and nothing at all without one', () => {
  assert.deepEqual(jobQuestionMeta(541), row)
  assert.deepEqual(jobQuestionMeta(undefined), {})
})

test('a plan adds missionId to the payload it already sends, and keeps it when a revision retires it', () => {
  const plan = { title: 'Book the class', steps: [{ text: 'Book' }] }
  const identity = { planId: 'plan-1', revision: 1 }
  const built = buildPlanCardPayload({ ...plan, missionId: 541 }, identity)
  assert.ok(built.ok)
  assert.equal(built.payload.missionId, 541)
  assert.ok(isPlanCardPayload(built.payload))
  assert.equal((buildPlanSupersedeBody(built.payload) as any).eventMeta.payload.missionId, 541)
  const without = buildPlanCardPayload(plan, identity)
  assert.ok(without.ok && !('missionId' in without.payload))
})

test('an approval carries the mission beside its approvalMeta, and is byte for byte as before without one', () => {
  const input = { chatId: 9, requestId: 'abcde', toolName: 'Bash', description: 'Run it', inputPreview: '{"command":"ls"}' }
  const before = buildPermissionRequestBody(input)
  assert.ok(!('eventMeta' in before))
  assert.deepEqual(buildPermissionRequestBody({ ...input, missionId: 541 }), { ...before, ...row })
})

test('a turn works on one mission only while it named exactly one', () => {
  const missions = new TurnMissions()
  const turn = { turnId: 'a', cliTurn: 'cli-1' }
  assert.equal(missions.single(turn), undefined)
  missions.note(turn, 541)
  missions.note({ turnId: 'b', cliTurn: 'cli-1' }, 541)
  assert.equal(missions.single(turn), 541)
  assert.equal(missions.single({ turnId: 'a', cliTurn: 'cli-2' }), undefined, 'the next turn names its own')
  missions.note(turn, 542)
  assert.equal(missions.single(turn), undefined, 'two missions: no card claims either')
  missions.note(null, 7)
  assert.equal(missions.single(null), undefined)
})

test("a yes in the feed gives its turn the mission it names, and only the owner's yes does", async (t) => {
  const yes = (kind: string, actingUserId: string) => ({
    ...ownerFrame('Sam said yes.'), senderType: 'system', messageType: 'event',
    eventMeta: { source: 'scheduler', title: 'Book the class', payload: { kind, cardId: 31, missionId: 541, actingUserId } },
  })
  for (const [kind, who, mission] of [
    ['personal_feed_yes', OWNER, 541], ['personal_feed_yes_removed', OWNER, undefined], ['personal_feed_yes', 'user_recipient900', undefined],
  ] as const) {
    const host = agentHost(t)
    host.submit(host.card(yes(kind, who)))
    const turn = host.tracker.current({ markerPaths: host.markerPaths })
    assert.equal(turn?.actingUserId, who, kind)
    assert.equal(turn?.missionId, mission, `${kind} ${who}`)
    assert.equal(new TurnMissions().single(turn), mission)
  }
  // A person's own words never name one, whatever meta a frame carries.
  const host = agentHost(t)
  host.submit(host.card({ ...recipientFrame('hello'), eventMeta: yes('personal_feed_yes', OWNER).eventMeta }))
  assert.equal(host.tracker.current({ markerPaths: host.markerPaths })?.missionId, undefined)
})

test('server.ts reads the mission of a turn where an approval is posted, and never for a group lane', () => {
  assert.match(server, /missionId: approvalMission\(request_id, String\(chatId\)\),/)
  assert.match(server, /return groupPermissionVerdicts\.has\(requestId\) \|\| !mainChatIds\.includes\(chatId\) \? undefined : turnMissions\.single\(ownerTurnNow\(\)\)/)
  const resolve = server.slice(server.indexOf('async function resolveMissionId('), server.indexOf('\nfunction resolveAuthorizedChat('))
  assert.match(resolve, /const turn = personal \? null : ownerTurnNow\(\)/)
})
