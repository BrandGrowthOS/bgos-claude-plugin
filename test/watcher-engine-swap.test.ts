import assert from 'node:assert/strict'
import { fork, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir, uptime } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { buildLaunchRecipe } from '../lib/agent-inventory.mjs'
import { buildKeepAliveCache } from '../lib/keepalive-plan.mjs'
import { buildWatcherHealth } from '../lib/watcher-health.mjs'
import { writeWatcherCredentials } from '../lib/watcher-service.mjs'
import { buildRpcClient } from '../lib/watcher-core.mjs'
import { nodeFs } from '../lib/watcher-bundle.mjs'
import { readKeepAliveReport, transcriptPathFor, runKeepAliveSweep } from '../lib/watcher-keepalive.mjs'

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
/** The mutable module object, to simulate one failing call. */
const nativeFs = createRequire(import.meta.url)('node:fs') as { renameSync: typeof renameSync }
/** @returns what puts the real platform and Node version back */
function pretend(changes: { platform: string; versions?: object }) {
  const real = Object.entries(changes).map(([name, value]) => {
    const own = Object.getOwnPropertyDescriptor(process, name)!
    Object.defineProperty(process, name, { ...own, value })
    return [name, own] as const
  })
  return () => { for (const [name, own] of real) Object.defineProperty(process, name, own) }
}

async function rig(t: TestContext, { pairings = { [claude]: 1, [codex]: 2 } as Record<string, number>, route = 'fixture-route' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'swap-agent-'))
  put(join(home, '.bgos-agent/watcher/keepalive-state.json'), { schemaVersion: 1, agents: {} })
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
  const generations = new Map<string, { pid: number; bootId: string }>()
  async function stop(engine: string) {
    const child = children.get(engine)
    if (!child) return
    const exited = once(child, 'exit')
    child.kill()
    await exited
    children.delete(engine)
  }
  const mode = { beforeBinding: async () => {}, ended: [] as readonly string[], endedStatus: 401, emptyWork: false, unknownId: false, noBinding: false, ready: true, off: false, refuse: false, failStart: false, failClaude: false, busy: false, queue: false, dropAnswer: false, failReport: false }
  let swapId = randomUUID(), from = claude, state = 'idle', terminalReason = 'no_answer'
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
    if (mode.ended.includes(engine)) return send({}, mode.endedStatus)
    if (req.method === 'GET' && req.url === '/api/v1/integrations/me') {
      await mode.beforeBinding()
      const bound = ['starting', 'waiting_for_answer', 'done'].includes(state) ? other(from) : from
      return send({ pairing_id: pairings[engine], user_id: 'fixture',
        assistants: !mode.noBinding && engine === bound ? [{ assistant_id: id, agent_route: route }] : [] })
    }
    const base = { assistantId: id, swapId }
    if (req.method === 'GET' && path === swapId) {
      if (mode.unknownId) return send({}, 404)
      return send({ id: swapId, assistantId: id, from, to: other(from), state, route,
        fromPairingId: pairings[from], toPairingId: pairings[other(from)],
        ...(state === 'not_done' ? { returned: 'done', reason: terminalReason } : {}) })
    }
    if (req.method === 'GET' && path === 'work') {
      if (mode.emptyWork) return send([])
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
    else if (op === 'failed' && ['starting', 'waiting_for_answer'].includes(state) && engine !== from) { state = 'not_done'; terminalReason = 'failed' }
    else if (op === 'failed' && state === 'not_done') {
      posts.push({ swapId, op, engine, body })
      return send({ message: 'not_waiting' }, 409)
    } else return send({}, 409)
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
  put(row.credentialsPath, { assistantId: id, backendUrl, pairingToken: 'fixture-claude-pair', pairingId: pairings[claude], userId: 'fixture' })
  const codexWorkspace = join(codexHome, 'workspace')
  mkdirSync(codexWorkspace, { recursive: true })
  put(join(codexHome, 'agent.json'), { assistantId: id, name: 'Fixture', baseUrl: backendUrl, workdir: codexWorkspace, route })
  put(join(codexHome, 'secrets', 'bgos.json'), { baseUrl: backendUrl, pairingToken: 'fixture-codex-pair', pairingId: pairings[codex], userId: 'fixture' })
  for (const [engine, dir] of [[claude, stateDir], [codex, codexHome]]) {
    put(join(dir, 'engine-swap-facts.json'), { assistantId: id, engine, sessionId: pin,
      taskTitle: 'Fixture parser', branch: 'fixture', files: ['parser.ts'], openQuestions: ['Which cases need review?'] })
  }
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
    const [boot] = await once(child, 'message')
    assert.equal(boot.cwd, cwd)
    generations.set(engine, boot.generation)
  }
  await start(claude)
  t.after(async () => {
    for (const engine of children.keys()) await stop(engine)
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(home, { recursive: true, force: true })
  })
  const services = {
    stopUnselected: async (engine: string) => services.stop(engine),
    running: async (engine: string) => children.has(engine),
    stopped: async (engine: string) => !children.has(engine),
    ready: async () => mode.ready,
    idle: async () => !mode.busy,
    generation: async (engine: string) => generations.get(engine),
    stamp: async (engine: string) => ({ ...generations.get(engine), epoch: pin }),
    pause: async (engine: string) => {
      if (mode.busy) throw Error('Turn admitted before pause')
      await services.stop(engine)
    },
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
  function tap(engine = claude, nextId = randomUUID()) { from = engine; swapId = nextId; state = 'handing_over'; return swapId }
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
  return { ctx, row, home, cwd, log, codexHome, stateDir, mode, events, posts, requests, children, tap, receipt, tick,
    codexHistory, releaseQueued: () => { mode.queue = false; swapId = queued; state = 'handing_over'; return queued },
    legacyWaiting: () => { state = 'waiting_for_answer' },
    undo: () => { state = 'not_done'; terminalReason = 'no_answer' }, state: () => state }
}

test('A. The ordinary keep-alive tick makes zero swap requests when switched off and polls otherwise', async t => {
  const r = await rig(t)
  const tick = (env: Record<string, string>) => runKeepAliveSweep({ ...r.ctx, env,
    fetchKeepAlive: async () => ({ ok: true, status: 200, json: { enabled: false, assistantIds: [] } }),
    execSync: () => ({ code: 1, stdout: '' }), exec: async () => ({ code: 1, stdout: '' }), pidAlive: () => false } as any)
  for (const flag of ['false', ' FALSE ']) await tick({ AGENT_ENGINE_SWAP: flag })
  assert.equal(r.requests.length, 0)
  // The server's own switch is off, which is how every computer meets this release.
  r.mode.off = true
  for (const env of [{}, { AGENT_ENGINE_SWAP: '' }, { AGENT_ENGINE_SWAP: 'true' }, { AGENT_ENGINE_SWAP: ' TRUE ' }] as Record<string, string>[]) {
    const before = r.requests.length
    await tick(env)
    assert.ok(r.requests.length > before, JSON.stringify(env))
  }
  assert.deepEqual(r.events, [])
  assert.deepEqual([...r.children.keys()], [claude])
})

test('With the switch unset, an agent with no Codex side costs the server nothing', async t => {
  const r = await rig(t)
  rmSync(r.codexHome, { recursive: true })
  await runKeepAliveSweep({ ...r.ctx, env: {}, fetchKeepAlive: async () => ({ ok: true, status: 200, json: { enabled: false, assistantIds: [] } }),
    execSync: () => ({ code: 1, stdout: '' }), exec: async () => ({ code: 1, stdout: '' }), pidAlive: () => false } as any)
  assert.deepEqual(r.requests, [])
  assert.equal(existsSync(join(r.stateDir, 'engine-swap.json')), false)
})

/** One keep-alive sweep that is asked to keep this agent running. `starts` says when it tried to. */
async function keepRunning(r: Rig, changes: object = {}) {
  const starts: string[] = []
  const report = await runKeepAliveSweep({ ...keepAliveContext(r), ...changes,
    exec: async (_file: string, args: string[]) => {
      if (args.includes('--always-on')) starts.push(args[args.indexOf('--assistant') + 1]!)
      return { code: 1, stdout: '' }
    } } as any)
  return { starts, report }
}

test('A plugin folder without the move code never stops keep-alive, and an agent on Codex still waits', async t => {
  const r = await rig(t)
  publishRecipe(r)
  await r.ctx.engineServices().stop(claude)
  // The folder of an older plugin, or one a plugin update has just replaced.
  const older = { pluginRootOverride: join(r.home, 'older-plugin') }
  symlinkSync(join(dirname(import.meta.dirname), 'bin'), join(mkdirSync(older.pluginRootOverride, { recursive: true })!, 'bin'), 'dir')
  put(join(older.pluginRootOverride, 'package.json'), { version: '0.92.76' })
  assert.deepEqual((await keepRunning(r, older)).starts, [String(id)])
  assert.equal(r.log.filter(line => /move code/.test(line)).length, 1)
  await keepRunning(r, older)
  assert.equal(r.log.filter(line => /move code/.test(line)).length, 1, 'said once, not every minute')
  put(join(r.stateDir, 'engine-swap.json'), { schemaVersion: 1, engine: codex, swap: null, edits: [], settled: [] })
  const moved = await keepRunning(r, { ...older, now: () => Date.now() + 2 * 3600_000 })
  assert.deepEqual(moved.starts, [])
  assert.match(moved.report.engineSwaps?.[0]?.reason ?? '', /bound engine service/)
})

for (const flag of ['false', 'true']) {
  test('A damaged state file never switches keep-alive off, with the switch ' + flag, async t => {
    const r = await rig(t), state = join(r.home, '.bgos-agent/watcher/keepalive-state.json'), aside = state + '.damaged'
    publishRecipe(r)
    await r.ctx.engineServices().stop(claude)
    let time = Date.now()
    const look = () => keepRunning(r, { env: { AGENT_ENGINE_SWAP: flag }, now: () => time += 2 * 3600_000 })
    for (const [name, damage] of Object.entries({ empty: '', 'cut short': '{"agents":', 'zero bytes': '\0'.repeat(64), list: '[]',
      nothing: 'null', 'invalid map': '{"agents":[]}', 'unknown version': '{"schemaVersion":9,"agents":{}}' })) {
      put(state, damage)
      const { starts, report } = await look()
      assert.deepEqual(starts, [String(id)], name)
      assert.equal(report.stateError, undefined, name)
      assert.equal(JSON.parse(read(state)).agents[id].reason.startsWith('install_failed'), true, name)
      assert.equal(read(aside), damage, name + ' is kept beside the new file')
      assert.deepEqual((await look()).starts, [String(id)], name + ', the look after')
    }
    assert.equal(r.log.filter(line => /damaged/.test(line)).length, 7, 'said once for each')
    // Somebody deleted it while the Helper runs.
    rmSync(state)
    assert.deepEqual((await look()).starts, [String(id)])
    assert.equal(JSON.parse(read(state)).enabled, true)
  })
}

test('A damaged part of the state file loses only itself, and the retry charge stays', async t => {
  const r = await rig(t), state = join(r.home, '.bgos-agent/watcher/keepalive-state.json'), time = Date.now()
  publishRecipe(r)
  await r.ctx.engineServices().stop(claude)
  const charge = { state: 'installing', reason: 'installed', lastInstallAt: new Date(time).toISOString() }
  put(state, { schemaVersion: 1, agents: { [id]: charge }, watched: [] })
  const { starts, report } = await keepRunning(r, { env: { AGENT_ENGINE_SWAP: 'false' }, now: () => time + 60_000 })
  assert.deepEqual(starts, [])
  assert.equal(report.agents[0]?.reason, 'install_retry_wait')
  assert.equal(JSON.parse(read(state)).watched, undefined)
})

test('An agent whose other pairing was ended keeps running on the engine the server still names', async t => {
  const r = await rig(t)
  publishRecipe(r)
  await r.ctx.engineServices().stop(claude)
  r.mode.ended = [codex]
  const { starts, report } = await keepRunning(r)
  assert.deepEqual(starts, [String(id)])
  assert.equal(report.engineSwaps, undefined)
  assert.equal(existsSync(join(r.stateDir, 'engine-swap.json')), false)
  // The same the other way round: the server names Codex and has ended the Claude pairing.
  r.tap(codex)
  r.mode.ended = [claude]
  await r.tick()
  assert.equal(savedJournal(r).engine, codex)
  assert.deepEqual((await keepRunning(r, { now: () => Date.now() + 2 * 3600_000 })).starts, [])
})

test('Two ended pairings, or an answer that is not a refusal, name no engine', async t => {
  for (const [ended, status] of [[[claude, codex], 401], [[codex], 403], [[codex], 503]] as const) {
    const r = await rig(t)
    publishRecipe(r)
    await r.ctx.engineServices().stop(claude)
    Object.assign(r.mode, { ended, endedStatus: status })
    const { starts, report } = await keepRunning(r)
    assert.deepEqual(starts, [], ended + ' ' + status)
    assert.match(report.engineSwaps?.[0]?.reason ?? '', /interrupted discovery/)
  }
})

test('A Node that cannot make the named Linux lock moves nobody and still keeps agents running', async t => {
  const { lockEngineSwap, namedLocksWork } = await import('../lib/engine-swap-files.mjs')
  for (const version of ['18.20.8', '20.0.0', '20.7.0']) assert.equal(namedLocksWork('linux', version), false, version)
  for (const version of ['20.8.0', '20.19.4', '21.0.0', '22.12.0', '26.0.0']) assert.equal(namedLocksWork('linux', version), true, version)
  for (const platform of ['darwin', 'win32']) assert.equal(namedLocksWork(platform, '18.20.8'), true)
  const r = await rig(t)
  publishRecipe(r)
  await r.ctx.engineServices().stop(claude)
  r.tap()
  const restore = pretend({ platform: 'linux', versions: { ...process.versions, node: '20.7.0' } })
  try {
    const first = await lockEngineSwap(r.ctx, r.stateDir), second = await lockEngineSwap(r.ctx, r.stateDir)
    assert.ok(first && second, 'one shared name would make every agent wait for every other')
    first.verify()
    const { starts, report } = await keepRunning(r)
    assert.deepEqual(starts, [String(id)])
    assert.match(report.engineSwaps?.[0]?.reason ?? '', /Node 20\.8/)
    assert.equal(r.state(), 'handing_over')
    assert.deepEqual(r.posts, [])
    assert.equal(existsSync(join(r.stateDir, 'engine-swap.json')), false)
  } finally { restore() }
})

test('B and C. Swap there and back with the two side pairings, the real workspace and the pinned session', async t => {
  const r = await rig(t)
  const forward = r.tap()
  const original = folderContents(r.cwd)
  const codexSettings = JSON.parse(read(join(r.codexHome, 'agent.json')))
  await r.tick()
  assert.equal(r.state(), 'waiting_for_answer')
  assert.deepEqual(r.events, ['handover', 'stop claude-code', 'start codex', 'started'])
  const notePath = join(r.cwd, '.bgos-handover-' + forward + '.json')
  assert.equal(statSync(notePath).mode & 0o777, 0o600)
  const note = r.posts[0].body.note
  assert.equal(note.asked, 'Fixture parser')
  assert.equal(note.done, 'fixture')
  assert.equal(note.open, 'Which cases need review?')
  assert.doesNotMatch(JSON.stringify(note), /Build the fixture|Built the parser|fixture uses cents/)
  assert.deepEqual(note.files, ['parser.ts'])
  assert.match(read(join(r.cwd, 'AGENTS.md')), /Use small patches/)
  assert.equal(read(join(r.cwd, '.agents', 'skills', 'review', 'SKILL.md')), 'Review the tests.')
  await r.receipt(codex, randomUUID())
  await r.tick()
  assert.equal(r.state(), 'waiting_for_answer')
  await r.receipt(codex)
  await r.tick()
  assert.equal(r.state(), 'done')
  assert.equal(existsSync(notePath), false)
  // A native rollout of the thread this agent's Codex connector mapped.
  r.codexHistory()
  const reverse = r.tap(codex)
  await r.tick()
  assert.equal(r.state(), 'waiting_for_answer')
  assert.match(JSON.stringify(r.posts.find(p => p.swapId === reverse && p.op === 'handover').body.note), /Fixture parser/)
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

// The server's EngineSwapStatus answer, byte for byte as its spec gives it: no note
// ever, a reason only for a move that ended short, and returned only for one that
// had already changed the engine.
const serverStatus = (swapId: string, state: string) =>
  `{"id":"${swapId}","assistantId":31,"from":"claude-code","to":"codex","fromPairingId":11,"toPairingId":12,"route":"claude",${state}}`

function answerStatus(r: Rig, state: () => string, work?: unknown[], change = (json: string) => json) {
  const served: string[] = [], makeClient = r.ctx.swapClient
  let swapId = ''
  r.ctx.swapClient = token => {
    const client = makeClient(token), get = client.get
    const send = (json: any) => Promise.resolve({ ok: true, status: 200, json, text: '', error: null })
    client.get = path => {
      if (path.endsWith('/work') && work) return send(work)
      if (!swapId || !path.endsWith(swapId)) return get(path)
      served.push(state())
      return send(JSON.parse(change(serverStatus(swapId, state()))))
    }
    return client
  }
  return { served, tap: () => (swapId = r.tap()) }
}
const contract = { pairings: { [claude]: 11, [codex]: 12 }, route: 'claude' }

test('The Helper completes a move on the exact status JSON the server answers', async t => {
  const r = await rig(t, contract)
  const { served, tap } = answerStatus(r, () => `"state":"${r.state()}"`)
  tap()
  await r.tick()
  await r.receipt(codex)
  await r.tick()
  await r.tick()
  assert.equal(r.state(), 'done')
  assert.deepEqual(r.events, ['handover', 'stop claude-code', 'start codex', 'started', 'answer'])
  assert.deepEqual([...new Set(served)], ['handing_over', 'starting', 'waiting_for_answer', 'done'].map(s => `"state":"${s}"`))
  const journal = JSON.parse(read(join(r.stateDir, 'engine-swap.json')))
  assert.equal(journal.engine, codex)
  assert.equal(journal.swap, null)
})

test('A status for another agent, pairing or route starts nothing', async t => {
  for (const [from, to] of [
    ['"assistantId":31', '"assistantId":32'], ['"fromPairingId":11', '"fromPairingId":13'],
    ['"toPairingId":12', '"toPairingId":13'], ['"route":"claude"', '"route":"codex-31"'],
  ] as const) {
    const r = await rig(t, contract)
    const { served, tap } = answerStatus(r, () => `"state":"${r.state()}"`, undefined, json => json.replace(from, to))
    tap()
    await r.tick()
    await r.tick()
    assert.ok(served.length > 0, to)
    assert.deepEqual(r.events, [], to)
    assert.deepEqual([...r.children.keys()], [claude], to)
  }
})

test('A move the server ended before the engine changed leaves Claude alone, on the exact status JSON', async t => {
  for (const ended of [
    '"state":"not_done","reason":"no_handover"', '"state":"not_done","reason":"mid_turn"',
    '"state":"not_done","reason":"agent_changed"', '"state":"undone"',
  ]) {
    const r = await rig(t, contract)
    let state = '"state":"handing_over"'
    const work: unknown[] = []
    const { tap } = answerStatus(r, () => state, work)
    const swapId = tap()
    work.push({ assistantId: id, swapId, op: 'handover', to: codex })
    r.mode.busy = true
    await r.tick()
    const path = join(r.stateDir, 'engine-swap.json')
    assert.equal(JSON.parse(read(path)).swap.id, swapId, ended)
    state = ended
    work.length = 0
    r.mode.busy = false
    await r.tick()
    const journal = JSON.parse(read(path))
    assert.equal(journal.swap, null, ended)
    assert.equal(journal.engine, claude, ended)
    assert.deepEqual(journal.settled, [swapId], ended)
    assert.deepEqual(r.events, [], ended)
    assert.deepEqual([...r.children.keys()], [claude], ended)
  }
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
  const marker = { assistantId: id, engine: claude, swapId: randomUUID(), sessionId: pin, launchId: randomUUID() }
  put(join(r.stateDir, 'engine-swap-pending.json'), marker)
  const receipt = join(r.stateDir, 'engine-swap-answer.json'), generation = { pid: process.pid, bootId: randomUUID() }
  const record = claudeSwapAnswer(r.stateDir, id, generation, 1)!
  const turn = randomUUID()
  put(join(r.stateDir, 'engine-swap-turn.json'), { sessionId: pin, active: [turn], pid: process.pid, at: Date.now() })
  record.delivered(record.current(), 'Working on it')
  assert.equal(existsSync(receipt), false)
  const stop = { session_id: pin, prompt_id: turn, hook_event_name: 'Stop', last_assistant_message: 'All done' }
  record.hook(stop, Date.now())
  assert.equal(existsSync(receipt), false, 'a progress-only delivery is insufficient')
  record.delivered(record.current(), 'All done')
  record.hook({ ...stop, is_interrupt: true }, Date.now())
  assert.equal(existsSync(receipt), false)
  record.delivered(record.current(), 'All done')
  record.hook({ ...stop, session_id: randomUUID() }, Date.now())
  assert.equal(existsSync(receipt), false)
  record.hook(stop, Date.now())
  assert.deepEqual(JSON.parse(read(receipt)), { ...marker, dispatchId: marker.launchId, launchId: generation.bootId, generation, turnId: turn, completed: true })
  rmSync(receipt)
  const successor = claudeSwapAnswer(r.stateDir, id, { ...generation, bootId: randomUUID() }, 1)!
  assert.notEqual(record.launchId, successor.launchId)
  record.delivered(turn, 'All done')
  record.hook(stop, Date.now())
  assert.equal(existsSync(receipt), false)
  put(join(r.stateDir, 'engine-swap-pending.json'), { ...marker, swapId: randomUUID() })
  record.delivered(turn, 'All done')
  record.hook(stop, Date.now())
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

test('A failed launch restores the source even during a failure report outage', async t => {
  const r = await rig(t)
  const swap = r.tap()
  r.mode.failStart = r.mode.failReport = true
  await r.tick()
  const me = await r.ctx.swapClient('fixture-codex-pair').get('integrations/me')
  assert.deepEqual(me.json.assistants.map((a: any) => a.assistant_id), [id])
  assert.equal(r.state(), 'starting')
  assert.deepEqual([...r.children.keys()], [claude])
  const journal = () => JSON.parse(read(join(r.stateDir, 'engine-swap.json')))
  assert.match(journal().swap.failure, /could not start/)
  assert.match(read(join(r.cwd, 'AGENTS.md')), /prior work context/)
  await r.tick()
  assert.equal(r.requests.filter(path => path === swap + '/failed').length, 2)
  r.mode.failReport = false
  await r.tick()
  await r.tick()
  assert.equal(r.state(), 'not_done')
  assert.deepEqual(journal().settled, [swap])
  assert.equal(read(join(r.cwd, 'AGENTS.md')), 'Keep my instructions.\n')
  assert.deepEqual([...r.children.keys()], [claude])
  const attempts = r.events.filter(e => e === 'start codex').length
  assert.equal(attempts, 3, 'each sweep retries the positive binding before contacting the old swap')
  assert.equal(r.events.filter(e => e === 'start claude-code').length, attempts)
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
  assert.deepEqual([...r.children.keys()], [claude])
  await r.tick()
  assert.deepEqual(folderContents(r.cwd), original)
})

test('The pairing advertises engine_swap unless it is switched off', async () => {
  const { declaredCapabilities } = await import('../lib/declared-capabilities.ts')
  const common = { canInjectGoal: false, floorHook: false, engineSwapReady: true }
  const before = process.env.AGENT_ENGINE_SWAP
  try {
    for (const flag of [undefined, '', 'true', 'false']) {
      if (flag === undefined) delete process.env.AGENT_ENGINE_SWAP
      else process.env.AGENT_ENGINE_SWAP = flag
      for (const authMode of ['pairing', 'apikey'] as const) {
        assert.equal(declaredCapabilities({ ...common, authMode, engineSwapReady: false }).includes('engine_swap'), false)
        assert.equal(declaredCapabilities({ ...common, authMode }).includes('engine_swap'), flag !== 'false' && authMode === 'pairing')
      }
    }
  } finally {
    if (before === undefined) delete process.env.AGENT_ENGINE_SWAP
    else process.env.AGENT_ENGINE_SWAP = before
  }
})

test('A failed reverse start returns to the same Codex folder and conversation', async t => {
  const r = await rig(t)
  r.codexHistory()
  r.tap()
  await r.tick()
  await r.receipt(codex)
  await r.tick()
  r.codexHistory()
  const codexWorkspace = folderContents(r.cwd)
  const threads = read(join(r.codexHome, 'threads.json'))
  const reverse = r.tap(codex)
  r.mode.failClaude = true
  await r.tick()
  await r.tick()
  assert.equal(r.state(), 'not_done')
  assert.deepEqual([...r.children.keys()], [codex])
  assert.deepEqual(folderContents(r.cwd), codexWorkspace)
  assert.equal(read(join(r.codexHome, 'threads.json')), threads)
  assert.equal(existsSync(join(r.codexHome, 'threads-during-' + reverse + '.json')), false)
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
  const bootId = randomUUID(), swap = randomUUID()
  const ctx = { ...r.ctx, uid: 501, nodePath: process.execPath, sleep: async () => {}, pidAlive: (n: number) => live && n === pid,
    exec: async (file: string, args: string[]) => {
      if (file === 'ps') return { code: 0, stdout: pid + ' 1 501 Tue Oct  6 18:00:00 2026 fixture' }
      commands.push([file, ...args])
      live = file === 'launchctl'
      if (live) put(join(r.codexHome, 'bgos_heartbeat.json'), { pid, pairingId: pairing, wsConnected: true, ts: new Date().toISOString(),
        busy: false, swapPauseProtocol: 1, engineSwapBootId: bootId, engineSwapTurnEpoch: pin })
      return { code: 0 }
    },
  }
  const service = engineServices(ctx, r.row, { codexHome: r.codexHome, codexPairingId: 2 })
  await service.start(codex, swap)
  assert.equal(service.ready(codex), true)
  await service.pause(codex, swap)
  assert.deepEqual(commands, [
    ['launchctl', 'bootstrap', 'gui/501', join(r.home, 'Library', 'LaunchAgents', label + '.plist')],
    [process.execPath, cli, 'pause-service-if-idle', '--home', r.codexHome, '--swap-id', swap,
      '--boot-id', bootId, '--pid', String(pid), '--turn-epoch', pin],
  ])
  pairing = 19
  await assert.rejects(service.start(codex, swap), /confirm/)
  assert.equal(live, true, 'an unconfirmed process cannot be stopped on a readiness timeout')

})

test('Exact swap confirmation is required before creating a journal or posting a note', async t => {
  const r = await rig(t)
  const swap = r.tap()
  const clientFor = r.ctx.swapClient
  r.ctx.swapClient = token => {
    const client = clientFor(token), get = client.get
    client.get = async (path: string) => {
      const result = await get(path)
      if (path.endsWith('/' + swap)) result.json = { ...result.json, id: randomUUID() }
      return result
    }
    return client
  }
  await r.tick()
  assert.deepEqual(r.posts, [])
  assert.equal(existsSync(join(r.stateDir, 'engine-swap.json')), false)
})

test('Return orders cannot restore against a changed session pin', async t => {
  const r = await rig(t)
  r.tap()
  await r.tick()
  r.undo()
  put(join(r.stateDir, 'session-id'), randomUUID())
  await r.tick()
  assert.deepEqual([...r.children.keys()], [codex])
})

test('Every allowed note field is screened before writing or posting', async t => {
  const r = await rig(t)
  const path = join(r.stateDir, 'engine-swap-facts.json')
  const facts = JSON.parse(read(path))
  for (const key of ['taskTitle', 'branch', 'files', 'openQuestions']) {
    const token = 'sk-ant-' + 'a'.repeat(25)
    put(path, { ...facts, [key]: Array.isArray(facts[key]) ? [token] : token })
    r.tap()
    await r.tick()
    assert.equal(r.posts.some(p => p.op === 'handover'), false)
    assert.equal(existsSync(join(r.stateDir, 'engine-swap-handover.json')), false)
    assert.deepEqual([...r.children.keys()], [claude])
  }
})

test('A local switch-off still holds a confirmed Codex journal', async t => {
  const r = await rig(t)
  r.tap()
  await r.tick()
  await r.receipt(codex)
  await r.tick()
  r.ctx.env.AGENT_ENGINE_SWAP = 'false'
  const count = r.requests.length
  assert.ok((await r.tick()).has(r.row.assistantId))
  assert.equal(r.requests.length, count)
})

test('Old settled ids survive another completion and restart', async t => {
  const r = await rig(t)
  const ids = Array.from({ length: 160 }, () => randomUUID())
  const path = join(r.stateDir, 'engine-swap.json')
  put(path, { engine: claude, settled: ids, edits: [], swap: null })
  r.tap()
  await r.tick()
  await r.receipt(codex)
  await r.tick()
  assert.deepEqual(JSON.parse(read(path)).settled.slice(0, ids.length), ids)
  const clientFor = r.ctx.swapClient
  r.ctx.swapClient = token => {
    const client = clientFor(token), get = client.get
    client.get = async (path: string) => {
      const response = await get(path)
      if (path.endsWith('/work')) response.json = response.json.map((work: object) => ({ ...work, swapId: ids[0] }))
      return response
    }
    return client
  }
  r.tap(codex)
  await r.tick()
  assert.equal(r.requests.includes(ids[0]), false)
  assert.deepEqual([...r.children.keys()], [codex])
})

test('A receipt needs a completed turn and the running target generation', async t => {
  const r = await rig(t)
  const swapId = r.tap()
  await r.tick()
  const path = join(r.codexHome, 'engine-swap-answer.json')
  await r.receipt(codex)
  const valid = JSON.parse(read(path))
  assert.equal(valid.swapId, swapId)
  for (const wrong of [{ completed: false }, { turnId: '' }, { swapId: randomUUID() },
    { assistantId: id + 1 }, { engine: claude }, { sessionId: randomUUID() }, { launchId: randomUUID() },
    { generation: { ...valid.generation, pid: 1 } }, { generation: { ...valid.generation, bootId: randomUUID() } }]) {
    put(path, { ...valid, ...wrong })
    await r.tick()
    assert.equal(r.state(), 'waiting_for_answer')
  }
  put(path, valid)
  await r.tick()
  assert.equal(r.state(), 'done')
})

for (const target of [claude, codex]) {
  test('A service manager respawns ' + target + ' while its answer is pending', async t => {
    const r = await rig(t)
    if (target === claude) {
      r.tap(); await r.tick(); await r.receipt(codex); await r.tick()
    }
    r.tap(other(target))
    await r.tick()
    await r.receipt(target)
    const first = savedJournal(r).swap
    const services = r.ctx.engineServices()
    await services.stop(target)
    await services.start(target)
    // No Helper participated in the second launch. The old receipt is still on disk.
    const next = await services.generation(target)
    assert.ok(next)
    assert.notEqual(next.bootId, first.generation.bootId)
    await r.tick()
    assert.equal(r.state(), 'waiting_for_answer')
    const current = savedJournal(r).swap
    assert.equal(current.launchId, next.bootId)
    assert.notEqual(current.launchId, first.launchId)
    assert.equal(current.dispatchId, first.dispatchId)
    await r.receipt(target)
    if (target === codex) {
      // A connector implementing the earlier wire format echoes the dispatch
      // nonce and includes its unique boot UUID in generation.
      const path = join(r.codexHome, 'engine-swap-answer.json')
      const receipt = JSON.parse(read(path))
      receipt.launchId = receipt.dispatchId
      delete receipt.dispatchId
      put(path, receipt)
    }
    await r.tick()
    assert.equal(r.state(), 'done')
  })
}

test('Unreadable pending dispatch holds admission until its launch can be recorded', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-admission-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { captureEngineSwapLaunch } = await import('../lib/engine-swap-answer.mjs')
  const generation = { pid: process.pid, bootId: randomUUID() }
  const admit = () => captureEngineSwapLaunch(dir, claude, id, generation)
  const file = join(dir, 'engine-swap-pending.json')
  assert.equal(admit(), null)
  const marker = { swapId: randomUUID(), sessionId: pin, launchId: randomUUID(), assistantId: id, engine: claude }
  put(file, marker)
  if (process.platform === 'win32' || process.getuid?.() === 0) put(file, '{')
  else chmodSync(file, 0)
  assert.throws(admit)
  assert.equal(existsSync(join(dir, 'engine-swap-launch.json')), false)
  chmodSync(file, 0o600)
  put(file, marker)
  assert.equal(admit()?.launch.dispatchId, marker.launchId)
  assert.equal(JSON.parse(read(join(dir, 'engine-swap-launch.json'))).launchId, generation.bootId)
})

test('Claude retries dispatch admission before either delivery arm handles work', async t => {
  const ts = (await import('typescript')).default
  const { runInNewContext } = await import('node:vm')
  const { claudeSwapAnswer } = await import('../lib/engine-swap-answer.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'arm-dispatch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'engine-swap-pending.json')
  const generation = { pid: process.pid, bootId: randomUUID() }
  const marker = { swapId: randomUUID(), sessionId: pin, launchId: randomUUID(), assistantId: id, engine: claude }
  const source = read(join(import.meta.dirname, '..', 'server.ts'))
  const start = source.indexOf('const armDelivery = async (): Promise<void> => {')
  const gate = source.indexOf('if (deliveryLoopsStarted)', start)
  assert.ok(start >= 0 && gate > start)
  const program = ts.transpile(source.slice(start, gate) + 'handled(); }; armDelivery')
  let retries = 0, calls = 0
  const logs: string[] = []
  const scope = { claudeSwapAnswer, swapDir: dir, swapGeneration: generation, ASSISTANT_ID: id, DAEMON_START_MS: Date.now(),
    recordEngineAnswer: null, lockHeld: true, channelArmed: false, markFloorAttachedIfHolder() {}, stopHookIntake() {},
    resumeLockRecheck() { retries++ }, handled() { calls++ }, log: (s: string) => logs.push(s) }
  const arm = runInNewContext(program, scope) as () => Promise<void>
  put(file, '{')
  await arm()
  assert.equal(calls, 0)
  assert.equal(retries, 1)
  assert.equal(scope.lockHeld, false)
  assert.equal(scope.channelArmed, false)
  assert.match(logs.join('\n'), /admission failed/i)
  put(file, marker)
  scope.lockHeld = true
  await arm()
  assert.equal(calls, 1)
  assert.equal(JSON.parse(read(join(dir, 'engine-swap-launch.json'))).launchId, generation.bootId)
})

test('The connector guide and markdown mirror pin all eight engine swap rulings', async () => {
  const { pickCapabilities, ENGINE_SWAP_GUIDANCE } = await import('../lib/capabilities.ts')
  const guide = pickCapabilities(null, ['engine_swap']).text
  const mirror = read(join(import.meta.dirname, '..', 'README.md'))
  const served = { text: 'BGOS Channel Agent Capabilities' }
  assert.ok(pickCapabilities(served, ['engine_swap']).text.includes(ENGINE_SWAP_GUIDANCE))
  assert.equal(pickCapabilities(served, []).text, served.text)
  assert.ok(mirror.includes(ENGINE_SWAP_GUIDANCE))
  assert.match(mirror, /Legacy (?:connector|receipt) format/i)
  const rulings = [
    'Both paired connectors must declare engine_swap. AGENT_ENGINE_SWAP is on unless it is set to false, and it only says that this computer can move an agent. The server has its own switch and decides whether a move happens. Both connector guides publish these same rules.',
    'Confirm the fresh binding immediately before pausing the source. Hold turn admission through its supervisor stop. Complete the handoff under the same owner lease. If the target cannot start and both supervisors confirm a stop, restart the source before the sweep ends.',
    'The private handover uses mode 0600 and only screened task title, branch, relative file names and open questions. Missing facts yield an empty note. Delete both handover copies after use.',
    'Preserve instruction bytes and concurrent owner edits. Remove only unchanged generated content. Reserve thread archives without replacing existing files on either leg.',
    'Journal the first confirmed Codex binding under the agent lock. Keep Claude keep-alive excluded through an empty work list, a 404, a restart or switch-off. The OS releases the lock when its Helper exits. With keep-alive consent, supervise the bound engine every sweep. Report the latest wait reason on each heartbeat. Repair a missing supervisor registration using the installer for the bound engine. Only the pairing selected by the server receives this agent\'s messages. Confirm the binding again after dispatch. For an interrupted switch, recover from the fresh positive binding and local journal under the owner lease. In the first sweep with a readable binding, stop the superseded engine if present and start the selected engine if absent. Process recovery proceeds independently of a missing, failed or slow old swap status. After a service repair, a later sweep handles acknowledgements and settlement. Settlement requires the selected engine ready and the other stopped. The agent lock covers that agent\'s keep-alive, switching and recovery. A Helper that cannot take it reports the wait and leaves that agent alone, while the other agents go on. Each state publication needs its own successful read. A later read failure leaves earlier checkpoints intact and prevents further publication in that sweep. Charge every Claude and Codex installer in durable state before dispatch, including missing registration repair. Installer errors retain the charge. Refund only a proven non-start. On Darwin, retain the identity of a fresh or restored plist through dispatch and the final ownership check. On lease loss, remove only that publication. A cold checkup replans its restart against the locked retry budget. The lock follows the canonical agent path across directory replacement. Heartbeats use the latest completed sweep in this process, including when its state write fails.',
    'A no_answer timeout is terminal. Journal and retry its failure report even while the target is busy. Ignore late receipts.',
    'Verify the specific swap ID, pairings, route, workspace and pinned session. Workspace restoration and settlement require confirmed terminal authority. The source can run in standby during a failed handoff. The server binding alone determines which engine receives messages. Retain settled IDs across restarts to prevent replay.',
    'Before each switch launch or recovery restart, record a fresh launch ID durably and publish the target marker before dispatch. Accept a receipt only for the latest recorded ready generation. An older receipt is ignored. Only the server binding selects the engine. For new connectors, engine-swap-pending.json carries swapId, assistantId, engine, sessionId and launchId. Its launchId identifies the Helper dispatch. At each boot, including automatic restarts, generate a fresh bootId. Before admitting messages, durably write engine-swap-launch.json with the pending fields, dispatchId equal to the pending launchId, launchId equal to bootId, and generation containing pid and bootId. Publish engineSwapDispatchId, engineSwapLaunchId and engineSwapBootId in the heartbeat with those same values. After delivery and successful completion of the answering turn, atomically write engine-swap-answer.json with the launch record fields, turnId and completed: true. On Claude the final text of the completed prompt must match the delivered reply. An unreadable pending marker holds admission until the connector can retry. Progress alone leaves the swap waiting.',
  ]
  for (const ruling of rulings) {
    assert.ok(guide.includes(ruling), ruling)
    assert.ok(mirror.includes(ruling), ruling)
  }
})

test('A person saving instructions after the snapshot wins the rename race', async t => {
  const r = await rig(t)
  const { fileIdentity, workspaceChanges } = await import('../lib/engine-swap-workspace.mjs')
  const large = 2n ** 53n + 1n
  assert.deepEqual(fileIdentity({ dev: 1n, ino: large }), { dev: '1', ino: '9007199254740993' })
  for (const unknown of [0n, undefined, 1]) {
    assert.throws(() => fileIdentity({ dev: 1n, ino: unknown }), /identity/)
    assert.throws(() => fileIdentity({ dev: unknown, ino: 1n }), /identity/)
  }
  const j = { edits: [] as any[] }
  const path = join(r.cwd, 'AGENTS.md'), saved = Buffer.from([0xff, 0xe9])
  const files = workspaceChanges({ ...r.row, codexHome: r.codexHome }, j, () => {
    if (j.edits.at(-1)?.rel === 'AGENTS.md') writeFileSync(path, saved)
  })
  assert.throws(() => files.prepare(codex, { asked: '', done: '', files: [], open: '' }, randomUUID()))
  assert.deepEqual(readFileSync(path), saved)
})

test('A turn admitted between idle and pause cancels the forward swap', async t => {
  const r = await rig(t)
  const service = r.ctx.engineServices(), pause = service.pause
  service.pause = async engine => {
    r.mode.busy = true
    await pause(engine)
  }
  r.tap()
  await r.tick()
  assert.deepEqual([...r.children.keys()], [claude])
  assert.equal(r.events.includes('stop claude-code'), false)
  assert.equal(r.posts.at(-1)?.op, 'failed')
})

test('The admission lease spans the service stop and another prompt keeps its running turn', async t => {
  const r = await rig(t)
  const { hookSwapBoundary, serveClaudePause, withClaudePause } = await import('../lib/engine-swap-pause.mjs')
  const generation = { pid: process.pid, bootId: randomUUID() }, swapId = randomUUID()
  const prompt = { session_id: pin, cwd: r.cwd, prompt_id: randomUUID(), hook_event_name: 'UserPromptSubmit' }
  const end = { ...prompt, hook_event_name: 'Stop' }
  const hook = (event: Omit<typeof prompt, 'prompt_id'> & { prompt_id?: string }) => hookSwapBoundary(event, generation.pid, r.home, String(id))
  // The synchronous hook runs in another OS process in production. A subprocess
  // here verifies actual lock contention against the live watcher PID.
  const hookProcess = async () => {
    const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'bin', 'hoai-private-turn-hook.mjs')], {
      env: { ...process.env, HOME: r.home, AGENT_ENGINE_SWAP: 'true', HOAI_SUPERVISED_ASSISTANT_ID: String(id) },
      stdio: ['pipe', 'ignore', 'ignore'],
    })
    const exited = once(child, 'exit')
    child.stdin.end(JSON.stringify(prompt))
    return (await exited)[0]
  }
  let drained = false, stops = 0, active = true, withdraw = false
  const serve = serveClaudePause({ dir: r.stateDir, generation, bootAt: 0, session: () => pin, active: () => active,
    busy: () => false, drain: (enabled: boolean) => { drained = enabled }, alive: (pid: number) => pid === process.pid })
  const epoch = () => JSON.parse(read(join(r.stateDir, 'engine-swap-turn.json'))).epoch
  const pause = (expected = epoch()) => withClaudePause({ dir: r.stateDir, sessionId: pin, generation, swapId,
    epoch: expected, idle: async () => {
      if (withdraw) { active = false; serve() }
      return true
    },
    waitFor: async (read: () => boolean) => { serve(); assert.equal(read(), true) },
    stop: async () => { assert.equal(drained, true); assert.equal(await hookProcess(), 2); stops++ } })
  hook(prompt)
  await assert.rejects(pause(), /busy/)
  assert.equal(stops, 0)
  hook(end)
  const earlier = epoch()
  hook(prompt)
  hook(end)
  await assert.rejects(pause(earlier), /busy/)
  assert.equal(stops, 0)
  await pause()
  serve()
  assert.equal(drained, false)
  assert.equal(stops, 1)
  withdraw = true
  await assert.rejects(pause(), /lease/)
  assert.equal(stops, 1)
  assert.equal(await hookProcess(), 0)
  active = true
  withdraw = false
  hook({ ...prompt, prompt_id: '' })
  hook({ ...prompt, prompt_id: '' })
  hook({ ...end, prompt_id: '' })
  await assert.rejects(pause(), /busy/)
  assert.equal(stops, 1)
})

test('An agent that is idle since its restart is known to be idle and can be paused', async t => {
  const r = await rig(t)
  const { hookSwapBoundary, serveClaudePause, withClaudePause } = await import('../lib/engine-swap-pause.mjs')
  const generation = { pid: process.pid, bootId: randomUUID() }, bootAt = Date.now(), before = randomUUID()
  const path = join(r.stateDir, 'engine-swap-turn.json'), record = () => existsSync(path) ? JSON.parse(read(path)) : null
  const other = { sessionId: pin, pid: process.pid + 1, epoch: before }
  const agent = (over: object = {}) => serveClaudePause({ dir: r.stateDir, generation, bootAt, session: () => pin, active: () => true,
    busy: () => false, drain: () => {}, alive: (pid: number) => pid === process.pid, startedAt: () => bootAt - 2000, ...over })
  // A turn that may still run is never called idle. The connector can start again inside a running claude.
  for (const [name, prior, over] of [
    ['it is busy', null, { busy: () => true }],
    ['another connector holds the channel', null, { active: () => false }],
    ['the session is not known', null, { session: () => null }],
    ['the start of claude is not known', null, { startedAt: () => null }],
    ['claude runs for longer and nothing says what it did', null, { startedAt: () => bootAt - 3600_000 }],
    ['the last connector saw a turn start', { ...other, at: bootAt - 1000, active: ['turn'] }, {}],
    ['a prompt already wrote its record', { ...other, pid: process.pid, at: bootAt, active: ['turn'] }, {}],
  ] as const) {
    rmSync(path, { force: true })
    if (prior) put(path, prior)
    agent(over)()
    assert.deepEqual(record(), prior, name)
  }
  for (const [name, prior, over] of [
    ['no record', null, {}],
    ['a turn that the restart ended', { ...other, at: bootAt - 60_000, active: ['turn'] }, {}],
    ['a new connector in a claude whose last turn ended', { ...other, at: bootAt - 60_000, active: [] }, { startedAt: () => bootAt - 3600_000 }],
  ] as const) {
    rmSync(path, { force: true })
    if (prior) put(path, prior)
    agent(over)()
    const { sessionId, pid, active, epoch } = record() ?? {}
    assert.deepEqual([sessionId, pid, active], [pin, process.pid, []], name)
    assert.notEqual(epoch, before, name)
  }
  const serve = agent()
  let stops = 0
  const pause = () => withClaudePause({ dir: r.stateDir, sessionId: pin, generation, swapId: randomUUID(), epoch: record().epoch,
    idle: async () => true, waitFor: async (acknowledged: () => boolean) => { serve(); assert.equal(acknowledged(), true) }, stop: async () => { stops++ } })
  await pause()
  assert.equal(stops, 1)
  hookSwapBoundary({ session_id: pin, prompt_id: randomUUID(), hook_event_name: 'UserPromptSubmit' }, process.pid, r.home, String(id))
  serve()
  await assert.rejects(pause(), /busy/)
  assert.equal(stops, 1)
})

test('A move that waits for the agent says why, and stops saying it once it goes on', async t => {
  const r = await rig(t), services = r.ctx.engineServices() as any, stamp = services.stamp
  r.tap()
  services.stamp = async () => null
  await r.tick()
  assert.match(savedJournal(r).recovery, /since its last restart/)
  await r.tick()
  assert.equal(r.log.filter(line => /since its last restart/.test(line)).length, 1)
  services.stamp = stamp
  r.mode.busy = true
  await r.tick()
  assert.match(savedJournal(r).recovery, /finish its work/)
  assert.deepEqual(r.events, [])
  r.mode.busy = false
  await r.tick()
  assert.equal(r.state(), 'waiting_for_answer')
  assert.equal(savedJournal(r).recovery, undefined)
})

// With the switch on for everyone, these run on every agent's every prompt.
const promptOf =(session_id: string, prompt_id = randomUUID()) => ({ session_id, prompt_id, hook_event_name: 'UserPromptSubmit' })

test('The prompt hook keeps its turn record unless the switch is off', async t => {
  const r = await rig(t)
  const path = join(r.stateDir, 'engine-swap-turn.json')
  const run = async (flag?: string) => {
    const { AGENT_ENGINE_SWAP: _, ...env } = process.env
    const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'bin', 'hoai-private-turn-hook.mjs')], {
      env: { ...env, HOME: r.home, HOAI_SUPERVISED_ASSISTANT_ID: String(id), ...(flag === undefined ? {} : { AGENT_ENGINE_SWAP: flag }) },
      stdio: ['pipe', 'ignore', 'ignore'] })
    const exited = once(child, 'exit')
    child.stdin.end(JSON.stringify({ ...promptOf(pin), cwd: r.cwd }))
    assert.equal((await exited)[0], 0)
  }
  await run('false')
  assert.equal(existsSync(path), false)
  for (const flag of [undefined, 'true']) {
    await run(flag)
    assert.equal(JSON.parse(read(path)).sessionId, pin)
    rmSync(path)
  }
})

test('A prompt waits for another prompt that is being admitted at the same moment', async t => {
  const r = await rig(t)
  const { hookSwapBoundary } = await import('../lib/engine-swap-pause.mjs')
  const lock = join(r.stateDir, 'engine-swap-admission.lock')
  // Another live hook process of the same agent, still inside its own admission.
  const child = spawn(process.execPath, ['-e', `const fs = require('node:fs'), path = process.argv[1]
    fs.writeFileSync(path, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
    process.stdout.write('held')
    setTimeout(() => fs.unlinkSync(path), 150)`, lock], { stdio: ['ignore', 'pipe', 'inherit'] })
  const exited = once(child, 'exit')
  await once(child.stdout, 'data')
  const prompt = promptOf(pin)
  hookSwapBoundary(prompt, process.pid, r.home, String(id))
  assert.deepEqual(JSON.parse(read(join(r.stateDir, 'engine-swap-turn.json'))).active, [prompt.prompt_id])
  assert.equal(existsSync(lock), false)
  await exited
})

test('A claude the agent runs itself never replaces the turn record of the pinned session', async t => {
  const r = await rig(t)
  const { hookSwapBoundary } = await import('../lib/engine-swap-pause.mjs')
  const hook = (event: object, daemon?: number) => hookSwapBoundary(event, daemon, r.home, String(id))
  const turn = () => JSON.parse(read(join(r.stateDir, 'engine-swap-turn.json')))
  const nested = promptOf(randomUUID())
  // With no record of the agent yet, its own next prompt still takes the file.
  hook(nested)
  const prompt = promptOf(pin)
  hook(prompt, process.pid)
  assert.deepEqual([turn().sessionId, turn().active], [pin, [prompt.prompt_id]])
  for (const daemon of [undefined, r.children.get(claude)!.pid]) {
    hook(nested, daemon)
    hook({ ...nested, hook_event_name: 'Stop' }, daemon)
    assert.deepEqual([turn().sessionId, turn().pid, turn().active], [pin, process.pid, [prompt.prompt_id]])
  }
  hook({ ...prompt, hook_event_name: 'Stop' }, process.pid)
  assert.deepEqual(turn().active, [])
  // After /clear the same connector serves a new session, whose prompts do count.
  const cleared = promptOf(randomUUID())
  hook(cleared, process.pid)
  assert.deepEqual([turn().sessionId, turn().active], [cleared.session_id, [cleared.prompt_id]])
})

test('A damaged turn record is replaced by the next prompt and never refuses it', async t => {
  const r = await rig(t)
  const { hookSwapBoundary } = await import('../lib/engine-swap-pause.mjs')
  const path = join(r.stateDir, 'engine-swap-turn.json'), prompt = promptOf(pin)
  for (const damage of ['', '{', '[]', '"text"', JSON.stringify({ sessionId: pin, pid: process.pid })]) {
    put(path, damage)
    hookSwapBoundary({ ...prompt, hook_event_name: 'Stop' }, process.pid, r.home, String(id))
    hookSwapBoundary(prompt, process.pid, r.home, String(id))
    assert.deepEqual(JSON.parse(read(path)).active, [prompt.prompt_id], damage)
  }
})

test('A file another Windows program holds for a moment refuses no prompt and loses no write', async t => {
  const r = await rig(t)
  const { hookSwapBoundary } = await import('../lib/engine-swap-pause.mjs')
  const rename = nativeFs.renameSync, prompt = promptOf(pin)
  let busy = 0
  const restore = pretend({ platform: 'win32' })
  nativeFs.renameSync = (from, to) => {
    if (busy-- > 0) throw Object.assign(Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
    return rename(from, to)
  }
  syncBuiltinESMExports()
  try {
    busy = 2
    hookSwapBoundary(prompt, process.pid, r.home, String(id))
    busy = 2
    nodeFs().writeFile(join(r.home, 'state.json'), '{"saved":true}', { atomic: true })
  } finally {
    nativeFs.renameSync = rename
    syncBuiltinESMExports()
    restore()
  }
  assert.deepEqual(JSON.parse(read(join(r.stateDir, 'engine-swap-turn.json'))).active, [prompt.prompt_id])
  assert.equal(read(join(r.home, 'state.json')), '{"saved":true}')
})

test('An agent with no Codex side is never refused a prompt by the move records', async t => {
  const r = await rig(t)
  const { hookSwapBoundary } = await import('../lib/engine-swap-pause.mjs')
  const hook = () => hookSwapBoundary(promptOf(pin), process.pid, r.home, String(id))
  const holder = r.children.get(claude)!.pid
  const records = { 'admission.lock': { pid: holder, at: new Date().toISOString() }, 'stopping.json': '' }
  for (const [name, record] of Object.entries(records)) {
    const path = join(r.stateDir, 'engine-swap-' + name)
    put(path, record)
    assert.throws(hook, name)
    renameSync(r.codexHome, r.codexHome + '.away')
    hook()
    renameSync(r.codexHome + '.away', r.codexHome)
    rmSync(path)
  }
})

test('A computer restart clears a pause and a stop that it interrupted', async t => {
  const r = await rig(t)
  const { claudeStopPending, hookSwapBoundary, serveClaudePause, withClaudePause } = await import('../lib/engine-swap-pause.mjs')
  const prompt = promptOf(pin), hook = (event = 'UserPromptSubmit') => hookSwapBoundary({ ...prompt, hook_event_name: event }, process.pid, r.home, String(id))
  // Other programs have these process numbers now.
  const reused = r.children.get(claude)!.pid
  const lock = join(r.stateDir, 'engine-swap-admission.lock'), stopping = join(r.stateDir, 'engine-swap-stopping.json')
  const earlier = new Date(Date.now() - uptime() * 1000 - 60_000)
  const leave = (path: string, record: string | object, at = earlier) => { put(path, record); utimesSync(path, at, at) }
  const held = { pid: reused, at: earlier.toISOString() }
  const stop = { nonce: randomUUID(), generation: { pid: reused, bootId: randomUUID() }, claudePid: reused }
  leave(lock, held)
  hook()
  for (const record of [stop, '']) {
    leave(stopping, record)
    assert.equal(claudeStopPending(r.stateDir), false)
    hook()
  }
  hook('Stop')
  // The empty record does not keep the next move from pausing the agent either.
  const generation = { pid: process.pid, bootId: randomUUID() }
  const serve = serveClaudePause({ dir: r.stateDir, generation, bootAt: 0, session: () => pin, active: () => true,
    busy: () => false, drain: () => {}, alive: (pid: number) => pid === process.pid })
  let stopped = false
  await withClaudePause({ dir: r.stateDir, sessionId: pin, generation, swapId: randomUUID(),
    epoch: JSON.parse(read(join(r.stateDir, 'engine-swap-turn.json'))).epoch,
    waitFor: async (check: () => boolean) => { serve(); assert.ok(check()) }, idle: async () => true, stop: async () => { stopped = true } })
  assert.equal(stopped, true)
  // Written since the restart, both still hold.
  leave(lock, held, new Date())
  assert.throws(() => hook(), /pausing/)
  rmSync(lock)
  leave(stopping, stop, new Date())
  assert.throws(() => hook(), /shutdown/)
})

test('A status read that observes a timeout on restart never launches the expired target', async t => {
  const r = await rig(t)
  const swap = r.tap(), clientFor = r.ctx.swapClient
  let reads = 0
  r.ctx.swapClient = token => {
    const client = clientFor(token), get = client.get
    client.get = async (path: string) => {
      if (path.endsWith('/' + swap) && ++reads === 2) r.undo()
      return get(path)
    }
    return client
  }
  await r.tick()
  assert.equal(r.posts.at(-1)?.body?.reason, 'no_answer')
  await r.tick()
  assert.deepEqual([...r.children.keys()], [claude])
  assert.deepEqual(r.posts.map(p => p.op), ['handover', 'failed'])
  assert.equal(r.events.includes('start codex'), false)
})

test('A changed folder or route on return leaves both the old folder and the running target intact', async t => {
  const r = await rig(t)
  r.tap()
  await r.tick()
  const original = folderContents(r.cwd)
  r.undo()
  const settings = join(r.codexHome, 'agent.json'), before = read(settings)
  put(settings, { ...JSON.parse(before), route: 'different-route' })
  await r.tick()
  put(settings, before)
  const newFolder = join(r.home, 'other-project')
  put(join(newFolder, '.bgos-agent-id'), String(id))
  r.row.cwd = newFolder
  await r.tick()
  assert.deepEqual([...r.children.keys()], [codex])
  assert.deepEqual(folderContents(r.cwd), original)
  assert.deepEqual(readdirSync(newFolder), ['.bgos-agent-id'])
})

test('Starting the pinned Claude service on macOS cannot unload an existing job', async t => {
  const r = await rig(t)
  const { engineServices } = await import('../lib/engine-swap-process.mjs')
  const { posixAgentServiceSpec } = await import('../lib/agent-service.mjs')
  const handle = posixAgentServiceSpec({ platform: 'darwin', home: r.home, assistantId: id })!.label
  const plist = join(r.home, 'Library', 'LaunchAgents', handle + '.plist')
  put(plist, '<dict><key>HOME</key><string>' + r.home + '</string></dict>')
  const pid = r.children.get(claude)!.pid!
  put(join(r.stateDir, 'agent-state.json'), { schemaVersion: 1, pid, assistantId: String(id), sessionId: pin,
    turnInFlight: false, pendingMessages: 0, pendingPermissions: 0, activeOperations: 0, updatedAt: new Date().toISOString() })
  const commands: string[][] = []
  const ctx = { ...r.ctx, uid: 501, pidAlive: (p: number) => p === pid,
    exec: async (file: string, args: string[]) => { commands.push([file, ...args]); return { code: commands.length === 1 ? 0 : 1 } } }
  const row = { ...r.row, serviceFile: plist, service: { handle }, supervisor: 'service', supervisorGeneration: 2 }
  const service = engineServices(ctx, row, { codexHome: r.codexHome, codexPairingId: 2 })
  await service.start(claude, randomUUID())
  await assert.rejects(service.start(claude, randomUUID()))
  assert.deepEqual(commands, Array.from({ length: 2 }, () => ['launchctl', 'bootstrap', 'gui/501', plist]))
})

test('The ordinary sweep honors the local Codex journal even with no usable server', async t => {
  const r = await rig(t)
  r.tap()
  await r.tick()
  await r.receipt(codex)
  await r.tick()
  r.mode.off = true
  const sweep = { ...r.ctx, fetchKeepAlive: async () => ({ ok: true, status: 200, json: { enabled: true, assistantIds: [id] } }),
    execSync: () => ({ code: 1, stdout: '' }), exec: async () => ({ code: 1, stdout: '' }), pidAlive: () => false }
  for (const flag of ['false', 'true']) {
    r.ctx.env.AGENT_ENGINE_SWAP = flag
    const result = await runKeepAliveSweep(sweep as any)
    assert.equal(result.enabled, true)
    assert.deepEqual(result.agents.map(a => [a.id, a.engine]), [[String(id), codex]])
    assert.deepEqual(result.watched ?? [], [])
    assert.deepEqual([...r.children.keys()], [codex])
  }
})

test('A delayed service stop keeps admission closed after the watcher releases its lock', async t => {
  const r = await rig(t)
  const { hookSwapBoundary, serveClaudePause, withClaudePause } = await import('../lib/engine-swap-pause.mjs')
  const generation = { pid: process.pid, bootId: randomUUID() }
  const prompt = { session_id: pin, prompt_id: randomUUID(), hook_event_name: 'UserPromptSubmit' }
  const hook = (event: typeof prompt) => hookSwapBoundary(event, process.pid, r.home, String(id))
  hook(prompt)
  hook({ ...prompt, hook_event_name: 'Stop' })
  const epoch = JSON.parse(read(join(r.stateDir, 'engine-swap-turn.json'))).epoch
  let drained = false
  const serve = serveClaudePause({ dir: r.stateDir, generation, bootAt: 0, session: () => pin, active: () => true,
    busy: () => false, drain: (enabled: boolean) => { drained = enabled }, alive: (pid: number) => pid === process.pid })
  await assert.rejects(withClaudePause({ dir: r.stateDir, sessionId: pin, generation, swapId: randomUUID(), epoch,
    waitFor: async (check: () => boolean) => { serve(); assert.ok(check()) }, idle: async () => true,
    stop: async (dispatch: (pid: number) => void) => { dispatch(process.pid); throw Error('lost shutdown confirmation') } }),
  /lost shutdown confirmation/)
  serve()
  assert.equal(drained, true)
  assert.throws(() => hook(prompt), /shutdown/)
})

test('A missing process without a stopped supervisor cannot authorize a target launch', async t => {
  const r = await rig(t)
  const services = r.ctx.engineServices()
  const original = folderContents(r.cwd)
  services.running = async () => false
  r.tap()
  await r.tick()
  assert.equal(r.events.includes('start codex'), false)
  assert.deepEqual(folderContents(r.cwd), original)
  assert.deepEqual([...r.children.keys()], [claude])
})

test('A session pin changed while the target stops prevents restoration and source relaunch', async t => {
  const r = await rig(t)
  r.tap()
  await r.tick()
  const staged = folderContents(r.cwd)
  const services = r.ctx.engineServices(), pause = services.pause
  services.pause = services.stopUnselected = async engine => {
    await pause(engine)
    put(join(r.stateDir, 'session-id'), randomUUID())
  }
  r.undo()
  await r.tick()
  assert.equal(r.events.includes('start claude-code'), false)
  assert.deepEqual(folderContents(r.cwd), staged)
  assert.ok(JSON.parse(read(join(r.stateDir, 'engine-swap.json'))).swap)
})

test('A source without exported facts has an empty handover', async t => {
  const r = await rig(t)
  rmSync(join(r.stateDir, 'engine-swap-facts.json'))
  r.tap()
  await r.tick()
  const note = r.posts.find(p => p.op === 'handover').body.note
  assert.deepEqual(note, { asked: '', done: '', open: '', files: [] })
})

test('A completed round trip preserves owner bytes and removes both private notes', async t => {
  const r = await rig(t)
  const path = join(r.cwd, 'AGENTS.md'), source = join(r.stateDir, 'engine-swap-handover.json')
  const original = Buffer.from([0xff, 0, 0x61, 13, 10]), edit = Buffer.from([0xfe, 0x62, 13, 10])
  writeFileSync(path, original)
  const transcript = transcriptPathFor({ configDir: r.row.recipe.claudeConfigDir, cwd: r.cwd, sessionId: r.row.sessionId })
  const { scanText } = await import('../lib/secret-scan.mjs')
  const sentinel = 'AKIA' + 'Z'.repeat(16)
  assert.deepEqual(scanText('fixture', sentinel).map(f => f.rule), ['aws_access_key_id'])
  appendFileSync(transcript, '\n' + JSON.stringify({ type: 'user', message: { content: sentinel } }))
  appendFileSync(join(dirname(transcript), 'memory', 'MEMORY.md'), sentinel)
  const makeClient = r.ctx.swapClient
  const sourceModes: number[] = []
  r.ctx.swapClient = token => {
    const client = makeClient(token), post = client.post
    client.post = async (url, body) => {
      if (url.endsWith('/handover') && existsSync(source)) {
        sourceModes.push(statSync(source).mode & 0o777)
        assert.equal(JSON.stringify(body.note).includes(sentinel), false)
      }
      return post(url, body)
    }
    return client
  }
  const id = r.tap()
  await r.tick()
  assert.deepEqual(sourceModes, [0o600])
  const staged = join(r.cwd, '.bgos-handover-' + id + '.json')
  assert.equal(statSync(staged).mode & 0o777, 0o600)
  assert.equal(existsSync(source), false)
  appendFileSync(path, edit)
  await r.receipt('codex')
  await r.tick()
  assert.equal(existsSync(staged), false)
  r.tap('codex')
  await r.tick()
  await r.receipt('claude-code')
  await r.tick()
  assert.deepEqual(readFileSync(path), Buffer.concat([original, edit]))
})

/** Moves the agent and lets the target answer, which closes the move. */
async function move(r: Rig, from: string) {
  r.tap(from)
  await r.tick()
  assert.equal(r.state(), 'waiting_for_answer', 'the move from ' + from + ' starts')
  await r.receipt(other(from))
  await r.tick()
  assert.equal(r.state(), 'done')
}

const blockEnd = /\n<!-- HOAI engine swap \S+ end -->\n/
for (const [name, edit] of [
  ['a changed word', (text: string) => text.replace('small patches', 'tiny patches')],
  ['a lost end line', (text: string) => text.replace(blockEnd, '\nMine now.\n')],
  ['a second copy of the block', (text: string) => text + text],
  ['a file grown past what the Helper reads', (text: string) => text + 'x'.repeat(1024 * 1024)],
] as const) {
  test('An edit by Codex stays in the file and blocks no later move: ' + name, async t => {
    const r = await rig(t), path = join(r.cwd, 'AGENTS.md')
    await move(r, claude)
    const edited = edit(read(path))
    assert.notEqual(edited, read(path))
    put(path, edited)
    await move(r, codex)
    assert.equal(savedJournal(r).swap, null, 'the move back is closed')
    assert.deepEqual(savedJournal(r).edits, [])
    assert.equal(savedJournal(r).recovery, undefined)
    assert.equal(read(path), edited, 'the edit is not lost')
    assert.equal(r.log.filter(line => /AGENTS\.md/.test(line)).length, 1, 'and it is said once')
    if (edited.length > 1024 * 1024) put(path, 'Shorter again.\n')
    await move(r, claude)
    assert.deepEqual([...r.children.keys()], [codex])
    await move(r, codex)
    assert.equal(savedJournal(r).swap, null)
  })
}

test('A file or folder that Codex replaced with a link is left alone and blocks no move', async t => {
  const r = await rig(t), path = join(r.cwd, 'AGENTS.md'), skills = join(r.cwd, '.agents')
  await move(r, claude)
  rmSync(path)
  symlinkSync('CLAUDE.md', path)
  rmSync(skills, { recursive: true })
  symlinkSync('.claude', skills)
  await move(r, codex)
  assert.equal(savedJournal(r).swap, null)
  assert.equal(read(path), 'Use small patches.\n')
  assert.equal(read(join(r.cwd, '.claude/skills/review/SKILL.md')), 'Review the tests.')
})

test('A skill that Codex edited stays its own and blocks no later move', async t => {
  const r = await rig(t), path = join(r.cwd, '.agents/skills/review/SKILL.md')
  await move(r, claude)
  put(path, 'Review the tests twice.')
  await move(r, codex)
  await move(r, claude)
  assert.equal(read(path), 'Review the tests twice.')
  assert.ok(r.log.some(line => /SKILL\.md/.test(line)), 'and it is said')
  await move(r, codex)
  assert.equal(read(path), 'Review the tests twice.')
  assert.equal(read(join(r.cwd, '.claude/skills/review/SKILL.md')), 'Review the tests.')
})

test('A file that a stopped Helper left half done is removed at the next look', async t => {
  const r = await rig(t), hourAgo = new Date(Date.now() - 3600_000), name = () => '.swap-' + randomUUID()
  const old = [r.cwd, r.stateDir, r.codexHome].map(dir => join(dir, name()))
  // One that is being written now, a name of somebody's own, and a folder are none of its business.
  const kept = [join(r.stateDir, name()), join(r.cwd, '.swap-notes'), join(r.cwd, name(), 'mine')]
  for (const path of [...old, ...kept]) put(path, 'The handover note.')
  for (const path of [...old, kept[1], dirname(kept[2])]) utimesSync(path, hourAgo, hourAgo)
  await r.tick()
  assert.deepEqual(old.filter(path => existsSync(path)), [])
  assert.deepEqual(kept.filter(path => !existsSync(path)), [])
})

test('A half done skill copy does not keep the folders the Helper made', async t => {
  const r = await rig(t)
  await move(r, claude)
  put(join(r.cwd, '.agents/skills/review', '.swap-' + randomUUID()), 'Review')
  await move(r, codex)
  assert.equal(existsSync(join(r.cwd, '.agents')), false)
})

test('A Claude restart of an agent that runs on Codex says so, and says swap only during one', async t => {
  const r = await rig(t)
  const { restartAgent } = await import('../lib/agent-restart.mjs')
  const restart = () => restartAgent(r.row, { fs: r.ctx.fs, platform: 'darwin' } as any)
  await move(r, claude)
  const settled = await restart()
  assert.deepEqual([settled.ok, settled.message], [false, 'agent_runs_on_codex'])
  r.tap(codex)
  await r.tick()
  const moving = await restart()
  assert.deepEqual([moving.ok, moving.message], [false, 'engine_swap_in_progress'])
})

test('An edit by Claude inside its handover line closes the move back too', async t => {
  const r = await rig(t), path = join(r.cwd, 'CLAUDE.md')
  await move(r, claude)
  r.tap(codex)
  await r.tick()
  put(path, read(path).replace('read it as prior work context', 'skim it'))
  await r.receipt(claude)
  await r.tick()
  assert.equal(savedJournal(r).swap, null)
  assert.match(read(path), /skim it/)
})

test('Two watcher processes and a restart after the target supervisor accepts a launch', { timeout: 20000 }, async t => {
  const r = await rig(t)
  const supervisor = r.ctx.engineServices()
  const swapId = r.tap()
  const own = new Set<ChildProcess>()
  t.after(() => { for (const p of own) p.kill() })
  const admitted = Promise.withResolvers<void>(), launched = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  function watcher(interruptAfterLaunch = false) {
    const p = fork(join(import.meta.dirname, 'fixtures', 'engine-swap-watcher.mjs'), [], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    own.add(p)
    const exited = once(p, 'exit').then(result => { own.delete(p); return result })
    let held: string[] | undefined, serviceCalls = 0, firstIdle = true
    p.on('message', async (m: any) => {
      if ('held' in m) { held = m.held; return }
      try {
        serviceCalls++
        if (interruptAfterLaunch && m.method === 'idle' && firstIdle) {
          firstIdle = false
          admitted.resolve()
          await release.promise
        }
        const value = await (supervisor as any)[m.method](...m.args)
        if (interruptAfterLaunch && m.method === 'start') {
          launched.resolve()
          return
        }
        p.send({ value })
      } catch (error) { if (p.connected) p.send({ error: String(error) }) }
    })
    p.send({ row: r.row, home: r.home, url: r.ctx.credentials.backendUrl })
    return { p, exited, result: () => ({ held, serviceCalls }) }
  }
  const first = watcher(true)
  await admitted.promise
  const second = watcher()
  assert.equal((await second.exited)[0], 0)
  assert.deepEqual(second.result(), { held: [r.row.assistantId], serviceCalls: 0 })
  release.resolve()
  await launched.promise
  first.p.kill('SIGTERM')
  assert.equal((await first.exited)[1], 'SIGTERM')
  const journalPath = join(r.stateDir, 'engine-swap.json')
  const journal = () => JSON.parse(read(journalPath))
  assert.equal(journal().swap.phase, 'start')
  assert.equal(journal().swap.launchAttempted, true)
  const restarted = watcher()
  assert.equal((await restarted.exited)[0], 0)
  assert.equal(r.state(), 'waiting_for_answer')
  await r.receipt('codex')
  assert.equal((await watcher().exited)[0], 0)
  assert.equal(r.state(), 'done')
  assert.deepEqual(journal().settled, [swapId])
  assert.deepEqual(r.events, ['handover', 'stop claude-code', 'start codex', 'started', 'answer'])
})

test('A first Codex binding survives an empty list, a 404 and an ordinary keep-alive restart', async t => {
  const r = await rig(t), makeClient = r.ctx.swapClient
  let workStatus = 200
  r.ctx.swapClient = token => {
    const client = makeClient(token), get = client.get
    client.get = path => path.endsWith('/work')
      ? Promise.resolve({ ok: workStatus === 200, status: workStatus, json: [], text: '', error: null }) : get(path)
    return client
  }
  r.tap(codex)
  assert.ok((await r.tick()).has(r.row.assistantId))
  const path = join(r.stateDir, 'engine-swap.json')
  assert.equal(JSON.parse(read(path)).engine, codex)
  workStatus = 404
  assert.ok((await r.tick()).has(r.row.assistantId))
  const sweep = { ...r.ctx, fetchKeepAlive: async () => ({ ok: true, status: 200, json: { enabled: true, assistantIds: [id] } }),
    execSync: () => ({ code: 1, stdout: '' }), exec: async () => ({ code: 1, stdout: '' }), pidAlive: () => false }
  r.mode.off = true
  assert.deepEqual((await runKeepAliveSweep(sweep as any)).agents, [])
  r.mode.off = false
  workStatus = 200
  r.tap(claude)
  assert.equal((await r.tick()).size, 0)
  assert.equal(JSON.parse(read(path)).engine, claude)
})

test('A timeout retires the superseded busy engine and ignores its delayed receipt', async t => {
  const r = await rig(t), swap = r.tap()
  await r.tick()
  await r.receipt(codex)
  const path = join(r.codexHome, 'engine-swap-answer.json')
  const delayed = read(path)
  rmSync(path)
  r.undo()
  r.mode.busy = r.mode.failReport = true
  await r.tick()
  assert.deepEqual([...r.children.keys()], [claude])
  assert.equal(r.requests.includes(swap + '/failed'), false)
  await r.tick()
  const pending = JSON.parse(read(join(r.stateDir, 'engine-swap.json'))).swap
  assert.equal(pending.failure, 'no_answer')
  assert.equal(r.requests.filter(path => path === swap + '/failed').length, 1)
  put(path, delayed)
  r.mode.failReport = false
  await r.tick()
  await r.tick()
  assert.deepEqual([...r.children.keys()], [claude])
  assert.equal(r.posts.filter(p => p.op === 'failed' && p.body.reason === 'no_answer').length, 1)
  r.mode.busy = false
  await r.tick()
  assert.deepEqual([...r.children.keys()], [claude])
  assert.equal(r.posts.filter(p => p.op === 'answer').length, 0)
  assert.equal(r.requests.filter(path => path === swap + '/failed').length, 2)
})

for (const direction of ['forward', 'return']) {
  test('An occupied ' + direction + ' thread archive refuses the swap before the source stops', async t => {
    const r = await rig(t)
    let swap = r.tap()
    const threads = join(r.codexHome, 'threads.json')
    put(threads, 'original map')
    if (direction === 'return') {
      await r.tick()
      await r.receipt(codex)
      await r.tick()
      put(threads, 'current map')
      swap = r.tap(codex)
    }
    const archive = join(r.codexHome, 'threads-' + (direction === 'forward' ? 'before-' : 'during-') + swap + '.json')
    const map = readFileSync(threads), ownerBytes = Buffer.from([0xff, 0, 13, 10])
    writeFileSync(archive, ownerBytes)
    const before = r.events.length
    await r.tick()
    await r.tick()
    assert.deepEqual(readFileSync(archive), ownerBytes)
    assert.deepEqual(readFileSync(threads), map)
    assert.equal(r.events.slice(before).some(e => e.startsWith('stop ')), false)
    assert.deepEqual([...r.children.keys()], [direction === 'forward' ? claude : codex])
  })
}

type Rig = Awaited<ReturnType<typeof rig>>

async function legacyFixture(r: Rig) {
  // Captured from the 0.91.37 writer. Only the synthetic home varies between runs.
  const { journal, note } = JSON.parse(read(join(import.meta.dirname, 'fixtures', 'engine-swap-0.91.37.json')))
  const swap = r.tap(claude, journal.swap.id), path = join(r.stateDir, 'engine-swap.json')
  const settingsPath = join(r.codexHome, 'agent.json'), settings = JSON.parse(read(settingsPath))
  for (const edit of journal.edits) {
    if (edit.kind === 'workdir') edit.old = settings.workdir
    if (edit.kind === 'directory') mkdirSync(join(r.cwd, edit.rel))
    if (edit.kind === 'block') appendFileSync(join(r.cwd, edit.rel), edit.block)
    if (edit.kind === 'copy') put(join(r.cwd, edit.rel), edit.group === 'turn' ? note : 'Review the tests.')
  }
  put(settingsPath, { ...settings, workdir: r.cwd })
  put(path, journal)
  put(join(r.codexHome, 'engine-swap-pending.json'), { swapId: swap, assistantId: id, engine: codex, sessionId: pin })
  const services = r.ctx.engineServices()
  await services.stop(claude)
  await services.start(codex)
  r.legacyWaiting()
  return { swap, path, settings, settingsPath }
}

for (const serverReturned of [true, false]) {
  test('A 0.91.37 waiting journal recovers after upgrade with ' + (serverReturned ? 'a terminal return' : 'an active swap'), async t => {
    const r = await rig(t)
    const { swap, path, settings, settingsPath } = await legacyFixture(r)
    if (serverReturned) r.undo()
    const makeClient = r.ctx.swapClient
    let wrongId = true
    r.ctx.swapClient = token => {
      const client = makeClient(token), get = client.get
      client.get = async path => {
        const result = await get(path)
        if (wrongId && path.endsWith('/' + swap)) result.json.id = randomUUID()
        return result
      }
      return client
    }
    await r.tick()
    if (serverReturned) {
      assert.deepEqual([...r.children.keys()], [claude])
      assert.equal(r.requests.includes(swap), false)
      await r.tick()
    }
    assert.ok(r.requests.includes(swap))
    assert.deepEqual([...r.children.keys()], [serverReturned ? claude : codex])
    assert.match(JSON.parse(read(path)).recovery, /pairing/)
    assert.ok(r.log.some(line => /recover|upgrade/i.test(line)))
    wrongId = false
    put(join(r.stateDir, 'session-id'), randomUUID())
    await r.tick()
    assert.deepEqual([...r.children.keys()], [serverReturned ? claude : codex])
    put(join(r.stateDir, 'session-id'), pin)
    await r.tick()
    await r.tick()
    const saved = JSON.parse(read(path))
    assert.equal(saved.swap, null)
    assert.ok(saved.schemaVersion >= 1)
    assert.deepEqual(saved.settled, [swap])
    assert.deepEqual([...r.children.keys()], [claude])
    assert.equal(read(join(r.cwd, 'AGENTS.md')), 'Keep my instructions.\n')
    assert.equal(existsSync(join(r.cwd, '.bgos-handover-' + swap + '.json')), false)
    assert.deepEqual(JSON.parse(read(settingsPath)), settings)
    assert.equal(r.posts.some(p => p.op === 'answer'), false)
    assert.equal(r.posts.at(-1)?.op, 'failed')
  })
}

test('A failed handoff keeps one source alive and defers workspace recovery on stale authority', async t => {
  const r = await rig(t), swap = r.tap(), makeClient = r.ctx.swapClient
  let proof = 'active'
  r.mode.failStart = true
  r.ctx.swapClient = token => {
    const client = makeClient(token), get = client.get
    client.get = async path => {
      const result = await get(path)
      if (r.state() !== 'not_done') return result
      if (path.endsWith('/' + swap)) {
        if (proof === 'active') result.json.state = 'starting'
        if (proof === 'wrong swap') result.json.id = randomUUID()
      }
      if (proof === 'target binding' && path === 'integrations/me')
        result.json.assistants = token === 'fixture-codex-pair' ? [{ assistant_id: id, agent_route: route }] : []
      return result
    }
    return client
  }
  for (proof of ['active', 'wrong swap', 'target binding']) {
    await r.tick()
    assert.deepEqual([...r.children.keys()], [claude])
    assert.match(read(join(r.cwd, 'AGENTS.md')), /prior work context/)
  }
  proof = 'returned'
  await r.tick()
  assert.deepEqual([...r.children.keys()], [claude])
  assert.equal(r.events.filter(e => e === 'start claude-code').length, 2, 'each rejected target attempt restores its source')
})

test('Both thread archives are exclusively linked and journaled before the corresponding pause', async t => {
  const r = await rig(t), services = r.ctx.engineServices(), pause = services.pause
  const swap = r.tap(), path = join(r.codexHome, 'threads.json')
  const reverse = randomUUID()
  const before = 'threads-before-' + swap + '.json', during = 'threads-during-' + reverse + '.json'
  const reservations: string[] = []
  services.pause = async engine => {
    const journal = JSON.parse(read(join(r.stateDir, 'engine-swap.json')))
    const edit = journal.edits.find((e: any) => e.kind === 'threads')
    const name = engine === claude ? edit.archive : edit.returnArchive
    assert.equal(name, engine === claude ? before : during)
    assert.equal(statSync(join(r.codexHome, name), { bigint: true }).ino, statSync(path, { bigint: true }).ino)
    reservations.push(name)
    await pause(engine)
  }
  put(path, 'original map')
  await r.tick()
  await r.receipt(codex)
  await r.tick()
  put(path, 'new map')
  r.tap(codex, reverse)
  await r.tick()
  await r.receipt(claude)
  await r.tick()
  assert.deepEqual(reservations, [before, during])
  assert.equal(read(path), 'original map')
  assert.equal(read(join(r.codexHome, during)), 'new map')
  assert.equal(existsSync(join(r.codexHome, before)), false)
})

test('Replacing the original archive before a reverse swap keeps Codex running', async t => {
  const r = await rig(t), swap = r.tap()
  const threads = join(r.codexHome, 'threads.json'), archive = join(r.codexHome, 'threads-before-' + swap + '.json')
  put(threads, 'original map')
  await r.tick()
  await r.receipt(codex)
  await r.tick()
  put(threads, 'current map')
  // Retain the original inode, so the replacement cannot reuse its file number.
  const { renameSync } = await import('node:fs')
  renameSync(archive, archive + '.saved')
  put(archive, 'owner replacement')
  r.tap(codex)
  await r.tick()
  assert.deepEqual([...r.children.keys()], [codex])
  assert.equal(read(archive), 'owner replacement')
  assert.equal(read(archive + '.saved'), 'original map')
  assert.equal(read(threads), 'current map')
  assert.equal(r.events.includes('stop codex'), false)
})

test('Restoring an unversioned archive preserves its bytes across later live map writes', async t => {
  const r = await rig(t), swap = r.tap()
  const path = join(r.stateDir, 'engine-swap.json'), threads = join(r.codexHome, 'threads.json')
  put(threads, 'original map')
  await r.tick()
  await r.receipt(codex)
  await r.tick()
  const journal = JSON.parse(read(path))
  delete journal.schemaVersion
  const record = journal.edits.find((e: any) => e.kind === 'threads')
  delete record.original
  delete record.detached
  put(path, journal)
  put(threads, 'current map')
  const reverse = r.tap(codex)
  await r.tick()
  await r.receipt(claude)
  await r.tick()
  assert.equal(read(threads), 'original map')
  put(threads, 'owner edit')
  assert.equal(read(join(r.codexHome, 'threads-before-' + swap + '.json')), 'original map')
  assert.equal(read(join(r.codexHome, 'threads-during-' + reverse + '.json')), 'current map')
})

const savedJournal = (r: Rig) => JSON.parse(read(join(r.stateDir, 'engine-swap.json')))
function publishRecipe(r: Rig) {
  put(join(r.stateDir, 'launch.json'), buildLaunchRecipe({ assistantId: r.row.assistantId,
    cwd: r.cwd, argv: [], installMethod: 'clone', pluginRoot: r.ctx.pluginRootOverride,
    startedAt: 'fixture', node: process.execPath, pid: null }))
}
function keepAliveContext(r: Rig) {
  return { ...r.ctx, nodePath: process.execPath, hasTmux: true, hasScript: true, hasCommand: () => false,
    fetchKeepAlive: async () => ({ ok: true, status: 200, json: { enabled: true, assistantIds: [id] } }),
    execSync: () => ({ code: 1, stdout: '' }), exec: async () => ({ code: 1, stdout: '' }),
    pidAlive: (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } } }
}

async function repairSweep(t: TestContext, r: Rig, fault = '', flag = 'false', time = Date.now()) {
  const child = fork(join(import.meta.dirname, 'fixtures/engine-swap-repair.mjs'), [], {
    execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const exited = once(child, 'exit')
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill() })
  const starts: string[] = []
  let result: any
  child.on('message', async (m: any) => {
    if (m.stop) {
      await r.ctx.engineServices().stop(m.stop)
      child.send('stopped')
      return
    }
    if (!m.start) { result = m; return }
    starts.push(m.start)
    await r.ctx.engineServices().start(m.start)
    if (m.start === codex) put(join(r.codexHome, 'bgos_heartbeat.json'), {
      pid: r.children.get(codex)!.pid, pairingId: 2, wsConnected: true, ts: new Date(time).toISOString() })
    else {
      const { posixAgentServiceSpec } = await import('../lib/agent-service.mjs')
      const label = posixAgentServiceSpec({ platform: 'darwin', home: r.home, assistantId: id })!.label
      put(join(r.home, 'Library/LaunchAgents', label + '.plist'), '<dict><key>HOME</key><string>' + r.home + '</string></dict>')
      put(join(r.stateDir, 'supervisor-generation'), '2')
      put(join(r.home, '.bgos-plugin-state', String(id), 'agent-state.json'), { schemaVersion: 1, assistantId: String(id),
        sessionId: pin, pid: r.children.get(claude)!.pid, updatedAt: new Date(time).toISOString(),
        turnInFlight: false, pendingMessages: 0, pendingPermissions: 0, activeOperations: 0 })
    }
    if (fault === 'flip-dispatch') r.tap(other(m.start))
    child.send('started')
  })
  child.send({ home: r.home, root: r.ctx.pluginRootOverride, url: r.ctx.credentials.backendUrl, time, flag, fault, id })
  assert.deepEqual(await exited, [fault === 'crash-dispatch' ? 73 : 0, null])
  return { ...result, starts }
}

for (const damage of [null, '{"agents":', { agents: [], watched: { '42': { state: 'failed' } } }]) {
  test('A damaged state file is replaced while another Helper holds the agent: ' + JSON.stringify(damage), { timeout: 15000 }, async t => {
    const r = await rig(t), state = join(r.home, '.bgos-agent/watcher/keepalive-state.json')
    publishRecipe(r)
    const { lockEngineSwap } = await import('../lib/engine-swap-files.mjs')
    const release = await lockEngineSwap(r.ctx, r.stateDir)
    assert.ok(release)
    try {
      if (damage === null) rmSync(state)
      else put(state, damage)
      const result = await repairSweep(t, r)
      assert.equal(result.report.stateError, undefined)
      assert.match(result.report.engineSwaps[0].reason, /lock/i)
      assert.deepEqual(result.starts, [])
      assert.deepEqual(JSON.parse(read(state)).agents, {})
    } finally { await release() }
  })
}

for (const fault of ['read', 'first read', 'write only']) {
  test('A competing Helper preserves shared state on read failure (' + fault + ')', { timeout: 15000 }, async t => {
    if (fault === 'write only' && (process.platform === 'win32' || process.getuid?.() === 0)) {
      t.skip('Requires a non-root POSIX file permission check')
      return
    }
    const r = await rig(t), state = join(r.home, '.bgos-agent/watcher/keepalive-state.json')
    publishRecipe(r)
    const { lockEngineSwap } = await import('../lib/engine-swap-files.mjs')
    const release = await lockEngineSwap(r.ctx, r.stateDir)
    assert.ok(release)
    try {
      const before = read(state)
      if (fault === 'write only') chmodSync(state, 0o200)
      let result
      try { result = await repairSweep(t, r, fault) } finally { if (fault === 'write only') chmodSync(state, 0o600) }
      assert.equal(read(state), before)
      assert.equal(result.writes, 0)
      assert.match(result.report.stateError, /read|invalid/i)
      assert.equal(buildWatcherHealth({ boots: [], crash: null, now: Date.now(), keepAlive: result.report }).keepAlive?.stateError, result.report.stateError)
      assert.match(result.report.engineSwaps[0].reason, /lock/i)
      assert.deepEqual(result.starts, [])
    } finally { await release() }
  })
}

test('A turn that starts while the server is asked for the engine is not cut by the restart', async t => {
  const r = await rig(t)
  publishRecipe(r)
  const pid = r.children.get(claude)!.pid!
  const marker = join(r.stateDir, 'restart-requested.json')
  const saved = () => JSON.parse(read(join(r.home, '.bgos-agent/watcher/keepalive-state.json'))).agents[id]
  const publish = (over: object = {}) => put(join(r.home, '.bgos-plugin-state', String(id), 'agent-state.json'), {
    schemaVersion: 1, assistantId: String(id), sessionId: pin, pid, claudePid: pid, runningVersion: '0.92.0', pendingRestartVersion: '0.92.1',
    updatedAt: new Date().toISOString(), lastActivityAt: new Date(Date.now() - 3600_000).toISOString(), turnSignal: 'hooks',
    turnInFlight: false, pendingMessages: 0, pendingPermissions: 0, activeOperations: 0, ...over })
  // A live hoai of this agent: its restart is the marker file.
  put(join(r.stateDir, 'supervisor.json'), { pid, capabilities: ['relaunch'] })
  const { posixAgentServiceSpec } = await import('../lib/agent-service.mjs')
  put(join(r.home, 'Library/LaunchAgents', posixAgentServiceSpec({ platform: 'darwin', home: r.home, assistantId: id })!.label + '.plist'),
    '<dict><key>HOME</key><string>' + r.home + '</string></dict>')
  put(join(r.stateDir, 'supervisor-generation'), '2')
  const quiet = new Date(Date.now() - 3600_000)
  utimesSync(transcriptPathFor({ configDir: join(r.home, '.claude'), cwd: r.cwd, sessionId: pin }), quiet, quiet)
  let turn = true, asked = 0
  r.mode.beforeBinding = async () => {
    // The questions after the attempt is on disk are the ones asked right before the restart.
    if (saved()?.reason !== 'restarting') return
    asked++
    if (turn) publish({ turnInFlight: true, lastActivityAt: new Date().toISOString() })
  }
  const look = () => runKeepAliveSweep({ ...keepAliveContext(r), sleep: async () => {}, verifyTimeoutMs: 0,
    exec: async (file: string) => file === 'ps'
      ? { code: 0, stdout: '1 0 0 Fri Dec 11 12:00:00 2026 /sbin/launchd\n' + pid + ' 1 501 Fri Dec 11 12:00:00 2026 claude --resume ' + pin }
      : { code: 1, stdout: '' } } as any)
  publish()
  const held = await look()
  assert.ok(asked > 0, 'the server was asked: ' + JSON.stringify([held.agents, held.engineSwaps, r.log]))
  assert.equal(existsSync(marker), false, 'the turn goes on')
  assert.deepEqual([held.agents[0]?.state, held.agents[0]?.reason], ['waiting_idle', 'turn_in_flight'])
  assert.equal(saved().attempts ?? 0, 0, 'and the wait costs no attempt')
  turn = false
  publish()
  await look()
  assert.equal(existsSync(marker), true, 'with no turn it restarts')
})

test('A failed checkpoint leaves the next install eligible immediately', async t => {
  const r = await rig(t), time = Date.now()
  publishRecipe(r)
  await r.ctx.engineServices().stop(claude)
  const failed = await repairSweep(t, r, 'checkpoint', 'false', time)
  assert.equal(failed.injected, true)
  assert.deepEqual(failed.starts, [])
  const state = join(r.home, '.bgos-agent/watcher/keepalive-state.json')
  assert.equal(JSON.parse(read(state)).agents[id].lastInstallAt, undefined)
  const retry = await repairSweep(t, r, '', 'false', time + 60000)
  assert.deepEqual(retry.starts, [claude])
  assert.equal(JSON.parse(read(state)).agents[id].lastInstallAt, new Date(time + 60000).toISOString())
})

test('The first ordinary install checks the paired server after its checkpoint', async t => {
  const r = await rig(t)
  publishRecipe(r)
  await r.ctx.engineServices().stop(claude)
  r.mode.emptyWork = true
  r.mode.beforeBinding = async () => { if (existsSync(join(r.home, 'authority-changed'))) r.tap(codex) }
  assert.deepEqual((await repairSweep(t, r, 'switch', 'true')).starts, [])
})

for (const engine of [claude, codex]) {
  test('Repair rechecks the server at the ' + engine + ' command boundary', async t => {
    const r = await rig(t)
    publishRecipe(r)
    for (const source of engine === claude ? [claude, codex] : [claude]) {
      r.tap(source)
      await r.tick()
      await r.receipt(other(source))
      await r.tick()
    }
    await r.ctx.engineServices().stop(engine)
    const marker = join(r.home, 'authority-changed')
    r.mode.emptyWork = true
    r.mode.beforeBinding = async () => { if (existsSync(marker)) r.tap(other(engine)) }
    const dist = join(r.codexHome, 'runtime/node_modules/codex-channel-bgos/dist')
    put(join(dist, '../package.json'), { type: 'module' })
    put(join(dist, 'cli.js'), '')
    put(join(dist, 'setup/background-service.js'), `
      import { mkdirSync, writeFileSync } from 'node:fs'
      import { createHash } from 'node:crypto'
      import { dirname, join } from 'node:path'
      export async function installBackgroundService(home, deps) {
        const label = 'ai.hoai.codex.' + createHash('sha256').update(home).digest('hex').slice(0, 16)
        const plist = join(deps.userHome, 'Library/LaunchAgents', label + '.plist')
        mkdirSync(dirname(plist), { recursive: true })
        writeFileSync(plist, '<key>RunAtLoad</key><true/>')
        writeFileSync(join(home, '../../..', 'authority-changed'), '')
        deps.run('launchctl', ['bootstrap', 'gui/501', plist])
      }
    `)
    const original = read(join(r.stateDir, 'engine-swap.json'))
    const result = await repairSweep(t, r, 'switch', 'true')
    assert.ok(existsSync(marker))
    assert.equal(read(join(r.stateDir, 'engine-swap.json')), original)
    assert.deepEqual(result.starts, [])
    assert.equal(r.children.size, 0)
    const label = 'ai.hoai.codex.' + createHash('sha256').update(r.codexHome).digest('hex').slice(0, 16)
    const plist = join(r.home, 'Library/LaunchAgents', label + '.plist')
    assert.equal(existsSync(plist), false, 'an aborted repair leaves no enabled startup definition')
    assert.equal(JSON.parse(read(join(r.home, '.bgos-agent/watcher/keepalive-state.json'))).agents[id]?.lastInstallAt, undefined)
    // The same authority, stable through dispatch, allows the selected engine.
    r.tap(engine)
    r.mode.beforeBinding = async () => {}
    assert.deepEqual((await repairSweep(t, r, '', 'true')).starts, [engine])
    assert.deepEqual([...r.children.keys()], [engine])
    if (engine === codex) assert.equal(read(plist), '<key>RunAtLoad</key><true/>')
    const child = r.children.get(engine)!, exit = once(child, 'exit')
    child.kill('SIGKILL')
    await exit
    r.children.delete(engine)
    const down = performance.now()
    assert.equal(r.children.size, 0)
    assert.deepEqual((await repairSweep(t, r, '', 'true')).starts, [engine])
    assert.ok(keepAliveContext(r).pidAlive(r.children.get(engine)!.pid!))
    t.diagnostic(engine + ' back after one sweep in ' + Math.ceil(performance.now() - down) + ' ms')
  })
}

function startHelper(t: TestContext, r: Rig, beforeService = async (_method: string) => {}) {
  const child = fork(join(import.meta.dirname, 'fixtures', 'engine-swap-watcher.mjs'), [], {
    execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const exited = once(child, 'exit')
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill() })
  child.on('message', async (m: any) => {
    if (!m.method) return
    try {
      await beforeService(m.method)
      if (!child.connected) return
      const service = r.ctx.engineServices() as any
      const value = await service[m.method](...m.args)
      if (child.connected) child.send({ value })
    } catch (error) { if (child.connected) child.send({ error: String(error) }) }
  })
  child.send({ row: r.row, home: r.home, url: r.ctx.credentials.backendUrl })
  return { child, exited }
}

test('A disabled Helper cannot start Claude while another Helper discovers Codex', { timeout: 15000 }, async t => {
  const r = await rig(t), svc = r.ctx.engineServices(), sweep = keepAliveContext(r)
  const settings = join(r.codexHome, 'agent.json')
  put(settings, { ...JSON.parse(read(settings)), workdir: r.cwd })
  publishRecipe(r)
  await svc.stop(claude)
  await svc.start(codex)
  r.tap(codex)
  r.mode.emptyWork = true
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  r.mode.beforeBinding = async () => { entered.resolve(); await release.promise }
  const helper = startHelper(t, r)
  const overlap: string[] = []
  try {
    await entered.promise
    assert.equal(savedJournal(r).discovering, true)
    const ordinary = await runKeepAliveSweep({ ...sweep, env: { AGENT_ENGINE_SWAP: 'false' },
      exec: async (cmd: string, args: string[]) => {
        if (cmd === 'bash' && args.includes('--always-on')) {
          const child = fork(join(import.meta.dirname, 'fixtures', 'engine-swap-process.mjs'), [claude, r.stateDir, String(id)],
            { cwd: r.cwd, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
          const exited = once(child, 'exit')
          try {
            const [boot] = await once(child, 'message')
            if (sweep.pidAlive(boot.generation.pid) && sweep.pidAlive(r.children.get(codex)!.pid!)) overlap.push(claude, codex)
          } finally { child.kill(); await exited }
        }
        return { code: 1, stdout: '' }
      } } as any)
    assert.deepEqual(overlap, [])
    assert.deepEqual(ordinary.agents, [])
  } finally { release.resolve(); await helper.exited }
  assert.equal(savedJournal(r).engine, codex)
})

test('Ordinary supervision checks the journal again after writing its install checkpoint', async t => {
  const r = await rig(t), ctx = keepAliveContext(r), write = ctx.fs.writeFile
  publishRecipe(r)
  ctx.fs.writeFile = (path, bytes, options) => {
    write(path, bytes, options)
    if (path.endsWith('keepalive-state.json') && JSON.parse(bytes).agents?.[id]?.reason === 'install_in_progress')
      put(join(r.stateDir, 'engine-swap.json'), { schemaVersion: 1, engine: codex, edits: [], settled: [], swap: null })
  }
  const starts: string[] = []
  await runKeepAliveSweep({ ...ctx, env: { AGENT_ENGINE_SWAP: 'false' },
    exec: async (cmd: string, args: string[]) => {
      if (cmd === 'bash' && args.includes('--always-on')) starts.push(cmd)
      return { code: 1, stdout: '' }
    } } as any)
  assert.equal(savedJournal(r).engine, codex)
  assert.deepEqual(starts, [])
})

test('Ordinary supervision holds the discovery lock until its launch command returns', { timeout: 15000 }, async t => {
  const r = await rig(t), ctx = keepAliveContext(r)
  publishRecipe(r)
  r.tap()
  let probes: string[] | undefined
  await runKeepAliveSweep({ ...ctx, env: { AGENT_ENGINE_SWAP: 'false' },
    exec: async (cmd: string, args: string[]) => {
      if (cmd === 'bash' && args.includes('--always-on')) {
        const at = r.requests.length
        assert.deepEqual(await startHelper(t, r).exited, [0, null])
        probes = r.requests.slice(at)
      }
      return { code: 1, stdout: '' }
    } } as any)
  assert.deepEqual(probes, [])
  assert.deepEqual([...r.children.keys()], [claude])
  assert.equal(existsSync(join(r.stateDir, 'engine-swap.lock')), false)
})

test('A completed answer recovers a lost target and settles only its ready generation', async t => {
  const r = await rig(t), swap = r.tap(), svc = r.ctx.engineServices()
  await r.tick()
  await r.receipt(codex)
  r.mode.dropAnswer = true
  await r.tick()
  assert.equal(r.state(), 'done')
  await svc.stop(codex)
  const stopped = svc.stopped
  let pending = true
  svc.stopped = async engine => engine === codex && pending ? false : stopped(engine)
  await r.tick()
  assert.deepEqual(savedJournal(r).settled, [])
  assert.match(savedJournal(r).recovery, /target|codex/i)
  pending = false
  r.mode.ready = false
  await r.tick()
  await r.tick()
  assert.deepEqual(savedJournal(r).settled, [])
  assert.deepEqual([...r.children.keys()], [codex])
  r.mode.ready = true
  await r.tick()
  assert.deepEqual(savedJournal(r).settled, [swap])
  assert.equal(r.events.filter(e => e === 'start codex').length, 2)
})

test('A delayed return report rechecks a source that exited after file restoration', async t => {
  const r = await rig(t), swap = r.tap(), svc = r.ctx.engineServices()
  await r.tick()
  r.undo()
  r.mode.failReport = true
  await r.tick()
  assert.deepEqual([...r.children.keys()], [claude])
  assert.equal(r.requests.includes(swap + '/failed'), false)
  for (let i = 0; i < 12; i++) await r.tick()
  assert.equal(r.requests.filter(path => path === swap + '/failed').length, 12)
  assert.equal(r.events.filter(e => e === 'start claude-code').length, 1)
  await svc.stop(claude)
  const stopped = svc.stopped
  let pending = true
  svc.stopped = async engine => engine === claude && pending ? false : stopped(engine)
  const owner = join(r.cwd, 'AGENTS.md')
  put(owner, 'owner saved after restoration')
  r.mode.failReport = false
  await r.tick()
  assert.deepEqual(savedJournal(r).settled, [])
  assert.equal(savedJournal(r).swap.failureReported, true)
  pending = false
  await r.tick()
  await r.tick()
  assert.deepEqual(savedJournal(r).settled, [swap])
  assert.deepEqual([...r.children.keys()], [claude])
  assert.equal(r.events.filter(e => e === 'start claude-code').length, 2)
  assert.equal(read(owner), 'owner saved after restoration')
})

test('A terminal reason observed after the awaited source start is reported before settlement', async t => {
  const r = await rig(t), swap = r.tap(), svc = r.ctx.engineServices(), start = svc.start
  r.mode.failStart = true
  svc.start = async engine => {
    await start(engine)
    if (engine === claude) { r.undo(); r.mode.failReport = true }
  }
  await r.tick()
  assert.deepEqual(savedJournal(r).settled, [])
  assert.equal(savedJournal(r).swap.failure, 'no_answer')
  assert.equal(savedJournal(r).swap.failureReported, false)
  r.mode.failReport = false
  await r.tick()
  assert.deepEqual(r.posts.filter(p => p.op === 'failed').map(p => p.body.reason), ['The target engine could not start.', 'no_answer'])
  assert.deepEqual(savedJournal(r).settled, [swap])
  assert.equal(r.events.filter(e => e === 'start claude-code').length, 1)
})

for (const reverse of [false, true]) {
  test('Helper death and an atomic map save preserve both maps on a cancelled ' + (reverse ? 'return' : 'forward') + ' swap', { timeout: 15000 }, async t => {
    const r = await rig(t), threads = join(r.codexHome, 'threads.json')
    const source = reverse ? codex : claude
    put(threads, 'first')
    if (reverse) {
      r.tap()
      await r.tick()
      await r.receipt(codex)
      await r.tick()
      put(threads, 'second')
    }
    const cancelled = r.tap(source)
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const helper = startHelper(t, r, async method => {
      if (method === 'pause') { entered.resolve(); await release.promise }
    })
    await entered.promise
    const edit = savedJournal(r).edits.find((e: any) => e.kind === 'threads')
    const reservation = join(r.codexHome, reverse ? edit.returnArchive : edit.archive)
    assert.equal(statSync(reservation).ino, statSync(threads).ino)
    helper.child.kill('SIGKILL')
    assert.deepEqual(await helper.exited, [null, 'SIGKILL'])
    release.resolve()
    put(threads + '.new', 'latest')
    renameSync(threads + '.new', threads)
    r.undo()
    await r.tick()
    assert.equal(savedJournal(r).swap, null)
    assert.equal(read(threads), 'latest')
    const retained = savedJournal(r).archives?.find((a: any) => a.swapId === cancelled)
    assert.ok(retained, 'the only link to the earlier bytes has a durable archive record')
    assert.equal(read(join(r.codexHome, retained.archive)), reverse ? 'second' : 'first')
    assert.equal(existsSync(reservation), false)
    const next = r.tap(source)
    await r.tick()
    assert.equal(r.state(), 'waiting_for_answer')
    await r.receipt(other(source))
    await r.tick()
    assert.ok(savedJournal(r).settled.includes(next))
    assert.equal(read(join(r.codexHome, retained.archive)), reverse ? 'second' : 'first')
  })
}

test('Partial preparation is undone throughout a report outage and visible in heartbeat health', async t => {
  const r = await rig(t), swap = r.tap()
  const skill = join(r.cwd, '.agents/skills/review/SKILL.md')
  put(skill, 'owner skill')
  const original = folderContents(r.cwd)
  put(join(r.codexHome, 'threads.json'), 'original map')
  r.mode.failReport = true
  for (let i = 0; i < 32; i++) {
    await r.tick()
    assert.deepEqual(folderContents(r.cwd), original, 'workspace after report attempt ' + (i + 1))
  }
  const reason = savedJournal(r).swap.failure
  assert.match(reason, /workspace/)
  assert.equal(r.requests.filter(p => p === swap + '/failed').length, 32)
  assert.deepEqual([...r.children.keys()], [claude])
  const sweep = await runKeepAliveSweep(keepAliveContext(r) as any)
  const health = buildWatcherHealth({ boots: [], crash: null, now: Date.now(), keepAlive: sweep })
  assert.ok(JSON.stringify(health).includes(reason))
  const bootReport = readKeepAliveReport({ home: r.home, fs: r.ctx.fs, now: Date.now() })
  assert.deepEqual(bootReport.engineSwaps, health.keepAlive?.engineSwaps)
  assert.ok(r.log.some(line => line.includes(reason)))
  r.mode.failReport = false
  await r.tick()
  assert.deepEqual(savedJournal(r).settled, [swap])
  assert.deepEqual([...r.children.keys()], [claude])
  assert.equal(read(skill), 'owner skill')
})

for (const binding of ['missing', 'different', 'matching']) {
  test('An unknown legacy swap with a ' + binding + ' binding preserves the workspace', async t => {
    const r = await rig(t), { swap } = await legacyFixture(r)
    publishRecipe(r)
    const original = folderContents(r.cwd), signals = folderContents(r.codexHome)
    r.mode.unknownId = r.mode.emptyWork = true
    r.mode.noBinding = binding === 'missing'
    if (binding === 'different') r.undo()
    const events = [...r.events]
    const sweep = await runKeepAliveSweep(keepAliveContext(r) as any)
    const journal = savedJournal(r)
    if (binding === 'matching') {
      assert.equal(journal.swap, null)
      assert.deepEqual(journal.settled, [swap])
      assert.equal(journal.engine, codex)
      assert.deepEqual(journal.lastUnknownSwap, { id: swap, engine: codex })
      assert.ok(r.log.some(line => /unknown_swap.*settled.*codex/i.test(line)))
    } else {
      assert.deepEqual(journal.settled, [])
      const health = buildWatcherHealth({ boots: [], crash: null, now: Date.now(), keepAlive: sweep })
      if (binding === 'missing') assert.match(JSON.stringify(health), /unknown_swap[^"]*unique server binding/i)
      else {
        assert.equal(r.requests.includes(swap), false)
        assert.match(JSON.stringify(health), /waiting for engine swap/i)
      }
    }
    assert.deepEqual(folderContents(r.cwd), original)
    assert.deepEqual(folderContents(r.codexHome), signals)
    assert.deepEqual([...r.children.keys()], [binding === 'different' ? claude : codex])
    assert.deepEqual(r.events, binding === 'different' ? [...events, 'stop codex', 'start claude-code'] : events)
  })
}

for (const liveCodex of [true, false]) {
  test('First discovery crash with Codex ' + (liveCodex ? 'running' : 'stopped'), { timeout: 15000 }, async t => {
    const r = await rig(t), svc = r.ctx.engineServices()
    publishRecipe(r)
    await svc.stop(claude)
    if (liveCodex) {
      const path = join(r.codexHome, 'agent.json')
      put(path, { ...JSON.parse(read(path)), workdir: r.cwd })
      await svc.start(codex)
    }
    r.tap(liveCodex ? codex : claude)
    r.mode.emptyWork = true
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    r.mode.beforeBinding = async () => { entered.resolve(); await release.promise }
    const h = startHelper(t, r)
    await entered.promise
    h.child.kill('SIGKILL')
    assert.deepEqual(await h.exited, [null, 'SIGKILL'])
    release.resolve()
    const starts: string[] = []
    const sweep = (env: Record<string, string>) => runKeepAliveSweep({ ...keepAliveContext(r), env, exec: async (cmd: string, args: string[]) => {
      if (cmd === 'bash' && args.includes('--always-on')) starts.push(claude)
      return { code: 1, stdout: '' }
    } } as any)
    const report = await sweep({ AGENT_ENGINE_SWAP: 'false' })
    assert.deepEqual(starts, liveCodex ? [] : [claude])
    if (liveCodex) {
      assert.ok(keepAliveContext(r).pidAlive(r.children.get(codex)!.pid!))
      assert.match(report.engineSwaps?.[0]?.reason ?? '', /binding|discovery/i)
      // With the switch left alone the next sweep reads the binding and has nothing to wait for.
      assert.equal((await sweep({})).engineSwaps, undefined)
      assert.deepEqual(starts, [])
      assert.ok(keepAliveContext(r).pidAlive(r.children.get(codex)!.pid!))
    }
  })
}

test('An obsolete lock naming a live unrelated process permits ordinary supervision', async t => {
  const r = await rig(t)
  publishRecipe(r)
  await r.ctx.engineServices().stop(claude)
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' })
  const exited = once(unrelated, 'exit')
  try {
    put(join(r.stateDir, 'engine-swap.lock'), { pid: unrelated.pid, at: new Date(0).toISOString() })
    let installs = 0
    for (let i = 0; i < 8; i++) await runKeepAliveSweep({ ...keepAliveContext(r), env: { AGENT_ENGINE_SWAP: 'false' },
      exec: async (cmd: string, args: string[]) => {
        if (cmd === 'bash' && args.includes('--always-on')) installs++
        return { code: 1, stdout: '' }
      } } as any)
    assert.equal(installs, 1)
    assert.ok(keepAliveContext(r).pidAlive(unrelated.pid!))
  } finally { unrelated.kill(); await exited }
})

test('Ordinary supervision keeps a settled Codex running across eight sweeps', async t => {
  const r = await rig(t), swap = r.tap()
  publishRecipe(r)
  await r.tick()
  await r.receipt(codex)
  await r.tick()
  assert.deepEqual(savedJournal(r).settled, [swap])
  const child = r.children.get(codex)!
  const exited = once(child, 'exit')
  child.kill('SIGKILL')
  assert.deepEqual(await exited, [null, 'SIGKILL'])
  r.children.delete(codex)
  const observations = []
  const ctx = keepAliveContext(r)
  r.mode.emptyWork = true
  for (let i = 0; i < 8; i++) {
    const result = await runKeepAliveSweep(ctx as any)
    observations.push({ engines: [...r.children].filter(([, p]) => ctx.pidAlive(p.pid!)).map(([e]) => e),
      supervised: result.agents.map(a => a.id) })
  }
  assert.deepEqual(observations, Array(8).fill({ engines: [codex], supervised: [String(id)] }))
  assert.equal(r.events.filter(e => e === 'start codex').length, 2)
})

for (const state of ['preparation', 'unknown_swap', 'generation', 'waiting', 'lock', 'disk-full']) {
  test('Startup and live heartbeat POSTs carry the latest ' + state + ' reason', { timeout: 15000 }, async t => {
    const r = await rig(t)
    publishRecipe(r)
    const ctx = keepAliveContext(r)
    let finishHelper = async () => {}
    if (state === 'unknown_swap') {
      await legacyFixture(r)
      r.mode.unknownId = r.mode.emptyWork = r.mode.noBinding = true
    } else {
      r.tap()
      if (state === 'preparation') {
        put(join(r.cwd, '.agents/skills/review/SKILL.md'), 'owner')
        r.mode.failReport = true
      }
      if (state === 'generation' || state === 'lock') {
        await r.tick()
        await r.receipt(codex)
        r.mode.dropAnswer = state === 'generation'
        await r.tick()
        if (state === 'generation') {
          await r.ctx.engineServices().stop(codex)
          r.mode.ready = false
        } else {
          r.tap(codex)
          await r.tick()
          await r.receipt(claude)
          await r.tick()
          assert.equal(savedJournal(r).engine, claude)
          const { lockEngineSwap } = await import('../lib/engine-swap-files.mjs')
          const release = await lockEngineSwap(r.ctx, r.stateDir)
          assert.ok(release)
          finishHelper = async () => { await release() }
          ctx.env = { AGENT_ENGINE_SWAP: 'false' }
        }
      }
    }
    try {
      const initial = await runKeepAliveSweep(ctx as any)
      const reason = initial.engineSwaps?.[0]?.reason
      assert.match(reason ?? '', { preparation: /workspace/i, unknown_swap: /unknown_swap/, generation: /generation/, waiting: /waiting/i, lock: /lock/i, 'disk-full': /waiting/i }[state]!)
      if (state === 'disk-full') {
        const path = join(r.home, '.bgos-agent/watcher/keepalive-state.json')
        put(path, { ...JSON.parse(read(path)), engineSwaps: [{ id: String(id), reason: 'Older persisted reason.' }] })
        const write = ctx.fs.writeFile
        ctx.fs.writeFile = (name, ...args) => {
          if (name === path) throw Error('ENOSPC')
          write(name, ...args)
        }
      }
      const beats: unknown[] = [], expected = [initial.engineSwaps]
      let polls = 0
      const server = createServer(async (req, res) => {
        let body = ''
        for await (const part of req) body += part
        if (req.url?.includes('/integrations/heartbeat')) beats.push(JSON.parse(body).env.watcherHealth.keepAlive?.engineSwaps)
        const poll = req.url?.includes('/machine-rpc/pending')
        if (poll) polls++
        res.writeHead(poll && polls >= 3 ? 503 : 200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(poll ? { frames: [] } : {}))
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      try {
        const address = server.address()
        assert.ok(address && typeof address !== 'string')
        writeWatcherCredentials(r.home, { pairingId: 3, token: 'watcher-fixture',
          backendUrl: 'http://127.0.0.1:' + address.port, machineId: 'fixture' }, ctx.fs)
        const child = fork(join(import.meta.dirname, 'fixtures', 'engine-swap-heartbeat.ts'), [], {
          execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
        const exited = once(child, 'exit')
        t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill() })
        child.on('message', async request => {
          if (request !== 'sweep' || !child.connected) return
          try {
            if ((state === 'waiting' || state === 'disk-full') && expected.length === 2) await r.receipt(codex)
            const report = await runKeepAliveSweep(ctx as any)
            expected.push(report.engineSwaps)
            child.send({ report })
          } catch (error) { if (child.connected) child.send({ error: String(error) }) }
        })
        child.send({ home: r.home, platform: ctx.platform, failedWrite: state === 'disk-full', id })
        assert.deepEqual(await exited, [0, null])
        assert.equal(beats.length, state === 'disk-full' ? 5 : 3)
        assert.deepEqual(beats.slice(0, 3), expected.slice(0, 3))
        if (state === 'disk-full') {
          assert.equal(beats[2], undefined)
          assert.deepEqual(beats.slice(3), [undefined, undefined], 'both fatal heartbeats keep the cleared reason')
        }
        if (state === 'waiting') assert.equal(beats[2], undefined, 'settlement clears the previous reason')
        if (state === 'preparation') {
          const { runGuarded } = await import('../lib/watcher-health.mjs')
          const { runFallbackGuard } = await import('../bin/hoai-watcher.mjs')
          const error = Error('fixture module unavailable')
          const guard = { home: r.home, platform: ctx.platform, sleep: async () => {} }
          await runGuarded({ ...guard, load: async () => { throw error }, run: async () => 0 })
          await runFallbackGuard({ ...guard, error })
          assert.deepEqual(beats.slice(3), [initial.engineSwaps, initial.engineSwaps])
        }
      } finally { await new Promise<void>(done => server.close(() => done())) }
    } finally { await finishHelper() }
  })
}

test('A pending start, withheld consent and a changed binding keep settled services in place', async t => {
  const r = await rig(t), svc = r.ctx.engineServices(), ctx = keepAliveContext(r)
  publishRecipe(r)
  r.tap()
  await r.tick()
  await r.receipt(codex)
  await r.tick()
  await svc.stop(codex)
  const at = r.events.length, requests = r.requests.length
  ctx.env = { AGENT_ENGINE_SWAP: 'false' }
  for (const enabled of [false, true]) {
    await runKeepAliveSweep({ ...ctx, fetchKeepAlive: async () => ({
      ok: true, json: { enabled, assistantIds: enabled ? [] : [id] }
    }) } as any)
    assert.deepEqual(r.events.slice(at), [])
  }
  const stopped = svc.stopped
  svc.stopped = async engine => engine !== codex && await stopped(engine)
  let sweep = await runKeepAliveSweep(ctx as any)
  assert.match(sweep.engineSwaps?.[0]?.reason ?? '', /pending.*codex/)
  assert.deepEqual(r.events.slice(at), [])
  // The read-back is asynchronous. Replace the binding at its last observation
  // before command dispatch and prove the stale selection cannot issue a start.
  svc.stopped = async engine => {
    if (engine === codex) put(join(r.stateDir, 'engine-swap.json'), { ...savedJournal(r), engine: claude })
    return stopped(engine)
  }
  sweep = await runKeepAliveSweep(ctx as any)
  assert.ok(sweep.engineSwaps?.length)
  assert.deepEqual(r.events.slice(at), [])
  assert.equal(savedJournal(r).engine, claude)
  assert.equal(r.requests.length, requests)
})

test('A saved keep-alive list starts a stopped Codex agent for 15 minutes and no longer', async t => {
  const r = await rig(t), svc = r.ctx.engineServices(), ctx = keepAliveContext(r)
  publishRecipe(r)
  r.tap()
  await r.tick()
  await r.receipt(codex)
  await r.tick()
  ctx.env = { AGENT_ENGINE_SWAP: 'false' }
  const saved = (minutes: number) => put(join(r.home, '.bgos-agent/watcher/keepalive.json'),
    buildKeepAliveCache({ enabled: true, enabledAt: 'e', assistantIds: [String(id)], switchState: 'on' }, Date.now() - minutes * 60_000))
  const sweep = async () => (await runKeepAliveSweep({ ...ctx, fetchKeepAlive: async () => ({ ok: false, status: 500, json: null }) } as any))
    .agents.map(a => [a.id, a.engine, a.state, a.reason])
  const at = r.events.length
  // The owner may have switched the agent off since a list that old. One that runs stays as it is.
  saved(16)
  assert.deepEqual(await sweep(), [[String(id), codex, 'supervised', undefined]])
  await svc.stop(codex)
  assert.deepEqual(await sweep(), [[String(id), codex, 'waiting_idle', 'keep_alive_list_old']])
  assert.deepEqual(r.events.slice(at), ['stop codex'])
  saved(14)
  assert.deepEqual((await sweep()).map(row => row[2]), ['restarted'])
  assert.deepEqual(r.events.slice(at), ['stop codex', 'start codex'])
})

test('A settled return supervises Claude with discovery switched off', async t => {
  const r = await rig(t), ctx = keepAliveContext(r)
  publishRecipe(r)
  r.tap()
  await r.tick()
  await r.receipt(codex)
  await r.tick()
  r.tap(codex)
  await r.tick()
  await r.receipt(claude)
  await r.tick()
  assert.equal(savedJournal(r).engine, claude)
  await r.ctx.engineServices().stop(claude)
  const at = r.events.length, requests = r.requests.length
  ctx.env = { AGENT_ENGINE_SWAP: 'false' }
  for (let i = 0; i < 8; i++) {
    await runKeepAliveSweep(ctx as any)
    assert.deepEqual([...r.children.keys()], [claude])
  }
  assert.deepEqual(r.events.slice(at), ['start ' + claude])
  assert.equal(requests, r.requests.length)
})

test('A loaded idle launchd job wakes only after verifying its plist, state and journal', async t => {
  const r = await rig(t), commands: string[][] = []
  const { engineServices } = await import('../lib/engine-swap-process.mjs')
  const { createHash } = await import('node:crypto')
  const label = 'ai.hoai.codex.' + createHash('sha256').update(r.codexHome).digest('hex').slice(0, 16)
  const plist = join(r.home, 'Library', 'LaunchAgents', label + '.plist')
  let path = plist + '.other', state = 'not running', changed = false
  const pid = r.children.get(claude)!.pid!
  const ctx = { ...keepAliveContext(r), uid: 501, verifyEngineStart: () => { if (changed) throw Error('changed binding') },
    exec: async (file: string, args: string[]) => {
      if (args[0] === 'print') return { code: 0, stdout: 'path = ' + path + '\nstate = ' + state }
      commands.push([file, ...args])
      put(join(r.codexHome, 'bgos_heartbeat.json'), { pid, pairingId: 2, wsConnected: true, ts: new Date().toISOString() })
      return { code: 0 }
    } }
  const services = engineServices(ctx, r.row, { codexHome: r.codexHome, codexPairingId: 2 })
  assert.equal(await services.wakeIdleJob(codex), false)
  path = plist
  state = 'spawn scheduled'
  assert.equal(await services.wakeIdleJob(codex), false)
  state = 'not running'
  changed = true
  await assert.rejects(services.wakeIdleJob(codex), /changed binding/)
  assert.deepEqual(commands, [])
  changed = false
  assert.equal(await services.wakeIdleJob(codex), true)
  assert.deepEqual(commands, [['launchctl', 'kickstart', 'gui/501/' + label]])
})

test('Missing registration after a settled return uses the ordinary installer', async t => {
  const r = await rig(t)
  publishRecipe(r)
  for (const engine of [claude, codex]) {
    r.tap(engine)
    await r.tick()
    await r.receipt(other(engine))
    await r.tick()
  }
  assert.equal(savedJournal(r).engine, claude)
  await r.ctx.engineServices().stop(claude)
  const commands: string[][] = []
  const { posixAgentServiceSpec } = await import('../lib/agent-service.mjs')
  const label = posixAgentServiceSpec({ platform: 'darwin', home: r.home, assistantId: id })!.label
  let claudeProbe = 1
  const ctx = { ...keepAliveContext(r), engineServices: undefined, uid: 501, env: { AGENT_ENGINE_SWAP: 'false' },
    exec: async (file: string, args: string[]) => {
      if (file === 'launchctl' && args[0] === 'print')
        return { code: args[1].includes('.codex.') ? 113 : claudeProbe, stdout: '' }
      if (file === 'bash' && args.includes('--always-on')) {
        commands.push([file, ...args])
        put(join(r.home, 'Library/LaunchAgents', label + '.plist'), '<dict><key>HOME</key><string>' + r.home + '</string></dict>')
        await r.ctx.engineServices().start(claude)
        put(join(r.stateDir, 'agent-state.json'), { schemaVersion: 1, assistantId: String(id), sessionId: pin,
          pid: r.children.get(claude)!.pid, updatedAt: new Date().toISOString(),
          turnInFlight: false, pendingMessages: 0, pendingPermissions: 0, activeOperations: 0 })
        return { code: 0, stdout: '' }
      }
      if (file === 'launchctl' || file === 'wscript.exe' || file === 'systemctl') commands.push([file, ...args])
      return { code: 1, stdout: '' }
    } }
  await runKeepAliveSweep(ctx as any)
  assert.equal(commands.length, 0, 'an unreadable registration cannot authorize repair')
  claudeProbe = 113
  for (let i = 0; i < 8; i++) await runKeepAliveSweep(ctx as any)
  assert.equal(commands.length, 1)
  assert.ok(commands[0].includes('--always-on'))
  assert.deepEqual([...r.children.keys()], [claude])
  assert.ok(ctx.pidAlive(r.children.get(claude)!.pid!))
})

test('Missing Codex registration is rebuilt by its own background installer', async t => {
  const r = await rig(t), service = r.ctx.engineServices()
  publishRecipe(r)
  r.tap()
  await r.tick()
  await r.receipt(codex)
  await r.tick()
  assert.equal(savedJournal(r).engine, codex)
  await service.stop(codex)
  const dist = join(r.codexHome, 'runtime/node_modules/codex-channel-bgos/dist')
  put(join(dist, '../package.json'), { type: 'module' })
  put(join(dist, 'cli.js'), '')
  put(join(dist, 'setup/background-service.js'), `
    import { writeFileSync } from 'node:fs'
    export async function installBackgroundService(home, deps) {
      writeFileSync(home + '/fixture-registration', JSON.stringify({ home, cli: deps.cli }))
      deps.run('launchctl', ['bootstrap', 'gui/501', home + '/fixture-registration'])
    }
  `)
  const registrations = join(r.codexHome, 'fixture-registration')
  const launches: string[] = []
  let probe = 1
  const ctx = { ...keepAliveContext(r), engineServices: undefined, uid: 501, env: { AGENT_ENGINE_SWAP: 'false' }, sleep: async () => {},
    exec: async (cmd: string, args: string[]) => {
      if (cmd === 'launchctl' && args[0] === 'print') return { code: args[1].includes('.codex.') ? probe : 113, stdout: '' }
      if (cmd === 'launchctl' && args[0] === 'bootstrap') {
        if (!existsSync(registrations)) return { code: 1, stdout: '' }
        launches.push(codex)
        await service.start(codex)
        put(join(r.codexHome, 'bgos_heartbeat.json'), { pid: r.children.get(codex)!.pid, pairingId: 2,
          wsConnected: true, ts: new Date().toISOString() })
        return { code: 0, stdout: '' }
      }
      if (cmd === 'bash' && args.includes('--always-on')) launches.push(claude)
      return { code: 1, stdout: '' }
    } }
  await runKeepAliveSweep(ctx as any)
  assert.equal(existsSync(registrations), false)
  probe = 113
  for (let i = 0; i < 8; i++) await runKeepAliveSweep(ctx as any)
  assert.deepEqual(launches, [codex])
  assert.deepEqual(JSON.parse(read(registrations)), { home: r.codexHome, cli: join(dist, 'cli.js') })
  assert.deepEqual([...r.children.keys()], [codex])
  assert.ok(ctx.pidAlive(r.children.get(codex)!.pid!))
})

test('A contending sweep preserves the killed installer checkpoint', { timeout: 15000 }, async t => {
  const r = await rig(t), ctx = keepAliveContext(r)
  publishRecipe(r)
  await r.ctx.engineServices().stop(claude)
  const second = '32'
  const secondCwd = join(r.home, 'second-workspace')
  put(join(secondCwd, '.bgos-agent-id'), second)
  put(join(r.home, '.bgos-agent/credentials-32.json'), { assistantId: 32, backendUrl: r.ctx.credentials.backendUrl, pairingToken: 'second' })
  put(join(r.home, '.bgos-agent/32/launch.json'), buildLaunchRecipe({ assistantId: second, cwd: secondCwd,
    argv: [], installMethod: 'clone', pluginRoot: r.ctx.pluginRootOverride, startedAt: 'fixture', node: process.execPath, pid: null }))
  const child = fork(join(import.meta.dirname, 'fixtures', 'engine-swap-watcher.mjs'), [], {
    execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const exited = once(child, 'exit'), entered = once(child, 'message')
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill() })
  const time = Date.now()
  child.send({ installer: true, home: r.home, root: r.ctx.pluginRootOverride, time, id })
  assert.deepEqual(await entered, ['installing', undefined])
  const stateFile = join(r.home, '.bgos-agent/watcher/keepalive-state.json')
  const checkpoint = JSON.parse(read(stateFile)).agents[id]
  assert.equal(checkpoint.lastInstallAt, new Date(time).toISOString())
  let attempts = 0, clock = time
  const sweep = () => runKeepAliveSweep({ ...ctx, env: { AGENT_ENGINE_SWAP: 'false' }, now: () => clock,
    exec: async (_file: string, args: string[]) => {
      if (args.includes('--always-on')) attempts++
      return { code: 1, stdout: '' }
    } } as any)
  try {
    assert.match((await sweep()).engineSwaps?.[0]?.reason ?? '', /lock/i)
    assert.deepEqual(JSON.parse(read(stateFile)).agents[id], checkpoint)
    const starts: string[] = []
    for (const enabled of [false, true]) {
      const report = await runKeepAliveSweep({ ...ctx,
        fetchKeepAlive: async () => ({ ok: true, json: { enabled, assistantIds: [id, Number(second)] } }),
        exec: async (_file: string, args: string[]) => {
          if (args.includes('--always-on')) starts.push(args[args.indexOf('--assistant') + 1])
          return { code: 1, stdout: '' }
        } } as any)
      assert.deepEqual(report.engineSwaps?.map(entry => entry.id), [String(id)])
      assert.match(report.engineSwaps?.[0]?.reason ?? '', /lock/i)
      assert.deepEqual(JSON.parse(read(stateFile)).agents[id], checkpoint)
    }
    // Only the agent whose installer is running waits. The other one is looked after as usual.
    assert.deepEqual(starts, [second], r.log.join('\n'))
  } finally { child.kill('SIGKILL'); await exited }
  await sweep()
  assert.equal(attempts, 0)
  clock += 61 * 60_000
  await sweep()
  assert.equal(attempts, 1)
})

for (const replace of ['move', 'delete']) {
  test('The agent lock survives state directory ' + replace + ' and an alias', { timeout: 15000 }, async t => {
    const r = await rig(t)
    publishRecipe(r)
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    r.mode.beforeBinding = async () => { entered.resolve(); await release.promise }
    const holder = startHelper(t, r)
    await entered.promise
    try {
      const alias = join(r.home, 'state-alias')
      symlinkSync(r.stateDir, alias, 'dir')
      if (replace === 'move') renameSync(r.stateDir, r.stateDir + '.old')
      else rmSync(r.stateDir, { recursive: true })
      const { runEngineSwaps } = await import('../lib/watcher-engine-swap.mjs')
      const missing = new Map()
      await runEngineSwaps(r.ctx, [{ ...r.row, stateDir: alias }], missing)
      assert.match(missing.get(String(id)) ?? '', /lock/i)
      assert.equal(existsSync(r.stateDir), false)
      publishRecipe(r)
      const waits = new Map()
      await runEngineSwaps({ ...r.ctx, env: { AGENT_ENGINE_SWAP: 'false' } }, [{ ...r.row, stateDir: alias }], waits)
      const report = await runKeepAliveSweep({ ...keepAliveContext(r), env: { AGENT_ENGINE_SWAP: 'false' } } as any)
      assert.match(waits.get(String(id)) ?? '', /lock/i)
      assert.match(report.engineSwaps?.[0]?.reason ?? '', /lock/i)
      assert.equal(existsSync(join(alias, 'engine-swap.json')), false)
    } finally {
      if (replace === 'delete') holder.child.kill('SIGKILL')
      release.resolve()
      await holder.exited
    }
    assert.equal(existsSync(join(r.stateDir, 'engine-swap.json')), false, 'a stale holder cannot publish')
    const report = await runKeepAliveSweep({ ...keepAliveContext(r), env: { AGENT_ENGINE_SWAP: 'false' } } as any)
    assert.equal(report.engineSwaps, undefined)
  })
}

test('The retry charge survives Helper death inside installer dispatch', async t => {
  const r = await rig(t), time = Date.now()
  publishRecipe(r)
  await r.ctx.engineServices().stop(claude)
  await repairSweep(t, r, 'crash-dispatch', 'false', time)
  assert.ok(Number(read(join(r.home, 'installer-pid'))) > 0)
  const state = JSON.parse(read(join(r.home, '.bgos-agent/watcher/keepalive-state.json')))
  assert.equal(state.agents[id].lastInstallAt, new Date(time).toISOString())
  assert.deepEqual((await repairSweep(t, r, '', 'false', time + 60000)).starts, [])
  assert.deepEqual((await repairSweep(t, r, '', 'false', time + 61 * 60000)).starts, [claude])
})

function stageInstaller(r: Rig) {
  const dist = join(r.codexHome, 'runtime/node_modules/codex-channel-bgos/dist')
  const label = 'ai.hoai.codex.' + createHash('sha256').update(r.codexHome).digest('hex').slice(0, 16)
  put(join(dist, '../package.json'), { type: 'module' })
  put(join(dist, 'cli.js'), '')
  put(join(dist, 'setup/background-service.js'), `
    import { mkdirSync, writeFileSync } from 'node:fs'
    import { dirname, join } from 'node:path'
    export async function installBackgroundService(home, deps) {
      const plist = join(deps.userHome, 'Library/LaunchAgents', '${label}.plist')
      mkdirSync(dirname(plist), { recursive: true })
      writeFileSync(plist, '<key>RunAtLoad</key><true/>')
      deps.run('launchctl', ['bootstrap', 'gui/501', plist])
    }
  `)
  return join(r.home, 'Library/LaunchAgents', label + '.plist')
}

for (const selected of [claude, codex]) {
  test('A binding flip during ' + selected + ' repair stops the dispatched process', async t => {
    const r = await rig(t)
    publishRecipe(r)
    put(join(r.codexHome, 'agent.json'), { ...JSON.parse(read(join(r.codexHome, 'agent.json'))), workdir: r.cwd })
    await r.ctx.engineServices().stop(claude)
    stageInstaller(r)
    r.tap(selected)
    r.mode.emptyWork = true
    const started = performance.now()
    const result = await repairSweep(t, r, 'flip-dispatch', 'true')
    assert.deepEqual(result.starts, [selected])
    assert.equal(r.children.has(selected), false)
    t.diagnostic(selected + ' stopped within ' + Math.ceil(performance.now() - started) + ' ms including Helper startup')
    await repairSweep(t, r, '', 'true')
    assert.deepEqual([...r.children.keys()], [other(selected)])
  })
}

test('A Helper losing its lease after linking removes its own published plist', async t => {
  const r = await rig(t)
  publishRecipe(r)
  put(join(r.codexHome, 'agent.json'), { ...JSON.parse(read(join(r.codexHome, 'agent.json'))), workdir: r.cwd })
  await r.ctx.engineServices().stop(claude)
  r.tap(codex)
  r.mode.emptyWork = true
  const plist = stageInstaller(r)
  const result = await repairSweep(t, r, 'post-link', 'true')
  assert.equal(result.injected, true)
  assert.deepEqual(result.starts, [])
  assert.equal(existsSync(plist), false)
})

test('A Darwin owner sweep retires an unselected login definition', async t => {
  const r = await rig(t)
  publishRecipe(r)
  await r.ctx.engineServices().stop(claude)
  const plist = stageInstaller(r)
  put(plist, '<key>RunAtLoad</key><true/>')
  r.mode.emptyWork = true
  await repairSweep(t, r, '', 'true')
  assert.equal(existsSync(plist), false)
})

for (const [cold, name, options] of [
  [false, 'replaces a damaged state document', { flag: 'false' }],
  [true, 'preserves lazy state creation', { flag: 'false' }],
  // The Helper creates the document at boot. One failed write must not switch keep-alive off until its next restart.
  [true, 'recovers when the switch is on and the first state write fails', { refuseFirstState: true }],
] as const) {
  test('The first heartbeat ' + name, async t => {
    const r = await rig(t), path = join(r.home, '.bgos-agent/watcher/keepalive-state.json')
    if (cold) rmSync(path)
    else put(path, '{')
    const beats: any[] = []
    const server = createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      if (req.url?.includes('/integrations/heartbeat')) beats.push({ exists: existsSync(path), health: JSON.parse(body).env.watcherHealth.keepAlive })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ enabled: false, assistantIds: [], frames: [] }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
    writeWatcherCredentials(r.home, { pairingId: 3, token: 'watcher-fixture', backendUrl: 'http://127.0.0.1:' + (server.address() as any).port, machineId: 'fixture' }, nodeFs())
    const child = fork(join(import.meta.dirname, 'fixtures/engine-swap-heartbeat.ts'), [], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    const exited = once(child, 'exit')
    child.send({ singleSweep: true, home: r.home, time: Date.now(), ...options })
    assert.deepEqual(await exited, [0, null])
    assert.equal(beats.length, 1)
    assert.equal(beats[0].exists, !cold)
    assert.equal(beats[0].health?.stateError, undefined)
    assert.equal(JSON.parse(read(path)).enabled, false)
  })
}

test('A later read failure preserves the charged checkpoint and blocks dispatch and later writes', async t => {
  const r = await rig(t)
  publishRecipe(r)
  await r.ctx.engineServices().stop(claude)
  const result = await repairSweep(t, r, 'late-read')
  assert.equal(result.injected, true)
  assert.equal(result.writes, 1)
  assert.deepEqual(result.starts, [])
  assert.match(result.report.stateError, /read/)
  const saved = JSON.parse(read(join(r.home, '.bgos-agent/watcher/keepalive-state.json')))
  assert.ok(saved.agents[id].lastInstallAt)
})

test('A missing installer executable refunds the durable charge', async t => {
  const r = await rig(t), time = Date.now()
  publishRecipe(r)
  await r.ctx.engineServices().stop(claude)
  const failure = await repairSweep(t, r, 'missing-executable', 'false', time)
  assert.match(failure.report.agents[0].reason, /install_failed:.*spawn/)
  assert.deepEqual(failure.starts, [])
  const saved = JSON.parse(read(join(r.home, '.bgos-agent/watcher/keepalive-state.json')))
  assert.equal(saved.agents[id].lastInstallAt, undefined)
  assert.deepEqual((await repairSweep(t, r, '', 'false', time + 60000)).starts, [claude])
})

for (const selected of [codex, claude]) {
  test('The next owner sweep converges after a settled ' + selected + ' binding changes', async t => {
    const r = await rig(t)
    publishRecipe(r)
    put(join(r.codexHome, 'agent.json'), { ...JSON.parse(read(join(r.codexHome, 'agent.json'))), workdir: r.cwd })
    for (const source of selected === claude ? [claude, codex] : [claude]) {
      r.tap(source)
      await r.tick()
      await r.receipt(other(source))
      await r.tick()
    }
    await r.ctx.engineServices().stop(selected)
    stageInstaller(r)
    r.mode.emptyWork = true
    assert.deepEqual((await repairSweep(t, r, '', 'true')).starts, [selected])
    const superseded = r.children.get(selected)!.pid!
    r.tap(other(selected))
    const flipped = performance.now()
    // Check both authenticated pairing views while the superseded PID is live.
    for (const engine of [claude, codex]) {
      const token = engine === claude ? 'fixture-claude-pair' : 'fixture-codex-pair'
      const me = await r.ctx.swapClient(token).get('integrations/me')
      assert.deepEqual(me.json.assistants, engine === selected ? [] : [{ assistant_id: id, agent_route: route }])
    }
    const wait = Number(process.env.SWAP_SWEEP_DELAY_MS ?? 0)
    if (wait) await new Promise(done => setTimeout(done, wait))
    assert.deepEqual((await repairSweep(t, r, '', 'true')).starts, [other(selected)])
    assert.equal(keepAliveContext(r).pidAlive(superseded), false)
    assert.deepEqual([...r.children.keys()], [other(selected)])
    t.diagnostic(selected + ' flip to one selected PID in ' + Math.ceil(performance.now() - flipped) + ' ms including ' + wait + ' ms between sweeps')
  })
}

for (const point of ['accepted handover', 'confirmed stop']) {
  for (const fault of ['404', '500', 'slow', 'missing']) {
    for (const source of [claude, codex]) {
      test('One owner sweep recovers ' + source + ' after ' + point + ' with ' + fault + ' old status', async t => {
        const r = await rig(t)
        if (source === codex) {
          r.tap()
          await r.tick()
          await r.receipt(codex)
          await r.tick()
        }
        const swap = r.tap(source), target = other(source)
        const sourceDir = source === codex ? r.codexHome : r.stateDir
        publishRecipe(r)
        const pid = r.children.get(source)!.pid!
        const helper = startHelper(t, r, async () => {
          if (r.state() === 'starting' && (point === 'accepted handover' || !r.children.size)) {
            helper.child.kill('SIGKILL')
            await helper.exited
          }
        })
        assert.deepEqual(await helper.exited, [null, 'SIGKILL'])
        assert.equal(r.children.has(source), point === 'accepted handover')
        if (fault === 'missing') {
          // Previous versioned Helpers put the screened note beside its digest.
          const journal = savedJournal(r)
          delete journal.swap.note
          put(join(r.stateDir, 'engine-swap.json'), journal)
        } else {
          rmSync(join(sourceDir, 'engine-swap-handover.json'), { force: true })
          rmSync(join(sourceDir, 'engine-swap-facts.json'))
        }
        const clientFor = r.ctx.swapClient
        let historicalReads = 0
        r.ctx.swapClient = token => {
          const client = clientFor(token), get = client.get
          client.get = async path => {
            if (fault === 'missing' && path.endsWith('/work')) throw Error('No work endpoint')
            if (!path.endsWith('/' + swap)) return get(path)
            historicalReads++
            if (fault === 'slow') await new Promise(done => setTimeout(done, 150))
            if (fault === 'missing') throw Error('No status endpoint')
            return { ok: false, status: fault === '404' ? 404 : 500, json: null, text: '', error: null }
          }
          return client
        }
        await runKeepAliveSweep(keepAliveContext(r) as any)
        assert.deepEqual([...r.children.keys()], [target])
        assert.equal(keepAliveContext(r).pidAlive(pid), false)
        assert.equal(historicalReads, 0)
        await r.receipt(target)
        r.ctx.swapClient = clientFor
        await r.tick()
        assert.equal(savedJournal(r).settled.at(-1), swap)
      })
    }
  }
}

test('A waiting journal repairs the process before reading any historical work or status', async t => {
  const r = await rig(t)
  const swap = r.tap()
  await r.tick()
  assert.equal(savedJournal(r).swap.phase, 'waiting')
  const original = r.children.get(codex)!.pid!
  r.undo()
  const clientFor = r.ctx.swapClient
  const historical: string[] = []
  r.ctx.swapClient = token => {
    const client = clientFor(token), get = client.get
    client.get = async path => {
      if (path === 'integrations/me') return get(path)
      historical.push(path)
      throw Error('The old endpoint is unavailable')
    }
    return client
  }
  await r.tick()
  assert.deepEqual([...r.children.keys()], [claude])
  assert.equal(keepAliveContext(r).pidAlive(original), false)
  assert.deepEqual(historical, [])
  assert.equal(savedJournal(r).swap.id, swap)
  r.ctx.swapClient = clientFor
  await r.tick()
  assert.deepEqual(savedJournal(r).settled, [swap])
})

test('An early unversioned journal recovers the selected service with its pinned session', async t => {
  const r = await rig(t), swap = r.tap()
  const helper = startHelper(t, r, async () => {
    if (!r.children.size) {
      helper.child.kill('SIGKILL')
      await helper.exited
    }
  })
  assert.deepEqual(await helper.exited, [null, 'SIGKILL'])
  put(join(r.stateDir, 'engine-swap.json'), { engine: null, edits: [], settled: [],
    swap: { id: swap, from: claude, to: codex, phase: 'handover', sessionId: pin, touched: true } })
  put(join(r.stateDir, 'engine-swap-facts.json'), '{')
  r.mode.unknownId = r.mode.emptyWork = true
  await r.tick()
  assert.deepEqual([...r.children.keys()], [codex])
  await r.receipt(codex)
  assert.equal(savedJournal(r).swap.id, swap)
})

test('A previous journal recovers its staged note after the source copy was removed', async t => {
  const r = await rig(t), id = r.tap()
  const helper = startHelper(t, r, async method => {
    if (method === 'start') {
      helper.child.kill('SIGKILL')
      await helper.exited
    }
  })
  assert.deepEqual(await helper.exited, [null, 'SIGKILL'])
  assert.equal(r.children.size, 0)
  const journal = savedJournal(r)
  assert.equal(journal.swap.phase, 'start')
  const staged = join(r.cwd, '.bgos-handover-' + id + '.json')
  const original = read(staged)
  // The filesystem publication can finish just before the phase checkpoint.
  journal.swap.phase = 'prepare'
  delete journal.swap.launchAttempted
  delete journal.swap.launchId
  delete journal.swap.note
  put(join(r.stateDir, 'engine-swap.json'), journal)
  const pending = join(r.codexHome, 'engine-swap-pending.json')
  rmSync(pending)
  assert.equal(existsSync(join(r.stateDir, 'engine-swap-handover.json')), false)
  put(join(r.stateDir, 'engine-swap-facts.json'), '{')
  r.mode.unknownId = r.mode.emptyWork = true
  await r.tick()
  assert.deepEqual([...r.children.keys()], [codex])
  assert.equal(savedJournal(r).swap.phase, 'start')
  assert.equal(JSON.parse(read(pending)).launchId, savedJournal(r).swap.dispatchId)
  assert.equal(read(staged), original)
  await r.receipt(codex)
})

test('The fresh binding retires the superseded PID within one owner sweep when the swap returns 404', async t => {
  const r = await rig(t)
  r.tap()
  let launched = false
  const helper = startHelper(t, r, async method => {
    if (method === 'start') launched = true
    if (method === 'generation' && launched) helper.child.kill('SIGKILL')
  })
  await helper.exited
  const before = savedJournal(r)
  assert.equal(before.swap.phase, 'start')
  assert.ok(r.children.has(codex))
  const pid = r.children.get(codex)!.pid!
  r.undo()
  r.mode.unknownId = true
  const at = performance.now()
  const interval = Number(process.env.SWAP_TEST_SWEEP_DELAY_MS ?? 0)
  if (interval) await new Promise(done => setTimeout(done, interval))
  const sweepAt = performance.now()
  await r.tick()
  assert.equal(keepAliveContext(r).pidAlive(pid), false)
  assert.deepEqual([...r.children.keys()], [claude])
  const after = savedJournal(r)
  assert.equal(after.lastLaunch.engine, claude)
  assert.notEqual(after.lastLaunch.launchId, before.lastLaunch.launchId)
  assert.deepEqual({ ...after, lastLaunch: before.lastLaunch }, before)
  t.diagnostic('404 binding recovery in one sweep, ' + Math.ceil(performance.now() - sweepAt) + ' ms, ' + Math.ceil(performance.now() - at) + ' ms from flip')
})

for (const fault of ['crash-dispatch', 'installer-error']) {
  test('Missing Codex registration keeps its retry charge after ' + fault, async t => {
    const r = await rig(t), time = Date.now()
    publishRecipe(r)
    put(join(r.codexHome, 'agent.json'), { ...JSON.parse(read(join(r.codexHome, 'agent.json'))), workdir: r.cwd })
    await r.ctx.engineServices().stop(claude)
    r.tap(codex)
    r.mode.emptyWork = true
    const plist = stageInstaller(r)
    if (process.env.SWAP_TEST_CONNECTOR) {
      const pkg = join(r.codexHome, 'runtime/node_modules/codex-channel-bgos')
      rmSync(pkg, { recursive: true })
      symlinkSync(process.env.SWAP_TEST_CONNECTOR, pkg, 'dir')
    }
    await repairSweep(t, r, fault, 'true', time)
    if (fault === 'crash-dispatch') {
      assert.ok(Number(read(join(r.home, 'installer-pid'))) > 0)
      rmSync(plist, { force: true })
    } else {
      assert.equal(existsSync(plist), false)
      await r.ctx.engineServices().stop(codex)
    }
    const saved = JSON.parse(read(join(r.home, '.bgos-agent/watcher/keepalive-state.json')))
    assert.equal(saved.agents[id]?.lastInstallAt, new Date(time).toISOString())
    assert.deepEqual((await repairSweep(t, r, '', 'true', time + 60000)).starts, [])
    assert.deepEqual((await repairSweep(t, r, '', 'true', time + 61 * 60000)).starts, [codex])
    if (process.env.SWAP_TEST_CONNECTOR) assert.match(read(plist), /<key>RunAtLoad<\/key>\s*<true\s*\/>/)
  })
}

for (const fault of ['restored-link', 'restore-final', 'restore-replaced']) {
  test('Darwin verifies the restored parked plist at ' + fault, async t => {
    const r = await rig(t)
    publishRecipe(r)
    put(join(r.codexHome, 'agent.json'), { ...JSON.parse(read(join(r.codexHome, 'agent.json'))), workdir: r.cwd })
    await r.ctx.engineServices().stop(claude)
    r.tap(codex)
    r.mode.emptyWork = true
    const plist = stageInstaller(r)
    mkdirSync(dirname(plist), { recursive: true })
    const published = process.env.SWAP_TEST_CONNECTOR
    const xml = published
      ? (await import(join(published, 'dist/setup/background-service.js'))).renderLaunchAgent(process.execPath,
          join(r.codexHome, 'runtime/node_modules/codex-channel-bgos/dist/cli.js'), r.codexHome)
      : '<plist version="1.0"><dict><key>RunAtLoad</key><true/></dict></plist>'
    put(plist.replace('/LaunchAgents/', '/.hoai-paused-agents/'), xml)
    const result = await repairSweep(t, r, fault, 'true')
    assert.equal(result.injected, true)
    assert.deepEqual(result.starts, fault === 'restored-link' ? [] : [codex])
    if (fault === 'restore-replaced') {
      assert.equal(read(plist), 'new owner')
      assert.equal(statSync(plist).mode & 0o777, 0o640)
    } else assert.equal(existsSync(plist), false)
  })
}

for (const check of ['fresh launch before dispatch', 'late receipt', 'malformed receipt', 'superseded journal', 'current receipt']) {
  test('Replacement target uses its own generation: ' + check, async t => {
    const r = await rig(t)
    const swapId = r.tap()
    await r.tick()
    await r.receipt(codex)
    const first = savedJournal(r).swap
    const answer = join(r.codexHome, 'engine-swap-answer.json')
    const oldReceipt = read(answer)
    const services = r.ctx.engineServices()
    await services.stop(codex)
    const start = services.start
    let atDispatch: any
    services.start = async engine => {
      atDispatch = { journal: savedJournal(r).swap, marker: JSON.parse(read(join(r.codexHome, 'engine-swap-pending.json'))) }
      await start(engine)
    }
    await r.tick()
    const current = savedJournal(r).swap
    assert.notEqual(r.children.get(codex)?.pid, first.generation.pid)
    if (check === 'fresh launch before dispatch') {
      assert.notEqual(atDispatch.journal.launchId, first.launchId)
      assert.equal(atDispatch.marker.launchId, atDispatch.journal.launchId)
      assert.equal(current.generation.pid, r.children.get(codex)?.pid)
    } else if (check !== 'current receipt') {
      if (check === 'superseded journal') {
        await r.receipt(codex)
        const journal = savedJournal(r)
        journal.lastLaunch.launchId = randomUUID()
        put(join(r.stateDir, 'engine-swap.json'), journal)
      } else put(answer, check === 'late receipt' ? oldReceipt : '{')
      await r.tick()
      assert.equal(r.state(), 'waiting_for_answer')
      assert.deepEqual([...r.children.keys()], [codex])
      assert.equal(r.posts.some(p => p.op === 'failed' || p.op === 'answer'), false)
    } else {
      await r.receipt(codex)
      await r.tick()
      assert.equal(r.state(), 'done')
      assert.deepEqual(savedJournal(r).settled, [swapId])
    }
  })
}
