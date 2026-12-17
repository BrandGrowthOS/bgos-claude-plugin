/**
 * ONE RULE for a prompt that ran with no private turn marker (board row 01a28032, round 5).
 *
 * The private turn hook leaves one file for it, named by its session (lib/private-turn.mjs leavePrivateUnmarked). While
 * that file stands nobody acts. It stands until THAT session ends its turn, or when it is older than the daemon's own CLI
 * process. Nothing else is asked: not which marker is there, not who wrote it, not which session the daemon believes it is
 * in, not what is left of a payload that was cut. Five rounds of reviews each found a way past one of those questions.
 *
 * Every case here fails at c0ae5cb7 unless it says otherwise.
 *
 * Run with: npx tsx --test test/private-turn-unmarked-rule.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { recordPrivateBoundary } from '../bin/hoai-private-turn-hook.mjs'
import { attachedMarkerPath, floorKey, markFloorAttached } from '../lib/floor-state.mjs'
import { createPrivateTurnTracker, privateMarkerPath, readPrivateJson, requirePrivateTurn, turnAwarePrivateTurn } from '../lib/private-turn.mjs'
import { renderChannel } from './helpers/private-turn-host.ts'
import { scratchDir } from './helpers/scratch-dirs'

const HOOK = fileURLToPath(new URL('../bin/hoai-private-turn-hook.mjs', import.meta.url))
const FAULT = pathToFileURL(fileURLToPath(new URL('./helpers/marker-fault.mjs', import.meta.url))).href
const OWNER = 'user_owner'
const ALICE = 'user_alice'
/** Another claude of the same folder: a person's own, or a `claude -p` the agent started. */
const X = 'session-x'

/** The next moment of the real clock: each step of the CLI comes after the one before it. */
const later = () => { const now = Date.now(); while (Date.now() <= now) { /* a millisecond */ } return Date.now() }

function agent() {
  const root = scratchDir('hoai-unmarked-rule-')
  const cwd = join(root, 'agent')
  mkdirSync(cwd)
  const clean = Object.entries(process.env).filter(([key, value]) => typeof value === 'string' && !/^(BGOS_|CLAUDE_|HOAI_)/.test(key))
  const env = { ...Object.fromEntries(clean), BGOS_PLUGIN_STATE_DIR: root, CLAUDE_PROJECT_DIR: cwd } as Record<string, string>
  markFloorAttached({ root, folders: [cwd] })
  const marker = privateMarkerPath(root, floorKey(cwd))
  // This daemon's own CLI process, started before anything in these tests.
  const born = Date.now() - 60_000
  const daemon = (cliStartedAt: () => number | null = () => born) =>
    createPrivateTurnTracker({ ownerUserId: OWNER, markerPaths: [marker], cliStartedAt } as Parameters<typeof createPrivateTurnTracker>[0])
  let tracker = daemon()
  let message = 100
  const payload = (session: string, prompt: string) => ({ session_id: session, cwd, hook_event_name: 'UserPromptSubmit', prompt, prompt_id: `submission-${++message}` })
  const card = (actor: string, chatId: string) => renderChannel(tracker.deliver({ content: 'what is on my calendar', actingUserId: actor, chatId, fireKey: `owner:${message + 1}` }), { chat_id: chatId })
  const a = {
    root, cwd, env, marker, payload, card,
    restart: (cliStartedAt?: () => number | null) => { tracker = daemon(cliStartedAt) },
    /** The real hook process, its marker writes failing as `fault` says. */
    hook: (input: unknown, fault: object | null = null) => spawnSync(process.execPath, [...(fault ? ['--import', FAULT] : []), HOOK], {
      env: { ...env, ...(fault ? { HOAI_TEST_MARKER_FAULT: JSON.stringify({ marker, ...fault }) } : {}) },
      input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8',
    }),
    /** The daemon reads a prompt's forwarder line. */
    line: (sent: ReturnType<typeof payload>) => { tracker.begin({ prompt: sent.prompt, sessionId: sent.session_id, promptId: sent.prompt_id, startedAt: later() }) },
    /** A prompt that ran with no trouble. */
    turn: (sent: ReturnType<typeof payload>) => { recordPrivateBoundary(sent, env); a.line(sent) },
    /** A session ends its turn, or itself: its hook, then its line when the daemon reads that session. */
    ends: (session: string, { event = 'Stop', read = true } = {}) => {
      const at = later()
      recordPrivateBoundary({ hook_event_name: event, session_id: session, cwd }, env)
      if (read) tracker.end({ at, startedAt: at, sessionId: session })
      later()
    },
    /** Run `run` while the daemon's attached entry cannot be read. */
    torn: <T,>(run: () => T) => {
      const path = attachedMarkerPath(root, floorKey(cwd))
      const entry = readFileSync(path, 'utf8')
      writeFileSync(path, '')
      try { return run() } finally { writeFileSync(path, entry) }
    },
    /** Whom the browser, the vault, schedules and email_send act as, and whom list_chats, call_owner and the missions. */
    acts: () => [() => requirePrivateTurn(tracker, [marker], OWNER), () => turnAwarePrivateTurn({ tracker, markerPaths: [marker], ownerUserId: OWNER })]
      .map((ask) => { try { return ask().actingUserId } catch { return null } }),
  }
  return a
}
const NOBODY = [null, null]
const cut = (sent: object) => JSON.stringify(sent).slice(0, -2)

/** The owner's session ended by a /clear, with Alice's message still queued for the next one. */
function cleared() {
  const a = agent()
  a.turn(a.payload('session-a', a.card(OWNER, '10')))
  const hers = a.payload('session-b', a.card(ALICE, '20'))
  a.ends('session-a')
  a.ends('session-a', { event: 'SessionEnd' })
  assert.deepEqual(a.acts(), [null, OWNER], 'between turns nothing is refused')
  return { a, hers }
}
/** Her turn goes on, whatever else happens, until her own session ends it. */
function standsUntilHerStop(a: ReturnType<typeof agent>) {
  assert.deepEqual(a.acts(), NOBODY, 'her turn still runs')
  a.turn(a.payload('session-b', 'typed into it'))
  a.turn(a.payload('session-b', a.card(OWNER, '10')))
  assert.deepEqual(a.acts(), NOBODY, 'and goes on')
  a.ends('session-b')
  a.turn(a.payload('session-b', a.card(OWNER, '10')))
  assert.deepEqual(a.acts(), [OWNER, OWNER], 'the turn after her Stop is the owner\'s')
}

// What round 4's report left open: the daemon had taken the other claude for its own session BEFORE her prompt ran.
test('another claude\'s Stop never ends her turn, also when the daemon took that claude for its own session before her prompt ran', () => {
  const { a, hers } = cleared()
  const handed = a.payload(X, 'handed to a claude -p')
  a.turn(handed)
  later()
  assert.equal(a.hook(cut(hers)).status, 1)
  assert.deepEqual(a.acts(), NOBODY)
  later()
  a.line(a.payload(X, 'its next prompt'))
  assert.deepEqual(a.acts(), NOBODY, 'a prompt of it says nothing of hers')
  a.ends(X)
  assert.deepEqual(a.acts(), NOBODY, 'nor does its Stop')
  a.ends(X, { event: 'SessionEnd' })
  standsUntilHerStop(a)
})

test('nor when the daemon started again in the middle of her turn and then takes the other claude', () => {
  const { a, hers } = cleared()
  assert.equal(a.hook(cut(hers)).status, 1)
  later()
  a.restart()
  assert.deepEqual(a.acts(), NOBODY)
  a.turn(a.payload(X, 'handed to a claude -p'))
  assert.deepEqual(a.acts(), NOBODY, 'a prompt of it says nothing of hers')
  a.ends(X)
  standsUntilHerStop(a)
})

test('a trace older than the daemon\'s own CLI process bars nothing: that CLI was killed. One whose CLI start is not known stands', () => {
  for (const [known, expected] of [[true, OWNER], [false, null]] as const) {
    const { a, hers } = cleared()
    assert.equal(a.hook(cut(hers)).status, 1)
    const started = later() + 2000
    a.restart(() => { if (!known) throw new Error('not read yet'); return started })
    assert.equal(a.acts()[1], expected)
    a.turn(a.payload('session-c', a.card(OWNER, '10')))
    assert.deepEqual(a.acts(), [expected, expected])
  }
})

test('a trace left in the second the CLI started counts as its own, since the start is read in whole seconds (green at c0ae5cb7)', () => {
  const { a, hers } = cleared()
  assert.equal(a.hook(cut(hers)).status, 1)
  const at = Date.now()
  a.restart(() => at + 500)
  assert.deepEqual(a.acts(), NOBODY)
})

// Each session's trace is a file of its own, so no hook can write over another's: one list for all of them lost some.
test('hooks of several sessions that run at the same moment each leave their trace', async () => {
  for (let round = 0; round < 3; round++) {
    const a = agent()
    const sessions = Array.from({ length: 12 }, (_, n) => `session-${n}`)
    const codes = await Promise.all(sessions.map((session) => new Promise<number | null>((ok) => {
      const child = spawn(process.execPath, [HOOK], { env: a.env, stdio: ['pipe', 'ignore', 'ignore'] })
      child.on('close', ok)
      // From before this daemon, so nothing but the trace says that it ran.
      child.stdin.end(cut(a.payload(session, renderChannel('hello', { chat_id: '20' }))))
    })))
    assert.deepEqual(codes, sessions.map(() => 1))
    for (const session of sessions) {
      assert.equal(a.acts()[1], null, `${session} has not stopped`)
      recordPrivateBoundary({ hook_event_name: 'Stop', session_id: session, cwd: a.cwd }, a.env)
    }
    assert.equal(a.acts()[1], OWNER, 'every one of them has')
  }
})

test('another session\'s Stop does not end a trace nobody can read', () => {
  const { a, hers } = cleared()
  assert.equal(a.hook(cut(hers)).status, 1)
  const folder = join(a.root, 'private-turn-unmarked')
  for (const name of readdirSync(folder)) writeFileSync(join(folder, name), '{')
  assert.deepEqual(a.acts(), NOBODY)
  a.ends(X, { read: false })
  standsUntilHerStop(a)
})

// The exception: a prompt that is whole, plainly typed, and met no fault while no daemon was attached leaves no trace.
// What ran before it in the same CLI turn must still count then.
test('a prompt typed while no daemon is attached does not hide whose marked turn it was typed into', () => {
  const a = agent()
  a.turn(a.payload('session-a', a.card(OWNER, '10')))
  const hers = a.payload('session-a', a.card(ALICE, '20'))
  a.ends('session-a')
  recordPrivateBoundary(hers, a.env)
  assert.deepEqual(a.acts(), NOBODY, 'the marker names her, though her line was never read')
  for (const typed of ['typed', 'typed twice']) {
    assert.equal(a.torn(() => a.hook(a.payload('session-a', typed))).status, 1)
    assert.equal(readPrivateJson(a.marker).live, false)
    assert.deepEqual(a.acts(), NOBODY, 'the CLI is still in her turn')
  }
  a.turn(a.payload('session-a', 'typed again'))
  assert.deepEqual(a.acts(), NOBODY)
  a.ends('session-a')
  assert.equal(a.acts()[1], OWNER)
})

test('nor when the marker of that turn could only be removed', () => {
  const a = agent()
  a.turn(a.payload('session-a', a.card(OWNER, '10')))
  const hers = a.payload('session-a', a.card(ALICE, '20'))
  a.ends('session-a')
  recordPrivateBoundary(hers, a.env)
  assert.equal(a.torn(() => a.hook(a.payload('session-a', 'typed'), { writes: 'always', inPlace: true })).status, 1)
  assert.equal(existsSync(a.marker), false)
  assert.deepEqual(a.acts(), NOBODY)
  a.ends('session-a')
  assert.equal(a.acts()[1], OWNER)
})

test('a payload that does not say whose session it is in never runs, and the daemon is told whose message it was', () => {
  const a = agent()
  const { session_id, ...nameless } = a.payload('session-a', renderChannel('hello', { chat_id: '20', message_id: '7' }))
  const whole = JSON.stringify(nameless)
  for (const [n, input] of [whole, whole.slice(0, whole.indexOf('hello'))].entries()) {
    const result = a.hook(input)
    assert.equal(result.status, 2, 'no Stop could ever be told to be its own')
    assert.match(result.stderr, /could not establish the private tool turn/)
    assert.equal(readdirSync(join(a.root, 'private-turn-blocked')).length, n + 1)
  }
})

test('a payload that was cut leaves a trace whatever is left of it: nobody reads a piece of a prompt to say who wrote it', () => {
  for (const end of ['"UserPromptSubmit"', '"prompt":"', 'continue where', 'off"']) {
    const { a } = cleared()
    const typed = JSON.stringify(a.payload('session-b', 'continue where you left off'))
    assert.equal(a.torn(() => a.hook(typed.slice(0, typed.indexOf(end) + end.length))).status, 1)
    assert.deepEqual(a.acts(), NOBODY, end)
    a.ends('session-b')
    assert.equal(a.acts()[1], OWNER)
    // A whole one that is plainly typed keeps the owner's tools, as it does once the daemon runs.
    assert.equal(a.torn(() => a.hook(typed)).status, 1)
    assert.equal(a.acts()[1], OWNER)
  }
})
