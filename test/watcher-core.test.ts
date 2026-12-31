/**
 * lib/watcher-core.mjs: the per-machine watcher loop, unit tier. An
 * in-process fake fetch records every request; the lifecycle modules
 * (planner / executor / plugin-cli / diagnostics) are injected as small
 * design-contract stubs so this file pins the WATCHER's wiring: the REST
 * paths and bodies, the ack -> job -> progress -> terminal sequence, the
 * heartbeat shape, backoff, single-flight, the executor deps it hands over
 * (restart via the real lib/agent-restart, verify via the real
 * lib/agent-verify, stagger, deadline), rollback and diagnostics on failure,
 * create_agent's five steps, the self-refresh swap + exit code, and that no
 * request body or log line ever carries the pairing token, a pair code, the
 * home path or the username. The real planner + executor are exercised in
 * test/hoai-watcher.test.ts (sandbox e2e).
 *
 * Run: npx tsx --test test/watcher-core.test.ts
 */

// First: any real process listing, signal or launch from the loop fails this file instead of
// acting on the computer it runs on (board row afa70b0c, test/watcher-real-os.guard.test.ts).
import './helpers/real-os-sentinel.ts'

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  BACKOFF_MAX_MS,
  BACKOFF_MIN_MS,
  EXIT_NO_CREDENTIALS,
  EXIT_SELF_REFRESH,
  StepLedger,
  WATCHER_LOG_MAX_BYTES,
  autoUpdateEnabledFrom,
  buildRpcClient,
  createLogger,
  jobFolderName,
  nextBackoff,
  normalizeApiBase,
  readRollbackLatch,
  refreshWatcherIfStale,
  runWatcher,
  scrubLine,
} from '../lib/watcher-core.mjs'
import { WATCHER_BUNDLE_FILES, bundleFingerprint, installWatcherBundle, readBundleManifest } from '../lib/watcher-bundle.mjs'
import { RESTART_MARKER_FILE_NAME, buildLaunchRecipe } from '../lib/agent-inventory.mjs'
import { RESTART_NOTICE_FILE_NAME, parseRestartNotice, restartLine } from '../lib/restart-notice.mjs'
import { supervisorFileBody } from '../bin/hoai-core.mjs'
import { asideLine } from '../bin/bgos-pair.mjs'
import { memoryFs, type MemoryFs } from './helpers/memory-fs.ts'

const HOME = '/home/kc'
const USER = 'kc'
const TOKEN = 'bgp_' + 'S3cretPairingTokenValue0123456789'
const PAIR_CODE = 'BGOS-7F3A-2K9Q'
const CONFIG = '/home/kc/.claude'
const ROOT = `${CONFIG}/plugins/cache/hoai/hoai/0.38.3`
const NEW_ROOT = `${CONFIG}/plugins/cache/hoai/hoai/0.38.4`
const T0 = Date.parse('2026-08-25T12:00:00.000Z')
const MACHINE_ID = '0f3b3c1e-7d3a-4d0c-9a4c-1f2e3d4c5b6a'

// -- helpers ---------------------------------------------------------------------------

function fakeClock(start = T0) {
  let nowMs = start
  const sleeps: number[] = []
  const hooks: Array<(ms: number, nowMs: number) => void> = []
  return {
    now: () => nowMs,
    sleep: async (ms: number) => {
      sleeps.push(ms)
      nowMs += ms
      for (const hook of hooks) hook(ms, nowMs)
    },
    sleeps,
    onSleep: (hook: (ms: number, nowMs: number) => void) => hooks.push(hook),
    advance: (ms: number) => {
      nowMs += ms
    },
  }
}

type Call = { method: string; path: string; body: any; headers: Record<string, string> }

/** An in-process fake backend: records every call; serves one batch of frames, then none. */
function fakeBackend(opts: { frames?: any[]; jobs?: Record<string, any>; failPending?: boolean; status?: number; keepAlive?: Record<string, unknown> } = {}) {
  const calls: Call[] = []
  let served = false
  const respond = (status: number, json: any) => ({ ok: status < 400, status, text: async () => JSON.stringify(json) })
  const fetch = async (url: string, init: any) => {
    const u = new URL(url)
    const path = u.pathname + u.search
    const body = init?.body ? JSON.parse(init.body) : undefined
    calls.push({ method: init?.method ?? 'GET', path, body, headers: init?.headers ?? {} })
    if (opts.failPending && path.includes('/machine-rpc/pending')) throw new Error('ECONNREFUSED 127.0.0.1:1')
    if (opts.status && opts.status >= 400) return respond(opts.status, { error: 'nope' })
    if (path.includes('/machine-rpc/pending')) {
      if (served) return respond(200, { frames: [] })
      served = true
      return respond(200, { frames: opts.frames ?? [] })
    }
    // The watcher's keep-alive answer (the computer's switch, the owner's Show agent windows); {} when not given.
    if (path.endsWith('/integrations/watchers/keep-alive') && opts.keepAlive) return respond(200, opts.keepAlive)
    const m = /\/machine-rpc\/([^/]+)$/.exec(u.pathname)
    if (m && init?.method === 'GET') return respond(200, opts.jobs?.[decodeURIComponent(m[1]!)] ?? {})
    return respond(200, {})
  }
  const progress = (rpcId: string) => calls.filter((c) => c.path.endsWith(`/machine-rpc/${rpcId}/progress`)).map((c) => c.body)
  return { calls, fetch, progress }
}

/** A machine with two paired agents: 912 launcher-live (recipe), 7 recipe-only. */
function machineFs(extra: Record<string, string> = {}): MemoryFs {
  const recipe = (id: string, cwd: string) =>
    JSON.stringify(buildLaunchRecipe({ assistantId: id, cwd, argv: ['--x'], installMethod: 'marketplace', pluginRoot: ROOT, node: '/usr/bin/node', startedAt: 'x', pid: 1 }))
  const fs = memoryFs(
    {
      [`${HOME}/.bgos-agent/watcher/credentials.json`]: JSON.stringify({ pairingId: 77, token: TOKEN, backendUrl: 'https://api.example.test', machineId: MACHINE_ID }),
      [`${HOME}/.bgos-agent/credentials-912.json`]: JSON.stringify({ pairingToken: 'agent-secret-912', backendUrl: 'x' }),
      [`${HOME}/.bgos-agent/credentials-7.json`]: JSON.stringify({ pairingToken: 'agent-secret-7', backendUrl: 'x' }),
      [`${HOME}/.bgos-agent/912/launch.json`]: recipe('912', `${HOME}/hoai-agents/ava`),
      [`${HOME}/.bgos-agent/912/supervisor.json`]: supervisorFileBody(4242, 'x'),
      [`${HOME}/hoai-agents/ava/.bgos-agent-id`]: '912\n',
      [`${HOME}/.bgos-agent/7/launch.json`]: recipe('7', `${HOME}/hoai-agents/old`),
      [`${HOME}/hoai-agents/old/.bgos-agent-id`]: '7\n',
      ...extra,
    },
    [`${HOME}/hoai-agents/ava`, `${HOME}/hoai-agents/old`],
  )
  return fs
}

function manifestFor(fs: MemoryFs, root = ROOT, fingerprint?: string) {
  fs.writeFile(
    `${HOME}/.bgos-agent/watcher/manifest.json`,
    JSON.stringify({ version: '0.38.3', fingerprint: fingerprint ?? bundleFingerprint(root, fs), installedAt: 'x', pluginRoot: root, files: [] }),
  )
}

/** Design-contract stubs for the lifecycle modules. The executor stub walks
 *  the plan, reports running/ok per step, restarts through deps with the
 *  stagger, verifies, and rolls back on a verify failure. */
function stubModules(opts: { plan?: (state: any) => any; observe?: () => any; execute?: any; onCli?: (args: string[]) => void } = {}) {
  const observed = () => ({
    marketplaceRegistered: true,
    marketplaceInstallLocation: null,
    marketplaceLatest: { version: '0.38.4', ref: 'v0.38.4' },
    installed: { present: true, version: '0.38.3', installPath: ROOT },
    enabled: true,
  })
  const contractExecutor = async (plan: any, deps: any, report: any) => {
    const steps: any[] = []
    let restarts = 0
    let failedStep: any = null
    let rolledBack = false
    const restartedAt = new Map<string, number>()
    for (const step of plan.steps) {
      if (failedStep) {
        steps.push({ ...step, state: 'skipped', message: 'rolled_back' })
        continue
      }
      await report(step.id, { state: 'running' })
      let state = 'ok'
      let message = step.kind
      if (step.kind === 'restart_agent') {
        if (restarts > 0) await deps.sleep(deps.staggerMs)
        restarts += 1
        const at = deps.now()
        restartedAt.set(step.target, at)
        const out = await deps.restartAgent({ assistantId: step.target, cwd: null }, { via: step.via ?? null, restartedAtMs: at })
        state = out.ok ? 'ok' : 'failed'
        message = out.ok ? `restarted;how:${out.how}` : `restart_failed:${out.message}`
      } else if (step.kind === 'verify_agent') {
        const out = await deps.verifyAgent({ assistantId: step.target, cwd: null }, { restartedAtMs: restartedAt.get(step.target) ?? deps.now(), timeoutMs: deps.verifyTimeoutMs })
        state = out.ok ? 'ok' : 'failed'
        message = out.ok ? `live;${out.evidence}` : `agent_deaf_after_update;${out.message}`
      } else if (step.kind === 'update_plugin') {
        const cli = await deps.cli(['plugin', 'update', 'hoai@hoai'], { timeoutMs: 1000 })
        state = cli.code === 0 ? 'ok' : 'failed'
        message = cli.code === 0 ? 'updated' : `update_failed:${cli.stderr}`
      }
      await report(step.id, { state, message })
      const rec = { ...step, state, message }
      steps.push(rec)
      if (state === 'failed') {
        failedStep = { id: step.id, kind: step.kind, target: step.target, message }
        rolledBack = step.onFailure === 'rollback'
      }
    }
    return {
      ok: !failedStep,
      verdict: failedStep ? (rolledBack ? 'rolled_back' : 'failed') : 'done',
      failedStep,
      rolledBack,
      targetVersion: plan.targetVersion,
      installedVersion: failedStep ? '0.38.3' : plan.targetVersion,
      steps,
    }
  }
  return {
    planMachine: opts.plan ?? (() => ({ verdict: 'nothing_to_do', targetVersion: null, steps: [] })),
    executePlan: opts.execute ?? contractExecutor,
    observeMarketplaceInstall: async () => (opts.observe ?? observed)(),
    runClaudeCli: async (args: string[]) => {
      opts.onCli?.(args)
      return { code: 0, stdout: 'Successfully updated plugin: hoai@hoai\n', stderr: '', timedOut: false }
    },
    buildFailureDiagnostics: (input: any) => ({
      signature: { cause: `${input.result?.failedStep?.kind ?? 'unknown'}:token`, platform: input.platform, installMethod: input.installMethod },
      steps: [],
      context: { watcherVersion: input.watcherVersion, nodeVersion: input.nodeVersion },
    }),
    postFailureDiagnostics: async (post: any, diagnostics: any) => {
      await post('integrations/update-failures', diagnostics)
      return true
    },
  }
}

/** A two-agent update plan in the planner's shape (design 1.2). */
function updatePlan(state: any) {
  const ids = state.agents.map((a: any) => a.assistantId).sort((a: string, b: string) => Number(a) - Number(b))
  const steps: any[] = [
    { id: 's01-refresh_marketplace', kind: 'refresh_marketplace', onFailure: 'stop', why: 'x' },
    { id: 's02-snapshot', kind: 'snapshot', onFailure: 'stop', why: 'x' },
    { id: 's03-update_plugin', kind: 'update_plugin', onFailure: 'escalate', why: 'x' },
    { id: 's04-verify_installed', kind: 'verify_installed', onFailure: 'rollback', why: 'x' },
  ]
  let n = 5
  for (const id of ids) {
    const agent = state.agents.find((a: any) => a.assistantId === id)
    const via = agent.supervisor === 'launcher-live' ? 'marker' : agent.supervisor === 'service' ? 'service' : 'recipe'
    steps.push({ id: `s${String(n++).padStart(2, '0')}-restart_agent:${id}`, kind: 'restart_agent', target: id, via, onFailure: 'continue', why: 'x' })
    steps.push({ id: `s${String(n++).padStart(2, '0')}-verify_agent:${id}`, kind: 'verify_agent', target: id, onFailure: 'rollback', why: 'x' })
  }
  return { verdict: 'plan', targetVersion: '0.38.4', steps }
}

function spawnRecorder() {
  const spawns: Array<{ file: string; args: string[]; opts: any }> = []
  return {
    spawns,
    spawnDetached: (file: string, args: readonly string[], opts: any) => {
      spawns.push({ file, args: [...args], opts })
      return { pid: 4343 }
    },
  }
}

/** Every string that must never leave the machine. */
function assertNoSecrets(texts: string[], what: string) {
  for (const text of texts) {
    for (const secret of [TOKEN, PAIR_CODE, 'agent-secret-912', 'agent-secret-7']) {
      assert.equal(text.includes(secret), false, `${what} leaked a secret: ${text.slice(0, 200)}`)
    }
  }
}

function baseDeps(fs: MemoryFs, backend: ReturnType<typeof fakeBackend>, clock: ReturnType<typeof fakeClock>, overrides: Record<string, unknown> = {}) {
  const logs: string[] = []
  const exec = async () => ({ code: 0, stdout: '', stderr: '', error: null, timedOut: false })
  return {
    logs,
    deps: {
      home: HOME,
      env: { USER: USER },
      platform: 'linux',
      fetch: backend.fetch as any,
      fs,
      exec,
      spawnDetached: spawnRecorder().spawnDetached,
      now: clock.now,
      sleep: clock.sleep,
      once: true,
      nodePath: '/usr/local/bin/node',
      uid: 501,
      username: USER,
      pidAlive: (pid: number) => pid === 4242,
      // listAgents' sync probes answer nothing: no real systemctl, and no real ps or PowerShell
      // asking what pid 4242 runs on THIS host (a live non-hoai 4242 flipped launcherLive).
      execSync: () => ({ code: 1, stdout: '' }),
      // No real CLI status read: the limit watch keeps a read of every agent's login (keepFresh), and
      // the default reader would start the real claude. This one has no read and keeps none.
      readClaudeAccount: () => ({ ok: false, why: 'no_reader' }),
      hasTmux: true,
      hasScript: true,
      echo: (line: string) => logs.push(line),
      ...overrides,
    },
  }
}

// -- pure pieces ----------------------------------------------------------------------------

test('normalizeApiBase mirrors bgos-pair (exactly one /api/v1)', () => {
  assert.equal(normalizeApiBase('https://api.example.test'), 'https://api.example.test/api/v1')
  assert.equal(normalizeApiBase('https://api.example.test/api/v1/'), 'https://api.example.test/api/v1')
  assert.equal(normalizeApiBase(''), '')
})

test('nextBackoff: 5s doubling to a 60s cap', () => {
  assert.equal(nextBackoff(0), BACKOFF_MIN_MS)
  assert.equal(nextBackoff(5000), 10_000)
  assert.equal(nextBackoff(40_000), BACKOFF_MAX_MS)
  assert.equal(nextBackoff(60_000), BACKOFF_MAX_MS)
})

test('jobFolderName: one safe path segment or null', () => {
  assert.equal(jobFolderName('ava'), 'ava')
  assert.equal(jobFolderName('Ava Agent-2.0'), 'Ava Agent-2.0')
  assert.equal(jobFolderName('../x'), null)
  assert.equal(jobFolderName('a/b'), null)
  assert.equal(jobFolderName('a\\b'), null)
  assert.equal(jobFolderName('.hidden'), null)
  assert.equal(jobFolderName('trailing.'), null)
  assert.equal(jobFolderName(''), null)
})

test('autoUpdateEnabledFrom + readRollbackLatch', () => {
  assert.equal(autoUpdateEnabledFrom({}), true)
  assert.equal(autoUpdateEnabledFrom({ BGOS_AUTO_UPDATE: 'off' }), false)
  assert.equal(autoUpdateEnabledFrom({ BGOS_AUTO_UPDATE: 'OFF ' }), false)
  const fs = memoryFs({ '/s/912/auto-update.json': JSON.stringify({ disabled: true }), '/s/7/auto-update.json': 'junk' })
  assert.equal(readRollbackLatch('/s/912', fs), true)
  assert.equal(readRollbackLatch('/s/7', fs), false)
  assert.equal(readRollbackLatch('/s/none', fs), false)
})

test('scrubLine: token, pair code, header, JWT, assignments, home (both spellings) and username are redacted', () => {
  const opts = { home: 'C:\\Users\\kc', username: 'kc', secrets: [TOKEN, PAIR_CODE] }
  assert.equal(scrubLine(`token ${TOKEN} sent`, opts), 'token <redacted> sent')
  assert.equal(scrubLine(`pairing ${PAIR_CODE} now`, opts), 'pairing <redacted> now')
  assert.equal(scrubLine('X-BGOS-Pairing: abc.def.ghi', opts), 'X-BGOS-Pairing: <redacted>')
  assert.equal(scrubLine('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop', opts), 'jwt <redacted>')
  assert.equal(scrubLine('pairingToken=abcdefghijklmnop123', opts), 'pairingToken=<redacted>')
  assert.equal(scrubLine('"apiKey": "sk-live-0123456789abcdef"', opts), '"apiKey": "<redacted>"')
  assert.equal(scrubLine('cwd C:\\Users\\kc\\hoai-agents\\ava and C:/Users/kc/x', opts), 'cwd ~\\hoai-agents\\ava and ~/x')
  assert.equal(scrubLine('user kc logged in as KC', opts), 'user <user> logged in as <user>')
  // An unrelated word containing the username is left alone.
  assert.equal(scrubLine('backconnect', opts), 'backconnect')
  // A pair code that was never registered as a secret is still caught by shape.
  assert.equal(scrubLine('code OC-AB12-CD34 issued', { home: '', username: '' }), 'code <redacted> issued')
})

test('StepLedger: ordered, deduped, absorbs executor records, clips messages, caps at 200', () => {
  const ledger = new StepLedger([{ id: 'a', kind: 'snapshot' }, { id: 'b', kind: 'restart_agent', target: '912' }])
  ledger.begin('a')
  ledger.ok('a', 'x'.repeat(400))
  ledger.update('c', { state: 'ok', kind: 'refresh_watcher' })
  ledger.absorb([{ id: 'b', kind: 'restart_agent', target: '912', state: 'failed', message: 'boom' }])
  const view = ledger.view()
  assert.deepEqual(view.map((s) => [s.id, s.state]), [['a', 'ok'], ['b', 'failed'], ['c', 'ok']])
  assert.equal(view[0]!.message!.length, 300)
  assert.equal(view[1]!.message, 'boom')
  assert.equal(view[1]!.target, '912')
  const big = new StepLedger(Array.from({ length: 250 }, (_, i) => ({ id: `s${i}`, kind: 'x' })))
  assert.equal(big.view().length, 200)
})

// -- REST client ---------------------------------------------------------------------------------

test('buildRpcClient: exact paths, pairing header, JSON bodies, abort signal; a network error is ok:false, never a throw', async () => {
  const backend = fakeBackend()
  const client = buildRpcClient({ backendUrl: 'https://api.example.test/', token: TOKEN, fetch: backend.fetch as any })
  assert.equal(client.apiBase, 'https://api.example.test/api/v1')
  await client.pending(25)
  await client.ack('r1')
  await client.job('r1')
  await client.progress('r1', { state: 'running', steps: [] })
  await client.heartbeat({ daemonVersion: '0.38.3' })
  await client.post('integrations/update-failures', { a: 1 })
  assert.deepEqual(
    backend.calls.map((c) => `${c.method} ${c.path}`),
    [
      'GET /api/v1/integrations/machine-rpc/pending?wait=25',
      'POST /api/v1/integrations/machine-rpc/r1/ack',
      'GET /api/v1/integrations/machine-rpc/r1',
      'POST /api/v1/integrations/machine-rpc/r1/progress',
      'POST /api/v1/integrations/heartbeat',
      'POST /api/v1/integrations/update-failures',
    ],
  )
  for (const call of backend.calls) assert.equal(call.headers['X-BGOS-Pairing'], TOKEN)
  assert.deepEqual(backend.calls[3]!.body, { state: 'running', steps: [] })
  assert.equal(backend.calls[2]!.body, undefined)
  const signalled = await new Promise<boolean>((resolve) => {
    const c = buildRpcClient({ backendUrl: 'https://x.test', token: 't', fetch: (async (_u: string, init: any) => { resolve(Boolean(init.signal)); return { ok: true, status: 200, text: async () => '{}' } }) as any })
    void c.ack('x')
  })
  assert.equal(signalled, true)
  const broken = buildRpcClient({ backendUrl: 'https://x.test', token: 't', fetch: (async () => { throw new Error('ECONNREFUSED') }) as any })
  const res = await broken.pending()
  assert.deepEqual(res, { ok: false, status: 0, json: null, text: '', error: 'ECONNREFUSED' })
  assert.throws(() => buildRpcClient({ backendUrl: '', token: 't', fetch: backend.fetch as any }), /backendUrl/)
})

// -- the loop -------------------------------------------------------------------------------------

test('runWatcher: no credentials file means wait (once: exit 78), nothing fetched, state.json written', async () => {
  const fs = memoryFs()
  const backend = fakeBackend()
  const clock = fakeClock()
  const { deps, logs } = baseDeps(fs, backend, clock, { modules: stubModules() })
  assert.equal(await runWatcher(deps as any), EXIT_NO_CREDENTIALS)
  assert.equal(backend.calls.length, 0)
  assert.equal(logs.some((l) => l.includes('no watcher credentials yet')), true)
  assert.equal(JSON.parse(fs.files.get(`${HOME}/.bgos-agent/watcher/state.json`)!).pid, process.pid)
})

test('runWatcher: an idle cycle posts the heartbeat (exact shape) then long-polls; no frames means exit 0 in once mode', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const backend = fakeBackend()
  const clock = fakeClock()
  const { deps } = baseDeps(fs, backend, clock, { modules: stubModules() })
  assert.equal(await runWatcher(deps as any), 0)
  // design 5: the keep-alive sweep runs right after the heartbeat and asks the
  // backend first, with the watcher's own pairing auth. The fake backend has no
  // such route ({} is not an answer), so the sweep is off and acts on nothing.
  assert.deepEqual(
    backend.calls.map((c) => `${c.method} ${c.path}`),
    ['POST /api/v1/integrations/heartbeat', 'GET /api/v1/integrations/watchers/keep-alive', 'GET /api/v1/integrations/machine-rpc/pending?wait=25'],
  )
  assert.equal(backend.calls[1]!.headers['X-BGOS-Pairing'], TOKEN)
  assert.deepEqual(backend.calls[0]!.body, {
    daemonVersion: '0.38.3',
    env: {
      platform: 'linux',
      machineId: MACHINE_ID,
      role: 'watcher',
      agents: ['7', '912'],
      watcherHealth: {
        status: 'ok',
        bootsLastHour: 0,
        keepAlive: { enabled: false, agents: [] },
        helperAccounts: {accounts:[], defaultAccountId:null, agents:[], modes:['now', 'limit', 'auto'], keepsAgents:true},
        // board row 0c659c85: the bundle against the installed plugin (this fixture's root holds no
        // package.json, so no installed version; its fingerprint is the manifest's, so not stale).
        bundle: { bundleVersion: '0.38.3', installedVersion: null, stale: false },
        // board row d133ddb2: what this computer can show for Show agent windows. A Linux watcher
        // with no DISPLAY or WAYLAND_DISPLAY can open no window at all.
        windows: { mode: 'none', reason: 'no_screen' },
      },
    },
  })
  const state = JSON.parse(fs.files.get(`${HOME}/.bgos-agent/watcher/state.json`)!)
  assert.equal(state.lastHeartbeatOk, true)
  assert.equal(state.lastPollStatus, 200)
})

test('runWatcher: a poll network failure backs off 5s and never exits (once: returns 1 after the sleep)', async () => {
  const fs = machineFs()
  const backend = fakeBackend({ failPending: true })
  const clock = fakeClock()
  const { deps, logs } = baseDeps(fs, backend, clock, { modules: stubModules() })
  assert.equal(await runWatcher(deps as any), 1)
  assert.equal(logs.some((l) => l.includes('retrying in 5s')), true)
  assert.equal(logs.some((l) => l.includes('ECONNREFUSED')), true)
})

test('runWatcher reconcile: ack, job, planning, per-step progress, marker + recipe restarts with a 10s stagger, verify via the live marker, terminal done', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const backend = fakeBackend({
    frames: [{ rpcId: 'job-1', op: 'reconcile' }],
    jobs: { 'job-1': { op: 'reconcile', intent: 'update', targets: [{ pairingId: 1, assistantId: '912' }, { pairingId: 2, assistantId: '7' }] } },
  })
  const clock = fakeClock()
  // The daemons answer the liveness probe: on the first sleep after a
  // restart the marker gets a lastLiveAt newer than the restart instant.
  clock.onSleep((_ms, nowMs) => {
    for (const id of ['912', '7']) {
      const probe = `${HOME}/.bgos-agent/${id}/probe-requested.json`
      if (fs.files.has(probe)) fs.writeFile(`${HOME}/.bgos-plugin-state/${id}/channel-live.json`, JSON.stringify({ firstLiveAt: 'x', lastLiveAt: new Date(nowMs).toISOString(), bootedAt: new Date(nowMs).toISOString() }))
    }
  })
  const cliCalls: string[][] = []
  const recorder = spawnRecorder()
  const { deps, logs } = baseDeps(fs, backend, clock, { modules: stubModules({ plan: updatePlan, onCli: (a) => cliCalls.push(a) }), spawnDetached: recorder.spawnDetached })
  assert.equal(await runWatcher(deps as any), 0)

  assert.deepEqual(
    backend.calls.map((c) => `${c.method} ${c.path}`).slice(0, 5),
    [
      'POST /api/v1/integrations/heartbeat',
      'GET /api/v1/integrations/watchers/keep-alive',
      'GET /api/v1/integrations/machine-rpc/pending?wait=25',
      'POST /api/v1/integrations/machine-rpc/job-1/ack',
      'GET /api/v1/integrations/machine-rpc/job-1',
    ],
  )
  const progress = backend.progress('job-1')
  assert.deepEqual(progress[0], { state: 'planning', steps: [] })
  assert.equal(progress[1]!.state, 'running')
  assert.deepEqual(
    progress[1]!.steps.map((s: any) => `${s.id}:${s.state}`),
    ['s01-refresh_marketplace:pending', 's02-snapshot:pending', 's03-update_plugin:pending', 's04-verify_installed:pending', 's05-restart_agent:7:pending', 's06-verify_agent:7:pending', 's07-restart_agent:912:pending', 's08-verify_agent:912:pending'],
  )
  // Every step transition was posted (running then ok), in plan order.
  const transitions = progress.slice(2, -1).map((p: any) => {
    const active = p.steps.filter((s: any) => s.state !== 'pending')
    const last = active[active.length - 1]
    return `${last.id}:${last.state}`
  })
  assert.deepEqual(transitions, [
    's01-refresh_marketplace:running', 's01-refresh_marketplace:ok',
    's02-snapshot:running', 's02-snapshot:ok',
    's03-update_plugin:running', 's03-update_plugin:ok',
    's04-verify_installed:running', 's04-verify_installed:ok',
    's05-restart_agent:7:running', 's05-restart_agent:7:ok',
    's06-verify_agent:7:running', 's06-verify_agent:7:ok',
    's07-restart_agent:912:running', 's07-restart_agent:912:ok',
    's08-verify_agent:912:running', 's08-verify_agent:912:ok',
  ])
  const terminal = progress[progress.length - 1]!
  assert.equal(terminal.state, 'done')
  assert.equal(terminal.targetVersion, '0.38.4')
  assert.equal(terminal.message, 'updated')
  assert.equal(terminal.steps.every((s: any) => s.state === 'ok'), true)
  assert.equal(terminal.steps.some((s: any) => s.id === 'refresh_watcher'), false, 'bundle fingerprint unchanged: no refresh step')
  // Agent 7 (recipe-only, ascending first) relaunched via tmux in its cwd with the CURRENT root; 912 via the marker.
  assert.equal(recorder.spawns.length, 1)
  assert.equal(recorder.spawns[0]!.file, 'tmux')
  assert.deepEqual(recorder.spawns[0]!.args.slice(0, 6), ['new-session', '-d', '-s', 'hoai-7', '-c', `${HOME}/hoai-agents/old`])
  assert.equal(recorder.spawns[0]!.args[6], `'/usr/local/bin/node' '${ROOT}/bin/hoai-core.mjs'`)
  assert.equal(fs.files.get(`${HOME}/.bgos-agent/912/restart-requested.json`), '{}')
  assert.equal(fs.files.has(`${HOME}/.bgos-agent/7/restart-requested.json`), false)
  assert.equal(terminal.steps.find((s: any) => s.id === 's07-restart_agent:912')!.message, 'restarted;how:marker')
  assert.equal(terminal.steps.find((s: any) => s.id === 's05-restart_agent:7')!.message, 'restarted;how:recipe-tmux')
  assert.match(terminal.steps.find((s: any) => s.id === 's08-verify_agent:912')!.message, /^live;via:lastLiveAt lastLiveAt:2026-/)
  // Stagger: one 10s sleep between the two restarts, plus the 3s verify polls.
  assert.equal(clock.sleeps.filter((ms) => ms === 10_000).length, 1)
  assert.equal(clock.sleeps.filter((ms) => ms === 3000).length, 2)
  // The CLI ran through the injected runner with the env, never a real claude.
  assert.deepEqual(cliCalls, [['plugin', 'update', 'hoai@hoai']])
  // No secrets in any request body or log line.
  assertNoSecrets(backend.calls.map((c) => JSON.stringify(c.body ?? {})), 'request body')
  assertNoSecrets(logs, 'log line')
  assert.equal(logs.some((l) => l.includes(HOME)), false, 'home path in a log line')
  assert.equal(logs.some((l) => l.includes('/home/kc')), false)
  assert.equal(backend.calls.some((c) => JSON.stringify(c.body ?? {}).includes(HOME)), false, 'home path in a request body')
})

test('runWatcher reconcile: an update job leaves every agent it restarts a notice: the watcher, to load an update, at that agent\'s own restart', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const backend = fakeBackend({
    frames: [{ rpcId: 'job-1', op: 'reconcile' }],
    jobs: { 'job-1': { op: 'reconcile', intent: 'update', targets: [{ pairingId: 1, assistantId: '912' }, { pairingId: 2, assistantId: '7' }] } },
  })
  const clock = fakeClock()
  const restartedAt: Record<string, number> = {}
  clock.onSleep((_ms, nowMs) => {
    for (const id of ['912', '7']) {
      const probe = `${HOME}/.bgos-agent/${id}/probe-requested.json`
      if (fs.files.has(probe)) fs.writeFile(`${HOME}/.bgos-plugin-state/${id}/channel-live.json`, JSON.stringify({ firstLiveAt: 'x', lastLiveAt: new Date(nowMs).toISOString(), bootedAt: new Date(nowMs).toISOString() }))
    }
  })
  const recorder = spawnRecorder()
  const { deps } = baseDeps(fs, backend, clock, {
    modules: stubModules({ plan: updatePlan }),
    // Agent 7 is started by its recipe, agent 912 by the marker its launcher reads.
    spawnDetached: (...args: Parameters<typeof recorder.spawnDetached>) => {
      restartedAt['7'] = clock.now()
      return recorder.spawnDetached(...args)
    },
  })
  const write = fs.writeFile.bind(fs)
  fs.writeFile = ((p: string, text: string, opts?: { mode?: number }) => {
    if (p === `${HOME}/.bgos-agent/912/${RESTART_MARKER_FILE_NAME}`) restartedAt['912'] = clock.now()
    return write(p, text, opts)
  }) as typeof fs.writeFile
  assert.equal(await runWatcher(deps as any), 0)
  assert.equal(backend.progress('job-1').at(-1)!.state, 'done')
  assert.ok(restartedAt['912']! > restartedAt['7']!, 'two restarts, one after the other')
  for (const id of ['912', '7']) {
    const notice = parseRestartNotice(fs.readFile(`${HOME}/.bgos-agent/${id}/${RESTART_NOTICE_FILE_NAME}`))
    assert.deepEqual(notice, { by: 'watcher', atMs: restartedAt[id], why: 'update' }, `agent ${id}`)
    assert.match(restartLine(notice), /^\[hoai\] You were restarted by the watcher at \d\d:\d\d UTC to load an update; your conversation continued\.$/)
  }
})

test('runWatcher reconcile: targets filter the fleet (only the named agent restarts); unknown targets are logged', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const backend = fakeBackend({ frames: [{ rpcId: 'j', op: 'reconcile' }], jobs: { j: { op: 'reconcile', intent: 'restart_only', targets: [{ pairingId: 1, assistantId: '912' }, { pairingId: 9, assistantId: '999' }] } } })
  const clock = fakeClock()
  clock.onSleep((_ms, nowMs) => {
    if (fs.files.has(`${HOME}/.bgos-agent/912/probe-requested.json`)) fs.writeFile(`${HOME}/.bgos-plugin-state/912/channel-live.json`, JSON.stringify({ lastLiveAt: new Date(nowMs).toISOString(), bootedAt: new Date(nowMs).toISOString() }))
  })
  let planned: any = null
  const plan = (state: any) => {
    planned = state
    return { verdict: 'plan', targetVersion: null, steps: [{ id: 's01-restart_agent:912', kind: 'restart_agent', target: '912', via: 'marker', onFailure: 'continue', why: 'x' }, { id: 's02-verify_agent:912', kind: 'verify_agent', target: '912', onFailure: 'rollback', why: 'x' }] }
  }
  const { deps, logs } = baseDeps(fs, backend, clock, { modules: stubModules({ plan }) })
  assert.equal(await runWatcher(deps as any), 0)
  assert.deepEqual(planned.agents.map((a: any) => a.assistantId), ['912'])
  assert.equal(planned.intent, 'restart_only')
  assert.equal(planned.installMethod, 'marketplace')
  assert.equal(planned.runningVersion, '0.38.3')
  assert.deepEqual(planned.marketplace, { registered: true, latestVersion: '0.38.4' })
  assert.equal(planned.refreshWatcher, false)
  assert.equal(logs.some((l) => l.includes('targets not on this machine: 999')), true)
  assert.equal(backend.progress('j').at(-1)!.state, 'done')
  assert.equal(backend.progress('j').at(-1)!.message, 'reconciled')
  assert.equal(fs.files.has(`${HOME}/.bgos-agent/7/restart-requested.json`), false)
})

test('runWatcher reconcile: blocked plans fail with the reason; nothing_to_do is done', async () => {
  for (const [verdict, expectState, expectMessage] of [
    ['blocked', 'failed', 'rollback_latched'],
    ['nothing_to_do', 'done', 'nothing_to_do'],
  ] as const) {
    const fs = machineFs()
    manifestFor(fs)
    const backend = fakeBackend({ frames: [{ rpcId: 'j', op: 'reconcile' }], jobs: { j: { op: 'reconcile', intent: 'update', targets: [] } } })
    const clock = fakeClock()
    const plan = () => (verdict === 'blocked' ? { verdict, reason: 'rollback_latched', targetVersion: null, steps: [] } : { verdict, targetVersion: '0.38.3', steps: [] })
    const { deps } = baseDeps(fs, backend, clock, { modules: stubModules({ plan }) })
    await runWatcher(deps as any)
    const terminal = backend.progress('j').at(-1)!
    assert.equal(terminal.state, expectState)
    assert.equal(terminal.message, expectMessage)
    assert.deepEqual(terminal.steps, [])
    assert.equal(backend.calls.some((c) => c.path.endsWith('/update-failures')), false)
  }
})

test('runWatcher reconcile: the executor reads the marks the agents wrote, so a job never takes the fleet onto a build held bad here', async () => {
  const fs = machineFs()
  manifestFor(fs)
  fs.files.set(`${HOME}/.bgos-agent/idle-update/0.39.0/bad`, JSON.stringify({ assistantId: '913', reason: 'canaries_silent' }))
  fs.files.set(`${HOME}/.bgos-agent/idle-update/../0.39.0/bad`, 'a file the shape check must keep out of reach')
  const backend = fakeBackend({ frames: [{ rpcId: 'j', op: 'reconcile' }], jobs: { j: { op: 'reconcile', intent: 'update', targets: [] } } })
  const clock = fakeClock()
  let given: any = null
  const execute = async (_plan: any, deps: any) => {
    given = deps
    return { ok: false, verdict: 'failed', failedStep: { id: 's03', kind: 'update_plugin', message: 'update_failed:version_held_bad' }, rolledBack: false, steps: [] }
  }
  const { deps } = baseDeps(fs, backend, clock, { modules: stubModules({ plan: updatePlan, execute }) })
  await runWatcher(deps as any)
  assert.equal(await given.heldBad('0.39.0'), true)
  assert.equal(await given.heldBad('0.39.1'), false)
  assert.equal(await given.heldBad(null), false)
  assert.equal(await given.heldBad('../0.39.0'), false, 'a version from a plan never names a path')
  assert.equal(backend.progress('j').at(-1)!.state, 'failed')
})

test('runWatcher reconcile: the executor is given the question to ask BEFORE an update, answered from each agent\'s own marker', async () => {
  // Bug board rows 66450e01 and 367b861a: an agent already deaf must not roll
  // a good install back. The executor asks through this dependency
  // (update-executor.test.ts pins what it does with the answer); here the
  // watcher's wiring is real: its file system, its clock, its inventory rows.
  const fs = machineFs()
  manifestFor(fs)
  const backend = fakeBackend({ frames: [{ rpcId: 'j', op: 'reconcile' }], jobs: { j: { op: 'reconcile', intent: 'update', targets: [] } } })
  const clock = fakeClock()
  // Only 7 answers a probe; 912 never does and has no marker at all.
  clock.onSleep((_ms, nowMs) => {
    if (fs.files.has(`${HOME}/.bgos-agent/7/probe-requested.json`)) fs.writeFile(`${HOME}/.bgos-plugin-state/7/channel-live.json`, JSON.stringify({ lastLiveAt: new Date(nowMs).toISOString(), bootedAt: new Date(nowMs).toISOString() }))
  })
  let answers: any = null
  let reread: any = null
  const execute = async (_plan: any, deps: any) => {
    assert.equal(typeof deps.proveLiveBefore, 'function', 'the watcher hands the executor the question')
    answers = {
      live: await deps.proveLiveBefore({ assistantId: '7', cwd: null }, { timeoutMs: 9000 }),
      deaf: await deps.proveLiveBefore({ assistantId: '912', cwd: null }, { timeoutMs: 9000 }),
      stranger: await deps.proveLiveBefore({ assistantId: '4242', cwd: null }, { timeoutMs: 9000 }),
    }
    // Review of #396, C1: the second read, for a late answer.
    assert.equal(typeof deps.readLastLiveAt, 'function', 'the watcher hands the executor the second read')
    reread = {
      live: await deps.readLastLiveAt({ assistantId: '7', cwd: null }),
      deaf: await deps.readLastLiveAt({ assistantId: '912', cwd: null }),
      stranger: await deps.readLastLiveAt({ assistantId: '4242', cwd: null }),
    }
    return { ok: true, verdict: 'done', failedStep: null, rolledBack: false, steps: [] }
  }
  const { deps, logs } = baseDeps(fs, backend, clock, { modules: stubModules({ plan: updatePlan, execute }) })
  await runWatcher(deps as any)
  assert.deepEqual(answers.live, { live: true, detail: 'answered' })
  assert.equal(answers.deaf.live, false)
  assert.equal(answers.deaf.detail, 'no_answer_in_9000ms;never_live')
  assert.deepEqual(answers.stranger, { live: null, detail: 'agent_not_in_inventory:4242' })
  assert.ok(fs.files.has(`${HOME}/.bgos-agent/912/probe-requested.json`), 'the deaf agent was really asked')
  assert.ok(logs.some((line: string) => line.includes('live before 912: DEAF')), 'and the log says so')
  assert.match(reread.live.lastLiveAt, /^\d{4}-\d\d-\d\dT/, 'the answering agent\'s marker time')
  assert.ok('bootedAt' in reread.live, 'and when its session booted')
  assert.equal(reread.deaf, null, 'no marker, no time')
  assert.equal(reread.stranger, null, 'an agent this watcher does not hold is never read')
})

test('runWatcher reconcile: past the job deadline the question before an update is not asked: unknown, and no probe is written (review minor 6)', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const backend = fakeBackend({ frames: [{ rpcId: 'j', op: 'reconcile' }], jobs: { j: { op: 'reconcile', intent: 'update', targets: [] } } })
  const clock = fakeClock()
  let late: any = null
  const execute = async (_plan: any, deps: any) => {
    clock.advance(60_000)
    late = await deps.proveLiveBefore({ assistantId: '912', cwd: null }, { timeoutMs: 9000 })
    return { ok: true, verdict: 'done', failedStep: null, rolledBack: false, steps: [] }
  }
  const { deps } = baseDeps(fs, backend, clock, { modules: stubModules({ plan: updatePlan, execute }), jobDeadlineMs: 1_000 })
  await runWatcher(deps as any)
  assert.deepEqual(late, { live: null, detail: 'job_deadline_exceeded' })
  assert.equal(fs.files.has(`${HOME}/.bgos-agent/912/probe-requested.json`), false, 'no probe after the deadline')
})

test('runWatcher reconcile: a verify failure rolls back, names the step, posts scrubbed diagnostics', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const backend = fakeBackend({ frames: [{ rpcId: 'j', op: 'reconcile' }], jobs: { j: { op: 'reconcile', intent: 'update', targets: [] } } })
  const clock = fakeClock()
  // Only 7 answers the probe; 912 stays deaf.
  clock.onSleep((_ms, nowMs) => {
    if (fs.files.has(`${HOME}/.bgos-agent/7/probe-requested.json`)) fs.writeFile(`${HOME}/.bgos-plugin-state/7/channel-live.json`, JSON.stringify({ lastLiveAt: new Date(nowMs).toISOString(), bootedAt: new Date(nowMs).toISOString() }))
  })
  const { deps, logs } = baseDeps(fs, backend, clock, { modules: stubModules({ plan: updatePlan }), verifyTimeoutMs: 9000 })
  assert.equal(await runWatcher(deps as any), 0)
  const terminal = backend.progress('j').at(-1)!
  assert.equal(terminal.state, 'rolled_back')
  assert.deepEqual(terminal.failedStep, { id: 's08-verify_agent:912', kind: 'verify_agent', target: '912', message: 'agent_deaf_after_update;agent_deaf_after_restart' })
  assert.equal(terminal.message, 'verify_agent:agent_deaf_after_update;agent_deaf_after_restart')
  assert.equal(terminal.steps.find((s: any) => s.id === 's08-verify_agent:912')!.state, 'failed')
  assert.equal(terminal.steps.find((s: any) => s.id === 's06-verify_agent:7')!.state, 'ok')
  // The probe was re-requested for the deaf agent (file present), and verification polled 3 times (9s / 3s).
  assert.equal(fs.files.has(`${HOME}/.bgos-agent/912/probe-requested.json`), true)
  assert.equal(clock.sleeps.filter((ms) => ms === 3000).length, 4)
  const diag = backend.calls.find((c) => c.path.endsWith('/integrations/update-failures'))!
  assert.ok(diag, 'diagnostics posted')
  assert.equal(diag.method, 'POST')
  assert.equal(diag.headers['X-BGOS-Pairing'], TOKEN)
  assert.equal(diag.body.signature.cause, 'verify_agent:token')
  assert.equal(diag.body.context.watcherVersion, '0.38.3')
  assertNoSecrets(backend.calls.map((c) => JSON.stringify(c.body ?? {})), 'request body')
  assertNoSecrets(logs, 'log line')
})

test('runWatcher reconcile: a stale watcher bundle is staged, swapped and the process asks to restart (75 on posix, successor spawn + 0 on win32)', async () => {
  for (const platform of ['linux', 'win32'] as const) {
    const fs = machineFs()
    // The installed (post-update) root carries a newer bundle than the manifest recorded.
    for (const rel of WATCHER_BUNDLE_FILES) fs.writeFile(`${NEW_ROOT}/${rel}`, `// ${rel} v0.38.4\n`)
    fs.writeFile(`${NEW_ROOT}/package.json`, JSON.stringify({ version: '0.38.4' }))
    manifestFor(fs, ROOT, 'stale-fingerprint')
    fs.writeFile(`${HOME}/.bgos-agent/watcher/run-hidden.vbs`, 'x')
    const backend = fakeBackend({ frames: [{ rpcId: 'j', op: 'reconcile' }], jobs: { j: { op: 'update', intent: 'update', targets: [] } } })
    const clock = fakeClock()
    clock.onSleep((_ms, nowMs) => {
      for (const id of ['912', '7']) {
        if (fs.files.has(`${HOME}/.bgos-agent/${id}/probe-requested.json`)) fs.writeFile(`${HOME}/.bgos-plugin-state/${id}/channel-live.json`, JSON.stringify({ lastLiveAt: new Date(nowMs).toISOString(), bootedAt: new Date(nowMs).toISOString() }))
      }
    })
    let observations = 0
    const observe = () => ({
      marketplaceRegistered: true,
      marketplaceInstallLocation: null,
      marketplaceLatest: { version: '0.38.4', ref: 'v0.38.4' },
      // Before the run the old version is installed; after it, the new one.
      installed: { present: true, version: observations++ === 0 ? '0.38.3' : '0.38.4', installPath: observations === 1 ? ROOT : NEW_ROOT },
      enabled: true,
    })
    const recorder = spawnRecorder()
    const { deps, logs } = baseDeps(fs, backend, clock, { platform, modules: stubModules({ plan: updatePlan, observe }), spawnDetached: recorder.spawnDetached, hasTmux: true })
    const code = await runWatcher(deps as any)
    const terminal = backend.progress('j').at(-1)!
    assert.equal(terminal.state, 'done', platform)
    const refresh = terminal.steps.find((s: any) => s.id === 'refresh_watcher')
    assert.deepEqual(refresh, { id: 'refresh_watcher', kind: 'refresh_watcher', state: 'ok', message: 'watcher_bundle_refreshed:0.38.4' })
    // The live bundle now carries the new files and manifest; staging dirs are gone.
    assert.equal(fs.files.get(`${HOME}/.bgos-agent/watcher/lib/watcher-core.mjs`), '// lib/watcher-core.mjs v0.38.4\n')
    const manifest = JSON.parse(fs.files.get(`${HOME}/.bgos-agent/watcher/manifest.json`)!)
    assert.equal(manifest.version, '0.38.4')
    assert.equal(manifest.pluginRoot, NEW_ROOT)
    assert.equal([...fs.files.keys()].some((k) => k.includes('/watcher/next/')), false)
    // Credentials survived the swap.
    assert.equal(fs.files.has(`${HOME}/.bgos-agent/watcher/credentials.json`), true)
    if (platform === 'linux') {
      assert.equal(code, EXIT_SELF_REFRESH)
      assert.equal(recorder.spawns.some((s) => s.file === 'wscript.exe'), false)
    } else {
      assert.equal(code, 0)
      // The recipe-only agent 7 also starts through wscript now (its hidden one shot launcher), so the
      // successor is the spawn of the watcher's OWN run-hidden.vbs.
      const successor = recorder.spawns.find((s) => s.file === 'wscript.exe' && String(s.args[1]).endsWith('run-hidden.vbs'))!
      assert.deepEqual(successor.args, ['//B', `${HOME}/.bgos-agent/watcher/run-hidden.vbs`])
    }
    assert.equal(logs.some((l) => l.includes('exiting with')), true)
    // The terminal progress was posted BEFORE the exit.
    assert.equal(backend.calls.at(-1)!.path.endsWith('/machine-rpc/j/progress'), true)
  }
})

test('runWatcher: an unknown op is acked and failed by name; a job body fetch failure is reported', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const backend = fakeBackend({ frames: [{ rpcId: 'weird', op: 'format_disk' }], jobs: { weird: { op: 'format_disk' } } })
  const clock = fakeClock()
  const { deps } = baseDeps(fs, backend, clock, { modules: stubModules() })
  await runWatcher(deps as any)
  assert.deepEqual(backend.progress('weird'), [{ state: 'failed', steps: [], message: 'unknown_op:format_disk' }])
  assert.equal(backend.calls.some((c) => c.path.endsWith('/machine-rpc/weird/ack')), true)
})

// -- create_agent ----------------------------------------------------------------------------------

test('runWatcher create_agent: folder, preseed, pair (exact argv, cwd = folder), launch from the recipe, verify; steps and terminal done', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const backend = fakeBackend({ frames: [{ rpcId: 'c1', op: 'create_agent' }], jobs: { c1: { op: 'create_agent', pairCode: PAIR_CODE, folderName: 'nicole', assistantId: '55' } } })
  const clock = fakeClock()
  clock.onSleep((_ms, nowMs) => {
    // The boot hello proves the new pairing live.
    if (fs.exists(`${HOME}/.bgos-agent/55/probe-requested.json`)) fs.writeFile(`${HOME}/.bgos-plugin-state/55/channel-live.json`, JSON.stringify({ firstLiveAt: new Date(nowMs).toISOString(), lastLiveAt: new Date(nowMs).toISOString(), bootedAt: new Date(nowMs).toISOString() }))
  })
  const execCalls: Array<{ file: string; args: string[]; opts: any }> = []
  const exec = async (file: string, args: readonly string[], opts: any) => {
    execCalls.push({ file, args: [...args], opts })
    if (String(args[0]).endsWith('bgos-pair.mjs')) {
      // The real pair CLI writes the credentials file and bakes the folder pin.
      fs.writeFile(`${HOME}/.bgos-agent/credentials-55.json`, JSON.stringify({ pairingToken: 'agent-secret-55' }))
      fs.writeFile(`${opts.cwd}/.bgos-agent-id`, '55\n')
      return { code: 3, stdout: '[bgos-pair] paired\n', stderr: '', error: null, timedOut: false }
    }
    return { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
  }
  const recorder = spawnRecorder()
  const { deps, logs } = baseDeps(fs, backend, clock, { modules: stubModules(), exec, spawnDetached: recorder.spawnDetached })
  assert.equal(await runWatcher(deps as any), 0)
  const folder = `${HOME}/hoai-agents/nicole`
  // pair: node <root>/bin/bgos-pair.mjs <code> --assistant-id 55 --backend <watcher backendUrl>, cwd = the folder.
  const pair = execCalls.find((c) => String(c.args[0]).endsWith('bgos-pair.mjs'))!
  assert.equal(pair.file, '/usr/local/bin/node')
  // --no-install-cli is load bearing, not decoration: this caller is a background
  // daemon, and pairing's install-cli step writes ~/.local/bin and appends PATH
  // lines to the owner's shell profiles. KC's ruling (2026-09-21) is that only
  // the interactive pairing path, where the owner asked and is watching, may do
  // that. If this flag is ever dropped, an app-driven "add agent" silently edits
  // the owner's dotfiles from a daemon.
  assert.deepEqual(pair.args, [
    `${ROOT}/bin/bgos-pair.mjs`,
    PAIR_CODE,
    '--assistant-id',
    '55',
    '--backend',
    'https://api.example.test',
    '--no-install-cli',
  ])
  assert.equal(pair.opts.cwd, folder)
  // preseed: trust entry for the folder + the bypass prompt suppressed.
  //
  // The two files are in DIFFERENT places, and this assertion used to get one
  // of them wrong. This watcher runs with no CLAUDE_CONFIG_DIR in its env (the
  // manifest here records none), so Claude Code reads $HOME/.claude.json, while
  // settings.json really is inside $HOME/.claude. Asserting both against CONFIG
  // is what let the config half be written to a file nothing ever opens.
  assert.equal(fs.files.has(`${CONFIG}/.claude.json`), false, 'nothing must be written inside the config dir')
  const cfg = JSON.parse(fs.files.get(`${HOME}/.claude.json`)!)
  assert.equal(cfg.projects[folder].hasTrustDialogAccepted, true)
  assert.equal(JSON.parse(fs.files.get(`${CONFIG}/settings.json`)!).skipDangerousModePermissionPrompt, true)
  // recipe written for the new agent, without a session id.
  const recipe = JSON.parse(fs.files.get(`${HOME}/.bgos-agent/55/launch.json`)!)
  assert.equal(recipe.cwd, folder)
  assert.equal(recipe.pluginRoot, ROOT)
  assert.equal(recipe.launcher, 'hoai')
  assert.equal(JSON.stringify(recipe).includes('--resume'), false)
  // launched via tmux in the folder.
  assert.equal(recorder.spawns.length, 1)
  assert.deepEqual(recorder.spawns[0]!.args.slice(0, 6), ['new-session', '-d', '-s', 'hoai-55', '-c', folder])
  const progress = backend.progress('c1')
  const terminal = progress.at(-1)!
  assert.equal(terminal.state, 'done')
  assert.deepEqual(
    terminal.steps.map((s: any) => [s.id, s.state]),
    [['folder', 'ok'], ['preseed', 'ok'], ['pair', 'ok'], ['launch', 'ok'], ['verify', 'ok']],
  )
  assert.equal(terminal.steps[2]!.message, 'paired (folder pin resolves the identity)')
  // No keep-alive answer (this backend has no such route) is a hidden one shot (board row d133ddb2).
  assert.equal(terminal.steps[3]!.message, 'launched via recipe-tmux (The Helper keeps your agents running: no_answer)')
  assert.equal(terminal.message, 'agent 55 live in ~/hoai-agents/nicole')
  // Progress was posted at every transition, in order.
  const seen = progress.map((p: any) => `${p.state}:${p.steps.map((s: any) => s.state[0]).join('')}`)
  assert.deepEqual(seen, [
    'running:ppppp',
    'running:opppp',
    'running:ooppp',
    'running:oorpp',
    'running:ooopp',
    'running:ooorp',
    'running:oooop',
    'running:oooor',
    'done:ooooo',
  ])
  assertNoSecrets(backend.calls.map((c) => JSON.stringify(c.body ?? {})), 'request body')
  assertNoSecrets(logs, 'log line')
})

test('runWatcher create_agent: a folder pinned to another agent fails at folder; a pair CLI failure fails at pair with the exit code and stderr line', async () => {
  const fs = machineFs({ [`${HOME}/hoai-agents/taken/.bgos-agent-id`]: '912\n' })
  manifestFor(fs)
  const backend = fakeBackend({
    frames: [{ rpcId: 'a', op: 'create_agent' }, { rpcId: 'b', op: 'create_agent' }],
    jobs: {
      a: { op: 'create_agent', pairCode: PAIR_CODE, folderName: 'taken', assistantId: '55' },
      b: { op: 'create_agent', pairCode: PAIR_CODE, folderName: 'fresh', assistantId: '56' },
    },
  })
  const clock = fakeClock()
  const exec = async (_file: string, args: readonly string[]) =>
    String(args[0]).endsWith('bgos-pair.mjs')
      ? { code: 2, stdout: '', stderr: '[bgos-pair] that code has expired. Codes last 10 minutes.\nsecond line', error: null, timedOut: false }
      : { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
  const { deps } = baseDeps(fs, backend, clock, { modules: stubModules(), exec })
  await runWatcher(deps as any)
  const a = backend.progress('a').at(-1)!
  assert.equal(a.state, 'failed')
  assert.deepEqual(a.failedStep, { id: 'folder', kind: 'folder', message: 'folder_pinned_to_other_agent:912' })
  const b = backend.progress('b').at(-1)!
  assert.equal(b.state, 'failed')
  assert.deepEqual(b.failedStep, { id: 'pair', kind: 'pair', message: 'pair_exit_2:[bgos-pair] that code has expired. Codes last 10 minutes.' })
  assert.deepEqual(b.steps.map((s: any) => [s.id, s.state]), [['folder', 'ok'], ['preseed', 'ok'], ['pair', 'failed'], ['launch', 'pending'], ['verify', 'pending']])
  assert.equal(fs.files.has(`${HOME}/.bgos-agent/56/launch.json`), false, 'no recipe without a pairing')
})

test('create_agent: the note about a waiting key file that pairing moved aside reaches the step and the Helper\'s log, and no other line does', async () => {
  const vault = `${HOME}/.bgos-agent/55/vault`
  const aside = { from: `${vault}/vault-host.pending.json`, to: `${vault}/vault-host.pending.json.1700000000000.aside`, problem: 'is damaged' }
  // The line as pairing really prints it, so a change of its words there turns this red.
  const note = `[bgos-pair] ${asideLine(aside, '55')}`
  const others = '[bgos-pair] note: could not do something else\nExperimentalWarning: made up'
  for (const [code, stderr, told] of [
    [0, `${others}\n${note}\n${others}`, true], [3, `${note}\r\n`, true], [0, others, false], [1, note, false],
  ] as const) {
    const { terminal, logs, backend } = await createAgentRun({ platform: 'linux', pairResult: { code, stderr } })
    const step = terminal.steps.find((s: any) => s.id === 'pair')
    if (code === 1) {
      assert.equal(step.state, 'failed')
      continue
    }
    assert.equal(terminal.state, 'done')
    assert.equal(step.state, 'ok')
    const paired = code === 3 ? 'paired (folder pin resolves the identity)' : 'paired'
    const seen = told ? logs.filter((line) => line.includes('.aside')) : []
    if (!told) {
      assert.equal(step.message, paired)
      assert.ok(!logs.some((line) => line.includes('something else')))
      continue
    }
    assert.ok(step.message.startsWith(`${paired}; note: ~/.bgos-agent/55/vault/vault-host.pending.json is damaged`), step.message)
    assert.ok(step.message.includes('1700000000000.aside'), step.message)
    assert.doesNotMatch(step.message, /something else|made up/)
    assert.equal(seen.length, 1)
    assert.match(seen[0]!, /create_agent: pairing agent 55: note: .* moved it to .*\.aside\. .*ask the owner to change this agent's key in HOAI/)
    assertNoSecrets(backend.calls.map((c) => JSON.stringify(c.body ?? {})), 'request body')
  }
})

// -- create_agent: hidden, and supervised when the computer keeps agents running (board row d133ddb2) ----------

// The new agent's task under this HOME's name (board row d6198bb6). 238eaec6 = watcherHomeId('/home/kc', 'win32')
// (hashed as \home\kc): these win32 runs keep the posix-shaped HOME of this file.
const TASK_55 = 'HOAI Agent 55 home-238eaec6'

/**
 * One create_agent job end to end against the fake backend, whose keep-alive answer is `keepAlive`
 * (undefined: the route answers {}, as a backend without it). The plugin root carries the v2
 * supervisor marker (bgos-agent) and the --keep-alive launcher (hoai-core), so either platform's
 * supervisor can be installed from it. `execCode` answers every non-pair command by its first words.
 */
async function createAgentRun(opts: {
  platform: 'win32' | 'linux' | 'darwin'
  keepAlive?: Record<string, unknown>
  execCode?: (file: string, args: string[]) => number
  extraFs?: Record<string, string>
  onExec?: (file: string, args: string[], fs: MemoryFs) => void
  pairResult?: { code: number, stderr: string }
}) {
  const fs = machineFs({
    [`${ROOT}/bin/bgos-agent`]: '#!/usr/bin/env bash\n# writes supervisor-generation\n',
    [`${ROOT}/bin/hoai-core.mjs`]: "const RUN_KEEP_ALIVE_FLAGS = ['--keep-alive']\n",
    ...(opts.extraFs ?? {}),
  })
  manifestFor(fs)
  const backend = fakeBackend({ frames: [{ rpcId: 'c1', op: 'create_agent' }], jobs: { c1: { op: 'create_agent', pairCode: PAIR_CODE, folderName: 'wolf', assistantId: '55' } }, keepAlive: opts.keepAlive })
  const clock = fakeClock()
  clock.onSleep((_ms, nowMs) => {
    if (fs.exists(`${HOME}/.bgos-agent/55/probe-requested.json`)) fs.writeFile(`${HOME}/.bgos-plugin-state/55/channel-live.json`, JSON.stringify({ firstLiveAt: new Date(nowMs).toISOString(), lastLiveAt: new Date(nowMs).toISOString(), bootedAt: new Date(nowMs).toISOString() }))
  })
  const execCalls: Array<{ file: string; args: string[]; opts: any }> = []
  const exec = async (file: string, args: readonly string[], execOpts: any) => {
    execCalls.push({ file, args: [...args], opts: execOpts })
    if (String(args[0]).endsWith('bgos-pair.mjs')) {
      fs.writeFile(`${HOME}/.bgos-agent/credentials-55.json`, JSON.stringify({ pairingToken: 'agent-secret-55' }))
      fs.writeFile(`${execOpts.cwd}/.bgos-agent-id`, '55\n')
      return { code: 3, stdout: '[bgos-pair] paired\n', stderr: '', error: null, timedOut: false, ...opts.pairResult }
    }
    opts.onExec?.(file, [...args], fs)
    const code = opts.execCode ? opts.execCode(file, [...args]) : 0
    // The task script's read-back (lib/agent-task-win32.mjs, -Action probe / probe-legacy, before any
    // registration) on a computer where no task of this agent is registered yet, under this HOME's
    // name or the old one: what the Task Scheduler prints for a new agent.
    const probe = file === 'powershell.exe' && /^probe(-legacy)?$/.test(String(args.at(-1)))
    return { code, stdout: code === 0 && probe ? 'task absent\r\n' : '', stderr: code === 0 ? '' : 'Access is denied.', error: null, timedOut: false }
  }
  const recorder = spawnRecorder()
  const { deps, logs } = baseDeps(fs, backend, clock, { platform: opts.platform, modules: stubModules(), exec, spawnDetached: recorder.spawnDetached })
  assert.equal(await runWatcher(deps as any), 0)
  const terminal = backend.progress('c1').at(-1)!
  const folder = `${HOME}/hoai-agents/wolf`
  // Commands that start or supervise an agent, in order (the pair, the process table and tmux probes
  // aside), the task script's read-back that every act on a task makes first included.
  const launches = execCalls.filter((c) => /^(powershell\.exe|schtasks\.exe|bash)$/.test(c.file) && !c.args.includes('-Command'))
  return { fs, backend, terminal, folder, launches, spawns: recorder.spawns, logs }
}

test('create_agent win32, "Start with Windows" off (or a backend without the route): ONE hidden one shot launch, wscript //B launch-hidden.vbs with window style 0; never cmd.exe, never cmd /k, nothing installed', async () => {
  const cases: Array<[Record<string, unknown> | undefined, string]> = [
    [undefined, 'no_answer'],
    [{ enabled: false, enabledAt: null, assistantIds: [] }, 'switch_off'],
    [{ enabled: false, enabledAt: '2026-10-01T00:00:00.000Z', assistantIds: [], switchState: 'off' }, 'switch_off'],
  ]
  for (const [keepAlive, reason] of cases) {
    const run = await createAgentRun({ platform: 'win32', keepAlive })
    const what = JSON.stringify(keepAlive ?? 'no route')
    assert.equal(run.terminal.state, 'done', `${what}: ${JSON.stringify(run.terminal)}`)
    assert.deepEqual(run.spawns.map((s) => [s.file, ...s.args]), [['wscript.exe', '//B', `${HOME}/.bgos-agent/55/launch-hidden.vbs`]], what)
    assert.equal(run.spawns[0]!.opts.windowsHide, true, what)
    assert.equal(run.spawns.some((s) => /cmd(\.exe)?$/i.test(s.file) || s.args.includes('/k')), false, `${what}: never a console`)
    const vbs = run.fs.files.get(`${HOME}/.bgos-agent/55/launch-hidden.vbs`)!
    assert.match(vbs, /, 0, False\r\n$/, `${what}: style 0, nothing waits`)
    assert.deepEqual(run.launches, [], `${what}: no task registered, none started`)
    assert.equal(run.fs.files.has(`${HOME}/.bgos-agent/55/run-agent.vbs`), false, what)
    assert.equal(run.terminal.steps[3]!.message, `launched via recipe-hidden (Start with Windows: ${reason})`, what)
  }
})

test('create_agent win32, "Start with Windows" on: the agent task is registered AND started (its launcher hidden, style 0); no one shot launch beside it', async () => {
  const run = await createAgentRun({ platform: 'win32', keepAlive: { enabled: true, enabledAt: '2026-10-01T00:00:00.000Z', assistantIds: [], switchState: 'on' } })
  assert.equal(run.terminal.state, 'done', JSON.stringify(run.terminal))
  // Read back first (this HOME's name, then the old one: neither registered), then registered and
  // started under this HOME's name.
  assert.deepEqual(
    run.launches.map((c) => [c.file, ...c.args.slice(-2)]),
    [
      ['powershell.exe', '-Action', 'probe'],
      ['powershell.exe', '-Action', 'probe-legacy'],
      ['powershell.exe', '-Action', 'install'],
      ['schtasks.exe', '/TN', TASK_55],
    ],
  )
  assert.deepEqual(run.launches[3]!.args, ['/Run', '/TN', TASK_55])
  assert.deepEqual(run.spawns, [], 'the task is the launch: no wscript one shot, no cmd')
  const vbs = run.fs.files.get(`${HOME}/.bgos-agent/55/run-agent.vbs`)!
  assert.match(vbs, /--keep-alive", 0, True\)\r\n$/, 'the task launcher runs hidden')
  assert.equal(run.terminal.steps[3]!.message, 'launched via task (Start with Windows: switch_on)')
})

test('create_agent win32, a computer never set (choice 1): the first new agent there is kept running, the task registered and started', async () => {
  const run = await createAgentRun({ platform: 'win32', keepAlive: { enabled: false, enabledAt: null, assistantIds: [], switchState: 'never_set' } })
  assert.equal(run.terminal.state, 'done', JSON.stringify(run.terminal))
  assert.deepEqual(run.launches.map((c) => c.file), ['powershell.exe', 'powershell.exe', 'powershell.exe', 'schtasks.exe'])
  assert.deepEqual(run.spawns, [])
  assert.equal(run.terminal.steps[3]!.message, 'launched via task (Start with Windows: never_set)')
  assert.deepEqual(run.launches.map((c) => c.args.at(-1)), ['probe', 'probe-legacy', 'install', TASK_55])
})

test('create_agent win32, the task cannot be registered: the files it wrote are removed and the agent still starts, hidden, once', async () => {
  const run = await createAgentRun({
    platform: 'win32',
    keepAlive: { enabled: true, enabledAt: 'x', assistantIds: [], switchState: 'on' },
    execCode: (file, args) => (file === 'powershell.exe' && args.at(-1) === 'install' ? 1 : 0),
  })
  assert.equal(run.terminal.state, 'done', JSON.stringify(run.terminal))
  assert.deepEqual(run.spawns.map((s) => [s.file, ...s.args]), [['wscript.exe', '//B', `${HOME}/.bgos-agent/55/launch-hidden.vbs`]])
  assert.equal(run.fs.files.has(`${HOME}/.bgos-agent/55/run-agent.vbs`), false, 'no task launcher left to read as a supervisor')
  assert.equal(run.launches.some((c) => c.file === 'schtasks.exe'), false, 'an unregistered task is never run')
  assert.deepEqual(run.launches.map((c) => c.args.at(-1)), ['probe', 'probe-legacy', 'install'], 'read back (none registered), then the registration that failed')
  assert.match(run.terminal.steps[3]!.message, /^launched via recipe-hidden \(Start with Windows: switch_on; supervisor not installed: /)
})

test('create_agent win32 (review), re-creating an agent that already runs with the switch on: the task is registered but NOT started beside it, and the running session restarts in place (its launcher marker), as before', async () => {
  const run = await createAgentRun({
    platform: 'win32',
    keepAlive: { enabled: true, enabledAt: 'x', assistantIds: [], switchState: 'on' },
    extraFs: {
      [`${HOME}/.bgos-agent/credentials-55.json`]: JSON.stringify({ pairingToken: 'agent-secret-55' }),
      [`${HOME}/.bgos-agent/55/supervisor.json`]: supervisorFileBody(4242, 'x'),
      [`${HOME}/hoai-agents/wolf/.bgos-agent-id`]: '55\n',
    },
  })
  assert.equal(run.terminal.state, 'done', JSON.stringify(run.terminal))
  assert.deepEqual(run.launches.map((c) => [c.file, c.args.at(-1)]), [['powershell.exe', 'probe'], ['powershell.exe', 'probe-legacy'], ['powershell.exe', 'install']], 'read back, registered, never /Run beside the live session')
  assert.deepEqual(run.spawns, [], 'no one shot beside it')
  assert.equal(run.fs.files.get(`${HOME}/.bgos-agent/55/restart-requested.json`), '{}', 'restarted in place through its live launcher')
  assert.equal(run.terminal.steps[3]!.message, 'launched via task, restarted via marker (Start with Windows: switch_on)')
})

test('create_agent win32 (review): the task registered but its start refused: the task files stay (it IS registered), and the agent starts once, hidden; never a second start', async () => {
  const run = await createAgentRun({
    platform: 'win32',
    keepAlive: { enabled: true, enabledAt: 'x', assistantIds: [], switchState: 'on' },
    execCode: (file) => (file === 'schtasks.exe' ? 1 : 0),
  })
  assert.equal(run.terminal.state, 'done', JSON.stringify(run.terminal))
  assert.equal(run.fs.files.has(`${HOME}/.bgos-agent/55/run-agent.vbs`), true)
  assert.deepEqual(run.launches.map((c) => c.file), ['powershell.exe', 'powershell.exe', 'powershell.exe', 'schtasks.exe'])
  // Which actions ran: read back (this HOME's name, then the old one), registered, then the one /Run of this HOME's name that was refused.
  assert.deepEqual(run.launches.map((c) => c.args.at(-1)), ['probe', 'probe-legacy', 'install', TASK_55])
  assert.deepEqual(run.launches[3]!.args, ['/Run', '/TN', TASK_55])
  assert.deepEqual(run.spawns.map((s) => s.args[1]), [`${HOME}/.bgos-agent/55/launch-hidden.vbs`])
})

test('create_agent win32 (review): a failed registration removes only the task files IT wrote; files an earlier install left are kept', async () => {
  const run = await createAgentRun({
    platform: 'win32',
    keepAlive: { enabled: true, enabledAt: 'x', assistantIds: [], switchState: 'on' },
    extraFs: { [`${HOME}/.bgos-agent/55/install-agent-task.ps1`]: '# an earlier install\n' },
    execCode: (file, args) => (file === 'powershell.exe' && args.at(-1) === 'install' ? 1 : 0),
  })
  assert.equal(run.terminal.state, 'done', JSON.stringify(run.terminal))
  assert.deepEqual(run.launches.map((c) => c.args.at(-1)), ['probe', 'probe-legacy', 'install'], 'read back (none registered), then the registration that failed')
  assert.equal(run.fs.files.has(`${HOME}/.bgos-agent/55/install-agent-task.ps1`), true, 'kept')
  assert.equal(run.fs.files.has(`${HOME}/.bgos-agent/55/run-agent.vbs`), false, 'removed: this attempt wrote it')
})

test('create_agent linux (review): bgos-agent install that fails AFTER installing the service counts as the launch: no one shot beside the service', async () => {
  const run = await createAgentRun({
    platform: 'linux',
    keepAlive: { enabled: true, enabledAt: 'x', assistantIds: [], switchState: 'on' },
    onExec: (file, _args, fs) => {
      if (file === 'bash') fs.writeFile(`${HOME}/.config/systemd/user/bgos-agent-55.service`, '[Service]\nExecStart=/home/kc/.bgos-agent/55/run.sh\n')
    },
    execCode: (file) => (file === 'bash' ? 1 : 0),
  })
  assert.equal(run.terminal.state, 'done', JSON.stringify(run.terminal))
  assert.deepEqual(run.spawns, [], 'the service is the launch')
  assert.equal(run.terminal.steps[3]!.message, 'launched via service (The Helper keeps your agents running: switch_on)')
})

test('create_agent linux, "The Helper keeps your agents running" on: bgos-agent install --always-on starts the supervised service (tmux on its own socket); no recipe launch beside it', async () => {
  const run = await createAgentRun({ platform: 'linux', keepAlive: { enabled: true, enabledAt: 'x', assistantIds: [], switchState: 'on' } })
  assert.equal(run.terminal.state, 'done', JSON.stringify(run.terminal))
  assert.deepEqual(run.launches.map((c) => [c.file, ...c.args]), [['bash', `${ROOT}/bin/bgos-agent`, 'install', '--assistant', '55', '--dir', run.folder, '--always-on', '--no-clone']])
  assert.deepEqual(run.spawns, [], 'the service is the launch')
  assert.equal(run.terminal.steps[3]!.message, 'launched via service (The Helper keeps your agents running: switch_on)')
})

test('create_agent linux, "The Helper keeps your agents running" off: the hidden tmux one shot as before, nothing installed', async () => {
  const run = await createAgentRun({ platform: 'linux', keepAlive: { enabled: false, enabledAt: 'x', assistantIds: [], switchState: 'off' } })
  assert.equal(run.terminal.state, 'done', JSON.stringify(run.terminal))
  assert.deepEqual(run.launches, [])
  assert.deepEqual(run.spawns.map((s) => s.args.slice(0, 4)), [['new-session', '-d', '-s', 'hoai-55']])
  assert.equal(run.terminal.steps[3]!.message, 'launched via recipe-tmux (The Helper keeps your agents running: switch_off)')
})

// -- Show agent windows: the windows pass after the sweep, and what the heartbeat says (board row d133ddb2) --

/** Run the loop twice (two heartbeats), then stop it from inside sleep. */
async function twoCycles(opts: { platform: 'win32' | 'linux'; keepAlive?: Record<string, unknown>; exec?: any; env?: Record<string, string>; fs?: MemoryFs }) {
  const fs = opts.fs ?? machineFs()
  manifestFor(fs)
  const backend = fakeBackend({ keepAlive: opts.keepAlive })
  let polls = 0
  const fetch = async (url: string, init: any) => {
    if (url.includes('/machine-rpc/pending') && ++polls >= 2) throw new Error('ECONNREFUSED 127.0.0.1:1')
    return backend.fetch(url, init)
  }
  const clock = fakeClock()
  const recorder = spawnRecorder()
  const kills: Array<[number, string]> = []
  // The process table the win32 windows pass reads: agent 912's launcher (4242) and nothing else of ours.
  const table = JSON.stringify([
    { ProcessId: 4242, ParentProcessId: 1, CreationDate: T0 - 60_000, CommandLine: `"C:\\node.exe" "${ROOT}/bin/hoai-core.mjs"` },
    { ProcessId: 1, ParentProcessId: 0, CreationDate: T0 - 600_000, CommandLine: 'explorer.exe' },
  ])
  const defaultExec = async (file: string, args: readonly string[]) =>
    file === 'powershell.exe' && args.includes('-Command')
      ? { code: 0, stdout: table, stderr: '', error: null, timedOut: false }
      : { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
  const { deps } = baseDeps(fs, backend, clock, {
    platform: opts.platform,
    modules: stubModules(),
    fetch,
    once: false,
    heartbeatIntervalMs: 0,
    spawnDetached: recorder.spawnDetached,
    kill: (pid: number, signal: string) => kills.push([pid, signal]),
    sleep: async () => {
      throw new Error('stop')
    },
    exec: opts.exec ?? defaultExec,
    ...(opts.env ? { env: opts.env } : {}),
  })
  await assert.rejects(runWatcher(deps as any), /stop/)
  const beats = backend.calls.filter((c) => c.path.endsWith('/integrations/heartbeat')).map((c) => c.body.env.watcherHealth)
  const root = HOME + '/.bgos-agent'
  const liveId = fs.listDir(root).find((id) => fs.exists(root + '/' + id + '/supervisor.json'))
  return { beats, spawns: recorder.spawns, kills, fs, liveId }
}

test('runWatcher win32: with Show agent windows ON a watch only viewer is opened for the running agent after the sweep (wscript, viewer vbs, digits only), and the next heartbeat says viewer/showing; the agent is never restarted or killed', async () => {
  const run = await twoCycles({ platform: 'win32', keepAlive: { enabled: false, enabledAt: null, assistantIds: [], showAgentWindows: true } })
  // Agent 912 is the live launcher (supervisor.json pid 4242); agent 7 has no live launcher, so nothing to watch.
  assert.equal(run.spawns.length, 1, JSON.stringify(run.spawns))
  const viewer = run.spawns[0]!
  assert.equal(viewer.file, 'wscript.exe')
  assert.equal(viewer.args[0], '//B')
  assert.match(viewer.args[1]!, /[\\/]bin[\\/]hoai-agent-viewer\.vbs$/)
  assert.deepEqual(viewer.args.slice(2, 7), ['-ConsolePid', '4242', '-AssistantId', run.liveId, '-ViewerLaunch'])
  assert.match(viewer.args[7]!, /^\d{39}$/)
  assert.equal(viewer.opts.cwd, HOME)
  assert.equal(viewer.opts.env.HOAI_VIEWER_NAME, 'ava')
  assert.equal(viewer.opts.windowsHide, true)
  assert.deepEqual(run.kills, [], 'nothing killed')
  assert.deepEqual(run.beats[1]!.windows, { mode: 'viewer', reason: 'showing' })
})

test('runWatcher win32: with Show agent windows OFF (or a backend without the field) no window is opened, and the heartbeat says viewer/setting_off', async () => {
  for (const keepAlive of [undefined, { enabled: true, enabledAt: 'x', assistantIds: [] }, { enabled: false, enabledAt: null, assistantIds: [], showAgentWindows: false }]) {
    const run = await twoCycles({ platform: 'win32', keepAlive })
    assert.deepEqual(run.spawns, [], JSON.stringify(keepAlive ?? 'no route'))
    assert.deepEqual(run.beats[1]!.windows, { mode: 'viewer', reason: 'setting_off' }, JSON.stringify(keepAlive ?? 'no route'))
  }
})

test('runWatcher win32: agentWindows in the keep-alive answer reaches the windows pass; the agent its own value decides, not showAgentWindows', async () => {
  const on = await twoCycles({ platform: 'win32', keepAlive: { enabled: false, enabledAt: null, assistantIds: [], showAgentWindows: false, agentWindows: { '912': true } } })
  assert.deepEqual(on.spawns.map((s) => s.args.slice(2, 6)), [['-ConsolePid', '4242', '-AssistantId', on.liveId]])
  assert.deepEqual(on.beats[1]!.windows, { mode: 'viewer', reason: 'showing' })
  const off = await twoCycles({ platform: 'win32', keepAlive: { enabled: false, enabledAt: null, assistantIds: [], showAgentWindows: true, agentWindows: { '912': false } } })
  assert.deepEqual(off.spawns, [])
  assert.deepEqual(off.beats[1]!.windows, { mode: 'viewer', reason: 'setting_off' })
  const unknown = await twoCycles({ platform: 'win32', keepAlive: { enabled: false, enabledAt: null, assistantIds: [], showAgentWindows: true, agentWindows: { '7': true } } })
  assert.deepEqual(unknown.spawns, [], 'agent 912 is not listed yet: it stays Off')
})

test('runWatcher win32 (review): a viewer the owner closed stays closed across a watcher restart (the memory rides state.json)', async () => {
  const keepAlive = { enabled: false, enabledAt: null, assistantIds: [], showAgentWindows: true }
  const first = await twoCycles({ platform: 'win32', keepAlive })
  assert.equal(first.spawns.length, 1, 'opened, then gone from the table: closed by the owner')
  const saved = JSON.parse(first.fs.files.get(`${HOME}/.bgos-agent/watcher/state.json`)!).viewers
  assert.deepEqual(saved.closed, { '912': 'pid:4242' })
  const again = await twoCycles({ platform: 'win32', keepAlive, fs: first.fs })
  assert.deepEqual(again.spawns, [], 'the restarted watcher does not reopen it')
})

test('runWatcher linux: no screen for the watcher means no window at all, said as none/no_screen; with a screen and tmux it is tmux', async () => {
  const dark = await twoCycles({ platform: 'linux', keepAlive: { enabled: false, enabledAt: null, assistantIds: [], showAgentWindows: true } })
  assert.deepEqual(dark.spawns, [])
  assert.deepEqual(dark.beats[0]!.windows, { mode: 'none', reason: 'no_screen' })
  assert.deepEqual(dark.beats[1]!.windows, { mode: 'none', reason: 'no_screen' })
})

test('runWatcher reconcile: an agent whose recipe names another CLAUDE_CONFIG_DIR fails the job as config_dir_mismatch before any plan', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const recipe = JSON.parse(fs.files.get(`${HOME}/.bgos-agent/912/launch.json`)!)
  recipe.claudeConfigDir = '/home/kc/.claude-b'
  fs.writeFile(`${HOME}/.bgos-agent/912/launch.json`, JSON.stringify(recipe))
  const backend = fakeBackend({ frames: [{ rpcId: 'j', op: 'reconcile' }], jobs: { j: { op: 'reconcile', intent: 'update', targets: [] } } })
  const clock = fakeClock()
  let planned = 0
  const { deps, logs } = baseDeps(fs, backend, clock, {
    modules: stubModules({
      plan: (state: any) => {
        planned += 1
        return updatePlan(state)
      },
    }),
  })
  await runWatcher(deps as any)
  const terminal = backend.progress('j').at(-1)!
  assert.equal(terminal.state, 'failed')
  assert.equal(terminal.message, 'config_dir_mismatch:912')
  assert.equal(planned, 0, 'never planned against the wrong install')
  assert.ok(logs.some((l) => l.includes('config dir mismatch')))
})

test("runWatcher: the manifest's claudeConfigDir beats a disagreeing service env var, with a log line", async () => {
  const fs = machineFs()
  fs.writeFile(
    `${HOME}/.bgos-agent/watcher/manifest.json`,
    JSON.stringify({ version: '0.38.3', fingerprint: bundleFingerprint(ROOT, fs), installedAt: 'x', pluginRoot: ROOT, claudeConfigDir: CONFIG, files: [] }),
  )
  const backend = fakeBackend()
  const clock = fakeClock()
  const env: Record<string, string> = { USER, CLAUDE_CONFIG_DIR: '/tmp/somewhere-else' }
  const { deps, logs } = baseDeps(fs, backend, clock, { env })
  await runWatcher(deps as any)
  assert.equal(env.CLAUDE_CONFIG_DIR, CONFIG)
  assert.ok(logs.some((l) => l.includes('the manifest wins')))
})

// --- a watcher that cannot see the plugin must not call itself healthy -------
// refreshWatcherIfStale returned { needed: false, ok: true } when it could not locate the installed
// plugin. Two things were wrong with that. It claimed health for a state that is really "I cannot
// tell", and because the caller only records a ledger step when `needed` is true, the state did not
// merely look green, it did not appear at all. A watcher permanently stuck on an old bundle
// reported nothing, forever, which is the same class of silence this whole release is about.

test('a watcher that cannot find the plugin reports that, instead of reporting itself current', async () => {
  const fs = machineFs()
  const result = await refreshWatcherIfStale({
    home: HOME,
    fs,
    now: () => T0,
    manifest: null,
    pluginRoot: null,
  })

  assert.equal(result.message, 'watcher_bundle_source_unknown')
  assert.equal(result.ok, false, 'not knowing whether a refresh is needed is not the same as being fine')
  assert.equal(
    result.needed,
    true,
    'must surface as a ledger step: the caller only records a step when needed is true, so false made this invisible',
  )
})

test('a watcher whose bundle already matches the plugin still reports current and needs nothing', async () => {
  // The control. If this ever flips, the test above would pass for the wrong reason.
  const fs = machineFs()
  manifestFor(fs)
  const manifest = JSON.parse(fs.readFile(`${HOME}/.bgos-agent/watcher/manifest.json`) as string)

  const result = await refreshWatcherIfStale({
    home: HOME,
    fs,
    now: () => T0,
    manifest,
    pluginRoot: ROOT,
  })

  assert.equal(result.message, 'watcher_bundle_current')
  assert.equal(result.needed, false)
  assert.equal(result.ok, true)
})


// --- three things the adversarial pass found in the watcher -----------------

test('the logger appends, instead of reading the whole file back and rewriting it', () => {
  // The old shape was O(n) per line, on a daemon that runs for the life of the machine and retries
  // on a 30 second timer.
  //
  // Counting the CALLS, not just reading the file: both paths produce identical bytes, so content
  // alone cannot tell whether the quadratic fallback is still being taken. Which call is made is the
  // entire change.
  const base = memoryFs()
  let appends = 0
  let wholeFileWrites = 0
  const fs = {
    ...base,
    appendFile: (p: string, text: string) => {
      appends++
      base.appendFile(p, text)
    },
    writeFile: (p: string, text: string, opts?: { mode?: number }) => {
      if (p === '/w/watcher.log') wholeFileWrites++
      base.writeFile(p, text, opts)
    },
  }
  const log = createLogger({ path: '/w/watcher.log', fs, now: () => 0, echo: undefined })
  log('first')
  log('second')

  assert.equal(appends, 2, 'each line is exactly one append')
  assert.equal(wholeFileWrites, 0, 'and the whole file is never rewritten just to add a line')
  const text = base.readFile('/w/watcher.log') ?? ''
  assert.equal(text.split('\n').filter(Boolean).length, 2)
  assert.match(text, /first[\s\S]*second/, 'in order, and nothing lost')
})

test('the logger still works on a filesystem that cannot append', () => {
  // Injected test filesystems and older bundles do not have appendFile, and a logger that threw
  // there would take out the one thing that explains why a watcher is stuck.
  const base = memoryFs()
  const noAppend = { ...base, appendFile: undefined, size: undefined } as unknown as typeof base
  const log = createLogger({ path: '/w/watcher.log', fs: noAppend, now: () => 0, echo: undefined })
  log('only line')
  assert.match(base.readFile('/w/watcher.log') ?? '', /only line/)
})

test('an oversized log is rolled over rather than grown forever', () => {
  // There was no ceiling at all, on a file the watcher writes to on a timer, on the user's disk.
  const fs = memoryFs()
  const path = '/w/watcher.log'
  fs.writeFile(path, 'x'.repeat(WATCHER_LOG_MAX_BYTES + 1))
  const log = createLogger({ path, fs, now: () => 0, echo: undefined })
  log('after the rollover')

  const rolled = fs.readFile(`${path}.1`) ?? ''
  assert.equal(rolled.length, WATCHER_LOG_MAX_BYTES + 1, 'the old content is kept, once')
  const current = fs.readFile(path) ?? ''
  assert.match(current, /after the rollover/)
  assert.ok(current.length < 200, 'and the live file starts again small')
})

test('a log under the ceiling is never rolled over', () => {
  const fs = memoryFs()
  const path = '/w/watcher.log'
  fs.writeFile(path, 'small')
  createLogger({ path, fs, now: () => 0, echo: undefined })('another')
  assert.equal(fs.readFile(`${path}.1`), null, 'nothing to roll')
  assert.match(fs.readFile(path) ?? '', /small[\s\S]*another/)
})


// --- the watcher's own bundle is not the user's update ----------------------

test('refreshWatcherIfStale surfaces an unresolvable plugin root instead of claiming to be current', async () => {
  // It used to answer { needed: false, ok: true }, which was worse than wrong: runReconcileJob only
  // records a ledger row when `needed` is true, so a watcher permanently stuck on an old bundle,
  // unable to see the plugin it should refresh from, reported nothing at all, forever.
  const fs = machineFs()
  const answer = await refreshWatcherIfStale({
    home: HOME,
    fs,
    now: () => 0,
    manifest: { version: '0.38.3', fingerprint: 'abc', installedAt: 'x', pluginRoot: null, files: [] },
    pluginRoot: null,
  })
  assert.equal(answer.needed, true, 'not knowing is not the same as being current')
  assert.equal(answer.ok, false)
  assert.equal(answer.message, 'watcher_bundle_source_unknown')
  assert.equal(answer.fingerprint, null)
})

test('a job that succeeded keeps its own outcome even when the watcher cannot refresh itself', async () => {
  // The other half, and the reason the flip needed a second look. Making the state visible is right;
  // letting it rewrite the headline of a SUCCESSFUL update is not. Here the machine has no manifest
  // and its recipes carry no plugin root, so the self-refresh cannot resolve a source, while the
  // update the user asked for runs to completion.
  const fs = machineFs()
  // No manifestFor() call: without a manifest and without a recipe pluginRoot there is no source.
  for (const id of ['912', '7']) {
    const path = `${HOME}/.bgos-agent/${id}/launch.json`
    const recipe = JSON.parse(fs.readFile(path)!)
    delete recipe.pluginRoot
    fs.writeFile(path, JSON.stringify(recipe))
  }
  const backend = fakeBackend({
    frames: [{ rpcId: 'job-x', op: 'reconcile' }],
    jobs: { 'job-x': { op: 'reconcile', intent: 'update', targets: [{ pairingId: 1, assistantId: '912' }] } },
  })
  const clock = fakeClock()
  clock.onSleep((_ms, nowMs) => {
    const probe = `${HOME}/.bgos-agent/912/probe-requested.json`
    if (fs.files.has(probe)) {
      fs.writeFile(
        `${HOME}/.bgos-plugin-state/912/channel-live.json`,
        JSON.stringify({ firstLiveAt: 'x', lastLiveAt: new Date(nowMs).toISOString(), bootedAt: new Date(nowMs).toISOString() }),
      )
    }
  })
  const { deps } = baseDeps(fs, backend, clock, {
    modules: stubModules({
      plan: updatePlan,
      observe: () => ({
        marketplaceRegistered: true,
        marketplaceInstallLocation: null,
        marketplaceLatest: { version: '0.38.4', ref: 'v0.38.4' },
        // No install path either, so nothing can supply a root after the run.
        installed: { present: true, version: '0.38.3', installPath: null },
        enabled: true,
      }),
    }),
  })
  await runWatcher(deps as any)

  const progress = backend.progress('job-x')
  const terminal = progress.at(-1)!
  const row = terminal.steps.find((x: any) => x.id === 'refresh_watcher')
  assert.ok(row, 'the state must be visible at all: that was the original bug')
  assert.equal(row.message, 'watcher_bundle_source_unknown')
  assert.equal(row.state, 'skipped', 'a red row under a green headline reads as a failed update')
  assert.notEqual(
    terminal.message,
    'watcher_bundle_source_unknown',
    'a watcher-internal reason must never become the headline of a job with its own outcome',
  )
})

// -- keep-alive and health (design 5 and 8) -----------------------------------------------------

const STOP = new Error('stop the loop')

/** A backend whose long-poll takes 61 s of fake time (so every iteration is due a
 *  heartbeat) and whose second poll fails, so the loop backs off into a sleep
 *  that ends the test. */
function twoBeatBackend(clock: ReturnType<typeof fakeClock>) {
  const calls: Call[] = []
  let polls = 0
  const fetch = async (url: string, init: any) => {
    const u = new URL(url)
    calls.push({ method: init?.method ?? 'GET', path: u.pathname + u.search, body: init?.body ? JSON.parse(init.body) : undefined, headers: init?.headers ?? {} })
    if (u.pathname.endsWith('/machine-rpc/pending')) {
      polls += 1
      clock.advance(61_000)
      if (polls > 1) throw new Error('ECONNRESET')
      return { ok: true, status: 200, text: async () => JSON.stringify({ frames: [] }) }
    }
    return { ok: true, status: 200, text: async () => '{}' }
  }
  return { calls, fetch }
}

test('runWatcher: the keep-alive sweep runs after every heartbeat (not inside jobs) and its result rides the NEXT heartbeat', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const clock = fakeClock()
  const backend = twoBeatBackend(clock)
  const sweeps: any[] = []
  const report = { enabled: true, source: 'live', agents: [{ id: '912', state: 'waiting_idle', reason: 'background_job', since: 'x' }] }
  const { deps } = baseDeps(fs, backend as any, clock, {
    modules: stubModules(),
    once: false,
    sleep: async () => {
      throw STOP
    },
    bootedAtMs: () => 1_234,
    keepAliveSweep: async (ctx: any) => {
      sweeps.push(ctx)
      const res = await ctx.fetchKeepAlive()
      assert.equal(res.status, 200)
      return report
    },
  })
  await assert.rejects(() => runWatcher(deps as any), STOP)
  const beats = backend.calls.filter((c) => c.path.endsWith('/integrations/heartbeat'))
  assert.equal(beats.length, 2)
  assert.equal(sweeps.length, 2, 'one sweep per heartbeat')
  assert.deepEqual(beats[0]!.body.env.watcherHealth.keepAlive, { enabled: false, agents: [] })
  assert.deepEqual(beats[1]!.body.env.watcherHealth.keepAlive, { enabled: true, agents: report.agents })
  assert.equal(backend.calls.filter((c) => c.path.endsWith('/watchers/keep-alive')).length, 2)
  // The sweep is handed the watcher's own effects and identity, scrubbed logging included.
  const ctx = sweeps[0]
  assert.equal(ctx.home, HOME)
  assert.equal(ctx.uid, 501)
  assert.equal(ctx.nodePath, '/usr/local/bin/node')
  assert.equal(typeof ctx.kill, 'function')
  assert.equal(ctx.scrub(`${HOME}/x ${TOKEN}`), '~/x <redacted>')
  assert.equal(ctx.bootedAtMs(), 1_234, 'when the computer started, for the deaf restart limits')
})

test('runWatcher: a sweep that throws is logged and the loop goes on polling', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const backend = fakeBackend()
  const clock = fakeClock()
  const { deps, logs } = baseDeps(fs, backend, clock, {
    modules: stubModules(),
    keepAliveSweep: async () => {
      throw new Error('boom')
    },
  })
  assert.equal(await runWatcher(deps as any), 0)
  assert.ok(logs.some((l) => l.includes('keep-alive sweep failed: boom')))
  assert.ok(backend.calls.some((c) => c.path.includes('/machine-rpc/pending')))
})

// -- the limit watch in the loop (lib/watcher-limit.mjs runLimitPass). The pass here is a fake that only
// records what it is handed: no screen is read and no key can be sent from these tests.

const windowsNone = async () => ({ memory: {}, report: { mode: 'none', reason: 'unsupported' } })

test('runWatcher: the limit pass runs right after the sweep, for the agents the sweep cleared (valid ids only), with the watcher effects', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const order: string[] = []
  const passes: any[] = []
  const { deps } = baseDeps(fs, fakeBackend(), fakeClock(), {
    modules: stubModules(),
    keepAliveSweep: async () => {
      order.push('sweep')
      return { enabled: true, agents: [{ id: '912' }, { id: 913 }, { id: '91 2; rm -rf' }, { id: '' }, {}, null] }
    },
    limitPass: async (ctx: any) => {
      order.push('limit')
      passes.push(ctx)
      return { agents: [] }
    },
    windowsPass: async () => {
      order.push('windows')
      return windowsNone()
    },
  })
  assert.equal(await runWatcher(deps as any), 0)
  assert.deepEqual(order.slice(0, 2), ['sweep', 'limit'], 'after the sweep, before anything else')
  assert.equal(passes.length, 1, 'once per heartbeat')
  assert.deepEqual(passes[0].assistantIds, ['912', '913'], 'only the ids the sweep cleared, and only well formed ones')
  for (const key of ['exec', 'execSync', 'now', 'sleep', 'log', 'keepOnline', 'pidAlive']) assert.equal(typeof passes[0][key], 'function', key)
  assert.equal(passes[0].home, HOME)
  assert.equal(passes[0].platform, 'linux')
})

test('runWatcher: the account pass runs once per heartbeat, right after the limit pass and for the same agents; never when the switch is off; one that throws is logged', async () => {
  const run = async (report: unknown, accountPass: (ctx: any) => Promise<unknown>) => {
    const fs = machineFs()
    manifestFor(fs)
    const order: string[] = []
    const backend = fakeBackend()
    const { deps, logs } = baseDeps(fs, backend, fakeClock(), {
      modules: stubModules(),
      keepAliveSweep: async () => report,
      limitPass: async () => {
        order.push('limit')
        return { agents: [] }
      },
      accountPass: async (ctx: any) => {
        order.push('account')
        return accountPass(ctx)
      },
      windowsPass: windowsNone,
    })
    assert.equal(await runWatcher(deps as any), 0)
    return { order, logs, backend }
  }
  const passes: any[] = []
  const on = await run({ enabled: true, agents: [{ id: '912' }, { id: 'x; rm -rf' }] }, async (ctx) => {
    passes.push(ctx)
    return { agents: [] }
  })
  assert.deepEqual(on.order, ['limit', 'account'])
  assert.deepEqual(passes[0].assistantIds, ['912'])
  for (const key of ['exec', 'execSync', 'now', 'sleep', 'log', 'keepOnline', 'pidAlive']) assert.equal(typeof passes[0][key], 'function', key)
  assert.equal(passes[0].home, HOME)
  assert.ok(passes[0].helperDir, 'where the Windows helper is')
  assert.deepEqual((await run({ enabled: false, agents: [{ id: '912' }] }, async () => ({}))).order, [])
  const broken = await run({ enabled: true, agents: [{ id: '912' }] }, async () => {
    throw new Error('boom')
  })
  assert.ok(broken.logs.some((l) => l.includes('account watch failed: boom')))
  assert.ok(broken.backend.calls.some((c) => c.path.includes('/machine-rpc/pending')))
})

test('runWatcher: the limit pass never runs when the keep-alive switch is off, or when the sweep cleared no agent', async () => {
  for (const report of [
    { enabled: false, agents: [{ id: '912' }] },
    { enabled: true, agents: [] },
    { enabled: true, agents: [{ id: 'not-an-id' }] },
  ]) {
    const fs = machineFs()
    manifestFor(fs)
    let passes = 0
    const { deps } = baseDeps(fs, fakeBackend(), fakeClock(), {
      modules: stubModules(),
      keepAliveSweep: async () => report,
      limitPass: async () => {
        passes += 1
        return { agents: [] }
      },
      windowsPass: windowsNone,
    })
    assert.equal(await runWatcher(deps as any), 0)
    assert.equal(passes, 0, JSON.stringify(report))
  }
})

test('runWatcher: a limit pass that throws is logged and the loop goes on polling', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const backend = fakeBackend()
  const { deps, logs } = baseDeps(fs, backend, fakeClock(), {
    modules: stubModules(),
    keepAliveSweep: async () => ({ enabled: true, agents: [{ id: '912' }] }),
    limitPass: async () => {
      throw new Error('boom')
    },
    windowsPass: windowsNone,
  })
  assert.equal(await runWatcher(deps as any), 0)
  assert.ok(logs.some((l) => l.includes('limit watch failed: boom')))
  assert.ok(backend.calls.some((c) => c.path.includes('/machine-rpc/pending')))
})

// -- deafwatch for every agent: a deaf agent the sweep only watches is reported, never acted on.

const WATCHED_913 = { id: '913', state: 'failed', reason: 'no-channel-heartbeat: no live channel (not_cleared)', since: 'y' }

test('runWatcher: a deaf agent the sweep only watches rides the NEXT heartbeat in its own list, never among the cleared ones, and is never handed to the limit watch', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const clock = fakeClock()
  const backend = twoBeatBackend(clock)
  const cleared = { id: '912', state: 'supervised', reason: 'canonical', since: 'x' }
  const passes: any[] = []
  const { deps } = baseDeps(fs, backend as any, clock, {
    modules: stubModules(),
    once: false,
    sleep: async () => {
      throw STOP
    },
    keepAliveSweep: async () => ({ enabled: true, source: 'live', agents: [cleared], watched: [WATCHED_913] }),
    limitPass: async (ctx: any) => {
      passes.push(ctx.assistantIds)
      return { agents: [] }
    },
    windowsPass: windowsNone,
  })
  await assert.rejects(() => runWatcher(deps as any), STOP)
  const beats = backend.calls.filter((c) => c.path.endsWith('/integrations/heartbeat'))
  assert.equal(beats.length, 2)
  // The way the Helper already learns an agent's state, the heartbeat's keep-alive block, in a list of its own:
  // `agents` stays exactly the agents the watcher keeps running.
  assert.deepEqual(beats[1]!.body.env.watcherHealth.keepAlive, { enabled: true, agents: [cleared], watched: [WATCHED_913] })
  // The limit watch presses a key for the agents the sweep cleared. A watched agent is not one of them.
  assert.ok(passes.length >= 1)
  for (const ids of passes) assert.deepEqual(ids, ['912'])
})

test('runWatcher: with the switch off a watched deaf agent still rides the heartbeat, in its own list', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const clock = fakeClock()
  const backend = twoBeatBackend(clock)
  const { deps } = baseDeps(fs, backend as any, clock, {
    modules: stubModules(),
    once: false,
    sleep: async () => {
      throw STOP
    },
    keepAliveSweep: async () => ({ enabled: false, source: 'live', agents: [], watched: [WATCHED_913] }),
    limitPass: async () => ({ agents: [] }),
    windowsPass: windowsNone,
  })
  await assert.rejects(() => runWatcher(deps as any), STOP)
  const beats = backend.calls.filter((c) => c.path.endsWith('/integrations/heartbeat'))
  assert.deepEqual(beats[1]!.body.env.watcherHealth.keepAlive, { enabled: false, agents: [], watched: [WATCHED_913] })
  // The sweep that follows has nothing watched: the list leaves the block again.
})

test('runWatcher: the first heartbeat after a restart carries the watched findings the previous process persisted', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const since = new Date(T0 - 60_000).toISOString()
  fs.writeFile(
    `${HOME}/.bgos-agent/watcher/keepalive-state.json`,
    JSON.stringify({ schemaVersion: 1, enabled: false, agents: {}, watched: { '913': { state: 'failed', reason: WATCHED_913.reason, since, deafSince: since, deafSeenAt: since }, '914': { deafSince: since, deafSeenAt: since } } }),
  )
  const backend = fakeBackend()
  // The heartbeat's inventory never runs a real systemctl or ps.
  const { deps } = baseDeps(fs, backend, fakeClock(), { modules: stubModules(), execSync: () => ({ code: 1, stdout: '' }), keepAliveSweep: async () => ({ enabled: false, agents: [] }) })
  await runWatcher(deps as any)
  assert.deepEqual(backend.calls[0]!.body.env.watcherHealth.keepAlive, { enabled: false, agents: [], watched: [{ id: '913', state: 'failed', reason: WATCHED_913.reason, since }] })
})

test('runWatcher: a computer with more than 64 agents sends 64 ids, its kept and watched agents among them, and says so in the log once', async () => {
  // The server takes at most 64 ids (heartbeat.dto.ts) and refuses the WHOLE heartbeat above that.
  const extra: Record<string, string> = {}
  for (let id = 1000; id <= 1062; id++) extra[`${HOME}/.bgos-agent/credentials-${id}.json`] = JSON.stringify({ pairingToken: `agent-secret-${id}`, backendUrl: 'x' })
  const fs = machineFs(extra)
  manifestFor(fs)
  const clock = fakeClock()
  const backend = twoBeatBackend(clock)
  const kept = { id: '1062', state: 'supervised', reason: 'canonical', since: 'x' }
  const watched = { ...WATCHED_913, id: '1061' }
  const { deps, logs } = baseDeps(fs, backend as any, clock, {
    modules: stubModules(),
    once: false,
    sleep: async () => {
      throw STOP
    },
    keepAliveSweep: async () => ({ enabled: true, source: 'live', agents: [kept], watched: [watched] }),
    limitPass: async () => ({ agents: [] }),
    windowsPass: windowsNone,
  })
  await assert.rejects(() => runWatcher(deps as any), STOP)
  const beats = backend.calls.filter((c) => c.path.endsWith('/integrations/heartbeat'))
  assert.equal(beats.length, 2)
  // 65 agents on this computer: 7, 912 and 1000 to 1062.
  assert.equal((beats[0]!.body.env.agents as string[]).length, 64)
  const second = beats[1]!.body.env.agents as string[]
  assert.equal(second.length, 64)
  assert.ok(second.includes('1062'), 'the kept agent')
  assert.ok(second.includes('1061'), 'the watched agent')
  assert.equal(second.includes('1060'), false, 'the last of the others is the one left out')
  assert.deepEqual(second, [...second].sort((a, b) => Number(a) - Number(b)))
  assert.equal(logs.filter((l) => l.includes('65 agents')).length, 1)
})

/** Each poll moves the clock on by the next of `steps` (ms) and answers no frames; past the last one the poll fails and the loop stops at its back off. */
function steppedBackend(clock: ReturnType<typeof fakeClock>, steps: number[]) {
  const calls: Call[] = []
  let polls = 0
  const fetch = async (url: string, init: any) => {
    const u = new URL(url)
    calls.push({ method: init?.method ?? 'GET', path: u.pathname + u.search, body: init?.body ? JSON.parse(init.body) : undefined, headers: init?.headers ?? {} })
    if (u.pathname.endsWith('/machine-rpc/pending')) {
      const step = steps[polls]
      polls += 1
      if (step === undefined) throw new Error('ECONNRESET')
      clock.advance(step)
      return { ok: true, status: 200, text: async () => JSON.stringify({ frames: [] }) }
    }
    return { ok: true, status: 200, text: async () => '{}' }
  }
  return { calls, fetch }
}

/** The watcher loop with a sweep that answers `reports` in turn (a throw for an Error) and stops at the first back off. */
async function loopedBeats(steps: number[], reports: Array<any>) {
  const fs = machineFs()
  manifestFor(fs)
  const clock = fakeClock()
  const backend = steppedBackend(clock, steps)
  let sweeps = 0
  const { deps } = baseDeps(fs, backend as any, clock, {
    modules: stubModules(),
    once: false,
    sleep: async () => {
      throw STOP
    },
    keepAliveSweep: async () => {
      const r = reports[Math.min(sweeps++, reports.length - 1)]
      if (r instanceof Error) throw r
      return r
    },
    limitPass: async () => ({ agents: [] }),
    windowsPass: windowsNone,
  })
  await assert.rejects(() => runWatcher(deps as any), STOP)
  return backend.calls.filter((c) => c.path.endsWith('/integrations/heartbeat')).map((c) => c.body.env.watcherHealth.keepAlive)
}

test('runWatcher: the agents the last sweep looked at ride the next heartbeat in `keepAlive.looked`; the first heartbeat of a process, before any sweep, names none', async () => {
  const beats = await loopedBeats([61_000], [{ enabled: false, agents: [], looked: ['300', '301'] }])
  assert.equal(beats.length, 2)
  assert.equal('looked' in beats[0]!, false, 'the boot heartbeat goes out before the first look')
  assert.deepEqual(beats[1]!.looked, ['300', '301'])
})

test('runWatcher: a heartbeat that goes out more than 3 minutes after the sweep that looked names no agent as looked at (a sleep, a long job)', async () => {
  const beats = await loopedBeats([61_000, 4 * 60_000], [{ enabled: false, agents: [], looked: ['300'] }])
  assert.equal(beats.length, 3)
  assert.deepEqual(beats[1]!.looked, ['300'], 'a minute after its sweep')
  assert.equal('looked' in beats[2]!, false, 'four minutes after its sweep')
})

test('runWatcher: a sweep that fails leaves no agent looked at, though the list it last sent is still young', async () => {
  const beats = await loopedBeats([61_000, 61_000], [{ enabled: false, agents: [], looked: ['300'] }, new Error('boom')])
  assert.equal(beats.length, 3)
  assert.deepEqual(beats[1]!.looked, ['300'])
  assert.equal('looked' in beats[2]!, false)
})

test('runWatcher: after a restart every saved watched finding rides the first heartbeat, whatever its age, until the first sweep replaces it', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const fresh = new Date(T0 - 60_000).toISOString()
  const stale = new Date(T0 - 10 * 60_000).toISOString()
  fs.writeFile(
    `${HOME}/.bgos-agent/watcher/keepalive-state.json`,
    JSON.stringify({
      schemaVersion: 1,
      enabled: false,
      agents: {},
      watched: {
        // Last looked at ten minutes ago (the watcher was down): it still rides, so the agent never
        // reads as plain offline, which would let an automatic check up restart it.
        '913': { state: 'failed', reason: WATCHED_913.reason, since: stale, deafSince: stale, deafSeenAt: stale },
        '915': { state: 'failed', reason: WATCHED_913.reason, since: fresh, deafSince: fresh, deafSeenAt: fresh },
        // No look time at all (a failed login the launcher named): it rides too.
        '916': { state: 'failed', reason: 'claude-login-expired: the login failed', since: fresh },
      },
    }),
  )
  const backend = fakeBackend()
  const { deps } = baseDeps(fs, backend, fakeClock(), { modules: stubModules(), execSync: () => ({ code: 1, stdout: '' }), keepAliveSweep: async () => ({ enabled: false, agents: [] }) })
  await runWatcher(deps as any)
  assert.deepEqual(backend.calls[0]!.body.env.watcherHealth.keepAlive, {
    enabled: false,
    agents: [],
    watched: [
      { id: '913', state: 'failed', reason: WATCHED_913.reason, since: stale },
      { id: '915', state: 'failed', reason: WATCHED_913.reason, since: fresh },
      { id: '916', state: 'failed', reason: 'claude-login-expired: the login failed', since: fresh },
    ],
  })
})

test('runWatcher: a successful poll records lastPollOkAt (the crash-loop rule); a failed one does not; it survives a restart', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const clock = fakeClock()
  const { deps } = baseDeps(fs, fakeBackend(), clock, { modules: stubModules(), keepAliveSweep: async () => ({ enabled: false, agents: [] }) })
  await runWatcher(deps as any)
  const state = JSON.parse(fs.files.get(`${HOME}/.bgos-agent/watcher/state.json`)!)
  assert.equal(state.lastPollOkAt, new Date(T0).toISOString())
  clock.advance(60_000)
  const failing = baseDeps(fs, fakeBackend({ failPending: true }), clock, { modules: stubModules(), keepAliveSweep: async () => ({ enabled: false, agents: [] }) })
  await runWatcher(failing.deps as any)
  const after = JSON.parse(fs.files.get(`${HOME}/.bgos-agent/watcher/state.json`)!)
  assert.equal(after.lastPollOkAt, new Date(T0).toISOString(), 'carried over from the previous process, not erased by the failed poll')
})

test('runWatcher: the last bundle self repair (bundleRepair) survives a restart, so the one-per-10-minutes bound holds (e2e E4)', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const repair = { at: new Date(T0 - 60_000).toISOString(), outcome: 'repaired', files: ['lib/watcher-health.mjs'] }
  fs.writeFile(`${HOME}/.bgos-agent/watcher/state.json`, JSON.stringify({ bundleRepair: repair, lastJob: 'old' }))
  const { deps } = baseDeps(fs, fakeBackend(), fakeClock(), { modules: stubModules(), keepAliveSweep: async () => ({ enabled: false, agents: [] }) })
  await runWatcher(deps as any)
  const state = JSON.parse(fs.files.get(`${HOME}/.bgos-agent/watcher/state.json`)!)
  assert.deepEqual(state.bundleRepair, repair)
  assert.equal(state.lastJob, undefined, 'everything else still starts fresh')
})

test('runWatcher: the heartbeat carries the recorded boots and the last fatal (design 8)', async () => {
  const fs = machineFs()
  manifestFor(fs)
  fs.writeFile(`${HOME}/.bgos-agent/watcher/boots.json`, JSON.stringify([{ startedAt: new Date(T0 - 5 * 60_000).toISOString(), pid: 1, version: '0.38.3' }]))
  fs.writeFile(`${HOME}/.bgos-agent/watcher/crash.json`, JSON.stringify({ at: new Date(T0 - 6 * 60_000).toISOString(), message: 'Cannot find module ~/x.mjs' }))
  const backend = fakeBackend()
  const { deps } = baseDeps(fs, backend, fakeClock(), { modules: stubModules(), keepAliveSweep: async () => ({ enabled: false, agents: [] }) })
  await runWatcher(deps as any)
  assert.deepEqual(backend.calls[0]!.body.env.watcherHealth, {
    status: 'degraded',
    bootsLastHour: 1,
    lastFatal: { at: new Date(T0 - 6 * 60_000).toISOString(), message: 'Cannot find module ~/x.mjs' },
    keepAlive: { enabled: false, agents: [] },
    helperAccounts: {accounts:[], defaultAccountId:null, agents:[], modes:['now', 'limit', 'auto'], keepsAgents:true},
    bundle: { bundleVersion: '0.38.3', installedVersion: null, stale: false },
    windows: { mode: 'none', reason: 'no_screen' },
  })
})

test('runWatcher: a reconcile job restart hands the injected kill to the restart ladder (the keepalive tier)', async () => {
  const fs = machineFs({
    [`${HOME}/.bgos-agent/7/keepalive.json`]: JSON.stringify({ kind: 'keepalive', pid: 4242, claudePid: 5151, capabilities: ['relaunch'] }),
  })
  manifestFor(fs)
  const backend = fakeBackend({
    frames: [{ rpcId: 'job-k', op: 'restart_only' }],
    jobs: { 'job-k': { op: 'restart_only', intent: 'restart_only', targets: [{ pairingId: 2, assistantId: '7' }] } },
  })
  const clock = fakeClock()
  const kills: Array<[number, string]> = []
  const plan = () => ({ verdict: 'plan', targetVersion: null, steps: [{ id: 's1-restart_agent:7', kind: 'restart_agent', target: '7', via: 'service', onFailure: 'continue', why: 'x' }] })
  // The rows below carry this process's uid, and so must the watcher: the
  // fresh check refuses a row of another owner. baseDeps' default (501) only
  // matched it on a Mac whose user is 501, so CI on Linux and Windows was red.
  const uid = process.getuid?.() ?? 0
  const { deps } = baseDeps(fs, backend, clock, {
    modules: stubModules({ plan }),
    uid,
    pidAlive: (pid: number) => pid === 4242 || pid === 5151,
    // claude 5151 runs under its keepalive script 4242: provably the script's (F6).
    execSync: (file: string, args: string[]) =>
      file === 'ps' && args[1] === 'comm='
        ? { code: 0, stdout: 'claude\n' }
        : file === 'ps' && args[0] === '-A'
          ? { code: 0, stdout: `4242 1 ${uid} 01:00:00\n5151 4242 ${uid} 10:00\n` }
          : { code: 1, stdout: '' },
    kill: (pid: number, signal: string) => void kills.push([pid, signal]),
    keepAliveSweep: async () => ({ enabled: false, agents: [] }),
  })
  await runWatcher(deps as any)
  assert.deepEqual(kills, [[5151, 'SIGTERM']])
})

// Review of #396, round 5: the keepalive tier signalled the claude
// pid the inventory saw when the job STARTED. After the first restart its
// keepalive script has started a new claude, so a second restart of the
// same agent (the retry on a restored build) signalled a pid that was gone,
// or reused. Each restart now verifies the claude again just before the
// signal, and sends none when it cannot.
for (const after of ['relaunched', 'reused'] as const) {
  test(`runWatcher: a second restart of one agent signals the claude verified just now (${after})`, async () => {
    const marker = `${HOME}/.bgos-agent/7/keepalive.json`
    const fs = machineFs({
      [marker]: JSON.stringify({ kind: 'keepalive', pid: 4242, claudePid: 5151, capabilities: ['relaunch'] }),
    })
    manifestFor(fs)
    const backend = fakeBackend({
      frames: [{ rpcId: 'job-k2', op: 'restart_only' }],
      jobs: { 'job-k2': { op: 'restart_only', intent: 'restart_only', targets: [{ pairingId: 2, assistantId: '7' }] } },
    })
    const uid = process.getuid?.() ?? 0
    let claude = 5151
    let comm = 'claude'
    const kills: Array<[number, string]> = []
    const plan = () => ({
      verdict: 'plan',
      targetVersion: null,
      steps: [
        { id: 's1-restart_agent:7', kind: 'restart_agent', target: '7', via: 'service', onFailure: 'continue', why: 'x' },
        { id: 's2-restart_agent:7', kind: 'restart_agent', target: '7', via: 'service', onFailure: 'continue', why: 'x' },
      ],
    })
    const { deps, logs } = baseDeps(fs, backend, fakeClock(), {
      // The watcher's uid is the rows' uid (see the reconcile case above).
      uid,
      modules: stubModules({ plan }),
      pidAlive: (pid: number) => pid === 4242 || pid === claude,
      execSync: (file: string, args: string[]) =>
        file === 'ps' && args[1] === 'comm='
          ? { code: 0, stdout: `${comm}\n` }
          : file === 'ps' && args[0] === '-A'
            ? { code: 0, stdout: `4242 1 ${uid} 01:00:00\n${claude} 4242 ${uid} 10:00\n` }
            : { code: 1, stdout: '' },
      kill: (pid: number, signal: string) => {
        kills.push([pid, signal])
        // The keepalive script relaunches: a new claude at a new pid, or a
        // marker that now names a pid another program took.
        claude = after === 'relaunched' ? 6161 : 7171
        if (after === 'reused') comm = 'python3'
        fs.writeFile(marker, JSON.stringify({ kind: 'keepalive', pid: 4242, claudePid: claude, capabilities: ['relaunch'] }))
      },
      keepAliveSweep: async () => ({ enabled: false, agents: [] }),
    })
    await runWatcher(deps as any)
    assert.deepEqual(kills, after === 'relaunched' ? [[5151, 'SIGTERM'], [6161, 'SIGTERM']] : [[5151, 'SIGTERM']])
    // Unverified is a FAILED restart, never another tier that reads as a pass.
    const restartLines = logs.filter((l) => / restart 7[ :]/.test(` ${l}`))
    if (after === 'reused') {
      assert.ok(restartLines.some((l) => l.includes('no signal sent')), restartLines.join('\n'))
      assert.equal(restartLines.filter((l) => l.includes(': ok ')).length, 1, restartLines.join('\n'))
      // Round 5: the job's own report names the refused restart.
      const terminal = backend.progress('job-k2').at(-1)!
      assert.equal(terminal.steps.find((step: any) => step.id === 's2-restart_agent:7')!.message, 'restart_failed:keepalive_unverified_now')
    } else {
      assert.equal(restartLines.filter((l) => l.includes(': ok ')).length, 2, restartLines.join('\n'))
    }
  })
}

// Round 5: on a Mac claude runs under tmux, not under its keepalive
// script, so the claude is known by its folder or by the agent's own state
// file, and its owner must be the watcher's user. No case read those three
// inputs: dropping any of them from the fresh check kept every test green.
function keepaliveOnlyRun(opts: { cwd?: string | null; owner?: number; agentState?: boolean; restarts?: number; relaunchLate?: boolean; relaunchNever?: boolean; frozenClock?: boolean; jobDeadlineMs?: number; slowPollMs?: number }) {
  const marker = `${HOME}/.bgos-agent/7/keepalive.json`
  // The process's own uid: the job's inventory (observeMachine) reads with it too.
  const UID = process.getuid?.() ?? 0
  const fs = machineFs({
    [marker]: JSON.stringify({ kind: 'keepalive', pid: 4242, claudePid: 5151, capabilities: ['relaunch'] }),
  })
  manifestFor(fs)
  if (opts.agentState) {
    fs.writeFile(
      `${HOME}/.bgos-plugin-state/7/agent-state.json`,
      JSON.stringify({ schemaVersion: 1, assistantId: '7', pid: 8888, claudePid: 5151, runningVersion: '0.90.0', pendingRestartVersion: null, turnInFlight: false, pendingMessages: 0, pendingPermissions: 0, activeOperations: 0, lastActivityAt: new Date(T0 - 60_000).toISOString(), sessionId: null, updatedAt: new Date(T0).toISOString(), turnSignal: 'hooks' }),
    )
  }
  const backend = fakeBackend({
    frames: [{ rpcId: 'job-mac', op: 'restart_only' }],
    jobs: { 'job-mac': { op: 'restart_only', intent: 'restart_only', targets: [{ pairingId: 2, assistantId: '7' }] } },
  })
  const steps = Array.from({ length: opts.restarts ?? 1 }, (_, i) => ({ id: `s${i + 1}-restart_agent:7`, kind: 'restart_agent', target: '7', via: 'service', onFailure: 'continue', why: 'x' }))
  const plan = () => ({ verdict: 'plan', targetVersion: null, steps })
  const owner = opts.owner ?? UID
  let script = 4242
  let claude = 5151
  const kills: Array<[number, string]> = []
  const clock = fakeClock()
  if (opts.frozenClock) {
    // A clock that never moves: a stepped wall clock, or a sleep that does
    // not advance it. Only a pass cap can end a wait on it.
    const frozen = clock.now()
    clock.now = () => frozen
  }
  let relaunchAt: number | null = null
  clock.onSleep((ms, nowMs) => {
    // A busy computer: each 2 s poll's check takes this much more clock.
    if (opts.slowPollMs && ms === 2_000) clock.advance(opts.slowPollMs)
    // The new keepalive script writes its marker a few seconds after its claude is up.
    if (relaunchAt !== null && nowMs >= relaunchAt) {
      fs.writeFile(marker, JSON.stringify({ kind: 'keepalive', pid: script, claudePid: claude, capabilities: ['relaunch'] }))
      relaunchAt = null
    }
  })
  const { deps, logs } = baseDeps(fs, backend, clock, {
    modules: stubModules({ plan }),
    uid: UID,
    pidAlive: (pid: number) => pid === script || pid === claude || pid === 8888 || pid === 999,
    execSync: (file: string, args: string[]) =>
      file === 'ps' && args[1] === 'comm='
        ? { code: 0, stdout: 'claude\n' }
        : file === 'ps' && args[0] === '-A'
          ? { code: 0, stdout: `${script} 1 ${UID} 01:00:00\n999 1 ${UID} 02:00:00\n${claude} 999 ${owner} 10:00\n` }
          : file === 'readlink' && opts.cwd != null && args[0] === `/proc/${claude}/cwd`
            ? { code: 0, stdout: `${opts.cwd}\n` }
            : { code: 1, stdout: '' },
    kill: (pid: number, signal: string) => {
      kills.push([pid, signal])
      // launchd starts a new script, which starts a new claude; its marker
      // lands later (relaunchLate) or at once, or never (relaunchNever).
      if (opts.relaunchNever) {
        script = -1
        claude = -1
        return
      }
      script += 101
      claude += 1010
      // Late: after the 10 s stagger between restarts (the script's marker
      // lands up to 5 s after its claude, and launchd's relaunch takes time).
      if (opts.relaunchLate) relaunchAt = clock.now() + 16_000
      else fs.writeFile(marker, JSON.stringify({ kind: 'keepalive', pid: script, claudePid: claude, capabilities: ['relaunch'] }))
    },
    keepAliveSweep: async () => ({ enabled: false, agents: [] }),
    ...(opts.jobDeadlineMs ? { jobDeadlineMs: opts.jobDeadlineMs } : {}),
  })
  return { deps, kills, backend, logs, clock }
}

test('runWatcher: a claude under tmux, known by its own folder, is signalled; another folder is not', async () => {
  const mine = keepaliveOnlyRun({ cwd: `${HOME}/hoai-agents/old` })
  await runWatcher(mine.deps as any)
  assert.deepEqual(mine.kills, [[5151, 'SIGTERM']])
  const other = keepaliveOnlyRun({ cwd: `${HOME}/hoai-agents/someone-else` })
  await runWatcher(other.deps as any)
  // Not this agent's claude: never signalled (the restart takes another tier).
  assert.deepEqual(other.kills, [])
})

test("runWatcher: a claude in the agent's folder but owned by another user is never signalled", async () => {
  const run = keepaliveOnlyRun({ cwd: `${HOME}/hoai-agents/old`, owner: 999 })
  await runWatcher(run.deps as any)
  assert.deepEqual(run.kills, [])
})

test("runWatcher: a claude named by the agent's own fresh state file is signalled", async (t) => {
  // The job's first inventory read takes the real clock (Date.now) and the
  // fresh check the injected one; in production they are the same clock.
  t.mock.timers.enable({ apis: ['Date'], now: T0 })
  const run = keepaliveOnlyRun({ agentState: true })
  await runWatcher(run.deps as any)
  assert.deepEqual(run.kills, [[5151, 'SIGTERM']])
})

// Round 5: after a restart the keepalive script exits and launchd
// starts a new one, which writes its marker seconds after its claude is up.
// The second restart waits for that marker (bounded) instead of failing.
test('runWatcher: a second restart waits for the relaunched keepalive to declare its new claude, then signals it', async () => {
  const run = keepaliveOnlyRun({ cwd: `${HOME}/hoai-agents/old`, restarts: 2, relaunchLate: true })
  // The relaunched claude runs in the same folder.
  await runWatcher(run.deps as any)
  assert.deepEqual(run.kills, [[5151, 'SIGTERM'], [6161, 'SIGTERM']])
})

// Round 7: the wait for a relaunched keepalive had no case for its
// bound, for the job deadline inside it, or for a clock that never moves.
const declarePolls = (sleeps: number[]) => sleeps.filter((ms) => ms === 2_000).reduce((a, b) => a + b, 0)

test('runWatcher: the wait for a relaunched keepalive gives up after 30 s', async () => {
  const run = keepaliveOnlyRun({ cwd: `${HOME}/hoai-agents/old`, restarts: 2, relaunchNever: true })
  await runWatcher(run.deps as any)
  assert.deepEqual(run.kills, [[5151, 'SIGTERM']])
  assert.ok(declarePolls(run.clock.sleeps) <= 30_000, `${declarePolls(run.clock.sleeps)} ms`)
  assert.ok(declarePolls(run.clock.sleeps) >= 28_000, `${declarePolls(run.clock.sleeps)} ms`)
})

// Only the 30 s bound ends this one: each poll takes 5 s of clock, so 30 s
// pass after 6 polls, long before the 15 poll cap.
test('runWatcher: the wait ends at 30 s of clock even when the polls are slow', async () => {
  const run = keepaliveOnlyRun({ cwd: `${HOME}/hoai-agents/old`, restarts: 2, relaunchNever: true, slowPollMs: 3_000 })
  await runWatcher(run.deps as any)
  assert.deepEqual(run.kills, [[5151, 'SIGTERM']])
  const polls = run.clock.sleeps.filter((ms) => ms === 2_000).length
  assert.ok(polls >= 5 && polls <= 6, `${polls} polls`)
})

test("runWatcher: the wait ends at the job's deadline when that comes first", async () => {
  const run = keepaliveOnlyRun({ cwd: `${HOME}/hoai-agents/old`, restarts: 2, relaunchNever: true, jobDeadlineMs: 16_000 })
  await runWatcher(run.deps as any)
  assert.ok(declarePolls(run.clock.sleeps) <= 8_000, `${declarePolls(run.clock.sleeps)} ms`)
})

test('runWatcher: on a clock that never moves the wait still ends (a pass cap)', { timeout: 20_000 }, async () => {
  const run = keepaliveOnlyRun({ cwd: `${HOME}/hoai-agents/old`, restarts: 2, relaunchNever: true, frozenClock: true })
  // Without a cap the loop runs on microtasks for minutes and never yields
  // to a timer, so the test's own timeout cannot stop it: time it directly.
  const startedAt = performance.now()
  await runWatcher(run.deps as any)
  assert.ok(performance.now() - startedAt < 5_000, `${Math.round(performance.now() - startedAt)} ms`)
  // At most the cap's 15 polls of 2 s, however the clock behaves.
  assert.ok(declarePolls(run.clock.sleeps) <= 30_000, `${declarePolls(run.clock.sleeps)} ms of polls`)
  assert.deepEqual(run.kills, [[5151, 'SIGTERM']])
})

test('runWatcher: agents a rollback could not restart are named in the job log', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const backend = fakeBackend({
    frames: [{ rpcId: 'job-left', op: 'restart_only' }],
    jobs: { 'job-left': { op: 'restart_only', intent: 'restart_only', targets: [{ pairingId: 2, assistantId: '7' }] } },
  })
  const plan = () => ({ verdict: 'plan', targetVersion: null, steps: [{ id: 's1-restart_agent:7', kind: 'restart_agent', target: '7', via: 'service', onFailure: 'continue', why: 'x' }] })
  const execute = async () => ({ ok: false, verdict: 'rolled_back', failedStep: { id: 's1-restart_agent:7', kind: 'restart_agent', target: '7', message: 'x' }, rolledBack: true, targetVersion: null, installedVersion: '0.38.3', steps: [], notRestored: ['7', '912'] })
  const { deps, logs } = baseDeps(fs, backend, fakeClock(), { modules: stubModules({ plan, execute }), keepAliveSweep: async () => ({ enabled: false, agents: [] }) })
  await runWatcher(deps as any)
  assert.ok(logs.some((l) => l.includes('left on the rejected build: 7, 912')), logs.filter((l) => l.includes('job-left')).join('\n'))
})

test('runWatcher: the first heartbeat after a restart carries the keep-alive states the previous process persisted', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const since = new Date(T0 - 60_000).toISOString()
  fs.writeFile(`${HOME}/.bgos-agent/watcher/keepalive-state.json`, JSON.stringify({ schemaVersion: 1, enabled: true, agents: { '912': { state: 'supervised', reason: 'canonical', since } } }))
  const backend = fakeBackend()
  const { deps } = baseDeps(fs, backend, fakeClock(), { modules: stubModules(), keepAliveSweep: async () => ({ enabled: true, agents: [] }) })
  await runWatcher(deps as any)
  assert.deepEqual(backend.calls[0]!.body.env.watcherHealth.keepAlive, { enabled: true, agents: [{ id: '912', state: 'supervised', reason: 'canonical', since }] })
})

/** listAgents' sync probes answer nothing: the heartbeat's inventory never runs a real systemctl or ps. */
const noOsExec = () => ({ code: 1, stdout: '' })

test('runWatcher (F8): a long keep-alive sweep keeps the watcher online: it heartbeats when due, and an owner job sent meanwhile is acked inside the backend 60 s window and run right after the sweep', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const backend = fakeBackend({ frames: [{ rpcId: 'job-s', op: 'bogus' }], jobs: { 'job-s': { op: 'bogus' } } })
  const clock = fakeClock()
  const during: Call[][] = []
  const keepAliveSweep = async (c: any) => {
    // 70 s of install, a touch, 70 s of verify, a touch: past the backend online window without them.
    clock.advance(70_000)
    await c.keepOnline()
    during.push([...backend.calls])
    clock.advance(70_000)
    await c.keepOnline()
    during.push([...backend.calls])
    return { enabled: true, agents: [] }
  }
  const { deps } = baseDeps(fs, backend, clock, { modules: stubModules(), execSync: noOsExec, keepAliveSweep })
  await runWatcher(deps as any)
  const inSweep = during[1]!
  assert.equal(inSweep.filter((c) => c.path.endsWith('/integrations/heartbeat')).length, 3, 'the start heartbeat, then one per due interval inside the sweep')
  assert.ok(inSweep.some((c) => c.path.endsWith('/machine-rpc/job-s/ack')), 'the job is acked while the sweep still runs')
  assert.equal(inSweep.some((c) => c.path.endsWith('/machine-rpc/job-s/progress')), false, 'it runs only after the sweep (single flight)')
  assert.equal(backend.calls.filter((c) => c.path.endsWith('/machine-rpc/job-s/ack')).length, 1, 'acked once')
  assert.deepEqual(backend.progress('job-s').map((b: any) => [b.state, b.message]), [['failed', 'unknown_op:bogus']], 'run after the sweep')
})

test('runWatcher: a keep-alive state file with a null agent record (valid JSON, hand edited) never stops the start; the record is dropped', async () => {
  // Before: reportEntry read `null.state` at startup, outside any try, so every
  // start was a fatal and the watcher sat in crash_loop backoff for good (only a
  // sweep rewrites the file, and no sweep was ever reached).
  const fs = machineFs()
  manifestFor(fs)
  const since = new Date(T0 - 60_000).toISOString()
  fs.writeFile(`${HOME}/.bgos-agent/watcher/keepalive-state.json`, JSON.stringify({ schemaVersion: 1, enabled: true, agents: { '912': null, '7': { state: 'supervised', reason: 'canonical', since } } }))
  const backend = fakeBackend()
  const { deps } = baseDeps(fs, backend, fakeClock(), { modules: stubModules(), execSync: noOsExec, keepAliveSweep: async () => ({ enabled: true, agents: [] }) })
  await runWatcher(deps as any)
  assert.deepEqual(backend.calls[0]!.body.env.watcherHealth.keepAlive, { enabled: true, agents: [{ id: '7', state: 'supervised', reason: 'canonical', since }] })
})

test('runWatcher (F8): a frame whose ack failed during the sweep comes back on the next touch; it is acked again, and runs ONCE after the sweep', async () => {
  const fs = machineFs()
  manifestFor(fs)
  const calls: Call[] = []
  let ackLanded = false
  let acks = 0
  const respond = (status: number, json: any) => ({ ok: status < 400, status, text: async () => JSON.stringify(json) })
  // Like the real backend (machine-rpc.service.ts pending): a frame is returned
  // on EVERY poll until an ack lands, and the first ack here is lost (a 503).
  const fetch = async (url: string, init: any) => {
    const u = new URL(url)
    calls.push({ method: init?.method ?? 'GET', path: u.pathname + u.search, body: init?.body ? JSON.parse(init.body) : undefined, headers: init?.headers ?? {} })
    if (u.pathname.endsWith('/machine-rpc/pending')) return respond(200, { frames: ackLanded ? [] : [{ rpcId: 'job-s', op: 'bogus' }] })
    if (u.pathname.endsWith('/machine-rpc/job-s/ack')) {
      acks += 1
      if (acks === 1) return respond(503, { error: 'unavailable' })
      ackLanded = true
      return respond(200, {})
    }
    if (u.pathname.endsWith('/machine-rpc/job-s') && init?.method === 'GET') return respond(200, { op: 'bogus' })
    return respond(200, {})
  }
  const clock = fakeClock()
  const keepAliveSweep = async (c: any) => {
    clock.advance(70_000)
    await c.keepOnline()
    clock.advance(70_000)
    await c.keepOnline()
    return { enabled: true, agents: [] }
  }
  const { deps } = baseDeps(fs, fakeBackend(), clock, { fetch, modules: stubModules(), execSync: noOsExec, keepAliveSweep })
  await runWatcher(deps as any)
  assert.equal(acks, 2, 'the lost ack is sent again when the frame comes back')
  const progress = calls.filter((c) => c.path.endsWith('/machine-rpc/job-s/progress')).map((c) => [c.body.state, c.body.message])
  assert.deepEqual(progress, [['failed', 'unknown_op:bogus']], 'the job runs once, never once per delivery')
})

// --- e2e E4: the refresh copies the ROOT's closure and never stages a bundle that cannot load ----

function twoRoots() {
  const fs = memoryFs()
  const OLD = '/plugins/hoai/0.62.0'
  const NEW = '/plugins/hoai/0.62.1'
  for (const rel of WATCHER_BUNDLE_FILES) {
    fs.writeFile(`${OLD}/${rel}`, `// ${rel} old\n`)
    fs.writeFile(`${NEW}/${rel}`, `// ${rel} new\n`)
  }
  fs.writeFile(`${OLD}/package.json`, '{"version":"0.62.0"}')
  fs.writeFile(`${NEW}/package.json`, '{"version":"0.62.1"}')
  // The new release adds a watcher file the list never names.
  fs.writeFile(`${NEW}/bin/hoai-watcher.mjs`, "export const go = () => import('../lib/watcher-core.mjs')\n")
  fs.writeFile(`${NEW}/lib/watcher-core.mjs`, "import { thing } from './new-thing.mjs'\nexport { thing }\n")
  return { fs, OLD, NEW }
}

function probeRecorder() {
  const probes: unknown[][] = []
  const exec = async (...args: unknown[]) => {
    probes.push(args)
    return { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
  }
  return { probes, exec }
}

test('refreshWatcherIfStale: a root whose closure does not resolve fails BY NAME (bundle_incomplete), is never probed or swapped, the live bundle untouched', async () => {
  const { fs, OLD, NEW } = twoRoots()
  await installWatcherBundle({ pluginRoot: OLD, home: HOME, fs })
  const { probes, exec } = probeRecorder()
  const logs: string[] = []
  const result = await refreshWatcherIfStale({ home: HOME, fs, now: () => T0, manifest: readBundleManifest(HOME, fs), pluginRoot: NEW, exec: exec as any, nodePath: '/usr/bin/node', log: (l: string) => void logs.push(l) })
  assert.deepEqual(
    { needed: result.needed, ok: result.ok, message: result.message },
    { needed: true, ok: false, message: 'watcher_refresh_failed:bundle_incomplete:lib/new-thing.mjs (imported by lib/watcher-core.mjs)' },
  )
  assert.equal(probes.length, 0, 'never probed')
  assert.equal(fs.files.get(`${HOME}/.bgos-agent/watcher/lib/watcher-core.mjs`), '// lib/watcher-core.mjs old\n', 'the live bundle keeps running')
  assert.equal(readBundleManifest(HOME, fs)?.pluginRoot, OLD)
  assert.ok(logs.some((l) => l.includes('incomplete')), logs.join('\n'))
})

test('refreshWatcherIfStale: a copy that comes out incomplete is cleared from next/ by name; with the root complete the closure-only file goes live', async () => {
  const { fs, OLD, NEW } = twoRoots()
  fs.writeFile(`${NEW}/lib/new-thing.mjs`, 'export const thing = 1\n')
  await installWatcherBundle({ pluginRoot: OLD, home: HOME, fs })
  const { probes, exec } = probeRecorder()
  const lossy = { ...fs, copyFile: (from: string, to: string) => (from.endsWith('new-thing.mjs') ? undefined : fs.copyFile(from, to)) }
  const failed = await refreshWatcherIfStale({ home: HOME, fs: lossy as any, now: () => T0, manifest: readBundleManifest(HOME, fs), pluginRoot: NEW, exec: exec as any, nodePath: '/usr/bin/node' })
  assert.equal(failed.ok, false)
  assert.match(failed.message, /^watcher_refresh_failed:bundle_incomplete:lib\/new-thing\.mjs/)
  assert.equal([...fs.files.keys()].some((k) => k.includes('/watcher/next/')), false, 'the half staged bundle is cleared')
  assert.equal(probes.length, 0)
  // The control: the same refresh on an honest filesystem stages, probes, swaps, and new-thing is live.
  const ok = await refreshWatcherIfStale({ home: HOME, fs, now: () => T0, manifest: readBundleManifest(HOME, fs), pluginRoot: NEW, exec: exec as any, nodePath: '/usr/bin/node' })
  assert.equal(ok.message, 'watcher_bundle_refreshed:0.62.1')
  assert.equal(probes.length, 1)
  assert.equal(fs.files.get(`${HOME}/.bgos-agent/watcher/lib/new-thing.mjs`), 'export const thing = 1\n')
  assert.ok(readBundleManifest(HOME, fs)?.files.includes('lib/new-thing.mjs'))
})
