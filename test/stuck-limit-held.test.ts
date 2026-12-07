/**
 * A usage limit stop stands until the agent truly answers again (BGOS mission
 * 559 goal 2, lane stuckfix2, Data's ruling R1). The review of stucklimit1
 * (REPORT-RVSTUCKLIMIT1) found three ways the plugin let a stop that was still
 * on the screen read as over:
 *
 * - PP2, past the reset: the standing read dropped a reset at or before now,
 *   so an agent still on Claude Code's limit picker (option 1 waits for a key)
 *   reported nothing, and the server said "The agents there are answering".
 * - PP1, a long queue: 200 queued owner messages pushed the cap record out of
 *   the 256 KB bound tail, and the stop vanished.
 * - P2, a daemon restart on the picker: the boot heartbeat went out before
 *   the first 30 s sweep, with no error, and the server read it as recovery.
 *
 * The rule now: once seen, a stop is HELD (its reset and its record's own
 * time) until a real turn of the main loop after that record. A reset in the
 * past, a tail that no longer holds the record, and a restarted daemon never
 * end it. Made up transcript ids; the reset and text are the real stop's.
 *
 * Run with:  node --import tsx --test test/stuck-limit-held.test.ts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { CLAUDE_USAGE_LIMIT_CODE, LOGIN_OK, heartbeatClaudeAccountError } from '../lib/claude-login.ts'
import { nextHeldLimit, readHeldLimitFile, writeHeldLimitFile } from '../lib/stuck-limit.ts'
import { scratchDir } from './helpers/scratch-dirs.ts'

const SESSION = '0b1d2c3e-0000-4000-8000-0000000000aa'
const LIMIT_AT = '2026-12-06T01:48:26.755Z'
const LIMIT_AT_MS = Date.parse(LIMIT_AT)
const RESET_ISO = '2026-12-11T18:00:00.000Z'
const LIMIT_TEXT = "You've hit your weekly limit · resets Dec 11 at 10pm (Asia/Dubai)"
const BEFORE_RESET_MS = Date.parse('2026-12-07T10:37:36.139Z')
const AFTER_RESET_MS = Date.parse('2026-12-11T18:05:00.000Z')
/** The bound tail's size (lib/session-binding.ts TAIL_BYTES). */
const TAIL_BYTES = 256 * 1024

function realTurn(at: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    isSidechain: false,
    type: 'assistant',
    timestamp: at,
    message: { model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    sessionId: SESSION,
    ...extra,
  })
}

function limitRecord(at = LIMIT_AT): string {
  return JSON.stringify({
    isSidechain: false,
    type: 'assistant',
    timestamp: at,
    message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: LIMIT_TEXT }] },
    apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: 1797012000 } },
    error: 'rate_limit',
    isApiErrorMessage: true,
    sessionId: SESSION,
  })
}

function queued(at: string, body = 'Are you there?'): string {
  return JSON.stringify({
    type: 'queue-operation',
    operation: 'enqueue',
    timestamp: at,
    sessionId: SESSION,
    content: `<channel source="bgos" chat_id="1" message_id="2" sender_type="user">${body}</channel>`,
  })
}

const PICKER_TAIL = [realTurn('2026-12-06T01:32:35.121Z'), limitRecord(), queued('2026-12-06T05:00:26.731Z'), ''].join('\n')

/** The claude this daemon serves started before the limit (it is the session on the picker). */
const CLAUDE_STARTED_MS = Date.parse('2026-12-05T09:00:00.000Z')

test('PP2: past the reset, a stop still on the picker is held and reported with its past reset', () => {
  const held = nextHeldLimit({ held: null, tail: PICKER_TAIL, nowMs: AFTER_RESET_MS, claudeStartedAtMs: CLAUDE_STARTED_MS })
  assert.ok(held, 'a daemon that first looks after the reset still sees the stop')
  assert.equal(held.resetAt, RESET_ISO)
  assert.equal(held.atMs, LIMIT_AT_MS)

  const error = heartbeatClaudeAccountError({ login: LOGIN_OK, resting: null, held, now: AFTER_RESET_MS })
  assert.ok(error, 'the heartbeat must not read as healthy while the session never answered')
  assert.equal(error.code, CLAUDE_USAGE_LIMIT_CODE)
  assert.match(error.message, /resetting at 2026-12-11T18:00:00\.000Z/)
  // The record's own time, so last_error_at is the stop's start and does not move each beat.
  assert.equal(error.at, LIMIT_AT)
})

test('PP2: a stop seen before the reset stays held after it until a real answer', () => {
  let held = nextHeldLimit({ held: null, tail: PICKER_TAIL, nowMs: BEFORE_RESET_MS, claudeStartedAtMs: CLAUDE_STARTED_MS })
  assert.ok(held)
  held = nextHeldLimit({ held, tail: PICKER_TAIL, nowMs: AFTER_RESET_MS, claudeStartedAtMs: CLAUDE_STARTED_MS })
  assert.ok(held, 'a reset in the past never ends the stop on its own')
  const answered = PICKER_TAIL + realTurn('2026-12-11T18:20:00.000Z') + '\n'
  assert.equal(
    nextHeldLimit({ held, tail: answered, nowMs: AFTER_RESET_MS, claudeStartedAtMs: CLAUDE_STARTED_MS }),
    null,
    'a real turn of the main loop after the record ends it',
  )
})

test('PP1: a long queue after the cap pushes the record out of the 256 KB tail, and the stop stays held', () => {
  const lines = [realTurn('2026-12-06T01:32:00.000Z'), limitRecord()]
  const body = 'x'.repeat(1500)
  for (let i = 0; i < 200; i++) {
    lines.push(queued(`2026-12-06T0${2 + Math.floor(i / 60)}:${String(i % 60).padStart(2, '0')}:00.000Z`, body))
  }
  const whole = lines.join('\n') + '\n'
  assert.ok(Buffer.byteLength(whole) > TAIL_BYTES, 'the queue really is longer than the tail')
  const tail = whole.slice(Buffer.byteLength(whole) - TAIL_BYTES)
  assert.ok(!tail.includes('"isApiErrorMessage"'), 'the cap record is no longer in the tail')

  const first = nextHeldLimit({ held: null, tail: whole, nowMs: BEFORE_RESET_MS, claudeStartedAtMs: CLAUDE_STARTED_MS })
  assert.ok(first)
  const later = nextHeldLimit({ held: first, tail, nowMs: BEFORE_RESET_MS + 60_000, claudeStartedAtMs: CLAUDE_STARTED_MS })
  assert.deepEqual(later, first, 'the stop is kept, not re-derived from the window each tick')

  // A subagent turn and a synthetic record are not the main loop answering.
  const notAnswers = tail + realTurn('2026-12-06T06:00:00.000Z', { isSidechain: true }) + '\n'
  assert.deepEqual(nextHeldLimit({ held: first, tail: notAnswers, nowMs: BEFORE_RESET_MS, claudeStartedAtMs: CLAUDE_STARTED_MS }), first)
})

test('P2: a held stop survives a daemon restart, so the boot heartbeat carries it', () => {
  const dir = scratchDir('stuck-limit-held')
  const file = join(dir, 'held-limit.json')
  const held = nextHeldLimit({ held: null, tail: PICKER_TAIL, nowMs: BEFORE_RESET_MS, claudeStartedAtMs: CLAUDE_STARTED_MS })
  assert.ok(held)
  writeHeldLimitFile(file, held)

  // The new daemon: the tail no longer holds the record (or is not bound yet).
  const loaded = readHeldLimitFile(file)
  assert.deepEqual(loaded, held)
  const boot = nextHeldLimit({ held: loaded, tail: '', nowMs: BEFORE_RESET_MS + 3_600_000, claudeStartedAtMs: CLAUDE_STARTED_MS })
  assert.deepEqual(boot, held)
  const error = heartbeatClaudeAccountError({ login: LOGIN_OK, resting: null, held: boot, now: BEFORE_RESET_MS + 3_600_000 })
  assert.equal(error?.code, CLAUDE_USAGE_LIMIT_CODE)

  // A real answer ends it, and the file says so.
  writeHeldLimitFile(file, null)
  assert.equal(readHeldLimitFile(file), null)
  // A file that is not a stop is no stop.
  assert.equal(readHeldLimitFile(join(dir, 'missing.json')), null)
})

test('P2: the boot heartbeat is sent only after the first limit and login sweeps ran', () => {
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const boot = src.indexOf('versionHeartbeat = startVersionHeartbeat(')
  assert.ok(boot > 0)
  const before = src.slice(0, boot)
  // The first sweeps, called directly (not only armed on a 30 s interval), ahead of the boot beat.
  assert.match(before, /\n\s*reportResting\(\)\n/, 'reportResting() runs once before the boot beat')
  assert.match(before, /\n\s*sweepClaudeLogin\(\)\n/, 'sweepClaudeLogin() runs once before the boot beat')
})

// THE WIRING THAT MAKES THE HELD STOP REACH THE SERVER (lane stuckfix3,
// REPORT-RVSTUCKLIMIT2 G3). The pure rule above is tested; these three lines of
// server.ts are what put it on the heartbeat, and a review mutant that dropped
// `held: heldLimit` from currentAccountError survived 195 tests. Read from the
// source because server.ts runs a daemon when imported.
test('G3: the heartbeat carries the held stop, and the held file is read at boot', () => {
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const fn = /\nfunction currentAccountError\([^)]*\)[^{]*\{([\s\S]*?)\n\}/.exec(src)
  assert.ok(fn, 'currentAccountError is defined at the top level of server.ts')
  // The account error every beat reports passes the held stop.
  assert.match(
    fn[1],
    /heartbeatClaudeAccountError\(\{[^}]*\bheld:\s*heldLimit\b[^}]*\}\)/,
    'currentAccountError hands heartbeatClaudeAccountError the held stop',
  )
  // ...and the heartbeat's lastError is built from it.
  const beat = src.indexOf('versionHeartbeat = startVersionHeartbeat(')
  assert.ok(beat > 0)
  const lastError = /\n\s*lastError: \(\) => \{([\s\S]*?)\n\s*\},\n/.exec(src.slice(beat))
  assert.ok(lastError, 'the boot heartbeat has a lastError reader')
  assert.match(lastError[1], /currentAccountError\(now\)/, 'the heartbeat lastError asks currentAccountError')
  // The held file is read when the daemon starts, before the boot heartbeat,
  // and written each time the held stop moves.
  const read = /\nlet heldLimit\b[^=\n]*=\s*readHeldLimitFile\(HELD_LIMIT_FILE\)\n/.exec(src)
  assert.ok(read, 'heldLimit starts from readHeldLimitFile(HELD_LIMIT_FILE)')
  assert.ok(read.index < beat, 'the held file is read before the boot heartbeat')
  assert.match(src, /\n\s*writeHeldLimitFile\(HELD_LIMIT_FILE, next\)\n/, 'the held stop is written when it moves')
  assert.match(src, /\n\s*heldLimit = next\n/, 'the held stop in memory follows the read')
})

test('a claude started after the record never starts a stop (a restart has no picker yet)', () => {
  const restarted = LIMIT_AT_MS + 60_000
  assert.equal(nextHeldLimit({ held: null, tail: PICKER_TAIL, nowMs: BEFORE_RESET_MS, claudeStartedAtMs: restarted }), null)
})
