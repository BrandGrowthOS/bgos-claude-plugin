/**
 * An agent stuck on Claude Code's usage limit picker (BGOS mission 559, lane
 * stucklimit1). On 6 Dec 2026 an agent sat a day and a half on the picker
 * "You've hit your weekly limit · resets Dec 11 at 10pm (Asia/Dubai)" while
 * its owner was told only that it "has not answered a direct check".
 *
 * The fixture is a faithful copy of that agent's transcript around the limit:
 * the same CLI version (2.1.335), the same envelope, text, structured reset
 * (`resetsAt` 1797012000 = 2026-12-11T18:00:00Z) and the same shape after it
 * (only `queue-operation` lines while the picker is up: the picker writes
 * nothing). Ids, folders and request ids are neutral; nothing here is the
 * real agent's.
 *
 * Run with:  node --import tsx --test test/stuck-limit.test.ts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { CLAUDE_USAGE_LIMIT_CODE, LOGIN_OK, heartbeatClaudeAccountError } from '../lib/claude-login.ts'
import { DEAF_PROBE_GRACE_WINDOWS, deafSessionAction } from '../lib/channel-liveness.ts'
import { readLimitScreen } from '../lib/limit-screen.mjs'
import { RestingWatcher, resolveRestingTick, updateObserved } from '../lib/resting.ts'
import { limitScreenMayBeOpen, parseEtimeMs, standingLimitFromTail, standingLimitSignal } from '../lib/stuck-limit.ts'
import { mungeCwd } from '../lib/usage-report.ts'
import { parseTranscriptTail } from '../lib/watcher-checkup.mjs'
import { scratchDir } from './helpers/scratch-dirs.ts'

const LIMIT_AT = '2026-12-06T01:48:26.755Z'
const LIMIT_AT_MS = Date.parse(LIMIT_AT)
const RESET_ISO = '2026-12-11T18:00:00.000Z'
const LIMIT_TEXT = "You've hit your weekly limit · resets Dec 11 at 10pm (Asia/Dubai)"
/** When the owner was told only "has not answered a direct check" (a day and a half on). */
const NOTICE_AT_MS = Date.parse('2026-12-07T10:37:36.139Z')

const SESSION = '0b1d2c3e-0000-4000-8000-000000000001'

function realTurn(at: string, text = 'Done, the summary is in the chat.'): string {
  return JSON.stringify({
    parentUuid: null,
    isSidechain: false,
    type: 'assistant',
    uuid: `u-${at}`,
    timestamp: at,
    message: { model: 'claude-opus-5-5', id: `msg-${at}`, type: 'message', role: 'assistant', content: [{ type: 'text', text }] },
    sessionId: SESSION,
  })
}

/** The CLI 2.1.335 record, field for field as the real one, ids neutral. */
function limitRecord(at = LIMIT_AT, text = LIMIT_TEXT, resetsAt: number | null = 1797012000): string {
  const info = resetsAt === null ? {} : { resetsAt }
  return JSON.stringify({
    parentUuid: 'p-0001',
    isSidechain: false,
    type: 'assistant',
    uuid: `l-${at}`,
    timestamp: at,
    message: {
      model: '<synthetic>',
      role: 'assistant',
      stop_reason: 'stop_sequence',
      type: 'message',
      usage: { input_tokens: 0, output_tokens: 0 },
      content: [{ type: 'text', text }],
    },
    requestId: 'req_neutral',
    apiError: 'usage_limit_reached',
    apiErrorParams: { rate_limit_info: { status: 'rejected', ...info, rateLimitType: 'seven_day' }, plan_limit_line: text },
    quotaLimits: { status: 'rejected', ...info, rateLimitType: 'seven_day' },
    error: 'rate_limit',
    isApiErrorMessage: true,
    apiErrorStatus: 429,
    apiErrorType: 'rate_limit_error',
    version: '2.1.335',
    sessionId: SESSION,
  })
}

function queued(at: string): string {
  return JSON.stringify({
    type: 'queue-operation',
    operation: 'enqueue',
    timestamp: at,
    sessionId: SESSION,
    content: '<channel source="bgos" chat_id="1" message_id="2" sender_type="user">Are you there?</channel>',
  })
}

/** The tail as it stood when the owner was told (the picker writes nothing; only the queue grows). */
const TAIL_AT_NOTICE = [
  realTurn('2026-12-06T01:32:35.121Z'),
  limitRecord(),
  queued('2026-12-06T05:00:26.731Z'),
  queued('2026-12-07T05:00:19.668Z'),
  queued('2026-12-07T10:17:09.807Z'),
  queued('2026-12-07T10:25:36.069Z'),
  '',
].join('\n')

/** The picker as Claude Code draws it over that record (same rows, same order, the pointer on row 1). */
const SCREEN = [
  '⏺ Done, the summary is in the chat.',
  '',
  `  ⎿  ${LIMIT_TEXT}`,
  '',
  '╭──────────────────────────────────────────────────────────────╮',
  '│ What do you want to do?                                      │',
  '│                                                              │',
  '│ ❯ 1. Stop and wait for limit to reset                        │',
  '│   2. Wait here, then continue automatically at Dec 11 at 10pm│',
  '│   3. Switch to usage credits                                 │',
  '│                                                              │',
  '│ Enter to confirm · Esc to cancel                             │',
  '╰──────────────────────────────────────────────────────────────╯',
].join('\n')

function projectWith(lines: string): { home: string; cwd: string; file: string } {
  const home = scratchDir('stucklimit-')
  const cwd = '/agents/achilles-like'
  const dir = join(home, 'projects', mungeCwd(cwd))
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${SESSION}.jsonl`)
  writeFileSync(file, lines)
  return { home, cwd, file }
}

// -- Goal 1: what each reader makes of the real screen and transcript -------------------------

test('goal 1: a daemon running when the limit lands reports claude_usage_limit with the reset (what the real log shows)', () => {
  const { home, cwd, file } = projectWith(realTurn('2026-12-06T01:32:35.121Z') + '\n')
  const watcher = new RestingWatcher(cwd, home, 'Asia/Dubai')
  appendFileSync(file, limitRecord() + '\n')
  // The real daemon logged its report 19 s after the record (01:48:45Z).
  const now = LIMIT_AT_MS + 19_000
  const signal = watcher.scan(now)
  assert.equal(signal?.type, 'limit')
  const episode = updateObserved(null, signal, now)
  assert.deepEqual(episode, { resetAt: RESET_ISO, synthetic: false })
  const error = heartbeatClaudeAccountError({ login: LOGIN_OK, resting: episode, now })
  assert.equal(error?.code, CLAUDE_USAGE_LIMIT_CODE)
  assert.match(error!.message, /resetting at 2026-12-11T18:00:00\.000Z/)
})

test('goal 1: the watcher check up and the screen reader both see the limit a day and a half on (not a dialog shape gap)', () => {
  const tail = parseTranscriptTail(TAIL_AT_NOTICE, NOTICE_AT_MS)
  assert.equal(tail.error?.kind, 'rate_limit')
  assert.equal(tail.error?.resetAt, 'Dec 11 at 10pm (Asia/Dubai)')
  const screen = readLimitScreen(SCREEN)
  assert.deepEqual(screen, { ok: true, reason: 'limit_picker_on_safe_option', limitLine: LIMIT_TEXT.replace(/^/, '⎿  ') })
})

test('goal 1: a daemon that starts after the limit record is ten minutes old reports nothing today (the freshness gate)', () => {
  const { home, cwd } = projectWith(TAIL_AT_NOTICE)
  // A daemon booted later (an update, a connector restart, a crash) reads a startup tail...
  const watcher = new RestingWatcher(cwd, home, 'Asia/Dubai')
  // ...but every record older than RESTING_STALE_MS is history to it, and the picker writes nothing new.
  assert.equal(watcher.scan(NOTICE_AT_MS), null)
})

// -- Goal 2: the limit this session is still on, read from its own tail ------------------------

test('goal 2: the standing limit is read from the bound tail whatever its age, with the structured reset', () => {
  const standing = standingLimitFromTail(TAIL_AT_NOTICE, NOTICE_AT_MS)
  assert.deepEqual(standing, { resetAt: RESET_ISO, atMs: LIMIT_AT_MS, text: LIMIT_TEXT })
})

test('goal 2: a daemon booted a day later reports claude_usage_limit within one sweep (claude older than the limit)', () => {
  const standing = standingLimitFromTail(TAIL_AT_NOTICE, NOTICE_AT_MS)
  const claudeStartedAtMs = Date.parse('2026-12-03T08:35:03.000Z')
  const signal = standingLimitSignal(standing, claudeStartedAtMs)
  assert.equal(signal?.type, 'limit')
  const tick = resolveRestingTick({ observed: null, emitted: null }, signal, NOTICE_AT_MS)
  assert.equal(tick.resetAtToEmit, RESET_ISO)
  const error = heartbeatClaudeAccountError({ login: LOGIN_OK, resting: tick.observed, now: NOTICE_AT_MS })
  assert.equal(error?.code, CLAUDE_USAGE_LIMIT_CODE)
})

test('goal 2: a claude started after the limit record is not on its picker (a restart), unknown start is believed', () => {
  const standing = standingLimitFromTail(TAIL_AT_NOTICE, NOTICE_AT_MS)!
  assert.ok(standing)
  assert.equal(limitScreenMayBeOpen(standing, LIMIT_AT_MS - 86_400_000), true)
  assert.equal(limitScreenMayBeOpen(standing, null), true)
  assert.equal(limitScreenMayBeOpen(standing, Date.parse('2026-12-07T12:35:03.000Z')), false)
  assert.equal(standingLimitSignal(standing, Date.parse('2026-12-07T12:35:03.000Z')), null)
  assert.equal(standingLimitSignal(null, null), null)
})

test('goal 2: a real turn after the limit ends it; a sidechain turn and queued messages do not', () => {
  assert.equal(standingLimitFromTail(TAIL_AT_NOTICE + realTurn('2026-12-07T12:35:10.767Z') + '\n', NOTICE_AT_MS), null)
  const sidechain = JSON.stringify({ ...JSON.parse(realTurn('2026-12-07T11:00:00.000Z')), isSidechain: true })
  assert.equal(standingLimitFromTail(TAIL_AT_NOTICE + sidechain + '\n', NOTICE_AT_MS)?.resetAt, RESET_ISO)
})

test('goal 2: a reset that passed, a transient 429 and a cap with no reset time are never a standing limit', () => {
  assert.equal(standingLimitFromTail(TAIL_AT_NOTICE, Date.parse('2026-12-11T18:00:01.000Z')), null)
  const transient = limitRecord(LIMIT_AT, 'API Error: Request rejected (429) · Rate limited', null)
  assert.equal(standingLimitFromTail(transient + '\n', NOTICE_AT_MS), null)
  // Credits out carries no reset time: the existing 30 minute rest covers it, nothing stands for days.
  const creditsOut = limitRecord(LIMIT_AT, "You're out of usage credits. Run /usage-credits to buy more.", null)
  assert.equal(standingLimitFromTail(creditsOut + '\n', NOTICE_AT_MS), null)
  // No structured reset: the text's own time is read in its own zone.
  const textOnly = limitRecord(LIMIT_AT, LIMIT_TEXT, null)
  assert.equal(standingLimitFromTail(textOnly + '\n', NOTICE_AT_MS)?.resetAt, RESET_ISO)
})

test('goal 2: ps etime reads into an age in ms, junk is null', () => {
  assert.equal(parseEtimeMs('03:04'), 184_000)
  assert.equal(parseEtimeMs(' 12:03:04\n'), (12 * 3600 + 3 * 60 + 4) * 1000)
  assert.equal(parseEtimeMs('1-02:03:04'), ((24 + 2) * 3600 + 3 * 60 + 4) * 1000)
  for (const junk of ['', 'abc', '1:2', '03:61', '-1-00:00:01', '24:00:00:00']) assert.equal(parseEtimeMs(junk), null, junk)
})

// -- Goal 3 (plugin half): the daemon stays quiet while its own account is the cause -----------

const WINDOW_MS = 10 * 60_000
const ESCALATE_READY = {
  live: false,
  pending: { ts: 10_000, reminded: true, probed: true },
  now: 10_000 + 2 * WINDOW_MS + DEAF_PROBE_GRACE_WINDOWS * WINDOW_MS,
  alreadyEscalated: false,
  probeSentAt: 10_000 + 2 * WINDOW_MS,
  windowMs: WINDOW_MS,
}

test('goal 3: no deaf probe or "has not answered a direct check" while the daemon reports a usage limit or a dead login', () => {
  assert.equal(deafSessionAction(ESCALATE_READY), 'escalate')
  assert.equal(deafSessionAction({ ...ESCALATE_READY, accountFault: true } as never), 'wait')
  assert.equal(deafSessionAction({ ...ESCALATE_READY, probeSentAt: null, pending: { ts: 10_000, reminded: true }, accountFault: true } as never), 'wait')
})

test('goal 3: the server passes its own account verdict to the deaf decision', () => {
  const server = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const call = server.slice(server.indexOf('const deafAction = deafSessionAction({'))
  assert.match(call.slice(0, 600), /accountFault: currentAccountError\(now\) !== null/)
})
