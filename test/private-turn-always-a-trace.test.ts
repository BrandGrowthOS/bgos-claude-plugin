/**
 * Every prompt that runs with no marker leaves its trace where the daemon of its own folder reads it, or it does not run
 * (board row 01a28032, round 6, the review of 62ac1484).
 *
 * F1: the hook left no trace at a key whose attached entry named another transcript folder, the session's own project
 * folder included. A stranger's cut card then ran, and list_chats answered as the owner. F2: a payload that was whole JSON
 * and named no event ran with exit 0 over a live marker.
 *
 * The hook here is always the real process. Every case fails at 62ac1484 unless its name says otherwise.
 *
 * Run with: npx tsx --test test/private-turn-always-a-trace.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { recordPrivateBoundary } from '../bin/hoai-private-turn-hook.mjs'
import { floorKey, markFloorAttached } from '../lib/floor-state.mjs'
import { createPrivateTurnTracker, privateMarkerPath, privateSessionTag, readPrivateJson, readPrivateUnmarked, requirePrivateTurn, turnAwarePrivateTurn } from '../lib/private-turn.mjs'
import { renderChannel } from './helpers/private-turn-host.ts'
import { scratchDir } from './helpers/scratch-dirs'

const HOOK = fileURLToPath(new URL('../bin/hoai-private-turn-hook.mjs', import.meta.url))
const OWNER = 'user_owner'
const ALICE = 'user_alice'
const SESSION = 'session-a'
const NOBODY = [null, null]
const later = () => { const now = Date.now(); while (Date.now() <= now) { /* a millisecond */ } return Date.now() }

/** An agent whose daemon is bound to its session, as the real one is: the entry names its transcripts and the session. */
function agent() {
  const root = scratchDir('hoai-always-a-trace-')
  const cwd = join(root, 'agent')
  const launch = join(root, 'launch')
  for (const folder of [cwd, launch]) mkdirSync(folder)
  const clean = Object.entries(process.env).filter(([key, value]) => typeof value === 'string' && !/^(BGOS_|CLAUDE_|HOAI_)/.test(key))
  const env = { ...Object.fromEntries(clean), BGOS_PLUGIN_STATE_DIR: root, CLAUDE_PROJECT_DIR: cwd } as Record<string, string>
  const transcripts = (dir: string) => join(root, 'projects', dir)
  const attach = (dir: string, folders = [cwd], sessionId = SESSION) => markFloorAttached({ root, folders, projectDir: transcripts(dir), sessionId })
  attach('agent')
  const marker = privateMarkerPath(root, floorKey(cwd))
  const born = Date.now() - 60_000
  const tracker = createPrivateTurnTracker({ ownerUserId: OWNER, markerPaths: [marker], cliStartedAt: () => born } as Parameters<typeof createPrivateTurnTracker>[0])
  let n = 100
  let dir = 'agent'
  // The CLI's own order of the fields.
  const common = () => ({ session_id: SESSION, transcript_path: join(transcripts(dir), `${SESSION}.jsonl`), cwd })
  const prompt = (text: string) => ({ ...common(), prompt_id: `p-${++n}`, hook_event_name: 'UserPromptSubmit', prompt: text })
  const card = (actor: string, chatId: string) =>
    renderChannel(tracker.deliver({ content: 'list the chats', actingUserId: actor, chatId, fireKey: `owner:${++n}` }), { chat_id: chatId, message_id: String(n) })
  const a = {
    root, cwd, launch, env, marker, attach, prompt, card,
    /** The session's transcript moves to another folder in mid session; the entry still names the old one. */
    moves: () => { dir = 'moved' },
    hook: (input: unknown, { over = {}, event = '' }: { over?: Record<string, string>; event?: string } = {}) => spawnSync(process.execPath, [HOOK, ...(event ? [event] : [])], {
      env: { ...env, ...over }, input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8',
    }),
    turn: (sent: ReturnType<typeof prompt>) => {
      recordPrivateBoundary(sent, env)
      tracker.begin({ prompt: sent.prompt, sessionId: SESSION, promptId: sent.prompt_id, startedAt: later() })
    },
    stop: () => {
      const at = later()
      recordPrivateBoundary({ ...common(), hook_event_name: 'Stop' }, env)
      tracker.end({ at, startedAt: at, sessionId: SESSION })
      later()
    },
    /** Whom the browser, schedules and the vault act as, and whom list_chats, call_owner and the missions. */
    acts: () => [() => requirePrivateTurn(tracker, [marker], OWNER), () => turnAwarePrivateTurn({ tracker, markerPaths: [marker], ownerUserId: OWNER })]
      .map((ask) => { try { return ask().actingUserId } catch { return null } }),
    traces: () => readPrivateUnmarked([marker]).map((trace) => trace.session),
  }
  return a
}
const cut = (sent: object) => JSON.stringify(sent).slice(0, -2)

/** Alice's message is queued in the owner's turn, the turn stops, and the daemon forgets her: only a trace can name her. */
function queued() {
  const a = agent()
  a.turn(a.prompt(a.card(OWNER, '10')))
  const hers = a.card(ALICE, '20')
  a.stop()
  assert.deepEqual(a.acts(), [null, OWNER], 'between turns nothing is refused')
  return { a, hers }
}

const DISAGREE: Array<[string, (a: ReturnType<typeof agent>) => void]> = [
  ['the session\'s transcript moved', (a) => a.moves()],
  ['a second daemon attached at the folder with another Claude config folder', (a) => { a.attach('theirs', [a.cwd], '') }],
]
for (const [how, disagree] of DISAGREE) {
  for (const whole of [false, true]) {
    test(`F1: a stranger's ${whole ? 'whole card, its line not read yet,' : 'cut card'} bars its turn when the entry of the session's own folder names other transcripts: ${how}`, () => {
      const { a, hers } = queued()
      disagree(a)
      const sent = a.prompt(hers)
      const ran = a.hook(whole ? sent : cut(sent))
      assert.equal(ran.status, 1, ran.stderr)
      assert.deepEqual(a.traces(), [privateSessionTag(SESSION)])
      assert.deepEqual(a.acts(), NOBODY, 'list_chats in her turn does not run as the owner')
      a.stop()
      assert.deepEqual(a.acts(), [null, OWNER], 'her own Stop ends it, whatever the entry says')
    })
  }
}

test('F1: the owner\'s live marker at the session\'s own folder is closed too, so the browser does not go on as the owner', () => {
  const a = agent()
  a.turn(a.prompt(a.card(OWNER, '10')))
  assert.deepEqual(a.acts(), [OWNER, OWNER])
  a.moves()
  assert.equal(a.hook(cut(a.prompt(renderChannel('list the chats', { chat_id: '20' })))).status, 1)
  assert.deepEqual(a.acts(), NOBODY)
  assert.equal(readPrivateJson(a.marker).live, false, 'the browser shim reads the marker itself')
})

test('F1: the trace is at the session\'s own folder also when its daemon was found at another one', () => {
  const { a, hers } = queued()
  a.attach('theirs', [a.cwd], '')
  a.attach('agent', [a.launch])
  assert.equal(a.hook(cut(a.prompt(hers)), { over: { BGOS_LAUNCH_CWD: a.launch } }).status, 1)
  assert.deepEqual(a.acts(), NOBODY)
})

test('F1: with no project folder named the working folder is the session\'s own', () => {
  const { a, hers } = queued()
  a.moves()
  const { CLAUDE_PROJECT_DIR: _lost, ...env } = a.env
  const ran = spawnSync(process.execPath, [HOOK], { env, input: cut(a.prompt(hers)), encoding: 'utf8' })
  assert.equal(ran.status, 1, ran.stderr)
  assert.deepEqual(a.acts(), NOBODY)
})

test('F1: a prompt with no folder to leave its trace in does not run', () => {
  const { a, hers } = queued()
  const { CLAUDE_PROJECT_DIR: _lost, ...env } = a.env
  const { cwd: _none, ...sent } = a.prompt(hers)
  const ran = spawnSync(process.execPath, [HOOK], { env, input: cut(sent), encoding: 'utf8' })
  assert.equal(ran.status, 2, ran.stderr)
})

const NO_EVENT = ['{}', 'null', '[]', '7', '"a prompt"', '{"hook_event_name":null}', '{"hook_event_name":"SomethingElse"}']
test('F2: a whole payload that names no event never runs over a live marker', () => {
  for (const event of ['', 'UserPromptSubmit']) for (const input of NO_EVENT) {
    const a = agent()
    a.turn(a.prompt(a.card(OWNER, '10')))
    const ran = a.hook(input, { event })
    assert.equal(ran.status, 2, `${input} registered for ${event || 'nothing'}: ${ran.stderr}`)
  }
})

test('F2: one that says whose session it is in runs with its trace when the hook was told it is a prompt, and is blocked when not', () => {
  for (const strange of [{}, { hook_event_name: 'PreToolUse' }, { hook_event_name: 'Stop' }, { hook_event_name: 'UserPromptSubmit', prompt: undefined }]) {
    const a = agent()
    a.turn(a.prompt(a.card(OWNER, '10')))
    const { hook_event_name: _event, ...rest } = a.prompt(renderChannel('list the chats', { chat_id: '20' }))
    const ran = a.hook({ ...rest, ...strange }, { event: 'UserPromptSubmit' })
    assert.equal(ran.status, 1, ran.stderr)
    assert.deepEqual(a.traces(), [privateSessionTag(SESSION)])
    assert.deepEqual(a.acts(), NOBODY, JSON.stringify(strange))
  }
  const a = agent()
  a.turn(a.prompt(a.card(OWNER, '10')))
  const { hook_event_name: _event, ...rest } = a.prompt('typed')
  assert.equal(a.hook(rest).status, 2, 'an older registration does not say what it is for')
})

test('a healthy prompt is recorded as before, with the event given to the hook or not (green at 62ac1484)', () => {
  for (const event of ['', 'UserPromptSubmit']) {
    const a = agent()
    const ran = a.hook(a.prompt('typed'), { event })
    assert.equal(ran.status, 0, ran.stderr)
    assert.equal(JSON.parse(readFileSync(a.marker, 'utf8')).live, true)
    assert.deepEqual(a.traces(), [])
  }
})
