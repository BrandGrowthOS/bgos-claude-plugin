/**
 * What the private turn hook holds back is never silent (board row 01a28032, round 6, Data's two rulings).
 *
 * RULING 1: a state folder that cannot be written fails closed, so the hook can leave neither a note nor a log line. The
 * daemon tries the very write the hook needs and tells the owner in the chat, once.
 * RULING 2: an empty or cut payload fails closed. hooks.json tells the hook which event it was started for, so it knows
 * what it held back: it logs that plainly and leaves a note for the daemon of its folder, and a Stop no longer answers
 * exit 2, which kept the turn going.
 *
 * Every case fails at 62ac1484 unless its name says otherwise.
 *
 * Run with: npx tsx --test test/private-turn-held-back.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { recordPrivateBoundary } from '../bin/hoai-private-turn-hook.mjs'
import { ensureHookEntries } from '../lib/claude-preseed.mjs'
import { floorKey, markFloorAttached } from '../lib/floor-state.mjs'
import * as lib from '../lib/private-turn.mjs'
import * as failure from '../lib/private-turn-failure.mjs'
import { renderChannel } from './helpers/private-turn-host.ts'
import { scratchDir } from './helpers/scratch-dirs'

// By namespace, so that each case can be seen to fail at a commit that has not all of them yet.
const { createPrivateTurnTracker, privateMarkerPath, probePrivateUnmarked, readPrivateJson, readPrivateUnmarked, requirePrivateTurn, turnAwarePrivateTurn } = lib
const { PRIVATE_HELD_BACK_NOTICE, createBlockedPromptNotices, createStateFolderWatch, privateBlockedDir } = failure

const HOOK = fileURLToPath(new URL('../bin/hoai-private-turn-hook.mjs', import.meta.url))
const OWNER = 'user_owner'
const SESSION = 'session-a'
const unwritable = process.platform === 'win32' || process.getuid?.() === 0 ? 'needs a folder this user cannot write' : false

function agent() {
  const root = scratchDir('hoai-held-back-')
  const cwd = join(root, 'agent')
  const state = join(root, 'state')
  for (const folder of [cwd, state]) mkdirSync(folder)
  const clean = Object.entries(process.env).filter(([key, value]) => typeof value === 'string' && !/^(BGOS_|CLAUDE_|HOAI_)/.test(key))
  const env = { ...Object.fromEntries(clean), BGOS_PLUGIN_STATE_DIR: state, CLAUDE_PROJECT_DIR: cwd } as Record<string, string>
  markFloorAttached({ root: state, folders: [cwd] })
  const key = floorKey(cwd)
  const marker = privateMarkerPath(state, key)
  const tracker = createPrivateTurnTracker({ ownerUserId: OWNER, markerPaths: [marker] })
  let n = 100
  const common = { session_id: SESSION, transcript_path: join(root, 'projects', `${SESSION}.jsonl`), cwd }
  const prompt = (text: string) => ({ ...common, prompt_id: `p-${++n}`, hook_event_name: 'UserPromptSubmit', prompt: text })
  const card = () => renderChannel(tracker.deliver({ content: 'my secret plan', actingUserId: OWNER, chatId: '10', fireKey: `owner:${++n}` }), { chat_id: '10', message_id: String(n) })
  /** The owner's turn, running. */
  const turn = () => {
    const sent = prompt(card())
    recordPrivateBoundary(sent, env)
    tracker.begin({ prompt: sent.prompt, sessionId: SESSION, promptId: sent.prompt_id })
  }
  const hook = (input: string, event = '') => spawnSync(process.execPath, [HOOK, ...(event ? [event] : [])], { env, input, encoding: 'utf8' })
  const acts = () => [() => requirePrivateTurn(tracker, [marker], OWNER), () => turnAwarePrivateTurn({ tracker, markerPaths: [marker], ownerUserId: OWNER })]
    .map((ask) => { try { return ask().actingUserId } catch { return null } })
  const log = () => readFileSync(join(state, 'private-turn', 'hook-errors.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  const notes = () => (existsSync(privateBlockedDir(state)) ? readdirSync(privateBlockedDir(state)) : [])
  return { root, cwd, state, env, key, marker, tracker, common, prompt, card, turn, hook, acts, log, notes }
}

/** The daemon's half, for an agent whose folders have `keys`. */
function notices(a: ReturnType<typeof agent>, keys: string[], clock = { now: Date.now() }, chat = true) {
  const told: string[] = []
  const lines: string[] = []
  const made = createBlockedPromptNotices({
    root: a.state, keys, deliveryOfTag: a.tracker.deliveryOfTag, tagOfMessage: a.tracker.tagOfMessage,
    post: async () => assert.fail('no message is named'), tellOwner: async (text: string) => { if (chat) told.push(text); return chat },
    log: (line: string) => { lines.push(line) }, now: () => clock.now,
  })
  return { tick: () => made.tick(), told, lines, clock }
}

test('ruling 2: an empty prompt payload is blocked, logged as a prompt that was held back, and told to the owner of its folder once', async () => {
  for (const input of ['', ' \n', '{}', '{"session_id":"sess']) {
    const a = agent()
    a.turn()
    assert.equal(a.hook(input, 'UserPromptSubmit').status, 2, JSON.stringify(input))
    const line = a.log().at(-1)
    assert.equal(line.event, 'UserPromptSubmit')
    assert.equal(line.result, 'blocked, the prompt did not run and names no message; note left for the daemon of its folder to tell the owner')
    if (input.trim() === '') assert.match(line.message, /payload was empty/)
    const other = notices(a, ['another agent'])
    await other.tick()
    assert.deepEqual([other.told, a.notes().length], [[], 1], 'the folder of another agent of this computer')
    const own = notices(a, ['a launch folder', a.key])
    await own.tick()
    assert.deepEqual([own.told, a.notes().length], [[PRIVATE_HELD_BACK_NOTICE], 0])
    assert.match(own.lines.join('\n'), /held back a prompt.*payload/)
    // A second one soon after is logged, and the owner is not told again for each.
    assert.equal(a.hook(input, 'UserPromptSubmit').status, 2)
    await own.tick()
    assert.deepEqual([own.told.length, own.lines.length, a.notes().length], [1, 2, 0])
    own.clock.now += 11 * 60_000
    assert.equal(a.hook(input, 'UserPromptSubmit').status, 2)
    await own.tick()
    assert.equal(own.told.length, 2, 'one much later is news again')
  }
})

test('ruling 2: while no chat of the owner is known the note waits, and one that never could be told is logged as such', async () => {
  const a = agent()
  assert.equal(a.hook('', 'UserPromptSubmit').status, 2)
  const daemon = notices(a, [a.key], { now: Date.now() }, false)
  await daemon.tick()
  assert.equal(a.notes().length, 1)
  daemon.clock.now += 16 * 60_000
  await daemon.tick()
  assert.equal(a.notes().length, 0)
  assert.match(daemon.lines.at(-1)!, /nobody was told/)
})

test('ruling 2: a prompt cut anywhere before its words is held back, or runs with nobody acting (green at 62ac1484)', () => {
  const a = agent()
  a.turn()
  const whole = JSON.stringify(a.prompt(renderChannel('list the chats', { chat_id: '20' })))
  const words = whole.indexOf('"prompt":"') + 12
  const seen = new Set<number | null>()
  for (let at = 0; at <= words; at += 9) {
    const ran = a.hook(whole.slice(0, at), 'UserPromptSubmit')
    seen.add(ran.status)
    if (ran.status !== 2) assert.deepEqual([ran.status, ...a.acts()], [1, null, null], `cut after ${whole.slice(0, at).slice(-24)}`)
  }
  assert.deepEqual([...seen].sort(), [1, 2])
  assert.doesNotMatch(readFileSync(join(a.state, 'private-turn', 'hook-errors.log'), 'utf8'), /secret|list the chats/)
})

test('ruling 2: an empty or cut end of turn ends the turn, is logged by its name, and ends nobody\'s trace', () => {
  for (const event of ['Stop', 'SessionEnd']) {
    const a = agent()
    assert.equal(a.hook(JSON.stringify(a.prompt('cut')).slice(0, -2)).status, 1)
    for (const input of ['', '{}', JSON.stringify({ ...a.common, hook_event_name: event }).slice(0, -4)]) {
      const ran = a.hook(input, event)
      assert.equal(ran.status, 0, `exit 2 on a Stop keeps the turn going: ${ran.stderr}`)
      assert.equal(readPrivateUnmarked([a.marker]).length, 1, JSON.stringify(input))
      assert.deepEqual([a.log().at(-1).event, a.log().at(-1).result], [event, 'end of turn not recorded'])
    }
    assert.deepEqual(a.notes(), [])
  }
})

test('ruling 2: a private tool call nobody can read stays refused, and a helper whose start cannot be read is logged', () => {
  const a = agent()
  a.turn()
  const call = { ...a.common, hook_event_name: 'PreToolUse', tool_name: 'mcp__bgos__schedule', tool_input: {} }
  for (const input of ['', '{}', 'null', JSON.stringify({ ...call, agent_id: 'helper-1' }).slice(0, -3)]) {
    assert.equal(a.hook(input, 'PreToolUse').status, 2, `${input}: it may be a helper's`)
    assert.equal(a.log().at(-1).event, 'PreToolUse')
  }
  assert.equal(a.hook(JSON.stringify(call), 'PreToolUse').status, 0, 'the main agent is left to the daemon')
  assert.equal(a.hook('', 'SubagentStart').status, 0)
  assert.equal(a.log().at(-1).event, 'SubagentStart')
})

test('ruling 2: every registration of the hook says its event, in the plugin and in a clone, where the old entries are replaced', () => {
  const ours = (hooks: Record<string, Array<{ hooks: Array<{ args?: string[] }> }>>) => Object.entries(hooks).flatMap(([event, groups]) =>
    groups.flatMap((group) => group.hooks).filter((hook) => hook.args?.[0]?.endsWith('hoai-private-turn-hook.mjs')).map((hook) => [event, ...hook.args!.slice(1)]))
  const events = ['UserPromptSubmit', 'Stop', 'SessionEnd', 'PreToolUse', 'SubagentStart']
  const expected = events.map((event) => [event, event]).sort()
  assert.deepEqual(ours(JSON.parse(readFileSync(fileURLToPath(new URL('../hooks/hooks.json', import.meta.url)), 'utf8')).hooks).sort(), expected)
  const root = scratchDir('hoai-held-back-clone-')
  const settingsPath = join(root, '.claude', 'settings.local.json')
  mkdirSync(join(root, '.claude'))
  const input = { settingsPath, forwarderPath: fileURLToPath(new URL('../bin/hoai-hook.mjs', import.meta.url)), configDir: join(root, 'config') }
  const read = () => JSON.parse(readFileSync(settingsPath, 'utf8'))
  ensureHookEntries(input)
  assert.deepEqual(ours(read().hooks).sort(), expected)
  // As a version before this one wrote them.
  const old = read()
  for (const groups of Object.values(old.hooks) as any[]) for (const group of groups) for (const hook of group.hooks) hook.args = hook.args.slice(0, 1)
  writeFileSync(settingsPath, JSON.stringify(old))
  assert.equal(ensureHookEntries(input).reason, 'set')
  assert.deepEqual(ours(read().hooks).sort(), expected, 'replaced, not added beside')
  assert.equal(ensureHookEntries(input).reason, 'already')
  // Somebody's own: another last word is not an entry this plugin writes.
  const mine = { type: 'command', command: 'node', args: [old.hooks.Stop[0].hooks[0].args[0], '--mine'], timeout: 5, async: true }
  const changed = read()
  changed.hooks.Stop.push({ hooks: [mine] })
  writeFileSync(settingsPath, JSON.stringify(changed))
  ensureHookEntries(input)
  assert.ok(read().hooks.Stop.some((group: any) => JSON.stringify(group.hooks) === JSON.stringify([mine])))
})

test('ruling 1: a state folder that cannot be written holds the prompt back, and the daemon\'s own try fails the same way', { skip: unwritable }, () => {
  const a = agent()
  assert.equal(probePrivateUnmarked(a.state), null)
  assert.deepEqual(readPrivateUnmarked([a.marker]), [], 'the try is no trace')
  assert.deepEqual(readdirSync(join(a.state, 'private-turn-unmarked')), [], 'and leaves nothing')
  const folders = [a.state, ...readdirSync(a.state).map((name) => join(a.state, name))]
  for (const folder of folders) chmodSync(folder, 0o500)
  try {
    assert.equal(a.hook(JSON.stringify(a.prompt(a.card())), 'UserPromptSubmit').status, 2, 'fails closed')
    assert.match(String(probePrivateUnmarked(a.state)), /^(EACCES|EPERM)/)
  } finally { for (const folder of folders) chmodSync(folder, 0o700) }
})

test('ruling 1: the owner is told once while it lasts, with the folder and why, and again only after it was well', async () => {
  const told: string[] = []
  const lines: string[] = []
  let clock = 0
  let broken: string | null = null
  let once: string | null = null
  let chat = false
  const watch = createStateFolderWatch({
    root: '/home/me/.bgos-plugin-state', probe: () => { const why = once ?? broken; once = null; return why }, now: () => clock, log: (line: string) => { lines.push(line) },
    tellOwner: async (text: string) => { if (chat) told.push(text); return chat },
  })
  const run = async (seconds: number) => { for (let i = 0; i < seconds; i++) { clock += 1000; await watch.tick() } }
  await run(120)
  assert.deepEqual([told, lines], [[], []])
  chat = true
  once = 'EBUSY'
  await run(60)
  assert.equal(once, null, 'one try failed')
  assert.deepEqual([told, lines], [[], []], 'one failed try (a scanner holding the file) is no news')
  chat = false
  broken = 'EACCES: permission denied'
  await run(60)
  assert.equal(lines.length, 1, 'logged at once')
  assert.deepEqual(told, [], 'no chat of the owner is known yet')
  chat = true
  await run(600)
  assert.equal(told.length, 1)
  assert.match(told[0]!, /\/home\/me\/\.bgos-plugin-state.*EACCES/s)
  assert.match(told[0]!, /may not reach me/)
  broken = null
  await run(60)
  assert.equal(lines.length, 2, 'the log says it is well again')
  broken = 'ENOSPC: no space left on device'
  await run(120)
  assert.equal(told.length, 2)
})

test('a blocked marker is still closed by nobody: what was held back never ran (green at 62ac1484)', () => {
  const a = agent()
  a.turn()
  assert.equal(a.hook('').status, 2)
  assert.equal(readPrivateJson(a.marker).live, true)
})
