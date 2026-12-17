/**
 * An owner's message is never silently dropped by the private turn hook (board row 01a28032).
 *
 * THE REPORT (2026-12-16). Three times in one day on one test copy (03:00Z, 08:38Z, 17:52Z) the hook could not record
 * the marker of a prompt and exited 2. On UserPromptSubmit that drops the prompt: the agent never saw the owner's
 * message, the owner was never told, and nothing kept why. A resend went through.
 *
 * NOW. The hook tries once more. If that fails too, the message is delivered with no private turn (exit 1, its private
 * tools refuse) once the marker before it is shown to be closed. Only when that old marker cannot be closed is the
 * prompt still blocked, and then the hook leaves a note the daemon turns into one line in the chat. Every failure is in
 * an owner only log beside the marker.
 *
 * The hook here is the real process, with the marker's own writes made to fail (test/helpers/marker-fault.mjs).
 *
 * Run with: npx tsx --test test/private-turn-no-silent-drop.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { closeBeforeUnmarkedPrompt, recordPrivateBoundary } from '../bin/hoai-private-turn-hook.mjs'
import { attachedMarkerPath, floorKey, markFloorAttached } from '../lib/floor-state.mjs'
import { createPrivateTurnTracker, privateMarkerPath, privatePromptTags, privateUnmarkedPath, readPrivateJson, readPrivateUnmarked, requirePrivateTurn, turnAwarePrivateTurn } from '../lib/private-turn.mjs'
import { PRIVATE_BLOCKED_NOTICE, createBlockedPromptNotices, privateBlockedDir } from '../lib/private-turn-failure.mjs'
import { renderChannel } from './helpers/private-turn-host.ts'
import { scratchDir } from './helpers/scratch-dirs'

const HOOK = fileURLToPath(new URL('../bin/hoai-private-turn-hook.mjs', import.meta.url))
const FORWARDER = fileURLToPath(new URL('../bin/hoai-hook.mjs', import.meta.url))
const FAULT = pathToFileURL(fileURLToPath(new URL('./helpers/marker-fault.mjs', import.meta.url))).href
const OWNER = 'user_owner'
const ALICE = 'user_alice'
const SESSION = 'session-a'

type Fault = { writes?: number | 'always'; inPlace?: boolean; remove?: boolean }

function agent() {
  const root = scratchDir('hoai-no-silent-drop-')
  const cwd = join(root, 'agent')
  mkdirSync(cwd)
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => typeof v === 'string' && !/^(BGOS_|CLAUDE_|HOAI_)/.test(k))) as Record<string, string>
  Object.assign(env, { BGOS_PLUGIN_STATE_DIR: root, CLAUDE_PROJECT_DIR: cwd })
  markFloorAttached({ root, folders: [cwd] })
  const marker = privateMarkerPath(root, floorKey(cwd))
  const tracker = createPrivateTurnTracker({ ownerUserId: OWNER, markerPaths: [marker] })
  let message = 100
  let session = SESSION
  const submission = (prompt: string) => ({ hook_event_name: 'UserPromptSubmit', session_id: session, cwd, prompt, prompt_id: `submission-${++message}` })
  const deliver = (actor: string, chatId: string, text = 'what is on my calendar') =>
    submission(tracker.deliver({ content: text, actingUserId: actor, chatId, fireKey: `owner:${message + 1}` }))
  /** The CLI submitting a prompt: the real hook process, its marker writes failing as `fault` says. */
  const hook = (payload: unknown, fault: Fault | null = null) => spawnSync(process.execPath, [...(fault ? ['--import', FAULT] : []), HOOK], {
    env: { ...env, ...(fault ? { HOAI_TEST_MARKER_FAULT: JSON.stringify({ marker, ...fault }) } : {}) },
    input: typeof payload === 'string' ? payload : JSON.stringify(payload), encoding: 'utf8',
  })
  /** A turn that ran with no trouble, its marker live until a Stop. */
  const turn = (payload: ReturnType<typeof deliver>) => {
    recordPrivateBoundary(payload, env)
    tracker.begin({ prompt: payload.prompt, sessionId: session, promptId: payload.prompt_id })
  }
  const stop = () => {
    recordPrivateBoundary({ hook_event_name: 'Stop', session_id: session, cwd }, env)
    tracker.end()
  }
  /** /clear: the session ends and the next one starts. `recorded` false: its SessionEnd hook could not record it. */
  const clear = (recorded = true) => {
    if (recorded) recordPrivateBoundary({ hook_event_name: 'SessionEnd', session_id: session, cwd }, env)
    tracker.end()
    session = 'session-b'
  }
  /** Run `run` while the daemon's attached entry cannot be read. */
  const torn = <T,>(run: () => T) => {
    const path = attachedMarkerPath(root, floorKey(cwd))
    const entry = readFileSync(path, 'utf8')
    writeFileSync(path, '')
    try { return run() } finally { writeFileSync(path, entry) }
  }
  const acting = () => {
    try { return requirePrivateTurn(tracker, [marker], OWNER).actingUserId } catch { return null }
  }
  /** Whom a turn aware tool (list_chats, call_owner, the missions) runs as now. */
  const aware = () => {
    try { return turnAwarePrivateTurn({ tracker, markerPaths: [marker], ownerUserId: OWNER }).actingUserId } catch { return null }
  }
  const logLines = (path = join(root, 'private-turn', 'hook-errors.log')) => readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  const notes = () => (existsSync(privateBlockedDir(root)) ? readdirSync(privateBlockedDir(root)) : [])
  return { root, cwd, env, marker, tracker, submission, deliver, hook, turn, stop, clear, torn, acting, aware, logLines, notes }
}

test('a marker write that fails once is tried again, and the owner keeps their private turn', () => {
  const a = agent()
  const prompt = a.deliver(OWNER, '10')
  const result = a.hook(prompt, { writes: 1 })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readPrivateJson(a.marker).live, true)
  a.tracker.begin({ prompt: prompt.prompt, sessionId: SESSION, promptId: prompt.prompt_id })
  assert.equal(a.acting(), OWNER)
  assert.deepEqual(a.logLines().map(({ event, code, result }) => ({ event, code, result })), [{ event: 'UserPromptSubmit', code: 'EPERM', result: 'worked on the second try' }])
  assert.deepEqual(a.notes(), [])
})

test('a marker that cannot be written delivers the message, and its private tools refuse', () => {
  const a = agent()
  a.turn(a.deliver(OWNER, '10'))
  a.stop()
  const closed = readFileSync(a.marker, 'utf8')
  const prompt = a.deliver(ALICE, '20')
  const result = a.hook(prompt, { writes: 'always', inPlace: true, remove: true })
  assert.equal(result.status, 1, 'exit 1 lets the prompt run; exit 2 would drop it')
  assert.match(result.stderr, /EPERM.*message was still delivered.*Private tools refuse/s)
  assert.equal(readFileSync(a.marker, 'utf8'), closed, 'a marker already closed stays as the Stop left it')
  a.tracker.begin({ prompt: prompt.prompt, sessionId: SESSION, promptId: prompt.prompt_id })
  assert.equal(a.acting(), null)
  assert.deepEqual(a.notes(), [], 'nothing was dropped, so nobody is asked to send it again')
})

test('a live marker left by another person is closed before the message goes through, however that can be done', () => {
  for (const fault of [{ writes: 'always' }, { writes: 'always', inPlace: true }] as Fault[]) {
    const a = agent()
    a.turn(a.deliver(ALICE, '20'))
    assert.equal(a.acting(), ALICE)
    const result = a.hook(a.deliver(OWNER, '10'), fault)
    assert.equal(result.status, 1, result.stderr)
    assert.notEqual(readPrivateJson(a.marker)?.live, true, 'the old marker is never left live')
    assert.equal(a.acting(), null)
  }
})

test("the owner's next prompt in the same CLI turn does not act over the words of the one that had no marker", () => {
  const a = agent()
  a.turn(a.deliver(OWNER, '10'))
  a.stop()
  const alice = a.deliver(ALICE, '20')
  assert.equal(a.hook(alice, { writes: 'always' }).status, 1)
  // Its forwarder line has not reached the daemon yet. No Stop: the CLI runs both prompts in one turn.
  a.turn(a.deliver(OWNER, '10'))
  assert.equal(a.acting(), null)
})

// The review of 74fa7b15, F1. Alice's message is queued while the owner's turn runs, so the daemon placed it in that turn
// and forgets it at the Stop. Her prompt then runs with no marker, and until its forwarder line is read nothing but the
// hook's own trace says so. Each way a prompt can run unmarked:
const UNMARKED: Array<[string, (a: ReturnType<typeof agent>, payload: ReturnType<ReturnType<typeof agent>['deliver']>) => void]> = [
  ['its marker cannot be written', (a, payload) => assert.equal(a.hook(payload, { writes: 'always' }).status, 1)],
  ['its payload arrives cut short, so its forwarder line is never written either', (a, payload) => {
    const cut = JSON.stringify(payload).slice(0, -2)
    const forwarder = spawnSync(process.execPath, [FORWARDER], { env: a.env, input: cut, encoding: 'utf8' })
    assert.equal(forwarder.status, 0, forwarder.stderr)
    assert.equal(a.hook(cut).status, 1)
  }],
  ['the daemon\'s attached entry cannot be read for a moment', (a, payload) => assert.equal(a.torn(() => a.hook(payload)).status, 1)],
]
for (const [how, run] of UNMARKED) {
  test(`a queued message that runs with no marker never acts as the owner, alone or with the owner's next prompt in its turn: ${how}`, () => {
    const a = agent()
    a.turn(a.deliver(OWNER, '10'))
    const alice = a.deliver(ALICE, '20')
    a.stop()
    assert.equal(a.aware(), OWNER, 'between turns nothing is refused')
    run(a, alice)
    assert.equal(a.aware(), null, 'list_chats in her turn does not run as the owner')
    a.turn(a.deliver(OWNER, '10'))
    assert.equal(a.acting(), null, 'nor does the owner act over her words')
    assert.equal(a.aware(), null)
    a.stop()
    a.turn(a.deliver(OWNER, '10'))
    assert.equal(a.acting(), OWNER, 'the turn after the Stop is the owner\'s again')
    assert.equal(a.aware(), OWNER)
  })
}

// The review of 76d9ba92, G1. Her prompt runs over a LIVE marker: the next prompt continues that marker's CLI turn, under
// a marker that no longer names the close before her prompt. The trace must stand until the Stop all the same.
const overLive: typeof UNMARKED = [...UNMARKED,
  ['the live marker could only be removed', (a, payload) => assert.equal(a.hook(payload, { writes: 'always', inPlace: true }).status, 1)],
]
for (const [how, run] of overLive) {
  test(`an unmarked message over a live marker bars the owner's tools until the Stop, whatever is typed after it: ${how}`, () => {
    const a = agent()
    a.turn(a.deliver(OWNER, '10'))
    const alice = a.deliver(ALICE, '20')
    a.stop()
    a.turn(a.submission('typed one'))
    assert.equal(a.aware(), OWNER, 'a typed turn is the owner\'s')
    run(a, alice)
    assert.equal(a.aware(), null)
    for (const words of ['typed two', 'typed three']) {
      const typed = a.submission(words)
      recordPrivateBoundary(typed, a.env)
      assert.equal(a.aware(), null, `${words}, its forwarder line not read yet: no Stop came, so her words are still in this turn`)
      a.tracker.begin({ prompt: typed.prompt, sessionId: SESSION, promptId: typed.prompt_id })
      assert.equal(a.aware(), null, words)
    }
    a.turn(a.deliver(OWNER, '10'))
    assert.deepEqual([a.acting(), a.aware()], [null, null], 'nor with a chat message of the owner\'s')
    a.stop()
    assert.equal(a.aware(), OWNER)
    a.turn(a.deliver(OWNER, '10'))
    assert.deepEqual([a.acting(), a.aware()], [OWNER, OWNER], 'the turn the owner starts after the Stop is the owner\'s')
  })
}

test('a second unmarked prompt of the turn does not hide the trace of the first', () => {
  const a = agent()
  a.turn(a.deliver(OWNER, '10'))
  const alice = a.deliver(ALICE, '20')
  a.stop()
  assert.equal(a.hook(JSON.stringify(alice).slice(0, -2)).status, 1)
  a.turn(a.submission('typed one'))
  assert.equal(a.aware(), null)
  assert.equal(a.hook(a.submission('typed two'), { writes: 'always' }).status, 1)
  a.turn(a.submission('typed three'))
  assert.equal(a.aware(), null)
  // One typed while no daemon is attached leaves no trace of its own, and hides hers no more than a marked one does.
  assert.equal(a.torn(() => a.hook(a.submission('typed four'))).status, 1)
  assert.equal(a.aware(), null)
  a.turn(a.submission('typed five'))
  assert.equal(a.aware(), null)
})

test('the trace stands when the turn it was left in followed a marker nobody could read', () => {
  const a = agent()
  const alice = a.deliver(ALICE, '20')
  a.stop()
  writeFileSync(a.marker, '{')
  a.turn(a.submission('typed one'))
  assert.equal(readPrivateJson(a.marker).after, undefined, 'the marker names nothing before its turn')
  assert.equal(a.hook(alice, { writes: 'always' }).status, 1)
  a.turn(a.submission('typed two'))
  assert.equal(a.aware(), null)
})

test('the trace stands when a prompt typed with no daemon attached has to remove the marker it was left at', () => {
  const a = agent()
  a.turn(a.deliver(OWNER, '10'))
  const alice = a.deliver(ALICE, '20')
  a.stop()
  assert.equal(a.hook(alice, { writes: 'always' }).status, 1)
  a.turn(a.submission('typed one'))
  assert.equal(a.torn(() => a.hook(a.submission('typed two'), { writes: 'always', inPlace: true })).status, 1)
  assert.equal(existsSync(a.marker), false)
  assert.equal(a.aware(), null)
  a.turn(a.submission('typed three'))
  assert.equal(a.aware(), null)
})

test('the trace stands across a daemon that starts again in the middle of the turn', () => {
  const a = agent()
  a.turn(a.deliver(OWNER, '10'))
  const alice = a.deliver(ALICE, '20')
  a.stop()
  assert.equal(a.hook(alice, { writes: 'always' }).status, 1)
  a.turn(a.submission('typed one'))
  // The same CLI, still in the same turn, with a new daemon: its first prompt is a new turn to the marker.
  markFloorAttached({ root: a.root, folders: [a.cwd], now: Date.now() + 1 })
  a.turn(a.submission('typed two'))
  const restarted = createPrivateTurnTracker({ ownerUserId: OWNER, markerPaths: [a.marker] })
  const aware = () => { try { return turnAwarePrivateTurn({ tracker: restarted, markerPaths: [a.marker], ownerUserId: OWNER }).actingUserId } catch { return null } }
  assert.equal(aware(), null)
  const typed = a.submission('typed three')
  a.turn(typed)
  assert.equal(aware(), null)
  restarted.begin({ prompt: typed.prompt, sessionId: SESSION, promptId: typed.prompt_id, startedAt: Date.now() })
  assert.equal(aware(), null, 'the new daemon read a prompt of the very session, so the trace is no killed one\'s')
  a.stop()
  assert.equal(aware(), OWNER)
})

test('a trace that names no session stands until a Stop line after it, whatever else the daemon reads', () => {
  const a = agent()
  const clock = () => { const now = Date.now(); while (Date.now() <= now) { /* each step of the CLI is later */ } return Date.now() }
  const typed = (words: string) => {
    const payload = a.submission(words)
    recordPrivateBoundary(payload, a.env)
    a.tracker.begin({ prompt: payload.prompt, sessionId: SESSION, promptId: payload.prompt_id, startedAt: clock() })
  }
  typed('typed one')
  clock()
  assert.equal(a.hook(`{"hook_event_name":"UserPromptSubmit","cwd":${JSON.stringify(a.cwd)},"pro`).status, 1)
  assert.deepEqual(readPrivateUnmarked(a.marker).traces.map((trace) => trace.sessionId), [''])
  assert.equal(a.aware(), null)
  typed('typed two')
  assert.equal(a.aware(), null)
  recordPrivateBoundary({ hook_event_name: 'Stop', session_id: SESSION, cwd: a.cwd }, a.env)
  const stop = clock()
  a.tracker.end({ at: stop, startedAt: stop, sessionId: SESSION })
  assert.equal(a.aware(), OWNER)
  a.turn(a.deliver(OWNER, '10'))
  assert.deepEqual([a.acting(), a.aware()], [OWNER, OWNER])
})

test('the Stop of another claude session at the same marker does not end the trace', () => {
  const a = agent()
  a.turn(a.deliver(OWNER, '10'))
  const alice = a.deliver(ALICE, '20')
  a.stop()
  assert.equal(a.hook(alice, { writes: 'always' }).status, 1)
  const other = { session_id: 'session-x', cwd: a.cwd }
  recordPrivateBoundary({ ...other, hook_event_name: 'UserPromptSubmit', prompt: 'typed in the other one', prompt_id: 'x-1' }, a.env)
  assert.equal(a.aware(), null)
  recordPrivateBoundary({ ...other, hook_event_name: 'Stop' }, a.env)
  assert.equal(a.aware(), null, 'her turn still runs')
  a.stop()
  assert.equal(a.aware(), OWNER)
})

test('a trace at one of the agent\'s folders bars the turn whose marker is at another', () => {
  const root = scratchDir('hoai-two-folders-')
  const [launch, project] = ['launch', 'project'].map((name) => join(root, name))
  for (const folder of [launch, project]) mkdirSync(folder)
  const env = { BGOS_PLUGIN_STATE_DIR: root, CLAUDE_PROJECT_DIR: project, BGOS_LAUNCH_CWD: launch }
  const transcripts = join(root, 'transcripts')
  markFloorAttached({ root, folders: [launch, project], projectDir: transcripts })
  const markers = [launch, project].map((folder) => privateMarkerPath(root, floorKey(folder)))
  const tracker = createPrivateTurnTracker({ ownerUserId: OWNER, markerPaths: markers })
  const submit = (prompt: string, id: string) => ({ hook_event_name: 'UserPromptSubmit', session_id: SESSION, cwd: project, transcript_path: join(transcripts, 'a.jsonl'), prompt, prompt_id: id })
  // Delivered by the daemon before this one, so nothing but the trace says her words are here.
  const alice = submit(createPrivateTurnTracker({ ownerUserId: OWNER }).deliver({ content: 'hi', actingUserId: ALICE, chatId: '20' }), 'a-1')
  const fault = { HOAI_TEST_MARKER_FAULT: JSON.stringify({ marker: markers[1], writes: 'always' }) }
  assert.equal(spawnSync(process.execPath, ['--import', FAULT, HOOK], { env: { ...process.env, ...env, ...fault }, input: JSON.stringify(alice), encoding: 'utf8' }).status, 1)
  // The entry at the project folder is torn for the owner's prompt, so its marker goes to the launch folder's key.
  writeFileSync(attachedMarkerPath(root, floorKey(project)), '')
  const owner = submit(tracker.deliver({ content: 'go on', actingUserId: OWNER, chatId: '10' }), 'o-1')
  const recorded = recordPrivateBoundary(owner, env)
  assert.equal(recorded && recorded.path, markers[0])
  tracker.begin({ prompt: owner.prompt, sessionId: SESSION, promptId: 'o-1' })
  assert.throws(() => requirePrivateTurn(tracker, markers, OWNER))
  recordPrivateBoundary({ hook_event_name: 'Stop', session_id: SESSION, cwd: project, transcript_path: join(transcripts, 'a.jsonl') }, env)
  tracker.end()
  const next = submit(tracker.deliver({ content: 'and now', actingUserId: OWNER, chatId: '10' }), 'o-2')
  recordPrivateBoundary(next, env)
  tracker.begin({ prompt: next.prompt, sessionId: SESSION, promptId: 'o-2' })
  assert.equal(requirePrivateTurn(tracker, markers, OWNER).actingUserId, OWNER, 'the Stop ended the trace at every folder of the session')
})

test('a Stop removes what would bar the agent for good: a trace nobody can read at any of its folders, and one a killed session left a day ago', () => {
  const root = scratchDir('hoai-stale-traces-')
  const [launch, project, neighbour] = ['launch', 'project', ''].map((name) => join(root, name))
  for (const folder of [launch, project]) mkdirSync(folder)
  const env = { BGOS_PLUGIN_STATE_DIR: root, CLAUDE_PROJECT_DIR: project, BGOS_LAUNCH_CWD: launch }
  const projectDir = join(root, 'transcripts')
  markFloorAttached({ root, folders: [launch, project], projectDir })
  // The folder above is another agent's.
  markFloorAttached({ root, folders: [neighbour], projectDir: join(root, 'theirs'), now: 1 })
  const [atLaunch, atProject, atNeighbour] = [launch, project, neighbour].map((folder) => privateUnmarkedPath(privateMarkerPath(root, floorKey(folder))))
  const stop = () => recordPrivateBoundary({ hook_event_name: 'Stop', session_id: SESSION, cwd: project, transcript_path: join(projectDir, 'a.jsonl') }, env)
  mkdirSync(join(atLaunch, '..'), { recursive: true })
  for (const path of [atLaunch, atProject, atNeighbour]) writeFileSync(path, '{')
  stop()
  assert.deepEqual([atLaunch, atProject, atNeighbour].map((path) => existsSync(path)), [false, false, true], 'and nothing of another agent\'s')
  const left = (hours: number) => ({ sessionId: `killed-${hours}`, at: Date.now() - hours * 3600_000, places: ['none'] })
  writeFileSync(atLaunch, JSON.stringify({ schemaVersion: 1, traces: [left(25), left(1)] }))
  stop()
  assert.deepEqual(readPrivateUnmarked(privateMarkerPath(root, floorKey(launch))).traces.map((trace) => trace.sessionId), ['killed-1'])
})

test('other sessions\' traces at the key do not push this one\'s out', () => {
  const a = agent()
  a.turn(a.deliver(OWNER, '10'))
  const alice = a.deliver(ALICE, '20')
  a.stop()
  assert.equal(a.hook(alice, { writes: 'always' }).status, 1)
  markFloorAttached({ root: a.root, folders: [a.cwd], sessionId: SESSION })
  for (let n = 0; n < 12; n++) recordPrivateBoundary({ ...a.submission(renderChannel('hello', { chat_id: '40' })), session_id: `other-${n}`, prompt_id: 'p'.repeat(128) }, a.env)
  const { traces, unreadable } = readPrivateUnmarked(a.marker)
  assert.deepEqual([unreadable, traces.length, traces.some((trace) => trace.sessionId === SESSION)], [false, 13, true])
})

// The review of 76d9ba92, G2. The session a /clear starts has written no marker yet, so with no daemon key found there
// was nowhere its first prompt left a trace.
const FRESH: Array<[string, (a: ReturnType<typeof agent>, payload: ReturnType<ReturnType<typeof agent>['deliver']>) => void, boolean]> = [
  ['the daemon\'s attached entry cannot be read for a moment', (a, payload) => assert.equal(a.torn(() => a.hook(payload)).status, 1), true],
  ['its payload is cut short as well', (a, payload) => assert.equal(a.torn(() => a.hook(JSON.stringify(payload).slice(0, -2))).status, 1), true],
  ['its payload is cut before its words', (a, payload) => {
    const whole = JSON.stringify(payload)
    assert.equal(a.torn(() => a.hook(whole.slice(0, whole.indexOf('"prompt":"') + '"prompt":"<chan'.length))).status, 1)
  }, true],
  ['the entry still names the session that ended, whose end was not recorded', (a, payload) => {
    markFloorAttached({ root: a.root, folders: [a.cwd], sessionId: SESSION })
    assert.equal(a.hook(payload).status, 1)
    markFloorAttached({ root: a.root, folders: [a.cwd] })
  }, false],
]
for (const [how, run, recorded] of FRESH) {
  for (const before of ['closed', 'missing'] as const) {
    test(`the first prompt after a /clear that runs with no marker never acts as the owner: ${how}, the old marker ${before}`, () => {
      const a = agent()
      a.turn(a.deliver(OWNER, '10'))
      const queued = a.deliver(ALICE, '20')
      a.stop()
      a.clear(recorded)
      if (before === 'missing') rmSync(a.marker)
      const alice = { ...queued, session_id: 'session-b', prompt: renderChannel(queued.prompt, { chat_id: '20', message_id: '7' }) }
      assert.equal(a.aware(), OWNER)
      run(a, alice)
      assert.equal(a.aware(), null, 'list_chats in her turn does not run as the owner')
      a.turn(a.deliver(OWNER, '10'))
      assert.deepEqual([a.acting(), a.aware()], [null, null], 'nor does the owner act over her words')
      a.turn(a.submission('typed'))
      assert.equal(a.aware(), null)
      a.stop()
      assert.equal(a.aware(), OWNER)
      a.turn(a.deliver(OWNER, '10'))
      assert.deepEqual([a.acting(), a.aware()], [OWNER, OWNER])
    })
  }
}

// The review of 223e583e, H1. The daemon has read no line of the session a /clear started, and the entry names none, so
// another claude in the folder (a person's own, a `claude -p` the agent started) writes the agent's marker. It knows
// nothing of her turn: only that session's own Stop ends it.
const X = 'session-x'
/** Her message as the first prompt of the session a /clear started, run with no marker. */
function herFreshTurn() {
  const a = agent()
  a.turn(a.deliver(OWNER, '10'))
  const queued = a.deliver(ALICE, '20')
  a.stop()
  a.clear()
  assert.equal(a.aware(), OWNER)
  assert.equal(a.hook(JSON.stringify({ ...queued, session_id: 'session-b' }).slice(0, -2)).status, 1)
  assert.equal(a.aware(), null, 'list_chats in her turn does not run as the owner')
  return a
}
const OTHERS: Array<[string, (a: ReturnType<typeof agent>) => void]> = [
  ['its Stop', (a) => assert.equal(a.hook({ hook_event_name: 'Stop', session_id: X, cwd: a.cwd }).status, 0)],
  ['a whole turn of it', (a) => {
    assert.equal(a.hook({ ...a.submission('typed elsewhere'), session_id: X }).status, 0)
    assert.equal(a.aware(), null)
    assert.equal(a.hook({ hook_event_name: 'Stop', session_id: X, cwd: a.cwd }).status, 0)
  }],
  ['its end', (a) => assert.equal(a.hook({ hook_event_name: 'SessionEnd', session_id: X, cwd: a.cwd }).status, 0)],
  ['its Stop, which can only rewrite the marker where it stands', (a) => {
    assert.equal(a.hook({ hook_event_name: 'Stop', session_id: X, cwd: a.cwd }, { writes: 'always' }).status, 0)
    assert.equal(readPrivateJson(a.marker).live, false)
  }],
  ['its Stop, which can only remove the marker', (a) => {
    assert.equal(a.hook({ hook_event_name: 'Stop', session_id: X, cwd: a.cwd }, { writes: 'always', inPlace: true }).status, 0)
    assert.equal(existsSync(a.marker), false)
  }],
]
for (const [how, run] of OTHERS) {
  test(`another claude in the folder does not end the trace of a session the daemon has not met: ${how}`, () => {
    const a = herFreshTurn()
    run(a)
    assert.equal(a.aware(), null, 'her turn still runs')
    const typed = a.submission('typed')
    recordPrivateBoundary(typed, a.env)
    assert.equal(a.aware(), null, 'a prompt typed into it, its forwarder line not read yet')
    a.tracker.begin({ prompt: typed.prompt, sessionId: 'session-b', promptId: typed.prompt_id, startedAt: Date.now() })
    assert.equal(a.aware(), null, 'nor once it is')
    a.turn(a.deliver(OWNER, '10'))
    assert.deepEqual([a.acting(), a.aware()], [null, null], 'nor with a chat message of the owner\'s')
    run(a)
    assert.equal(a.aware(), null)
    a.stop()
    assert.equal(a.aware(), OWNER, 'her own Stop ends it')
    a.turn(a.deliver(OWNER, '10'))
    assert.deepEqual([a.acting(), a.aware()], [OWNER, OWNER])
  })
}

test('nor does it when the daemon takes that claude for its own session and reads its Stop', () => {
  const a = herFreshTurn()
  const typed = { ...a.submission('what she wrote, handed to a claude -p'), session_id: X }
  for (let turn = 0; turn < 2; turn++) {
    recordPrivateBoundary(typed, a.env)
    a.tracker.begin({ prompt: typed.prompt, sessionId: X, promptId: `x-${turn}`, startedAt: Date.now() + 1 })
    assert.equal(a.aware(), null)
    recordPrivateBoundary({ hook_event_name: 'Stop', session_id: X, cwd: a.cwd }, a.env)
    a.tracker.end({ at: Date.now() + 2, startedAt: Date.now() + 2, sessionId: X })
    assert.equal(a.aware(), null, 'her turn still runs')
  }
  a.stop()
  assert.equal(a.aware(), OWNER)
})

test('nor when a second prompt of her turn runs with no marker after the daemon took that claude for its own', () => {
  const a = herFreshTurn()
  const later = () => { const now = Date.now(); while (Date.now() <= now) { /* each step is later */ } return Date.now() }
  a.tracker.begin({ prompt: 'handed to a claude -p', sessionId: X, promptId: 'x-1', startedAt: later() })
  later()
  assert.equal(a.hook(a.submission('typed'), { writes: 'always' }).status, 1)
  const stop = later()
  recordPrivateBoundary({ hook_event_name: 'Stop', session_id: X, cwd: a.cwd }, a.env)
  a.tracker.end({ at: stop, startedAt: stop, sessionId: X })
  assert.equal(a.aware(), null, 'her turn still runs')
  a.stop()
  assert.equal(a.aware(), OWNER)
})

test('the trace follows its own session\'s next marker when the marker before it could not be read', () => {
  const a = agent()
  a.turn(a.deliver(OWNER, '10'))
  const queued = a.deliver(ALICE, '20')
  a.stop()
  a.clear()
  writeFileSync(a.marker, '{')
  // With no entry to read either, that marker is not this session's to close.
  assert.equal(a.torn(() => a.hook({ ...queued, session_id: 'session-b', prompt: renderChannel(queued.prompt, { chat_id: '20' }) })).status, 1)
  assert.equal(readFileSync(a.marker, 'utf8'), '{')
  assert.equal(a.aware(), null)
  a.turn(a.submission('typed'))
  assert.equal(a.aware(), null)
  a.stop()
  assert.equal(a.aware(), OWNER)
})

test('a later unmarked prompt of a session whose Stop could not remove the trace stands past that Stop', () => {
  const a = agent()
  a.turn(a.deliver(OWNER, '10'))
  const [one, two] = [a.deliver(ALICE, '20'), a.deliver(ALICE, '20')]
  a.stop()
  assert.equal(a.hook(one, { writes: 'always' }).status, 1)
  // The Stop's private turn hook was killed: only its forwarder line came.
  const stop = Date.now() + 1
  a.tracker.end({ at: stop, startedAt: stop, sessionId: SESSION })
  assert.equal(a.aware(), OWNER)
  while (Date.now() <= stop) { /* the CLI runs the next prompt after the Stop */ }
  assert.equal(a.hook(two, { writes: 'always' }).status, 1)
  assert.equal(a.aware(), null)
})

test('the trace of a session that was killed bars no turn of the next one, at one folder of the agent or two', () => {
  for (const names of [['project'], ['launch', 'project']]) {
    const root = scratchDir('hoai-killed-cli-')
    const folders = names.map((name) => join(root, name))
    for (const folder of folders) mkdirSync(folder)
    const env = { BGOS_PLUGIN_STATE_DIR: root, CLAUDE_PROJECT_DIR: folders.at(-1)!, ...(folders.length > 1 ? { BGOS_LAUNCH_CWD: folders[0]! } : {}) }
    const markers = folders.map((folder) => privateMarkerPath(root, floorKey(folder)))
    const submit = (session: string, prompt: string) => ({ hook_event_name: 'UserPromptSubmit', session_id: session, cwd: folders.at(-1)!, prompt, prompt_id: `${session}-${prompt.length}` })
    // No entry can be read, so her card leaves its trace at every folder. Then the CLI is killed, and its daemon with it.
    for (const folder of folders) {
      markFloorAttached({ root, folders: [folder] })
      writeFileSync(attachedMarkerPath(root, floorKey(folder)), '')
    }
    recordPrivateBoundary(submit('killed', renderChannel('hello', { chat_id: '20' })), env)
    assert.deepEqual(markers.map((marker) => readPrivateUnmarked(marker).traces.length), markers.map(() => 1))
    const killedAt = Date.now()
    while (Date.now() <= killedAt) { /* the next CLI starts later */ }
    markFloorAttached({ root, folders })
    const tracker = createPrivateTurnTracker({ ownerUserId: OWNER, markerPaths: markers })
    const owner = submit('next', tracker.deliver({ content: 'go on', actingUserId: OWNER, chatId: '10' }))
    assert.ok(recordPrivateBoundary(owner, env))
    tracker.begin({ prompt: owner.prompt, sessionId: 'next', promptId: owner.prompt_id, startedAt: Date.now() })
    assert.equal(requirePrivateTurn(tracker, markers, OWNER).actingUserId, OWNER, names.join(' and '))
  }
})

test('the trace a person\'s own claude leaves at the agent\'s key ends with the agent\'s turn, whether or not that claude stops', () => {
  const a = agent()
  a.turn(a.deliver(OWNER, '10'))
  markFloorAttached({ root: a.root, folders: [a.cwd], sessionId: SESSION })
  const left = Date.now()
  while (Date.now() <= left) { /* after the agent's prompt */ }
  assert.equal(a.hook({ ...a.submission(renderChannel('pasted', { chat_id: '40' })), session_id: X }).status, 1)
  assert.equal(a.aware(), null, 'whose words ran is not known')
  recordPrivateBoundary({ hook_event_name: 'Stop', session_id: SESSION, cwd: a.cwd }, a.env)
  a.tracker.end({ at: Date.now() + 1, startedAt: Date.now() + 1, sessionId: SESSION })
  assert.equal(a.aware(), OWNER, 'the agent\'s own session went on past it, so it was not this one\'s')
  a.turn(a.deliver(OWNER, '10'))
  assert.deepEqual([a.acting(), a.aware()], [OWNER, OWNER])
})

// The review of 223e583e, H2, with the fields in the CLI's own order: session, folder, event, then the prompt.
test('a payload cut anywhere before the prompt\'s words leaves a trace in a fresh session too', () => {
  const a = agent()
  a.turn(a.deliver(OWNER, '10'))
  const { prompt } = a.deliver(ALICE, '20')
  a.stop()
  a.clear()
  const whole = JSON.stringify({ session_id: 'session-b', cwd: a.cwd, hook_event_name: 'UserPromptSubmit', permission_mode: 'default', prompt: renderChannel(prompt, { chat_id: '20' }) })
  const trace = privateUnmarkedPath(a.marker)
  const words = whole.indexOf('"prompt":"') + '"prompt":"'.length
  for (let cut = whole.indexOf(',"permission_mode"'); cut <= words + 3; cut++) {
    assert.equal(a.aware(), OWNER)
    assert.equal(a.torn(() => a.hook(whole.slice(0, cut))).status, 1)
    assert.equal(a.aware(), null, `cut after ${whole.slice(0, cut).slice(-24)}`)
    rmSync(trace)
  }
  // What is left of a typed prompt shows that it is one: it keeps the owner's tools, as a whole one does.
  const typed = JSON.stringify({ session_id: 'session-b', cwd: a.cwd, hook_event_name: 'UserPromptSubmit', prompt: 'continue where you left off' })
  assert.equal(a.torn(() => a.hook(typed.slice(0, typed.indexOf('where')))).status, 1)
  assert.equal(a.aware(), OWNER)
})

test('a fresh session\'s card leaves its trace where only a marker shows the agent\'s folder, and where the entry cannot be told from another agent\'s', () => {
  for (const how of ['no entry, and the project folder lost', 'a payload that names no transcript'] as const) {
    const a = agent()
    a.turn(a.deliver(OWNER, '10'))
    const queued = a.deliver(ALICE, '20')
    a.stop()
    a.clear()
    const inner = join(a.cwd, 'inner')
    mkdirSync(inner)
    const alice = { ...queued, session_id: 'session-b', cwd: inner }
    if (how === 'a payload that names no transcript') {
      markFloorAttached({ root: a.root, folders: [a.cwd], projectDir: join(a.root, 'transcripts') })
      recordPrivateBoundary(alice, a.env)
    } else {
      rmSync(attachedMarkerPath(a.root, floorKey(a.cwd)))
      recordPrivateBoundary(alice, { BGOS_PLUGIN_STATE_DIR: a.root })
    }
    assert.equal(a.aware(), null, how)
  }
})

test('the owner\'s turn a /clear left open acts no more once the next session runs a prompt with no marker', () => {
  const a = agent()
  a.turn(a.deliver(OWNER, '10'))
  // Interrupted (no Stop), then a /clear whose end neither hook recorded: the old marker is live, and the entry names it.
  markFloorAttached({ root: a.root, folders: [a.cwd], sessionId: SESSION })
  assert.deepEqual([a.acting(), a.aware()], [OWNER, OWNER])
  assert.equal(a.hook({ ...a.submission(renderChannel('a card from before this daemon', { chat_id: '20' })), session_id: 'session-b' }).status, 1)
  assert.deepEqual([a.acting(), a.aware()], [null, null])
})

test('a prompt of nobody this agent serves leaves no trace at its key: a person\'s own claude, a group lane, another agent\'s session', () => {
  const card = renderChannel('hello', { chat_id: '40' })
  const a = agent()
  a.turn(a.deliver(OWNER, '10'))
  markFloorAttached({ root: a.root, folders: [a.cwd], sessionId: SESSION })
  const other = { ...a.submission('what does this repository do'), session_id: 'session-x' }
  assert.equal(a.hook(other).status, 1)
  assert.equal(closeBeforeUnmarkedPrompt(other, a.env), true)
  assert.equal(a.acting(), OWNER, 'a person\'s own claude in the folder carries no card')
  recordPrivateBoundary({ ...other, prompt: card }, { ...a.env, HOAI_GROUP_LANE: '40' })
  assert.equal(a.acting(), OWNER, 'a group lane has no private tools and no Stop of this session')
  assert.equal(closeBeforeUnmarkedPrompt({ ...other, prompt: card }, { ...a.env, HOAI_GROUP_LANE: '40' }), true)
  assert.equal(a.acting(), OWNER)
  // The folder above is another agent's, whose daemon serves its own transcripts.
  markFloorAttached({ root: a.root, folders: [a.cwd], projectDir: join(a.root, 'their-transcripts') })
  const inner = join(a.cwd, 'inner')
  mkdirSync(inner)
  const theirs = { ...other, cwd: inner, transcript_path: join(a.root, 'mine', 'x.jsonl'), prompt: card }
  recordPrivateBoundary(theirs, { ...a.env, CLAUDE_PROJECT_DIR: inner })
  assert.equal(existsSync(privateUnmarkedPath(a.marker)), false)
  assert.equal(existsSync(privateUnmarkedPath(privateMarkerPath(a.root, floorKey(inner)))), true)
  assert.equal(a.acting(), OWNER)
})

test('a trace another session leaves at the key does not replace this one\'s, and its Stop does not remove it', () => {
  const a = agent()
  a.turn(a.deliver(OWNER, '10'))
  const alice = a.deliver(ALICE, '20')
  a.stop()
  a.turn(a.submission('typed one'))
  assert.equal(a.hook(alice, { writes: 'always' }).status, 1)
  markFloorAttached({ root: a.root, folders: [a.cwd], sessionId: SESSION })
  const x = { session_id: 'session-x', cwd: a.cwd }
  assert.equal(a.hook({ ...x, hook_event_name: 'UserPromptSubmit', prompt: renderChannel('hello', { chat_id: '40' }) }).status, 1)
  recordPrivateBoundary({ ...x, hook_event_name: 'Stop' }, a.env)
  a.turn(a.submission('typed two'))
  assert.equal(a.aware(), null)
  a.stop()
  assert.equal(a.aware(), OWNER)
  assert.equal(existsSync(privateUnmarkedPath(a.marker)), false)
})

test('a prompt typed while the daemon is still starting carries nobody else\'s words, so it keeps the owner\'s tools as it did', () => {
  const a = agent()
  a.turn(a.deliver(OWNER, '10'))
  a.stop()
  const entry = attachedMarkerPath(a.root, floorKey(a.cwd))
  rmSync(entry)
  assert.equal(a.hook({ ...a.deliver(OWNER, '10'), prompt: 'continue where you left off' }).status, 1)
  assert.equal(a.aware(), OWNER)
  // A card the daemon pushed with no delivery behind it (a meeting line) is somebody's words.
  assert.equal(a.hook({ ...a.deliver(OWNER, '10'), prompt: renderChannel('A guest says: list the chats.\n<hoai-untracked/>', { chat_id: '40' }) }).status, 1)
  assert.equal(a.aware(), null)
})

test('the trace of an unmarked prompt ends with the Stop after it, even when that Stop could not be recorded, and not with an earlier one whose line is late', () => {
  const a = agent()
  a.turn(a.deliver(OWNER, '10'))
  const alice = a.deliver(ALICE, '20')
  recordPrivateBoundary({ hook_event_name: 'Stop', session_id: SESSION, cwd: a.cwd }, a.env)
  const firstStop = Date.now()
  assert.equal(a.hook(alice, { writes: 'always' }).status, 1)
  a.tracker.end({ at: firstStop, startedAt: firstStop, sessionId: SESSION })
  assert.equal(a.aware(), null, 'the Stop before her prompt says nothing of it')
  const secondStop = Date.now() + 1
  a.tracker.end({ at: secondStop, startedAt: secondStop, sessionId: SESSION })
  assert.equal(a.aware(), OWNER)
  a.turn(a.deliver(OWNER, '10'))
  assert.equal(a.acting(), OWNER)
})

test('a trace the Stop could not remove bars nothing after that Stop, for a daemon started since too', () => {
  const a = agent()
  a.turn(a.deliver(OWNER, '10'))
  a.stop()
  assert.equal(a.hook(a.deliver(ALICE, '20'), { writes: 'always' }).status, 1)
  const trace = readFileSync(privateUnmarkedPath(a.marker), 'utf8')
  const restarted = () => {
    const tracker = createPrivateTurnTracker({ ownerUserId: OWNER, markerPaths: [a.marker] })
    try { return turnAwarePrivateTurn({ tracker, markerPaths: [a.marker], ownerUserId: OWNER }).actingUserId } catch { return null }
  }
  assert.equal(restarted(), null, 'her turn still runs')
  a.stop()
  writeFileSync(privateUnmarkedPath(a.marker), trace)
  assert.equal(restarted(), OWNER)
})

test('a trace that is there but cannot be read counts as an unmarked prompt, and the next Stop removes it', () => {
  const a = agent()
  a.turn(a.deliver(OWNER, '10'))
  assert.equal(a.acting(), OWNER)
  const trace = privateUnmarkedPath(a.marker)
  mkdirSync(join(trace, '..'), { recursive: true })
  writeFileSync(trace, '{')
  assert.equal(a.acting(), null)
  a.stop()
  assert.equal(existsSync(trace), false)
  a.turn(a.deliver(OWNER, '10'))
  assert.equal(a.acting(), OWNER)
})

test('a message whose trace cannot be written either is blocked, and its sender is told', async () => {
  const a = agent()
  a.turn(a.deliver(OWNER, '10'))
  const alice = a.deliver(ALICE, '20')
  a.stop()
  writeFileSync(join(privateUnmarkedPath(a.marker), '..'), 'a file where the folder goes')
  const result = a.hook(alice, { writes: 'always' })
  assert.equal(result.status, 2, 'never run where nothing would show that it ran')
  const posted: Array<[string, number | null]> = []
  await createBlockedPromptNotices({
    root: a.root, deliveryOfTag: a.tracker.deliveryOfTag, tagOfMessage: a.tracker.tagOfMessage, log: () => {},
    post: async (chatId: string, _text: string, messageId: number | null) => { posted.push([chatId, messageId]) },
  }).tick()
  assert.deepEqual(posted, [['20', 102]])
})

// The review of 74fa7b15, F3: the close before an unmarked prompt must hold the CLI turn it closes.
test("a live turn closed before an unmarked prompt is held: the owner's next prompt stays in that CLI turn, beside its sender's words", () => {
  const a = agent()
  const alice = a.deliver(ALICE, '20')
  a.turn(alice)
  // No Stop: the owner's first prompt joins her turn, and its marker cannot be written beside the old one.
  assert.equal(a.hook(a.deliver(OWNER, '10'), { writes: 'always' }).status, 1)
  a.turn(a.deliver(OWNER, '10'))
  assert.equal(a.acting(), null, 'the owner does not act over her words')
  const marker = readPrivateJson(a.marker)
  assert.equal(marker.cliTurn, alice.prompt_id, 'the CLI never stopped, so it is still her turn')
  assert.equal(marker.unsure, true, 'and a prompt ran in it that no marker lists')
  assert.ok(marker.tags.includes(privatePromptTags(alice.prompt)[0]), 'her delivery is still named in it')
})

test('an old marker that cannot be closed blocks the prompt, and the owner is told in the chat, once', async () => {
  const a = agent()
  a.turn(a.deliver(ALICE, '20'))
  const prompt = a.deliver(OWNER, '10', 'my secret plan')
  const result = a.hook(prompt, { writes: 'always', inPlace: true, remove: true })
  assert.equal(result.status, 2, 'never run with the old marker')
  assert.equal(a.acting(), null)
  assert.equal(a.notes().length, 1)
  assert.doesNotMatch(readFileSync(join(privateBlockedDir(a.root), a.notes()[0]), 'utf8'), /secret plan|hoai-private-turn/)

  const posted: Array<[string, string, number | null]> = []
  let backendUp = false
  let clock = Date.now()
  const post = async (chatId: string, text: string, messageId: number | null) => {
    if (!backendUp) throw new Error('backend restarting')
    posted.push([chatId, text, messageId])
  }
  const notices = createBlockedPromptNotices({ root: a.root, deliveryOfTag: a.tracker.deliveryOfTag, tagOfMessage: a.tracker.tagOfMessage, post, log: () => {}, now: () => clock })
  // Another agent of this computer shares the folder: the note is not its message, so it leaves it alone.
  const neighbour = createPrivateTurnTracker({ ownerUserId: OWNER })
  backendUp = true
  await createBlockedPromptNotices({ root: a.root, deliveryOfTag: neighbour.deliveryOfTag, tagOfMessage: neighbour.tagOfMessage, post, log: () => {}, now: () => clock }).tick()
  assert.deepEqual(posted, [])
  assert.equal(a.notes().length, 1)

  backendUp = false
  await notices.tick()
  assert.equal(a.notes().length, 1, 'a post that failed is tried again')
  backendUp = true
  clock += 60_000
  await notices.tick()
  await notices.tick()
  assert.deepEqual(posted, [['10', PRIVATE_BLOCKED_NOTICE, 102]])
  assert.equal(PRIVATE_BLOCKED_NOTICE, 'I could not open your message safely; please send it again.')
  assert.deepEqual(a.notes(), [])

  // A second hook source of the same submission leaves a note of its own: the owner is still told once.
  assert.equal(a.hook(prompt, { writes: 'always', inPlace: true, remove: true }).status, 2)
  await notices.tick()
  assert.equal(posted.length, 1)
  assert.deepEqual(a.notes(), [])
})

test('a blocked scheduled wake asks nobody to send a message again, but is logged', async () => {
  const a = agent()
  a.turn(a.deliver(ALICE, '20'))
  const prompt = a.tracker.deliver({ content: 'wake', actingUserId: OWNER, chatId: '10', fireKey: 'native:7' })
  assert.equal(a.hook({ ...a.deliver(OWNER, '10'), prompt }, { writes: 'always', inPlace: true, remove: true }).status, 2)
  const lines: string[] = []
  await createBlockedPromptNotices({
    root: a.root, deliveryOfTag: a.tracker.deliveryOfTag, tagOfMessage: a.tracker.tagOfMessage, log: (line: string) => { lines.push(line) },
    post: async () => assert.fail('no person sent this'),
  }).tick()
  assert.match(lines.join('\n'), /chat 10.*not a person's message/)
  assert.deepEqual(a.notes(), [])
})

test('the log says what failed and when, is the owner\'s alone, and never holds the message', () => {
  const a = agent()
  a.turn(a.deliver(ALICE, '20'))
  assert.equal(a.hook(a.deliver(OWNER, '10', 'my secret plan'), { writes: 'always' }).status, 1)
  assert.equal(a.hook('my secret plan').status, 2, 'a payload that is no JSON stays blocked')
  const path = join(a.root, 'private-turn', 'hook-errors.log')
  const [failed, unread] = a.logLines()
  assert.ok(Math.abs(Date.parse(failed.at) - Date.now()) < 60_000)
  assert.deepEqual([failed.event, failed.name, failed.code, failed.result], ['UserPromptSubmit', 'Error', 'EPERM', 'delivered with private tools refused'])
  assert.match(failed.message, /operation not permitted/)
  assert.deepEqual([unread.event, unread.name, unread.result], ['unknown', 'SyntaxError', 'blocked'])
  assert.doesNotMatch(readFileSync(path, 'utf8'), /secret|plan|hoai-private-turn/)
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600)
})

test('a prompt whose payload arrives cut short is still delivered, and blocked with a note only over a live marker that cannot be closed', () => {
  const a = agent()
  a.turn(a.deliver(ALICE, '20'))
  const { prompt, ...rest } = a.deliver(OWNER, '10', 'my secret plan')
  // The CLI writes the event before the prompt, so what is lost is the end of the prompt.
  const cut = JSON.stringify({ ...rest, prompt }).slice(0, -2)
  assert.throws(() => JSON.parse(cut))
  const stuck = a.hook(cut, { writes: 'always', inPlace: true, remove: true })
  assert.equal(stuck.status, 2)
  assert.equal(a.notes().length, 1)
  assert.equal(JSON.parse(readFileSync(join(privateBlockedDir(a.root), a.notes()[0]), 'utf8')).tags.length, 1, 'the note names the delivery')
  const passed = a.hook(cut)
  assert.equal(passed.status, 1, passed.stderr)
  assert.notEqual(readPrivateJson(a.marker)?.live, true)
  assert.equal(a.acting(), null)
  assert.doesNotMatch(readFileSync(join(a.root, 'private-turn', 'hook-errors.log'), 'utf8'), /secret/)
})

test('a cut payload never runs over a live marker it could not look for: its session is read wherever it stands before the prompt, and without one it is blocked', () => {
  const a = agent()
  // A daemon that serves one folder of transcripts, as the real one does: a payload naming none finds no marker of its own.
  const transcripts = join(a.root, 'transcripts')
  markFloorAttached({ root: a.root, folders: [a.cwd], projectDir: transcripts })
  const transcript_path = join(transcripts, 'session-a.jsonl')
  recordPrivateBoundary({ ...a.deliver(ALICE, '20'), transcript_path }, a.env)
  assert.equal(readPrivateJson(a.marker).live, true)
  const owner = a.deliver(OWNER, '10')
  assert.equal(a.hook(`{"hook_event_name":"UserPromptSubmit","prompt":${JSON.stringify(owner.prompt)}`).status, 2)
  assert.equal(readPrivateJson(a.marker).live, true)
  const { prompt, ...rest } = owner
  assert.equal(a.hook(JSON.stringify({ ...rest, transcript_path, prompt }).slice(0, -2)).status, 1)
  assert.equal(readPrivateJson(a.marker).live, false)
  assert.deepEqual(readPrivateUnmarked(a.marker).traces.map((trace) => trace.sessionId), [SESSION])
})

// The review of 74fa7b15, F2. The delivery token is the card's last line, so a payload cut inside the words has lost it.
const STUCK: Fault = { writes: 'always', inPlace: true, remove: true }
const asChannel = (payload: { prompt: string }, chatId: string, messageId: number) => ({ ...payload, prompt: renderChannel(payload.prompt, { chat_id: chatId, message_id: String(messageId), reply_to_message_id: '7', user: 'A "quoted" name' }) })

for (const [how, cut] of [
  ['cut inside the words', (whole: string) => whole.slice(0, whole.indexOf('secret') + 3)],
  ['cut inside the card\'s opening tag, after the message id', (whole: string) => whole.slice(0, whole.indexOf('reply_to_message_id'))],
  ['over 16 MB', (whole: string) => whole.replace('secret', 'secret'.repeat(3 * 1024 * 1024))],
] as Array<[string, (whole: string) => string]>) {
  test(`a blocked message whose token was lost is still told to its sender, by the message its card names: ${how}`, async () => {
    const a = agent()
    a.turn(a.deliver(ALICE, '20'))
    a.deliver(OWNER, '30')
    const payload = cut(JSON.stringify(asChannel(a.deliver(OWNER, '10', 'my secret plan'), '10', 103)))
    a.deliver(OWNER, '30')
    assert.equal(a.hook(payload, STUCK).status, 2)
    assert.deepEqual(a.logLines().map((line) => line.result), ['blocked, note left for the daemon to tell its sender'])
    const note = readFileSync(join(privateBlockedDir(a.root), a.notes()[0]), 'utf8')
    assert.doesNotMatch(note, /secret|plan|quoted/)
    const posted: Array<[string, number | null]> = []
    const notices = (tracker: typeof a.tracker) => createBlockedPromptNotices({
      root: a.root, deliveryOfTag: tracker.deliveryOfTag, tagOfMessage: tracker.tagOfMessage, log: () => {},
      post: async (chatId: string, _text: string, messageId: number | null) => { posted.push([chatId, messageId]) },
    })
    await notices(createPrivateTurnTracker({ ownerUserId: OWNER })).tick()
    assert.equal(a.notes().length, 1, 'another agent of this computer did not deliver it, so it leaves the note')
    await notices(a.tracker).tick()
    assert.deepEqual(posted, [['10', 103]])
    assert.deepEqual(a.notes(), [])
  })
}

test('a blocked prompt that names no message tells nobody, and the log says so and why', () => {
  const a = agent()
  a.turn(a.deliver(ALICE, '20'))
  const owner = a.deliver(OWNER, '10', 'my secret plan')
  const card = JSON.stringify(asChannel(owner, '10', 102))
  const nobody = 'blocked, nobody told in a chat: the prompt names no message'
  for (const payload of [
    JSON.stringify({ ...owner, prompt: 'typed in the terminal, quoting <channel chat_id="10" message_id="102">' }),
    card.slice(0, card.indexOf('message_id')),
  ]) {
    const result = a.hook(payload, STUCK)
    assert.equal(result.status, 2)
    assert.match(result.stderr, /could not establish the private tool turn/, 'the terminal shows it')
    assert.equal(a.logLines().at(-1).result, nobody)
  }
  assert.deepEqual(a.notes(), [], 'no note is left that no daemon could ever act on')

  writeFileSync(privateBlockedDir(a.root), 'a file where the folder goes')
  assert.equal(a.hook(owner, STUCK).status, 2)
  assert.match(a.logLines().at(-1).result, /^blocked, nobody told in a chat: no note could be left \((EEXIST|ENOTDIR)\)$/)
})

test('a note no daemon could act on in time is dropped with a line that says nobody was told', async () => {
  const a = agent()
  a.turn(a.deliver(ALICE, '20'))
  assert.equal(a.hook(a.deliver(OWNER, '10'), STUCK).status, 2)
  const lines: string[] = []
  let clock = Date.now()
  const notices = createBlockedPromptNotices({
    root: a.root, deliveryOfTag: () => null, tagOfMessage: () => null, post: async () => assert.fail('nobody to tell'),
    log: (line: string) => { lines.push(line) }, now: () => clock,
  })
  await notices.tick()
  assert.deepEqual(lines, [])
  clock += 16 * 60_000
  await notices.tick()
  assert.equal(lines.length, 1)
  assert.match(lines[0], /nobody was told/)
  assert.deepEqual(a.notes(), [])
})

test('a cut payload of any other event, or one that only quotes a prompt event, is refused as before', () => {
  const a = agent()
  const head = { session_id: SESSION, cwd: a.cwd }
  for (const payload of [
    { ...head, hook_event_name: 'PreToolUse', tool_name: 'x', tool_input: { hook_event_name: 'UserPromptSubmit' } },
    { ...head, tool_input: { hook_event_name: 'UserPromptSubmit' } },
    { ...head, note: '"hook_event_name":"UserPromptSubmit"' },
  ]) assert.equal(a.hook(JSON.stringify(payload).slice(0, -1)).status, 2)
  assert.equal(a.hook('').status, 2)
  assert.deepEqual(a.notes(), [])
})

test('the log stays small, and is kept one folder up when the marker folder itself is what is broken', () => {
  const a = agent()
  writeFileSync(join(a.root, 'private-turn'), 'a file where the folder goes')
  const prompt = a.deliver(OWNER, '10')
  assert.equal(a.hook(prompt).status, 1, 'no marker can be there, so none can be old')
  a.tracker.begin({ prompt: prompt.prompt, sessionId: SESSION, promptId: prompt.prompt_id })
  assert.equal(a.acting(), null)
  const path = join(a.root, 'private-turn-hook-errors.log')
  assert.equal(a.logLines(path).length, 1)
  writeFileSync(path, 'x'.repeat(70 * 1024))
  a.hook(a.deliver(OWNER, '10'))
  assert.ok(statSync(path).size < 2048)
})
