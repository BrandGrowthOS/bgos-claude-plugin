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
import { recordPrivateBoundary } from '../bin/hoai-private-turn-hook.mjs'
import { attachedMarkerPath, floorKey, markFloorAttached } from '../lib/floor-state.mjs'
import { createPrivateTurnTracker, privateMarkerPath, privatePromptTags, privateUnmarkedPath, readPrivateJson, requirePrivateTurn, turnAwarePrivateTurn } from '../lib/private-turn.mjs'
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
  const deliver = (actor: string, chatId: string, text = 'what is on my calendar') => {
    const prompt = tracker.deliver({ content: text, actingUserId: actor, chatId, fireKey: `owner:${++message}` })
    return { hook_event_name: 'UserPromptSubmit', session_id: SESSION, cwd, prompt, prompt_id: `submission-${message}` }
  }
  /** The CLI submitting a prompt: the real hook process, its marker writes failing as `fault` says. */
  const hook = (payload: unknown, fault: Fault | null = null) => spawnSync(process.execPath, [...(fault ? ['--import', FAULT] : []), HOOK], {
    env: { ...env, ...(fault ? { HOAI_TEST_MARKER_FAULT: JSON.stringify({ marker, ...fault }) } : {}) },
    input: typeof payload === 'string' ? payload : JSON.stringify(payload), encoding: 'utf8',
  })
  /** A turn that ran with no trouble, its marker live until a Stop. */
  const turn = (payload: ReturnType<typeof deliver>) => {
    recordPrivateBoundary(payload, env)
    tracker.begin({ prompt: payload.prompt, sessionId: SESSION, promptId: payload.prompt_id })
  }
  const stop = () => {
    recordPrivateBoundary({ hook_event_name: 'Stop', session_id: SESSION, cwd }, env)
    tracker.end()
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
  return { root, cwd, env, marker, tracker, deliver, hook, turn, stop, acting, aware, logLines, notes }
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
  ['the daemon\'s attached entry cannot be read for a moment', (a, payload) => {
    const path = attachedMarkerPath(a.root, floorKey(a.cwd))
    const entry = readFileSync(path, 'utf8')
    writeFileSync(path, '')
    try { assert.equal(a.hook(payload).status, 1) } finally { writeFileSync(path, entry) }
  }],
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
  a.tracker.end({ at: firstStop, startedAt: firstStop })
  assert.equal(a.aware(), null, 'the Stop before her prompt says nothing of it')
  const secondStop = Date.now() + 1
  a.tracker.end({ at: secondStop, startedAt: secondStop })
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
  assert.equal(readPrivateJson(privateUnmarkedPath(a.marker)).sessionId, SESSION)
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
