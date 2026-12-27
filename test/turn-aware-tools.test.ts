/**
 * Turn-aware tools use the verified sender and complete turn provenance.
 * Without a verified turn, another person's content cannot grant owner authority.
 * The owner's supported continuation policy and gated tool checks remain enforced.
 */
import { createScheduleGrantRuns, requireBoardsTurn } from '../lib/schedule-grant-run.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import * as privateTurn from '../lib/private-turn.mjs'
import { floorKey, markFloorAttached } from '../lib/floor-state.mjs'
import { recordPrivateBoundary } from '../bin/hoai-private-turn-hook.mjs'

const OWNER = 'user_owner'
const RECIPIENT = 'user_recipient'
const TURN_AWARE = ['call_owner', 'list_chats', 'create_mission', 'tick_mini_goal', 'set_mission_goals', 'add_mission_goals', 'cancel_mission_goal', 'set_goal_working', 'set_goal_waiting', 'complete_mission', 'email_keep_unread']
const source = readFileSync('server.ts', 'utf8')
const admissionStart = source.indexOf('  // Freeze private authority at request admission')
const admissionSource = source.slice(admissionStart, source.indexOf('  return trackMessageOperation(async () => {', admissionStart))
const { TURN_AWARE_REFUSAL, turnAwarePrivateTurn } = privateTurn as any

function execute(body: string, bindings: Record<string, unknown>) {
  const js = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
  return new Function(...Object.keys(bindings), js)(...Object.values(bindings))
}

/** The real tracker and the real private turn hook, on a temp state folder. */
function session(t: any) {
  const root = mkdtempSync(join(tmpdir(), 'hoai-turn-aware-'))
  t.after(() => { assert.ok(resolve(root).startsWith(resolve(tmpdir()))); rmSync(root, { recursive: true, force: true }) })
  const cwd = join(root, 'agent')
  mkdirSync(cwd)
  const env = { ...process.env, BGOS_PLUGIN_STATE_DIR: root, CLAUDE_PROJECT_DIR: cwd }
  markFloorAttached({ root, folders: [cwd] })
  const markerPaths = [privateTurn.privateMarkerPath(root, floorKey(cwd))]
  const tracker = privateTurn.createPrivateTurnTracker()
  let n = 0
  /** A delivery, as a lane hands it over: the card text the session will see. */
  const deliver = (actingUserId: string | null, chatId: string, peer = false) =>
    tracker.deliver({ content: `message ${++n}`, actingUserId, chatId, peerSourceAssistantId: peer ? 947 : null })
  /** A prompt submitted in the session: a delivered card, or something typed (the goal lane's `/goal`). */
  const prompt = (text: string, { record = true } = {}) => {
    if (record) recordPrivateBoundary({ hook_event_name: 'UserPromptSubmit', session_id: 's', cwd, prompt: text }, env)
    tracker.begin({ prompt: text, sessionId: 's' })
  }
  // The CLI's Stop: the private turn hook closes the marker, then the daemon drains the Stop line.
  const stop = () => { recordPrivateBoundary({ hook_event_name: 'Stop', session_id: 's', cwd }, env); tracker.end() }
  const call = () => {
    try { return turnAwarePrivateTurn({ tracker, markerPaths, ownerUserId: OWNER }) } catch (err) { return { refused: (err as Error).message } }
  }
  return { deliver, prompt, stop, call, tracker, markerPaths }
}

test('a reaction records a member for turn aware tools and preserves the owner continuation', () => {
  const tracker = privateTurn.createPrivateTurnTracker({ ownerUserId: OWNER })
  const call = () => turnAwarePrivateTurn({ tracker, markerPaths: [], ownerUserId: OWNER })
  tracker.rawCard('Reaction', { event_type: 'reaction', user_id: OWNER })
  assert.equal(call().actingUserId, OWNER)
  tracker.rawCard('Reaction', { event_type: 'reaction', user_id: RECIPIENT })
  assert.deepEqual(tracker.turnSenders().people, [RECIPIENT])
  assert.throws(call, { message: TURN_AWARE_REFUSAL })
})

test('a reaction with no verified sender leaves turn aware tools closed', () => {
  const tracker = privateTurn.createPrivateTurnTracker({ ownerUserId: OWNER })
  tracker.rawCard('Reaction', { event_type: 'reaction' })
  assert.throws(() => turnAwarePrivateTurn({ tracker, markerPaths: [], ownerUserId: OWNER }), {
    message: privateTurn.TURN_AWARE_UNVERIFIED_REFUSAL,
  })
})

test('a verified turn is used as requirePrivateTurn answers it', (t) => {
  const s = session(t)
  s.prompt(s.deliver(RECIPIENT, '20'))
  assert.deepEqual([s.call().actingUserId, s.call().chatId, s.call().headers], [RECIPIENT, '20', { 'X-BGOS-Acting-User': RECIPIENT }])
  s.stop()
  s.prompt(s.deliver(OWNER, '10'))
  assert.deepEqual([s.call().actingUserId, s.call().headers], [OWNER, {}])
})

test('the goal lane: a typed /goal and its continuations run as the owner, whoever spoke last', (t) => {
  const s = session(t)
  // A recipient spoke last before the owner switched Keep working on.
  s.prompt(s.deliver(RECIPIENT, '20'))
  s.stop()
  s.prompt('/goal ship the landing page')
  assert.deepEqual([s.call().actingUserId, s.call().headers], [OWNER, {}], 'the typed /goal')
  s.stop()
  // A continuation after a Stop: no prompt at all.
  assert.deepEqual([s.call().actingUserId, s.call().headers], [OWNER, {}], 'a continuation')
  // A mission card pushed with no delivery token, then its prompt.
  s.prompt('[mission_resumed] Keep working on mission 77')
  assert.deepEqual([s.call().actingUserId, s.call().headers], [OWNER, {}], 'a mission card')
})

test('a recipient prompt that could not be verified is refused, never done as the owner', (t) => {
  const s = session(t)
  // Their delivery's prompt began, but no marker was written for it (a hook that did not run).
  s.prompt(s.deliver(RECIPIENT, '20'), { record: false })
  assert.equal(s.call().refused, TURN_AWARE_REFUSAL)
  assert.match(String(TURN_AWARE_REFUSAL), /did not start/)
})

test('a recipient message that reaches a running owner turn is refused until the next prompt', (t) => {
  const s = session(t)
  s.prompt(s.deliver(OWNER, '10'))
  assert.equal(s.call().actingUserId, OWNER)
  s.deliver(RECIPIENT, '20')
  assert.equal(s.call().refused, TURN_AWARE_REFUSAL, 'the owner turn was broken into by another person')
  // The recipient's own prompt is theirs, verified.
  s.stop()
  s.prompt(s.deliver(RECIPIENT, '20'))
  assert.equal(s.call().actingUserId, RECIPIENT)
  // And an unverified owner continuation after the Stop is the owner again.
  s.stop()
  assert.deepEqual([s.call().actingUserId, s.call().headers], [OWNER, {}])
})

test('a recipient message during an unverified owner turn (the goal lane) is refused too, until the turn ends', (t) => {
  const s = session(t)
  s.prompt('/goal ship the landing page')
  s.deliver(RECIPIENT, '20')
  assert.equal(s.call().refused, TURN_AWARE_REFUSAL)
  // A prompt with no Stop before it is the same CLI turn (several prompts submitted together, a second hook source,
  // a late forwarder line): the recipient's words are still in it (board row f81a527c).
  s.prompt('/goal ship the landing page, still')
  assert.equal(s.call().refused, TURN_AWARE_REFUSAL, 'a new prompt of the same turn does not clear it')
  s.stop()
  s.prompt('/goal ship the landing page, still')
  assert.equal(s.call().actingUserId, OWNER, 'the next turn, after a Stop, is the owner\'s')
})

test('a peer agent message, mid turn or as its own prompt, is the owner, as on main', (t) => {
  const s = session(t)
  s.prompt(s.deliver(OWNER, '10'))
  s.deliver(null, 'a2a-55', true)
  assert.deepEqual([s.call().actingUserId, s.call().headers], [OWNER, {}], 'mid turn')
  s.stop()
  s.prompt(s.deliver(null, 'a2a-55', true))
  assert.deepEqual([s.call().actingUserId, s.call().headers], [OWNER, {}], 'its own prompt')
})

test('turnSenders names the prompt and the people who reached it; a Stop starts a fresh record', (t) => {
  const s = session(t)
  assert.deepEqual(s.tracker.turnSenders(), { prompt: null, people: [] }, 'before any prompt')
  s.prompt(s.deliver(OWNER, '10'))
  s.deliver(RECIPIENT, '20')
  s.deliver(null, 'a2a-55', true)
  // The prompt's own sender is among the people too: one CLI turn runs from Stop to Stop (board row f81a527c).
  assert.deepEqual(s.tracker.turnSenders(), { prompt: OWNER, people: [OWNER, RECIPIENT] })
  s.stop()
  assert.deepEqual(s.tracker.turnSenders(), { prompt: null, people: [] }, 'after Stop')
})

test('a recipient message after a Stop reaches the goal continuation that runs with no prompt: refused', (t) => {
  const s = session(t)
  s.prompt('/goal ship the landing page')
  s.stop()
  assert.equal(s.call().actingUserId, OWNER, 'the continuation, alone')
  const card = s.deliver(RECIPIENT, '20')
  assert.equal(s.call().refused, TURN_AWARE_REFUSAL, 'it may be injected into the continuation')
  s.prompt(card)
  assert.equal(s.call().actingUserId, RECIPIENT, 'their own prompt is theirs')
})

function admit(name: string, tracker: unknown, lockHeld = true, { anyTurn = false, markerPaths = [] as string[], hook = true } = {}) {
  let strictCalls = 0
  const result = execute(admissionSource + '\nreturn privateCall;', {
    req: { params: { name } }, lockHeld, privateTurns: tracker, PRIVATE_MARKER_PATHS: markerPaths,
    LOOPS_ANY_TURN_ON: anyTurn, requireLoopTurn: (privateTurn as any).requireLoopTurn,
    PRIVATE_HOOK: { registered: hook }, PRIVATE_HOOK_MISSING_REFUSAL: 'hook missing', USER_ID: OWNER, log: () => {},
    requirePrivateTurn: (...args: any[]) => { strictCalls++; return (privateTurn as any).requirePrivateTurn(...args) },
    turnAwarePrivateTurn, requireBoardsTurn, scheduleGrantRuns: createScheduleGrantRuns(),
    recordPeerRefusal: () => ({ line: '' }), pathDirname: () => '/s', CURSOR_FILE_PATH: '/s/c', ASSISTANT_ID: 900,
  })
  return { result, strictCalls }
}
const stubTracker = (turn: unknown, senders: unknown) => ({ current: () => turn, turnSenders: () => senders, explain: () => '' })

test('the admission gate, for every turn aware tool: verified, someone else unverified, the owner', async () => {
  for (const name of TURN_AWARE) {
    const verified = await admit(name, stubTracker({ actingUserId: RECIPIENT, chatId: '20', turnId: 't' }, { prompt: RECIPIENT, people: [] })).result
    assert.deepEqual([verified.actingUserId, verified.chatId, verified.headers], [RECIPIENT, '20', { 'X-BGOS-Acting-User': RECIPIENT }], name)
    for (const senders of [{ prompt: RECIPIENT, people: [] }, { prompt: OWNER, people: [RECIPIENT] }, { prompt: null, people: [RECIPIENT] }]) {
      const refused = await admit(name, stubTracker(null, senders)).result
      assert.equal(refused?.isError, true, `${name} ${JSON.stringify(senders)}`)
      assert.ok(String(refused.content[0].text).startsWith(`${TURN_AWARE_REFUSAL} This turn counts as user_`), name)
    }
    for (const senders of [null, { prompt: null, people: [] }, { prompt: OWNER, people: [OWNER] }]) {
      const owner = await admit(name, stubTracker(null, senders)).result
      assert.deepEqual([owner.actingUserId, owner.headers], [OWNER, {}], `${name} ${JSON.stringify(senders)}`)
    }
    // A passive daemon (no lock) answers as on main: the owner.
    const passive = await admit(name, stubTracker(null, null), false).result
    assert.deepEqual([passive.actingUserId, passive.headers], [OWNER, {}], `${name} passive`)
  }
})

test('boards, Artifacts, the vault, connected apps, service watches and schedules require a verified private turn', async () => {
  for (const name of ['schedule', 'list_schedules', 'cancel_schedule', 'loops_due', 'loop_set', 'loop_close', 'loop_open', 'watch_service', 'trigger_event_read', 'boards_list', 'artifact_create', 'artifact_update', 'artifact_read', 'artifact_list', 'artifact_versions', 'vault_items', 'vault_request_login', 'vault_fill_prepare', 'apps_list', 'apps_tools', 'apps_run']) {
    const { result, strictCalls } = admit(name, stubTracker(null, null))
    const refused = await result
    assert.equal(strictCalls, 1, name)
    assert.equal(refused?.isError, true, `${name}: an unverified turn is refused, wherever it is`)
  }
  assert.match(admissionSource, /if \(req\.params\.name\.startsWith\('boards_'\) \|\| req\.params\.name\.startsWith\('artifact_'\) \|\| req\.params\.name\.startsWith\('vault_'\) \|\| req\.params\.name\.startsWith\('apps_'\) \|\| \['schedule', 'list_schedules', 'cancel_schedule', 'loops_due', 'loop_set', 'loop_close', 'loop_open', 'watch_service', 'trigger_event_read'\]\.includes\(req\.params\.name\)\) \{/, 'boards, Artifacts, the vault, connected apps, service watches and schedules keep the strict private-turn gate')
})

const LOOP_TOOLS = ['loops_due', 'loop_open', 'loop_set', 'loop_close']

test('switch on: the loop tools run as the owner in a turn no named person reached, and in a peer turn', async (t) => {
  const s = session(t)
  s.prompt(s.deliver(null, 'a2a-55', true))
  for (const name of LOOP_TOOLS) {
    for (const [kind, tracker, markerPaths] of [
      ['no turn', stubTracker(null, { prompt: null, people: [] }), []],
      ['a peer turn', s.tracker, s.markerPaths],
    ] as const) {
      const on = admit(name, tracker, true, { anyTurn: true, markerPaths: [...markerPaths] })
      const turn = await on.result
      assert.equal(turn?.isError, undefined, `${name} in ${kind}: ${turn?.content?.[0]?.text}`)
      assert.deepEqual([turn.actingUserId, turn.headers], [OWNER, {}], `${name} in ${kind}`)
      assert.equal(on.strictCalls, 1, `${name} in ${kind}: the strict gate is asked first, once`)
      const off = await admit(name, tracker, true, { markerPaths: [...markerPaths] }).result
      assert.equal(off?.content?.[0]?.text, privateTurn.PRIVATE_TURN_REFUSAL, `${name} in ${kind}, switch off`)
    }
  }
})

test('switch on: the loop tools stay refused after another person, and on a daemon without the connection', async () => {
  for (const name of LOOP_TOOLS) {
    const shared = stubTracker(null, { prompt: null, people: [RECIPIENT] })
    const refused = await admit(name, shared, true, { anyTurn: true }).result
    assert.equal(refused?.isError, true, name)
    assert.ok(String(refused.content[0].text).startsWith(`${TURN_AWARE_REFUSAL} This turn counts as ${RECIPIENT}`), `${name}: ${refused.content[0].text}`)
    assert.equal((await admit(name, shared).result).content[0].text, privateTurn.PRIVATE_TURN_REFUSAL, `${name}, switch off`)
    const passive = admit(name, stubTracker(null, null), false, { anyTurn: true })
    assert.match((await passive.result).content[0].text, /does not hold the active agent connection/, name)
    assert.equal(passive.strictCalls, 0, name)
    // A named person's own verified turn is theirs, as today.
    const own = await admit(name, stubTracker({ actingUserId: RECIPIENT, chatId: '20', turnId: 't' }, null), true, { anyTurn: true }).result
    assert.deepEqual([own.actingUserId, own.headers], [RECIPIENT, { 'X-BGOS-Acting-User': RECIPIENT }], name)
  }
})

test('switch on: with no private turn hook the loop tools stay refused, as the other private tools do', async () => {
  for (const name of LOOP_TOOLS) {
    const refused = await admit(name, stubTracker(null, { prompt: null, people: [] }), true, { anyTurn: true, hook: false }).result
    assert.equal(refused?.content?.[0]?.text, 'hook missing', name)
  }
})

test('switch on: no other private tool changes', async () => {
  for (const name of ['schedule', 'list_schedules', 'cancel_schedule', 'watch_service', 'trigger_event_read', 'boards_list', 'artifact_create', 'vault_items', 'apps_run']) {
    const refused = await admit(name, stubTracker(null, { prompt: null, people: [] }), true, { anyTurn: true }).result
    assert.equal(refused?.content?.[0]?.text, privateTurn.PRIVATE_TURN_REFUSAL, name)
  }
})

test('a prompt carrying several deliveries at once (queued messages, the boot sweep) counts every sender', (t) => {
  const s = session(t)
  s.prompt(`${s.deliver(OWNER, '10')}\n${s.deliver(RECIPIENT, '20')}`)
  assert.equal(s.call().refused, TURN_AWARE_REFUSAL, 'a recipient delivery rode in with the owner one')
  assert.deepEqual(s.tracker.turnSenders(), { prompt: null, people: [OWNER, RECIPIENT] })
  s.stop()
  s.prompt(`${s.deliver(OWNER, '10')}\n${s.deliver(OWNER, '11')}`)
  assert.deepEqual([s.call().actingUserId, s.call().headers], [OWNER, {}], 'two owner deliveries are the owner')
})

test('a refusal names the person and the delivery that made the turn not the owner\'s (Kc, 15 Dec 2026)', (t) => {
  const s = session(t)
  s.prompt(s.deliver(OWNER, '10'))
  s.deliver(RECIPIENT, '20')
  let err: any = null
  try { turnAwarePrivateTurn({ tracker: s.tracker, markerPaths: s.markerPaths, ownerUserId: OWNER }) } catch (e) { err = e }
  assert.ok(err, 'refused')
  // The sentence stays the one every caller knows; the attribution rides beside it.
  assert.equal(err.message, TURN_AWARE_REFUSAL)
  assert.match(String(err.attribution), /user_recipient/, 'names the person')
  assert.match(String(err.attribution), /chat 20/, 'names the delivery that brought them in')
  assert.doesNotMatch(String(err.attribution), /user_owner/, 'never blames the owner')
})

test('a refusal from a turn no named person reached carries no attribution', (t) => {
  const tracker = privateTurn.createPrivateTurnTracker({ ownerUserId: OWNER })
  tracker.rawCard('Reaction', { event_type: 'reaction' })
  let err: any = null
  try { turnAwarePrivateTurn({ tracker, markerPaths: [], ownerUserId: OWNER }) } catch (e) { err = e }
  assert.equal(err.message, privateTurn.TURN_AWARE_UNVERIFIED_REFUSAL)
  assert.equal(err.attribution, undefined)
})

test('a delivery with no chat id is named as chat unknown, never chat undefined', (t) => {
  const s = session(t)
  s.prompt(s.deliver(OWNER, '10'))
  // A lane that hands over no chat id (the type says it always does; a wire frame may not).
  s.tracker.deliver({ content: 'no chat', actingUserId: RECIPIENT, chatId: undefined as unknown as string })
  let err: any = null
  try { turnAwarePrivateTurn({ tracker: s.tracker, markerPaths: s.markerPaths, ownerUserId: OWNER }) } catch (e) { err = e }
  assert.match(String(err?.attribution), /chat unknown/)
  assert.doesNotMatch(String(err?.attribution), /undefined|null/)
})
