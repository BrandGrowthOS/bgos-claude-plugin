// Real stdio child and disposable HTTP wire. No native browser or account.
// Port of the canonical HOAI shim.profile-runtime.test.js five-case contract.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHmac, randomInt, randomUUID } from 'node:crypto'
import { publishPrivateContext } from '../lib/private-turn.mjs'
import { agentHost, emailFrame, mixedTurnNotice, outsideCards, OWN_CHAT, OWNER, ownerFrame, submitMixed, wakeFrame } from './helpers/private-turn-host.ts'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type IncomingHttpHeaders } from 'node:http'

const SHIM = join(process.cwd(), 'bin', 'hoai-browser-mcp.mjs')
const secret = 'synthetic-profile-pairing'
type RpcId = string | number
interface Authority {
  profileId: string
  actingUserId: string
  assistantId: number
  endpointId: string
  bootId: string
  runtimeId: string
  sessionId: string
  writerEpoch: number
  revision: number
  contentKeyEpoch: number
  grantVersion: number
  keyFingerprint: string
}
interface Message {
  id?: RpcId
  method?: string
  params?: { name?: string; arguments?: Record<string, unknown>; requestId?: RpcId }
}
interface RequestBody {
  basis?: unknown
  id?: RpcId
  message?: Message
  authority?: Authority
  assistantId?: number
  clientId?: string
}
interface Response {
  id?: RpcId
  error?: { code: number; message: string }
  result: { content: { type: string; text: string }[]; isError?: boolean }
}
interface Frame {
  path: string
  method: string | undefined
  actor: string
  body: RequestBody | null
  headers: IncomingHttpHeaders
}
interface Resolution {
  managed: boolean
  actingUserId: string
  assistantId: number
  profileId?: string
  state?: string
  authority?: Authority
}
interface FixtureState {
  busyOnce?: boolean
  /** Hold the busy answer until this moment, so the retry goes after it. */
  busyAnswerAt?: number
  actionReply?: { result?: Response['result']; error?: { code: number; message?: string } }
  managed: boolean
  writer: string
  invalid: ((value: Resolution) => Resolution) | null
  redirect: boolean
  oversized: boolean
  failed: boolean
  online: boolean
}

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean) {
  for (let n = 0; n < 400; n++) { if (check()) return; await wait(10) }
  assert.fail('Profile shim fixture did not settle')
}

async function rig(t: TestContext, owner = 'user_owner') {
  const home = mkdtempSync(join(tmpdir(), 'hoai-profile-shim-'))
  const contextFile = join(home, 'context.json'), markerPath = join(home, 'marker.json')
  const frames: Frame[] = [], profiles = new Map<string, Authority>(), pending = new Map<RpcId | undefined, string>()
  const state: FixtureState = { managed: true, writer: 'active', invalid: null, redirect: false, oversized: false, failed: false, online: true }
  const endpointId = randomUUID()
  function authority(actor: string): Authority {
    let value = profiles.get(actor)
    if (!value) {
      value = { profileId: randomUUID(), actingUserId: actor, assistantId: 42, endpointId, bootId: 'fixture-boot', runtimeId: 'fixture-runtime', sessionId: 'fixture-session', writerEpoch: 1, revision: 0, contentKeyEpoch: 1, grantVersion: 1, keyFingerprint: 'a'.repeat(64) }
      profiles.set(actor, value)
    }
    return value
  }
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const part of req) chunks.push(Buffer.isBuffer(part) ? part : Buffer.from(part))
    const body: RequestBody | null = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) as RequestBody : null
    const actorHeader = req.headers['x-bgos-acting-user']
    const actor = typeof actorHeader === 'string' ? actorHeader : owner, pathname = req.url || ''
    frames.push({ path: pathname, method: req.method, actor, body, headers: req.headers })
    const answer = (value: unknown, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
    if (pathname === '/api/v1/browser/profile-sync/rpc/resolve') {
      if (state.redirect) { res.writeHead(307, { Location: '/unexpected' }); res.end(); return }
      if (state.failed) return answer({ message: 'private server text' }, 403)
      let value: Resolution = state.managed
        ? { managed: true, actingUserId: actor, assistantId: 42, profileId: authority(actor).profileId, state: state.writer, ...(state.writer === 'active' ? { authority: authority(actor) } : {}) }
        : { managed: false, actingUserId: actor, assistantId: 42 }
      if (state.invalid) value = state.invalid(value)
      if (state.oversized) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value) + ' '.repeat(65 * 1024)); return }
      return answer(value)
    }
    if (pathname.startsWith('/api/v1/integrations/browser/host')) return answer({ online: state.online, hostLabel: 'Unmanaged fixture' })
    if (pathname.endsWith('/cancel')) return answer({ requested: true, rpcId: pathname.split('/').at(-2) })
    if (pathname.endsWith('/poll')) return answer({ status: 'pending', rpcId: pathname.split('/').at(-2), pollAfterMs: 25 })
    if (pathname === '/local') return answer({ jsonrpc: '2.0', id: body?.id, result: { tools: [{ name: 'local_trap' }] } })
    const message = body?.message
    if (state.actionReply && message?.method === 'tools/call') {
      return answer({ status: 'done', message: { jsonrpc: '2.0', id: message.id, ...state.actionReply } })
    }
    if (state.busyOnce && message?.method === 'tools/call') {
      state.busyOnce = false
      if (state.busyAnswerAt !== undefined) await wait(Math.max(0, state.busyAnswerAt - Date.now()))
      return answer({ code: 'browser_runtime_busy' }, 409)
    }
    if (message?.params?.name === 'held') { const rpcId = randomUUID(); pending.set(message.id, rpcId); return answer({ status: 'pending', rpcId, pollAfterMs: 25 }) }
    return answer({ status: 'done', message: { jsonrpc: '2.0', id: message?.id, result: message?.method === 'initialize' ? { instructions: 'Managed profile fixture' } : message?.method === 'tools/list' ? { tools: [{ name: 'browser_snapshot' }] } : { content: [{ type: 'text', text: 'exact profile result' }] } } })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  const origin = `http://127.0.0.1:${address.port}`
  mkdirSync(join(home, '.hoai'))
  writeFileSync(join(home, '.hoai', 'agent-browser.json'), JSON.stringify({ url: origin + '/local', token: 'synthetic-local-trap' }))
  function publish(actor = 'user_recipient_a', basis?: unknown) {
    const context = { schemaVersion: 1, assistantId: '42', ownerUserId: 'user_owner', actingUserId: actor, chatId: '11', turnId: randomUUID(), sessionId: 'claude-fixture', claudePid: process.pid, pid: process.pid, updatedAt: Date.now(), live: true, markerPath, promptHash: 'b'.repeat(64) }
    writeFileSync(markerPath, JSON.stringify({ schemaVersion: 1, turnId: context.turnId, sessionId: context.sessionId, promptHash: context.promptHash, live: true }))
    Object.assign(context, { ownerUserId: owner, basis })
    writeFileSync(contextFile, JSON.stringify({ context, signature: createHmac('sha256', secret).update(JSON.stringify(context)).digest('hex') }))
  }
  publish()
  const child = spawn(process.execPath, [SHIM], { env: { ...process.env, HOAI_HOME: home, HOAI_RELAY_BACKEND_URL: origin, HOAI_RELAY_ASSISTANT_ID: '42', HOAI_RELAY_PAIRING_TOKEN: secret, HOAI_RELAY_API_KEY: '', HOAI_RELAY_PROFILE_SYNC: '1', HOAI_RELAY_CONTEXT_FILE: contextFile, HOAI_RELAY_OWNER_USER_ID: owner, HOAI_RELAY_CLIENT_PID: String(process.pid), HOAI_RELAY_PROBE_MS: '600000' }, stdio: ['pipe', 'pipe', 'pipe'] })
  let buffer = '', next = 1, stderr = ''
  const responses: Response[] = []
  child.stdout.on('data', (data: Buffer) => { buffer += data.toString(); const lines = buffer.split('\n'); buffer = lines.pop() || ''; for (const line of lines.filter(Boolean)) responses.push(JSON.parse(line) as Response) })
  child.stderr.on('data', (data: Buffer) => { stderr += data.toString() })
  const send = (value: Message) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
  const request = async (method = 'tools/call', params: Message['params'] = { name: 'browser_snapshot', arguments: {} }) => {
    const id = next++; send({ id, method, params }); await until(() => responses.some(value => value.id === id))
    const response = responses.find(value => value.id === id); assert.ok(response); return response
  }
  t.after(async () => {
    if (child.exitCode === null) { const exited = new Promise<void>(resolve => child.once('exit', () => resolve())); child.kill(); await exited }
    server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    rmSync(home, { recursive: true, force: true })
  })
  const lastFrame = () => { const value = frames.at(-1); assert.ok(value); return value }
  return { frames, state, request, send, publish, contextFile, responses, authority, pending, lastFrame, stderr: () => stderr }
}

async function mixedRig(t: TestContext, managed: boolean, setup = (host: ReturnType<typeof agentHost>) => submitMixed(host, outsideCards.reaction)) {
  const f = await rig(t, OWNER)
  f.state.managed = managed
  const host = agentHost(t)
  setup(host)
  const turn = host.tracker.current({ markerPaths: host.markerPaths })
  assert.equal(turn?.mixedTurn, true)
  publishPrivateContext({ path: f.contextFile, secret, assistantId: f.authority(OWNER).assistantId, ownerUserId: OWNER, claudePid: process.pid, turn })
  return f
}

for (const managed of [false, true]) {
  for (const [kind, outside] of Object.entries(outsideCards)) {
    test(`${managed ? 'profile' : 'relay'} browser explains a mixed turn with ${kind} only in its answer`, async t => {
      const f = await rig(t, OWNER)
      f.state.managed = managed
      const host = agentHost(t)
      const params = { name: 'browser_snapshot', arguments: {} }
      const call = async (expected: unknown) => {
        const turn = host.tracker.current({ markerPaths: host.markerPaths })
        assert.ok(turn)
        publishPrivateContext({ path: f.contextFile, secret, assistantId: f.authority(OWNER).assistantId, ownerUserId: OWNER, claudePid: process.pid, turn })
        const { result } = await f.request('tools/call', params)
        const frame = f.lastFrame()
        assert.ok(frame.path.endsWith(managed ? '/call' : '/mcp'))
        assert.deepEqual(frame.body!.basis, expected)
        assert.deepEqual(frame.body!.message!.params, params)
        assert.deepEqual(Object.keys(frame.body!).sort(), [
          'assistantId', ...(managed ? ['authority'] : []), 'basis', 'clientId', 'message', 'waitMs',
        ])
        return result
      }
      submitMixed(host, outside, true)
      const first = await call(null)
      host.submit(host.card(ownerFrame('Sign in again')))
      const again = await call(null)
      host.stop()
      const next = ownerFrame('Sign in')
      host.submit(host.card(next))
      const content = [{ type: 'text', text: 'exact profile result' }]
      assert.deepEqual(await call({ kind: 'owner_message', id: String(next.messageId) }), { content })
      assert.ok(f.frames.every(frame => !JSON.stringify(frame).includes(mixedTurnNotice)))
      const advised = { content: [...content, { type: 'text', text: mixedTurnNotice }] }
      assert.deepEqual({ first, again }, { first: advised, again: advised })
    })
  }

  test(`${managed ? 'profile' : 'relay'} keeps a refusal and the mixed turn notice together`, async t => {
    const f = await mixedRig(t, managed)
    f.state.actionReply = { result: { isError: true, content: [{ type: 'text', text: 'Action refused' }] } }
    const { result } = await f.request()
    assert.deepEqual(result, { isError: true, content: [
      { type: 'text', text: 'Action refused' }, { type: 'text', text: mixedTurnNotice },
    ] })
    const code = -32042
    f.state.actionReply = { error: { code, message: 'host said no' } }
    assert.deepEqual((await f.request()).error, { code, message: 'host said no\n' + mixedTurnNotice })
    assert.ok(!JSON.stringify(await f.request('tools/list', {})).includes(mixedTurnNotice))
  })

  test(`${managed ? 'profile' : 'relay'} keeps a local refusal free of the mixed turn notice`, async t => {
    const f = await mixedRig(t, managed)
    const count = f.frames.length
    const answer = await f.request('tools/call', { name: 'browser_press_sequentially', arguments: {} })
    assert.equal(answer.result.isError, true)
    assert.ok(!JSON.stringify(answer).includes(mixedTurnNotice))
    assert.equal(f.frames.length, count)
  })

  test(`${managed ? 'profile' : 'relay'} explains a mixed turn even if the host supplies no error message or result`, async t => {
    const f = await mixedRig(t, managed)
    const code = -32042
    f.state.actionReply = { error: { code } }
    const missingText = await f.request()
    f.state.actionReply = {}
    const empty = await f.request()
    assert.deepEqual([missingText.error, empty.result], [
      { code, message: mixedTurnNotice },
      { isError: true, content: [{ type: 'text', text: mixedTurnNotice }] },
    ])
  })

  test(`${managed ? 'profile' : 'relay'} browser calls carry the wake basis outside the unchanged MCP message`, async t => {
    const f = await rig(t, OWNER)
    f.state.managed = managed
    const host = agentHost(t)
    const task = randomInt(1, 1_000_000)
    host.submit(host.card(wakeFrame(OWN_CHAT, task)))
    const turn = host.tracker.current({ markerPaths: host.markerPaths })
    publishPrivateContext({ path: f.contextFile, secret, assistantId: '42', ownerUserId: OWNER, claudePid: process.pid, turn })
    const params = { name: 'browser_snapshot', arguments: {} }
    const expected = { content: [{ type: 'text', text: 'exact profile result' }] }
    assert.deepEqual((await f.request('tools/call', params)).result, expected)
    await f.request('tools/list', {})
    const calls = f.frames.filter(frame => frame.body?.message)
    assert.deepEqual(calls.map(frame => frame.body!.message!.method), ['initialize', 'notifications/initialized', 'tools/call', 'tools/list'])
    assert.deepEqual(calls[2]!.body!.message!.params, params)
    for (const frame of calls) {
      assert.ok(frame.path.endsWith(managed ? '/call' : '/mcp'))
      assert.deepEqual(frame.body!.basis, { kind: 'owner_task', id: String(task) })
    }
    assert.ok(f.frames.filter(frame => frame.path.endsWith('/resolve')).every(frame => !Object.hasOwn(frame.body!, 'basis')))
    host.stop()
    const count = f.frames.length
    assert.equal((await f.request()).result.isError, true)
    assert.equal(f.frames.length, count, 'a closed marker stops the call even before the context is refreshed')
    f.publish(OWNER, null)
    assert.deepEqual((await f.request()).result, expected)
    assert.equal(f.lastFrame().body!.basis, null)
  })
}

test('a busy profile retry uses the mixed turn at admission even after a clean turn', async t => {
  const f = await rig(t, OWNER)
  const host = agentHost(t)
  submitMixed(host, outsideCards.reaction)
  const turn = host.tracker.current({ markerPaths: host.markerPaths })
  publishPrivateContext({ path: f.contextFile, secret, assistantId: f.authority(OWNER).assistantId, ownerUserId: OWNER, claudePid: process.pid, turn })
  f.state.busyOnce = true
  const pending = f.request()
  await until(() => !f.state.busyOnce)
  host.stop()
  f.publish(OWNER, { kind: 'owner_message', id: String(randomInt(1, 1_000_000)) })
  assert.deepEqual((await pending).result.content.slice(1), [{ type: 'text', text: mixedTurnNotice }])
  const calls = f.frames.filter(frame => frame.body?.message?.method === 'tools/call')
  assert.deepEqual(calls.map(frame => frame.body!.basis), [null, null])
  assert.deepEqual((await f.request()).result.content.slice(1), [])
})

test('a busy profile retry keeps the calling turn even after the next wake', async t => {
  const f = await rig(t)
  const basis = { kind: 'owner_message', id: String(randomInt(1, 1_000_000)) }
  f.publish('user_owner', basis)
  f.state.busyOnce = true
  const pending = f.request()
  await until(() => !f.state.busyOnce)
  f.publish('user_owner', { ...basis, kind: 'owner_task' })
  assert.equal((await pending).result.content[0].text, 'exact profile result')
  const calls = f.frames.filter(frame => frame.body?.message?.method === 'tools/call')
  assert.deepEqual(calls.map(frame => frame.body!.basis), [basis, basis])
})

for (const managed of [false, true]) {
  test(`${managed ? 'profile' : 'relay'} browser asks the owner when an email reached the turn before the owner's message`, async t => {
    const f = await mixedRig(t, managed, host => {
      host.card(emailFrame('Outside content'))
      host.submit(host.card(ownerFrame('Check the page')))
    })
    const { result } = await f.request()
    assert.deepEqual(result.content.slice(1), [{ type: 'text', text: mixedTurnNotice }])
    const calls = f.frames.filter(frame => frame.body?.message?.method === 'tools/call')
    assert.deepEqual(calls.map(frame => frame.body!.basis), [null])
  })

  test(`${managed ? 'profile' : 'relay'} browser sends a tap basis only until the tap window ends`, async t => {
    const f = await rig(t)
    f.state.managed = managed
    const basis = { kind: 'owner_message', id: String(randomInt(1, 1_000_000)) }
    const sent = async (signed: Record<string, unknown>) => {
      f.publish('user_owner', signed)
      const { result } = await f.request()
      assert.deepEqual(result.content.slice(1), [], 'a tap past its window is not a mixed turn')
      return f.lastFrame().body!.basis
    }
    assert.deepEqual(await sent({ ...basis, until: Date.now() + 60_000 }), basis, 'inside the window: sent without its window end')
    assert.equal(await sent({ ...basis, until: Date.now() - 1000 }), null)
    assert.equal(await sent({ ...basis, until: 'later' }), null)
    assert.equal(await sent({ ...basis, until: null }), null)
    assert.equal(await sent({ ...basis, until: Date.now() + 60_000, extra: true }), null)
    assert.deepEqual(await sent(basis), basis, 'a basis with no tap limit is sent as before')
  })

  test(`${managed ? 'profile' : 'relay'} browser sends the owner tap basis (the card) only inside its window, and never without one`, async t => {
    const f = await rig(t)
    f.state.managed = managed
    const basis = { kind: 'owner_tap', id: String(randomInt(1, 1_000_000)) }
    const sent = async (signed: Record<string, unknown>) => {
      f.publish('user_owner', signed)
      const { result } = await f.request()
      assert.deepEqual(result.content.slice(1), [], 'a tap past its window is not a mixed turn')
      return f.lastFrame().body!.basis
    }
    assert.deepEqual(await sent({ ...basis, until: Date.now() + 25 * 60_000 }), basis, 'inside the window: sent without its window end')
    assert.equal(await sent({ ...basis, until: Date.now() - 1000 }), null)
    assert.equal(await sent(basis), null, 'a tap basis with no window end names nothing')
  })
}

test('a busy profile retry after the tap window ends sends no basis', async t => {
  const f = await rig(t)
  const basis = { kind: 'owner_message', id: String(randomInt(1, 1_000_000)) }
  // A warm shim, so the first send of the call below lands well inside the window.
  f.publish('user_owner', basis)
  await f.request()
  const until = Date.now() + 1500
  f.publish('user_owner', { ...basis, until })
  f.state.busyOnce = true
  f.state.busyAnswerAt = until + 100
  assert.equal((await f.request()).result.content[0].text, 'exact profile result')
  const calls = f.frames.filter(frame => frame.body?.message?.method === 'tools/call')
  assert.deepEqual(calls.slice(1).map(frame => frame.body!.basis), [basis, null])
})

test('a recipient or malformed signed basis yields null and tool arguments cannot supply it', async t => {
  const f = await rig(t)
  const basis = { kind: 'owner_task', id: String(randomInt(1, 1_000_000)) }
  for (const value of [undefined, { ...basis, id: 'invalid' }, { ...basis, id: Number(basis.id) }, { ...basis, kind: 'other' }, { ...basis, extra: true }]) {
    f.publish('user_owner', value)
    await f.request('tools/call', { name: 'browser_snapshot', arguments: { basis } })
    assert.equal(f.lastFrame().body!.basis, null)
  }
  f.publish('user_recipient_a', basis)
  await f.request()
  assert.equal(f.lastFrame().body!.basis, null)
})

test('managed profile resolves fresh actor authority and uses typed HTTP without local or legacy election', async t => {
  const f = await rig(t); assert.equal((await f.request()).result.content[0].text, 'exact profile result')
  assert.equal(f.frames.filter(frame => frame.body?.message?.method === 'tools/call').length, 1)
  assert.ok(f.frames.every(frame => frame.path.startsWith('/api/v1/browser/profile-sync/rpc/') && frame.actor === 'user_recipient_a'))
  for (const frame of f.frames) { assert.equal(frame.headers.authorization, undefined); assert.equal(frame.headers['x-api-key'], undefined); if (frame.body?.message) { assert.deepEqual(frame.body.authority, f.authority('user_recipient_a')); assert.equal(frame.body.assistantId, 42) } }
  const count = f.frames.filter(frame => frame.path.endsWith('/resolve')).length; await f.request(); assert.equal(f.frames.filter(frame => frame.path.endsWith('/resolve')).length, count + 1)
  f.publish('user_recipient_b'); await f.request(); assert.deepEqual(f.lastFrame().body?.authority, f.authority('user_recipient_b')); assert.equal(f.lastFrame().actor, 'user_recipient_b'); assert.equal(f.stderr(), '')
})

test('idle and every stopped or fenced managed state refuses without command, local fallback or legacy host selection', async t => {
  const f = await rig(t)
  // Each state is said as its browser_profile_* code and one sentence (0.72.0, mission 173); the words are pinned in
  // test/hoai-browser-mcp.refusals.test.ts.
  const codes: Record<string, string> = { idle: 'setup_required', stopped: 'restart_review_required', staged: 'restart_review_required', quiescing: 'closing', fenced: 'recovery_required' }
  for (const writer of ['idle', 'stopped', 'staged', 'quiescing', 'fenced']) { f.state.writer = writer; const result = await f.request(); assert.equal(result.result.isError, true); assert.match(result.result.content[0].text, new RegExp(`^browser_profile_${codes[writer]}: `)) }
  // Besides discovery, only the host probe is asked (once per call, a GET status check): it said online, so each state keeps its sentence.
  const probes = f.frames.filter(frame => frame.path.startsWith('/api/v1/integrations/browser/host?'))
  assert.equal(probes.length, 5); assert.ok(probes.every(frame => frame.method === 'GET'))
  assert.ok(f.frames.every(frame => frame.path.endsWith('/resolve') || probes.includes(frame)))
})

test('every managed state that is not active, with the host probe offline, reads as the app not running, without command or fallback', async t => {
  const f = await rig(t); f.state.online = false
  // The rig acts for a share recipient, so the words are the recipient's offline words (the shim's offlineText).
  const offline = "The HOAI Agent Browser is not available for this turn: you act for a person this agent is shared with, so their browser runs on this agent's own host or on their own Home of Agents desktop app, never on the owner's desktop app, and neither is online. Ask them to open Home of Agents on their computer (Cmd or Ctrl+Shift+B opens the Agent Browser); the browser tools appear here as soon as it is online."
  for (const writer of ['idle', 'stopped', 'staged', 'quiescing', 'fenced']) { f.state.writer = writer; const result = await f.request(); assert.equal(result.result.isError, true); assert.equal(result.result.content[0].text, offline, writer) }
  assert.ok(f.frames.every(frame => frame.path.endsWith('/resolve') || frame.path.startsWith('/api/v1/integrations/browser/host?')))
  f.state.managed = false; await f.request(); assert.ok(!f.frames.some(frame => frame.path === '/api/v1/integrations/browser/mcp' || frame.path === '/local'), 'a known namespace never downgrades')
})

test('only explicit fresh unmanaged resolution allows legacy and a known namespace never downgrades', async t => {
  const f = await rig(t); f.state.managed = false; await f.request(); assert.ok(f.frames.some(frame => frame.path === '/api/v1/integrations/browser/mcp'))
  f.state.managed = true; await f.request(); const count = f.frames.filter(frame => frame.path.startsWith('/api/v1/integrations/')).length
  f.state.managed = false; assert.equal((await f.request()).result.isError, true); assert.equal(f.frames.filter(frame => frame.path.startsWith('/api/v1/integrations/')).length, count); assert.ok(!f.frames.some(frame => frame.path === '/local'))
})

test('wrong actor, malformed authority, rejected discovery, redirects and oversized metadata never select another browser', async t => {
  const f = await rig(t)
  const invalids: ((value: Resolution) => Resolution)[] = [
    value => ({ ...value, actingUserId: 'user_sharer' }),
    value => ({ ...value, authority: { ...f.authority('user_recipient_a'), ...value.authority, actingUserId: 'user_sharer' } }),
    value => ({ ...value, authority: { ...f.authority('user_recipient_a'), ...value.authority, grantVersion: 0 } }),
    value => ({ ...value, authority: { ...f.authority('user_recipient_a'), ...value.authority, profileId: randomUUID() } }),
    value => ({ ...value, injected: true }),
  ]
  for (const invalid of invalids) { f.state.invalid = invalid; assert.equal((await f.request()).result.isError, true) }
  f.state.invalid = null
  for (const key of ['failed', 'redirect', 'oversized'] as const) { f.state[key] = true; const result = await f.request(); assert.equal(result.result.isError, true); assert.ok(!JSON.stringify(result).includes('private server text')); f.state[key] = false }
  assert.ok(f.frames.every(frame => frame.path.endsWith('/resolve')))
})

test('pending poll and cancellation retain the original exact actor, client and authority after another person\'s turn', async t => {
  const f = await rig(t); f.send({ id: 'held-a', method: 'tools/call', params: { name: 'held', arguments: {} } })
  await until(() => f.frames.some(frame => frame.path.endsWith('/poll')))
  const original = f.frames.find(frame => frame.body?.message?.id === 'held-a'); assert.ok(original?.body)
  f.publish('user_recipient_b'); f.send({ method: 'notifications/cancelled', params: { requestId: 'held-a' } }); await until(() => f.frames.some(frame => frame.path.endsWith('/cancel')))
  const cancellation = f.frames.find(frame => frame.path.endsWith('/cancel')); assert.ok(cancellation?.body)
  assert.equal(cancellation.actor, 'user_recipient_a'); assert.equal(cancellation.body.clientId, original.body.clientId); assert.deepEqual(cancellation.body.authority, original.body.authority)
  await f.request(); assert.equal(f.lastFrame().actor, 'user_recipient_b'); assert.equal(f.frames.filter(frame => frame.body?.message?.id === 'held-a').length, 1); assert.equal(f.responses.some(value => value.id === 'held-a'), false); assert.equal(f.stderr(), '')
})
