import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { buildRpcClient } from '../lib/watcher-core.mjs'
import { nodeFs } from '../lib/watcher-bundle.mjs'
import { transcriptPathFor, runKeepAliveSweep } from '../lib/watcher-keepalive.mjs'

const claude = 'claude-code'
const codex = 'codex'
const id = 31
const route = 'fixture-route'
const pin = 'dddddddd-0000-4000-8000-000000000031'
const other = (engine: string) => engine === claude ? codex : claude
const read = (path: string) => readFileSync(path, 'utf8')
function folderContents(root: string): Record<string, unknown> {
  return Object.fromEntries(readdirSync(root, { withFileTypes: true }).map(e => {
    const path = join(root, e.name)
    return [e.name, e.isDirectory() ? folderContents(path) : readFileSync(path).toString('base64')]
  }))
}
const put = (path: string, value: string | object) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
}

async function rig(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'swap-agent-'))
  const cwd = join(home, 'workspace')
  const stateDir = join(home, '.bgos-agent', String(id))
  const codexHome = join(home, '.codex-bgos', 'agents', String(id))
  const sessions = join(home, '.claude')
  const row = { assistantId: String(id), cwd, stateDir, sessionId: pin, pluginStateDir: stateDir,
    credentialsPath: join(home, '.bgos-agent', 'credentials-31.json'), recipe: { claudeConfigDir: sessions } }
  const transcript = transcriptPathFor({ configDir: sessions, cwd, sessionId: pin })
  const events: string[] = []
  const posts: any[] = []
  const requests: string[] = []
  const log: string[] = []
  const children = new Map<string, ChildProcess>()
  async function stop(engine: string) {
    const child = children.get(engine)
    if (!child) return
    const exited = once(child, 'exit')
    child.kill()
    await exited
    children.delete(engine)
  }
  const mode = { off: false, refuse: false, failStart: false, failClaude: false, busy: false, queue: false, dropAnswer: false, failReport: false }
  let swapId = randomUUID(), from = claude, state = 'idle'
  const queued = randomUUID()
  const keys = new Map([['fixture-claude-pair', claude], ['fixture-codex-pair', codex]])
  const server = createServer(async (req, res) => {
    const engine = keys.get(String(req.headers['x-bgos-pairing']))
    const path = req.url?.replace('/api/v1/integrations/engine-swaps/', '')
    requests.push(String(path))
    const send = (value: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (!engine || mode.off) return send({}, mode.off ? 404 : 403)
    if (req.method === 'GET' && req.url === '/api/v1/integrations/me') {
      const bound = ['starting', 'waiting_for_answer', 'done'].includes(state) ? other(from) : from
      return send({ pairing_id: engine === claude ? 1 : 2, user_id: 'fixture',
        assistants: engine === bound ? [{ assistant_id: id, agent_route: route }] : [] })
    }
    const base = { assistantId: id, swapId }
    if (req.method === 'GET' && path === 'work') {
      const work: any[] = []
      if (state === 'handing_over' && engine === from) work.push({ ...base, op: 'handover', to: other(from) })
      if (state === 'starting' || state === 'waiting_for_answer')
        work.push(engine === from ? { ...base, op: 'stop' } : { ...base, op: 'start', agentRoute: route, note: posts.find(p => p.swapId === swapId && p.op === 'handover')?.body.note })
      if (state === 'not_done' && !mode.refuse)
        work.push(engine === from ? { ...base, op: 'start', back: true, agentRoute: route, note: null } : { ...base, op: 'stop' })
      if (mode.queue && engine === from) work.push({ ...base, swapId: queued, op: 'handover', to: other(from) })
      return send(work)
    }
    if (req.method !== 'POST' || !path?.startsWith(swapId + '/')) return send({}, 404)
    const op = path.split('/')[1]
    if (mode.failReport && op === 'failed') return send({}, 503)
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = raw ? JSON.parse(raw) : null
    if (op === 'handover') {
      const dir = engine === codex ? codexHome : stateDir
      assert.deepEqual(Object.keys(body), ['note'])
      assert.deepEqual(Object.keys(body.note).sort(), ['asked', 'done', 'files', 'open'])
      for (const key of ['asked', 'done', 'open']) assert.ok(typeof body.note[key] === 'string' && body.note[key].length <= 8000)
      assert.ok(body.note.files.length <= 200 && body.note.files.every((f: string) => typeof f === 'string' && f.length <= 500))
      assert.deepEqual(JSON.parse(read(join(dir, 'engine-swap-handover.json'))), { swapId, note: body.note })
    }
    if (op === 'handover' && state === 'handing_over' && engine === from && body?.note)
      state = mode.refuse ? 'not_done' : 'starting'
    else if (op === 'started' && state === 'starting' && engine !== from) state = 'waiting_for_answer'
    else if (op === 'answer' && state === 'waiting_for_answer' && engine !== from) state = 'done'
    else if (op === 'failed' && ['starting', 'waiting_for_answer'].includes(state) && engine !== from) state = 'not_done'
    else return send({}, 409)
    events.push(op)
    posts.push({ swapId, op, engine, body })
    if (op === 'answer' && mode.dropAnswer) { req.socket.destroy(); return }
    send({ id: swapId, assistantId: id, from, to: other(from), state,
      step: state === 'starting' ? 2 : state === 'waiting_for_answer' ? 3 : state === 'done' ? 4 : 1,
      ...(op === 'failed' ? { reason: 'failed', returned: 'done', step: 2 } : {}),
      ...(mode.refuse && op === 'handover' ? { reason: 'mid_turn' } : {}),
      lost: from === claude ? ['vault_tools'] : [], createdAt: new Date().toISOString() })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const backendUrl = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  put(row.credentialsPath, { assistantId: id, backendUrl, pairingToken: 'fixture-claude-pair', pairingId: 1, userId: 'fixture' })
  const codexWorkspace = join(codexHome, 'workspace')
  mkdirSync(codexWorkspace, { recursive: true })
  put(join(codexHome, 'agent.json'), { assistantId: id, name: 'Fixture', baseUrl: backendUrl, workdir: codexWorkspace, route })
  put(join(codexHome, 'secrets', 'bgos.json'), { baseUrl: backendUrl, pairingToken: 'fixture-codex-pair', pairingId: 2, userId: 'fixture' })
  put(join(cwd, '.bgos-agent-id'), String(id))
  put(join(stateDir, 'session-id'), pin)
  put(join(cwd, 'CLAUDE.md'), 'Use small patches.\n')
  put(join(cwd, 'AGENTS.md'), 'Keep my instructions.\n')
  put(join(cwd, '.claude', 'skills', 'review', 'SKILL.md'), 'Review the tests.')
  put(transcript, [
    { type: 'user', message: { content: 'Build the fixture.' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Built the parser.' }, { type: 'tool_use', name: 'Edit', input: { file_path: join(cwd, 'parser.ts') } }, { type: 'tool_use', name: 'TodoWrite', input: { todos: [{ content: 'Check the fixture.', status: 'pending' }] } }] } },
  ].map(r => JSON.stringify(r)).join('\n'))
  put(join(dirname(transcript), 'memory', 'MEMORY.md'), 'The fixture uses cents.')
  put(join(stateDir, 'agent-state.json'), { assistantId: String(id), sessionId: pin, swapMemoryDir: join(dirname(transcript), 'memory') })
  async function start(engine: string) {
    assert.equal(children.size, 0, 'only one agent process')
    const script = join(import.meta.dirname, 'fixtures', 'engine-swap-process.mjs')
    const child = spawn(process.execPath, [script, engine, engine === codex ? codexHome : stateDir, String(id)],
      { cwd: engine === codex ? JSON.parse(read(join(codexHome, 'agent.json'))).workdir : cwd,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
    children.set(engine, child)
    assert.equal((await once(child, 'message'))[0], cwd)
  }
  await start(claude)
  t.after(async () => {
    for (const engine of children.keys()) await stop(engine)
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(home, { recursive: true, force: true })
  })
  const services = {
    running: async (engine: string) => children.has(engine),
    idle: async () => !mode.busy,
    stop: async (engine: string) => { events.push('stop ' + engine); await stop(engine) },
    start: async (engine: string) => {
      events.push('start ' + engine)
      if ((mode.failStart && engine === codex) || (mode.failClaude && engine === claude)) throw Error('test start failure')
      await start(engine)
    },
  }
  const ctx = {
    home, env: { AGENT_ENGINE_SWAP: 'true' }, credentials: { backendUrl }, fs: nodeFs(), now: Date.now,
    platform: 'darwin', pluginRootOverride: dirname(import.meta.dirname), log: (s: string) => log.push(s),
    swapClient: (token: string) => buildRpcClient({ backendUrl, token, fetch }),
    engineServices: () => services,
  }
  async function tick() {
    const { runEngineSwaps } = await import('../lib/watcher-engine-swap.mjs')
    return runEngineSwaps(ctx, [row])
  }
  function tap(engine = claude) { from = engine; swapId = randomUUID(); state = 'handing_over'; return swapId }
  async function receipt(engine: string, staleId?: string) {
    if (staleId) {
      put(join(engine === codex ? codexHome : stateDir, 'engine-swap-answer.json'), { assistantId: id, swapId: staleId, engine })
      return
    }
    const child = children.get(engine)!
    const answer = once(child, 'message')
    child.send('answer')
    assert.match(String((await answer)[0]), /^Read the handover and answered: /)
  }
  function codexHistory() {
    const thread = randomUUID()
    put(join(codexHome, 'threads.json'), { '91': thread })
    put(join(home, '.codex', 'sessions', '2026', '01', '01', 'rollout-fixture-' + thread + '.jsonl'), [
      { type: 'event_msg', payload: { type: 'user_message', message: 'Finish the fixture.' } },
      { type: 'event_msg', payload: { type: 'agent_message', message: 'The fixture passes.' } },
    ].map(x => JSON.stringify(x)).join('\n'))
  }
  return { ctx, row, home, cwd, codexHome, stateDir, mode, events, posts, requests, children, tap, receipt, tick,
    codexHistory, releaseQueued: () => { mode.queue = false; swapId = queued; state = 'handing_over'; return queued },
    undo: () => { state = 'not_done' }, state: () => state }
}

test('A. The ordinary keep-alive tick makes zero swap requests off and polls when enabled', async t => {
  const r = await rig(t)
  const sweep = { ...r.ctx, fetchKeepAlive: async () => ({ ok: true, status: 200, json: { enabled: false, assistantIds: [] } }),
    execSync: () => ({ code: 1, stdout: '' }), exec: async () => ({ code: 1, stdout: '' }), pidAlive: () => false }
  for (const flag of ['', '1', 'false', 'yes']) {
    sweep.env.AGENT_ENGINE_SWAP = flag
    await runKeepAliveSweep(sweep as any)
  }
  assert.equal(r.requests.length, 0)
  r.mode.off = true
  sweep.env.AGENT_ENGINE_SWAP = ' TRUE '
  await runKeepAliveSweep(sweep as any)
  assert.ok(r.requests.includes('work'))
  assert.deepEqual(r.events, [])
})

test('B and C. Swap there and back with the two side pairings, the real workspace and the pinned session', async t => {
  const r = await rig(t)
  const forward = r.tap()
  const original = folderContents(r.cwd)
  const codexSettings = JSON.parse(read(join(r.codexHome, 'agent.json')))
  await r.tick()
  assert.equal(r.state(), 'waiting_for_answer')
  assert.deepEqual(r.events, ['handover', 'stop claude-code', 'start codex', 'started'])
  const note = r.posts[0].body.note
  assert.match(note.asked, /Build the fixture/)
  assert.match(note.done, /Built the parser/)
  assert.match(note.open, /Check the fixture/)
  assert.match(JSON.stringify(note), /fixture uses cents/)
  assert.deepEqual(note.files, ['parser.ts'])
  assert.match(read(join(r.cwd, 'AGENTS.md')), /Use small patches/)
  assert.equal(read(join(r.cwd, '.agents', 'skills', 'review', 'SKILL.md')), 'Review the tests.')
  await r.receipt(codex, randomUUID())
  await r.tick()
  assert.equal(r.state(), 'waiting_for_answer')
  await r.receipt(codex)
  await r.tick()
  assert.equal(r.state(), 'done')
  // A native rollout of the thread this agent's Codex connector mapped.
  r.codexHistory()
  const reverse = r.tap(codex)
  await r.tick()
  assert.equal(r.state(), 'waiting_for_answer')
  assert.match(JSON.stringify(r.posts.find(p => p.swapId === reverse && p.op === 'handover').body.note), /fixture passes/)
  assert.equal(read(join(r.stateDir, 'session-id')), pin)
  await r.receipt(claude)
  await r.tick()
  assert.equal(r.state(), 'done')
  assert.deepEqual([...r.children.keys()], [claude])
  assert.equal(read(join(r.cwd, 'AGENTS.md')), 'Keep my instructions.\n')
  assert.equal(read(join(r.cwd, 'CLAUDE.md')), 'Use small patches.\n')
  assert.equal(existsSync(join(r.cwd, '.agents')), false)
  assert.deepEqual(folderContents(r.cwd), original)
  assert.deepEqual(JSON.parse(read(join(r.codexHome, 'agent.json'))), codexSettings)
  assert.deepEqual(r.posts.map(p => [p.swapId === forward ? 'there' : 'back', p.op, p.engine]), [
    ['there', 'handover', claude], ['there', 'started', codex], ['there', 'answer', codex],
    ['back', 'handover', codex], ['back', 'started', claude], ['back', 'answer', claude],
  ])
  if (process.env.SWAP_FIXTURE_EVIDENCE === 'true') console.log(JSON.stringify({ posts: r.posts, processes: r.events, folderRestored: true }))
})

test('B. A refused handover leaves Claude running. A failed start reports and restores it once', async t => {
  const r = await rig(t)
  r.mode.refuse = true
  r.tap()
  await r.tick()
  assert.deepEqual(r.events, ['handover'])
  r.mode.refuse = false
  r.mode.failStart = true
  r.tap()
  await r.tick()
  await r.tick()
  assert.deepEqual([...r.children.keys()], [claude])
  assert.equal(r.events.filter(x => x === 'start claude-code').length, 1)
  assert.equal(r.posts.at(-1).op, 'failed')
  assert.equal(r.posts.at(-1).engine, codex)
  assert.match(r.posts.at(-1).body.reason, /start/i)
  assert.equal(read(join(r.cwd, 'AGENTS.md')), 'Keep my instructions.\n')
})

test('D. Overlapping ticks, a competing item and repeated return work never duplicate a process', async t => {
  const r = await rig(t)
  r.tap()
  r.mode.queue = true
  await Promise.all([r.tick(), r.tick()])
  await r.tick()
  assert.deepEqual(r.events, ['handover', 'stop claude-code', 'start codex', 'started'])
  r.undo()
  await r.tick()
  await r.tick()
  assert.deepEqual(r.events.slice(4), ['stop codex', 'start claude-code'])
  assert.equal(r.posts.filter(x => x.op === 'answer').length, 0)
  const next = r.releaseQueued()
  await r.tick()
  assert.equal(r.state(), 'waiting_for_answer')
  assert.equal(r.posts.at(-1).swapId, next)
})

test('Claude acknowledges a delivered reply only from the newly launched pinned session', async t => {
  const r = await rig(t)
  const { claudeSwapAnswer } = await import('../lib/engine-swap-answer.mjs')
  const marker = { assistantId: id, engine: claude, swapId: randomUUID(), sessionId: pin }
  put(join(r.stateDir, 'engine-swap-pending.json'), marker)
  const receipt = join(r.stateDir, 'engine-swap-answer.json')
  const record = claudeSwapAnswer(r.stateDir, id)
  record(randomUUID())
  assert.equal(existsSync(receipt), false)
  record(pin)
  assert.deepEqual(JSON.parse(read(receipt)), { assistantId: id, engine: claude, swapId: marker.swapId })
  rmSync(receipt)
  put(join(r.stateDir, 'engine-swap-pending.json'), { ...marker, swapId: randomUUID() })
  record(pin)
  assert.equal(existsSync(receipt), false)
})

test('A busy agent waits. Losing the accepted answer response never starts either engine again', async t => {
  const r = await rig(t)
  r.tap()
  r.mode.busy = true
  await r.tick()
  assert.deepEqual(r.events, [])
  r.mode.busy = false
  await r.tick()
  await r.receipt(codex)
  r.mode.dropAnswer = true
  await r.tick()
  await r.tick()
  assert.equal(r.state(), 'done')
  assert.deepEqual(r.events, ['handover', 'stop claude-code', 'start codex', 'started', 'answer'])
})

test('A failed report is retried after the source and original instructions have been restored', async t => {
  const r = await rig(t)
  r.tap()
  r.mode.failStart = r.mode.failReport = true
  await r.tick()
  assert.deepEqual([...r.children.keys()], [claude])
  assert.equal(read(join(r.cwd, 'AGENTS.md')), 'Keep my instructions.\n')
  r.mode.failReport = false
  await r.tick()
  assert.equal(r.state(), 'not_done')
  assert.equal(r.events.filter(e => e === 'start claude-code').length, 1)
})

test('An unprepared agent stays under ordinary supervision and a confirmed binding supersedes old local state', async t => {
  const r = await rig(t)
  put(join(r.stateDir, 'engine-swap.json'), { engine: codex, settled: [], edits: [], swap: null })
  assert.equal((await r.tick()).size, 0)
  rmSync(join(r.stateDir, 'engine-swap.json'))
  put(join(r.codexHome, 'agent.json'), '{')
  assert.equal((await r.tick()).size, 0)
})

test('Project instructions are optional and a failed turn restores their initial absence', async t => {
  const r = await rig(t)
  rmSync(join(r.cwd, 'CLAUDE.md'))
  rmSync(join(r.cwd, 'AGENTS.md'))
  const original = folderContents(r.cwd)
  r.tap()
  await r.tick()
  assert.equal(r.state(), 'waiting_for_answer')
  assert.match(read(join(r.cwd, 'AGENTS.md')), /prior work context/)
  r.undo()
  await r.tick()
  assert.deepEqual(folderContents(r.cwd), original)
})

test('The pairing advertises engine_swap only when enabled', async () => {
  const { declaredCapabilities } = await import('../lib/declared-capabilities.ts')
  const common = { canInjectGoal: false, floorHook: false }
  const before = process.env.AGENT_ENGINE_SWAP
  try {
    for (const flag of ['', 'false', 'true']) {
      process.env.AGENT_ENGINE_SWAP = flag
      for (const authMode of ['pairing', 'apikey'] as const) {
        assert.equal(declaredCapabilities({ ...common, authMode }).includes('engine_swap'), flag === 'true' && authMode === 'pairing')
      }
    }
  } finally {
    if (before === undefined) delete process.env.AGENT_ENGINE_SWAP
    else process.env.AGENT_ENGINE_SWAP = before
  }
})

test('A failed reverse start returns to the same Codex folder and conversation', async t => {
  const r = await rig(t)
  r.tap()
  await r.tick()
  await r.receipt(codex)
  await r.tick()
  r.codexHistory()
  const codexWorkspace = folderContents(r.cwd)
  const threads = read(join(r.codexHome, 'threads.json'))
  r.tap(codex)
  r.mode.failClaude = true
  await r.tick()
  await r.tick()
  assert.equal(r.state(), 'not_done')
  assert.deepEqual([...r.children.keys()], [codex])
  assert.deepEqual(folderContents(r.cwd), codexWorkspace)
  assert.equal(read(join(r.codexHome, 'threads.json')), threads)
  assert.equal(r.posts.at(-1).engine, claude)
  assert.equal(r.posts.at(-1).op, 'failed')
})

test('The process adapter addresses the installed service for this home and verifies the new pairing heartbeat', async t => {
  const r = await rig(t)
  const { engineServices } = await import('../lib/engine-swap-process.mjs')
  const { createHash } = await import('node:crypto')
  const label = 'ai.hoai.codex.' + createHash('sha256').update(r.codexHome).digest('hex').slice(0, 16)
  const cli = join(r.codexHome, 'runtime', 'node_modules', 'codex-channel-bgos', 'dist', 'cli.js')
  put(cli, '// fixture executable location')
  const commands: string[][] = []
  const pid = r.children.get(claude)!.pid!
  let live = false, pairing = 2
  const ctx = { ...r.ctx, uid: 501, nodePath: process.execPath, sleep: async () => {}, pidAlive: (n: number) => live && n === pid,
    exec: async (file: string, args: string[]) => {
      commands.push([file, ...args])
      live = file === 'launchctl'
      if (live) put(join(r.codexHome, 'bgos_heartbeat.json'), { pid, pairingId: pairing, wsConnected: true, ts: new Date().toISOString() })
      return { code: 0 }
    },
  }
  const service = engineServices(ctx, r.row, { codexHome: r.codexHome, codexPairingId: 2 })
  await service.start(codex)
  assert.equal(service.ready(codex), true)
  await service.stop(codex)
  assert.deepEqual(commands, [
    ['launchctl', 'bootstrap', 'gui/501', join(r.home, 'Library', 'LaunchAgents', label + '.plist')],
    [process.execPath, cli, 'pause-service', '--home', r.codexHome],
  ])
  pairing = 19
  await assert.rejects(service.start(codex), /confirm/)
  assert.equal(live, false)
})
