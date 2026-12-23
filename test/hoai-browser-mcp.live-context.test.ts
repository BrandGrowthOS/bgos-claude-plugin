/**
 * After a session restart the agent's browser tools appear as the turn goes live, not when a later 20 s probe happens
 * to land inside a turn (board row 94c6a3fb, first carried by plugin PR #276).
 *
 * THE DEFECT. A managed shim (HOAI_RELAY_CONTEXT_FILE set) refuses a turn context whose live is not true, and a
 * refused context is offline mode: tools/list serves hoai_browser_status alone. A restarted session's shim starts
 * between turns, so its initialize and first tools/list meet a context that is not live. The tools came back only when
 * the 20 s host probe (RELAY_PROBE_MS) happened to land inside a live turn, and notifications/tools/list_changed fired
 * only on that mode change. Measured in the field: app connected at 3.15 s, list_changed at 60.24 s.
 *
 * THE FIX. While its client holds no browser tools the shim reads its context file every second (a local read, no
 * request) and looks once as each verified turn starts, so list_changed follows the live turn. That came with the BGOS
 * shim in plugin 0.92.76. Plugin PR #455 had fixed the same defect with a watch of its own, in which a refused context
 * also armed a new look; that part came in 0.92.83, so a turn refused for a while and then verified again is looked at
 * again. The case for it is new; the other five are the PR's. All run the plain relay route (no
 * HOAI_RELAY_PROFILE_SYNC) with the probe and the watch at their defaults, which the rig of
 * test/hoai-browser-mcp.open-after-restart.test.ts does not.
 *
 * These cases hold: the browser tools are offered within a few seconds of the turn going live with the probe at its
 * default, also on the turn after one that met a closed app or an app that quit mid session; a turn that goes live on
 * a host with no browser (no desktop app online) still lists hoai_browser_status alone and costs one host probe; a
 * context that is not live never reaches the backend; and a turn that ends still refuses the next call.
 *
 * Real shim process, disposable HTTP backend, no browser, no account.
 * Run with: node --import tsx --test test/hoai-browser-mcp.live-context.test.ts
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SHIM = join(process.cwd(), 'bin', 'hoai-browser-mcp.mjs')
const SECRET = 'live-context-fixture-pairing'
const OWNER = 'user_owner'
// Well under the 20 s probe, so only a shim that follows the turn itself passes.
const LIMIT_MS = 5_000

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

interface Frame { method: string, url: string, at: number, rpc: string | null }
interface Message { id?: number | string, method?: string, result?: any, error?: any }

async function rig(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'hoai-live-context-'))
  mkdirSync(join(home, '.hoai'))
  const contextFile = join(home, 'context.json')
  const markerFile = join(home, 'marker.json')
  const state = { hostOnline: false }
  const seen: Frame[] = []
  const server = createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    const body = text ? JSON.parse(text) : null
    const msg = body?.message
    seen.push({ method: req.method ?? '', url: req.url ?? '', at: Date.now(), rpc: msg?.method ?? null })
    const answer = (status: number, value: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
    if (req.url?.startsWith('/api/v1/integrations/browser/host')) return answer(200, { online: state.hostOnline, hostLabel: 'Synthetic desktop' })
    if (!state.hostOnline) return answer(409, { code: 'host_offline' })
    const result = msg?.method === 'initialize' ? { instructions: 'Relay fixture' }
      : msg?.method === 'tools/list' ? { tools: [{ name: 'browser_snapshot', inputSchema: { type: 'object' } }] }
        : { content: [{ type: 'text', text: 'Synthetic result' }] }
    return answer(201, { status: 'done', message: msg?.id === undefined ? {} : { jsonrpc: '2.0', id: msg.id, result } })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port

  let turn = 0
  // The daemon's signed turn context. live: false is what a restarted session meets before its first turn.
  // sameTurn writes the current turn again; ageMs makes that context old, and past 60 s the shim refuses it.
  function publish(live: boolean, { sameTurn = false, ageMs = 0 } = {}) {
    const turnId = `turn-${sameTurn ? turn : ++turn}`
    const context = { schemaVersion: 1, assistantId: '42', ownerUserId: OWNER, actingUserId: OWNER, chatId: '11', turnId, sessionId: 'claude-session', claudePid: process.pid, pid: process.pid, updatedAt: Date.now() - ageMs, live, markerPath: markerFile, promptHash: 'a'.repeat(64) }
    writeFileSync(markerFile, JSON.stringify({ schemaVersion: 1, turnId, sessionId: context.sessionId, promptHash: context.promptHash, live }))
    writeFileSync(contextFile, JSON.stringify({ context, signature: createHmac('sha256', SECRET).update(JSON.stringify(context)).digest('hex') }))
  }
  publish(false)

  const env: NodeJS.ProcessEnv = { ...process.env, HOAI_HOME: home, HOAI_RELAY_BACKEND_URL: `http://127.0.0.1:${port}`, HOAI_RELAY_ASSISTANT_ID: '42', HOAI_RELAY_PAIRING_TOKEN: SECRET, HOAI_RELAY_CONTEXT_FILE: contextFile, HOAI_RELAY_OWNER_USER_ID: OWNER, HOAI_RELAY_CLIENT_PID: String(process.pid) }
  // The probe and the watch at their defaults: the gap is measured as an agent meets it.
  for (const key of ['HOAI_RELAY_API_KEY', 'HOAI_RELAY_PROBE_MS', 'HOAI_RELAY_CONTEXT_WATCH_MS', 'HOAI_RELAY_PROFILE_SYNC']) delete env[key]
  const child = spawn(process.execPath, [SHIM], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  const messages: Array<Message & { at: number }> = []
  let buffer = ''
  let stderr = ''
  child.stdout.on('data', (data) => {
    buffer += data
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines.filter(Boolean)) messages.push({ ...JSON.parse(line), at: Date.now() })
  })
  child.stderr.on('data', (data) => { stderr += data })
  t.after(async () => {
    if (child.exitCode === null) { const exit = new Promise((resolve) => child.once('exit', resolve)); child.kill(); await exit }
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    rmSync(home, { recursive: true, force: true })
  })

  let nextId = 1
  async function request(method: string, params: unknown = {}) {
    const id = nextId++
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    for (let i = 0; i < 1500 && !messages.some((m) => m.id === id); i++) await wait(10)
    const found = messages.find((m) => m.id === id)
    assert.ok(found, `no answer to ${method}`)
    return found
  }
  const initialize = () => request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: 'fixture' } })
  const listChanged = (after: number) => messages.find((m) => m.method === 'notifications/tools/list_changed' && m.at >= after)
  async function waitListChanged(after: number, limit: number) {
    let notice = listChanged(after)
    while (!notice && Date.now() - after < limit) { await wait(50); notice = listChanged(after) }
    return notice ? notice.at - after : null
  }
  const toolNames = async () => ((await request('tools/list')).result?.tools ?? []).map((tool: { name: string }) => tool.name)
  return { state, seen, publish, request, initialize, listChanged, waitListChanged, toolNames, stderr: () => stderr }
}

test('after a session restart, the browser tools are offered as the turn goes live, not on the next 20 s probe', async (t) => {
  const r = await rig(t)
  await r.initialize()
  assert.deepEqual(await r.toolNames(), ['hoai_browser_status'], 'between turns a managed shim serves the status tool alone')
  // The desktop app connects (3.15 s in the field), then the restarted session's first turn goes live.
  await wait(1_000)
  r.state.hostOnline = true
  await wait(2_000)
  r.publish(true)
  const live = Date.now()
  const gap = await r.waitListChanged(live, LIMIT_MS)
  t.diagnostic(`turn live to list_changed: ${gap === null ? `none in ${LIMIT_MS}` : gap} ms`)
  assert.ok(gap !== null, `notifications/tools/list_changed must follow the live turn within ${LIMIT_MS} ms, without waiting for the 20 s probe; none came`)
  assert.deepEqual(await r.toolNames(), ['browser_snapshot'], 'the refreshed list is the browser\'s own tools')
  assert.equal(r.stderr(), '')
})

test('a host with no browser still lists hoai_browser_status alone when the turn goes live, at the cost of one host probe at most', async (t) => {
  const r = await rig(t)
  await r.initialize()
  assert.deepEqual(await r.toolNames(), ['hoai_browser_status'])
  await wait(3_000)
  assert.equal(r.seen.length, 0, 'a context that is not live never reaches the backend')
  // The turn goes live with no desktop app online: one host probe, then quiet until the 20 s probe.
  r.publish(true)
  const live = Date.now()
  await wait(3_500)
  assert.ok(r.seen.filter((frame) => frame.url.startsWith('/api/v1/integrations/browser/host')).length <= 1, `at most one host probe: ${JSON.stringify(r.seen)}`)
  assert.equal(r.seen.filter((frame) => frame.rpc !== null).length, 0, 'no initialize is sent to a host that is offline')
  assert.equal(r.listChanged(live), undefined, 'still offline, so the list did not change')
  assert.deepEqual(await r.toolNames(), ['hoai_browser_status'], 'a host with no browser lists the status tool alone')
  assert.equal((await r.request('tools/call', { name: 'browser_snapshot', arguments: {} })).result?.isError, true, 'the offline refusal is unchanged')
  assert.equal(r.stderr(), '')
})

test('after a turn on a closed app, the next turn lists the tools as it goes live once the app is open', async (t) => {
  const r = await rig(t)
  await r.initialize()
  assert.deepEqual(await r.toolNames(), ['hoai_browser_status'])
  r.publish(true) // turn 1, desktop app closed
  await wait(2_500)
  assert.deepEqual(await r.toolNames(), ['hoai_browser_status'], 'app closed: status tool alone')
  r.publish(false) // turn 1 ends
  r.state.hostOnline = true // the owner opens the app
  await wait(2_000)
  r.publish(true) // turn 2 goes live, well inside one 20 s probe
  const live = Date.now()
  const gap = await r.waitListChanged(live, LIMIT_MS)
  t.diagnostic(`turn 2 live to list_changed: ${gap === null ? `none in ${LIMIT_MS}` : gap} ms`)
  assert.ok(gap !== null, 'turn 2 went live with the app open, but list_changed waits for the next 20 s probe')
  assert.deepEqual(await r.toolNames(), ['browser_snapshot'])
  assert.equal(r.stderr(), '')
})

test('after the app quits mid session, the next turn lists the tools as it goes live once the app is back', async (t) => {
  const r = await rig(t)
  r.state.hostOnline = true
  await r.initialize()
  r.publish(true)
  assert.notEqual(await r.waitListChanged(Date.now() - 50, LIMIT_MS), null)
  assert.deepEqual(await r.toolNames(), ['browser_snapshot'])
  r.state.hostOnline = false // the app quits mid turn
  assert.equal((await r.request('tools/call', { name: 'browser_snapshot', arguments: {} })).result?.isError, true)
  assert.deepEqual(await r.toolNames(), ['hoai_browser_status'], 'app gone: status tool alone')
  r.publish(false)
  r.state.hostOnline = true // the app is back between turns
  await wait(2_000)
  r.publish(true)
  const live = Date.now()
  const gap = await r.waitListChanged(live, LIMIT_MS)
  t.diagnostic(`next turn live to list_changed: ${gap === null ? `none in ${LIMIT_MS}` : gap} ms`)
  assert.ok(gap !== null, 'the next turn went live with the app back, but list_changed waits for the next 20 s probe')
  assert.deepEqual(await r.toolNames(), ['browser_snapshot'])
  assert.equal(r.stderr(), '')
})

test('a turn whose context is refused for a while lists the tools as the same turn is verified again', async (t) => {
  const r = await rig(t)
  await r.initialize()
  assert.deepEqual(await r.toolNames(), ['hoai_browser_status'])
  r.publish(true) // the turn goes live with the desktop app closed, and is looked at
  await wait(2_500)
  const asked = r.seen.length
  r.publish(true, { sameTurn: true, ageMs: 120_000 }) // its context is too old, as after the computer slept
  r.state.hostOnline = true // the app is open again
  await wait(2_500)
  assert.equal(r.seen.length, asked, 'a refused context never reaches the backend')
  r.publish(true, { sameTurn: true }) // the same turn, verified again
  const live = Date.now()
  const gap = await r.waitListChanged(live, LIMIT_MS)
  t.diagnostic(`same turn verified again to list_changed: ${gap === null ? `none in ${LIMIT_MS}` : gap} ms`)
  assert.ok(gap !== null, 'the same turn is verified again with the app open, but list_changed waits for the next 20 s probe')
  assert.deepEqual(await r.toolNames(), ['browser_snapshot'])
  assert.equal(r.stderr(), '')
})

test('a turn that goes live and then ends still refuses the next call', async (t) => {
  const r = await rig(t)
  r.state.hostOnline = true
  await r.initialize()
  r.publish(true)
  const live = Date.now()
  assert.notEqual(await r.waitListChanged(live, LIMIT_MS), null, 'list_changed followed the live turn')
  r.publish(false)
  const refused = await r.request('tools/call', { name: 'browser_snapshot', arguments: {} })
  assert.equal(refused.result?.isError, true)
  assert.match(refused.result.content[0].text, /current sender could not be verified/)
  assert.equal(r.stderr(), '')
})
