// Real stdio child and disposable HTTP wire. No native browser or account.
// Port of the canonical HOAI shim.close-tools.test.js (BGOS mission 450 goal 2, fix A): after the agent closes its
// managed browser, its browser tools stay listed while the desktop app is reachable, and every call still resolves
// fresh, so a call on the closed browser is refused with the sentence of its state and nothing reaches the browser.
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
type RpcId = string | number
interface Message { id?: RpcId; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } }
interface RequestBody { message?: Message }
interface Frame { path: string; body: RequestBody | null; at: number }
interface Response {
  id?: RpcId
  method?: string
  result?: { content?: { type: string; text: string }[]; isError?: boolean; tools?: { name: string }[] }
}
interface FixtureState { writer: string; online: boolean; closeAnswer: string }

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean, ms = 8000) {
  const end = Date.now() + ms
  while (Date.now() < end) { if (check()) return; await wait(10) }
  assert.fail('Close fixture did not settle')
}
const text = (response: Response) => response.result?.content?.[0]?.text ?? ''

async function rig(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'hoai-close-shim-'))
  const contextFile = join(home, 'context.json'), markerPath = join(home, 'marker.json')
  const frames: Frame[] = []
  // writer: what /rpc/resolve answers (the server's writerState). closeAnswer: how the close call itself is answered.
  const state: FixtureState = { writer: 'active', online: true, closeAnswer: 'done' }
  const endpointId = randomUUID(), profileId = randomUUID()
  const authority = (actor: string) => ({ profileId, actingUserId: actor, assistantId: 42, endpointId, bootId: 'fixture-boot', runtimeId: 'fixture-runtime', sessionId: 'fixture-session', writerEpoch: 1, revision: 0, contentKeyEpoch: 1, grantVersion: 1, keyFingerprint: 'a'.repeat(64) })
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const part of req) chunks.push(Buffer.isBuffer(part) ? part : Buffer.from(part))
    const body: RequestBody | null = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) as RequestBody : null
    const actorHeader = req.headers['x-bgos-acting-user']
    const actor = typeof actorHeader === 'string' ? actorHeader : 'user_owner', pathname = req.url || ''
    frames.push({ path: pathname, body, at: Date.now() })
    const answer = (value: unknown, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
    if (pathname === '/api/v1/browser/profile-sync/rpc/resolve') return answer({ managed: true, actingUserId: actor, assistantId: 42, profileId, state: state.writer, ...(state.writer === 'active' ? { authority: authority(actor) } : {}) })
    if (pathname.startsWith('/api/v1/integrations/browser/host')) return answer({ online: state.online, hostLabel: 'Owner desktop fixture' })
    const message = body?.message
    if (message?.method === 'tools/call' && message.params?.name === 'hoai_browser_close_session') {
      // The desktop closes the browser and retires its managed runtime: the server's writer leaves active.
      state.writer = 'stopped'
      if (state.closeAnswer !== 'done') return answer({ code: state.closeAnswer, message: 'fixture close refusal' }, 409)
      return answer({ status: 'done', message: { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'Session closed after 3 steps.' }] } } })
    }
    return answer({ status: 'done', message: { jsonrpc: '2.0', id: message?.id, result: message?.method === 'initialize' ? { instructions: 'Managed profile fixture' } : message?.method === 'tools/list' ? { tools: BROWSER_TOOLS } : { content: [{ type: 'text', text: 'exact profile result' }] } } })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  const origin = `http://127.0.0.1:${address.port}`
  // The owner's own turn. live false on the marker is what the daemon writes when a turn ends.
  function turn(live: boolean) {
    const context = { schemaVersion: 1, assistantId: '42', ownerUserId: 'user_owner', actingUserId: 'user_owner', chatId: '11', turnId: randomUUID(), sessionId: 'claude-fixture', claudePid: process.pid, pid: process.pid, updatedAt: Date.now(), live: true, markerPath, promptHash: 'b'.repeat(64) }
    writeFileSync(markerPath, JSON.stringify({ schemaVersion: 1, turnId: context.turnId, sessionId: context.sessionId, promptHash: context.promptHash, live }))
    writeFileSync(contextFile, JSON.stringify({ context, signature: createHmac('sha256', secret).update(JSON.stringify(context)).digest('hex') }))
  }
  turn(true)
  const child = spawn(process.execPath, [SHIM], { env: { ...process.env, HOAI_HOME: home, HOAI_RELAY_BACKEND_URL: origin, HOAI_RELAY_ASSISTANT_ID: '42', HOAI_RELAY_PAIRING_TOKEN: secret, HOAI_RELAY_API_KEY: '', HOAI_RELAY_PROFILE_SYNC: '1', HOAI_RELAY_CONTEXT_FILE: contextFile, HOAI_RELAY_OWNER_USER_ID: 'user_owner', HOAI_RELAY_CLIENT_PID: String(process.pid), HOAI_RELAY_PROBE_MS: String(PROBE_MS) }, stdio: ['pipe', 'pipe', 'pipe'] })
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
  t.after(async () => {
    if (child.exitCode === null) { const exited = new Promise<void>(resolve => child.once('exit', () => resolve())); child.kill(); await exited }
    server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    rmSync(home, { recursive: true, force: true })
  })
  await request('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code-fixture', version: '1' }, capabilities: {} })
  return { state, frames, request, turn, listChanged, clientTools, stderr: () => stderr }
}
const resolves = (frames: Frame[], since: number) => frames.filter(frame => frame.path.endsWith('/resolve') && frame.at >= since).length
// Calls of a tool that reached the browser (the managed /call route) since a moment.
const browserCalls = (frames: Frame[], name: string, since: number) => frames.filter(frame => frame.path.endsWith('/call') && frame.at >= since && frame.body?.message?.params?.name === name).length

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
  // Positive control in the same test: with a live turn context the same probe asks, finds the browser and says so.
  f.turn(true); const live = Date.now()
  await until(() => f.listChanged() > changedBefore, PROBE_MS * 3 + 2000)
  assert.ok(resolves(f.frames, live) >= 1)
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
  await f.clientTools()
  await f.request('tools/call', { name: 'hoai_browser_close_session', arguments: {} })
  f.state.online = false
  const status = await f.request('tools/call', { name: 'hoai_browser_status', arguments: {} })
  assert.doesNotMatch(text(status), /^browser_profile_/, 'a closed desktop app is said as not running, not as a browser state')
  assert.deepEqual(await f.clientTools(), ['hoai_browser_status'])
})

test('a client that never held the browser\'s tools gets the status tool alone while its browser is closed', async t => {
  const f = await rig(t)
  f.state.writer = 'stopped'
  assert.deepEqual(await f.clientTools(), ['hoai_browser_status'])
  assert.match(text(await f.request('tools/call', { name: 'hoai_browser_status', arguments: {} })), /^browser_profile_restart_review_required: /)
})
