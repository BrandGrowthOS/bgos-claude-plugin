/**
 * A whole move on one clock: the real Helper loop (runWatcher) and the real
 * swap step, against a stand in server that keeps the server's two limits,
 * two minutes to hand over and two minutes to start and answer. Engines are
 * a word in a variable: a stop and a start only cost time.
 */
import './real-os-sentinel.ts'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { TestContext } from 'node:test'
import { captureEngineSwapLaunch } from '../../lib/engine-swap-answer.mjs'
import { privateWrite } from '../../lib/engine-swap-files.mjs'
import { nodeFs } from '../../lib/watcher-bundle.mjs'
import { runWatcher } from '../../lib/watcher-core.mjs'
import { runSwapLook } from '../../lib/watcher-keepalive.mjs'
import { writeWatcherCredentials } from '../../lib/watcher-service.mjs'
import { buildLaunchRecipe } from '../../lib/agent-inventory.mjs'

const claude = 'claude-code', codex = 'codex'
const id = 31, route = 'fixture-route'
const pin = 'dddddddd-0000-4000-8000-000000000031'
const LIMIT_MS = 2 * 60_000
/** What stopping the running agent costs. */
const STOP_MS = 10_000

export type Move = {
  /** The owner taps just after the Helper looked, so the whole wait for its next look counts. */
  tapRightAfterALook?: boolean
  startMs: number
  answerMs: number
  /** The switch, as the Helper's environment says it. */
  flag?: string
  /** The running agent never comes to rest, and the server never gives up. */
  stuck?: boolean
  /** An earlier Helper left a journal with a move still open. */
  openJournal?: boolean
  /** How long the Helper runs. */
  forMs?: number
}

export async function moveWithClock(t: TestContext, { tapRightAfterALook = false, startMs, answerMs, flag = 'true', stuck = false, openJournal = false, forMs = 15 * 60_000 }: Move) {
  const home = mkdtempSync(join(tmpdir(), 'swap-clock-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const put = (path: string, value: string | object) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
  }
  const cwd = join(home, 'workspace'), stateDir = join(home, '.bgos-agent', String(id))
  const codexHome = join(home, '.codex-bgos', 'agents', String(id))
  const backendUrl = 'http://fixture.invalid'
  put(join(home, '.bgos-agent', 'credentials-31.json'), { assistantId: id, backendUrl, pairingToken: 'fixture-claude-pair', pairingId: 1, userId: 'fixture' })
  put(join(codexHome, 'agent.json'), { assistantId: id, name: 'Fixture', baseUrl: backendUrl, workdir: join(codexHome, 'workspace'), route })
  put(join(codexHome, 'secrets', 'bgos.json'), { baseUrl: backendUrl, pairingToken: 'fixture-codex-pair', pairingId: 2, userId: 'fixture' })
  put(join(stateDir, 'launch.json'), buildLaunchRecipe({ assistantId: String(id), cwd, argv: [], installMethod: 'marketplace', pluginRoot: home, node: process.execPath, startedAt: 'x', pid: 1 }))
  put(join(stateDir, 'session-id'), pin)
  put(join(cwd, '.bgos-agent-id'), String(id))
  put(join(stateDir, 'engine-swap-facts.json'), { assistantId: id, engine: claude, sessionId: pin, taskTitle: '', branch: '', files: [], openQuestions: [], handledUpTo: 200 })
  if (openJournal) put(join(stateDir, 'engine-swap.json'), { schemaVersion: 1, engine: null, edits: [], settled: [], swap: { id: randomUUID(), from: claude, to: codex, phase: 'handover' } })
  writeWatcherCredentials(home, { pairingId: 3, token: 'fixture-watcher', backendUrl, machineId: 'fixture' }, nodeFs())

  const start = Date.parse('2026-12-01T12:00:00.000Z')
  const swapId = randomUUID()
  let now = start, state = 'idle', createdAt = 0, switchedAt = 0
  let running: string | null = claude, generation = { pid: process.pid, bootId: randomUUID() }
  let receipt: { at: number; write(): void } | null = null
  /** Every look, and every wait for a job, in seconds from the start. */
  const looks: number[] = [], waits: Array<{ at: number; seconds: number }> = []
  const seconds = () => Math.round((now - start) / 1000)
  function pass(ms: number) {
    now += ms
    if (receipt && now >= receipt.at) { receipt.write(); receipt = null }
    if (stuck) return
    if (state === 'handing_over' && now - createdAt > LIMIT_MS) state = 'not_done'
    if (['starting', 'waiting_for_answer'].includes(state) && now - switchedAt > LIMIT_MS) state = 'not_done'
  }
  const tap = () => { state = 'handing_over'; createdAt = now }

  const services = {
    running: async (engine: string) => running === engine,
    stopped: async (engine: string) => running !== engine,
    ready: async () => true,
    idle: async () => !stuck,
    generation: async () => generation,
    stamp: async () => ({ ...generation, epoch: pin }),
    pause: async () => { pass(STOP_MS); running = null },
    stopUnselected: async () => { pass(STOP_MS); running = null },
    start: async (engine: string) => {
      generation = { pid: process.pid, bootId: randomUUID() }
      const dir = engine === codex ? codexHome : stateDir
      const capture = captureEngineSwapLaunch(dir, engine, id, generation)
      pass(startMs)
      running = engine
      if (capture) receipt = { at: now + answerMs, write: () => privateWrite(join(dir, 'engine-swap-answer.json'),
        JSON.stringify({ ...capture.launch, turnId: randomUUID(), completed: true })) }
    },
  }

  const answer = (path: string, method: string, engine: string | undefined, body: { note?: unknown } | undefined): [unknown, number?] => {
    if (path === 'integrations/me') {
      const bound = ['starting', 'waiting_for_answer', 'done'].includes(state) ? codex : claude
      return [{ pairing_id: engine === claude ? 1 : 2, user_id: 'fixture', assistants: engine === bound ? [{ assistant_id: id, agent_route: route }] : [] }]
    }
    const [, op] = path.replace('integrations/engine-swaps/', '').split('/')
    const base = { assistantId: id, swapId }
    if (path.endsWith('/work')) {
      if (engine === claude) looks.push(seconds())
      if (state === 'handing_over' && engine === claude) return [[{ ...base, op: 'handover', to: codex }]]
      if (['starting', 'waiting_for_answer'].includes(state))
        return [[engine === claude ? { ...base, op: 'stop' } : { ...base, op: 'start', agentRoute: route, note: handed }]]
      if (state === 'not_done') return [[engine === claude ? { ...base, op: 'start', back: true, agentRoute: route, note: null } : { ...base, op: 'stop' }]]
      return [[]]
    }
    if (method === 'POST') {
      if (op === 'handover' && state === 'handing_over') { handed = body?.note; state = 'starting'; switchedAt = now }
      else if (op === 'started' && state === 'starting') state = 'waiting_for_answer'
      else if (op === 'answer' && state === 'waiting_for_answer') state = 'done'
      else if (op === 'failed' && ['starting', 'waiting_for_answer'].includes(state)) state = 'not_done'
      else return [{}, 409]
    }
    return [{ id: swapId, assistantId: id, from: claude, to: codex, state, route, fromPairingId: 1, toPairingId: 2,
      ...(state === 'not_done' ? { returned: 'done', reason: 'no_answer' } : {}) }]
  }
  let handed: unknown = null
  const STOP = Error('the clock ran out')
  const keys: Record<string, string> = { 'fixture-claude-pair': claude, 'fixture-codex-pair': codex }
  const fetch = async (url: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) => {
    const at = new URL(url), path = at.pathname.replace('/api/v1/', '')
    const send = (value: unknown, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(value) })
    if (path === 'integrations/machine-rpc/pending') {
      const wait = Number(at.searchParams.get('wait'))
      // A touch inside a look or a sweep asks without waiting.
      if (wait > 0) waits.push({ at: seconds(), seconds: wait })
      // The loop backs off on a failed poll, and its sleep below ends the run.
      if (now - start >= forMs) throw STOP
      pass(Math.max(wait, 1) * 1000)
      return send({ frames: [] })
    }
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]))
    const engine = keys[headers['x-bgos-pairing'] ?? '']
    if (path === 'integrations/me' || path.startsWith('integrations/engine-swaps/')) {
      const [value, status] = answer(path, init.method ?? 'GET', engine, init.body ? JSON.parse(init.body) : undefined)
      return send(value, status)
    }
    return send({})
  }

  let sweeps = 0
  const look = (ctx: object, ids: Set<string>) => runSwapLook({ ...ctx, engineServices: () => services }, ids)
  const deps = {
    home, env: { USER: 'fixture', AGENT_ENGINE_SWAP: flag }, platform: process.platform, fetch, fs: nodeFs(), once: false,
    now: () => now, sleep: async () => { throw STOP }, nodePath: process.execPath, uid: 501, username: 'fixture',
    exec: async () => ({ code: 0, stdout: '', stderr: '', error: null, timedOut: false }),
    execSync: () => ({ code: 1, stdout: '' }), spawnDetached: () => { throw Error('nothing is started here') },
    pidAlive: () => false, readClaudeAccount: () => ({ ok: false, why: 'no_reader' }), hasTmux: false, hasScript: false,
    supervisorLock: { verify() {} }, pluginRootOverride: join(import.meta.dirname, '..', '..'), echo: () => {},
    windowsPass: async () => ({ memory: {}, report: { mode: 'none', reason: 'unsupported' } }),
    // The minute's own sweep, cut down to its swap step: the rest of it has nothing to do with a move.
    keepAliveSweep: async (ctx: object) => {
      if (flag === 'true') await look(ctx, new Set([String(id)]))
      // The first look is the boot's own. From the second on the loop is in its ordinary beat.
      if (++sweeps === 2 && tapRightAfterALook) tap()
      return { enabled: false, agents: [] }
    },
    swapLook: look,
  }
  await runWatcher(deps as never).catch((error: unknown) => { if (error !== STOP) throw error })
  return { state, looks: [...new Set(looks)], waits, home, stateDir }
}
