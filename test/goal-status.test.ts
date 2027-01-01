/**
 * The pure goal_status mapper: the five shapes, the lane state machine, and
 * the reason's redact-then-clip contract (stage 6 of the Mission program).
 *
 * Every goal_status line below is a REAL one, copied verbatim out of the
 * stage 6 feasibility gate's own evidence into test/fixtures/:
 *   goal-status-interactive.jsonl  from stage6-gate/claude/evidence/
 *                                  goal-records.jsonl, an interactive PTY
 *                                  session on claude 2.1.278
 *   goal-status-stream-json.jsonl  from stage6-gate/claude/evidence2/
 *                                  transcript-stream-json-input.jsonl,
 *                                  claude -p --input-format stream-json
 * The fifth shape, the impossible verdict, has never been produced by a run:
 * it is built below from the emitter GATE-2 section 5 read out of the binary,
 * and the comment names it so nobody mistakes it for a capture.
 *
 * Mutations these tests are proven against (task C1):
 *   - classify a sentinel row as a check      -> the five shapes test goes red
 *   - accept an isSidechain row               -> the skipped rows test red
 *   - clip the reason before redacting it     -> the redaction test goes red
 *   - wait for a cleared record before a set  -> both superseding tests red
 *   - adopt a condition off a check record    -> the unowned verdict test red
 *   - count every goal row, sentinels included, the way counting Stop
 *     events would    -> the check count test goes red
 *
 * And what the agent did, and who cleared the goal (30 Dec):
 *   - call a repeated call new, or no call    -> the anything new test red
 *   - count talk as work                      -> the ever new words test red
 *   - clip the finding, or leave it unmasked  -> the whole finding test red
 *   - miss the CLI's own row                  -> the giving up test red
 *   - open a lane from a verdict after a clear -> the adopt test red
 */

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'

import {
  GOAL_CONDITION_MAX,
  GOAL_REASON_MAX,
  applyGoalRecords,
  emptyGoalLane,
  extractGoalRecords,
  goalOwnWords,
  goalRestWords,
  parseGoalStatusLine,
  type GoalEffect,
  type GoalStatusRecord,
} from '../lib/goal-status.ts'

const fixture = (name: string): string[] =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')

const INTERACTIVE = fixture('goal-status-interactive.jsonl')
const STREAM_JSON = fixture('goal-status-stream-json.jsonl')
/** The SAME gated session's Stop hook payloads, verbatim out of
 *  stage6-gate/claude/evidence/hooks-interactive.jsonl. They are here as the
 *  counter example, not as input: nothing in this lane reads a hook payload. */
const GATED_RUN_STOPS = fixture('goal-status-stops.jsonl').map(
  (line) => JSON.parse(line) as Record<string, unknown>,
)

const parsedLine = (line: string): GoalStatusRecord => {
  const record = parseGoalStatusLine(line)
  assert.ok(record, `line should parse: ${line.slice(0, 90)}`)
  return record
}

/** The interactive fixture, row by row, in the order the runtime wrote them. */
const SET_DONE = 0
const SET_ACTIVE = 1
const CLEARED_ACTIVE = 2
const SET_GATE = 3
const CHECK_GATE = 4
const MET_GATE = 5
const SET_P = 6

const kindsOf = (effects: GoalEffect[]): string[] => effects.map((e) => e.kind)

// A goal_status row with everything a real row carries except the parts the
// case under test changes. Built from a captured row rather than invented:
// json in, json out, so a field flip stays honest.
const rowFrom = (
  line: string,
  patch: Record<string, unknown> & { _attachment?: Record<string, unknown> },
): string => {
  const entry = JSON.parse(line) as Record<string, unknown>
  const attachment = entry.attachment as Record<string, unknown>
  const { _attachment, ...rest } = patch
  return JSON.stringify({
    ...entry,
    ...rest,
    attachment: { ...attachment, ..._attachment },
  })
}

// ── The five shapes ──────────────────────────────────────────────────────────

test('the five goal_status shapes are parsed from the runtime own rows', () => {
  const records = INTERACTIVE.map(parsedLine)
  assert.deepEqual(
    records.map((r) => r.kind),
    ['set', 'set', 'cleared', 'set', 'check', 'met', 'set'],
    'sentinel true with met false is armed, sentinel true with met true is released',
  )

  const set = records[SET_DONE]!
  assert.match(set.condition, /^the file done\.txt exists/)
  assert.equal(set.reason, null, 'a set sentinel is a state transition, never an evaluation')
  assert.equal(set.iterations, null)
  assert.equal(set.durationMs, null)
  assert.equal(set.tokens, null)
  assert.equal(set.at, Date.parse('2026-09-20T19:35:13.278Z'))

  const cleared = records[CLEARED_ACTIVE]!
  assert.equal(cleared.condition, 'active', '/goal active sets a goal called active, it is not a query')

  const check = records[CHECK_GATE]!
  assert.match(check.reason ?? '', /^The file gate\.txt has not been created yet\./)
  assert.equal(check.iterations, null, 'a not met check reports no turns')
  assert.equal(check.durationMs, null, 'and no time at all')
  assert.equal(check.tokens, null)

  const met = records[MET_GATE]!
  assert.equal(met.iterations, 2)
  assert.equal(met.durationMs, 9211)
  assert.equal(met.tokens, 699)
  assert.match(met.reason ?? '', /^The transcript shows the assistant replied/)

  const stream = STREAM_JSON.map(parsedLine)
  assert.deepEqual(stream.map((r) => r.kind), ['set', 'met'], 'the sdk input path writes the same rows')
  assert.equal(stream[1]!.iterations, 1)
  assert.equal(stream[1]!.durationMs, 13246)
  assert.equal(stream[1]!.tokens, 762)

  // The impossible row, from the emitter itself (GATE-2 section 5):
  //   if (Xe.impossible) yield ln({type:"goal_status", met:false, failed:true,
  //     condition, reason, iterations, durationMs, tokens})
  // No probe run has ever produced one, so this is a build and not a capture.
  const impossible = parsedLine(
    rowFrom(INTERACTIVE[MET_GATE]!, {
      _attachment: {
        met: false,
        failed: true,
        reason: 'The folder is read only, so the file can never be created.',
        iterations: 3,
        durationMs: 12000,
        tokens: 880,
      },
    }),
  )
  assert.equal(impossible.kind, 'impossible', 'failed true is terminal and lost')
  assert.equal(impossible.iterations, 3)
  assert.equal(impossible.durationMs, 12000)
})

// ── Rows this lane must not read ─────────────────────────────────────────────

test('a sidechain row, a foreign row and a half written row are all skipped', () => {
  const sidechain = rowFrom(INTERACTIVE[CHECK_GATE]!, { isSidechain: true })
  assert.equal(parseGoalStatusLine(sidechain), null, 'a goal is main loop only')

  const otherAttachment = rowFrom(INTERACTIVE[CHECK_GATE]!, {
    _attachment: { type: 'selected_lines_in_ide' },
  })
  assert.equal(parseGoalStatusLine(otherAttachment), null)

  for (const junk of ['', '   ', 'not json', '{}', '[]', 'null', '{"type":"user"}']) {
    assert.equal(parseGoalStatusLine(junk), null, `should refuse ${JSON.stringify(junk)}`)
  }

  // A live file's tail: the last line is still being appended.
  const truncated = INTERACTIVE[CHECK_GATE]!.slice(0, 120)
  const chunk = `${INTERACTIVE[SET_GATE]!}\n${INTERACTIVE[CHECK_GATE]!}\n${truncated}`
  const records = extractGoalRecords(chunk, 0)
  assert.deepEqual(records.map((r) => r.kind), ['set', 'check'], 'the half written row is dropped, not thrown on')

  const later = Date.parse('2026-09-20T19:38:56.000Z')
  assert.deepEqual(
    extractGoalRecords(chunk, later).map((r) => r.kind),
    [],
    'a replayed transcript older than the cursor floor never signals',
  )
})

// ── Redact, then clip ────────────────────────────────────────────────────────

test('a judge reason is redacted BEFORE it is clipped', () => {
  // A judge reason quotes tool output, so a real key can land in it. The token
  // starts before the cut and ends after it, so clipping first would leave the
  // live head of a key on the wire with no rule left to match it.
  const token = `ZZtok${'b'.repeat(35)}`
  const head = token.slice(0, 8)
  const padding = `${'The transcript shows the run. '.repeat(6)}It said ok exact. `
  const reason = `${padding}curl -H "Authorization: Bearer ${token}" https://api.example.com and the condition is not satisfied yet.`
  const startsAt = reason.indexOf(token)
  assert.ok(startsAt < GOAL_REASON_MAX, 'the fixture must start the token before the cut')
  assert.ok(startsAt + token.length > GOAL_REASON_MAX, 'and end it after the cut')
  assert.ok(
    GOAL_REASON_MAX - startsAt < 20,
    'and leave too little of it for any rule to match, which is the whole trap',
  )

  const record = parsedLine(rowFrom(INTERACTIVE[CHECK_GATE]!, { _attachment: { reason } }))
  // The mask is itself cut by the clip that follows it, so the proof is that a
  // mask STARTED where the key was and that none of the key survived.
  assert.ok(record.reason!.includes('[redacted:'), 'the key must be masked before the clip')
  assert.ok(!record.reason!.includes(head), 'the head of the key reached the wire')
  assert.ok(record.reason!.length <= GOAL_REASON_MAX, 'and the reason is still within the wire limit')
})

test('the condition is capped at the runtime own limit and is never redacted', () => {
  // The condition is the lane KEY: a set is matched to its checks by this
  // exact text, so masking it would break the match the whole lane turns on.
  const long = 'x'.repeat(GOAL_CONDITION_MAX + 500)
  const record = parsedLine(rowFrom(INTERACTIVE[SET_GATE]!, { _attachment: { condition: long } }))
  assert.equal(record.condition.length, GOAL_CONDITION_MAX)
})

// ── The lane ─────────────────────────────────────────────────────────────────

test('a superseding set with no intervening cleared is accepted and resets the check count', () => {
  // The runtime records a replaced goal as "superseded" in telemetry and
  // appends only the NEW set sentinel. A lane that waits for a cleared row
  // hangs forever, which is why both rows below are real ones in file order.
  const armed = applyGoalRecords(emptyGoalLane(), [
    parsedLine(INTERACTIVE[SET_GATE]!),
    parsedLine(INTERACTIVE[CHECK_GATE]!),
  ])
  assert.equal(armed.next.checks, 1)
  assert.equal(armed.next.lastVerdict, 'not_yet')

  const superseded = applyGoalRecords(armed.next, [parsedLine(INTERACTIVE[SET_P]!)])
  assert.ok(kindsOf(superseded.effects).includes('goal_set'), 'the new set is accepted')
  assert.match(superseded.next.condition ?? '', /^the file p\.txt exists/)
  assert.equal(superseded.next.checks, 0, 'the check counter belongs to the goal, not the session')
  assert.equal(superseded.next.lastReason, null)
  assert.equal(superseded.next.lastVerdict, null)
  assert.equal(superseded.next.closed, false)
})

test('a set with a different condition closes the lane that was open', () => {
  const armed = applyGoalRecords(emptyGoalLane(), [parsedLine(INTERACTIVE[SET_GATE]!)])
  const superseded = applyGoalRecords(armed.next, [parsedLine(INTERACTIVE[SET_P]!)])
  assert.deepEqual(
    kindsOf(superseded.effects),
    ['goal_cleared', 'goal_set'],
    'the old lane is closed first, so the mission it owned stops collecting verdicts',
  )
  const closed = superseded.effects[0] as Extract<GoalEffect, { kind: 'goal_cleared' }>
  assert.match(closed.condition, /^the file gate\.txt exists/, 'the cleared effect names the OLD condition')

  // The same condition set again is the same lane re-armed, not a new one.
  const rearmed = applyGoalRecords(armed.next, [parsedLine(INTERACTIVE[SET_GATE]!)])
  assert.deepEqual(kindsOf(rearmed.effects), ['goal_set'])
})

test('a verdict for a condition this lane does not own is ignored', () => {
  // A check can only ever belong to the goal that is armed. Adopting one would
  // attach another session's verdict to this owner's mission.
  const armed = applyGoalRecords(emptyGoalLane(), [parsedLine(INTERACTIVE[SET_P]!)])
  const stray = applyGoalRecords(armed.next, [parsedLine(INTERACTIVE[CHECK_GATE]!)])
  assert.deepEqual(kindsOf(stray.effects), [], 'no effect at all')
  assert.equal(stray.next.checks, 0)
  assert.match(stray.next.condition ?? '', /^the file p\.txt exists/, 'and the armed lane is untouched')

  const unarmed = applyGoalRecords(emptyGoalLane(), [parsedLine(INTERACTIVE[CHECK_GATE]!)])
  assert.deepEqual(kindsOf(unarmed.effects), [], 'a verdict with no set before it arms nothing')
  assert.equal(unarmed.next.condition, null)
})

test('the whole interactive session folds into the effects the shell writes', () => {
  const records = INTERACTIVE.map(parsedLine)
  const { next, effects } = applyGoalRecords(emptyGoalLane(), records)
  assert.deepEqual(kindsOf(effects), [
    'goal_set', // done.txt armed
    'goal_cleared', // superseded by /goal active, with no cleared row of its own
    'goal_set',
    'goal_cleared', // /goal clear
    'goal_set', // gate.txt armed
    'goal_check',
    'goal_met',
    'goal_set', // p.txt armed
  ])

  const check = effects[5] as Extract<GoalEffect, { kind: 'goal_check' }>
  assert.equal(check.verdict, 'not_yet')
  assert.equal(check.check, 1, 'the first check since the set')

  const met = effects[6] as Extract<GoalEffect, { kind: 'goal_met' }>
  assert.equal(met.check, 2, 'the runtime own iterations count wins when it reports one')
  assert.equal(met.durationMs, 9211)
  assert.equal(met.tokens, 699)

  assert.match(next.condition ?? '', /^the file p\.txt exists/)
  assert.equal(next.closed, false, 'the last row armed a new goal')
})

test('the check count comes from the goal rows and never from the Stop hooks', () => {
  // A Stop fires with or without a goal check, so counting Stops over reports
  // the owner's turns and would trip a 20 turn cap on a goal that was only
  // checked twice. Both captures below come from ONE real gated session.
  assert.equal(GATED_RUN_STOPS.length, 3, 'the gated run fired three Stop hooks')
  assert.ok(
    GATED_RUN_STOPS.some((stop) => stop.stop_hook_active === false),
    'and at least one of them ran with no goal loop driving it',
  )

  // The /goal active lane in that same session: armed, then released, with no
  // evaluation between the two, while Stop hooks kept firing around it.
  const activeLane = applyGoalRecords(emptyGoalLane(), [
    parsedLine(INTERACTIVE[SET_ACTIVE]!),
    parsedLine(INTERACTIVE[CLEARED_ACTIVE]!),
  ])
  assert.deepEqual(kindsOf(activeLane.effects), ['goal_set', 'goal_cleared'])
  assert.equal(activeLane.next.checks, 0, 'a goal nobody evaluated has used no turns')

  // The gate.txt lane in that same session: one not met check and one terminal.
  const gateLane = applyGoalRecords(emptyGoalLane(), [
    parsedLine(INTERACTIVE[SET_GATE]!),
    parsedLine(INTERACTIVE[CHECK_GATE]!),
    parsedLine(INTERACTIVE[MET_GATE]!),
  ])
  assert.equal(gateLane.next.checks, 2, 'two non sentinel rows, which is what iterations counts')
  assert.notEqual(
    gateLane.next.checks,
    GATED_RUN_STOPS.length,
    'the session Stop count is not this goal turn count, and never was',
  )
})

test('a met row closes the lane and a later clear adds nothing', () => {
  const run = applyGoalRecords(emptyGoalLane(), [
    parsedLine(INTERACTIVE[SET_GATE]!),
    parsedLine(INTERACTIVE[CHECK_GATE]!),
    parsedLine(INTERACTIVE[MET_GATE]!),
  ])
  assert.equal(run.next.closed, true)
  assert.equal(run.next.lastVerdict, 'met')

  const cleared = rowFrom(INTERACTIVE[MET_GATE]!, { _attachment: { sentinel: true } })
  const after = applyGoalRecords(run.next, [parsedLine(cleared)])
  assert.deepEqual(kindsOf(after.effects), [], 'the auto clear of a goal already reported met is not a second event')
})

// ── What the agent did between two checks ────────────────────────────────────
//
// The rows below have the shape the CLI wrote on 2.1.358, driven in tmux
// against a scripted API, with every word invented.

const AT = (s: number) => new Date(Date.UTC(2026, 11, 30, 12, 0, s)).toISOString()
const GOAL = 'the price list is published'
const goalRow = (s: number, attachment: Record<string, unknown>) =>
  JSON.stringify({ type: 'attachment', timestamp: AT(s), attachment: { type: 'goal_status', condition: GOAL, ...attachment } })
const setRow = (s: number) => goalRow(s, { met: false, sentinel: true })
const clearedRow = (s: number) => goalRow(s, { met: true, sentinel: true })
const checkRow = (s: number, reason = 'The owner has not answered.') => goalRow(s, { met: false, reason })
const toolRow = (s: number, name: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: AT(s),
    message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${s}`, name, input: { command: 'ls' } }] },
    ...over,
  })
const FLOOR = Date.UTC(2026, 11, 30, 12, 0, 0)

/** Fold transcript lines, one chunk per argument, as the lane reads them. */
const fold = (...chunks: string[][]) => {
  let state = emptyGoalLane()
  const effects: GoalEffect[] = []
  const clears: Array<{ condition: string; by: string }> = []
  for (const chunk of chunks) {
    const out = applyGoalRecords(state, extractGoalRecords(chunk.join('\n') + '\n', FLOOR))
    state = out.next
    effects.push(...out.effects)
    clears.push(...out.clears.map(({ condition, by }) => ({ condition, by })))
  }
  return { state, effects, clears }
}
const didOf = (effects: GoalEffect[]) =>
  effects.flatMap((e) => (e.kind === 'goal_check' ? [e.did] : []))

/** Chats and agents, made up here: only which is which counts. */
const [HERE, THERE, ELSEWHERE, ONE, OTHER] = Array.from({ length: 5 }, (_, i) => i + 1) as [number, number, number, number, number]

const callRow = (s: number, name: string, input: unknown) =>
  toolRow(s, name, { message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${s}`, name, input }] } })

test('a check knows whether the agent did anything new since the one before it', () => {
  // In real sessions an agent that waits runs the one command it has run
  // before, for up to 45 checks, and one that works never does.
  const { effects } = fold([
    setRow(1),
    checkRow(2), // it only wrote words
    toolRow(3, 'Bash'), checkRow(4), // a first look
    ...[5, 6, 7, 8].map((s) => toolRow(s, 'Bash')), checkRow(9), // the same look, however often
    callRow(10, 'Bash', { command: 'ls docs' }), checkRow(11), // another one is new
    toolRow(12, 'Read'), checkRow(13), // the same input to another tool is, too
    toolRow(14, 'Bash'), callRow(15, 'Bash', { command: 'ls docs' }), checkRow(16),
    checkRow(17), // counted from the last check, never from the start
  ])
  assert.deepEqual(didOf(effects), ['nothing', 'new', 'again', 'new', 'new', 'again', 'nothing'])
})

test('telling people it still waits, in ever new words, is not work', () => {
  const { effects } = fold([
    setRow(1),
    callRow(2, 'mcp__bgos__reply', { text: 'Still waiting for you.' }), checkRow(3),
    callRow(4, 'mcp__plugin_hoai_bgos__reply', { text: 'No answer yet.' }), checkRow(5),
    callRow(6, 'mcp__bgos__set_goal_waiting', { reason: 'They are looking at it.' }), checkRow(7),
    callRow(8, 'ScheduleWakeup', { reason: 'It may be there in an hour.' }), callRow(9, 'TodoWrite', { todos: ['wait'] }), checkRow(10),
    callRow(11, 'mcp__other__reply', { text: 'Hello.' }), checkRow(12), // not this plugin's
  ])
  assert.deepEqual(didOf(effects), ['again', 'again', 'again', 'again', 'new'])
})

test('a message to somebody new, or with something new in it, is work; the same one again is not', () => {
  const sent = (...messages: Array<[string, Record<string, unknown>]>) => didOf(fold([
    setRow(1), ...messages.flatMap(([name, input], i) => [callRow(2 * i + 2, `mcp__plugin_hoai_bgos__${name}`, input), checkRow(2 * i + 3)]),
  ]).effects)
  const peer = (target_assistant_id: number, text: string, how = {}): [string, Record<string, unknown>] =>
    ['send_to_peer', { target_assistant_id, text, ...how }]
  assert.deepEqual(sent(
    peer(ONE, 'Please draw the icons.'), peer(OTHER, 'Please draw the icons.'), peer(ONE, 'The icons need a dark version too.'),
    peer(ONE, 'Please draw the icons.'), peer(OTHER, 'Please draw the icons.', { parent_message_id: 1, wait_for_reply: true, timeout_seconds: 20 }),
    peer(OTHER, 'Please draw the icons.', { parent_message_id: 2, turn_state: 'final' }),
    peer(String(OTHER) as never, 'Please draw the icons.'),
  ), ['new', 'new', 'new', 'again', 'again', 'again', 'again'], 'which message it answers and how long it waits is not what it says')

  const say = (text: string, how = {}): [string, Record<string, unknown>] => ['meeting_reply', { meeting_id: 1, text, ...how }]
  assert.deepEqual(
    sent(say('Pricing: we keep it.'), say('Hiring: two people.'), say('PASS'), say('PASS', { next_speaker_id: OTHER, yield_only: true })),
    ['new', 'new', 'new', 'again'],
  )

  const ask = (text: string, how = {}): [string, Record<string, unknown>] =>
    ['ask_user_input', { chat_id: String(HERE), questions: [{ text, options: [{ label: 'Yes', value: 'y' }, { label: 'No', value: 'n' }] }], ...how }]
  assert.deepEqual(sent(ask('Do you ship abroad?'), ask('Do you take cards?'), ask('Do you take cards?', { wait_seconds: 60 })), ['new', 'new', 'again'])
})

test('a reply says how things stand, so it is work only in a chat it had not written in', () => {
  const reply = (s: number, chat_id: string | number, text: string) => callRow(s, 'mcp__bgos__reply', { chat_id, text })
  const { effects } = fold([
    setRow(1),
    reply(2, String(HERE), 'I need your yes.'), checkRow(3), reply(4, HERE, 'Still nothing I can do.'), checkRow(5),
    reply(6, THERE, 'The new prices start on Monday.'), checkRow(7), reply(8, ELSEWHERE, 'The new prices start on Monday.'), checkRow(9),
    reply(10, HERE, 'I am waiting.'), reply(11, THERE, 'I am waiting.'), checkRow(12),
  ])
  assert.deepEqual(didOf(effects), ['again', 'again', 'new', 'new', 'again'])
})

test('a command is the same one however it is described this time', () => {
  const look = (s: number, description: string, command = 'gh pr checks 12') => callRow(s, 'Bash', { command, description })
  const { effects } = fold([
    setRow(1), look(2, 'Check the pull request'), checkRow(3), look(4, 'See whether the checks passed'), checkRow(5),
    look(6, 'Check the pull request', 'gh pr checks 13'), checkRow(7),
  ])
  assert.deepEqual(didOf(effects), ['new', 'again', 'new'])

  const edits = ['a.ts', 'b.ts'].flatMap((path, i) => [
    callRow(2 * i + 2, 'str_replace_editor', { command: 'str_replace', path }), checkRow(2 * i + 3),
  ])
  assert.deepEqual(didOf(fold([setRow(1), ...edits]).effects), ['new', 'new'], 'only of a shell is the command all there is')
})

test('a goal set again starts its own list of calls', () => {
  const { effects } = fold([setRow(1), toolRow(2, 'Bash'), checkRow(3), setRow(4), toolRow(5, 'Bash'), checkRow(6)])
  assert.deepEqual(didOf(effects), ['new', 'new'])
})

test('clears and sets keep the order they happened in', () => {
  const { effects, clears } = applyGoalRecords(
    emptyGoalLane(), extractGoalRecords([setRow(1), clearedRow(2), setRow(3), checkRow(4), clearedRow(5)].join('\n'), FLOOR),
  )
  assert.deepEqual(kindsOf(effects), ['goal_set', 'goal_cleared', 'goal_set', 'goal_check', 'goal_cleared'])
  assert.deepEqual(clears.map(({ before }) => before), [1, 4], 'each just before its own feed line')
})

test('work read in one poll counts for a check read in the next', () => {
  const { effects } = fold([setRow(1), checkRow(2), toolRow(3, 'Write')], [toolRow(4, 'Read')], [checkRow(5)])
  assert.deepEqual(didOf(effects), ['nothing', 'new'])
})

test('only this session own calls are its work, and a tool name in plain words is not a call', () => {
  const { effects } = fold([
    setRow(1),
    toolRow(2, 'Edit', { isSidechain: true }),
    JSON.stringify({ type: 'user', timestamp: AT(3), message: { role: 'user', content: 'say "type":"tool_use","name":"Edit"' } }),
    '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit"', // the half written last line
    checkRow(4),
  ])
  assert.deepEqual(didOf(effects), ['nothing'])
})

test('a check carries its whole finding beside the clipped reason, both masked', () => {
  const key = `sk-ant-api03-${'A1b2C3d4'.repeat(6)}`
  const long = `The page is not published. ${'The owner has the draft and has not answered yet. '.repeat(12)}It quotes ${key} once.`
  const { effects } = fold([setRow(1), checkRow(2, long)])
  const check = effects.find((e) => e.kind === 'goal_check') as Extract<GoalEffect, { kind: 'goal_check' }>
  assert.ok(check.reason.length <= GOAL_REASON_MAX, 'the card line stays short')
  assert.match(check.finding, /^The page is not published\..*once\.$/, 'the finding is read to its end')
  assert.ok(!check.finding.includes(key), 'and never carries a key')
})

// ── Who ended the goal ───────────────────────────────────────────────────────

/** The CLI's own row after it cleared a goal itself, the same millisecond. */
const givenUpRow = (s: number, why: string) =>
  JSON.stringify({
    type: 'system', subtype: 'informational', isMeta: false, timestamp: AT(s),
    content: `Goal cleared after an unrecoverable error (${why}): "${GOAL}". Run /goal again to continue.`,
  })

test('a cleared goal is noted, and the CLI giving up on it is told apart from a typed clear', () => {
  // Typed while a turn runs, a clear leaves this one row and nothing else.
  assert.deepEqual(fold([setRow(1), clearedRow(2)]).clears, [{ condition: GOAL, by: 'typed' }])
  for (const why of ['authentication failed', 'context limit reached', 'credit balance too low']) {
    const both = [{ condition: GOAL, by: 'typed' }, { condition: GOAL, by: 'cli' }]
    assert.deepEqual(fold([setRow(1), clearedRow(2), givenUpRow(2, why)]).clears, both, why)
    assert.deepEqual(fold([setRow(1), clearedRow(2)], [givenUpRow(2, why)]).clears, both, `${why}, read a poll later`)
  }
  assert.deepEqual(
    fold([setRow(1), clearedRow(2), setRow(3), givenUpRow(4, 'authentication failed')]).clears,
    [{ condition: GOAL, by: 'typed' }],
    'a goal set since is not the one it gave up on',
  )
})

test('a goal that another one replaced, or that was met, was not cleared', () => {
  const other = JSON.stringify({
    type: 'attachment', timestamp: AT(3), attachment: { type: 'goal_status', met: false, sentinel: true, condition: 'another goal' },
  })
  assert.deepEqual(fold([setRow(1), other]).clears, [])
  assert.deepEqual(fold([setRow(1), goalRow(2, { met: true, reason: 'done', iterations: 1 }), clearedRow(3)]).clears, [])
})

test('a clear is noted also when the goal was set before this daemon started', () => {
  assert.deepEqual(fold([clearedRow(2)]).clears, [{ condition: GOAL, by: 'typed' }])
  assert.deepEqual(kindsOf(fold([clearedRow(2)]).effects), [], 'with no lane open there is no feed line to write')
})

// ── A goal that was running before this daemon ───────────────────────────────

test('asked to adopt, a check with no set before it opens the lane of the goal it names', () => {
  const records = extractGoalRecords([checkRow(2), checkRow(3)].join('\n') + '\n', FLOOR)
  const { next, effects } = applyGoalRecords(emptyGoalLane(), records, { adopt: true })
  assert.deepEqual(kindsOf(effects), ['goal_set', 'goal_check', 'goal_check'])
  assert.equal((effects[0] as Extract<GoalEffect, { kind: 'goal_set' }>).adopted, true)
  assert.equal(next.condition, GOAL)
  assert.equal(next.checks, 2)

  const open = applyGoalRecords(emptyGoalLane(), extractGoalRecords(setRow(1) + '\n', FLOOR)).next
  const stray = JSON.stringify({
    type: 'attachment', timestamp: AT(3), attachment: { type: 'goal_status', met: false, condition: 'another goal', reason: 'x' },
  })
  const other = applyGoalRecords(open, extractGoalRecords(stray + '\n', FLOOR), { adopt: true })
  assert.deepEqual(kindsOf(other.effects), [], 'a lane that holds a goal adopts no other')

  const only = applyGoalRecords(emptyGoalLane(), records, { adopt: 'another goal' })
  assert.deepEqual(kindsOf(only.effects), [], 'asked for one goal, a check of another opens nothing')
  const over = applyGoalRecords(open, extractGoalRecords([clearedRow(2), checkRow(3)].join('\n'), FLOOR), { adopt: true })
  assert.deepEqual(kindsOf(over.effects), ['goal_cleared'], 'and a verdict that came in after the clear revives nothing')
  const again = applyGoalRecords(open, extractGoalRecords([clearedRow(2), checkRow(3)].join('\n'), FLOOR), { adopt: GOAL })
  assert.deepEqual(kindsOf(again.effects), ['goal_cleared', 'goal_set', 'goal_check'], 'unless that goal is being set again')
})

// ── The words that end a goal once every open mini goal waits ────────────────

test('a goal typed with the rest words is known by its owner words, and ends as resting only when that is why', () => {
  const words = 'The price list is live'
  const typed = `${words}${goalRestWords(41)}`
  const rests = [{ condition: 'The shop is open', rest: 41 }, { condition: words, rest: 41 }]
  assert.deepEqual(goalOwnWords(typed, rests), { condition: words, rest: 41 })
  for (const other of [words, `${typed}.`, typed.replace('#41', '#42'), `The shop${typed.slice(words.length)}`]) {
    assert.deepEqual(goalOwnWords(other, rests), { condition: other }, 'this lane did not type it')
  }
  assert.deepEqual(goalOwnWords(typed, []), { condition: typed })

  const row = (s: number, attachment: object) =>
    JSON.stringify({ type: 'attachment', timestamp: AT(s), attachment: { type: 'goal_status', condition: typed, ...attachment } })
  const run = (last: object, waits = false, condition = typed, known = rests) => applyGoalRecords(emptyGoalLane(), extractGoalRecords([
    row(1, { condition, met: false, sentinel: true }), row(2, { condition, met: false, reason: 'Not yet.' }),
    row(3, { condition, met: true, reason: 'Both wait.', iterations: 2, ...last }),
  ].join('\n'), 0), { waits, rests: known })
  const byRule = { unfinished: true }
  const ended = run(byRule)
  assert.deepEqual(ended.effects.map(({ kind, condition }) => [kind, condition]), [['goal_set', words], ['goal_check', words], ['goal_rests', words]])
  assert.deepEqual(ended.effects.at(-1), { kind: 'goal_rests', condition: words, rest: 41, verdict: 'not_yet', reason: 'Both wait.', finding: 'Both wait.', check: 2, did: 'nothing', at: Date.parse(AT(3)) })
  assert.deepEqual([ended.next.closed, ended.next.checks, ended.clears], [true, 2, []])
  assert.equal(run({}, true).effects.at(-1)!.kind, 'goal_rests', 'every goal waits, whatever the judge forgot to say')
  assert.equal(run({}).effects.at(-1)!.kind, 'goal_met')
  assert.equal(run(byRule, true, words).effects.at(-1)!.kind, 'goal_met', 'a stop rule of the owner own ends a goal as it always did')
  assert.deepEqual(run(byRule, true, typed, []).effects.at(-1), { kind: 'goal_met', condition: typed, reason: 'Both wait.', check: 2, iterations: 2, durationMs: null, tokens: null, at: Date.parse(AT(3)) }, 'also when it is our sentence, written by them')
})

test('two goals are one goal only when their full lines are the same', () => {
  const words = 'The price list is live'
  const [ours, other] = [41, 42].map((id) => `${words}${goalRestWords(id)}`) as [string, string]
  const rests = [{ condition: words, rest: 41 }]
  const row = (s: number, condition: string, attachment: object) =>
    JSON.stringify({ type: 'attachment', timestamp: AT(s), attachment: { type: 'goal_status', condition, ...attachment } })
  const set = (s: number, condition: string) => row(s, condition, { met: false, sentinel: true })
  const fold = (lines: string[], options: object = {}) => applyGoalRecords(emptyGoalLane(), extractGoalRecords(lines.join('\n'), 0), { rests, ...options })
  const told = ({ effects }: ReturnType<typeof fold>) => effects.map(({ kind, at, ...rest }: any) => [kind, rest.condition, rest.rest, rest.own])

  assert.deepEqual(told(fold([set(1, ours), set(2, ours)])), [['goal_set', words, 41, undefined], ['goal_set', words, 41, undefined]])
  assert.deepEqual(told(fold([set(1, ours), set(2, other)])), [
    ['goal_set', words, 41, undefined], ['goal_cleared', words, 41, undefined], ['goal_set', other, undefined, undefined],
  ])
  assert.deepEqual(told(fold([set(1, ours), set(2, words)])), [
    ['goal_set', words, 41, undefined], ['goal_cleared', words, 41, true], ['goal_set', words, undefined, undefined],
  ], 'the owner words again without their ending: nobody cleared them')
  assert.deepEqual(told(fold([set(1, ours), set(2, other)], { rests: [...rests, { condition: words, rest: 42 }] })), [
    ['goal_set', words, 41, undefined], ['goal_cleared', words, 41, undefined], ['goal_set', words, 42, undefined],
  ], 'the goal of another mission with the same words is another goal')

  const late = fold([set(1, other), row(2, ours, { met: false, reason: 'Not yet.' }), row(3, ours, { met: true, reason: 'Done.' }), row(4, ours, { met: true, sentinel: true })])
  assert.deepEqual([told(late), late.clears, late.next.condition], [[['goal_set', other, undefined, undefined]], [], other], 'what is read of the one before touches nothing')
  const check = [row(2, ours, { met: false, reason: 'Not yet.' })]
  assert.deepEqual(told(fold(check, { adopt: words })), [], 'nor does its check answer for a line with other words')
  assert.deepEqual(told(fold(check, { adopt: ours })).map(([kind]) => kind), ['goal_set', 'goal_check'])
  const cleared = fold([row(1, ours, { met: true, sentinel: true })])
  assert.deepEqual(cleared.clears, [{ condition: words, by: 'typed', before: 0 }], 'a clear of a goal from before this start names it by its words')
})
