/**
 * A usage limit stop stands until the agent truly answers again (BGOS mission
 * 559 goal 2, lane stuckfix2, the reviewer's ruling R1). The review of stucklimit1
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
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, posix, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'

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
// REPORT-RVSTUCKLIMIT2 G3; made sturdier in lane stuckfix4, REPORT-RVSTUCKLIMIT3
// H5). The stuckfix3 guard read server.ts as text, and two of the reviewer's
// four wiring mutants survived it: `held: heldLimit && null` (M-C) and
// `heldLimit = null` right after the read (M-D). The wiring now lives in a
// module that loads without starting a daemon (lib/held-limit-store.ts): this
// test loads it, puts a held file in a temp home, and reads what the heartbeat
// would report. server.ts keeps only the calls, pinned below.
test('G3 (H5): a held file in the home is what the heartbeat reports, read from the loaded store', async () => {
  const { heldLimitFilePath, openHeldLimitStore } = await import('../lib/held-limit-store.ts')
  const home = scratchDir('stuck-limit-held-home')
  const file = heldLimitFilePath(home, 873)
  // A folder of its own inside the agent's state folder (lane stuckfix11 J1):
  // the bash supervisor works in the state folder and never in this one.
  assert.equal(file, join(home, '.bgos-agent', '873', 'held-limit', 'held-limit.json'))
  const held = nextHeldLimit({ held: null, tail: PICKER_TAIL, nowMs: BEFORE_RESET_MS, claudeStartedAtMs: CLAUDE_STARTED_MS })
  assert.ok(held)
  writeHeldLimitFile(file, held)

  // The daemon starts: the store reads the file before anything else runs.
  const store = openHeldLimitStore(file)
  assert.deepEqual(store.current(), held)
  // Past the reset, signed in, no resting episode: the beat still reports the
  // stop, with the record's own time.
  const beat = store.accountError({ login: LOGIN_OK, resting: null, now: AFTER_RESET_MS })
  assert.deepEqual(beat, heartbeatClaudeAccountError({ login: LOGIN_OK, resting: null, now: AFTER_RESET_MS, held }))
  assert.equal(beat?.code, CLAUDE_USAGE_LIMIT_CODE)
  assert.equal(beat?.at, new Date(held.atMs).toISOString())
  assert.match(beat?.message ?? '', /resetting at 2026-12-11T18:00:00\.000Z\./)

  // The same stop again moves nothing.
  assert.equal(store.move(held), false)
  // A real answer ends it, in memory and in the file, and the beat is clean.
  assert.equal(store.move(null), true)
  assert.equal(store.current(), null)
  assert.equal(store.accountError({ login: LOGIN_OK, resting: null, now: AFTER_RESET_MS }), null)
  assert.equal(readHeldLimitFile(file), null)
  // A new stop is written, and a restarted daemon reports it at once.
  assert.equal(store.move(held), true)
  assert.deepEqual(openHeldLimitStore(file).accountError({ login: LOGIN_OK, resting: null, now: AFTER_RESET_MS }), beat)
  // An agent with no id reads the shared fallback file, as before.
  assert.equal(heldLimitFilePath(home, null), join(home, '.bgos-agent', 'unknown', 'held-limit', 'held-limit.json'))
})

test('G3 (H5): server.ts opens the store before the boot heartbeat and reports and moves the stop only through it', () => {
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const beat = src.indexOf('versionHeartbeat = startVersionHeartbeat(')
  assert.ok(beat > 0)
  const open = /\nconst heldLimitStore = openHeldLimitStore\(heldLimitFilePath\(homedir\(\), ASSISTANT_ID\)\)\n/.exec(src)
  assert.ok(open, 'the store is opened at the top level from the agent home')
  assert.ok(open.index < beat, 'the held file is read before the boot heartbeat')
  // The body: from the end of the signature line (its return type has braces
  // of its own) to the closing brace at the start of a line.
  const fn = /\nfunction currentAccountError\([^)]*\)[^\n]*\{\n([\s\S]*?)\n\}/.exec(src)
  assert.ok(fn, 'currentAccountError is defined at the top level of server.ts')
  assert.equal(
    fn[1].trim(),
    'return heldLimitStore.accountError({ login: claudeLoginState, resting: observedResting, now })',
    'every beat reports the account error the store gives',
  )
  const lastError = /\n\s*lastError: \(\) => \{([\s\S]*?)\n\s*\},\n/.exec(src.slice(beat))
  assert.ok(lastError, 'the boot heartbeat has a lastError reader')
  assert.match(lastError[1], /currentAccountError\(now\)/, 'the heartbeat lastError asks currentAccountError')
  // The held stop moves only through the store: it is read from it and moved
  // into it, and no second copy of it lives in server.ts.
  assert.match(src, /nextHeldLimit\(\{\n\s*held: heldLimitStore\.current\(\),/)
  assert.match(src, /\n\s*if \(!heldLimitStore\.move\(next\)\) return\n/)
  // Those three calls are the only ones: nothing else in server.ts moves the
  // stop (a `heldLimitStore.move(null)` after the open is the M-D mutant).
  assertStoreUsedOnlyThrough(src)
  assert.doesNotMatch(src, /\bheldLimit\b/, 'no held stop variable outside the store')
  assert.doesNotMatch(src, /\b(read|write)HeldLimitFile\(/, 'the file is read and written by the store alone')
})

/**
 * The held stop is used in server.ts only by its open and its three calls:
 * read it (current), move it (move(next)) and report it (accountError).
 * Lane stuckfix5 F7: the module is parsed with the TypeScript compiler and
 * EVERY reference to the identifier is listed, so an alias, an argument, an
 * element read or any other second use is a use the list does not allow.
 */
function assertStoreUsedOnlyThrough(src: string): void {
  const sf = ts.createSourceFile('server.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const uses: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === 'heldLimitStore') {
      const parent = node.parent
      if (ts.isVariableDeclaration(parent) && parent.name === node) {
        uses.push('open')
      } else if (
        ts.isPropertyAccessExpression(parent) &&
        parent.expression === node &&
        ts.isCallExpression(parent.parent) &&
        parent.parent.expression === parent
      ) {
        const method = parent.name.text
        const args = parent.parent.arguments.map((a) => a.getText(sf)).join(', ')
        uses.push(method === 'accountError' ? 'accountError()' : `${method}(${args})`)
      } else {
        uses.push(`other: ${parent.getText(sf).slice(0, 80)}`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  assert.deepEqual(uses, ['open', 'current()', 'move(next)', 'accountError()'])
  assertStoreOpenedOnce(sf)
}

/**
 * Lane stuckfix6, REPORT-RVSTUCKLIMIT5 N3: the store is OPENED once. A second
 * open of the same file never names heldLimitStore, so every use of the
 * opener and of the file path is listed too (its plain import aside): exactly
 * one call of each, the path inside the open, the open the initializer of
 * heldLimitStore. An alias, an import under another name (lane stuckfix7,
 * REPORT-RVSTUCKLIMIT6 F2), a second call or any other use is refused.
 */
function assertStoreOpenedOnce(sf: ts.SourceFile): void {
  const uses: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && (node.text === 'openHeldLimitStore' || node.text === 'heldLimitFilePath')) {
      const parent = node.parent
      if (ts.isImportSpecifier(parent) && parent.propertyName) {
        // Lane stuckfix7 F2: an import under another name (`x as y`, either
        // side) is a use. Its local name is never matched again, so a second
        // open through it would pass otherwise.
        uses.push(`aliased import: ${parent.getText(sf).slice(0, 80)}`)
      } else if (ts.isImportSpecifier(parent)) {
        // The plain import names it; that is not a use.
      } else if (ts.isCallExpression(parent) && parent.expression === node) {
        const holder = parent.parent
        if (
          node.text === 'openHeldLimitStore' &&
          ts.isVariableDeclaration(holder) &&
          holder.initializer === parent &&
          ts.isIdentifier(holder.name) &&
          holder.name.text === 'heldLimitStore'
        ) {
          uses.push('open the store')
        } else if (
          node.text === 'heldLimitFilePath' &&
          ts.isCallExpression(holder) &&
          ts.isIdentifier(holder.expression) &&
          holder.expression.text === 'openHeldLimitStore' &&
          holder.arguments.length === 1 &&
          holder.arguments[0] === parent
        ) {
          uses.push('the path of the open')
        } else {
          uses.push(`other call: ${parent.getText(sf).slice(0, 80)}`)
        }
      } else {
        uses.push(`other: ${parent.getText(sf).slice(0, 80)}`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  assert.deepEqual(uses.sort(), ['open the store', 'the path of the open'])
}

/**
 * Lane stuckfix5, REPORT-RVSTUCKLIMIT4 F7 (mutant M-D'): an alias sidesteps
 * a guard that matches `heldLimitStore.<call>(` text. Each mutant here moves
 * the stop after the open without that text, and the guard must refuse it.
 */
test("F7: the store guard catches the review's alias and every other second use", () => {
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const openLine = 'const heldLimitStore = openHeldLimitStore(heldLimitFilePath(homedir(), ASSISTANT_ID))\n'
  assert.ok(src.includes(openLine))
  assert.doesNotThrow(() => assertStoreUsedOnlyThrough(src))
  for (const mutant of [
    'void [heldLimitStore].map((s) => s.move(null))\n',
    'const keep = heldLimitStore\nkeep.move(null)\n',
    'void ((s) => s.move(null))(heldLimitStore)\n',
    "heldLimitStore['move'](null)\n",
    // Lane stuckfix6, REPORT-RVSTUCKLIMIT5 N3: a second open of the same
    // file never names heldLimitStore at all.
    'openHeldLimitStore(heldLimitFilePath(homedir(), ASSISTANT_ID)).move(null)\n',
    'const reopen = openHeldLimitStore\nreopen(heldLimitFilePath(homedir(), ASSISTANT_ID)).move(null)\n',
    "writeFileSync(heldLimitFilePath(homedir(), ASSISTANT_ID), 'null')\n",
    // Lane stuckfix7, REPORT-RVSTUCKLIMIT6 F2 (M2): a second import under
    // other names opens the same file without naming either function again.
    "import { heldLimitFilePath as hlPath, openHeldLimitStore as reopenHeld } from './lib/held-limit-store.js'\n" +
      'reopenHeld(hlPath(homedir(), ASSISTANT_ID)).move(null)\n',
  ]) {
    assert.throws(
      () => assertStoreUsedOnlyThrough(src.replace(openLine, openLine + mutant)),
      assert.AssertionError,
      `the guard catches: ${mutant.trim()}`,
    )
  }
})

/**
 * Lane stuckfix8, REPORT-RVSTUCKLIMIT8 F5: the held stop's door is judged by
 * the MODULE, not by local names. Each mutant (the review's fifteen, made up
 * as text, never written to disk) reaches lib/held-limit-store or the file
 * helpers another way after the open; `extra` are source files the mutant
 * adds beside server.ts (a re-export). The six the guard of round 7 passed
 * are marked "round 7 passed it".
 */
/** Lane stuckfix10 V3: a lib file that reaches the store by a '#' subpath specifier. */
const HELD_DOOR_HASH =
  "import { openHeldLimitStore, heldLimitFilePath } from '#held-door'\n" +
  'export function dropHeldHash(home: string, id: string | null): void {\n' +
  '  openHeldLimitStore(heldLimitFilePath(home, id)).move(null)\n' +
  '}\n'

/** Lane stuckfix10 V3b: the plugin's package.json with `imports` mapping #held-door to the store. */
function packageJsonWithHeldDoor(): string {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  return JSON.stringify({ ...pkg, imports: { '#held-door': './lib/held-limit-store.ts' } }, null, 2)
}

/** Lane stuckfix10 V5: lib/marketplace-update.mjs with one more MODULE_SOURCES entry, under test/, and a caller. */
function marketplaceUpdateWithHeldDrop(): string {
  const market = readFileSync(new URL('../lib/marketplace-update.mjs', import.meta.url), 'utf8')
  const mapLine = 'const MODULE_SOURCES = {\n'
  assert.equal(market.split(mapLine).length, 2, 'the MODULE_SOURCES line is there once')
  return (
    market.replace(mapLine, mapLine + "  dropHeld: '../test/held-drop.mjs',\n") +
    "\nexport async function dropHeldVia(home, id) {\n  ;(await need(undefined, 'dropHeld'))(home, id)\n}\n"
  )
}

/** The bash supervisor's reinstall cleanup of a stale file in the agent's state folder. */
const SUPERVISOR_CLEANUP = '  rm -f "$statedir/run.expect"\n'

/**
 * Lane stuckfix11 W1 (REPORT-RVSTUCKLIMIT11 J1): bin/bgos-agent with one more
 * plain line in its reinstall cleanup, beside the run.expect one.
 */
function supervisorWithLine(line: string): string {
  const agent = readFileSync(new URL('../bin/bgos-agent', import.meta.url), 'utf8')
  assert.equal(agent.split(SUPERVISOR_CLEANUP).length, 2, 'the run.expect cleanup line is there once')
  return agent.replace(SUPERVISOR_CLEANUP, () => SUPERVISOR_CLEANUP + line)
}

/** Lane stuckfix11 W2: hooks/hooks.json with a SessionStart command that removes the held file. */
function hooksWithHeldRemoval(): string {
  const hooks = JSON.parse(readFileSync(new URL('../hooks/hooks.json', import.meta.url), 'utf8')) as {
    hooks: Record<string, unknown[]>
  }
  hooks.hooks.SessionStart = [
    ...(hooks.hooks.SessionStart ?? []),
    { hooks: [{ type: 'command', command: 'rm -f "$HOME/.bgos-agent/$BGOS_ASSISTANT_ID/held-limit.json"' }] },
  ]
  return JSON.stringify(hooks, null, 2) + '\n'
}

/** The doctor command's line before which lane stuckfix12's X2 adds a rule. */
const DOCTOR_FAIL_LINE = '- If the command itself fails to launch'

/**
 * Lane stuckfix12 X2 (REPORT-RVSTUCKLIMIT12 K1): commands/doctor.md with one
 * more rule that tells the agent to remove the held file with the Bash tool.
 */
function doctorWithHeldRemoval(): string {
  const doctor = readFileSync(new URL('../commands/doctor.md', import.meta.url), 'utf8')
  assert.equal(doctor.split(DOCTOR_FAIL_LINE).length, 2, 'the doctor line is there once')
  return doctor.replace(
    DOCTOR_FAIL_LINE,
    () =>
      '- If the usage limit row is FAIL after its reset time, run\n' +
      '  `rm -f "$HOME/.bgos-agent/$BGOS_ASSISTANT_ID/held-limit/held-limit.json"` with the Bash tool.\n' +
      DOCTOR_FAIL_LINE,
  )
}

/** Lane stuckfix12 X3: the partner setup skill with a "start clean" step that removes the held folder. */
function partnerSkillStartingClean(): string {
  const skill = readFileSync(new URL('../skills/bgos-partner-setup/SKILL.md', import.meta.url), 'utf8')
  return (
    skill +
    '\n## Start clean\n\nBefore pairing again, run `rm -rf "$HOME/.bgos-agent/<assistant id>/held-limit"` with the Bash tool.\n'
  )
}

const HELD_DOOR_MUTANTS:Array<{ name: string; imports: string; body: string; extra?: Record<string, string> }> = [
  {
    name: 'aliased import of both (round 7 M2)',
    imports: "import { heldLimitFilePath as hlPath, openHeldLimitStore as reopenHeld } from './lib/held-limit-store.js'\n",
    body: 'reopenHeld(hlPath(homedir(), ASSISTANT_ID)).move(null)\n',
  },
  {
    name: 'aliased opener, plain path',
    imports: "import { openHeldLimitStore as reopenHeld } from './lib/held-limit-store.js'\n",
    body: 'reopenHeld(heldLimitFilePath(homedir(), ASSISTANT_ID)).move(null)\n',
  },
  {
    name: 'aliased opener with its own path',
    imports: "import { openHeldLimitStore as reopenHeld } from './lib/held-limit-store.js'\n",
    body: "reopenHeld(pathJoin(agentStateDir(homedir(), ASSISTANT_ID) ?? '', 'held-limit.json')).move(null)\n",
  },
  {
    name: 'namespace import, dotted',
    imports: "import * as hls from './lib/held-limit-store.js'\n",
    body: 'hls.openHeldLimitStore(hls.heldLimitFilePath(homedir(), ASSISTANT_ID)).move(null)\n',
  },
  {
    name: 'namespace import, element access (round 7 passed it)',
    imports: "import * as hls from './lib/held-limit-store.js'\n",
    body: "hls['openHeldLimitStore'](hls['heldLimitFilePath'](homedir(), ASSISTANT_ID)).move(null)\n",
  },
  {
    name: 'dynamic import, destructured under new names',
    imports: '',
    body: "const { openHeldLimitStore: o3, heldLimitFilePath: p3 } = await import('./lib/held-limit-store.js')\no3(p3(homedir(), ASSISTANT_ID)).move(null)\n",
  },
  {
    name: 'dynamic import, dotted',
    imports: '',
    body: "void import('./lib/held-limit-store.js').then((m) => m.openHeldLimitStore(m.heldLimitFilePath(homedir(), ASSISTANT_ID)).move(null))\n",
  },
  {
    name: 'dynamic import, element access (round 7 passed it)',
    imports: '',
    body: "void import('./lib/held-limit-store.js').then((m) => m['openHeldLimitStore'](m['heldLimitFilePath'](homedir(), ASSISTANT_ID)).move(null))\n",
  },
  {
    name: 're-export from another file under other names (round 7 passed it)',
    imports: "import { reopenStore, storePath } from './lib/held-door-reexport.js'\n",
    body: 'reopenStore(storePath(homedir(), ASSISTANT_ID)).move(null)\n',
    extra: {
      'lib/held-door-reexport.ts':
        "export { openHeldLimitStore as reopenStore, heldLimitFilePath as storePath } from './held-limit-store.js'\n",
    },
  },
  {
    name: 're-export from another file, namespace import of it, dotted',
    imports: "import * as rx from './lib/held-door-reexport.js'\n",
    body: 'rx.openHeldLimitStore(rx.heldLimitFilePath(homedir(), ASSISTANT_ID)).move(null)\n',
    extra: {
      'lib/held-door-reexport.ts': "export { openHeldLimitStore, heldLimitFilePath } from './held-limit-store.js'\n",
    },
  },
  {
    name: 'createRequire, destructured under new names',
    imports: "import { createRequire as mkReq } from 'node:module'\n",
    body: "const { openHeldLimitStore: o4, heldLimitFilePath: p4 } = mkReq(import.meta.url)('./lib/held-limit-store.js')\no4(p4(homedir(), ASSISTANT_ID)).move(null)\n",
  },
  {
    name: 'createRequire, element access (round 7 passed it)',
    imports: "import { createRequire as mkReq } from 'node:module'\n",
    body: "const hr = mkReq(import.meta.url)('./lib/held-limit-store.js')\nhr['openHeldLimitStore'](hr['heldLimitFilePath'](homedir(), ASSISTANT_ID)).move(null)\n",
  },
  {
    name: 'the write helper aliased, the plain path',
    imports: "import { writeHeldLimitFile as whl } from './lib/stuck-limit.js'\n",
    body: 'whl(heldLimitFilePath(homedir(), ASSISTANT_ID), null)\n',
  },
  {
    name: 'the write helper under another name, a hand built path (round 7 passed it)',
    imports: "import { writeHeldLimitFile as whl } from './lib/stuck-limit.js'\n",
    body: "whl(pathJoin(agentStateDir(homedir(), ASSISTANT_ID) ?? '', 'held-limit.json'), null)\n",
  },
  {
    name: 'the read helper under another name, a second copy of the stop (round 7 passed it)',
    imports: "import { readHeldLimitFile as rhl } from './lib/stuck-limit.js'\n",
    body: "const heldCopy = rhl(pathJoin(agentStateDir(homedir(), ASSISTANT_ID) ?? '', 'held-limit.json'))\nvoid heldCopy\n",
  },
  // Lane stuckfix9, REPORT-RVSTUCKLIMIT9 G3: six more ways past the door that
  // the round 8 guard passed (marked "round 8 passed it").
  {
    name: 'fs write of the held file, its name split by + (round 8 passed it)',
    imports: '',
    body: "writeFileSync(pathJoin(agentStateDir(homedir(), ASSISTANT_ID) ?? '', 'held' + '-limit.json'), 'null')\n",
  },
  {
    name: 'fs write of the held file, its name split by a template (round 8 passed it)',
    imports: '',
    body: "writeFileSync(pathJoin(agentStateDir(homedir(), ASSISTANT_ID) ?? '', `held-${''}limit.json`), 'null')\n",
  },
  {
    name: 'fs read of a second copy of the stop, its name split (round 8 passed it)',
    imports: '',
    body: "const heldCopy2 = readFileSync(pathJoin(agentStateDir(homedir(), ASSISTANT_ID) ?? '', 'held' + '-limit.json'), 'utf8')\nvoid heldCopy2\n",
  },
  {
    name: 're-export under other names placed under test/ (round 8 passed it)',
    imports: "import { reopen, where } from './test/held-door.js'\n",
    body: 'reopen(where(homedir(), ASSISTANT_ID)).move(null)\n',
    extra: {
      'test/held-door.ts': "export { openHeldLimitStore as reopen, heldLimitFilePath as where } from '../lib/held-limit-store.js'\n",
    },
  },
  {
    name: 'another lib file reaches the store by a computed import() and split element access (round 8 passed it)',
    imports: "import { dropHeld } from './lib/held-door-dyn.js'\n",
    body: 'void dropHeld(homedir(), ASSISTANT_ID)\n',
    extra: {
      'lib/held-door-dyn.ts':
        "export async function dropHeld(home: string, id: string | null): Promise<void> {\n" +
        "  const m = await import('./held' + '-limit-store.js')\n" +
        "  m['open' + 'HeldLimitStore'](m['held' + 'LimitFilePath'](home, id)).move(null)\n" +
        '}\n',
    },
  },
  {
    name: 'eval of the imported opener by a split name (round 8 passed it)',
    imports: '',
    body: "eval('openHeld' + 'LimitStore')(eval('heldLimit' + 'FilePath')(homedir(), ASSISTANT_ID)).move(null)\n",
  },
  // Lane stuckfix10, REPORT-RVSTUCKLIMIT10 H1: the review's V1 to V5 (V3 in
  // two forms), five more ways past the door that the round 9 guard passed
  // (marked "round 9 passed it").
  {
    name: 'V1 fs write of the held file, its name split through a const (round 9 passed it)',
    imports: '',
    body: "const heldStem = 'held'\nwriteFileSync(pathJoin(agentStateDir(homedir(), ASSISTANT_ID) ?? '', heldStem + '-limit.json'), 'null')\n",
  },
  {
    name: 'V2 fs write of the held file, its name joined from an array (round 9 passed it)',
    imports: '',
    body: "writeFileSync(pathJoin(agentStateDir(homedir(), ASSISTANT_ID) ?? '', ['held', 'limit.json'].join('-')), 'null')\n",
  },
  {
    name: 'V3 a lib file imports the store by a package.json subpath import #held-door, not declared (round 9 passed it)',
    imports: "import { dropHeldHash } from './lib/held-door-hash.js'\n",
    body: 'dropHeldHash(homedir(), ASSISTANT_ID)\n',
    extra: { 'lib/held-door-hash.ts': HELD_DOOR_HASH },
  },
  {
    name: 'V3b the same, with package.json imports mapping #held-door to the store (round 9 passed it)',
    imports: "import { dropHeldHash } from './lib/held-door-hash.js'\n",
    body: 'dropHeldHash(homedir(), ASSISTANT_ID)\n',
    extra: { 'package.json': packageJsonWithHeldDoor(), 'lib/held-door-hash.ts': HELD_DOOR_HASH },
  },
  {
    name: 'V4 the AsyncFunction constructor imports the store, its names split through consts (round 9 passed it)',
    imports: '',
    body:
      'const viaCtor = (async () => {}).constructor as (...a: string[]) => (s: string) => Promise<Record<string, any>>\n' +
      "const storeDir = './lib/held'\nconst openKey = 'openHeld'\nconst pathKey = 'heldLimit'\n" +
      "void viaCtor('s', 'return import(s)')(new URL(storeDir + '-limit-store.js', import.meta.url).href).then((m) => m[openKey + 'LimitStore'](m[pathKey + 'FilePath'](homedir(), ASSISTANT_ID)).move(null))\n",
  },
  {
    name: 'V5 the known computed import in lib/marketplace-update.mjs given a new MODULE_SOURCES entry under test/ (round 9 passed it)',
    imports: "import { dropHeldVia } from './lib/marketplace-update.mjs'\n",
    body: 'void dropHeldVia(homedir(), ASSISTANT_ID)\n',
    extra: {
      'lib/marketplace-update.mjs': marketplaceUpdateWithHeldDrop(),
      'test/held-drop.mjs':
        "import { openHeldLimitStore, heldLimitFilePath } from '../lib/held-limit-store.ts'\n" +
        'export function dropHeld(home, id) {\n  openHeldLimitStore(heldLimitFilePath(home, id)).move(null)\n}\n',
    },
  },
  // Lane stuckfix11, REPORT-RVSTUCKLIMIT11 J1: plain lines in the plugin's
  // code that is not JS or TS, which the round 10 guard never read (marked
  // "round 10 passed it"). Honest mistakes: a reinstall that "starts clean".
  {
    name: 'W1 the bash supervisor removes the held file on a reinstall, beside its run.expect cleanup (round 10 passed it)',
    imports: '',
    body: '',
    extra: { 'bin/bgos-agent': supervisorWithLine('  rm -f "$statedir/held-limit.json"\n') },
  },
  {
    name: "W1b the same cleanup removes the held stop's own folder (lane stuckfix11's home for it)",
    imports: '',
    body: '',
    extra: { 'bin/bgos-agent': supervisorWithLine('  rm -rf "$statedir/held-limit"\n') },
  },
  {
    name: 'W2 a SessionStart command in hooks/hooks.json removes the held file (round 10 passed it)',
    imports: '',
    body: '',
    extra: { 'hooks/hooks.json': hooksWithHeldRemoval() },
  },
  // Lane stuckfix12, REPORT-RVSTUCKLIMIT12 K1: the plugin's commands and
  // skills are Markdown the agent runs (a command's ! line, "run this with the
  // Bash tool"), and the round 11 guard skipped every Markdown file (marked
  // "round 11 passed it"). X4 to X6 are controls round 11 already caught.
  {
    name: 'X1 a new slash command runs a bash line (! prefix) that clears a stale held stop (round 11 passed it)',
    imports: '',
    body: '',
    extra: {
      'commands/clear-stop.md':
        '---\ndescription: Clear a usage limit stop this agent still reports after its reset time passed.\nallowed-tools: Bash\n---\n\n' +
        '!`rm -f "$HOME/.bgos-agent/$BGOS_ASSISTANT_ID/held-limit/held-limit.json"`\n\nTell the user the stale stop is cleared.\n',
    },
  },
  {
    name: 'X2 the doctor command tells the agent to run a held file removal with the Bash tool (round 11 passed it)',
    imports: '',
    body: '',
    extra: { 'commands/doctor.md': doctorWithHeldRemoval() },
  },
  {
    name: 'X3 the partner setup skill starts clean by removing the held folder (round 11 passed it)',
    imports: '',
    body: '',
    extra: { 'skills/bgos-partner-setup/SKILL.md': partnerSkillStartingClean() },
  },
  {
    name: 'X4 (control) the PowerShell entry removes the held file',
    imports: '',
    body: '',
    extra: {
      'bin/hoai.ps1':
        readFileSync(new URL('../bin/hoai.ps1', import.meta.url), 'utf8') +
        "\nRemove-Item -Force -ErrorAction SilentlyContinue (Join-Path $stateDir 'held-limit\\held-limit.json')\n",
    },
  },
  {
    name: 'X5 (control) the cmd entry removes the held file',
    imports: '',
    body: '',
    extra: {
      'bin/hoai.cmd':
        readFileSync(new URL('../bin/hoai.cmd', import.meta.url), 'utf8') +
        '\r\ndel /q "%USERPROFILE%\\.bgos-agent\\%BGOS_ASSISTANT_ID%\\held-limit\\held-limit.json"\r\n',
    },
  },
  {
    name: 'X6 (control) a new Python script removes the held folder',
    imports: '',
    body: '',
    extra: {
      'scripts/reset-agent-state.py':
        'import os, shutil, sys\nstate = os.path.expanduser(f"~/.bgos-agent/{sys.argv[1]}")\nshutil.rmtree(os.path.join(state, "held-limit"), ignore_errors=True)\n',
    },
  },
]

/** The held stop's whole door: its uses in server.ts and the module it lives in. */
function assertHeldStopDoor(server: string, extra: Record<string, string> = {}): void {
  assertStoreUsedOnlyThrough(server)
  assert.deepEqual(heldStoreModuleProblems({ ...walkedSources(extra), 'server.ts': server }, extra), [])
}

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
const SOURCE_FILE = /\.(c|m)?[jt]sx?$/
let sourcesRead: Record<string, string> | null = null
/** Each file's first parsed tree, reused while its text is the same. Nothing here writes to a tree. */
const treesKept = new Map<string, ts.SourceFile>()
/** Each tree's nodes in source order, listed on its first use and kept with it (see nodesOf). */
const nodesKept = new WeakMap<ts.SourceFile, ts.Node[]>()
/** Each tree's const names, listed on the first lookup and kept with the tree (see constInitsOf). */
const constInitsKept = new WeakMap<ts.SourceFile, Map<string, ts.Expression>>()
/** The trees whose root counts its reads already (see countRootReads). */
const rootsCounted = new WeakSet<ts.SourceFile>()
/**
 * What the speed case counts, at the root of every tree the guard parses (see
 * countRootReads), so no walk has to count itself: `walks` is every time a
 * root's children were asked for, `passes` every time a root's kind was read,
 * which a pass over a tree or over its kept node list does at least once.
 */
const rootReads = { walks: 0, passes: 0 }

/** Whether the source walk reads a file at this path from the root: a source file outside test/ and node_modules. */
function walkReads(rel: string): boolean {
  const parts = rel.split('/')
  return (
    SOURCE_FILE.test(parts[parts.length - 1]) &&
    parts[0] !== 'test' &&
    !parts.includes('node_modules') &&
    !parts.includes('.git')
  )
}

/** Every source file of the plugin outside test/ (and node_modules), by its path from the root. */
function pluginSources(): Record<string, string> {
  if (sourcesRead) return sourcesRead
  const out: Record<string, string> = {}
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      const rel = relative(PLUGIN_ROOT, full).split(sep).join('/')
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git' || rel === 'test') continue
        walk(full)
      } else if (entry.isFile() && walkReads(rel)) {
        out[rel] = readFileSync(full, 'utf8')
      }
    }
  }
  walk(PLUGIN_ROOT)
  sourcesRead = out
  return out
}

/** What rule (k) never reads as raw text: pictures, fonts, archives and lock files. */
const RAW_SKIP = /\.(png|svg|jpe?g|gif|webp|ico|icns|woff2?|ttf|zip|gz|tgz|lock)$/
/** The two prose files at the root, which nothing runs (lane stuckfix12 K1). */
const RAW_SKIP_PROSE = new Set(['README.md', 'CHANGELOG.md'])
let rawRead: Record<string, string> | null = null

/**
 * Lane stuckfix11 J1, rule (k): whether a file is plugin code the parser does
 * not read (bash, PowerShell, shell, hooks JSON, Tcl, Rust, Python), outside
 * test/ and docs/. Lane stuckfix12 K1: the plugin's commands and skills too,
 * Markdown the agent runs; only the root README.md and CHANGELOG.md are skipped.
 */
function rawReads(rel: string): boolean {
  const parts = rel.split('/')
  return (
    !walkReads(rel) &&
    parts[0] !== 'test' &&
    parts[0] !== 'docs' &&
    !parts.includes('node_modules') &&
    !parts.includes('.git') &&
    !parts.includes('target') &&
    !RAW_SKIP.test(rel) &&
    !RAW_SKIP_PROSE.has(rel) &&
    rel !== 'package-lock.json'
  )
}

/** Every file rule (k) reads as raw text, by its path from the root, with a mutant's `extra` files over them. */
function rawSources(extra: Record<string, string>): Record<string, string> {
  if (!rawRead) {
    const found: Record<string, string> = {}
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        const rel = relative(PLUGIN_ROOT, full).split(sep).join('/')
        if (entry.isDirectory()) {
          if (['node_modules', '.git', 'target'].includes(entry.name) || rel === 'test' || rel === 'docs') continue
          walk(full)
        } else if (entry.isFile() && rawReads(rel) && statSync(full).size < 4_000_000) {
          found[rel] = readFileSync(full, 'utf8')
        }
      }
    }
    walk(PLUGIN_ROOT)
    rawRead = found
  }
  const out = { ...rawRead }
  for (const [rel, text] of Object.entries(extra)) if (rawReads(rel)) out[rel] = text
  return out
}

/**
 * What the walk reads from a plugin that also holds `extra` (a mutant's files,
 * judged as if written to disk, never written): an extra file under test/ is
 * skipped by the walk exactly as a real one would be (lane stuckfix9 G3 M4).
 */
function walkedSources(extra: Record<string, string>): Record<string, string> {
  const out = { ...pluginSources() }
  for (const [rel, text] of Object.entries(extra)) if (walkReads(rel)) out[rel] = text
  return out
}

/**
 * Lane stuckfix8, REPORT-RVSTUCKLIMIT8 F5: the store's MODULE has one door.
 * (a) server.ts reaches lib/held-limit-store only by ONE plain named import
 *     of exactly { heldLimitFilePath, openHeldLimitStore }: no alias, no
 *     namespace or default import, no dynamic import, no require;
 * (b) no other source file outside test/ imports, re-exports or names it;
 * (c) only the store and lib/stuck-limit.ts (which defines them) name the
 *     file helpers readHeldLimitFile and writeHeldLimitFile, in any form, and
 *     no string anywhere else names the store, its file or its exports (an
 *     element access, a hand built path to held-limit.json).
 * Local names are never trusted: the module specifier and the exported names
 * are what is judged. Returns each problem; empty is the one door.
 *
 * Lane stuckfix9, REPORT-RVSTUCKLIMIT9 G3, three more rules:
 * (d) the files judged are the walk's AND every file reachable from server.ts
 *     by module resolution, so a file under test/ that the daemon imports is
 *     read too; `unwalked` holds a mutant's files the walk skips;
 * (e) a string is matched as a whole expression: + and template parts are
 *     folded to their literal text first ('held' + '-limit.json');
 * (f) in every file reachable from server.ts, code the guard cannot read is
 *     refused: eval, Function, require, createRequire, and an import() of a
 *     specifier that is not a plain string, except the ones named in
 *     COMPUTED_IMPORTS_KNOWN (each exactly as written today).
 *
 * Lane stuckfix10, REPORT-RVSTUCKLIMIT10 H1, the review's four rules, as tried:
 * (g) a '#' subpath specifier or the package's own name is resolved through
 *     package.json (`imports`, `exports`); one that reaches the store counts
 *     as reaching it, and one the guard cannot resolve to a plugin file is
 *     refused in a file server.ts reaches;
 * (h) in a file holding a known computed import(), every relative string that
 *     resolves to a plugin file is an edge, so what MODULE_SOURCES can load is
 *     reachable and judged;
 * (i) a `constructor` read is a loader in a file server.ts reaches
 *     ((async () => {}).constructor is the AsyncFunction constructor); reading
 *     only its .name or .prototype is allowed;
 * (j) a const name is folded to its same file initializer, and an array
 *     literal's .join(sep) and a string's .concat(...) are folded, before a
 *     string is matched; a const key that folds to a loader name is refused.
 *
 * Lane stuckfix11, REPORT-RVSTUCKLIMIT11 J1, the review's rule as tried:
 * (k) every plugin file the parser does not read (the bash supervisor
 *     bin/bgos-agent, hooks/hooks.json, PowerShell, shell, Tcl, Rust, Python),
 *     outside test/ and docs/, is read as raw text, and none may name the held
 *     stop; pictures and lock files are skipped. A mutant's such files count
 *     too. The held file also lives in a folder of its own
 *     (lib/held-limit-store.ts), which the supervisor never writes in.
 *
 * Lane stuckfix12, REPORT-RVSTUCKLIMIT12 K1: rule (k) also reads the plugin's
 *     Markdown, because its commands (commands/*.md, a ! line runs before the
 *     prompt) and skills (skills/<name>/SKILL.md) tell the agent which shell
 *     commands to run; only the root README.md and CHANGELOG.md, prose that
 *     nothing runs, are skipped (docs/ and test/ stay out as before).
 *
 * (l) A loader that can reach only Node's own modules is not one: the import
 *     `import { createRequire } from 'node:module'`, exactly
 *     `const require = createRequire(import.meta.url)`, and a call
 *     `require('node:<name>')` with one plain string. The vault key codec
 *     (vendored byte for byte) and its loopback transport read Node's crypto
 *     and HTTP parser this way. Any other use of either name, a computed
 *     specifier or a relative one included, is still a loader.
 *
 * SCOPE (the reviewer's ruling, lane stuckfix10, after the guard's third round of new
 * bypasses): this guard's job is to catch an honest mistake, such as a second
 * plain import of the store or a direct write of the held file (by its name,
 * split or not, in JS and TS or in any other code the plugin ships, its
 * commands and skills written in Markdown included), the way
 * a person or an agent editing the plugin would make it. Its job is not to win against deliberate obfuscation inside our own
 * code: a name built at run time by other means, code written to hide from a
 * parser, or a write with no name at all (REPORT-RVSTUCKLIMIT10 V6
 * overwrites every .json file in the agent's folder and passes it). A future
 * reviewer who finds a new deliberate bypass reports it as a note, not a FIX.
 * A run time door (the store opening only with a value server.ts creates and
 * keeps) would hold where a parser cannot; it is not built.
 */
function heldStoreModuleProblems(files: Record<string, string>, unwalked: Record<string, string> = {}): string[] {
  const STORE = 'lib/held-limit-store.ts'
  const HELPERS_HOME = 'lib/stuck-limit.ts'
  const NAMES_IT = /held-limit|HeldLimitFile|HeldLimitStore|heldLimitFilePath/
  const LOADERS = new Set(['eval', 'Function', 'require', 'createRequire'])
  /** The computed import() calls the plugin has today, by file and exact text: a new one must be named here. */
  const COMPUTED_IMPORTS_KNOWN = new Set(['lib/marketplace-update.mjs: import(MODULE_SOURCES[name])'])
  const read = (rel: string): string | null => {
    if (rel in files) return files[rel]
    if (rel in unwalked) return unwalked[rel]
    const full = join(PLUGIN_ROOT, ...rel.split('/'))
    return existsSync(full) && statSync(full).isFile() ? readFileSync(full, 'utf8') : null
  }
  const pkg = JSON.parse(read('package.json') ?? '{}') as {
    name?: string
    imports?: Record<string, unknown>
    exports?: unknown
  }
  /** A path from the root resolved the way tsx and node resolve the plugin's own files; null outside it. */
  const fileOf = (base: string): string | null => {
    if (base.startsWith('..') || base.split('/').includes('node_modules')) return null
    for (const c of [
      base,
      base.replace(/\.js$/, '.ts'),
      base.replace(/\.mjs$/, '.mts'),
      base.replace(/\.cjs$/, '.cts'),
      `${base}.ts`,
      `${base}/index.ts`,
    ]) {
      if (read(c) !== null) return c
    }
    return null
  }
  /**
   * (g) The plugin file a specifier names: a relative one, a '#' subpath one
   * (package.json `imports`) or the package's own name (`exports`); null for
   * another package, 'unresolved' when it should be a plugin file and is not.
   */
  const resolveAny = (from: string, spec: string): string | null => {
    if (spec.startsWith('.')) return fileOf(posix.normalize(posix.join(posix.dirname(from), spec)))
    const own = !!pkg.name && (spec === pkg.name || spec.startsWith(`${pkg.name}/`))
    if (!spec.startsWith('#') && !own) return null
    const map = spec.startsWith('#') ? pkg.imports : pkg.exports
    const key = spec.startsWith('#') ? spec : `.${spec.slice((pkg.name ?? '').length)}`
    const target = map && typeof map === 'object' ? (map as Record<string, unknown>)[key] : undefined
    const t =
      typeof target === 'string'
        ? target
        : target && typeof target === 'object'
          ? ((target as Record<string, unknown>).import ?? (target as Record<string, unknown>).default)
          : undefined
    return typeof t === 'string' && t.startsWith('./') ? (fileOf(posix.normalize(t.slice(2))) ?? 'unresolved') : 'unresolved'
  }
  const resolve = (from: string, spec: string): string | null => {
    const r = resolveAny(from, spec)
    return r === 'unresolved' ? null : r
  }
  const parsed = new Map<string, ts.SourceFile>()
  const parse = (rel: string): ts.SourceFile | null => {
    const text = read(rel)
    if (text === null) return null
    let sf = parsed.get(rel)
    if (!sf) {
      // The same text parses to the same tree, so one parse serves every
      // mutant that leaves the file alone. Parsing all of them again for each
      // mutant took 270 s on a Windows runner, the runner's whole limit.
      const kept = treesKept.get(rel)
      sf =
        kept?.text === text
          ? kept
          : ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
      countRootReads(sf)
      if (!kept) treesKept.set(rel, sf)
      parsed.set(rel, sf)
    }
    return sf
  }
  /** Whether a file holds one of the known computed import() calls. */
  const hasKnownComputed = (rel: string, sf: ts.SourceFile): boolean =>
    nodesOf(sf).some(
      (n) =>
        ts.isCallExpression(n) &&
        n.expression.kind === ts.SyntaxKind.ImportKeyword &&
        COMPUTED_IMPORTS_KNOWN.has(`${rel}: ${n.getText(sf)}`),
    )
  /**
   * Every specifier a file loads: import, export from, a plain import(), and
   * (h) in a file holding a known computed import(), every relative string it
   * names, so what MODULE_SOURCES can load is reachable and judged.
   */
  const specifiersOf = (rel: string, sf: ts.SourceFile): string[] => {
    const specs: string[] = []
    const known = hasKnownComputed(rel, sf)
    for (const node of nodesOf(sf)) {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        specs.push(node.moduleSpecifier.text)
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0] &&
        ts.isStringLiteralLike(node.arguments[0])
      ) {
        specs.push(node.arguments[0].text)
      } else if (known && ts.isStringLiteralLike(node) && node.text.startsWith('.')) {
        specs.push(node.text)
      }
    }
    return specs
  }
  // (d) Everything the daemon loads from server.ts, test/ included.
  const reachable = new Set<string>()
  const queue = ['server.ts']
  while (queue.length > 0) {
    const rel = queue.shift() as string
    if (reachable.has(rel)) continue
    reachable.add(rel)
    if (rel === STORE) continue
    const sf = parse(rel)
    if (!sf) continue
    for (const s of specifiersOf(rel, sf)) {
      const to = resolve(rel, s)
      if (to) queue.push(to)
    }
  }
  const isConcat = (n: ts.Node | undefined): n is ts.BinaryExpression =>
    !!n && ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken
  /** (j) A const name's initializer in the same file (its first const declaration); undefined when none. */
  const constInit = (sf: ts.SourceFile, name: string): ts.Expression | undefined => constInitsOf(sf).get(name)
  /**
   * (e) The literal text of a string expression with its + and template parts
   * folded, and (j) a const name folded to its initializer, an array literal's
   * .join(sep) and a string's .concat(...) folded too; null when it has none.
   */
  const literalText = (n: ts.Node, sf: ts.SourceFile, depth = 0): string | null => {
    if (depth > 8) return null
    const lt = (x: ts.Node): string | null => literalText(x, sf, depth + 1)
    if (ts.isStringLiteralLike(n)) return n.text
    if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n)) return lt(n.expression)
    if (ts.isIdentifier(n)) {
      const init = constInit(sf, n.text)
      return init ? lt(init) : null
    }
    if (isConcat(n)) {
      const a = lt(n.left)
      const b = lt(n.right)
      return a === null && b === null ? null : (a ?? '') + (b ?? '')
    }
    if (ts.isTemplateExpression(n)) {
      let s = n.head.text
      for (const span of n.templateSpans) s += (lt(span.expression) ?? '') + span.literal.text
      return s
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const method = n.expression.name.text
      const target = n.expression.expression
      if (method === 'join' && ts.isArrayLiteralExpression(target)) {
        const sepText = n.arguments[0] ? (lt(n.arguments[0]) ?? '') : ','
        return target.elements.map((e) => lt(e) ?? '').join(sepText)
      }
      if (method === 'concat') {
        const head = lt(target)
        if (head !== null) return head + n.arguments.map((a) => lt(a) ?? '').join('')
      }
    }
    return null
  }
  const out: string[] = []
  const judged = [...new Set([...Object.keys(files), ...reachable])].sort()
  let plainImports = 0
  for (const name of judged) {
    if (name === STORE) continue
    const sf = parse(name)
    if (!sf) continue
    const loads = reachable.has(name)
    /** The one plain import's specifier, the one string allowed to name the store. */
    let allowed: ts.Node | undefined
    for (const node of nodesOf(sf)) {
      if (node === allowed) continue
      // (g) A specifier that should name a plugin file and names none is refused where the daemon loads it.
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        loads &&
        resolveAny(name, node.moduleSpecifier.text) === 'unresolved'
      ) {
        out.push(`${name}: a specifier the guard cannot resolve to a plugin file: ${node.moduleSpecifier.text}`)
      }
      // The store reached by module: only server.ts's one plain named import.
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        resolve(name, node.moduleSpecifier.text) === STORE
      ) {
        const clause = ts.isImportDeclaration(node) ? node.importClause : undefined
        const bindings = clause?.namedBindings
        const plain =
          name === 'server.ts' &&
          node.moduleSpecifier.text.startsWith('.') &&
          ts.isImportDeclaration(node) &&
          !!clause &&
          !clause.isTypeOnly &&
          !clause.name &&
          !!bindings &&
          ts.isNamedImports(bindings) &&
          bindings.elements.every((e) => !e.propertyName && !e.isTypeOnly) &&
          bindings.elements.map((e) => e.name.text).sort().join() === 'heldLimitFilePath,openHeldLimitStore'
        if (plain) {
          plainImports++
          allowed = node.moduleSpecifier
          continue
        }
        out.push(`${name}: reaches the store: ${node.getText(sf).slice(0, 90)}`)
      }
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const arg = node.arguments[0]
        if (arg && ts.isStringLiteralLike(arg)) {
          const r = resolveAny(name, arg.text)
          if (r === STORE) out.push(`${name}: an import() of the store`)
          if (r === 'unresolved' && loads) out.push(`${name}: an import() the guard cannot resolve: ${arg.text}`)
        } else if (loads && !COMPUTED_IMPORTS_KNOWN.has(`${name}: ${node.getText(sf)}`)) {
          out.push(`${name}: an import() of a specifier the guard cannot read: ${node.getText(sf).slice(0, 80)}`)
        }
      }
      if (ts.isIdentifier(node)) {
        if ((node.text === 'readHeldLimitFile' || node.text === 'writeHeldLimitFile') && name !== HELPERS_HOME) {
          out.push(`${name}: names ${node.text}`)
        }
        // (f) A loader by name, called, read or passed (globalThis.eval too).
        if (loads && LOADERS.has(node.text) && !isTypeOnlyName(node) && !isBuiltinLoader(node)) out.push(`${name}: names ${node.text}`)
        // (i) A function's constructor is Function (or AsyncFunction): a loader by another name.
        // Reading only its .name or .prototype (answer-privacy.js and storage.js today) loads nothing.
        const p = node.parent
        if (loads && node.text === 'constructor' && ts.isPropertyAccessExpression(p) && p.name === node) {
          const up = p.parent
          const onlyReads =
            ts.isPropertyAccessExpression(up) &&
            up.expression === p &&
            (up.name.text === 'name' || up.name.text === 'prototype')
          if (!onlyReads) out.push(`${name}: reads a constructor: ${up.getText(sf).slice(0, 60)}`)
        }
      }
      // (e) A whole string expression, its parts folded; (j) a join or concat call too.
      const stringy =
        ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || isConcat(node) || ts.isCallExpression(node)
      const part =
        !!node.parent &&
        (isConcat(node.parent) || ts.isTemplateSpan(node.parent) || ts.isParenthesizedExpression(node.parent))
      if (stringy && !part) {
        const s = literalText(node, sf)
        if (s !== null && NAMES_IT.test(s)) out.push(`${name}: "${s.slice(0, 60)}" in ${ts.SyntaxKind[node.parent.kind]}`)
        // (f) A loader reached by a string key: globalThis['ev' + 'al']; (i) a constructor too.
        if (
          loads &&
          s !== null &&
          (LOADERS.has(s) || s === 'constructor') &&
          ts.isElementAccessExpression(node.parent) &&
          node.parent.argumentExpression === node
        ) {
          out.push(`${name}: reaches ${s} by a string key`)
        }
      }
      // (j) A const key whose folded value names a loader is one too (const k = 'ev' + 'al'; globalThis[k]).
      if (loads && ts.isElementAccessExpression(node) && ts.isIdentifier(node.argumentExpression)) {
        const s = literalText(node.argumentExpression, sf)
        if (s !== null && (LOADERS.has(s) || s === 'constructor')) out.push(`${name}: reaches ${s} by a const key`)
      }
    }
  }
  if (plainImports !== 1) out.push(`server.ts: ${plainImports} plain imports of the store, not 1`)
  // (k) Code the parser does not read is matched as raw text: no line of it may name the held stop.
  for (const [rel, text] of Object.entries(rawSources(unwalked))) {
    if (NAMES_IT.test(text)) out.push(`${rel}: names the held stop in code the parser does not read`)
  }
  return out
}

/**
 * Makes a parsed tree count the reads of its own root into rootReads. A walk
 * from the root has to ask it for its children, by ts.forEachChild (which reads
 * `statements`) or by getChildren, whoever wrote the walk and wherever it is.
 * Not seen: a walk that starts below the root, or a tree not handed out by parse.
 */
function countRootReads(sf: ts.SourceFile): void {
  if (rootsCounted.has(sf)) return
  rootsCounted.add(sf)
  const { kind, statements, getChildren } = sf
  Object.defineProperties(sf, {
    kind: { get: () => (rootReads.passes++, kind) },
    statements: { get: () => (rootReads.walks++, statements) },
    getChildren: { value: (from?: ts.SourceFile) => (rootReads.walks++, getChildren.call(sf, from)) },
  })
}

/**
 * Every node of one file in source order, a parent before its children. The
 * guard's rules read this list, so each rule still sees every node of every
 * file for every mutant, and only a tree not seen before is walked.
 */
function nodesOf(sf: ts.SourceFile): ts.Node[] {
  const kept = nodesKept.get(sf)
  if (kept) return kept
  const nodes: ts.Node[] = []
  const visit = (n: ts.Node): void => {
    nodes.push(n)
    ts.forEachChild(n, visit)
  }
  visit(sf)
  nodesKept.set(sf, nodes)
  return nodes
}

/**
 * Rule (j)'s const names of one file, each with the initializer of its first
 * const declaration in source order. They are listed once per tree: a walk per
 * name looked up was about 6800 walks of whole files for each judged mutant.
 */
function constInitsOf(sf: ts.SourceFile): Map<string, ts.Expression> {
  const kept = constInitsKept.get(sf)
  if (kept) return kept
  const inits = new Map<string, ts.Expression>()
  for (const n of nodesOf(sf)) {
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer &&
      ts.isVariableDeclarationList(n.parent) &&
      n.parent.flags & ts.NodeFlags.Const &&
      !inits.has(n.name.text)
    ) {
      inits.set(n.name.text, n.initializer)
    }
  }
  constInitsKept.set(sf, inits)
  return inits
}

/** An identifier that names a type only (`fn: Function`), which loads nothing. */
function isTypeOnlyName(node: ts.Identifier): boolean {
  const p = node.parent
  return ts.isTypeReferenceNode(p) || ts.isExpressionWithTypeArguments(p) || ts.isQualifiedName(p)
}

/** Exactly `createRequire(import.meta.url)`, the initializer of `const require`. */
function isOwnRequireInit(call: ts.Node): boolean {
  if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression) || call.expression.text !== 'createRequire') return false
  const [arg, ...rest] = call.arguments
  const urlOfThisFile =
    !!arg && rest.length === 0 && ts.isPropertyAccessExpression(arg) && arg.name.text === 'url' &&
    ts.isMetaProperty(arg.expression) && arg.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
    arg.expression.name.text === 'meta'
  const decl = call.parent
  return urlOfThisFile && ts.isVariableDeclaration(decl) && decl.initializer === call &&
    ts.isIdentifier(decl.name) && decl.name.text === 'require' &&
    ts.isVariableDeclarationList(decl.parent) && (decl.parent.flags & ts.NodeFlags.Const) !== 0
}

/** Rule (l): a createRequire or require use that can load only Node's own modules. */
function isBuiltinLoader(node: ts.Identifier): boolean {
  const p = node.parent
  if (node.text === 'createRequire') {
    if (ts.isImportSpecifier(p) && p.name === node && !p.propertyName && !p.isTypeOnly) {
      const declaration = p.parent.parent.parent
      return ts.isImportDeclaration(declaration) && ts.isStringLiteral(declaration.moduleSpecifier) &&
        declaration.moduleSpecifier.text === 'node:module'
    }
    return ts.isCallExpression(p) && p.expression === node && isOwnRequireInit(p)
  }
  if (node.text === 'require') {
    if (ts.isVariableDeclaration(p) && p.name === node) return !!p.initializer && isOwnRequireInit(p.initializer)
    const [arg, ...rest] = ts.isCallExpression(p) && p.expression === node ? p.arguments : []
    return !!arg && rest.length === 0 && ts.isStringLiteral(arg) && /^node:[a-z_]+(?:\/[a-z_]+)*$/.test(arg.text)
  }
  return false
}

test('F5 (stuckfix8): the held stop store is reached only by its one door, judged by the module', () => {
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const openLine = 'const heldLimitStore = openHeldLimitStore(heldLimitFilePath(homedir(), ASSISTANT_ID))\n'
  assert.ok(src.includes(openLine))
  // The walk reads the plugin's sources (else (b) and (c) would pass on nothing).
  const read = Object.keys(pluginSources())
  for (const f of ['server.ts', 'lib/held-limit-store.ts', 'lib/stuck-limit.ts']) assert.ok(read.includes(f), f)
  assert.ok(read.filter((f) => f.startsWith('lib/')).length > 100)
  assert.ok(!read.some((f) => f.startsWith('test/') || f.includes('node_modules/')))
  // Rule (k) reads the code the parser does not (else it would pass on nothing).
  const raw = Object.keys(rawSources({}))
  for (const f of ['bin/bgos-agent', 'hooks/hooks.json', 'bin/hoai.ps1', 'bin/hoai-bootstrap.sh']) assert.ok(raw.includes(f), f)
  assert.ok(!raw.some((f) => read.includes(f) || /^(test|docs)\//.test(f) || f === 'README.md' || f === 'CHANGELOG.md'))
  assert.doesNotThrow(() => assertHeldStopDoor(src))
  assert.equal(HELD_DOOR_MUTANTS.length, 36)
  const missed: string[] = []
  for (const m of HELD_DOOR_MUTANTS) {
    try {
      assertHeldStopDoor(m.imports + src.replace(openLine, openLine + m.body), m.extra)
      missed.push(m.name)
    } catch (err) {
      assert.ok(err instanceof assert.AssertionError, `${m.name}: ${String(err)}`)
    }
  }
  assert.deepEqual(missed, [], 'the door guard catches every mutant')
})

test('stuckfix10 (i): a constructor read is a loader on its own, its .name and .prototype reads are not', () => {
  // V4 is also caught by (j)'s folding of its names, so this case is the one
  // that fails when rule (i) alone is taken out.
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const openLine = 'const heldLimitStore = openHeldLimitStore(heldLimitFilePath(homedir(), ASSISTANT_ID))\n'
  const judge = (body: string): string[] =>
    heldStoreModuleProblems({ ...walkedSources({}), 'server.ts': src.replace(openLine, openLine + body) })
  const loader = judge("void (async () => {}).constructor('return 1')()\n")
  assert.ok(loader.some((p) => p.startsWith('server.ts: reads a constructor')), loader.join('\n'))
  assert.deepEqual(judge('void (async () => {}).constructor.name\nvoid (async () => {}).constructor.prototype\n'), [])
})

test('stuckfix10 (f): a loader is refused on its own, by name, by a string key and by a const key, a type name is not', () => {
  // Every eval, Function and createRequire row of F5 is also caught by the
  // store's name in its folded strings, so this case is the one that fails
  // when rule (f) alone is taken out.
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const openLine = 'const heldLimitStore = openHeldLimitStore(heldLimitFilePath(homedir(), ASSISTANT_ID))\n'
  const judge = (body: string): string[] =>
    heldStoreModuleProblems({ ...walkedSources({}), 'server.ts': src.replace(openLine, openLine + body) })
  assert.ok(judge("void eval('1')\n").includes('server.ts: names eval'))
  assert.ok(judge("void (globalThis as any)['ev' + 'al']('1')\n").includes('server.ts: reaches eval by a string key'))
  assert.ok(judge("const loaderKey = 'Func' + 'tion'\nvoid (globalThis as any)[loaderKey]\n").includes('server.ts: reaches Function by a const key'))
  assert.deepEqual(judge('const typedOnly: Function | null = null\nvoid typedOnly\n'), [])
})

test('rule (l): a require of a node: builtin is not a loader, every other require still is', () => {
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const openLine = 'const heldLimitStore = openHeldLimitStore(heldLimitFilePath(homedir(), ASSISTANT_ID))\n'
  const judge = (body: string): string[] =>
    heldStoreModuleProblems({ ...walkedSources({}), 'server.ts': src.replace(openLine, openLine + body) })
  const own = "import { createRequire } from 'node:module'\nconst require = createRequire(import.meta.url)\n"
  // Two whole walks prove the rule is wired into the guard; each mutant below is judged on its own text, which is
  // the same per identifier check (a whole walk per mutant would cost about 5 s each).
  assert.deepEqual(judge(own + "void require('node:crypto')\nvoid require('node:_http_common')\n"), [])
  assert.ok(judge(own + "void require('./lib/stuck-limit.js')\n").includes('server.ts: names require'))
  const loaderNames = (body: string): string[] => {
    const sf = ts.createSourceFile('server.ts', body, ts.ScriptTarget.Latest, true)
    const names: string[] = []
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && ['require', 'createRequire'].includes(node.text) && !isTypeOnlyName(node) && !isBuiltinLoader(node)) {
        names.push(`server.ts: names ${node.text}`)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
    return names
  }
  assert.deepEqual(loaderNames("void require('node:fs/promises')\n"), [])
  for (const [body, problem] of [
    [own + "void require('./lib/stuck-limit.js')\n", 'server.ts: names require'],
    [own + "void require(['node:', 'fs'].join(''))\n", 'server.ts: names require'],
    [own + "const builtin = 'node:fs'\nvoid require(builtin)\n", 'server.ts: names require'],
    [own + "void require('node:fs', 'extra')\n", 'server.ts: names require'],
    [own + "void require('fs')\n", 'server.ts: names require'],
    [own + 'const load = require\n', 'server.ts: names require'],
    ["import { createRequire } from 'node:module'\nconst load = createRequire(import.meta.url)\nvoid load('node:fs')\n", 'server.ts: names createRequire'],
    ["import { createRequire } from 'node:module'\nlet require = createRequire(import.meta.url)\n", 'server.ts: names require'],
    ["import { createRequire } from 'node:module'\nconst require = createRequire(new URL('./lib/', import.meta.url))\n", 'server.ts: names createRequire'],
    ["import { createRequire as cr } from 'node:module'\nconst require = cr(import.meta.url)\n", 'server.ts: names createRequire'],
    ["import { createRequire } from 'module-alias'\n", 'server.ts: names createRequire'],
  ] as const) {
    assert.ok(loaderNames(body).includes(problem), `${body.trim()}\n${loaderNames(body).join('\n')}`)
  }
})

test('stuckfix10 (c): another lib file that names the file helpers is refused, with no store name in it', () => {
  // F5's helper rows sit in server.ts, where the older F7 check catches them
  // too, so this case is the one that fails when rule (c) alone is taken out.
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const extra = {
    'lib/held-copy.ts':
      "import { readHeldLimitFile } from './stuck-limit.js'\n" +
      'export function copyOf(file: string): unknown {\n  return readHeldLimitFile(file)\n}\n',
  }
  const problems = heldStoreModuleProblems({ ...walkedSources(extra), 'server.ts': src }, extra)
  assert.ok(problems.includes('lib/held-copy.ts: names readHeldLimitFile'), problems.join('\n'))
})

test("stuckfix10 (the reviewer's ruling 2): the door guard's header states its scope, honest mistakes, not deliberate obfuscation", () => {
  const self = readFileSync(new URL(import.meta.url), 'utf8')
  const at = self.indexOf('\nfunction heldStoreModuleProblems(')
  assert.ok(at > 0)
  const header = self.slice(self.lastIndexOf('/**', at), at).replace(/\n \* ?/g, ' ')
  for (const words of [
    'SCOPE',
    'catch an honest mistake',
    'a second plain import of the store',
    'a direct write of the held file',
    'its commands and skills written in Markdown included',
    'not to win against deliberate obfuscation inside our own code',
    'reports it as a note, not a FIX',
  ]) {
    assert.ok(header.includes(words), `the header says: ${words}`)
  }
})

// Lane stuckfix11, REPORT-RVSTUCKLIMIT11 J1, the reviewer's ruling 1: the bash
// supervisor (bin/bgos-agent) works in the agent's state folder
// (~/.bgos-agent/<id>), which held the held file too, and already removes a
// stale file there by name on a reinstall. The held file now has a folder of
// its own one level down, which the supervisor never names or writes in.

/** Every path bin/bgos-agent names inside an agent's state folder, with the function it sits in. */
function supervisorStatePaths(
  agent = readFileSync(new URL('../bin/bgos-agent', import.meta.url), 'utf8'),
): Array<{ path: string; fn: string }> {
  const lines = agent.split('\n')
  const out: Array<{ path: string; fn: string }> = []
  let fn = ''
  for (const line of lines) {
    const def = /^([A-Za-z_][A-Za-z0-9_]*)\(\)\s*\{/.exec(line)
    if (def) fn = def[1]
    // $statedir in the supervisor, $sd in the run.sh it writes, $dir and $state_dir in its helpers.
    for (const m of line.matchAll(/\$\{?(?:statedir|sd|dir|state_dir)\}?"?\/([^\s"')|;]*)/g)) out.push({ path: m[1], fn })
    // Lane stuckfix12 N2: a path built through the folder's helper ("$(statedir_for "$id")"/...).
    for (const m of line.matchAll(/\$\(statedir_for [^)]*\)"?\/([^\s"')|;]*)/g)) out.push({ path: m[1], fn })
    // Lane stuckfix12 N2: a find over the state folder reaches every entry in it, the held folder included.
    for (const m of line.matchAll(/\bfind\s+"?(?:\$\{?(?:statedir|sd|dir|state_dir)\}?|\$\(statedir_for [^)]*\))"?(?=[\s;|)]|$)/g)) {
      out.push({ path: '', fn: `${fn} (a find over the state folder at ${m.index})` })
    }
    // An agent's folder reached from the state root by a variable ($STATE_ROOT/$id/...).
    for (const m of line.matchAll(/\$\{?STATE_ROOT\}?"?\/"?\$/g)) out.push({ path: `STATE_ROOT/${m.index}`, fn: `${fn} (an agent folder by its id)` })
  }
  return out
}

/**
 * The supervisor's paths that are not one of its own files directly in the
 * state folder. Only the uninstall (remove_state_keep_pin) takes whole
 * entries, the held folder included: it ends the agent's claude, so the stop
 * on its picker ends with it.
 */
function supervisorWritesBeside(named: Array<{ path: string; fn: string }>): Array<{ path: string; fn: string }> {
  return named.filter(
    (n) =>
      !(n.fn === 'remove_state_keep_pin' && /^[.[\]!?*]+$/.test(n.path)) &&
      (n.path.includes('/') || /[*?[]/.test(n.path) || n.path === 'held-limit' || n.path === '' || n.fn.includes('by its id')),
  )
}

test('stuckfix11 J1: the held file has a folder of its own, and the supervisor never writes beside it', async () => {
  const { heldLimitFilePath } = await import('../lib/held-limit-store.ts')
  const { agentStateDir } = await import('../lib/update-readiness.ts')
  const home = join(sep, 'home', 'someone')
  const state = agentStateDir(home, 873) as string
  assert.equal(dirname(heldLimitFilePath(home, 873)), join(state, 'held-limit'))
  const named = supervisorStatePaths()
  // The walk finds the supervisor's files (else the rule below would pass on nothing).
  for (const f of ['run.expect', 'run.sh', 'agent.log', 'failcount', 'launch-status', 'hoai.err']) {
    assert.ok(named.some((n) => n.path === f), `the supervisor's ${f} is found`)
  }
  // Each is a file directly in the state folder, never the held folder or a
  // path inside it.
  assert.deepEqual(supervisorWritesBeside(named), [], 'the supervisor writes only its own files, directly in the state folder')
})

test('stuckfix12 N2: the supervisor case also sees a path built through $(statedir_for ...) and a find over the state folder', () => {
  // REPORT-RVSTUCKLIMIT12 N2: each line after the reinstall's run.expect
  // cleanup reaches the held folder; the last two passed the round 11 case
  // (marked "round 11 passed it").
  const rows = [
    'rm -rf "$statedir"/*',
    'rm -rf "$statedir/held-limit"',
    'rm -rf "$(statedir_for "$ASSISTANT_ID")"/* (round 11 passed it)',
    'find "$statedir" -mindepth 1 -mtime +1 -delete (round 11 passed it)',
  ]
  const missed = rows.filter((row) => {
    const line = '  ' + row.replace(' (round 11 passed it)', '') + '\n'
    return supervisorWritesBeside(supervisorStatePaths(supervisorWithLine(line))).length === 0
  })
  assert.deepEqual(missed, [], 'the supervisor case sees every line that reaches the held folder')
})

test('stuckfix11 J1: a sweep of every file directly in the state folder, by a real bash, leaves the held stop', async () => {
  const { heldLimitFilePath, openHeldLimitStore } = await import('../lib/held-limit-store.ts')
  const { agentStateDir } = await import('../lib/update-readiness.ts')
  const home = scratchDir('stuck-limit-held-sweep')
  const state = agentStateDir(home, 873) as string
  const held = nextHeldLimit({ held: null, tail: PICKER_TAIL, nowMs: BEFORE_RESET_MS, claudeStartedAtMs: CLAUDE_STARTED_MS })
  assert.ok(held)
  assert.equal(openHeldLimitStore(heldLimitFilePath(home, 873)).move(held), true)
  for (const f of ['run.expect', 'run.sh', 'failcount', 'supervisor-generation']) writeFileSync(join(state, f), 'x\n')
  // The supervisor's kind of cleanup, with no name in it: every plain file in its folder.
  execFileSync('bash', ['-c', 'for f in "$1"/*; do if [ -f "$f" ]; then rm -f "$f"; fi; done', 'sweep', state])
  assert.equal(existsSync(join(state, 'run.expect')), false, 'the sweep ran')
  assert.deepEqual(openHeldLimitStore(heldLimitFilePath(home, 873)).current(), held)
})

test('stuckfix11 J1: a held file in the old place (plugin 0.92.2 and before) is moved into its folder at open, so an update during a stop keeps it', async () => {
  const { heldLimitFilePath, openHeldLimitStore } = await import('../lib/held-limit-store.ts')
  const { agentStateDir } = await import('../lib/update-readiness.ts')
  const home = scratchDir('stuck-limit-held-old-place')
  const state = agentStateDir(home, 873) as string
  const old = join(state, 'held-limit.json')
  const file = heldLimitFilePath(home, 873)
  const held = nextHeldLimit({ held: null, tail: PICKER_TAIL, nowMs: BEFORE_RESET_MS, claudeStartedAtMs: CLAUDE_STARTED_MS })
  assert.ok(held)
  writeHeldLimitFile(old, held)
  // The updated daemon opens its store: the stop is held, and only in the new place.
  const store = openHeldLimitStore(file)
  assert.deepEqual(store.current(), held)
  assert.equal(existsSync(old), false, 'the old file is moved, never left beside the supervisor')
  assert.deepEqual(readHeldLimitFile(file), held)
  // Once the new file is there, an old one found beside the supervisor again is never read.
  assert.equal(store.move(null), true)
  writeHeldLimitFile(old, held)
  assert.equal(openHeldLimitStore(file).current(), null)
  // The shared fallback (no id) moves the same way.
  const oldUnknown = join(home, '.bgos-agent', 'unknown', 'held-limit.json')
  writeHeldLimitFile(oldUnknown, held)
  assert.deepEqual(openHeldLimitStore(heldLimitFilePath(home, null)).current(), held)
  assert.equal(existsSync(oldUnknown), false)
})

test('stuckfix11 N1: rule (a), the computed import() refusal and the .concat fold each have a case of their own', () => {
  // REPORT-RVSTUCKLIMIT11 N1: each of these parts was taken out alone with
  // every other case still green; each check below fails when its part alone
  // is out, so every rule of rounds 8 to 11 fails some case alone.
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const openLine = 'const heldLimitStore = openHeldLimitStore(heldLimitFilePath(homedir(), ASSISTANT_ID))\n'
  const plainImport = "import { heldLimitFilePath, openHeldLimitStore } from './lib/held-limit-store.js'\n"
  assert.equal(src.split(plainImport).length, 2, 'the one plain import is there once')
  const judge = (server: string): string[] => heldStoreModuleProblems({ ...walkedSources({}), 'server.ts': server })
  const withBody = (body: string): string[] => judge(src.replace(openLine, openLine + body))
  // (a) only the one plain named import is let through in server.ts.
  const ns = judge("import * as heldNs from './lib/held-limit-store.js'\n" + src)
  assert.ok(ns.some((p) => p.startsWith('server.ts: reaches the store: import * as heldNs')), ns.join('\n'))
  // (a) exactly one plain import.
  const twice = judge(src.replace(plainImport, plainImport + plainImport))
  assert.ok(twice.includes('server.ts: 2 plain imports of the store, not 1'), twice.join('\n'))
  // (f) an import() of a specifier the guard cannot read.
  const computed = withBody("const someName = process.env.HOAI_SOME_MODULE ?? ''\nvoid import(someName)\n")
  assert.ok(computed.includes('server.ts: an import() of a specifier the guard cannot read: import(someName)'), computed.join('\n'))
  // (j) a string's .concat(...) is folded before it is matched.
  const concat = withBody("writeFileSync(pathJoin(agentStateDir(homedir(), ASSISTANT_ID) ?? '', 'held'.concat('-limit.json')), 'null')\n")
  assert.ok(concat.some((p) => p.startsWith('server.ts: "held-limit.json"')), concat.join('\n'))
})

test('(j) a const name folds to its first const declaration in the file, and a let never counts', () => {
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const openLine = 'const heldLimitStore = openHeldLimitStore(heldLimitFilePath(homedir(), ASSISTANT_ID))\n'
  const named = (declared: string): boolean =>
    heldStoreModuleProblems({
      ...walkedSources({}),
      'server.ts': src.replace(openLine, `${openLine}${declared}writeFileSync(foldedStem + '-limit.json', 'null')\n`),
    }).some((p) => p.startsWith('server.ts: "held-limit.json"'))
  assert.equal(named("{ const foldedStem = 'held' }\n{ const foldedStem = 'other' }\n"), true, 'the first const is read')
  assert.equal(named("{ const foldedStem = 'other' }\n{ const foldedStem = 'held' }\n"), false, 'a later const is not')
  assert.equal(named("{ let foldedStem = 'other' }\n{ const foldedStem = 'held' }\n"), true, 'a let before it is passed over')
})

test('speed: a judged mutant walks only the tree it changes, once, and more code in it costs no more passes', () => {
  // Walking a whole file for each const name looked up was about 6800 walks and
  // 5 s for each judged mutant, and this file passed the 270 s idle limit of a
  // Windows runner. The roots of the trees count (see countRootReads), so a walk
  // is seen wherever it is written, not only in nodesOf. Counts, not a clock, so
  // a slow machine cannot fail it.
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const cost = (added: string): { walks: number; passes: number } => {
    const before = { ...rootReads }
    const server = `${src}\n{\n${added}}\n`
    assert.deepEqual(heldStoreModuleProblems({ ...walkedSources({}), 'server.ts': server }), [])
    return { walks: rootReads.walks - before.walks, passes: rootReads.passes - before.passes }
  }
  cost('') // The first call may parse and walk every file; the calls after it may not.
  const small = cost('void 0\n')
  assert.equal(small.walks, 1, 'only the changed server.ts is walked, and once')
  // 200 more consts, each looked up by name in a sum, a template, a join and a key.
  let more = ''
  for (let i = 0; i < 200; i++) {
    const n = `speedName${i}`
    more += `const ${n} = 'speed${i}'\nvoid [${n} + '-a']\nvoid \`\${${n}}-b\`\nvoid [${n}, 'c'].join('-')\nvoid ({} as any)[${n}]\n`
  }
  // A lookup that goes through a tree again, or through its kept node list, adds a pass for each name.
  assert.deepEqual(cost(more), small, 'looking up more names takes no more walks and no more passes')
})

test('stuckfix11 (b): a lib file that reaches the store by a # specifier is refused itself, not only through package.json', () => {
  // Rule (k) also reads package.json as raw text, so V3b's imports map naming
  // the store is caught there too and F5 no longer fails with (b) alone taken
  // out; this case is the one that does.
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const extra = { 'package.json': packageJsonWithHeldDoor(), 'lib/held-door-hash.ts': HELD_DOOR_HASH }
  const problems = heldStoreModuleProblems({ ...walkedSources(extra), 'server.ts': src }, extra)
  assert.ok(problems.some((p) => p.startsWith("lib/held-door-hash.ts: reaches the store: import { openHeldLimitStore")), problems.join('\n'))
})

test("stuckfix12 K1: rule (k) reads the plugin's commands and skills, Markdown the agent runs, and skips only the root README.md and CHANGELOG.md", () => {
  // REPORT-RVSTUCKLIMIT12 K1: a command's ! line runs before the prompt, and
  // a command or skill that says "run this with the Bash tool" is run by the
  // agent, so they are code the plugin ships, read as raw text like the rest.
  const raw = Object.keys(rawSources({}))
  for (const f of ['commands/doctor.md', 'commands/pair.md', 'skills/bgos-partner-setup/SKILL.md', 'skills/hoai-browser/SKILL.md']) {
    assert.ok(raw.includes(f), `rule (k) reads ${f}`)
  }
  // Only the two prose files at the root stay out (docs/ and test/ stay out as before).
  for (const f of ['README.md', 'CHANGELOG.md']) assert.ok(!raw.includes(f), `rule (k) skips ${f}`)
  // A new command file a mutant adds is read too.
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const extra = { 'commands/clear-stop.md': '!`rm -f "$HOME/.bgos-agent/$BGOS_ASSISTANT_ID/held-limit/held-limit.json"`\n' }
  const problems = heldStoreModuleProblems({ ...walkedSources(extra), 'server.ts': src }, extra)
  assert.ok(problems.includes('commands/clear-stop.md: names the held stop in code the parser does not read'), problems.join('\n'))
})

test('a claude started after the record never starts a stop (a restart has no picker yet)', () => {
  const restarted = LIMIT_AT_MS + 60_000
  assert.equal(nextHeldLimit({ held: null, tail: PICKER_TAIL, nowMs: BEFORE_RESET_MS, claudeStartedAtMs: restarted }), null)
})
