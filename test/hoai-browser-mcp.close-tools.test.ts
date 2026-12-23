// Real stdio child and disposable HTTP wire. No native browser or account.
// Port of the canonical HOAI shim.close-tools.test.js (BGOS mission 450 goal 2, fix A, and review RVQUITSTART2 F3
// and F4 at BGOS 3c571921603d132d08e5af9fe9edd15c79930c79): after the agent closes its managed browser, its browser
// tools stay listed while the desktop app is reachable, and every call still resolves fresh, so a call on the closed
// browser is refused with the sentence of its state and nothing reaches the browser. The held list is served only
// where the browser was reached, is kept per verified client, and is capped at 32 clients.
//
// The client is modelled as Claude Code behaves: it lists tools once, then again only after the shim sends
// notifications/tools/list_changed. It never lists on its own at the start of a turn.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHmac, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'

const SHIM = process.env.HOAI_SHIM_TEST_PATH || join(process.cwd(), 'bin', 'hoai-browser-mcp.mjs')
const secret = 'synthetic-close-pairing'
// profileFetch times out at min(30 s, the probe interval), so a very short interval aborts every call and reads as
// browser_profile_unavailable, the same symptom for the wrong reason. 1.5 s keeps both honest.
const PROBE_MS = 1500
const BROWSER_TOOLS = [{ name: 'hoai_browser_open_session' }, { name: 'hoai_browser_close_session' }, { name: 'browser_snapshot' }, { name: 'hoai_browser_status' }]
const ALL_NAMES = BROWSER_TOOLS.map(tool => tool.name)
// A recipient of the shared agent (a person who is not its owner) is answered a list of their own, so a list that
// crosses people is visible (review RVQUITSTART2 F4).
const GUEST = 'user_guest'
const GUEST_TOOLS = [{ name: 'hoai_browser_open_session' }, { name: 'guest_only_tool' }, { name: 'hoai_browser_status' }]
const GUEST_NAMES = GUEST_TOOLS.map(tool => tool.name)
type RpcId = string | number
interface Message { id?: RpcId; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } }
interface RequestBody { message?: Message; ticket?: string }
interface Frame { path: string; actor: string; body: RequestBody | null; at: number }
interface Response {
  id?: RpcId
  method?: string
  result?: { content?: { type: string; text: string }[]; isError?: boolean; tools?: { name: string }[] }
}
interface FixtureState {
  writer: string
  open?: { status: number; body: Record<string, unknown> }
  stopped?: boolean
  peerStop?: boolean
  writers: Record<string, string>
  online: boolean
  closeAnswer: string
  resolveFail: number
  resolveDelayMs?: number
  initAnswer: string | null
}

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean, ms = 8000) {
  const end = Date.now() + ms
  while (Date.now() < end) { if (check()) return; await wait(10) }
  assert.fail('Close fixture did not settle')
}
const text = (response: Response) => response.result?.content?.[0]?.text ?? ''

const ownerStop = 'Your owner stopped this browser; they can open it again from the pane'
const closedTools = ['hoai_browser_status', 'hoai_browser_open_session']

async function rig(t: TestContext, initial = 'active') {
  const home = mkdtempSync(join(tmpdir(), 'hoai-close-shim-'))
  const contextFile = join(home, 'context.json'), markerPath = join(home, 'marker.json')
  const frames: Frame[] = []
  // writer: what /rpc/resolve answers (the server's writerState); writers[person] overrides it for one person.
  // closeAnswer: how the close call itself is answered. resolveFail: an HTTP status /rpc/resolve answers instead.
  // initAnswer: a code the managed browser refuses the shim's initialize with (409), as a browser that was reached.
  const state: FixtureState = { writer: initial, writers: {}, online: true, closeAnswer: 'done', resolveFail: 0, initAnswer: null }
  const endpointId = randomUUID(), profileId = randomUUID()
  const writerOf = (actor: string) => state.writers[actor] || state.writer
  const authority = (actor: string) => ({ profileId, actingUserId: actor, assistantId: 42, endpointId, bootId: 'fixture-boot', runtimeId: 'fixture-runtime', sessionId: 'fixture-session', writerEpoch: 1, revision: 0, contentKeyEpoch: 1, grantVersion: 1, keyFingerprint: 'a'.repeat(64) })
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const part of req) chunks.push(Buffer.isBuffer(part) ? part : Buffer.from(part))
    const body: RequestBody | null = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) as RequestBody : null
    const actorHeader = req.headers['x-bgos-acting-user']
    const actor = typeof actorHeader === 'string' ? actorHeader : 'user_owner', pathname = req.url || ''
    frames.push({ path: pathname, actor, body, at: Date.now() })
    const answer = (value: unknown, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
    if (pathname === '/api/v1/browser/profile-sync/rpc/open' && state.open) {
      const { status, body: result } = state.open
      if (result.opened && !result.preview) state.writer = 'active'
      return answer({ profileId, ...result }, status)
    }
    if (pathname === '/api/v1/browser/profile-sync/rpc/resolve') {
      if (state.writer === 'new') return answer({ managed: false, actingUserId: actor, assistantId: 42 })
      if (state.resolveDelayMs) await wait(state.resolveDelayMs)
      if (state.resolveFail) return answer({ message: 'fixture resolve failure' }, state.resolveFail)
      return answer({ managed: true, actingUserId: actor, assistantId: 42, profileId, state: writerOf(actor), ...(writerOf(actor) === 'active' ? { authority: authority(actor) } : {}) })
    }
    if (pathname.startsWith('/api/v1/integrations/browser/host')) return answer({ online: state.online, hostLabel: 'Owner desktop fixture' })
    const message = body?.message
    if (state.peerStop && message?.params?.name === 'browser_snapshot') return answer({ message: ownerStop }, 403)
    if (state.stopped && message?.params?.name === 'hoai_browser_open_session') {
      return answer({ status: 'done', message: { jsonrpc: '2.0', id: message.id, result: {
        isError: true, content: [{ type: 'text', text: '### Error\nowner_stopped: The page is paused.' }],
      } } })
    }
    if (message?.method === 'tools/call' && message.params?.name === 'hoai_browser_close_session') {
      // The desktop closes the browser and retires its managed runtime: the server's writer leaves active.
      state.writer = 'stopped'
      if (state.closeAnswer !== 'done') return answer({ code: state.closeAnswer, message: 'fixture close refusal' }, 409)
      return answer({ status: 'done', message: { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'Session closed after 3 steps.' }] } } })
    }
    if (message?.method === 'initialize' && state.initAnswer) return answer({ code: state.initAnswer, message: 'fixture initialize refusal' }, 409)
    return answer({ status: 'done', message: { jsonrpc: '2.0', id: message?.id, result: message?.method === 'initialize' ? { instructions: 'Managed profile fixture' } : message?.method === 'tools/list' ? { tools: actor === GUEST ? GUEST_TOOLS : BROWSER_TOOLS } : { content: [{ type: 'text', text: 'exact profile result' }] } } })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  const origin = `http://127.0.0.1:${address.port}`
  // The owner's own turn by default; a recipient's turn (actingUserId not the owner) or another chat when asked.
  // live false on the marker is what the daemon writes when a turn ends.
  function turn(live: boolean, { actingUserId = 'user_owner', chatId = '11' }: { actingUserId?: string; chatId?: string } = {}) {
    const context = { schemaVersion: 1, assistantId: '42', ownerUserId: 'user_owner', actingUserId, chatId, turnId: randomUUID(), sessionId: 'claude-fixture', claudePid: process.pid, pid: process.pid, updatedAt: Date.now(), live: true, markerPath, promptHash: 'b'.repeat(64) }
    writeFileSync(markerPath, JSON.stringify({ schemaVersion: 1, turnId: context.turnId, sessionId: context.sessionId, promptHash: context.promptHash, live }))
    writeFileSync(contextFile, JSON.stringify({ context, signature: createHmac('sha256', secret).update(JSON.stringify(context)).digest('hex') }))
  }
  turn(true)
  const child = spawn(process.execPath, [SHIM], { env: { ...process.env, HOAI_HOME: home, HOAI_RELAY_BACKEND_URL: origin, HOAI_RELAY_ASSISTANT_ID: '42', HOAI_RELAY_PAIRING_TOKEN: secret, HOAI_RELAY_API_KEY: '', HOAI_RELAY_PROFILE_SYNC: '1', HOAI_RELAY_CONTEXT_FILE: contextFile, HOAI_RELAY_OWNER_USER_ID: 'user_owner', HOAI_RELAY_CLIENT_PID: String(process.pid), HOAI_RELAY_PROBE_MS: String(PROBE_MS), HOAI_BUSY_RETRY_MS: '0' }, stdio: ['pipe', 'pipe', 'pipe'] })
  let buffer = '', next = 1, stderr = ''
  const responses: Response[] = []
  child.stdout.on('data', (data: Buffer) => { buffer += data.toString(); const lines = buffer.split('\n'); buffer = lines.pop() || ''; for (const line of lines.filter(Boolean)) responses.push(JSON.parse(line) as Response) })
  child.stderr.on('data', (data: Buffer) => { stderr += data.toString() })
  const request = async (method: string, params: Record<string, unknown> = {}) => {
    const id = next++
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    await until(() => responses.some(value => value.id === id))
    const response = responses.find(value => value.id === id); assert.ok(response); return response
  }
  const listChanged = () => responses.filter(value => value.method === 'notifications/tools/list_changed').length
  // What the client holds: its last listing, refreshed only after a list_changed it has not answered yet.
  let held: string[] | null = null, seen = 0
  const clientTools = async () => {
    if (held === null || listChanged() > seen) { seen = listChanged(); held = ((await request('tools/list')).result?.tools ?? []).map(tool => tool.name) }
    return held
  }
  // One listing now, whatever the client last held: what the shim answers the current turn's person and chat.
  const listNow = async () => ((await request('tools/list')).result?.tools ?? []).map(tool => tool.name)
  t.after(async () => {
    if (child.exitCode === null) { const exited = new Promise<void>(resolve => child.once('exit', () => resolve())); child.kill(); await exited }
    server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    rmSync(home, { recursive: true, force: true })
  })
  await request('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code-fixture', version: '1' }, capabilities: {} })
  return { state, frames, request, turn, listChanged, clientTools, listNow, stderr: () => stderr }
}
const resolves = (frames: Frame[], since: number) => frames.filter(frame => frame.path.endsWith('/resolve') && frame.at >= since).length
// Calls of a tool that reached the browser (the managed /call route) since a moment.
const browserCalls = (frames: Frame[], name: string, since: number) => frames.filter(frame => frame.path.endsWith('/call') && frame.at >= since && frame.body?.message?.params?.name === name).length

const senderRefusal = 'This browser action was not sent because its current sender could not be verified. Send a new message in your HOAI chat and try again. Nothing ran.'

test('a sender refusal keeps the browser tools until the next live call without a refresh', async t => {
  const f = await rig(t)
  assert.deepEqual(await f.clientTools(), ALL_NAMES)
  const changes = f.listChanged(), before = f.frames.length
  f.turn(false)
  for (const name of ['browser_snapshot', 'hoai_browser_open_session', 'hoai_browser_status']) {
    const call = await f.request('tools/call', { name, arguments: {} })
    assert.equal(text(call), senderRefusal)
    assert.equal(call.result?.isError, name !== 'hoai_browser_status')
  }
  assert.equal(f.listChanged(), changes, 'refusing a sender must not announce a host change')
  assert.deepEqual(await f.clientTools(), ALL_NAMES)
  assert.deepEqual(await f.listNow(), ALL_NAMES, 'an explicit list keeps the same tools between turns')
  assert.equal(f.frames.length, before, 'neither a refused call nor a list contacts the host')
  f.turn(true)
  const next = await f.request('tools/call', { name: 'browser_snapshot', arguments: {} })
  assert.equal(text(next), 'exact profile result')
  assert.equal(browserCalls(f.frames.slice(before), 'browser_snapshot', 0), 1)
  assert.equal(f.listChanged(), changes)
})

test('a sender refusal preserves only what this connection was shown', async t => {
  const f = await rig(t)
  f.turn(false)
  assert.deepEqual(await f.listNow(), ['hoai_browser_status'], 'no tools have been listed yet')
  f.turn(true)
  assert.deepEqual(await f.listNow(), ALL_NAMES)
  f.turn(true, { actingUserId: GUEST })
  assert.deepEqual(await f.listNow(), GUEST_NAMES)
  // Their browser wrote that list, so it is taken back as their turn ends, never shown again between turns
  // (test/hoai-browser-mcp.open-after-restart.test.ts).
  f.turn(false, { actingUserId: GUEST })
  await until(() => f.listChanged() > 0, 500)
  assert.deepEqual(await f.listNow(), ['hoai_browser_status'])
  const call = await f.request('tools/call', { name: 'browser_type', arguments: { submit: true } })
  assert.equal(text(call), senderRefusal)
  assert.equal(call.result?.isError, true)
})

test('a refused guest sees the same tool descriptors as the owner but cannot call them', async t => {
  const f = await rig(t)
  const tools = (await f.request('tools/list')).result?.tools
  assert.deepEqual(tools?.map(tool => tool.name), ALL_NAMES)
  const before = f.frames.length
  f.turn(false, { actingUserId: GUEST })
  assert.deepEqual((await f.request('tools/list')).result?.tools, tools)
  const call = await f.request('tools/call', { name: 'browser_snapshot', arguments: {} })
  assert.equal(call.result?.isError, true)
  assert.equal(text(call), senderRefusal)
  assert.equal(f.frames.length, before)
})

async function reconnectBetweenTurns(t: TestContext) {
  const f = await rig(t)
  assert.deepEqual(await f.clientTools(), ALL_NAMES)
  await f.request('tools/call', { name: 'hoai_browser_close_session', arguments: {} })
  f.state.online = false
  await f.request('tools/call', { name: 'hoai_browser_status', arguments: {} })
  assert.deepEqual(await f.clientTools(), ['hoai_browser_status'])

  const offline = f.listChanged()
  f.state.online = true
  f.state.writer = 'active'
  assert.equal(text(await f.request('tools/call', { name: 'browser_snapshot', arguments: {} })), 'exact profile result')
  assert.equal(f.listChanged(), offline + 1)
  // The client answers the reconnect notification after the turn has ended.
  f.turn(false)
  const before = f.frames.length
  assert.deepEqual(await f.clientTools(), ['hoai_browser_status'])
  assert.equal(f.frames.length, before)
  assert.equal(f.listChanged(), offline + 1)
  return f
}

test('a reconnect listed between turns announces the browser tools once on the next live resolve', async t => {
  const f = await reconnectBetweenTurns(t)
  const changes = f.listChanged()
  f.turn(true)
  assert.equal(text(await f.request('tools/call', { name: 'hoai_browser_status', arguments: {} })), 'exact profile result')
  assert.deepEqual(await f.clientTools(), ALL_NAMES, 'the client recovers without a manual list or restart')
  assert.equal(f.listChanged(), changes + 1, 'only one recovery notification')
})

test('an idle live turn recovers a missed reconnect once without a client request', async t => {
  const f = await reconnectBetweenTurns(t)
  const changes = f.listChanged(), before = f.frames.length
  await wait(PROBE_MS + 300)
  assert.equal(f.frames.length, before, 'no probe traffic while the sender is unverified')
  assert.equal(f.listChanged(), changes)

  f.turn(true)
  await wait(2 * PROBE_MS + 500)
  assert.equal(f.listChanged(), changes + 1, 'the probe announces once without a live request')
  assert.deepEqual(f.frames.slice(before).map(frame => frame.path), ['/api/v1/browser/profile-sync/rpc/resolve'])
  assert.deepEqual(await f.clientTools(), ALL_NAMES)
  assert.equal(f.listChanged(), changes + 1)
})

test('a refused guest never reuses the sender from an earlier owner probe', async t => {
  const f = await rig(t)
  assert.deepEqual(await f.clientTools(), ALL_NAMES)
  f.state.writer = 'stopped'
  f.state.online = false
  assert.deepEqual(await f.listNow(), ['hoai_browser_status'])
  const offline = f.listChanged(), start = f.frames.length
  f.state.writer = 'active'
  f.state.online = true
  await until(() => f.listChanged() > offline)
  assert.ok(f.frames.slice(start).some(frame => frame.path.endsWith('/resolve') && frame.actor === f.frames[0].actor))

  f.turn(false, { actingUserId: GUEST })
  const before = f.frames.length, changes = f.listChanged()
  assert.deepEqual(await f.clientTools(), ['hoai_browser_status'])
  await wait(2 * PROBE_MS + 500)
  assert.equal(f.frames.length, before, 'no probe traffic for the refused guest')
  assert.equal(f.listChanged(), changes, 'the reconnect notice stays pending')
})

test('a live request racing the reconnect probe shares one resolve and one notification', async t => {
  const f = await reconnectBetweenTurns(t)
  const changes = f.listChanged(), before = f.frames.length
  // Keep discovery in flight until the request can join it, within the profile timeout.
  f.state.resolveDelayMs = 400
  f.turn(true)
  await until(() => f.frames.length > before, 2 * PROBE_MS + 500)
  assert.ok(f.frames[before].path.endsWith('/resolve'))
  assert.equal(f.listChanged(), changes)
  const call = await f.request('tools/call', { name: 'browser_snapshot', arguments: {} })
  f.state.resolveDelayMs = 0
  assert.equal(text(call), 'exact profile result')
  const frames = f.frames.slice(before)
  assert.equal(resolves(frames, 0), 1, 'the request joined the active probe')
  assert.equal(browserCalls(frames, 'browser_snapshot', 0), 1)
  assert.equal(f.listChanged(), changes + 1)
  assert.deepEqual(await f.clientTools(), ALL_NAMES)
  assert.equal(f.listChanged(), changes + 1)
})

test('an offline change listed after the turn ends clears the previous browser tools', async t => {
  const f = await rig(t)
  assert.deepEqual(await f.clientTools(), ALL_NAMES)
  await f.request('tools/call', { name: 'hoai_browser_close_session', arguments: {} })
  const changes = f.listChanged()
  f.state.online = false
  await f.request('tools/call', { name: 'hoai_browser_status', arguments: {} })
  assert.equal(f.listChanged(), changes + 1)
  f.turn(false)
  const before = f.frames.length
  assert.deepEqual(await f.clientTools(), ['hoai_browser_status'])
  assert.equal(f.frames.length, before)
  assert.equal(f.listChanged(), changes + 1)
})

test('after the agent\'s close, its tools stay listed, and are there at the first search of the next turn without a status call', async t => {
  const f = await rig(t)
  assert.ok((await f.clientTools()).includes('hoai_browser_close_session'), 'the browser tools are listed before the close')
  assert.equal(text(await f.request('tools/call', { name: 'hoai_browser_close_session', arguments: {} })), 'Session closed after 3 steps.')
  // The agent's next call in the same turn meets the stopped writer: the shim goes offline and says list_changed.
  await f.request('tools/call', { name: 'hoai_browser_status', arguments: {} })
  assert.deepEqual(await f.clientTools(), ALL_NAMES, 'after the close the client still holds every browser tool')
  // The turn ends. The owner opens the agent's browser again; three probe intervals go by between turns.
  f.turn(false); f.state.writer = 'active'; const between = Date.now()
  await wait(PROBE_MS * 3 + 300)
  const probed = resolves(f.frames, between)
  // The next turn starts. The client lists nothing by itself; it holds what it held.
  f.turn(true)
  const atNextTurn = await f.clientTools()
  assert.ok(atNextTurn.includes('hoai_browser_close_session'),
    `at the first search of the next turn the browser tools are back (they were: ${JSON.stringify(atNextTurn)}; ` +
    `${probed} discovery call(s) went out between turns, ${f.listChanged()} list_changed in all)`)
})

test('mechanism: between turns the probe refuses the stale turn context before asking anything; in a live turn it finds the browser again', async t => {
  const f = await rig(t)
  await f.clientTools()
  await f.request('tools/call', { name: 'hoai_browser_close_session', arguments: {} })
  await f.request('tools/call', { name: 'hoai_browser_status', arguments: {} })
  assert.deepEqual(await f.clientTools(), ALL_NAMES)
  f.turn(false); f.state.writer = 'active'
  const between = Date.now(), changedBefore = f.listChanged()
  await wait(PROBE_MS * 3 + 300)
  assert.equal(resolves(f.frames, between), 0, 'between turns the probe never asks HOAI whether the browser can open')
  assert.equal(f.listChanged(), changedBefore, 'between turns no list_changed is sent')
  assert.deepEqual(await f.clientTools(), ALL_NAMES)
  // Positive control in the same test: with a live turn context the same probe asks and finds the browser. The client
  // held these same tools through the close, so nothing changed for it and nothing is announced.
  f.turn(true); const live = Date.now()
  await until(() => f.frames.some(frame => frame.at >= live && frame.body?.message?.method === 'tools/list'), PROBE_MS * 3 + 2000)
  assert.ok(resolves(f.frames, live) >= 1)
  // The frame is the request reaching the backend; a notice would follow its answer, so give the shim that moment.
  await wait(500)
  assert.equal(f.listChanged(), changedBefore, 'the same tools are not announced again')
  assert.deepEqual(await f.clientTools(), ALL_NAMES, 'in a live turn the probe finds the browser and the list is whole')
  // A status call on a stopped browser in a live turn answers the state, and the list stays whole.
  f.turn(true); f.state.writer = 'stopped'
  assert.match(text(await f.request('tools/call', { name: 'hoai_browser_status', arguments: {} })), /^browser_profile_restart_review_required: /)
  assert.deepEqual(await f.clientTools(), ALL_NAMES)
  f.state.writer = 'active'; f.turn(false); await wait(PROBE_MS + 300); f.turn(true)
  assert.equal(text(await f.request('tools/call', { name: 'hoai_browser_status', arguments: {} })), 'exact profile result', 'a status call in a live turn reaches the reopened browser')
  assert.deepEqual(await f.clientTools(), ALL_NAMES)
  assert.equal(f.stderr(), '')
})

test('a close the desktop answers with a browser_profile_* refusal is said as itself, and the tools stay listed while the desktop app is reachable', async t => {
  const f = await rig(t); f.state.closeAnswer = 'browser_profile_unavailable'
  await f.clientTools()
  const closed = await f.request('tools/call', { name: 'hoai_browser_close_session', arguments: {} })
  assert.match(text(closed), /^browser_profile_unavailable: /)
  assert.equal(closed.result?.isError, true)
  // The host probe says the desktop app is online, so the listing is the last relay list, not the status tool alone.
  assert.deepEqual(await f.clientTools(), ALL_NAMES)
})

test('a call on the closed browser still resolves fresh: refused with the state\'s sentence, nothing reaches the browser, and the next call after the owner\'s Open just runs', async t => {
  const f = await rig(t)
  await f.clientTools()
  await f.request('tools/call', { name: 'hoai_browser_close_session', arguments: {} })
  const closedAt = Date.now()
  const refused = await f.request('tools/call', { name: 'hoai_browser_open_session', arguments: {} })
  assert.match(text(refused), /^browser_profile_restart_review_required: /, 'the open is refused with the stopped state\'s own sentence')
  assert.equal(refused.result?.isError, true)
  assert.match(text(await f.request('tools/call', { name: 'browser_snapshot', arguments: {} })), /^browser_profile_restart_review_required: /)
  assert.equal(browserCalls(f.frames, 'hoai_browser_open_session', closedAt) + browserCalls(f.frames, 'browser_snapshot', closedAt), 0, 'no call reached the closed browser')
  assert.deepEqual(await f.clientTools(), ALL_NAMES, 'the client holds every browser tool while the browser is closed')
  // The owner opens the browser again. The agent's next call runs on it, with the list it already held.
  f.state.writer = 'active'; const reopened = Date.now()
  assert.equal(text(await f.request('tools/call', { name: 'browser_snapshot', arguments: {} })), 'exact profile result')
  assert.equal(browserCalls(f.frames, 'browser_snapshot', reopened), 1)
  assert.deepEqual(await f.clientTools(), ALL_NAMES)
  assert.equal(f.stderr(), '')
})

test('with the desktop app closed the list is still the status tool alone: only a closed browser on a reachable desktop keeps the tools', async t => {
  const f = await rig(t)
  assert.deepEqual(await f.clientTools(), ALL_NAMES)
  const changes = f.listChanged()
  await f.request('tools/call', { name: 'hoai_browser_close_session', arguments: {} })
  f.state.online = false
  const status = await f.request('tools/call', { name: 'hoai_browser_status', arguments: {} })
  assert.match(text(status), /desktop app is not running or not signed in/)
  assert.equal(f.listChanged(), changes + 1, 'losing the desktop still announces the change')
  assert.doesNotMatch(text(status), /^browser_profile_/, 'a closed desktop app is said as not running, not as a browser state')
  assert.deepEqual(await f.clientTools(), ['hoai_browser_status'])
  f.turn(false)
  assert.deepEqual(await f.listNow(), ['hoai_browser_status'])
})

test('a client that never held the browser\'s tools gets status and open while its browser is closed', async t => {
  const f = await rig(t)
  f.state.writer = 'stopped'
  assert.deepEqual(await f.clientTools(), closedTools)
  assert.match(text(await f.request('tools/call', { name: 'hoai_browser_status', arguments: {} })), /^browser_profile_restart_review_required: /)
})

// Review RVQUITSTART2 F4 (probe S1): the held list is keyed by the verified client (the acting person, the chat and
// the Claude session), so one person never gets another's, and a client that never listed gets nobody's.
test('one client never gets another client\'s held list: the owner and a recipient each keep their own, a new chat gets status and open', async t => {
  const f = await rig(t)
  assert.deepEqual(await f.listNow(), ALL_NAMES, 'precondition: the owner\'s live list')
  f.turn(true, { actingUserId: GUEST })
  assert.deepEqual(await f.listNow(), GUEST_NAMES, 'precondition: the recipient\'s live list')
  f.state.writer = 'stopped'
  assert.deepEqual(await f.listNow(), GUEST_NAMES, 'the recipient, browser closed: only their own list')
  f.turn(true)
  assert.deepEqual(await f.listNow(), ALL_NAMES, 'the owner, browser closed: only their own list')
  f.turn(true, { actingUserId: GUEST, chatId: '99' })
  assert.deepEqual(await f.listNow(), ['hoai_browser_status'], 'the recipient in a chat that never listed: nobody\'s list')
  f.turn(true, { chatId: '98' })
  assert.deepEqual(await f.listNow(), closedTools, 'the owner in a chat that never listed: nobody\'s list')
  assert.equal(f.stderr(), '')
})

test('the held lists are capped at 32 clients: the oldest chats fall back to status and open, the 32 newest keep their lists', async t => {
  const f = await rig(t)
  for (let chat = 1; chat <= 40; chat++) { f.turn(true, { chatId: String(100 + chat) }); assert.deepEqual(await f.listNow(), ALL_NAMES) }
  f.state.writer = 'stopped'
  const seen: Record<number, string[]> = {}
  for (const chat of [1, 8, 9, 40]) { f.turn(true, { chatId: String(100 + chat) }); seen[chat] = await f.listNow() }
  assert.deepEqual(seen[1], closedTools, 'the oldest chat was evicted: status and open')
  assert.deepEqual(seen[8], closedTools, 'the eighth oldest was evicted too')
  assert.deepEqual(seen[9], ALL_NAMES, 'the oldest of the 32 newest keeps its list')
  assert.deepEqual(seen[40], ALL_NAMES, 'the newest keeps its list')
})

// Review RVQUITSTART2 F3 (probe S4): a /resolve that itself fails never asked the desktop's host probe, so nothing
// says the browser was reached. Its refusal lists the status tool alone, whether or not the desktop app runs; only a
// closed browser on a desktop app the probe says is online keeps the client's last tools.
test('when /resolve itself fails, the held list is not served: with the desktop app not running the list is the status tool alone', async t => {
  const f = await rig(t)
  assert.deepEqual(await f.listNow(), ALL_NAMES, 'precondition: the owner\'s live list is held')
  f.state.online = false
  for (const status of [503, 429, 403]) {
    f.state.resolveFail = status
    assert.deepEqual(await f.listNow(), ['hoai_browser_status'], `/resolve answering ${status} with the desktop app not running`)
    const call = await f.request('tools/call', { name: 'browser_snapshot', arguments: {} })
    assert.equal(call.result?.isError, true, `a call while /resolve answers ${status} is refused`)
  }
  // Control in the same test: the desktop app online again and the browser closed: the held list comes back.
  f.state.resolveFail = 0; f.state.online = true; f.state.writer = 'stopped'
  assert.deepEqual(await f.listNow(), ALL_NAMES, 'a closed browser on a reachable desktop keeps the client\'s last tools')
  assert.equal(f.stderr(), '')
})

// Review RVQUITSTART2 F3, the other place the browser was reached: the managed browser answered the shim's own
// initialize with a browser_profile_* refusal, or was still busy after its retries. The host was online, so the
// client keeps its last tools, and a call is refused fresh.
for (const code of ['browser_profile_unavailable', 'browser_runtime_busy']) {
  test(`an initialize the reached browser refuses (${code}) keeps the client's last tools`, async t => {
    const f = await rig(t)
    assert.deepEqual(await f.listNow(), ALL_NAMES, 'precondition: the owner\'s live list is held')
    // The browser closes, so the next live one is initialized again; it refuses that initialize.
    f.state.writer = 'stopped'
    assert.deepEqual(await f.listNow(), ALL_NAMES)
    f.state.writer = 'active'; f.state.initAnswer = code
    assert.deepEqual(await f.listNow(), ALL_NAMES, `the initialize refused with ${code}: the client's last tools`)
    const call = await f.request('tools/call', { name: 'browser_snapshot', arguments: {} })
    assert.equal(call.result?.isError, true)
    assert.match(text(call), new RegExp(`^${code}: `), 'the call is refused with the code\'s own sentence')
    // A client that never listed gets the status tool alone on the same refusal.
    f.turn(true, { chatId: '97' })
    assert.deepEqual(await f.listNow(), ['hoai_browser_status'])
  })
}

const opens = (frames: Frame[]) => frames.filter(frame => frame.path.endsWith('/rpc/open'))
const toolCalls = (frames: Frame[]) => frames.filter(frame => frame.body?.message?.method === 'tools/call')
const callTool = (f: Awaited<ReturnType<typeof rig>>, name: string) => f.request('tools/call', { name, arguments: {} })

for (const initial of ['new', 'stopped', 'staged']) {
  test(`a cold client can open a ${initial} browser without a pane or owner press`, async t => {
    const f = await rig(t, initial)
    f.state.open = { status: 200, body: { opened: true } }
    assert.ok((await f.listNow()).includes('hoai_browser_open_session'))
    const status = await callTool(f, 'hoai_browser_status')
    if (initial !== 'new') assert.match(text(status), /hoai_browser_open_session/)
    assert.equal(opens(f.frames).length, 0)
    const answer = await callTool(f, 'hoai_browser_open_session')
    assert.ok(!answer.result?.isError)
    assert.deepEqual(opens(f.frames).map(row => row.body), [{ assistantId: 42 }])
    assert.equal(text(await callTool(f, 'browser_snapshot')), 'exact profile result')
    assert.equal(browserCalls(f.frames, 'browser_snapshot', 0), 1)
  })
}

const setup = 'browser_profile_setup_required: Set up this browser in the desktop app.'
for (const [reason, initial, status, message] of [
  ['an owner stop', 'stopped', 403, ownerStop],
  ['a late setup refusal', 'new', 200, setup],
  ['a typed setup refusal', 'new', 403, setup],
  ['an older desktop', 'new', 403, 'Update the desktop app before opening this browser.'],
] as const) {
  test(`${reason} gives one answer without another open attempt`, async t => {
    const f = await rig(t, initial)
    f.state.open = { status, body: status === 200 ? { opened: false, refusal: message } : { message } }
    const answer = await callTool(f, 'hoai_browser_open_session')
    assert.equal(answer.result?.isError, true)
    assert.deepEqual(answer.result.content, [{ type: 'text', text: message }])
    assert.equal(opens(f.frames).length, 1)
    assert.equal(toolCalls(f.frames).length, 0)
  })
}

test('a temporary browser uses its own ticket until fenced', async t => {
  const f = await rig(t, 'stopped')
  const preview = randomUUID()
  f.state.open = { status: 200, body: { opened: true, preview } }
  assert.match(text(await callTool(f, 'hoai_browser_open_session')), /temporary/i)
  assert.ok((await f.listNow()).includes('browser_snapshot'))
  assert.equal(text(await callTool(f, 'browser_snapshot')), 'exact profile result')
  const reads = toolCalls(f.frames)
  assert.equal(reads.length, 1)
  assert.ok(reads[0].path.endsWith('/rpc/preview'))
  assert.equal(reads[0].body?.ticket, preview)
  f.state.writer = 'fenced'
  await f.listNow()
  const before = f.frames.length
  await callTool(f, 'browser_snapshot')
  assert.ok(!f.frames.slice(before).some(frame => frame.path.endsWith('/rpc/preview')))
})

test('a fresh browser uses the desktop after an early open refusal', async t => {
  const f = await rig(t, 'new')
  f.state.open = { status: 403, body: { message: 'Early open refusal' } }
  assert.equal(text(await callTool(f, 'hoai_browser_open_session')), 'exact profile result')
  assert.equal(opens(f.frames).length, 1)
  assert.deepEqual(toolCalls(f.frames).map(frame => frame.body?.message?.params?.name), ['hoai_browser_open_session'])
})

test('a live writer reports the owner stop once without a new open', async t => {
  const f = await rig(t)
  f.state.stopped = true
  const answer = await callTool(f, 'hoai_browser_open_session')
  assert.equal(answer.result?.isError, true)
  assert.deepEqual(answer.result.content, [{ type: 'text', text: ownerStop }])
  assert.equal(opens(f.frames).length, 0)
})

for (const route of ['mcp', 'call', 'preview']) {
  test(`the ${route} route returns one owner stop and never retries the read`, async t => {
    const f = await rig(t, route === 'mcp' ? 'new' : route === 'preview' ? 'stopped' : 'active')
    if (route === 'preview') {
      f.state.open = { status: 200, body: { opened: true, preview: randomUUID() } }
      await callTool(f, 'hoai_browser_open_session')
    }
    f.state.peerStop = true
    const answer = await callTool(f, 'browser_snapshot')
    assert.equal(answer.result?.isError, true)
    assert.deepEqual(answer.result.content, [{ type: 'text', text: ownerStop }])
    const reads = toolCalls(f.frames).filter(frame => frame.body?.message?.params?.name === 'browser_snapshot')
    assert.equal(reads.length, 1)
    assert.ok(reads[0].path.endsWith('/' + route))
  })
}
