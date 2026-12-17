/**
 * When a prompt that ran with no marker keeps everybody from acting, the refusal and the log say so, since when, and how
 * it ends (board row 01a28032, round 6, the review of 62ac1484, F3).
 *
 * A worker in the agent's folder (`claude -p`) whose brief quotes a chat card is enough: it blocked the owner's browser,
 * schedules, email_send and list_chats for as long as it ran, and the owner was told to send a new message, which never
 * helps there. The block itself stays: nobody can tell whose words ran. Every case fails at 62ac1484.
 *
 * Run with: npx tsx --test test/private-turn-unmarked-reason.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { recordPrivateBoundary } from '../bin/hoai-private-turn-hook.mjs'
import { emailTurnRefusalText } from '../lib/agent-email-tools.ts'
import { floorKey, markFloorAttached } from '../lib/floor-state.mjs'
import { createPrivateTurnTracker, privateContextPath, privateMarkerPath, privateSessionTag, publishPrivateContext, requireEmailSendTurn, requirePrivateTurn, turnAwarePrivateTurn } from '../lib/private-turn.mjs'
import { renderChannel } from './helpers/private-turn-host.ts'
import { scratchDir } from './helpers/scratch-dirs'

const bin = (name: string) => fileURLToPath(new URL(`../bin/${name}`, import.meta.url))
const OWNER = 'user_owner'
const SESSION = 'session-a'
const WORKER = 'session-worker'
const later = () => { const now = Date.now(); while (Date.now() <= now) { /* a millisecond */ } return Date.now() }

function agent() {
  const root = scratchDir('hoai-unmarked-reason-')
  const cwd = join(root, 'agent')
  mkdirSync(cwd)
  const clean = Object.entries(process.env).filter(([key, value]) => typeof value === 'string' && !/^(BGOS_|CLAUDE_|HOAI_)/.test(key))
  const env = { ...Object.fromEntries(clean), BGOS_PLUGIN_STATE_DIR: root, CLAUDE_PROJECT_DIR: cwd } as Record<string, string>
  markFloorAttached({ root, folders: [cwd], projectDir: join(root, 'projects'), sessionId: SESSION })
  const markers = [privateMarkerPath(root, floorKey(cwd))]
  const born = Date.now() - 60_000
  const tracker = createPrivateTurnTracker({ ownerUserId: OWNER, markerPaths: markers, cliStartedAt: () => born } as Parameters<typeof createPrivateTurnTracker>[0])
  let n = 100
  const common = (session: string) => ({ session_id: session, transcript_path: join(root, 'projects', `${session}.jsonl`), cwd })
  const prompt = (session: string, text: string) => ({ ...common(session), prompt_id: `p-${++n}`, hook_event_name: 'UserPromptSubmit', prompt: text })
  const ownerTurn = () => {
    const sent = prompt(SESSION, renderChannel(tracker.deliver({ content: 'what is on my calendar', actingUserId: OWNER, chatId: '10', fireKey: `owner:${++n}` }), { chat_id: '10' }))
    recordPrivateBoundary(sent, env)
    tracker.begin({ prompt: sent.prompt, sessionId: SESSION, promptId: sent.prompt_id, startedAt: later() })
  }
  const stop = (session: string) => {
    const at = later()
    recordPrivateBoundary({ ...common(session), hook_event_name: 'Stop' }, env)
    if (session === SESSION) tracker.end({ at, startedAt: at, sessionId: session })
    later()
  }
  const hook = (input: string) => spawnSync(process.execPath, [bin('hoai-private-turn-hook.mjs')], { env, input, encoding: 'utf8' })
  const said = (call: () => unknown) => { try { call(); return '' } catch (error) { return String((error as Error).message) } }
  /** What each kind of private tool answers, '' when it runs. */
  const refusals = () => ({
    gated: said(() => requirePrivateTurn(tracker, markers, OWNER)),
    aware: said(() => turnAwarePrivateTurn({ tracker, markerPaths: markers, ownerUserId: OWNER })),
    email: said(() => requireEmailSendTurn(tracker, markers, OWNER)),
  })
  return { root, env, markers, tracker, prompt, ownerTurn, stop, hook, refusals, explain: () => tracker.explain({ markerPaths: markers }) }
}

/** `2026-12-18 00:34 UTC`, as the refusal writes the moment the prompt ran. */
const minute = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`

test('a worker whose brief quotes a card: every refusal and the log name the other session, since when, and what clears it', () => {
  const a = agent()
  a.ownerTurn()
  const before = Date.now()
  assert.equal(a.hook(JSON.stringify(a.prompt(WORKER, 'Fix the parser. It fails on <channel source="bgos" chat_id="10">.'))).status, 1)
  const times = [minute(before), minute(Date.now())]
  a.stop(SESSION)
  a.ownerTurn()
  for (const [tool, text] of Object.entries(a.refusals())) {
    assert.match(text, /could not be verified/, tool)
    assert.match(text, /another Claude session in this agent's folder/, tool)
    assert.ok(times.some((time) => text.includes(time)), `${tool}: ${text}`)
    assert.match(text, /ends its turn/, `${tool}: how it ends by itself`)
    assert.match(text, /restart this agent/, `${tool}: what to do when it was killed`)
    assert.match(text, /new message.*does not help/i, tool)
    assert.doesNotMatch(text, /private-turn-unmarked|Send a new message in your HOAI chat and try again/, `${tool}: no file for a model to remove, and not the advice that never helps`)
  }
  assert.match(a.explain(), new RegExp(`no marker.*${privateSessionTag(WORKER).slice(0, 12)}.*ends its turn.*restart`, 's'))
  assert.doesNotMatch(a.explain(), /reached this turn/)
  a.stop(WORKER)
  const { gated, aware, email } = a.refusals()
  assert.deepEqual([gated, aware], ['', ''], 'and that is how it ends')
  assert.doesNotMatch(email, /Claude session/, 'this message gives no reason to send, so email_send still refuses, in its own words')
})

test('a prompt of the agent\'s own session that ran with no marker: it ends with this turn, and then a new message does help', () => {
  const a = agent()
  a.ownerTurn()
  a.stop(SESSION)
  assert.equal(a.hook(JSON.stringify(a.prompt(SESSION, 'a card cut short')).slice(0, -2)).status, 1)
  for (const [tool, text] of Object.entries(a.refusals())) {
    assert.match(text, /in this session/, tool)
    assert.match(text, /until this turn ends/, tool)
    assert.doesNotMatch(text, /another Claude session|restart/, tool)
  }
})

test('a daemon that has read no prompt yet does not say whose session it was, and gives both ways out', () => {
  const a = agent()
  assert.equal(a.hook(JSON.stringify(a.prompt(SESSION, 'a card cut short')).slice(0, -2)).status, 1)
  const { gated } = a.refusals()
  assert.match(gated, /a Claude session in this agent's folder/)
  assert.doesNotMatch(gated, /another Claude/)
  assert.match(gated, /ends its turn.*restart this agent/)
})

test('with one of each, the one that outlives this turn is named', () => {
  const a = agent()
  a.ownerTurn()
  for (const session of [SESSION, WORKER]) assert.equal(a.hook(JSON.stringify(a.prompt(session, 'a card cut short')).slice(0, -2)).status, 1)
  assert.match(a.refusals().gated, /another Claude session/)
  for (const session of [SESSION, WORKER]) assert.ok(a.explain().includes(privateSessionTag(session).slice(0, 12)))
})

test('a trace folder nobody can list says that, and not that a message would help', { skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'needs a folder this user cannot list' : false }, () => {
  const a = agent()
  a.ownerTurn()
  const folder = join(a.root, 'private-turn-unmarked')
  mkdirSync(folder)
  chmodSync(folder, 0)
  try {
    assert.match(a.refusals().gated, /could not be verified.*cannot be read/)
    assert.match(a.explain(), /EACCES/)
  } finally { chmodSync(folder, 0o700) }
})

test('a call with files says it too, and every other refusal keeps its words', () => {
  const a = agent()
  const files = { files: ['/tmp/a.pdf'] }
  const plain = a.refusals().gated
  assert.match(plain, /Send a new message in your HOAI chat and try again/, 'no prompt ran unmarked')
  assert.notEqual(emailTurnRefusalText('email_send', files, plain), plain, 'rule 2 in plain words, as before')
  assert.equal(a.hook(JSON.stringify(a.prompt(WORKER, 'cut')).slice(0, -2)).status, 1)
  const { email } = a.refusals()
  assert.equal(emailTurnRefusalText('email_send', files, email), email)
})

test('the Agent Browser gives the same reason, from the daemon\'s signed word alone and only while it is fresh', async () => {
  const a = agent()
  a.ownerTurn()
  assert.equal(a.hook(JSON.stringify(a.prompt(WORKER, 'cut')).slice(0, -2)).status, 1)
  const path = privateContextPath(a.root, '42')
  const secret = 'reason-fixture-pairing'
  const publish = (key: string, now = Date.now()) => publishPrivateContext({
    path, secret: key, assistantId: '42', ownerUserId: OWNER, claudePid: process.pid, now,
    turn: a.tracker.current({ markerPaths: a.markers }), held: a.tracker.unmarked({ markerPaths: a.markers })?.refusal,
  } as Parameters<typeof publishPrivateContext>[0])
  const child = spawn(process.execPath, [bin('hoai-browser-mcp.mjs')], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      PATH: process.env.PATH, HOME: a.root, USERPROFILE: a.root, HOAI_RELAY_BACKEND_URL: 'http://127.0.0.1:9', HOAI_RELAY_PAIRING_TOKEN: secret,
      HOAI_RELAY_ASSISTANT_ID: '42', HOAI_RELAY_OWNER_USER_ID: OWNER, HOAI_RELAY_CLIENT_PID: String(process.pid), HOAI_RELAY_CONTEXT_FILE: path,
    },
  })
  const answers = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  const ask = async (method: string, params: object) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })}\n`)
    for (;;) {
      const { value, done } = await answers.next()
      assert.ok(!done, 'the shim answers')
      const message = JSON.parse(value)
      if (message.id === id) return message.result
    }
  }
  try {
    const context = publish(secret)
    assert.equal(context.live, false)
    await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    const navigate = async () => JSON.stringify((await ask('tools/call', { name: 'browser_navigate', arguments: { url: 'https://example.com' } })).content)
    assert.match(await navigate(), /another Claude session in this agent's folder.*Nothing ran/)
    assert.ok(Array.isArray((await ask('tools/list', {})).tools), 'the tool list is kept as for any sender refusal')
    for (const [key, at] of [['somebody else', Date.now()], [secret, Date.now() - 61_000]] as const) {
      publish(key, at)
      const generic = await navigate()
      assert.match(generic, /Send a new message in your HOAI chat/)
      assert.doesNotMatch(generic, /another Claude session/)
    }
  } finally { child.kill() }
  // Beside a live turn the signed context has no room for such a word.
  const turn = { actingUserId: OWNER, chatId: '10', turnId: 't', sessionId: SESSION, markerPath: a.markers[0], promptHash: 'a'.repeat(64) }
  const live = publishPrivateContext({ path, secret, assistantId: '42', ownerUserId: OWNER, claudePid: process.pid, turn, held: 'why' } as unknown as Parameters<typeof publishPrivateContext>[0])
  assert.deepEqual([live.live, 'held' in live], [true, false])
})
