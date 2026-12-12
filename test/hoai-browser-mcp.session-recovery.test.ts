import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { childClient, until } from './helpers/ask-once-rig'
import { scratchDir } from './helpers/scratch-dirs'

// The stand-alone shim speaks stdio to the client and HTTP to the loopback desktop.
type Frame = { method: string; id?: number | string; params?: { name: string; arguments: { gate_id?: string } } }
type Reply = { status: number; payload?: unknown; session?: string }
const rejected: Reply = {
  status: 400,
  payload: { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Bad request: no valid MCP session. Send an initialize request first.' } },
}
const ok = (frame: Frame, result: unknown): Reply => ({ status: 200, payload: { jsonrpc: '2.0', id: frame.id, result } })
const waitCall = { name: 'hoai_browser_wait_gate', arguments: { gate_id: 'fixture-gate' } }

async function localDesktop(t: TestContext, handle: (frame: Frame, session: string) => Reply | Promise<Reply>, initializedStatus = 202) {
  const sessions: string[] = []
  const notifications: string[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const frame: Frame = JSON.parse(body)
    const session = String(req.headers['mcp-session-id'] ?? '')
    let reply: Reply
    if (frame.method === 'initialize') {
      const next = 's' + (sessions.length + 1)
      sessions.push(next)
      reply = { ...ok(frame, {}), session: next }
    } else if (frame.method === 'notifications/initialized') {
      notifications.push(session)
      reply = { status: initializedStatus }
    } else {
      reply = await handle(frame, session)
    }
    res.writeHead(reply.status, { 'content-type': 'application/json', ...(reply.session && { 'mcp-session-id': reply.session }) })
    res.end(JSON.stringify(reply.payload))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const home = scratchDir('hoai-shim-handshake-')
  mkdirSync(join(home, '.hoai'))
  writeFileSync(join(home, '.hoai', 'agent-browser.json'), JSON.stringify({ url: `http://127.0.0.1:${address.port}/mcp`, token: 'fixture' }))
  const client = childClient(home, { HOAI_GATE_WAIT_HOLD_MS: '10000' })
  t.after(async () => {
    await client.close()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } })
  return { client, sessions, notifications }
}

test('the stand-alone shim reconnects a rejected MCP session without replaying a tool call', async t => {
  const expired = new Set<string>()
  const clicks: string[] = []
  const lists: string[] = []
  const { client, sessions } = await localDesktop(t, (frame, session) => {
    if (frame.params?.name === 'browser_click') clicks.push(session)
    if (frame.method === 'tools/list') lists.push(session)
    if (expired.has(session)) return rejected
    if (frame.method === 'tools/list') return ok(frame, { tools: [{ name: 'hoai_browser_status' }] })
    return ok(frame, { content: [{ type: 'text', text: 'desktop ready' }] })
  })
  expired.add(sessions[0])
  const lost = await client.request('tools/call', { name: 'browser_click', arguments: { element: 'Save', target: 'e1' } })
  assert.deepEqual(lost.result, { isError: true, content: [{ type: 'text', text: 'The desktop browser connection restarted. This action did not run. Check the page before trying again.' }] })
  const list = await client.request('tools/list')
  assert.ok(list.result?.tools.some((tool: { name: string }) => tool.name === 'hoai_browser_status'))
  assert.deepEqual(sessions, ['s1', 's2'])
  expired.add('s2')
  const relisted = await client.request('tools/list')
  assert.ok(relisted.result?.tools.some((tool: { name: string }) => tool.name === 'hoai_browser_status'))
  const status = await client.request('tools/call', { name: 'hoai_browser_status', arguments: {} })
  assert.deepEqual(status.result, { content: [{ type: 'text', text: 'desktop ready' }] })
  assert.deepEqual(lists, ['s2', 's2', 's3'])
  assert.deepEqual(clicks, ['s1'])
})

test('a refused initialized notification leaves no usable local session', async t => {
  let lists = 0
  const { client, notifications } = await localDesktop(t, frame => {
    if (frame.method === 'tools/list') lists++
    return ok(frame, { tools: [] })
  }, 503)
  await client.request('tools/list')
  assert.ok(notifications.length > 0)
  assert.equal(lists, 0)
})

test('a late refusal of an old wait keeps the replacement MCP session', async t => {
  let releaseWait: (() => void) | undefined
  const lists: string[] = []
  const { client, sessions } = await localDesktop(t, async (frame, session) => {
    if (frame.method === 'tools/call') {
      await new Promise<void>(resolve => { releaseWait = resolve })
      return rejected
    }
    lists.push(session)
    return session === 's1' ? rejected : ok(frame, { tools: [] })
  })
  client.send({ id: 96, method: 'tools/call', params: waitCall })
  try {
    await until(() => !!releaseWait, 'The desktop did not receive the wait')
    await client.request('tools/list')
  } finally {
    releaseWait?.()
  }
  await until(() => client.responses.some(reply => reply.id === 96), 'The old wait did not finish')
  await client.request('tools/list')
  assert.deepEqual(sessions, ['s1', 's2'])
  assert.deepEqual(lists, ['s1', 's2', 's2'])
})

test('a desktop restart during a held wait returns plain words and never replays it', async t => {
  const calls: unknown[][] = []
  const { client, sessions } = await localDesktop(t, (frame, session) => {
    if (frame.method === 'tools/list') return ok(frame, { tools: [] })
    calls.push([session, frame.params?.name, frame.params?.arguments.gate_id])
    if (calls.length === 1) return ok(frame, { isError: true, content: [{ type: 'text', text: 'gate_parked: waiting\ngateId: fixture-gate' }] })
    return rejected
  })
  const reply = await client.request('tools/call', waitCall)
  assert.deepEqual(reply.result, { isError: true, content: [{ type: 'text', text: 'The desktop browser restarted while you were waiting. Check the page for the latest status.' }] })
  await client.request('tools/list')
  assert.deepEqual(sessions, ['s1', 's2'])
  assert.deepEqual(calls, Array(2).fill(['s1', waitCall.name, waitCall.arguments.gate_id]))
})
