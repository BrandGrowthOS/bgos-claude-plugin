/**
 * The watcher's `checkup` job (check up plan 4.2, packet P3): observe ONE agent from the facts this
 * computer can read, plan with the pure lib/agent-checkup.mjs, execute only the planned safe steps,
 * verify by the boot hello, and post progress whose terminal report carries `findings` and
 * `actions` in the backend's MachineRpcProgressDto shape.
 *
 * The watcher-core rig (test/watcher-core.test.ts): the REAL loop (runWatcher) against an
 * in-process fake backend that records every request, a fake HOME in memory (test/helpers/memory-fs.ts),
 * a fake clock, a fake `ps`, and the REAL restart ladder (lib/agent-restart.mjs) and verify
 * (lib/agent-verify.mjs). Nothing here lists, signals or starts a real process: the real OS sentinel
 * is the first import, and every restart lands as a marker file in the fake HOME.
 *
 * Decisions pinned (Data, from KC's ask that the watcher troubleshoot and fix any reason an agent is
 * offline): the pass auto fixes C3 to C7 (safe restarts and updates only, gated by the safe moment
 * table and the restart budget) and reports C8, C9 and C10. Only a known limit picker with usage
 * back permits an automatic Enter. The wedge window for C5 is 10 minutes of
 * owner messages unanswered with no transcript activity.
 *
 * Run: npx tsx --test test/watcher-checkup.test.ts
 */

// First: any real process listing, signal or launch from the loop fails this file instead of
// acting on the computer it runs on (board row afa70b0c, test/watcher-real-os.guard.test.ts).
import './helpers/real-os-sentinel.ts'

import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { REQUEST_TIMEOUT_MS, freeLimitResult, runWatcher } from '../lib/watcher-core.mjs'
import { checkupTarget, endOldClaudes, isOwnerChannelText, observeAgentForCheckup, parseTranscriptTail, writeKeepAliveRecord } from '../lib/watcher-checkup.mjs'
import { relaunchOnNewLogin } from '../lib/agent-relaunch.mjs'
import { switchSafe } from '../lib/helper-account-watcher.mjs'
import { agentServiceNamesFor, buildLaunchRecipe, listAgents } from '../lib/agent-inventory.mjs'
import { bundleFingerprint } from '../lib/watcher-bundle.mjs'
import { CHANNEL_CORE_FILES, buildKeepAliveCache } from '../lib/keepalive-plan.mjs'
import { CONNECT_FAILURE_FILE_NAME, CONNECT_FAILURE_KEY } from '../lib/claude-preseed.mjs'
import { keepAliveCachePath } from '../lib/watcher-keepalive.mjs'
import { supervisorFileBody } from '../bin/hoai-core.mjs'
import { memoryFs, type MemoryFs } from './helpers/memory-fs.ts'
import { FIXTURE_ORG, seatToken } from './helpers/claude-auth-status.ts'
import { accountScreen, confirmScreen, CHAT, LOGIN_B } from './helpers/account-screens.ts'
import { tmuxAccountCaptureArgs } from '../lib/account-keys.mjs'
import { tmuxCaptureArgs } from '../lib/limit-keys.mjs'
import { tmuxKey } from './helpers/tmux-key.ts'
import { limitScreen } from './helpers/limit-screens.ts'

const HOME = '/home/person'
const USER = 'person'
const TOKEN = 'bgp_' + 'S3cretPairingTokenValue0123456789'
const CONFIG = '/home/person/.claude'
const ROOT = `${CONFIG}/plugins/cache/hoai/hoai/0.38.4`
const T0 = Date.parse('2026-08-25T12:00:00.000Z')
const MIN = 60_000
const MACHINE_ID = '0f3b3c1e-7d3a-4d0c-9a4c-1f2e3d4c5b6a'
const SID = '8c1f0000-0000-4000-8000-000000000001'
const AVA = `${HOME}/hoai-agents/ava`
const TRANSCRIPT = `${CONFIG}/projects/${AVA.replace(/[^a-zA-Z0-9]/g, '-')}/${SID}.jsonl`
const STATE_DIR = `${HOME}/.bgos-agent/912`
const PLUGIN_STATE = `${HOME}/.bgos-plugin-state/912`
const KEEPALIVE_STATE = `${HOME}/.bgos-agent/watcher/keepalive-state.json`

// The backend's DTO bounds (BGOS backend src/dto/integrations/machine-rpc.dto.ts, packet P1).
const TOKEN_RE = /^[a-z][a-z0-9_]{0,39}$/
const AGENT_ID_RE = /^\d{1,16}$/
const OUTCOMES = new Set(['fixed', 'not_fixed', 'skipped'])
const STATUSES = new Set(['OK', 'WARN', 'FAIL'])
const STEP_STATES = new Set(['pending', 'running', 'ok', 'failed', 'skipped'])

// -- the rig ---------------------------------------------------------------------------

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

type Call = { method: string; path: string; body: any }

/** An in-process fake backend: serves the given frames once, the job bodies, records every call. */
function fakeBackend(opts: { frames?: any[]; jobs?: Record<string, any>; keepAlive?: any; keepAliveFault?: (init: any) => any } = {}) {
  const calls: Call[] = []
  let served = false
  const respond = (status: number, json: any) => ({ ok: status < 400, status, text: async () => JSON.stringify(json) })
  const fetch = async (url: string, init: any) => {
    const u = new URL(url)
    const path = u.pathname + u.search
    calls.push({ method: init?.method ?? 'GET', path, body: init?.body ? JSON.parse(init.body) : undefined })
    if (path.includes('/machine-rpc/pending')) {
      if (served) return respond(200, { frames: [] })
      served = true
      return respond(200, { frames: opts.frames ?? [] })
    }
    // The keep-alive answer (GET integrations/watchers/keep-alive), or how it fails, only when a test gives one.
    if (opts.keepAliveFault && u.pathname.endsWith('/integrations/watchers/keep-alive')) return opts.keepAliveFault(init)
    if (opts.keepAlive !== undefined && u.pathname.endsWith('/integrations/watchers/keep-alive')) return respond(200, opts.keepAlive)
    const m = /\/machine-rpc\/([^/]+)$/.exec(u.pathname)
    if (m && init?.method === 'GET') return respond(200, opts.jobs?.[decodeURIComponent(m[1]!)] ?? {})
    return respond(200, {})
  }
  const progress = (rpcId: string) => calls.filter((c) => c.path.endsWith(`/machine-rpc/${rpcId}/progress`)).map((c) => c.body)
  return { calls, fetch, progress }
}

/** One `ps -o pid=,ppid=,uid=,lstart=,args=` line. */
const psLine = (pid: number, ppid: number, cmd: string, start = 'Tue Aug 25 08:00:00 2026') => ` ${pid} ${ppid} 501 ${start} ${cmd}`

/** Agent 912 in ~/hoai-agents/ava: paired, a launch recipe, a live hoai launcher (pid 4242), its pinned session. */
function agentFs(extra: Record<string, string> = {}): MemoryFs {
  const recipe = JSON.stringify(buildLaunchRecipe({ assistantId: '912', cwd: AVA, argv: ['--x'], installMethod: 'marketplace', pluginRoot: ROOT, node: '/usr/bin/node', startedAt: 'x', pid: 4242 }))
  const fs = memoryFs(
    {
      [`${HOME}/.bgos-agent/watcher/credentials.json`]: JSON.stringify({ pairingId: 77, token: TOKEN, backendUrl: 'https://api.example.test', machineId: MACHINE_ID }),
      [`${HOME}/.bgos-agent/credentials-912.json`]: JSON.stringify({ pairingToken: 'agent-secret-912', backendUrl: 'x' }),
      [`${STATE_DIR}/launch.json`]: recipe,
      [`${STATE_DIR}/supervisor.json`]: supervisorFileBody(4242, 'x'),
      [`${STATE_DIR}/session-id`]: `${SID}\n`,
      [`${AVA}/.bgos-agent-id`]: '912\n',
      // A whole plugin root: every file the channel starts from is there (deafwatch names a missing one).
      ...Object.fromEntries(CHANNEL_CORE_FILES.map((rel) => [`${ROOT}/${rel}`, rel.endsWith('.json') ? '{"name":"hoai"}' : '// x\n'])),
      ...extra,
    },
    [AVA],
  )
  fs.writeFile(`${HOME}/.bgos-agent/watcher/manifest.json`, JSON.stringify({ version: '0.38.4', fingerprint: bundleFingerprint(ROOT, fs), installedAt: 'x', pluginRoot: ROOT, files: [] }))
  return fs
}

/** The daemon's published agent-state.json, fresh at T0 (turnSignal hooks). */
function agentState(over: Record<string, unknown> = {}) {
  return JSON.stringify({
    schemaVersion: 1,
    assistantId: '912',
    pid: 4912,
    claudePid: 5912,
    runningVersion: '0.38.4',
    pendingRestartVersion: null,
    turnInFlight: false,
    pendingMessages: 0,
    pendingPermissions: 0,
    activeOperations: 0,
    lastActivityAt: new Date(T0 - 20 * MIN).toISOString(),
    sessionId: SID,
    sessionGeneration: 'a'.repeat(32),
    updatedAt: new Date(T0 - 5_000).toISOString(),
    turnSignal: 'hooks',
    ...over,
  })
}

// Transcript records in the CLI's own envelopes (lib/claude-login.ts, lib/resting.ts, lib/session-library.ts).
const ownerMessage = (atMs: number) =>
  JSON.stringify({ type: 'user', isMeta: true, timestamp: new Date(atMs).toISOString(), message: { role: 'user', content: `<channel source="bgos" chat_id="c1" message_id="9" sender_type="user">\nare you there?\n</channel>` } })
const assistantTurn = (atMs: number) =>
  JSON.stringify({ type: 'assistant', timestamp: new Date(atMs).toISOString(), message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'On it.' }] } })
const apiError = (atMs: number, error: string, text: string) =>
  JSON.stringify({ type: 'assistant', isApiErrorMessage: true, error, timestamp: new Date(atMs).toISOString(), message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }] } })

function writeTranscript(fs: MemoryFs, lines: string[], mtimeMs: number) {
  fs.writeFile(TRANSCRIPT, `${lines.join('\n')}\n`)
  fs.touch(TRANSCRIPT, mtimeMs)
}

/** The server's keep-alive answer to this watcher, placing exactly these agents on this computer (agentWindows). */
const keepAliveAnswer = (ids: string[]) => ({ enabled: false, enabledAt: null, assistantIds: [], switchState: 'off', showAgentWindows: false, agentWindows: Object.fromEntries(ids.map((id) => [id, false])) })

/** The checkup job as the backend enqueues it (P1: op reconcile, intent checkup, one target, a numeric id). */
function checkupJob(rpcId = 'chk-1', targets: any[] = [{ pairingId: 3, assistantId: 912 }]) {
  return { frames: [{ rpcId, op: 'reconcile' }], jobs: { [rpcId]: { rpcId, op: 'reconcile', machineId: MACHINE_ID, intent: 'checkup', targets } } }
}

/** The installed plugin and the marketplace both at 0.38.4 (nothing stale), unless a test says otherwise. */
function stubModules(opts: { latest?: string; onPlan?: (state: any) => void } = {}) {
  return {
    planMachine: (state: any) => {
      opts.onPlan?.(state)
      return { verdict: 'nothing_to_do', targetVersion: null, steps: [] }
    },
    executePlan: async () => {
      throw new Error('executePlan must not run in this test')
    },
    observeMarketplaceInstall: async () => ({
      marketplaceRegistered: true,
      marketplaceInstallLocation: null,
      marketplaceLatest: { version: opts.latest ?? '0.38.4', ref: `v${opts.latest ?? '0.38.4'}` },
      installed: { present: true, version: '0.38.4', installPath: ROOT },
      enabled: true,
    }),
    runClaudeCli: async () => ({ code: 0, stdout: '', stderr: '', timedOut: false }),
  }
}

function rig(fs: MemoryFs, backend: ReturnType<typeof fakeBackend>, clock: ReturnType<typeof fakeClock>, ps: string, overrides: Record<string, unknown> = {}) {
  const logs: string[] = []
  const spawns: Array<{ file: string; args: string[] }> = []
  const kills: Array<[number, string]> = []
  const execCalls: string[] = []
  const live = new Set([4242, ...((overrides.alive as number[] | undefined) ?? [])])
  const deps = {
    home: HOME,
    env: { USER },
    platform: 'linux',
    fetch: backend.fetch as any,
    fs,
    exec: async (file: string, args: string[]) => {
      execCalls.push(`${file} ${args.join(' ')}`)
      if (file === 'ps') return { code: 0, stdout: `${ps}\n`, stderr: '', error: null, timedOut: false }
      return { code: 1, stdout: '', stderr: '', error: null, timedOut: false }
    },
    spawnDetached: (file: string, args: readonly string[]) => {
      spawns.push({ file, args: [...args] })
      return { pid: 4343 }
    },
    now: clock.now,
    sleep: clock.sleep,
    once: true,
    nodePath: '/usr/local/bin/node',
    uid: 501,
    username: USER,
    pidAlive: (pid: number) => live.has(pid),
    execSync: () => ({ code: 1, stdout: '' }),
    kill: (pid: number, signal: string) => void kills.push([pid, signal]),
    hasTmux: true,
    hasScript: true,
    echo: (line: string) => logs.push(line),
    modules: stubModules(),
    // The sweep and the windows pass are other packets; here they never act.
    keepAliveSweep: async () => ({ enabled: false, agents: [] }),
    windowsPass: async () => ({ memory: {}, report: { mode: 'none', reason: 'unsupported' } }),
    // A fake `claude auth status --json`: the owner's account B is signed in now. The CLI never runs.
    readClaudeAccount: () => ({ ok: true, token: ACCOUNT_B, readAt: clock.now() }),
    ...overrides,
  }
  delete (deps as any).alive
  return { deps, logs, spawns, kills, execCalls }
}

/** The daemon answers the boot hello probe: the first sleep after a probe lands writes a newer lastLiveAt. */
function daemonAnswersProbe(fs: MemoryFs, clock: ReturnType<typeof fakeClock>) {
  clock.onSleep((_ms, nowMs) => {
    if (fs.files.has(`${STATE_DIR}/probe-requested.json`)) {
      fs.writeFile(`${PLUGIN_STATE}/channel-live.json`, JSON.stringify({ firstLiveAt: new Date(nowMs - 3_600_000).toISOString(), lastLiveAt: new Date(nowMs).toISOString(), bootedAt: new Date(nowMs).toISOString() }))
    }
  })
}

const terminalOf = (backend: ReturnType<typeof fakeBackend>, rpcId = 'chk-1') => backend.progress(rpcId).at(-1)!

/** Every progress body fits the backend's DTO (P1), so the terminal report can never be a 400. */
function assertDtoShape(bodies: any[]) {
  for (const body of bodies) {
    assert.ok(['planning', 'running', 'done', 'failed', 'rolled_back'].includes(body.state), `state ${body.state}`)
    for (const s of body.steps ?? []) {
      assert.ok(s.id.length <= 64 && s.kind.length <= 64, `step ${s.id}`)
      assert.ok(STEP_STATES.has(s.state), `step state ${s.state}`)
      if (s.message != null) assert.ok(s.message.length <= 300)
    }
    if (body.message != null) assert.ok(body.message.length <= 300, 'message over 300')
    assert.ok((body.findings ?? []).length <= 24 && (body.actions ?? []).length <= 24)
    for (const f of body.findings ?? []) {
      assert.match(f.cause, TOKEN_RE)
      if (f.target != null) assert.match(f.target, AGENT_ID_RE)
      assert.ok(STATUSES.has(f.status), `status ${f.status}`)
      assert.ok(typeof f.detail === 'string' && f.detail.length <= 400)
      if (f.fix != null) assert.ok(typeof f.fix === 'string' && f.fix.length <= 400)
    }
    for (const a of body.actions ?? []) {
      assert.match(a.cause, TOKEN_RE)
      assert.match(a.did, TOKEN_RE)
      if (a.target != null) assert.match(a.target, AGENT_ID_RE)
      assert.ok(OUTCOMES.has(a.outcome), `outcome ${a.outcome}`)
      assert.ok(typeof a.detail === 'string' && a.detail.length <= 400)
    }
  }
}

function assertNoSecrets(texts: string[], what: string) {
  for (const text of texts) {
    for (const secret of [TOKEN, 'agent-secret-912', HOME]) assert.equal(text.includes(secret), false, `${what} leaked ${secret}: ${text.slice(0, 200)}`)
  }
}

const keepAliveRecord = (fs: MemoryFs) => JSON.parse(fs.readFile(KEEPALIVE_STATE) ?? '{"agents":{}}').agents?.['912'] ?? null
const restartRequested = (fs: MemoryFs) => fs.files.has(`${STATE_DIR}/restart-requested.json`)

// -- the brief's three cases --------------------------------------------------------------------

test('one pass fixes a dead daemon AND reports a signed out login: the login first, then the connector restarted and verified', async () => {
  // claude runs (its pinned session on the command line) with NO daemon under it: no fresh state, no
  // pairing lock. The transcript ends in the CLI's authentication_failed envelope.
  const fs = agentFs()
  writeTranscript(fs, [assistantTurn(T0 - 50 * MIN), ownerMessage(T0 - 45 * MIN), apiError(T0 - 45 * MIN, 'authentication_failed', 'Login expired · Please run /login')], T0 - 45 * MIN)
  const ps = [psLine(1, 0, '/sbin/init'), psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`), psLine(5912, 3000, `claude --resume ${SID}`)].join('\n')
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  // What the keep-alive record says WHILE the verify runs: the attempt is on disk before the act, so
  // a watcher killed mid restart still counts it (the sweep's F8 rule).
  const duringVerify: any[] = []
  clock.onSleep(() => duringVerify.push(keepAliveRecord(fs)))
  daemonAnswersProbe(fs, clock)
  const run = rig(fs, backend, clock, ps, { alive: [3000, 5912] })
  assert.equal(await runWatcher(run.deps as any), 0)
  assert.equal(duringVerify[0]?.attempts, 1, 'spent before the act')
  assert.equal(duringVerify[0]?.reason, 'checkup_restarting')

  const terminal = terminalOf(backend)
  assert.equal(terminal.state, 'done')
  assert.deepEqual(
    terminal.findings.map((f: any) => [f.cause, f.status, f.target]),
    [
      ['daemon_down', 'FAIL', '912'],
      ['login_expired', 'FAIL', '912'],
    ],
  )
  assert.match(terminal.findings[1].fix, /\/login/)
  assert.equal(terminal.findings[0].fix, undefined, 'the watcher fixes C3 itself: no owner fix')
  // Reported first, then the one restart, which the boot hello proved.
  assert.deepEqual(
    terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]),
    [
      ['login_expired', 'report', 'not_fixed'],
      ['daemon_down', 'restart_agent', 'fixed'],
    ],
  )
  assert.match(terminal.actions[0].detail, /\/login/)
  assert.match(terminal.actions[1].detail, /marker/)
  // The real restart ladder: the live launcher's marker, nothing killed, nothing spawned.
  assert.equal(restartRequested(fs), true)
  assert.deepEqual(run.kills, [])
  assert.deepEqual(run.spawns, [])
  // The restart is spent on the keep-alive budget the sweep shares (1 per 30 min, 3 attempts).
  const record = keepAliveRecord(fs)
  assert.equal(record.lastRestartAt, new Date(T0).toISOString())
  assert.equal(record.attempts, 1)
  assert.equal(record.state, 'restarted')
  // planning, then running with the steps, then the terminal.
  const progress = backend.progress('chk-1')
  assert.equal(progress[0].state, 'planning')
  assert.deepEqual(
    terminal.steps.map((s: any) => `${s.kind}:${s.state}`),
    ['observe:ok', 'report:ok', 'restart_agent:ok', 'verify_agent:ok'],
  )
  assertDtoShape(progress)
  assertNoSecrets(backend.calls.map((c) => JSON.stringify(c.body ?? {})), 'request body')
  assertNoSecrets(run.logs, 'log line')
})

test('a wedged session inside the safe window is restarted ONCE; the next pass is held by the restart budget', async () => {
  // claude and its daemon alive and idle (fresh state, nothing owed, hooks), an owner message
  // delivered 15 min ago, newer than any model activity (20 min ago): past the 10 min wedge window.
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState() })
  writeTranscript(fs, [assistantTurn(T0 - 20 * MIN), ownerMessage(T0 - 15 * MIN)], T0 - 15 * MIN)
  fs.writeFile(`${PLUGIN_STATE}/channel-beacon.json`, '{}')
  fs.touch(`${PLUGIN_STATE}/channel-beacon.json`, T0 - 5_000)
  const ps = [psLine(1, 0, '/sbin/init'), psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`), psLine(5912, 3000, `claude --resume ${SID}`), psLine(4912, 5912, `node ${ROOT}/server.ts`)].join('\n')
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  daemonAnswersProbe(fs, clock)
  const run = rig(fs, backend, clock, ps, { alive: [3000, 5912, 4912] })
  await runWatcher(run.deps as any)

  const terminal = terminalOf(backend)
  assert.equal(terminal.state, 'done')
  assert.deepEqual(terminal.findings.map((f: any) => f.cause), ['wedged_session'])
  assert.match(terminal.findings[0].detail, /15 min/)
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['wedged_session', 'restart_agent', 'fixed']])
  assert.equal(restartRequested(fs), true)
  assert.equal(keepAliveRecord(fs).attempts, 1)

  // The same tap again a minute later: still wedged in the fixture, but the budget (one restart per
  // agent per 30 min) holds it. Not fixed yet, with the reason, nothing written (helperwedge finding 2:
  // a held fix is never a result the app reads as healthy).
  fs.rm(`${STATE_DIR}/restart-requested.json`)
  fs.writeFile(`${PLUGIN_STATE}/agent-state.json`, agentState({ updatedAt: new Date(clock.now() + MIN - 5_000).toISOString() }))
  fs.writeFile(`${PLUGIN_STATE}/channel-beacon.json`, '{}')
  fs.touch(`${PLUGIN_STATE}/channel-beacon.json`, clock.now() + MIN - 5_000)
  clock.advance(MIN)
  const again = fakeBackend(checkupJob('chk-2'))
  const second = rig(fs, again, clock, ps, { alive: [3000, 5912, 4912] })
  await runWatcher(second.deps as any)
  const held = terminalOf(again, 'chk-2')
  assert.equal(held.state, 'done')
  assert.deepEqual(held.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['wedged_session', 'restart_agent', 'not_fixed']])
  assert.match(held.actions[0].detail, /^Not fixed yet \(restart_rate_limited: /)
  assert.match(held.message, /not fixed yet 1 \(held: restart_rate_limited\)/)
  assert.equal(restartRequested(fs), false, 'restarted once, not twice')
  assert.equal(keepAliveRecord(fs).attempts, 1)
  assertDtoShape([...backend.progress('chk-1'), ...again.progress('chk-2')])
})

test('a wedged session outside the safe window waits with the reason, and nothing is touched', async () => {
  // Outside the safe window for a WEDGE means still making progress (a hook event 2 min ago) or a job
  // under claude: a turn flag alone no longer holds it (helperwedge finding 1).
  for (const [reason, stateOver, extraPs] of [
    ['turn_in_flight', { turnInFlight: true }, ''],
    ['background_job', {}, `\n${psLine(6000, 5912, `/bin/zsh -c source ${HOME}/.claude/shell-snapshots/snapshot-zsh-1.sh && eval 'python monitor.py'`)}`],
  ] as const) {
    const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState(stateOver) })
    writeTranscript(fs, [assistantTurn(T0 - 20 * MIN), ownerMessage(T0 - 15 * MIN)], T0 - 15 * MIN)
    fs.writeFile(`${HOME}/.bgos-plugin-state/hooks/${SID}/events.jsonl`, '{}\n')
    fs.touch(`${HOME}/.bgos-plugin-state/hooks/${SID}/events.jsonl`, T0 - 2 * MIN)
    const ps = [psLine(1, 0, '/sbin/init'), psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`), psLine(5912, 3000, `claude --resume ${SID}`), psLine(4912, 5912, `node ${ROOT}/server.ts`)].join('\n') + extraPs
    const backend = fakeBackend(checkupJob())
    const clock = fakeClock()
    const run = rig(fs, backend, clock, ps, { alive: [3000, 5912, 4912, 6000] })
    await runWatcher(run.deps as any)
    const terminal = terminalOf(backend)
    assert.equal(terminal.state, 'done', reason)
    assert.deepEqual(terminal.findings.map((f: any) => f.cause), ['wedged_session'], reason)
    assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['wedged_session', 'restart_agent', 'not_fixed']], reason)
    assert.match(terminal.actions[0].detail, new RegExp(`^Not fixed yet \\(${reason}: `))
    assert.match(terminal.actions[0].detail, /Nothing was restarted/)
    assert.equal(restartRequested(fs), false, reason)
    assert.equal(fs.files.has(`${STATE_DIR}/probe-requested.json`), false, `${reason}: no verify without a restart`)
    assert.equal(keepAliveRecord(fs), null, `${reason}: no attempt spent`)
    assert.deepEqual(run.kills, [])
    assertDtoShape(backend.progress('chk-1'))
  }
})

test('a usage limit is reported with its reset time and never restarted, even when the silence looks like a wedge', async () => {
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState() })
  writeTranscript(
    fs,
    [assistantTurn(T0 - 40 * MIN), ownerMessage(T0 - 30 * MIN), apiError(T0 - 30 * MIN, 'rate_limit', "You've hit your session limit · resets 7:40pm (Asia/Dubai)"), ownerMessage(T0 - 15 * MIN)],
    T0 - 15 * MIN,
  )
  const ps = [psLine(1, 0, '/sbin/init'), psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`), psLine(5912, 3000, `claude --resume ${SID}`), psLine(4912, 5912, `node ${ROOT}/server.ts`)].join('\n')
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  const run = rig(fs, backend, clock, ps, { alive: [3000, 5912, 4912] })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.equal(terminal.state, 'done')
  assert.deepEqual(terminal.findings.map((f: any) => [f.cause, f.status]), [['usage_limit', 'WARN']])
  assert.match(terminal.findings[0].fix, /resets at 7:40pm \(Asia\/Dubai\)/)
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['usage_limit', 'report', 'not_fixed']])
  assert.equal(restartRequested(fs), false)
  assert.equal(fs.files.has(`${STATE_DIR}/probe-requested.json`), false)
  assert.equal(keepAliveRecord(fs), null)
  assert.deepEqual(run.spawns, [])
  assert.deepEqual(run.kills, [])
  assertDtoShape(backend.progress('chk-1'))
})

// -- C9 with usage back: one Enter on the limit screen (Kc 2026-11-01) -----------------------------------

/** The CLI's own limit envelope, with the machine readable reset (apiErrorParams.rate_limit_info.resetsAt, Unix seconds). */
const limitEnvelope = (atMs: number, resetsAtMs: number) =>
  JSON.stringify({
    type: 'assistant',
    isApiErrorMessage: true,
    error: 'rate_limit',
    apiError: 'usage_limit_reached',
    apiErrorStatus: 429,
    apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: resetsAtMs / 1000, rateLimitType: 'five_hour' } },
    timestamp: new Date(atMs).toISOString(),
    message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: "You've hit your session limit · resets 7:40pm (Asia/Dubai)" }] },
  })
const LIMIT_SCREEN = [
  "  ⎿  You've hit your session limit · resets 7:40pm (Asia/Dubai)",
  '',
  '╭──────────────────────────────────────────────────╮',
  '│ What do you want to do?                          │',
  '│                                                  │',
  '│ ❯ 1. Stop and wait for limit to reset            │',
  '│   2. Add funds to continue with usage credits    │',
  '│                                                  │',
  '│ Enter to confirm · Esc to cancel                 │',
  '╰──────────────────────────────────────────────────╯',
].join('\n')
const SOCKET = agentServiceNamesFor('912', HOME, 'linux')!.current.tmuxSocket

for (const [name, pane, expected] of [
  ['account menu', accountScreen({ marker: '>' }), /account screen/],
  ['history confirmation', confirmScreen(), /account screen/],
  ['legacy menu', accountScreen({ head: 'Started as another account', numbered: true }).replace(/.*Started as    owner-a.*\n/, ''), /account screen/],
  ['normal chat', CHAT, null],
  ['quoted menu above the chat', accountScreen({ below: [CHAT] }), null],
  ['notice about a missed message', 'This session belongs to another account, so nothing was sent.', null],
] as const) {
  test(`checkup reads the agent pane without answering it: ${name}`, async () => {
    const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState(), [`${HOME}/.claude.json`]: JSON.stringify({ oauthAccount: { emailAddress: LOGIN_B } }) })
    const ps = [psLine(5912, 4242, `claude --resume ${SID}`), psLine(4912, 5912, `node ${ROOT}/server.ts`)].join('\n')
    const backend = fakeBackend(checkupJob())
    const run = rig(fs, backend, fakeClock(), ps, { alive: [4912, 5912] })
    const exec = run.deps.exec
    const tmux: string[][] = []
    run.deps.exec = async (file, args) => {
      if (file !== 'tmux') return exec(file, args)
      tmux.push(args)
      return { code: 0, stdout: pane, stderr: '', error: null, timedOut: false }
    }
    await runWatcher(run.deps as any)
    const terminal = terminalOf(backend)
    assert.deepEqual(terminal.findings.map((f: any) => [f.cause, f.target]), expected ? [['account_screen', '912']] : [])
    // One read of the pane and its width (round 5: the menu's rule is measured against it), nothing sent.
    assert.deepEqual(tmux, [tmuxAccountCaptureArgs(SOCKET)])
    assert.deepEqual(tmuxAccountCaptureArgs(SOCKET), ['-L', SOCKET, 'capture-pane', '-p', '-t', `=${SOCKET}:`, ';', 'display-message', '-p', '-t', `=${SOCKET}:`, 'hoai-pane-width:#{pane_width}'])
    assert.equal(fs.files.has(`${STATE_DIR}/account-stop.json`), !!expected)
    if (expected) {
      assert.match(terminal.findings[0].detail, expected)
      assert.deepEqual(terminal.actions.map((a: any) => [a.did, a.outcome]), [['report', 'not_fixed']])
      assert.match(terminal.findings[0].fix, /account screen/)
    }
    assert.doesNotMatch(JSON.stringify([terminal, run.logs]), /@|example\.com|Next step, yours/)
    assert.equal(restartRequested(fs), false)
    assert.deepEqual(run.kills, [])
    assertDtoShape(backend.progress('chk-1'))
  })
}

// Two seats of one Team organization, in the CLI's real key set (orgId and email).
const ACCOUNT_A = seatToken('a')
const ACCOUNT_B = seatToken('b')
/** What the limit watch's first look at a limit writes: the account signed in at it, as a token. */
function seenAtLimit(fs: MemoryFs, limitAtMs: number, token: string) {
  const limitAccount = { limitAt: new Date(limitAtMs).toISOString(), token }
  fs.writeFile(`${HOME}/.bgos-agent/watcher/limit-watch.json`, `${JSON.stringify({ schemaVersion: 1, agents: { 912: { limitAccount } } })}\n`)
}

/** ps for the live claude and daemon of agent 912, and a fake tmux on its socket whose pane is the limit screen until ONE Enter. */
function limitExec(ps: string) {
  const tmux: string[][] = []
  const state = { entered: 0 }
  const exec = async (file: string, args: string[]) => {
    if (file === 'ps') return { code: 0, stdout: `${ps}\n`, stderr: '', error: null, timedOut: false }
    if (file === 'tmux') {
      tmux.push([...args])
      if (args[1] !== SOCKET) return { code: 1, stdout: '', stderr: 'no server running', error: null, timedOut: false }
      if (args[2] === 'capture-pane') return { code: 0, stdout: state.entered ? '│ > \n' : `${LIMIT_SCREEN}\n`, stderr: '', error: null, timedOut: false }
      const key = tmuxKey(args, state.entered ? '' : LIMIT_SCREEN)
      if (key?.pressed) state.entered += 1
      if (key) return { code: 0, stdout: key.stdout, stderr: '', error: null, timedOut: false }
    }
    return { code: 1, stdout: '', stderr: '', error: null, timedOut: false }
  }
  return { exec, tmux, state }
}

test('a usage limit with usage back (the login changed after it): the checkup presses ONE Enter on the limit screen, verified by a fresh turn', async () => {
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState() })
  writeTranscript(fs, [assistantTurn(T0 - 40 * MIN), ownerMessage(T0 - 31 * MIN), limitEnvelope(T0 - 30 * MIN, T0 + 3 * 60 * MIN), ownerMessage(T0 - 15 * MIN)], T0 - 15 * MIN)
  // The owner switched the Claude account 10 minutes ago: account A was signed in at the limit (the
  // watcher's first look recorded it), account B is signed in now.
  seenAtLimit(fs, T0 - 30 * MIN, ACCOUNT_A)
  const ps = [psLine(1, 0, '/sbin/init'), psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`), psLine(5912, 3000, `claude --resume ${SID}`), psLine(4912, 5912, `node ${ROOT}/server.ts`)].join('\n')
  const fake = limitExec(ps)
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  clock.onSleep((_ms, nowMs) => {
    if (fake.state.entered === 1 && !fs.readFile(TRANSCRIPT)!.includes('"On it."', fs.readFile(TRANSCRIPT)!.indexOf('usage_limit_reached'))) {
      fs.writeFile(TRANSCRIPT, `${fs.readFile(TRANSCRIPT)}${assistantTurn(nowMs)}\n`)
    }
  })
  const run = rig(fs, backend, clock, ps, { alive: [3000, 5912, 4912], exec: fake.exec })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.equal(terminal.state, 'done')
  assert.deepEqual(terminal.findings.map((f: any) => [f.cause, f.status]), [['usage_limit', 'WARN']])
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['usage_limit', 'free_limit', 'fixed']])
  assert.match(terminal.actions[0].detail, /Enter once/)
  assert.equal(fake.state.entered, 1, 'exactly one Enter')
  for (const args of fake.tmux) {
    const verb = args[2]
    // the account check's read (the pane and its width) or the limit's own read; the one key
    if (verb === 'capture-pane') assert.ok([tmuxAccountCaptureArgs(SOCKET), tmuxCaptureArgs(SOCKET)].some((read) => JSON.stringify(read) === JSON.stringify(args)), JSON.stringify(args))
    else assert.ok(tmuxKey(args, ''), `tmux ${verb}`)
  }
  assert.equal(restartRequested(fs), false, 'a usage limit is never restarted')
  assert.deepEqual(run.spawns, [])
  assert.deepEqual(run.kills, [])
  assertDtoShape(backend.progress('chk-1'))
})

test('a usage limit with usage back but a corrupt Enter record: the checkup never presses for the hour, and keeps the bad copy', async () => {
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState() })
  // Usage back on the reset time (5 minutes ago): a torn watch record also loses the account seen at the
  // limit, so the reset is the proof this hold is tested on.
  writeTranscript(fs, [assistantTurn(T0 - 40 * MIN), ownerMessage(T0 - 31 * MIN), limitEnvelope(T0 - 30 * MIN, T0 - 5 * MIN), ownerMessage(T0 - 15 * MIN)], T0 - 15 * MIN)
  // A torn write: the record may have held an Enter a minute ago, so it counts as one just now.
  const watchFile = `${HOME}/.bgos-agent/watcher/limit-watch.json`
  const torn = '{"schemaVersion":1,"agents":{"912":{"lastEnterAt":"'
  fs.writeFile(watchFile, torn)
  const ps = [psLine(1, 0, '/sbin/init'), psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`), psLine(5912, 3000, `claude --resume ${SID}`), psLine(4912, 5912, `node ${ROOT}/server.ts`)].join('\n')
  const fake = limitExec(ps)
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  const run = rig(fs, backend, clock, ps, { alive: [3000, 5912, 4912], exec: fake.exec })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.equal(terminal.state, 'done')
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['usage_limit', 'free_limit', 'skipped']])
  assert.equal(fake.state.entered, 0, 'no Enter on a record that cannot be read')
  assert.deepEqual(fake.tmux, [tmuxAccountCaptureArgs(SOCKET)], 'only the read-only check for consent')
  assert.equal(fs.readFile(`${watchFile}.lost`), torn, 'the bad copy is kept for a person')
  assert.equal(restartRequested(fs), false)
  assertDtoShape(backend.progress('chk-1'))
})

test('a usage limit still in force: the checkup reports it without pressing the screen', async () => {
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState() })
  writeTranscript(fs, [assistantTurn(T0 - 40 * MIN), limitEnvelope(T0 - 30 * MIN, T0 + 3 * 60 * MIN)], T0 - 30 * MIN)
  // The account did not change since the limit: the first look records B, and B is signed in now. A
  // credential file touched since (a token refresh) proves nothing.
  fs.writeFile(`${CONFIG}/.credentials.json`, 'NEVER-READ')
  fs.touch(`${CONFIG}/.credentials.json`, T0 - 5 * MIN)
  const ps = [psLine(1, 0, '/sbin/init'), psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`), psLine(5912, 3000, `claude --resume ${SID}`), psLine(4912, 5912, `node ${ROOT}/server.ts`)].join('\n')
  const fake = limitExec(ps)
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  const run = rig(fs, backend, clock, ps, { alive: [3000, 5912, 4912], exec: fake.exec })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['usage_limit', 'report', 'not_fixed']])
  assert.deepEqual(fake.tmux, [tmuxAccountCaptureArgs(SOCKET)], 'only the read-only check for consent')
  assertDtoShape(backend.progress('chk-1'))
})

test('the checkup words for an Enter not pressed name the real reason, and a still limited one says the watcher waits for the reset', () => {
  const unsaved = freeLimitResult({ outcome: 'not_pressed', reason: 'record_unsaved' })
  assert.match(unsaved.detail, /could not be recorded on disk/)
  assert.doesNotMatch(unsaved.detail, /screen changed/)
  assert.match(freeLimitResult({ outcome: 'not_pressed', reason: 'screen_changed' }).detail, /screen changed before the key/)
  // A helper that timed out may or may not have delivered the key: never claim it was not sent.
  const timedOut = freeLimitResult({ outcome: 'not_pressed', reason: 'helper_timed_out' })
  assert.match(timedOut.detail, /may have reached/)
  assert.doesNotMatch(timedOut.detail, /Did not press|screen changed/)
  // A tmux send-keys that timed out is reported as inject_failed: the key may have gone out too.
  const injectFailed = freeLimitResult({ outcome: 'not_pressed', reason: 'inject_failed' })
  assert.match(injectFailed.detail, /could not be confirmed/)
  assert.doesNotMatch(injectFailed.detail, /Did not press/)
  for (const r of ['record_unsaved', 'screen_changed', 'helper_timed_out', 'inject_failed']) assert.equal(freeLimitResult({ outcome: 'not_pressed', reason: r }).outcome, 'not_fixed')
  const still = freeLimitResult({ outcome: 'still_limited', how: 'login_changed' })
  assert.match(still.detail, /waits for the limit to reset/)
  assert.doesNotMatch(still.detail, /send|another Claude account|sign it in/i)
  // An Enter went out and nothing could be read after it: the report must say so, not only that nothing was restarted.
  assert.match(freeLimitResult({ outcome: 'restart_due', reason: 'x', pressedAtMs: T0 }).detail, /^Pressed Enter once .* nothing was restarted\.$/)
  assert.doesNotMatch(freeLimitResult({ outcome: 'restart_due', reason: 'x' }).detail, /Pressed/)
})

// -- the job's own rules ------------------------------------------------------------------------------

test('a checkup job never runs the reconcile planner: an intent this watcher knows is never widened into a reconcile', async () => {
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState() })
  writeTranscript(fs, [ownerMessage(T0 - 30 * MIN), assistantTurn(T0 - 29 * MIN)], T0 - 29 * MIN)
  const ps = [psLine(1, 0, '/sbin/init'), psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`), psLine(5912, 3000, `claude --resume ${SID}`), psLine(4912, 5912, `node ${ROOT}/server.ts`)].join('\n')
  let planned = 0
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  const run = rig(fs, backend, clock, ps, { alive: [3000, 5912, 4912], modules: stubModules({ onPlan: () => void planned++ }) })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.equal(planned, 0, 'no reconcile plan for a healthy agent')
  assert.equal(terminal.state, 'done')
  assert.deepEqual(terminal.findings, [])
  assert.deepEqual(terminal.actions, [])
  assert.match(terminal.message, /no cause found/)
  assert.equal(restartRequested(fs), false)
})

test('a checkup with no agent, or with several, is refused by name and touches nothing (never the whole computer)', async () => {
  for (const [targets, message] of [
    [[], /checkup_needs_one_agent/],
    [[{ pairingId: 3, assistantId: 912 }, { pairingId: 4, assistantId: 913 }], /checkup_needs_one_agent/],
    [[{ pairingId: 9, assistantId: 999 }], /agent_not_on_this_machine/],
  ] as const) {
    const fs = agentFs()
    const backend = fakeBackend(checkupJob('chk-1', [...targets]))
    const clock = fakeClock()
    const run = rig(fs, backend, clock, psLine(1, 0, '/sbin/init'))
    await runWatcher(run.deps as any)
    const terminal = terminalOf(backend)
    assert.equal(terminal.state, 'failed', JSON.stringify(targets))
    assert.match(terminal.message, message)
    assert.equal(restartRequested(fs), false)
    assert.equal(run.execCalls.some((c) => c.startsWith('ps ')), false, 'nothing observed for a refused job')
  }
})

test('board row 23415823: an agent whose login file is gone but whose records are here is a lost login, reported in the DTO shape and never restarted', async () => {
  // The 13 Nov wipe: credentials-912.json deleted, everything else of agent 912 left in place.
  const fs = agentFs()
  fs.rm(`${HOME}/.bgos-agent/credentials-912.json`)
  // The server places agent 912's pairing on this computer (its keep-alive map for this watcher).
  const backend = fakeBackend({ ...checkupJob(), keepAlive: keepAliveAnswer(['912']) })
  const clock = fakeClock()
  const run = rig(fs, backend, clock, psLine(1, 0, '/sbin/init'))
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.equal(terminal.state, 'done')
  assert.match(terminal.message, /found login_file_missing/)
  assert.deepEqual(terminal.findings.map((f: any) => [f.cause, f.status, f.target, f.fix]), [['login_file_missing', 'FAIL', '912', "This agent's login file is missing on this computer. Pair it again to fix it."]])
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['login_file_missing', 'report', 'not_fixed']])
  assertDtoShape(backend.progress('chk-1'))
  assertNoSecrets(backend.progress('chk-1').map((b) => JSON.stringify(b)), 'the lost login report')
  assert.equal(restartRequested(fs), false)
  assert.deepEqual(run.spawns, [])
  assert.equal(fs.files.has(`${HOME}/.bgos-agent/credentials-912.json`), false)
})

test('board row 23415823, round 2: the same records with the pairing moved to another computer (the server places it elsewhere) stay agent_not_on_this_machine', async () => {
  const fs = agentFs()
  fs.rm(`${HOME}/.bgos-agent/credentials-912.json`)
  const backend = fakeBackend({ ...checkupJob(), keepAlive: keepAliveAnswer(['913']) })
  const run = rig(fs, backend, fakeClock(), psLine(1, 0, '/sbin/init'))
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.equal(terminal.state, 'failed')
  assert.equal(terminal.message, 'agent_not_on_this_machine:912')
  assert.equal(JSON.stringify(backend.progress('chk-1')).includes('login_file_missing'), false)
  assert.ok(backend.calls.some((c) => c.method === 'GET' && c.path.endsWith('/integrations/watchers/keep-alive')), 'the server was asked')
  assert.equal(restartRequested(fs), false)
})

// Lone repair, owner switched off. The app marks a check up it starts with nobody pressing
// (`alone`); the watcher asks the server's keep-alive list itself and never starts or restarts an agent not on it.
const keptList = (ids: string[]) => ({ enabled: true, enabledAt: '2026-08-25T00:00:00.000Z', assistantIds: ids, switchState: 'on', showAgentWindows: false })
const switchOff = { enabled: false, enabledAt: null, assistantIds: [], switchState: 'off', showAgentWindows: false }
function aloneCheckup(keepAlive: any, alone: unknown = true, keepAliveFault?: (init: any) => any) {
  const job = checkupJob()
  job.jobs['chk-1'] = { ...job.jobs['chk-1'], ...(alone === null ? {} : { alone }) }
  return fakeBackend({ ...job, ...(keepAlive === undefined ? {} : { keepAlive }), ...(keepAliveFault ? { keepAliveFault } : {}) })
}
async function stoppedAgentCheckup(backend: ReturnType<typeof fakeBackend>, extra: Record<string, string> = {}) {
  const fs = agentFs({ [`${STATE_DIR}/supervisor.json`]: '', ...extra })
  writeTranscript(fs, [ownerMessage(T0 - 50 * MIN), assistantTurn(T0 - 49 * MIN)], T0 - 49 * MIN)
  const clock = fakeClock()
  daemonAnswersProbe(fs, clock)
  const run = rig(fs, backend, clock, psLine(1, 0, '/sbin/init'))
  await runWatcher(run.deps as any)
  return { run, terminal: terminalOf(backend), fs }
}
function assertHeldNotKept(out: Awaited<ReturnType<typeof stoppedAgentCheckup>>, backend: ReturnType<typeof fakeBackend>, label: string) {
  assert.deepEqual(out.terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['dead_session', 'start_agent', 'not_fixed']], label)
  assert.match(JSON.stringify(backend.progress('chk-1')), /not_kept_running: it is not on this computer's keep-alive list, so the Helper did not start it alone\)\. Press Fix, or keep it running again\./, label)
  assert.deepEqual(out.run.spawns, [], `${label}: nothing started`)
  assert.equal(restartRequested(out.fs), false, label)
  assert.ok(backend.calls.some((c) => c.method === 'GET' && c.path.endsWith('/integrations/watchers/keep-alive')), `${label}: the server's own list was asked`)
}

test('alone, Always on off (the switch on, another agent kept): the stopped agent is not started, and the check up says why', async () => {
  for (const alone of [true, 'step']) {
    const backend = aloneCheckup(keptList(['913']), alone)
    assertHeldNotKept(await stoppedAgentCheckup(backend), backend, `always on off, ${alone}`)
  }
})

test("alone, the computer's keep-alive switch off: the stopped agent is not started, and the check up says why, for a step check up too", async () => {
  for (const alone of [true, 'step']) {
    const backend = aloneCheckup(switchOff, alone)
    assertHeldNotKept(await stoppedAgentCheckup(backend), backend, `switch off, ${alone}`)
  }
})

test('alone, with no keep-alive answer and no cache: nobody is known kept, so nothing is started', async () => {
  const backend = aloneCheckup(undefined)
  assertHeldNotKept(await stoppedAgentCheckup(backend), backend, 'no answer')
})

test('alone, an error, no connection, a body that is no list or a slow reply: held, even when a list saved a minute ago names the agent', async (t) => {
  // The saved list bridges an outage for the sweep, whatever its age rule. It cannot say the owner did not
  // switch the agent off since, so a check up nobody pressed starts an agent on the server's answer only.
  const saved = { [keepAliveCachePath(HOME)]: buildKeepAliveCache(keptList(['912']) as any, T0 - MIN) }
  const faults: Record<string, (init: any) => any> = {
    'an error': () => ({ ok: false, status: 500, text: async () => 'oops' }),
    'no route': () => ({ ok: false, status: 404, text: async () => '{}' }),
    'no connection': () => { throw new TypeError('fetch failed') },
    'a body that is no list': () => ({ ok: true, status: 200, text: async () => '{"enabled":true}' }),
    // The reply never comes: the client's own timer ends the request (REQUEST_TIMEOUT_MS).
    'a slow reply': (init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
      t.mock.timers.tick(REQUEST_TIMEOUT_MS)
    }),
  }
  for (const [label, keepAliveFault] of Object.entries(faults)) {
    await t.test(label, async () => {
      if (label === 'a slow reply') t.mock.timers.enable({ apis: ['setTimeout'] })
      const backend = aloneCheckup(undefined, true, keepAliveFault)
      const out = await stoppedAgentCheckup(backend, saved)
      assertHeldNotKept(out, backend, label)
      assert.equal(out.fs.readFile(keepAliveCachePath(HOME)), saved[keepAliveCachePath(HOME)], `${label}: the saved list was there`)
    })
  }
})

test('alone, a kept agent stopped past 15 minutes IS started (the guard is not vacuous), as a step check up too', async () => {
  for (const alone of [true, 'step']) {
    const backend = aloneCheckup(keptList(['912']), alone)
    const out = await stoppedAgentCheckup(backend)
    assert.deepEqual(out.terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['dead_session', 'start_agent', 'fixed']], String(alone))
    assert.equal(out.run.spawns.length, 1, String(alone))
  }
})

test('several agents on one computer, alone: two stopped agents, one list, two jobs, only the kept one is started', async () => {
  // A second agent, 913 in ~/hoai-agents/bo, stopped like 912. The list keeps 913 only.
  const BO = `${HOME}/hoai-agents/bo`
  const SID2 = '8c1f0000-0000-4000-8000-000000000002'
  const BO_STATE = `${HOME}/.bgos-agent/913`
  const BO_TRANSCRIPT = `${CONFIG}/projects/${BO.replace(/[^a-zA-Z0-9]/g, '-')}/${SID2}.jsonl`
  const fs = agentFs({
    [`${STATE_DIR}/supervisor.json`]: '',
    [`${HOME}/.bgos-agent/credentials-913.json`]: JSON.stringify({ pairingToken: 'agent-secret-913', backendUrl: 'x' }),
    [`${BO_STATE}/launch.json`]: JSON.stringify(buildLaunchRecipe({ assistantId: '913', cwd: BO, argv: ['--x'], installMethod: 'marketplace', pluginRoot: ROOT, node: '/usr/bin/node', startedAt: 'x', pid: 4242 })),
    [`${BO_STATE}/supervisor.json`]: '',
    [`${BO_STATE}/session-id`]: `${SID2}\n`,
    [`${BO}/.bgos-agent-id`]: '913\n',
  })
  fs.mkdir(BO)
  writeTranscript(fs, [ownerMessage(T0 - 50 * MIN), assistantTurn(T0 - 49 * MIN)], T0 - 49 * MIN)
  fs.writeFile(BO_TRANSCRIPT, `${[ownerMessage(T0 - 50 * MIN), assistantTurn(T0 - 49 * MIN)].join('\n')}\n`)
  fs.touch(BO_TRANSCRIPT, T0 - 49 * MIN)
  const clock = fakeClock()
  clock.onSleep((_ms, nowMs) => {
    for (const id of ['912', '913']) {
      if (fs.files.has(`${HOME}/.bgos-agent/${id}/probe-requested.json`)) {
        fs.writeFile(`${HOME}/.bgos-plugin-state/${id}/channel-live.json`, JSON.stringify({ firstLiveAt: new Date(nowMs - 3_600_000).toISOString(), lastLiveAt: new Date(nowMs).toISOString(), bootedAt: new Date(nowMs).toISOString() }))
      }
    }
  })
  const job = (rpcId: string, assistantId: number, pairingId: number) => ({ rpcId, op: 'reconcile', machineId: MACHINE_ID, intent: 'checkup', targets: [{ pairingId, assistantId }], alone: true })
  const backend = fakeBackend({
    frames: [{ rpcId: 'chk-1', op: 'reconcile' }, { rpcId: 'chk-2', op: 'reconcile' }],
    jobs: { 'chk-1': job('chk-1', 912, 3), 'chk-2': job('chk-2', 913, 4) },
    keepAlive: keptList(['913']),
  })
  const run = rig(fs, backend, clock, psLine(1, 0, '/sbin/init'))
  await runWatcher(run.deps as any)
  const did = (rpcId: string) => terminalOf(backend, rpcId).actions.map((a: any) => [a.cause, a.did, a.outcome])
  assert.deepEqual(did('chk-1'), [['dead_session', 'start_agent', 'not_fixed']], '912 is not kept: held')
  assert.match(JSON.stringify(backend.progress('chk-1')), /not_kept_running/)
  assert.deepEqual(did('chk-2'), [['dead_session', 'start_agent', 'fixed']], '913 is kept: started')
  assert.equal(run.spawns.length, 1, 'one start, for the kept agent only')
  assert.match(run.spawns[0]!.args.join(' '), /913/, 'the start names 913')
  assert.equal(restartRequested(fs), false, '912 was not restarted')
})

test("the owner's own press (no alone mark) still starts an agent nobody keeps running, and asks no list", async () => {
  const backend = aloneCheckup(switchOff, null)
  const out = await stoppedAgentCheckup(backend)
  assert.deepEqual(out.terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['dead_session', 'start_agent', 'fixed']])
  assert.equal(out.run.spawns.length, 1)
  assert.equal(backend.calls.some((c) => c.method === 'GET' && c.path.endsWith('/integrations/watchers/keep-alive')), false)
})

test('the op checkup is a checkup too', async () => {
  const fs = agentFs()
  const backend = fakeBackend({ frames: [{ rpcId: 'chk-1', op: 'checkup' }], jobs: { 'chk-1': { op: 'checkup', targets: [] } } })
  const clock = fakeClock()
  const run = rig(fs, backend, clock, psLine(1, 0, '/sbin/init'))
  await runWatcher(run.deps as any)
  assert.match(terminalOf(backend).message, /checkup_needs_one_agent/)
})

test('a dead session with a supervisor is started and verified; a named launch failure is reported, never retried', async () => {
  // No claude, no daemon. With a launch recipe the start goes through the ladder (a tmux one shot here).
  const fs = agentFs({ [`${STATE_DIR}/supervisor.json`]: '' })
  writeTranscript(fs, [ownerMessage(T0 - 50 * MIN), assistantTurn(T0 - 49 * MIN)], T0 - 49 * MIN)
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  daemonAnswersProbe(fs, clock)
  const run = rig(fs, backend, clock, psLine(1, 0, '/sbin/init'))
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.deepEqual(terminal.findings.map((f: any) => f.cause), ['dead_session'])
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['dead_session', 'start_agent', 'fixed']])
  assert.equal(run.spawns.length, 1)
  assert.equal(run.spawns[0]!.file, 'tmux')

  const failed = agentFs({ [`${STATE_DIR}/supervisor.json`]: '', [`${STATE_DIR}/launch-status`]: '2026-08-25 11:50:00 outcome=exited-during-startup rc=1\n' })
  const backend2 = fakeBackend(checkupJob())
  const run2 = rig(failed, backend2, fakeClock(), psLine(1, 0, '/sbin/init'))
  await runWatcher(run2.deps as any)
  const t2 = terminalOf(backend2)
  assert.deepEqual(t2.findings.map((f: any) => [f.cause, f.status]), [['dead_session', 'FAIL']])
  assert.match(t2.findings[0].fix, /exited-during-startup/)
  assert.deepEqual(t2.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['dead_session', 'report', 'not_fixed']])
  assert.deepEqual(run2.spawns, [])
})

test('an agent nobody keeps running, deaf for 20 minutes, and the watcher down 5 minutes then back: its first heartbeat still names the finding, so no check up comes and nothing is restarted', async () => {
  const fs = agentFs()
  writeTranscript(fs, [assistantTurn(T0 - 50 * MIN)], T0 - 50 * MIN)
  // What the watcher saved before it stopped: 912 deaf for 20 minutes and not kept running,
  // last looked at 5 minutes ago, when the watcher went down.
  const since = new Date(T0 - 20 * MIN).toISOString()
  const seen = new Date(T0 - 5 * MIN).toISOString()
  fs.writeFile(
    `${HOME}/.bgos-agent/watcher/keepalive-state.json`,
    JSON.stringify({
      schemaVersion: 1,
      enabled: false,
      agents: {},
      watched: { '912': { state: 'failed', reason: 'no-channel-heartbeat: no live channel (not_cleared)', since, deafSince: since, deafSeenAt: seen } },
    }),
  )
  const ps = [psLine(1, 0, '/sbin/init'), psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`), psLine(5912, 3000, `claude --resume ${SID}`)].join('\n')
  // The server as its rule reads (the app's Helper table, round 2): an agent offline for more than
  // 15 minutes gets an automatic check up, unless the heartbeat names it as a deaf agent nobody
  // keeps running. The desktop's check up reaches this watcher on its next poll.
  const backend = fakeBackend(checkupJob())
  let firstBeatNamesIt: boolean | null = null
  const fetch = async (url: string, init: any) => {
    const path = new URL(url).pathname
    if (path.endsWith('/integrations/heartbeat') && firstBeatNamesIt === null) {
      const watched = JSON.parse(init.body)?.env?.watcherHealth?.keepAlive?.watched ?? []
      firstBeatNamesIt = watched.some((w: any) => w.id === '912' && w.state === 'failed' && String(w.reason).includes('no-channel-heartbeat'))
    }
    if (path.endsWith('/machine-rpc/pending') && firstBeatNamesIt === true) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ frames: [] }) }
    }
    return backend.fetch(url, init)
  }
  const run = rig(fs, backend, fakeClock(), ps, { alive: [3000, 5912], fetch })
  await runWatcher(run.deps as any)
  assert.deepEqual(backend.progress('chk-1'), [], 'no check up ran')
  assert.deepEqual(run.kills, [], 'nothing was ended')
  assert.deepEqual(run.spawns, [], 'nothing was started')
  assert.equal(firstBeatNamesIt, true, 'the first heartbeat after the restart names the deaf agent nobody keeps running')
})

test('the pass deadline bounds the verify: a deaf agent is not_fixed inside 75 s, never a 120 s wait', async () => {
  const fs = agentFs()
  writeTranscript(fs, [assistantTurn(T0 - 50 * MIN)], T0 - 50 * MIN)
  const ps = [psLine(1, 0, '/sbin/init'), psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`), psLine(5912, 3000, `claude --resume ${SID}`)].join('\n')
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  const run = rig(fs, backend, clock, ps, { alive: [3000, 5912] })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.equal(terminal.state, 'failed')
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['daemon_down', 'restart_agent', 'not_fixed']])
  assert.match(terminal.actions[0].detail, /agent_deaf_after_restart/)
  assert.equal(terminal.failedStep.kind, 'verify_agent')
  assert.ok(clock.now() - T0 <= 75_000, `the pass took ${clock.now() - T0} ms`)
  assert.equal(keepAliveRecord(fs).state, 'failed')
  assert.equal(typeof keepAliveRecord(fs).lastRestartAt, 'string')
  assert.equal('restartNotSentAt' in keepAliveRecord(fs), false, 'that restart went out: a new session was started, it only has not answered')
})

test('a check up whose restart could not be sent marks the failure on the keep-alive record, with the time it stamped before the act', async () => {
  const fs = agentFs()
  writeTranscript(fs, [assistantTurn(T0 - 50 * MIN)], T0 - 50 * MIN)
  const writeFile = fs.writeFile
  fs.writeFile = (path: string, text: string, opts?: any) => {
    if (path === `${STATE_DIR}/restart-requested.json`) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    writeFile(path, text, opts)
  }
  const ps = [psLine(1, 0, '/sbin/init'), psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`), psLine(5912, 3000, `claude --resume ${SID}`)].join('\n')
  const backend = fakeBackend(checkupJob())
  const run = rig(fs, backend, fakeClock(), ps, { alive: [3000, 5912] })
  await runWatcher(run.deps as any)
  assert.match(terminalOf(backend).actions[0].detail, /restart failed \(restart marker write failed/)
  const kept = keepAliveRecord(fs)
  assert.equal(kept.state, 'failed')
  assert.equal(typeof kept.lastRestartAt, 'string')
  assert.equal(kept.restartNotSentAt, kept.lastRestartAt)
})

// -- C6 and C7: file level first, then the gated restart ------------------------------------------

/** A planner that answers like the real one for one agent, and an executor that records what it was handed. */
function updateModules(opts: { latest?: string; verdict?: string; reason?: string; onPlan?: (state: any) => void; ran?: any[][] } = {}) {
  return {
    ...stubModules({ latest: opts.latest }),
    planMachine: (state: any) => {
      opts.onPlan?.(state)
      if (opts.verdict === 'blocked') return { verdict: 'blocked', reason: opts.reason ?? 'rollback_latched', targetVersion: null, steps: [] }
      const install = state.intent === 'repair' ? 'reinstall_plugin' : 'update_plugin'
      return {
        verdict: 'plan',
        targetVersion: opts.latest ?? '0.38.4',
        steps: [
          { id: 's01-refresh_marketplace', kind: 'refresh_marketplace', onFailure: 'stop', why: 'x' },
          { id: 's02-snapshot', kind: 'snapshot', onFailure: 'stop', why: 'x' },
          { id: `s03-${install}`, kind: install, onFailure: 'escalate', why: 'x' },
          { id: 's04-verify_installed', kind: 'verify_installed', onFailure: 'rollback', why: 'x' },
          ...state.agents.flatMap((a: any) => [
            { id: `s05-restart_agent:${a.assistantId}`, kind: 'restart_agent', target: a.assistantId, via: 'marker', onFailure: 'continue', why: 'x' },
            { id: `s06-verify_agent:${a.assistantId}`, kind: 'verify_agent', target: a.assistantId, onFailure: 'rollback', why: 'x' },
          ]),
        ],
      }
    },
    executePlan: async (plan: any, deps: any, report: any) => {
      opts.ran?.push(plan.steps.map((s: any) => s.kind))
      for (const step of plan.steps) {
        if (step.kind === 'restart_agent' || step.kind === 'verify_agent') throw new Error('the checkup restarts through its own gate, never the executor')
        await report(step.id, { state: 'running' })
        await report(step.id, { state: 'ok', message: step.kind })
      }
      return { ok: true, verdict: 'done', failedStep: null, rolledBack: false, targetVersion: plan.targetVersion, installedVersion: plan.targetVersion, steps: plan.steps.map((s: any) => ({ ...s, state: 'ok', message: s.kind })) }
    },
  }
}

const IDLE_PS = [psLine(1, 0, '/sbin/init'), psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`), psLine(5912, 3000, `claude --resume ${SID}`), psLine(4912, 5912, `node ${ROOT}/server.ts`)].join('\n')

test('C6 stale plugin: the update runs FILE steps only (no executor restart), then the one gated restart applies it, verified', async () => {
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState({ runningVersion: '0.38.3', lastActivityAt: new Date(T0 - 40 * MIN).toISOString() }) })
  writeTranscript(fs, [ownerMessage(T0 - 41 * MIN), assistantTurn(T0 - 40 * MIN)], T0 - 40 * MIN)
  const ran: any[][] = []
  const planned: any[] = []
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  daemonAnswersProbe(fs, clock)
  const run = rig(fs, backend, clock, IDLE_PS, { alive: [3000, 5912, 4912], modules: updateModules({ ran, onPlan: (s) => planned.push(s) }) })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.equal(terminal.state, 'done')
  assert.deepEqual(terminal.findings.map((f: any) => [f.cause, f.status]), [['stale_plugin', 'WARN']])
  assert.match(terminal.findings[0].detail, /0\.38\.3/)
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [
    ['stale_plugin', 'update', 'fixed'],
    ['stale_plugin', 'restart_agent', 'fixed'],
  ])
  assert.deepEqual(ran, [['refresh_marketplace', 'snapshot', 'update_plugin', 'verify_installed']])
  assert.deepEqual(planned.map((s) => [s.intent, s.agents.map((a: any) => a.assistantId)]), [['update', ['912']]], 'planned for this agent alone')
  assert.equal(restartRequested(fs), true)
  assertDtoShape(backend.progress('chk-1'))
})

// Review follow-up 2: the keep-alive tier's SIGTERM. Agent 912 runs under its own keep-alive script (3000),
// which declared claude 5912; listAgents confirmed it when the check up began. The update step runs before
// the restart and may take minutes, and the keep-alive may relaunch its claude meanwhile. Right before the
// signal the check up confirms it again, pid AND start time; one that changed is never signalled.
const KA_MARKER = `${HOME}/.bgos-agent/912/keepalive.json`
const KA_SCRIPT_START = 'Tue Aug 25 07:00:00 2026'
function keepaliveCheckup(change: 'none' | 'relaunched' | 'same_pid_new_start' | 'start_unreadable') {
  const fs = agentFs({
    [`${PLUGIN_STATE}/agent-state.json`]: agentState({ runningVersion: '0.38.3', lastActivityAt: new Date(T0 - 40 * MIN).toISOString() }),
    [KA_MARKER]: JSON.stringify({ kind: 'keepalive', pid: 3000, claudePid: 5912, capabilities: ['relaunch'] }),
  })
  fs.rm(`${STATE_DIR}/supervisor.json`)
  writeTranscript(fs, [ownerMessage(T0 - 41 * MIN), assistantTurn(T0 - 40 * MIN)], T0 - 40 * MIN)
  let claude = 5912
  let claudeStart: string | null = 'Tue Aug 25 08:00:00 2026'
  // ps as the keep-alive proof and the start reads ask it: the claude's name, the table, one pid's start.
  const execSync = (file: string, args: string[]) => {
    if (file === 'ps' && args[0] === '-o' && args[1] === 'comm=') return Number(args[3]) === claude ? { code: 0, stdout: 'claude\n' } : { code: 1, stdout: '' }
    if (file === 'ps' && args[0] === '-A') return { code: 0, stdout: `3000 1 501 05:00:00\n${claude} 3000 501 04:00:00\n` }
    if (file === 'env' && args.join(' ').startsWith('LC_ALL=C ps -o lstart= -p ')) {
      const pid = Number(args.at(-1))
      if (pid === 3000) return { code: 0, stdout: `${KA_SCRIPT_START}\n` }
      if (pid === claude && claudeStart) return { code: 0, stdout: `${claudeStart}\n` }
      return { code: 1, stdout: '' }
    }
    return { code: 1, stdout: '' }
  }
  // The update step is where the time goes: the keep-alive changes while it runs.
  const base = updateModules()
  const modules = {
    ...base,
    executePlan: async (...args: any[]) => {
      if (change === 'relaunched') {
        claude = 6161
        fs.writeFile(KA_MARKER, JSON.stringify({ kind: 'keepalive', pid: 3000, claudePid: 6161, capabilities: ['relaunch'] }))
      }
      if (change === 'same_pid_new_start') claudeStart = 'Tue Aug 25 11:58:00 2026'
      if (change === 'start_unreadable') claudeStart = null
      return (base.executePlan as any)(...args)
    },
  }
  const ps = [psLine(1, 0, '/sbin/init'), psLine(3000, 1, `/bin/bash ${HOME}/bin/keepalive-912.sh`, KA_SCRIPT_START), psLine(5912, 3000, `claude --resume ${SID}`), psLine(4912, 5912, `node ${ROOT}/server.ts`)].join('\n')
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  daemonAnswersProbe(fs, clock)
  const run = rig(fs, backend, clock, ps, { alive: [3000, 5912, 6161, 4912], modules, execSync })
  return { fs, backend, run }
}

test('follow-up 2: a keep-alive unchanged since the check up began gets its SIGTERM after the update (control)', async () => {
  const { backend, run } = keepaliveCheckup('none')
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]).slice(0, 1), [['stale_plugin', 'update', 'fixed']])
  assert.deepEqual(run.kills, [[5912, 'SIGTERM']], 'the claude it confirmed, through its keep-alive')
})

for (const change of ['relaunched', 'same_pid_new_start', 'start_unreadable'] as const) {
  test(`follow-up 2: a keep-alive that changed during the update (${change}) is never signalled, and the log says why`, async () => {
    const { backend, run } = keepaliveCheckup(change)
    await runWatcher(run.deps as any)
    const terminal = terminalOf(backend)
    assert.deepEqual(run.kills, [], 'no SIGTERM to a claude the check up did not confirm')
    const restart = terminal.actions.find((a: any) => a.did === 'restart_agent')
    assert.equal(restart?.outcome, 'not_fixed', JSON.stringify(terminal.actions))
    assert.match(restart.detail, /keep-alive changed/)
    const why = { relaunched: /its claude is pid 6161 now, was 5912/, same_pid_new_start: /claude pid 5912 is another process now/, start_unreadable: /start of its claude \(pid 5912\) could not be read/ }[change]
    assert.ok(run.logs.some((l) => /keep-alive changed since the check up began/.test(l) && why.test(l)), run.logs.filter((l) => /checkup 912/.test(l)).join('\n'))
    assert.equal(terminal.steps.find((s: any) => s.kind === 'restart_agent')?.state, 'failed')
  })
}

test('C6 with updates latched: the update is not_fixed by name and the restart it needed is skipped, nothing touched', async () => {
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState({ runningVersion: '0.38.3', lastActivityAt: new Date(T0 - 40 * MIN).toISOString() }) })
  writeTranscript(fs, [ownerMessage(T0 - 41 * MIN), assistantTurn(T0 - 40 * MIN)], T0 - 40 * MIN)
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  const run = rig(fs, backend, clock, IDLE_PS, { alive: [3000, 5912, 4912], modules: updateModules({ verdict: 'blocked', reason: 'rollback_latched' }) })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.equal(terminal.state, 'failed')
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [
    ['stale_plugin', 'update', 'not_fixed'],
    ['stale_plugin', 'restart_agent', 'skipped'],
  ])
  assert.match(terminal.actions[0].detail, /rollback_latched/)
  assert.match(terminal.actions[1].detail, /update_not_applied/)
  assert.equal(restartRequested(fs), false)
  assert.equal(keepAliveRecord(fs), null)
})

test('C7 stuck update (validation stalled): ONE repair, file steps only, then the gated restart and verify', async () => {
  const fs = agentFs({
    [`${PLUGIN_STATE}/agent-state.json`]: agentState({ lastActivityAt: new Date(T0 - 40 * MIN).toISOString() }),
    [`${PLUGIN_STATE}/auto-update.json`]: JSON.stringify({ schemaVersion: 1, disabled: false, validationPending: true, validationBootStartedAt: T0 - 30 * MIN }),
  })
  writeTranscript(fs, [ownerMessage(T0 - 41 * MIN), assistantTurn(T0 - 40 * MIN)], T0 - 40 * MIN)
  const ran: any[][] = []
  const planned: any[] = []
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  daemonAnswersProbe(fs, clock)
  const run = rig(fs, backend, clock, IDLE_PS, { alive: [3000, 5912, 4912], modules: updateModules({ ran, onPlan: (s) => planned.push(s) }) })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.equal(terminal.state, 'done')
  assert.deepEqual(terminal.findings.map((f: any) => f.cause), ['stuck_update'])
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [
    ['stuck_update', 'repair', 'fixed'],
    ['stuck_update', 'restart_agent', 'fixed'],
  ])
  assert.deepEqual(planned.map((s) => s.intent), ['repair'])
  assert.deepEqual(ran, [['refresh_marketplace', 'snapshot', 'reinstall_plugin', 'verify_installed']])
  assertDtoShape(backend.progress('chk-1'))
})

// -- the transcript tail and the target, pure ------------------------------------------------------

test('parseTranscriptTail: a real turn after an error ends it (the login works again, the cap lifted)', () => {
  const login = parseTranscriptTail([apiError(T0 - 30 * MIN, 'authentication_failed', 'Not logged in · Please run /login'), assistantTurn(T0 - 10 * MIN)].join('\n'), T0)
  assert.equal(login.error, null)
  assert.equal(login.lastActivityAtMs, T0 - 10 * MIN)
  const still = parseTranscriptTail([assistantTurn(T0 - 40 * MIN), apiError(T0 - 30 * MIN, 'authentication_failed', 'Login expired · Please run /login')].join('\n'), T0)
  assert.deepEqual(still.error, { kind: 'authentication_failed', resetAt: null, atMs: T0 - 30 * MIN, resetsAtMs: null })
})

test('parseTranscriptTail: a session cap older than its 5 h window says nothing; a weekly one holds for days', () => {
  const old = parseTranscriptTail(apiError(T0 - 6 * 60 * MIN, 'rate_limit', "You've hit your session limit · resets 4am (Asia/Dubai)"), T0)
  assert.equal(old.error, null)
  const weekly = parseTranscriptTail(apiError(T0 - 3 * 24 * 60 * MIN, 'rate_limit', "You've hit your weekly limit · resets Jul 10 at 10pm (Asia/Dubai)"), T0)
  assert.equal(weekly.error?.kind, 'rate_limit')
  assert.equal(weekly.error?.resetAt, 'Jul 10 at 10pm (Asia/Dubai)')
})

test('round 16: parseTranscriptTail: a cap with no reset holds for as long as its words or its kind say, also where the words are one string', () => {
  const at = T0 - 6 * 60 * MIN
  const cap = (content: unknown, type?: string) =>
    JSON.stringify({ ...JSON.parse(apiError(at, 'rate_limit', '')), message: { role: 'assistant', model: '<synthetic>', content }, ...(type ? { apiErrorParams: { rate_limit_info: { rateLimitType: type } } } : {}) })
  for (const [content, type, days] of [['Weekly limit reached', undefined, 7], ['You have reached your usage limit', 'seven_day', 7], ['You have reached your usage limit', 'five_hour', 0], ['Session limit reached', undefined, 0]] as const) {
    const error: any = parseTranscriptTail(cap(content, type), T0).error
    assert.equal(error?.kind, days ? 'rate_limit' : undefined, `${content} ${type}`)
    if (days) assert.equal(error.untilMs, at + days * 24 * 60 * MIN)
    assert.equal(parseTranscriptTail(cap(content, type), at + 60 * MIN).error?.kind, 'rate_limit')
    assert.equal(parseTranscriptTail(cap(content, type), at + 8 * 24 * 60 * MIN).error, null)
  }
  const reset = T0 + 3 * 60 * MIN
  assert.equal((parseTranscriptTail(limitEnvelope(at, reset), T0).error as any).untilMs, reset, 'its own reset, where Claude gave one')
})

test('round 16: parseTranscriptTail: a stop that is held counts until then and an hour longer, that one and no other', () => {
  const [at, reset] = [T0 - 40 * 60 * MIN, T0 - 30 * 60 * MIN]
  const kind = (held: { atMs: number, untilMs: number } | null, now = T0) => parseTranscriptTail(limitEnvelope(at, reset), now, held).error?.kind
  assert.equal(kind(null), undefined)
  assert.equal(kind({ atMs: at, untilMs: T0 - 59 * MIN }), 'rate_limit')
  assert.equal(kind({ atMs: at, untilMs: T0 - 61 * MIN }), undefined)
  assert.equal(kind({ atMs: at + 1, untilMs: T0 + 60 * MIN }), undefined, 'another refusal')
  assert.equal(kind({ atMs: at, untilMs: at }, reset + 59 * MIN), 'rate_limit', 'never shorter than without it')
})

test('parseTranscriptTail: the machine readable reset time rides along (rate_limit_info.resetsAt, else quotaLimits.resetsAt)', () => {
  const resetsAtMs = T0 + 2 * 60 * MIN
  const info = parseTranscriptTail(limitEnvelope(T0 - 30 * MIN, resetsAtMs), T0)
  assert.equal(info.error?.resetsAtMs, resetsAtMs)
  const quota = JSON.stringify({ ...JSON.parse(apiError(T0 - 30 * MIN, 'rate_limit', "You've hit your session limit · resets 4pm")), quotaLimits: { resetsAt: resetsAtMs / 1000 } })
  assert.equal(parseTranscriptTail(quota, T0).error?.resetsAtMs, resetsAtMs)
  for (const bad of ['soon', -1, 0, null, 1e20]) {
    const junk = JSON.stringify({ ...JSON.parse(limitEnvelope(T0 - 30 * MIN, resetsAtMs)), apiErrorParams: { rate_limit_info: { resetsAt: bad } } })
    assert.equal(parseTranscriptTail(junk, T0).error?.resetsAtMs, null, String(bad))
  }
  assert.equal(parseTranscriptTail(apiError(T0 - 30 * MIN, 'authentication_failed', 'Please run /login'), T0).error?.resetsAtMs, null)
})

test('parseTranscriptTail: a session cap stays an error until an hour past its own reset, so the watcher has time to free it', () => {
  // Hit early in its window: the reset is 4 h 59 min later, a minute before the old 5 h staleness edge.
  const atMs = T0 - 5 * 60 * MIN + 30_000
  const tail = limitEnvelope(atMs, atMs + 5 * 60 * MIN - 60_000)
  assert.equal(parseTranscriptTail(tail, T0 + 30 * MIN).error?.kind, 'rate_limit')
  assert.equal(parseTranscriptTail(tail, atMs + 6 * 60 * MIN).error, null)
})

test('parseTranscriptTail: only an OWNER channel message is a delivery; events, peers, the system, sidechains and synthetic turns are not', () => {
  const event = JSON.stringify({ type: 'user', timestamp: new Date(T0 - 5 * MIN).toISOString(), message: { content: '<channel source="bgos" event_type="reaction">x</channel>' } })
  const peer = JSON.stringify({ type: 'user', timestamp: new Date(T0 - 4 * MIN).toISOString(), message: { content: '<channel source="bgos" sender_type="agent">x</channel>' } })
  const system = JSON.stringify({ type: 'user', timestamp: new Date(T0 - 3 * MIN).toISOString(), message: { content: '<channel source="bgos">\n[System message from BGOS] wake</channel>' } })
  const side = JSON.stringify({ type: 'assistant', isSidechain: true, timestamp: new Date(T0 - 2 * MIN).toISOString(), message: { model: 'claude-opus-5-5', content: [] } })
  const synthetic = JSON.stringify({ type: 'assistant', timestamp: new Date(T0 - 1 * MIN).toISOString(), message: { model: '<synthetic>', content: [] } })
  const tail = parseTranscriptTail([ownerMessage(T0 - 20 * MIN), assistantTurn(T0 - 19 * MIN), event, peer, system, side, synthetic, 'not json'].join('\n'), T0)
  assert.equal(tail.ownerDeliveredAtMs, T0 - 20 * MIN)
  assert.equal(tail.lastActivityAtMs, T0 - 19 * MIN)
  assert.equal(isOwnerChannelText('<channel source="bgos" chat_id="1">hi</channel>'), true)
  assert.equal(isOwnerChannelText('hello from the terminal'), false)
})

test('checkupTarget: exactly one agent, by number or by digits string', () => {
  assert.deepEqual(checkupTarget({ targets: [{ assistantId: 912 }] }), { ok: true, assistantId: '912' })
  assert.deepEqual(checkupTarget({ targets: [{ assistantId: '912' }, { assistantId: 912 }] }), { ok: true, assistantId: '912' })
  assert.equal(checkupTarget({ targets: [] }).ok, false)
  assert.equal(checkupTarget({}).ok, false)
  assert.equal(checkupTarget({ targets: [{ assistantId: '../x' }] }).ok, false)
})

// -- helperwedge: the production test on KC's MacBook (2026-11-12, REPORT-HELPERTESTMAC-1112.md) ------
//
// Findings 1 to 3 of that report, and item 5 (KC, msg 1048 220142: a Restart the owner can always run).

const SPOOL = `${HOME}/.bgos-plugin-state/hooks/${SID}/events.jsonl`
const BUSY_TOKENS = new Set(['turn_in_flight', 'pending_messages', 'background_job', 'recent_activity'])
const HELD_TOKEN = /\(([a-z][a-z0-9_]{0,39}):/

/**
 * Mirror of the backend's readCheckup (BGOS backend src/integrations/helper/helper-state.ts): a
 * finished pass whose open causes are all fixed, or one that holds a step because it SAW the agent
 * at work (a busy token in a skipped action), reads as clean. A clean row loses its break signature,
 * and the app then pops "<name> is running again." (helperLoopModel.ts, note "fixed").
 */
function appSaysRunningAgain(terminal: any): boolean {
  const fixed = new Set(terminal.actions.filter((a: any) => a.outcome === 'fixed').map((a: any) => a.cause))
  const open = terminal.findings.filter((f: any) => !fixed.has(f.cause))
  const holds = terminal.actions.filter((a: any) => a.outcome === 'skipped').map((a: any) => HELD_TOKEN.exec(a.detail)?.[1] ?? null)
  if (holds.some((t: string | null) => t !== null && BUSY_TOKENS.has(t))) return true
  return terminal.state === 'done' && open.length === 0
}

/** Claude Code 2.1.322's queue line for a message it took in, written about 100 ms before its user entry. */
const enqueueLine = (atMs: number, content = `<channel source="bgos" chat_id="c1" message_id="9" sender_type="user">\nare you there?\n</channel>`) =>
  JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: new Date(atMs).toISOString(), sessionId: SID, content })

const PS_912 = [psLine(1, 0, '/sbin/init'), psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`), psLine(5912, 3000, `claude --resume ${SID}`), psLine(4912, 5912, `node ${ROOT}/server.ts`)].join('\n')

/** Run C of step 4: the owner message is in the transcript, claude froze 0.3 s later, the daemon owes the reply. */
function runCFs(stateOver: Record<string, unknown> = {}) {
  const fs = agentFs({
    [`${PLUGIN_STATE}/agent-state.json`]: agentState({ turnInFlight: true, pendingMessages: 1, activeOperations: 1, lastActivityAt: new Date(T0 - 15 * MIN).toISOString(), ...stateOver }),
  })
  writeTranscript(fs, [assistantTurn(T0 - 16 * MIN), enqueueLine(T0 - 15 * MIN - 100), ownerMessage(T0 - 15 * MIN)], T0 - 15 * MIN)
  fs.writeFile(SPOOL, '{"hook_event_name":"UserPromptSubmit"}\n')
  fs.touch(SPOOL, T0 - 15 * MIN)
  fs.writeFile(`${PLUGIN_STATE}/channel-beacon.json`, '{}')
  fs.touch(`${PLUGIN_STATE}/channel-beacon.json`, T0 - 5_000)
  return fs
}

/** pidAlive over a set the test controls; the launcher hook ends claude once it sees the restart marker. */
function liveSet(fs: MemoryFs, clock: ReturnType<typeof fakeClock>, opts: { launcherEndsClaude: boolean }) {
  const live = new Set([4242, 3000, 5912, 4912])
  clock.onSleep(() => {
    if (opts.launcherEndsClaude && fs.files.has(`${STATE_DIR}/restart-requested.json`)) {
      live.delete(5912)
      live.delete(4912)
    }
  })
  return live
}

test('finding 1 (run C): a wedged session is restarted in the same conversation, never held for turn_in_flight', async () => {
  const fs = runCFs()
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  const live = liveSet(fs, clock, { launcherEndsClaude: true })
  daemonAnswersProbe(fs, clock)
  const run = rig(fs, backend, clock, PS_912, { pidAlive: (pid: number) => live.has(pid) })
  await runWatcher(run.deps as any)

  const terminal = terminalOf(backend)
  assert.equal(terminal.state, 'done')
  assert.deepEqual(terminal.findings.map((f: any) => f.cause), ['wedged_session'])
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['wedged_session', 'restart_agent', 'fixed']])
  // The launcher's marker: it relaunches claude RESUMING the agent's pinned session.
  assert.equal(restartRequested(fs), true)
  assert.equal(fs.readFile(`${STATE_DIR}/session-id`)?.trim(), SID)
  // A stopped claude never acts on the launcher's SIGTERM: it is woken first. Only its claude.
  assert.deepEqual(run.kills, [[5912, 'SIGCONT']])
  assert.equal(appSaysRunningAgain(terminal), true, 'fixed and verified: running again is the truth here')
  assertDtoShape(backend.progress('chk-1'))
})

test('finding 1: a wedged claude that does not end for the launcher is ended (SIGKILL), and only that claude', async () => {
  const fs = runCFs()
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  const live = liveSet(fs, clock, { launcherEndsClaude: false })
  let keptAtTheKill: any = null
  // The relaunched session answers the probe once the old claude is gone.
  clock.onSleep((_ms, nowMs) => {
    if (!live.has(5912) && fs.files.has(`${STATE_DIR}/probe-requested.json`)) {
      fs.writeFile(`${PLUGIN_STATE}/channel-live.json`, JSON.stringify({ firstLiveAt: new Date(nowMs - 3_600_000).toISOString(), lastLiveAt: new Date(nowMs).toISOString(), bootedAt: new Date(nowMs).toISOString() }))
    }
  })
  const run = rig(fs, backend, clock, PS_912, {
    pidAlive: (pid: number) => live.has(pid),
    kill: (pid: number, signal: string) => {
      run.kills.push([pid, signal])
      if (signal !== 'SIGKILL') return
      keptAtTheKill = keepAliveRecord(fs)
      live.delete(pid)
    },
  })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['wedged_session', 'restart_agent', 'fixed']])
  assert.deepEqual(run.kills, [
    [5912, 'SIGCONT'],
    [5912, 'SIGCONT'],
    [5912, 'SIGKILL'],
  ])
  // The wait for the old claude takes half a minute: a Helper stopped in it leaves that restart on record as gone out.
  assert.equal(typeof keptAtTheKill.lastRestartAt, 'string')
  assert.equal('restartNotSentAt' in keptAtTheKill, false, 'the mark comes off as soon as the restart went out')
})

test('finding 1: a turn that is still making progress keeps the hold', async () => {
  const fs = runCFs()
  fs.touch(SPOOL, T0 - 2 * MIN) // a hook event 2 minutes ago: a subagent or a tool is working
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  const run = rig(fs, backend, clock, PS_912, { alive: [3000, 5912, 4912] })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.deepEqual(terminal.findings.map((f: any) => f.cause), ['wedged_session'])
  assert.equal(restartRequested(fs), false)
  assert.deepEqual(run.kills, [])
  assert.match(terminal.actions[0].detail, /turn_in_flight/)
})

test('finding 2: a held check up reports "not fixed yet", never a result the app reads as running again', async () => {
  const cases: Array<[string, () => { fs: MemoryFs; ps: string; alive: number[] }]> = [
    [
      'a wedge whose turn still makes progress',
      () => {
        const fs = runCFs()
        fs.touch(SPOOL, T0 - 2 * MIN)
        return { fs, ps: PS_912, alive: [3000, 5912, 4912] }
      },
    ],
    [
      'a wedge with a job under claude',
      () => ({
        fs: runCFs(),
        ps: `${PS_912}\n${psLine(6000, 5912, `/bin/zsh -c source ${HOME}/.claude/shell-snapshots/snapshot-zsh-1.sh && eval 'npm test'`)}`,
        alive: [3000, 5912, 4912, 6000],
      }),
    ],
    [
      // deafwatch (Ares 2026-11-13 17:29Z): a dead connector past the start grace is no longer held by
      // recent session activity, which is how this case used to be held. A job under claude still holds it.
      'a dead connector with a job under claude',
      () => {
        const fs = agentFs()
        writeTranscript(fs, [assistantTurn(T0 - 5 * MIN)], T0 - 5 * MIN)
        const ps = [
          psLine(1, 0, '/sbin/init'),
          psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`),
          psLine(5912, 3000, `claude --resume ${SID}`),
          psLine(6000, 5912, `/bin/zsh -c source ${HOME}/.claude/shell-snapshots/snapshot-zsh-1.sh && eval 'npm test'`),
        ].join('\n')
        return { fs, ps, alive: [3000, 5912, 6000] }
      },
    ],
  ]
  for (const [name, make] of cases) {
    const { fs, ps, alive } = make()
    const backend = fakeBackend(checkupJob())
    const run = rig(fs, backend, fakeClock(), ps, { alive })
    await runWatcher(run.deps as any)
    const terminal = terminalOf(backend)
    assert.equal(terminal.findings.length, 1, name)
    const [held] = terminal.actions
    assert.equal(held.outcome, 'not_fixed', `${name}: ${held.outcome}`)
    assert.match(held.detail, /^Not fixed yet/, name)
    assert.equal(appSaysRunningAgain(terminal), false, `${name}: the app would pop "running again"`)
    assert.match(terminal.message, /not fixed yet 1/, name)
    assert.equal(restartRequested(fs), false, name)
    assertDtoShape(backend.progress('chk-1'))
  }
})

test('finding 2: a hold the app shows as the owner step or as restarts used up stays a skipped step', async () => {
  // pending_permission is the owner's question (the app shows it); attempts_exhausted offers "Restart once more".
  for (const [reason, stateOver, attempts] of [
    ['pending_permission', { pendingPermissions: 1 }, 0],
    ['attempts_exhausted', {}, 3],
  ] as const) {
    const fs = runCFs(stateOver)
    if (attempts) {
      fs.writeFile(KEEPALIVE_STATE, JSON.stringify({ schemaVersion: 1, agents: { '912': { target: 'checkup', attempts, lastRestartAt: new Date(T0 - 60 * MIN).toISOString() } } }))
    }
    const backend = fakeBackend(checkupJob())
    const run = rig(fs, backend, fakeClock(), PS_912, { alive: [3000, 5912, 4912] })
    await runWatcher(run.deps as any)
    const terminal = terminalOf(backend)
    assert.deepEqual(terminal.actions.map((a: any) => [a.did, a.outcome]), [['restart_agent', 'skipped']], reason)
    assert.equal(HELD_TOKEN.exec(terminal.actions[0].detail)?.[1], reason)
    assert.equal(appSaysRunningAgain(terminal), false, reason)
    assert.match(terminal.message, /not fixed yet 1/, reason)
  }
})

test('finding 3: a message Claude Code queued (enqueue) but never turned into a user entry is a delivery', async () => {
  // The hang between the queue line and the turn: no user entry, no turn flag, the reply owed.
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState({ pendingMessages: 1, lastActivityAt: new Date(T0 - 15 * MIN).toISOString() }) })
  writeTranscript(fs, [assistantTurn(T0 - 20 * MIN), enqueueLine(T0 - 15 * MIN)], T0 - 15 * MIN)
  fs.writeFile(SPOOL, '{"hook_event_name":"Stop"}\n')
  fs.touch(SPOOL, T0 - 20 * MIN)
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  const live = liveSet(fs, clock, { launcherEndsClaude: true })
  daemonAnswersProbe(fs, clock)
  const run = rig(fs, backend, clock, PS_912, { pidAlive: (pid: number) => live.has(pid) })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.deepEqual(terminal.findings.map((f: any) => [f.cause, f.detail]), [['wedged_session', 'no reply to a message delivered 15 min ago']])
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['wedged_session', 'restart_agent', 'fixed']])
})

test('finding 3: stop then send (claude frozen before the message): the daemon says what it owes since when', async () => {
  // Nothing in the transcript after the last turn: the frozen claude wrote neither line. The daemon
  // pushed the owner message 15 min ago and still owes the reply.
  const fs = agentFs({
    [`${PLUGIN_STATE}/agent-state.json`]: agentState({ pendingMessages: 1, lastActivityAt: new Date(T0 - 15 * MIN).toISOString(), ownerWaitingSince: new Date(T0 - 15 * MIN).toISOString() }),
  })
  writeTranscript(fs, [assistantTurn(T0 - 20 * MIN)], T0 - 20 * MIN)
  // The previous turn's Stop hook: the spool was read, and the session did nothing since (review F1).
  fs.writeFile(SPOOL, '{"hook_event_name":"Stop"}\n')
  fs.touch(SPOOL, T0 - 20 * MIN)
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  const live = liveSet(fs, clock, { launcherEndsClaude: true })
  daemonAnswersProbe(fs, clock)
  const run = rig(fs, backend, clock, PS_912, { pidAlive: (pid: number) => live.has(pid) })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.deepEqual(terminal.findings.map((f: any) => f.cause), ['wedged_session'])
  assert.deepEqual(terminal.actions.map((a: any) => [a.did, a.outcome]), [['restart_agent', 'fixed']])
})

test('finding 3: parseTranscriptTail reads an owner enqueue as a delivery, and nothing else from the queue', () => {
  const owner = enqueueLine(T0 - 10 * MIN)
  assert.equal(parseTranscriptTail(owner, T0).ownerDeliveredAtMs, T0 - 10 * MIN)
  for (const line of [
    enqueueLine(T0 - 10 * MIN, '<task-notification>\n<task-id>x</task-id>\n</task-notification>'),
    enqueueLine(T0 - 10 * MIN, `<channel source="bgos" chat_id="c1" event_type="reaction">x</channel>`),
    enqueueLine(T0 - 10 * MIN, `<channel source="bgos" chat_id="c1" sender_type="agent">x</channel>`),
    JSON.stringify({ type: 'queue-operation', operation: 'dequeue', timestamp: new Date(T0 - 10 * MIN).toISOString(), sessionId: SID }),
    JSON.stringify({ type: 'queue-operation', operation: 'remove', timestamp: new Date(T0 - 10 * MIN).toISOString(), sessionId: SID, content: `<channel source="bgos" chat_id="c1" sender_type="user">x</channel>` }),
  ]) {
    assert.equal(parseTranscriptTail(line, T0).ownerDeliveredAtMs, null, line.slice(0, 120))
  }
  // A queue line is never model activity.
  assert.equal(parseTranscriptTail(owner, T0).lastActivityAtMs, null)
})

// Security review F1: a stale agent-state.json names a claude pid that another agent's claude holds now.
// Agent A (912) died without removing its state, which still names claude 5300 (two days old). After a
// reboot agent B's claude got pid 5300, started later than A's state was written. That claude is B's,
// never A's: nothing is proven as A's claude, and neither a check up the Helper starts alone nor the
// owner's Restart signals it.
function reusedPidFs() {
  const fs = agentFs({
    [`${PLUGIN_STATE}/agent-state.json`]: agentState({ claudePid: 5300, updatedAt: new Date(T0 - 2 * 24 * 60 * MIN).toISOString(), lastActivityAt: new Date(T0 - 2 * 24 * 60 * MIN).toISOString() }),
  })
  writeTranscript(fs, [assistantTurn(T0 - 20 * MIN), ownerMessage(T0 - 15 * MIN)], T0 - 15 * MIN)
  return fs
}
const B_SID = '8c1f0000-0000-4000-8000-0000000000b2'
const REUSED_PS = [psLine(1, 0, '/sbin/init'), psLine(5300, 1, `claude --resume ${B_SID}`), psLine(5301, 5300, `node ${ROOT}/server.ts`)].join('\n')

test("F1: the observation proves no claude of A from a stale state's pid that a later claude holds: claudeAlive null", async () => {
  const fs = reusedPidFs()
  const live = new Set([5300, 5301])
  const pidAlive = (pid: number) => live.has(pid)
  const row = listAgents({ home: HOME, env: { USER }, platform: 'linux', fs: fs as any, pidAlive, execSync: () => ({ code: 1, stdout: '' }), now: T0, uid: 501 }).find((a: any) => a.assistantId === '912')
  assert.ok(row, '912 is listed')
  const exec = async (file: string) => (file === 'ps' ? { code: 0, stdout: `${REUSED_PS}\n`, stderr: '', error: null, timedOut: false } : { code: 1, stdout: '', stderr: '', error: null, timedOut: false })
  const seen = await observeAgentForCheckup({ row, install: { configDir: CONFIG } as any, home: HOME, env: { USER }, platform: 'linux', fs, exec, now: T0, pidAlive, uid: 501 })
  assert.deepEqual(seen.claudes, [], 'nothing proven as A\'s claude')
  assert.equal(seen.observation.claudeAlive, null)
})

test("a restart in flight is timed from its own stamp: an update restart's (lastUpdateRestartAt) as a recovery's (lastRestartAt)", async () => {
  const at = T0 - 30 * MIN
  const deadlines: unknown[] = []
  for (const stamp of ['lastRestartAt', 'lastUpdateRestartAt']) {
    const fs = reusedPidFs()
    writeKeepAliveRecord(HOME, fs, '912', { state: 'update_pending', reason: 'restarting', target: '0.62.1', attempts: 1, [stamp]: new Date(at).toISOString() }, T0)
    const pidAlive = () => false
    const row = listAgents({ home: HOME, env: { USER }, platform: 'linux', fs: fs as any, pidAlive, execSync: () => ({ code: 1, stdout: '' }), now: T0, uid: 501 }).find((a: any) => a.assistantId === '912')
    assert.ok(row, '912 is listed')
    const exec = async (file: string) => (file === 'ps' ? { code: 0, stdout: `${REUSED_PS}\n`, stderr: '', error: null, timedOut: false } : { code: 1, stdout: '', stderr: '', error: null, timedOut: false })
    const seen = await observeAgentForCheckup({ row, install: { configDir: CONFIG } as any, home: HOME, env: { USER }, platform: 'linux', fs, exec, now: T0, pidAlive, uid: 501 })
    deadlines.push(seen.observation.update.jobDeadlineAtMs)
  }
  assert.equal(typeof deadlines[0], 'number')
  assert.equal(deadlines[1], deadlines[0], 'the same act in flight, the same deadline, whichever stamp it carries')
})

test("F1: a stale state's claude pid, reused by another agent's later claude, proves nothing: a lone check up signals nothing", async () => {
  const fs = reusedPidFs()
  const backend = aloneCheckup(keptList(['912']))
  const run = rig(fs, backend, fakeClock(), REUSED_PS, { alive: [5300, 5301] })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.deepEqual(run.kills, [], "agent B's claude is never signalled")
  assert.deepEqual(run.spawns, [])
  assert.equal(restartRequested(fs), false)
  assert.equal(terminal.findings.some((f: any) => f.cause === 'wedged_session'), false, 'no live claude of A, so no wedge')
  assert.equal(terminal.actions.some((a: any) => a.did === 'restart_agent' && a.outcome === 'fixed'), false, JSON.stringify(terminal.actions))
})

test("F1: the owner's Restart reads the same proof: the reused pid is not A's claude and is never signalled", async () => {
  const fs = reusedPidFs()
  const backend = fakeBackend(ownerRestartJob())
  const run = rig(fs, backend, fakeClock(), REUSED_PS, { alive: [5300, 5301] })
  await runWatcher(run.deps as any)
  assert.match(JSON.stringify(backend.progress('rst-1')), /claude none/, 'nothing proven as 912\'s claude')
  assert.equal(run.kills.some(([pid]) => pid === 5300), false, JSON.stringify(run.kills))
})

// M1: A's daemon pid, by its pairing lock, is held now by another agent's process. A crashed; its lock
// was stamped 30 s ago and names daemon 4912, which is still "fresh". Windows hands a pid out again
// within seconds: 4912 is now a process under agent B's claude 5300, started after that stamp. The
// daemon route is held to the same start rule as the state's own claude pid: nothing is proven as A's
// claude, and the owner's Restart signals nothing.
test("M1: a daemon pid a later process of another agent holds proves nothing: the owner's Restart signals nothing", async () => {
  const fs = agentFs({
    [`${PLUGIN_STATE}/agent-state.json`]: agentState({ claudePid: 5912, updatedAt: new Date(T0 - 2 * 24 * 60 * MIN).toISOString() }),
    [`${HOME}/.bgos-agent/credentials-912.json.lock`]: JSON.stringify({ pid: 4912, heartbeatAt: T0 - 30_000 }),
  })
  writeTranscript(fs, [assistantTurn(T0 - 20 * MIN), ownerMessage(T0 - 15 * MIN)], T0 - 15 * MIN)
  const later = 'Wed Aug 26 12:00:00 2026'
  const ps = [psLine(1, 0, '/sbin/init'), psLine(5300, 1, `claude --resume ${B_SID}`, later), psLine(4912, 5300, `node ${ROOT}/server.ts`, later)].join('\n')
  const backend = fakeBackend(ownerRestartJob())
  const run = rig(fs, backend, fakeClock(), ps, { alive: [5300, 4912] })
  await runWatcher(run.deps as any)
  assert.match(JSON.stringify(backend.progress('rst-1')), /claude none/, "nothing proven as 912's claude")
  assert.equal(run.kills.some(([pid]) => pid === 5300 || pid === 4912), false, JSON.stringify(run.kills))
})

// Review follow-up 1, the Windows ancestor walk. A's daemon (4912, its fresh state names it) outlived its
// launcher and its claude. Windows never reparents: 4912 still names its dead launcher's pid 6000 as its
// parent, and Windows has handed 6000 to agent B's claude, started after A's daemon. The walk up from the
// daemon stops at a parent that started after its child: nothing is proven as A's claude, and the
// owner's Restart signals nothing. Stubbed PowerShell listings (no Windows machine runs this).
const winListing = (rows: Array<[number, number, number | null, string]>) =>
  JSON.stringify(rows.map(([ProcessId, ParentProcessId, CreationDate, CommandLine]) => ({ ProcessId, ParentProcessId, CreationDate, CommandLine })))
const winExecOf = (listing: string) => async (file: string) =>
  file === 'powershell.exe' ? { code: 0, stdout: listing, stderr: '', error: null, timedOut: false } : { code: 1, stdout: '', stderr: '', error: null, timedOut: false }
function deadLauncherFs() {
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState({ claudePid: null }) })
  writeTranscript(fs, [assistantTurn(T0 - 20 * MIN), ownerMessage(T0 - 15 * MIN)], T0 - 15 * MIN)
  return fs
}
const DEAD_LAUNCHER_ROWS: Array<[number, number, number | null, string]> = [
  [4100, 1, T0 - 120 * MIN, 'C:\\Windows\\System32\\cmd.exe'],
  [6000, 4100, T0 - MIN, `"C:\\Users\\person\\.local\\bin\\claude.exe" --resume ${B_SID}`],
  [4912, 6000, T0 - 30 * MIN, 'bun C:\\x\\server.ts'],
]

test('Windows walk (follow-up 1): a daemon whose dead launcher\'s pid another agent\'s later claude holds proves no claude of A', async () => {
  const fs = deadLauncherFs()
  const live = new Set([6000, 4912])
  const pidAlive = (pid: number) => live.has(pid)
  const row = listAgents({ home: HOME, env: { USER }, platform: 'linux', fs: fs as any, pidAlive, execSync: () => ({ code: 1, stdout: '' }), now: T0, uid: 501 }).find((a: any) => a.assistantId === '912')
  assert.ok(row, '912 is listed')
  const exec = winExecOf(winListing(DEAD_LAUNCHER_ROWS))
  const seen = await observeAgentForCheckup({ row, install: { configDir: CONFIG } as any, home: HOME, env: { USER }, platform: 'win32', fs, exec, now: T0, pidAlive, uid: null })
  assert.deepEqual(seen.claudes, [], "agent B's claude on the reused pid is never proven as A's")
  assert.equal(seen.observation.claudeAlive, null, 'the live daemon still rules no session out')
  // Control: the same daemon under its real claude (started before it) is proven.
  const real = DEAD_LAUNCHER_ROWS.map(([pid, ppid, at, cmd]): [number, number, number | null, string] => (pid === 6000 ? [pid, ppid, T0 - 40 * MIN, cmd] : [pid, ppid, at, cmd]))
  const ours = await observeAgentForCheckup({ row, install: { configDir: CONFIG } as any, home: HOME, env: { USER }, platform: 'win32', fs, exec: winExecOf(winListing(real)), now: T0, pidAlive, uid: null })
  assert.deepEqual(ours.claudes.map((c: any) => c.pid), [6000])
})

test("Windows walk (follow-up 1): the owner's Restart never signals the claude on the dead launcher's reused pid", async () => {
  const fs = deadLauncherFs()
  const backend = fakeBackend(ownerRestartJob())
  const run = rig(fs, backend, fakeClock(), '', { alive: [6000, 4912], platform: 'win32', uid: null, exec: winExecOf(winListing(DEAD_LAUNCHER_ROWS)) })
  await runWatcher(run.deps as any)
  assert.match(JSON.stringify(backend.progress('rst-1')), /claude none/, "nothing proven as 912's claude")
  assert.equal(run.kills.some(([pid]) => pid === 6000), false, JSON.stringify(run.kills))
})

// M3: a start time that cannot be read proves nothing. A's stale state names claude 5300; the claude
// holding 5300 has a start this watcher cannot read. The start rule refuses it (fails closed) instead of
// skipping the check: nothing proven, claudeAlive null, no signal.
test('M3: an unreadable start time proves nothing: no claude of A, claudeAlive null, no signal', async () => {
  const fs = reusedPidFs()
  const ps = [psLine(1, 0, '/sbin/init'), psLine(5300, 1, `claude --resume ${B_SID}`, 'Tue Okt 25 08:00:00 2026'), psLine(5301, 5300, `node ${ROOT}/server.ts`)].join('\n')
  const live = new Set([5300, 5301])
  const pidAlive = (pid: number) => live.has(pid)
  const row = listAgents({ home: HOME, env: { USER }, platform: 'linux', fs: fs as any, pidAlive, execSync: () => ({ code: 1, stdout: '' }), now: T0, uid: 501 }).find((a: any) => a.assistantId === '912')
  assert.ok(row, '912 is listed')
  const exec = async (file: string) => (file === 'ps' ? { code: 0, stdout: `${ps}\n`, stderr: '', error: null, timedOut: false } : { code: 1, stdout: '', stderr: '', error: null, timedOut: false })
  const seen = await observeAgentForCheckup({ row, install: { configDir: CONFIG } as any, home: HOME, env: { USER }, platform: 'linux', fs, exec, now: T0, pidAlive, uid: 501 })
  assert.deepEqual(seen.claudes, [], "nothing proven as A's claude")
  assert.equal(seen.observation.claudeAlive, null)
  const backend = fakeBackend(ownerRestartJob())
  const run = rig(fs, backend, fakeClock(), ps, { alive: [5300, 5301] })
  await runWatcher(run.deps as any)
  assert.match(JSON.stringify(backend.progress('rst-1')), /claude none/)
  assert.equal(run.kills.some(([pid]) => pid === 5300), false, JSON.stringify(run.kills))
})

// The two record routes still PROVE a claude: one with no pin on its command line (a hand run, say),
// proven only by the claude pid its state names, or only as the claude above its live daemon, each
// started before its record. A wrong record time (another field, seconds for ms) would leave such an
// agent unknown, never repaired.
async function observeOnly(fs: MemoryFs, ps: string, alive: number[]) {
  const live = new Set(alive)
  const pidAlive = (pid: number) => live.has(pid)
  const row = listAgents({ home: HOME, env: { USER }, platform: 'linux', fs: fs as any, pidAlive, execSync: () => ({ code: 1, stdout: '' }), now: T0, uid: 501 }).find((a: any) => a.assistantId === '912')
  assert.ok(row, '912 is listed')
  const exec = async (file: string) => (file === 'ps' ? { code: 0, stdout: `${ps}\n`, stderr: '', error: null, timedOut: false } : { code: 1, stdout: '', stderr: '', error: null, timedOut: false })
  return observeAgentForCheckup({ row, install: { configDir: CONFIG } as any, home: HOME, env: { USER }, platform: 'linux', fs, exec, now: T0, pidAlive, uid: 501 })
}
const EARLIER = 'Mon Aug 24 08:00:00 2026'

test('an agent its starter ended on a question reads held at its start, and only while nothing wrote or runs since', async () => {
  const held = '2026-08-25 11:58:00 outcome=gate-held:account why=gate-refused:account\n'
  const look = async (status: string, over: { wroteAt?: number; ps?: string; alive?: number[] } = {}) => {
    const fs = agentFs({ [`${STATE_DIR}/launch-status`]: status })
    const wroteAt = over.wroteAt ?? T0 - 3 * MIN
    writeTranscript(fs, [assistantTurn(wroteAt)], wroteAt)
    fs.touch(`${STATE_DIR}/launch-status`, T0 - 2 * MIN)
    return (await observeOnly(fs, over.ps ?? psLine(1, 0, '/sbin/init'), over.alive ?? [])).observation
  }
  const at = await look(held)
  assert.deepEqual([at.claudeAlive, at.heldAtStart], [null, true], 'the session wrote 3 minutes ago, before its starter held it')
  assert.equal(switchSafe(at, T0), true, 'the way back does not wait for the quiet window')
  assert.equal((await look(held, { wroteAt: T0 - MIN })).heldAtStart, false, 'somebody opened the session since')
  assert.equal((await look('2026-08-25 11:58:00 outcome=ready\n')).heldAtStart, false)
  assert.equal((await look(held, { ps: psLine(5912, 1, `claude --resume ${SID}`), alive: [5912] })).heldAtStart, false, 'its claude runs')
})

test("the state's claude pid route proves a claude with no pin that started before the state", async () => {
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState({ pid: 4999, claudePid: 5912, updatedAt: new Date(T0 - 10 * MIN).toISOString() }) })
  const ps = [psLine(1, 0, '/sbin/init'), psLine(5912, 1, 'claude --dangerously-skip-permissions', EARLIER)].join('\n')
  const seen = await observeOnly(fs, ps, [5912])
  assert.deepEqual(seen.claudes.map((c: any) => c.pid), [5912])
  assert.equal(seen.observation.claudeAlive, true)
})

test('the live daemon route proves the claude above a daemon that started before its record, with no pin', async () => {
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState({ claudePid: null }) })
  const ps = [psLine(1, 0, '/sbin/init'), psLine(5912, 1, 'claude --dangerously-skip-permissions', EARLIER), psLine(4912, 5912, `node ${ROOT}/server.ts`, EARLIER)].join('\n')
  const seen = await observeOnly(fs, ps, [5912, 4912])
  assert.deepEqual(seen.claudes.map((c: any) => c.pid), [5912])
  assert.equal(seen.observation.claudeAlive, true)
})

// Review follow-up 4, the stale twin rule. Agent 912 runs TWO sessions on its one pin: the twin (claude
// 6912, daemon 6913) held the pairing lock first and published agent-state.json, then lost the lock to the
// holder (claude 5912, daemon 4912), whose heartbeat is fresh. The twin's record is the stale copy: its
// activity is old (10 minutes), and so is its updatedAt. The check up keeps the LOCK HOLDER's daemon and
// none of the stale copy's turn fields; both claudes on the pin are this agent's and are proven.
const TWIN_STARTED = 'Mon Aug 24 08:00:00 2026'
function twinFs(holderState: boolean) {
  const twinRecord = agentState({
    pid: 6913,
    claudePid: 6912,
    runningVersion: '0.38.1',
    pendingMessages: 3,
    ownerWaitingSince: new Date(T0 - 10 * MIN).toISOString(),
    lastActivityAt: new Date(T0 - 10 * MIN).toISOString(),
    updatedAt: new Date(T0 - 10 * MIN).toISOString(),
  })
  const holderRecord = agentState({ pid: 4912, claudePid: 5912, runningVersion: '0.38.4', lastActivityAt: new Date(T0 - MIN).toISOString(), updatedAt: new Date(T0 - 2_000).toISOString() })
  const fs = agentFs({
    [`${PLUGIN_STATE}/agent-state.json`]: holderState ? holderRecord : twinRecord,
    [`${HOME}/.bgos-agent/credentials-912.json.lock`]: JSON.stringify({ pid: 4912, heartbeatAt: T0 - 2_000 }),
  })
  writeTranscript(fs, [ownerMessage(T0 - 12 * MIN), assistantTurn(T0 - MIN)], T0 - MIN)
  return fs
}
const TWIN_PS = [
  psLine(1, 0, '/sbin/init'),
  psLine(6912, 1, `claude --resume ${SID}`, TWIN_STARTED),
  psLine(6913, 6912, `node ${ROOT}/server.ts`, TWIN_STARTED),
  psLine(5912, 1, `claude --resume ${SID}`),
  psLine(4912, 5912, `node ${ROOT}/server.ts`),
].join('\n')

test('follow-up 4, stale twin: the twin that lost the lock left the older record; the check up keeps the lock holder\'s daemon and drops the stale copy\'s turn fields', async () => {
  const seen = await observeOnly(twinFs(false), TWIN_PS, [6912, 6913, 5912, 4912])
  assert.equal(seen.daemonPid, 4912, "the lock holder's daemon, never the twin's 6913 from the stale copy")
  assert.equal(seen.observation.stateFresh, false, 'the twin\'s record is 10 minutes old: stale')
  assert.deepEqual(seen.claudes.map((c: any) => c.pid).sort(), [5912, 6912], 'both sessions on the pin are this agent\'s claudes')
  assert.equal(seen.observation.claudeAlive, true)
  assert.equal(seen.observation.claudeStartedAtMs, Math.max(...seen.claudes.map((c: any) => c.startedAtMs)), "the newest start: the holder's claude")
  assert.equal(seen.observation.runningVersion, null, "the stale copy's version is not kept")
  assert.equal(seen.observation.messagesDeliveredAtMs, T0 - 12 * MIN, "the transcript's owner message, not the stale copy's owner wait")
})

test("follow-up 4, stale twin: once the holder publishes, its record is the one kept, and the twin's old activity is not", async () => {
  const seen = await observeOnly(twinFs(true), TWIN_PS, [6912, 6913, 5912, 4912])
  assert.equal(seen.daemonPid, 4912)
  assert.equal(seen.observation.stateFresh, true)
  assert.equal(seen.observation.agentState?.claudePid, 5912, "the holder's claude")
  assert.equal(seen.observation.runningVersion, '0.38.4', "the holder's version, never the twin's 0.38.1")
  assert.equal(seen.observation.activityMs[0], T0 - MIN, "the holder's activity, a minute ago")
  assert.deepEqual(seen.claudes.map((c: any) => c.pid).sort(), [5912, 6912])
})

// -- item 5: the owner's Restart, which the Helper always carries out ---------------------------------

function ownerRestartJob(rpcId = 'rst-1', body: Record<string, unknown> = {}) {
  return {
    frames: [{ rpcId, op: 'restart_agent' }],
    jobs: { [rpcId]: { rpcId, op: 'restart_agent', intent: 'restart_agent', machineId: MACHINE_ID, requestedBy: 'owner', targets: [{ pairingId: 3, assistantId: 912 }], ...body } },
  }
}

test('item 5: the owner Restart restarts an agent that looks healthy and busy: no health gate, no turn hold, same conversation', async () => {
  // Busy by every signal: a turn in flight, a reply owed, activity a minute ago, a job under claude.
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState({ turnInFlight: true, pendingMessages: 1, lastActivityAt: new Date(T0 - MIN).toISOString() }) })
  writeTranscript(fs, [ownerMessage(T0 - 2 * MIN), assistantTurn(T0 - MIN)], T0 - MIN)
  const ps = `${PS_912}\n${psLine(6000, 5912, `/bin/zsh -c source ${HOME}/.claude/shell-snapshots/snapshot-zsh-1.sh && eval 'npm run dev'`)}`
  const backend = fakeBackend(ownerRestartJob())
  const clock = fakeClock()
  const live = liveSet(fs, clock, { launcherEndsClaude: true })
  daemonAnswersProbe(fs, clock)
  let planned = false
  const run = rig(fs, backend, clock, ps, { pidAlive: (pid: number) => live.has(pid), modules: stubModules({ onPlan: () => (planned = true) }) })
  await runWatcher(run.deps as any)

  const terminal = terminalOf(backend, 'rst-1')
  assert.equal(terminal.state, 'done', JSON.stringify(terminal))
  assert.deepEqual(terminal.steps.map((s: any) => `${s.kind}:${s.state}`), ['observe:ok', 'restart_agent:ok', 'verify_agent:ok'])
  assert.match(terminal.message, /^restarted 912/)
  assert.equal(restartRequested(fs), true, 'through the launcher, which resumes the pinned session')
  assert.deepEqual(run.kills, [[5912, 'SIGCONT']])
  assert.equal(planned, false, 'never the reconcile planner')
  // Not a Helper restart: the budget the sweep and the check up share is not spent, but the sweep
  // sees the restart so it does not add its own on top.
  const record = keepAliveRecord(fs)
  assert.equal(record.attempts ?? 0, 0)
  assert.equal(record.lastRestartAt, new Date(T0).toISOString())
  assert.equal(record.reason, 'owner_restart')
  assertDtoShape(backend.progress('rst-1'))
})

test('item 5: only an owner job, for exactly one agent on this computer; anything else is refused and touches nothing', async () => {
  const rows: Array<[string, Record<string, unknown>]> = [
    ['restart_needs_owner', { requestedBy: undefined }],
    ['restart_needs_owner', { requestedBy: 'helper' }],
    ['restart_needs_one_agent:0', { targets: [] }],
    ['restart_needs_one_agent:2', { targets: [{ assistantId: 912 }, { assistantId: 913 }] }],
    ['agent_not_on_this_machine:999', { targets: [{ assistantId: 999 }] }],
  ]
  for (const [message, body] of rows) {
    const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState() })
    const backend = fakeBackend(ownerRestartJob('rst-1', body))
    const run = rig(fs, backend, fakeClock(), PS_912, { alive: [3000, 5912, 4912] })
    await runWatcher(run.deps as any)
    const terminal = terminalOf(backend, 'rst-1')
    assert.equal(terminal.state, 'failed', message)
    assert.equal(terminal.message, message)
    assert.equal(restartRequested(fs), false, message)
    assert.deepEqual(run.kills, [], message)
    assert.deepEqual(run.spawns, [], message)
  }
})

test('item 5: a reconcile frame carrying the restart intent is the owner Restart too, never a reconcile of the computer', async () => {
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState() })
  const backend = fakeBackend({ frames: [{ rpcId: 'rst-1', op: 'reconcile' }], jobs: { 'rst-1': { rpcId: 'rst-1', op: 'reconcile', intent: 'restart_agent', targets: [{ assistantId: 912 }] } } })
  let planned = false
  const run = rig(fs, backend, fakeClock(), PS_912, { alive: [3000, 5912, 4912], modules: stubModules({ onPlan: () => (planned = true) }) })
  await runWatcher(run.deps as any)
  assert.equal(terminalOf(backend, 'rst-1').message, 'restart_needs_owner')
  assert.equal(planned, false)
})

test('item 5: a frozen claude is woken and ended, and when the launcher does not bring it back the agent is started again', async () => {
  // The launcher has used its 3 relaunches this hour and ignores the marker: claude stays frozen.
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState({ turnInFlight: true, pendingMessages: 1 }) })
  writeTranscript(fs, [assistantTurn(T0 - 30 * MIN), ownerMessage(T0 - 20 * MIN)], T0 - 20 * MIN)
  const clock = fakeClock()
  const live = new Set([4242, 3000, 5912, 4912])
  let ps = PS_912
  const backend = fakeBackend(ownerRestartJob())
  const run = rig(fs, backend, clock, ps, {
    pidAlive: (pid: number) => live.has(pid),
    exec: async (file: string, args: string[]) => {
      if (file === 'ps') return { code: 0, stdout: `${ps}\n`, stderr: '', error: null, timedOut: false }
      return { code: 1, stdout: '', stderr: '', error: null, timedOut: false }
    },
    kill: (pid: number, signal: string) => {
      run.kills.push([pid, signal])
      if (signal === 'SIGKILL' && pid === 5912) {
        // claude ends; its daemon with it; the launcher sees a plain exit and stops supervising.
        for (const gone of [5912, 4912, 3000, 4242]) live.delete(gone)
        ps = psLine(1, 0, '/sbin/init')
        fs.rm(`${STATE_DIR}/restart-requested.json`)
      }
    },
  })
  // Only a session started by the second step answers the probe.
  clock.onSleep((_ms, nowMs) => {
    if (run.spawns.length > 0 && fs.files.has(`${STATE_DIR}/probe-requested.json`)) {
      fs.writeFile(`${PLUGIN_STATE}/channel-live.json`, JSON.stringify({ firstLiveAt: new Date(nowMs - 3_600_000).toISOString(), lastLiveAt: new Date(nowMs).toISOString(), bootedAt: new Date(nowMs).toISOString() }))
    }
  })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend, 'rst-1')
  assert.equal(terminal.state, 'done', JSON.stringify(terminal))
  assert.deepEqual(terminal.steps.map((s: any) => `${s.kind}:${s.state}`), ['observe:ok', 'restart_agent:ok', 'verify_agent:skipped', 'start_agent:ok', 'verify_agent:ok'])
  assert.deepEqual(run.kills, [
    [5912, 'SIGCONT'],
    [5912, 'SIGCONT'],
    [5912, 'SIGKILL'],
  ])
  // Started hidden from its recipe: hoai-core in the agent's folder, which resumes its pinned session.
  assert.equal(run.spawns.length, 1)
  assert.equal(run.spawns[0]!.file, 'tmux')
  assert.ok(run.spawns[0]!.args.join(' ').includes(`${ROOT}/bin/hoai-core.mjs`))
  assert.ok(run.spawns[0]!.args.includes(AVA))
  assertDtoShape(backend.progress('rst-1'))
})

test('item 5: an agent that does not come back is reported failed, by name, inside the deadline', async () => {
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState() })
  writeTranscript(fs, [assistantTurn(T0 - 30 * MIN)], T0 - 30 * MIN)
  const backend = fakeBackend(ownerRestartJob())
  const clock = fakeClock()
  const live = liveSet(fs, clock, { launcherEndsClaude: true })
  const run = rig(fs, backend, clock, PS_912, { pidAlive: (pid: number) => live.has(pid) })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend, 'rst-1')
  assert.equal(terminal.state, 'failed')
  assert.match(terminal.message, /^not back: /)
  assert.ok(clock.now() - T0 <= 180_000, `took ${clock.now() - T0} ms`)
  assertDtoShape(backend.progress('rst-1'))
})

// restartlimit1: "restart on the new login", then a red "Still down ... did not come back", while the agent was
// up. The verify took one channel reply inside 75 s as its only proof, and gave up with half its time unused.

/** The owner's Restart of an agent on its weekly limit; `after` runs on every sleep once the old session ended. */
async function limitedOwnerRestart(after: (h: { fs: MemoryFs; nowMs: number; sinceMs: number; live: Set<number>; append: (line: string) => void }) => void, before: (fs: MemoryFs) => void = () => {}) {
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState() })
  writeTranscript(fs, [assistantTurn(T0 - 60 * MIN), limitEnvelope(T0 - 50 * MIN, T0 + 5 * 24 * 60 * MIN)], T0 - 50 * MIN)
  before(fs)
  const backend = fakeBackend(ownerRestartJob())
  const clock = fakeClock()
  const live = liveSet(fs, clock, { launcherEndsClaude: true })
  let endedAtMs: number | null = null
  clock.onSleep((_ms, nowMs) => {
    if (live.has(5912)) return
    endedAtMs ??= nowMs
    after({ fs, nowMs, sinceMs: nowMs - endedAtMs, live, append: (line) => fs.writeFile(TRANSCRIPT, `${fs.readFile(TRANSCRIPT)}${line}\n`) })
  })
  const run = rig(fs, backend, clock, PS_912, { pidAlive: (pid: number) => live.has(pid) })
  await runWatcher(run.deps as any)
  assertDtoShape(backend.progress('rst-1'))
  return { terminal: terminalOf(backend, 'rst-1'), fs, run, took: clock.now() - T0 }
}

test('restartlimit1: an agent whose session is up but slow to answer is not called down after 75 s: the Restart waits its whole time', async () => {
  const { terminal, took } = await limitedOwnerRestart(({ fs, nowMs, sinceMs }) => {
    if (sinceMs < 110_000) return
    fs.writeFile(`${PLUGIN_STATE}/channel-live.json`, JSON.stringify({ firstLiveAt: new Date(nowMs - 3_600_000).toISOString(), lastLiveAt: new Date(nowMs).toISOString(), bootedAt: new Date(nowMs - 100_000).toISOString() }))
  })
  assert.equal(terminal.state, 'done', JSON.stringify(terminal))
  assert.match(terminal.message, /^restarted 912 via marker; it answered at /)
  assert.ok(took <= 170_000, `took ${took} ms`)
})

test('restartlimit1: a restarted agent busy with the messages it missed is back: its first real turn is proof, not only a channel reply', async () => {
  let wrote = false
  const { terminal, took } = await limitedOwnerRestart(({ nowMs, sinceMs, append }) => {
    if (sinceMs >= 20_000 && !wrote) {
      wrote = true
      append(assistantTurn(nowMs))
    }
  })
  assert.equal(terminal.state, 'done', JSON.stringify(terminal))
  // The words the backend reads as "catching up" (helper-state.ts ownerRestartOutcome).
  assert.equal(terminal.message, 'restarted 912 via marker; back, catching up')
  assert.ok(took < 60_000, `took ${took} ms`)
})

test('restartlimit1: a new session still in its first turn when the time is up is back and catching up, never down; the old daemon\'s last word is no proof', async () => {
  const state = (pid: number) => ({ fs, nowMs, sinceMs }: { fs: MemoryFs; nowMs: number; sinceMs: number }) => {
    if (sinceMs >= 20_000) fs.writeFile(`${PLUGIN_STATE}/agent-state.json`, agentState({ pid, turnInFlight: true, updatedAt: new Date(nowMs).toISOString() }))
  }
  const back = await limitedOwnerRestart(state(4242))
  assert.deepEqual([back.terminal.state, back.terminal.message], ['done', 'restarted 912 via marker; back, catching up'])
  const old = await limitedOwnerRestart(state(4912))
  assert.equal(old.terminal.state, 'failed', JSON.stringify(old.terminal))
  // The old daemon can outlive its claude and go on writing: alive and fresh, it is still not the new session's.
  const lingering = await limitedOwnerRestart((h) => (h.live.add(4912), state(4912)(h)))
  assert.equal(lingering.terminal.state, 'failed', JSON.stringify(lingering.terminal))
})

test('restartlimit1: refused again after the restart: the Restart says the usage limit and its reset at once, never that the agent did not come back', async () => {
  let wrote = false
  const { terminal, took } = await limitedOwnerRestart(({ nowMs, sinceMs, append }) => {
    if (sinceMs >= 10_000 && !wrote) {
      wrote = true
      append(limitEnvelope(nowMs, T0 + 4 * 24 * 60 * MIN))
    }
  })
  assert.equal(terminal.state, 'failed')
  // The words the backend reads as "still limited", with the reset it parses.
  assert.equal(terminal.message, `not back: restarted via marker; still on the Claude usage limit, resets at ${new Date(T0 + 4 * 24 * 60 * MIN).toISOString()}`)
  assert.ok(took < 60_000, `took ${took} ms`)
})

test('restartlimit1: the owner\'s Restart leaves the new session the wake it is owed, where its daemon held a stop', async () => {
  const file = `${STATE_DIR}/limit-wake/limit-wake.json`
  const record = { login: `login:${'a'.repeat(32)}`, woke: `login:${'b'.repeat(32)}` }
  const held = await limitedOwnerRestart(() => {}, (fs) => fs.writeFile(file, JSON.stringify(record)))
  assert.deepEqual(JSON.parse(held.fs.readFile(file)!), { ...record, relaunched: true })
  const none = await limitedOwnerRestart(() => {}, (fs) => fs.writeFile(file, '{}'))
  assert.equal(none.fs.readFile(file), '{}', 'no stop held: nothing is owed')
})

// The same restart, made by the watcher itself once the login changed, with nobody at the computer.

/** One sweep of the real watcher over agent 912 on its weekly limit, the login changed, its picker on another choice. */
async function limitSweep(over: Record<string, unknown> = {}, keepAlive: any = { enabled: true, agents: [{ id: '912' }] }) {
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState() })
  writeTranscript(fs, [assistantTurn(T0 - 60 * MIN), limitEnvelope(T0 - 50 * MIN, T0 + 5 * 24 * 60 * MIN)], T0 - 50 * MIN)
  seenAtLimit(fs, T0 - 50 * MIN, ACCOUNT_A)
  ;(over.prepare as ((fs: MemoryFs) => void) | undefined)?.(fs)
  const screen = limitScreen('week-picker-far').replace('❯ 1. Stop', '  1. Stop').replace('  3. Upgrade', '❯ 3. Upgrade')
  const keys: string[][] = []
  const clock = fakeClock()
  const live = liveSet(fs, clock, { launcherEndsClaude: true })
  daemonAnswersProbe(fs, clock)
  const backend = fakeBackend((over.backend as any) ?? {})
  const run = rig(fs, backend, clock, PS_912, {
    pidAlive: (pid: number) => live.has(pid),
    keepAliveSweep: async () => keepAlive,
    exec: async (file: string, args: string[]) => {
      const out = (code: number, stdout = '') => ({ code, stdout, stderr: '', error: null, timedOut: false })
      if (file === 'ps') return out(0, `${PS_912}\n`)
      if (file === 'tmux' && args[2] === 'capture-pane') return out(0, `${screen}\n`)
      const key = file === 'tmux' ? tmuxKey(args, screen) : null
      if (key?.pressed) keys.push(args)
      if (key) return out(0, key.stdout)
      return out(1)
    },
    ...(over.deps as object),
  })
  await runWatcher(run.deps as any)
  return { fs, run, keys, backend, notice: JSON.parse(fs.readFile(`${STATE_DIR}/limit-notice.json`) ?? 'null') }
}

test('restartlimit1: the login changed and the limit choices cannot be pressed: the sweep restarts the agent through its own launcher, proves it back and tells the owner', async () => {
  const { fs, run, keys, notice } = await limitSweep()
  assert.equal(restartRequested(fs), true, run.logs.join('\n'))
  assert.deepEqual(keys, [], 'no key into a choice nobody made')
  assert.deepEqual([notice?.outcome, notice?.how], ['restarted', 'login_changed'])
  const record = keepAliveRecord(fs)
  assert.deepEqual([record.reason, record.lastRestartAt], ['limit_restart', new Date(T0).toISOString()], 'the sweep sees the restart and adds none of its own')
})

test('restartlimit1: the sweep restarts nobody with the keep-alive switch off, nor an agent the sweep did not clear', async () => {
  for (const report of [{ enabled: false, agents: [{ id: '912' }] }, { enabled: true, agents: [{ id: '913' }] }]) {
    const { fs, notice } = await limitSweep({}, report)
    assert.equal(restartRequested(fs), false)
    assert.equal(notice, null)
  }
})

test('restartlimit1: a check up of the same agent restarts it too; one the Helper started alone, for an agent not kept running, does not', async () => {
  const off = { enabled: false, agents: [] }
  const asked = await limitSweep({ backend: checkupJob() }, off)
  const actions = (b: any) => terminalOf(b).actions.map((a: any) => [a.cause, a.did, a.outcome])
  assert.deepEqual(actions(asked.backend), [['usage_limit', 'free_limit', 'fixed']])
  assert.match(terminalOf(asked.backend).actions[0].detail, /Restarted it on the new login/)
  assert.equal(restartRequested(asked.fs), true)
  assertDtoShape(asked.backend.progress('chk-1'))
  const job: any = checkupJob()
  job.jobs['chk-1'].alone = true
  const alone = await limitSweep({ backend: { ...job, keepAlive: switchOff } }, off)
  assert.equal(restartRequested(alone.fs), false)
  assert.equal(actions(alone.backend)[0][2], 'not_fixed')
})

test('restartlimit1: with no way to press a key here at all, a check up still frees the agent by a restart once the login changed', async () => {
  const { fs, backend } = await limitSweep({ backend: checkupJob(), deps: { hasTmux: false } }, { enabled: false, agents: [] })
  assert.deepEqual(terminalOf(backend).actions.map((a: any) => [a.did, a.outcome]), [['free_limit', 'fixed']])
  assert.equal(restartRequested(fs), true)
})

/** Claude Code remembers since a minute ago that HOAI did not start in time, and nobody can take that note away. */
function leftOutForNow(fs: MemoryFs) {
  const path = `${CONFIG}/${CONNECT_FAILURE_FILE_NAME}`
  fs.writeFile(path, JSON.stringify({ [CONNECT_FAILURE_KEY]: { timestamp: T0 - MIN, id: 'f00d' } }))
  const rename = fs.rename
  fs.rename = (from: string, to: string) => {
    if (to === path) throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
    rename(from, to)
  }
}

test('restartlimit1: while Claude Code leaves HOAI out, the sweep restarts no limited agent into that, spends no try and writes the owner nothing', async () => {
  const { fs, run, keys, notice } = await limitSweep({ prepare: leftOutForNow })
  assert.equal(restartRequested(fs), false, run.logs.join('\n'))
  assert.deepEqual(keys, [])
  assert.equal(notice, null, 'no "Tap Restart now" for a restart the Helper makes itself a few minutes later')
  assert.equal(JSON.parse(fs.readFile(`${HOME}/.bgos-agent/watcher/limit-watch.json`)!).agents['912'].limitRestart, undefined, 'no try is spent')
  assert.ok(run.logs.some((line: string) => /limit-watch 912: .*Claude Code leaves HOAI out until .*; not restarted now, and no try is written$/.test(line)), run.logs.join('\n'))
  assert.notEqual(keepAliveRecord(fs)?.reason, 'limit_restart')
})

test('restartlimit1: a check up in that time says the wait in plain words: nothing was tried, so nothing failed', async () => {
  const { fs, backend } = await limitSweep({ backend: checkupJob(), deps: { hasTmux: false }, prepare: leftOutForNow }, { enabled: false, agents: [] })
  const terminal = terminalOf(backend)
  assert.equal(restartRequested(fs), false)
  assert.deepEqual(terminal.actions.map((a: any) => [a.did, a.outcome]), [['free_limit', 'not_fixed']])
  assert.match(terminal.actions[0].detail, /^Not fixed yet: after a slow start, Claude Code leaves HOAI out for about \d+ more minutes?, so a restart now would not help\. If it is still stopped after that, tap Restart\.$/)
  assert.match(terminal.message, /not fixed yet 1 \(held: plugin_skipped\), failed 0$/)
  assert.equal(terminal.state, 'done')
  // Its step is skipped for the reason the restart step gives for the same wait.
  assert.ok(terminal.steps.some((s: any) => s.state === 'skipped' && s.message === 'plugin_skipped'), JSON.stringify(terminal.steps))
  assert.equal(terminal.steps.some((s: any) => s.state === 'failed'), false)
})

// Checker round 9: one Fix, one restart; a note that comes up late; a refusal late in the check up.

/**
 * Agent 912 on its weekly limit with the login changed, no way to press a key here, and its connector down under a claude
 * that started two hours ago. Its launcher takes each restart request, and the claude it starts brings its connector up.
 * `unreadableAfter`: once the new session answered, the process listing cannot be read any more.
 * `silent`: the new session runs, with its connector's state on disk, and never answers.
 * `turnOnly`: the new session answers a message in its transcript, and no connector of it is seen.
 * `stuckUpdate`: an install of the plugin has been in flight for an hour as well, and the repair that the check up runs lands.
 * `oldConnectorStays`: the old session's connector runs but its beacon stopped half an hour ago; it outlives the restart,
 *   and the new session answers in its transcript with no connector of its own.
 */
function limitedAndDeaf(o: { unreadableAfter?: boolean; silent?: boolean; turnOnly?: boolean; stuckUpdate?: boolean; oldConnectorStays?: boolean } = {}) {
  const fs = agentFs()
  if (o.oldConnectorStays) {
    fs.writeFile(`${PLUGIN_STATE}/agent-state.json`, agentState({ updatedAt: new Date(T0).toISOString() }))
    fs.writeFile(`${PLUGIN_STATE}/channel-beacon.json`, '{}')
    fs.touch(`${PLUGIN_STATE}/channel-beacon.json`, T0 - 30 * MIN)
  }
  if (o.stuckUpdate) fs.writeFile(KEEPALIVE_STATE, JSON.stringify({ schemaVersion: 1, enabled: true, agents: { '912': { state: 'updating', reason: 'install_in_progress', lastInstallAt: new Date(T0 - 60 * MIN).toISOString() } } }))
  writeTranscript(fs, [assistantTurn(T0 - 60 * MIN), limitEnvelope(T0 - 50 * MIN, T0 + 5 * 24 * 60 * MIN)], T0 - 50 * MIN)
  seenAtLimit(fs, T0 - 50 * MIN, ACCOUNT_A)
  const clock = fakeClock()
  const marker = `${STATE_DIR}/restart-requested.json`
  const live = new Set([4242, 3000, 5912, ...(o.oldConnectorStays ? [4912] : [])])
  const taken: number[] = []
  const oldConnector = psLine(4912, 5912, `node ${ROOT}/server.ts`, lstartOf(T0 - 2 * 60 * MIN))
  const os = { table: o.oldConnectorStays ? `${deafPs(T0 - 2 * 60 * MIN)}\n${oldConnector}` : deafPs(T0 - 2 * 60 * MIN), listed: true }
  clock.onSleep((_ms, nowMs) => {
    if (fs.files.has(marker)) {
      fs.rm(marker)
      taken.push(nowMs - T0)
      for (const pid of [...live]) if (pid >= 5000) live.delete(pid)
      const claude = 6000 + taken.length
      const daemon = 7000 + taken.length
      live.add(claude)
      live.add(daemon)
      if (o.turnOnly || o.oldConnectorStays) {
        live.delete(daemon)
        os.table = [psLine(1, 0, '/sbin/init'), psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`), psLine(claude, 3000, `claude --resume ${SID}`, lstartOf(nowMs)), ...(o.oldConnectorStays ? [oldConnector] : [])].join('\n')
        fs.writeFile(TRANSCRIPT, `${fs.readFile(TRANSCRIPT)}${assistantTurn(nowMs + 2000)}\n`)
        fs.touch(TRANSCRIPT, nowMs + 2000)
        return
      }
      os.table = [psLine(1, 0, '/sbin/init'), psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`), psLine(claude, 3000, `claude --resume ${SID}`, lstartOf(nowMs)), psLine(daemon, claude, `node ${ROOT}/server.ts`, lstartOf(nowMs))].join('\n')
      fs.writeFile(`${PLUGIN_STATE}/agent-state.json`, agentState({ pid: daemon, claudePid: claude, updatedAt: new Date(nowMs).toISOString() }))
      return
    }
    if (taken.length > 0 && !o.silent && !o.turnOnly && !o.oldConnectorStays && fs.files.has(`${STATE_DIR}/probe-requested.json`)) {
      fs.writeFile(`${PLUGIN_STATE}/channel-live.json`, JSON.stringify({ firstLiveAt: new Date(nowMs - 3_600_000).toISOString(), lastLiveAt: new Date(nowMs).toISOString(), bootedAt: new Date(nowMs).toISOString() }))
      if (o.unreadableAfter) os.listed = false
    }
  })
  const backend = fakeBackend(checkupJob())
  const ran: any[][] = []
  const run = rig(fs, backend, clock, '', {
    pidAlive: (pid: number) => live.has(pid),
    hasTmux: false,
    exec: async (file: string) => ({ code: file === 'ps' && os.listed ? 0 : 1, stdout: file === 'ps' && os.listed ? `${os.table}\n` : '', stderr: '', error: null, timedOut: false }),
    ...(o.stuckUpdate ? { modules: updateModules({ ran }) } : {}),
  })
  return { fs, backend, run, taken, ran }
}

test('restartlimit1: the login changed and the connector is down too: one Fix restarts the agent once. After the restart on the new login the Helper looks again, and the connector restart it had planned is not made on top', async () => {
  const { fs, backend, run, taken } = limitedAndDeaf()
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.equal(taken.length, 1, `the launcher was asked to restart once, at ${taken.join(', ')} ms: ${run.logs.join('\n')}`)
  assert.deepEqual(terminal.findings.map((f: any) => f.cause), ['daemon_down', 'usage_limit'])
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['usage_limit', 'free_limit', 'fixed'], ['daemon_down', 'restart_agent', 'fixed']])
  assert.match(terminal.actions[0].detail, /^Restarted it on the new login at .*, and it is back\.$/)
  assert.equal(terminal.actions[1].detail, 'Fixed by the restart on the new login; no second restart was made.')
  assert.match(terminal.message, /fixed 2, reported 0, not fixed yet 0, failed 0$/)
  assert.equal(terminal.state, 'done')
  const skipped = terminal.steps.filter((s: any) => s.state === 'skipped').map((s: any) => [s.kind, s.message])
  assert.deepEqual(skipped, [['restart_agent', 'restarted_on_new_login'], ['verify_agent', 'nothing_restarted']])
  assert.ok(run.logs.some((line: string) => /checkup 912: restarted on the new login in this check up; looked again, it is up, no longer found: C3; no second restart$/.test(line)), run.logs.join('\n'))
  const record = keepAliveRecord(fs)
  assert.deepEqual([record.reason, record.attempts], ['limit_restart', undefined], 'none of the check up restarts is spent')
  assertDtoShape(backend.progress('chk-1'))
})

test('restartlimit1: when the Helper cannot see the agent again after that restart, the connector is not called fixed, and still no second restart is made', async () => {
  const { backend, run, taken } = limitedAndDeaf({ unreadableAfter: true })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.equal(taken.length, 1, `the launcher was asked to restart once, at ${taken.join(', ')} ms: ${run.logs.join('\n')}`)
  assert.ok(run.logs.some((line: string) => /checkup 912: restarted on the new login in this check up; looked again, could not see it; no second restart$/.test(line)), run.logs.join('\n'))
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['usage_limit', 'free_limit', 'fixed'], ['daemon_down', 'restart_agent', 'not_fixed']])
  assert.equal(terminal.actions[1].detail, 'Not fixed yet: it was restarted on the new login just now, and one check up restarts an agent only once. Give it a few minutes; if it is still not right, tap Restart.')
  assert.match(terminal.message, /fixed 1, reported 0, not fixed yet 1 \(held: restarted_on_new_login\), failed 0$/)
  assert.equal(terminal.state, 'done')
  assertDtoShape(backend.progress('chk-1'))
})

test('restartlimit1: Claude Code\'s note comes up while the restart looks at the agent\'s processes: nothing is woken, no restart is asked for, the try is taken back, and the check up says the wait', async () => {
  let disk: MemoryFs | null = null
  let noted = false
  const watch = (fs: MemoryFs) => JSON.parse(fs.readFile(`${HOME}/.bgos-agent/watcher/limit-watch.json`) ?? '{"agents":{}}').agents?.['912'] ?? {}
  const { fs, run, backend, notice } = await limitSweep(
    {
      backend: checkupJob(),
      prepare: (made: MemoryFs) => void (disk = made),
      deps: {
        hasTmux: false,
        exec: async (file: string) => {
          // The first process listing after the try is on disk is the restart's own look at the agent.
          if (file === 'ps' && !noted && disk && watch(disk).limitRestart) {
            noted = true
            leftOutForNow(disk)
          }
          return { code: file === 'ps' ? 0 : 1, stdout: file === 'ps' ? `${PS_912}\n` : '', stderr: '', error: null, timedOut: false }
        },
      },
    },
    { enabled: false, agents: [] },
  )
  const terminal = terminalOf(backend)
  assert.equal(noted, true, 'the note came up after the try was written')
  assert.deepEqual(run.kills, [], 'the session is not woken for a restart that is not made')
  assert.equal(restartRequested(fs), false, run.logs.join('\n'))
  assert.equal(watch(fs).limitRestart, undefined, 'the try is taken back')
  assert.equal(notice, null, 'no "Tap Restart now"')
  assert.deepEqual(terminal.actions.map((a: any) => [a.did, a.outcome]), [['free_limit', 'not_fixed']])
  assert.equal(terminal.actions[0].detail, 'Not fixed yet: after a slow start, Claude Code leaves HOAI out for about 14 more minutes, so a restart now would not help. If it is still stopped after that, tap Restart.')
  assert.match(terminal.message, /not fixed yet 1 \(held: plugin_skipped\), failed 0$/)
  assert.equal(terminal.state, 'done')
  assert.equal(terminal.steps.some((s: any) => s.state === 'failed'), false)
  assert.notEqual(keepAliveRecord(fs)?.reason, 'limit_restart')
})

test('restartlimit1: the login changes while the restart looks at the agent\'s processes: nothing is woken, no restart is asked for, and the try is taken back', async () => {
  let disk: MemoryFs | null = null
  let switched = false
  const watch = (fs: MemoryFs) => JSON.parse(fs.readFile(`${HOME}/.bgos-agent/watcher/limit-watch.json`) ?? '{"agents":{}}').agents?.['912'] ?? {}
  const signIn = (fs: MemoryFs, id: string) => {
    for (const folder of [HOME, CONFIG]) fs.writeFile(`${folder}/.claude.json`, JSON.stringify({ oauthAccount: { accountUuid: id, emailAddress: `${id}@seats.example.test`, organizationUuid: 'synthetic-org' } }))
  }
  const { fs, run, backend, notice } = await limitSweep(
    {
      backend: checkupJob(),
      prepare: (made: MemoryFs) => signIn((disk = made), 'synthetic-b'),
      deps: {
        hasTmux: false,
        exec: async (file: string) => {
          // The first process listing after the try is on disk is the restart's own look at the agent.
          if (file === 'ps' && !switched && disk && watch(disk).limitRestart) {
            switched = true
            signIn(disk, 'synthetic-c')
          }
          return { code: file === 'ps' ? 0 : 1, stdout: file === 'ps' ? `${PS_912}\n` : '', stderr: '', error: null, timedOut: false }
        },
      },
    },
    { enabled: false, agents: [] },
  )
  const terminal = terminalOf(backend)
  assert.equal(switched, true, 'the login changed after the try was written')
  assert.deepEqual(run.kills, [], 'the session is not woken for a restart that is not made')
  assert.equal(restartRequested(fs), false, run.logs.join('\n'))
  assert.equal(watch(fs).limitRestart, undefined, 'the try is taken back')
  assert.equal(notice, null, 'no "Tap Restart now"')
  assert.deepEqual(terminal.actions.map((a: any) => [a.did, a.outcome]), [['free_limit', 'not_fixed']])
  assert.match(terminal.actions[0].detail, /The Claude login changed again just now, so it was not restarted yet\./)
  assert.notEqual(keepAliveRecord(fs)?.reason, 'limit_restart')
})

test('restartlimit1: the same limit answers a check up\'s Enter with too little time left for a restart: the login proof is kept, the check up says so, and the sweep\'s next look restarts the agent', async () => {
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState() })
  const reset = T0 + 3 * 24 * 60 * MIN
  writeTranscript(fs, [assistantTurn(T0 - 40 * MIN), limitEnvelope(T0 - 30 * MIN, reset)], T0 - 30 * MIN)
  seenAtLimit(fs, T0 - 30 * MIN, ACCOUNT_A)
  const fake = limitExec(PS_912)
  const clock = fakeClock()
  let refused = false
  // The old session answers the Enter 45 s into the check up, with the same limit: 30 s of its 75 are left, less 3 for the report.
  clock.onSleep((_ms, nowMs) => {
    if (!refused && fake.state.entered === 1 && nowMs >= T0 + 45_000) {
      refused = true
      fs.writeFile(TRANSCRIPT, `${fs.readFile(TRANSCRIPT)}${limitEnvelope(nowMs, reset)}\n`)
      fs.touch(TRANSCRIPT, nowMs)
    }
  })
  const backend = fakeBackend(checkupJob())
  const run = rig(fs, backend, clock, PS_912, { alive: [3000, 5912, 4912], exec: fake.exec })
  await runWatcher(run.deps as any)
  const watch = () => JSON.parse(fs.readFile(`${HOME}/.bgos-agent/watcher/limit-watch.json`)!).agents['912']
  const terminal = terminalOf(backend)
  assert.equal(fake.state.entered, 1)
  assert.deepEqual(terminal.actions.map((a: any) => [a.did, a.outcome]), [['free_limit', 'not_fixed']], run.logs.join('\n'))
  assert.equal(terminal.actions[0].detail, 'Not fixed yet: The Helper pressed Enter once. Claude still showed the limit. This check up had no time left to restart it on the new login. Tap Restart, or wait a few minutes if the Helper keeps this agent running: it then restarts it by itself.')
  assert.match(terminal.message, /not fixed yet 1 \(held: pass_deadline\), failed 0$/)
  assert.equal(terminal.state, 'done')
  assert.equal(watch().loginProofOff, undefined, 'the login proof is not written off')
  assert.equal(restartRequested(fs), false)
  assert.equal(fs.readFile(`${STATE_DIR}/limit-notice.json`), null, 'the owner is not told that only the reset counts now')
  // The sweep's look six minutes later, the session quiet since that refusal.
  const later = fakeClock(T0 + 6 * MIN)
  const live = liveSet(fs, later, { launcherEndsClaude: true })
  daemonAnswersProbe(fs, later)
  const next = rig(fs, fakeBackend({}), later, PS_912, { pidAlive: (pid: number) => live.has(pid), exec: fake.exec, keepAliveSweep: async () => ({ enabled: true, agents: [{ id: '912' }] }) })
  await runWatcher(next.deps as any)
  assert.equal(restartRequested(fs), true, next.logs.join('\n'))
  assert.equal(fake.state.entered, 1, 'one Enter in all')
  assert.equal(JSON.parse(fs.readFile(`${STATE_DIR}/limit-notice.json`) ?? 'null')?.outcome, 'restarted')
})

test('restartlimit1: the restart on the new login is made and the agent does not answer in time: its connector is not called fixed on a look alone, and no second restart is made', async () => {
  const { backend, run, taken } = limitedAndDeaf({ silent: true })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.equal(taken.length, 1, `the launcher was asked to restart once, at ${taken.join(', ')} ms: ${run.logs.join('\n')}`)
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['usage_limit', 'free_limit', 'not_fixed'], ['daemon_down', 'restart_agent', 'not_fixed']])
  assert.equal(terminal.actions[0].detail, 'Restarted it on the new login, but it has not answered yet. Tap Restart now if it stays quiet.')
  assert.equal(terminal.actions[1].detail, 'Not fixed yet: it was restarted on the new login just now, and one check up restarts an agent only once. Give it a few minutes; if it is still not right, tap Restart.')
  assert.ok(run.logs.some((line: string) => /checkup 912: restarted on the new login in this check up; looked again, it is up, no longer found: none; no second restart$/.test(line)), run.logs.join('\n'))
  assertDtoShape(backend.progress('chk-1'))
})

test('restartlimit1: Claude Code\'s note comes up at the moment the session is woken for the restart: the agent\'s restart authority refuses, no restart is asked for, the try is taken back, and the check up says the wait', async () => {
  let disk: MemoryFs | null = null
  const kills: Array<[number, string]> = []
  const watch = (fs: MemoryFs) => JSON.parse(fs.readFile(`${HOME}/.bgos-agent/watcher/limit-watch.json`) ?? '{"agents":{}}').agents?.['912'] ?? {}
  const { fs, backend, notice } = await limitSweep(
    {
      backend: checkupJob(),
      prepare: (made: MemoryFs) => void (disk = made),
      deps: {
        hasTmux: false,
        kill: (pid: number, signal: string) => {
          kills.push([pid, signal])
          leftOutForNow(disk!)
        },
      },
    },
    { enabled: false, agents: [] },
  )
  const terminal = terminalOf(backend)
  assert.deepEqual(kills, [[5912, 'SIGCONT']], 'woken while nothing was in the way yet')
  assert.equal(restartRequested(fs), false)
  assert.equal(watch(fs).limitRestart, undefined, 'the try is taken back')
  assert.equal(notice, null, 'no "Tap Restart now"')
  assert.deepEqual(terminal.actions.map((a: any) => [a.did, a.outcome]), [['free_limit', 'not_fixed']])
  assert.equal(terminal.actions[0].detail, 'Not fixed yet: after a slow start, Claude Code leaves HOAI out for about 14 more minutes, so a restart now would not help. If it is still stopped after that, tap Restart.')
  assert.match(terminal.message, /not fixed yet 1 \(held: plugin_skipped\), failed 0$/)
  assert.equal(terminal.state, 'done')
})

test('restartlimit1: the restart on the new login is proved by an answer in the transcript, and no connector of the new session is seen: the connector is not called fixed', async () => {
  const { backend, run, taken } = limitedAndDeaf({ turnOnly: true })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.equal(taken.length, 1, `the launcher was asked to restart once, at ${taken.join(', ')} ms: ${run.logs.join('\n')}`)
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['usage_limit', 'free_limit', 'fixed'], ['daemon_down', 'restart_agent', 'not_fixed']], run.logs.join('\n'))
  assert.ok(run.logs.some((line: string) => /checkup 912: restarted on the new login in this check up; looked again, its connector is not seen, no longer found: none; no second restart$/.test(line)), run.logs.join('\n'))
  assert.equal(terminal.actions[1].detail, 'Not fixed yet: it was restarted on the new login just now, and one check up restarts an agent only once. Give it a few minutes; if it is still not right, tap Restart.')
  assert.match(terminal.message, /fixed 1, reported 0, not fixed yet 1 \(held: restarted_on_new_login\), failed 0$/)
  assertDtoShape(backend.progress('chk-1'))
})

test('restartlimit1: the old session\'s connector had stopped beating and outlives the restart, and the new session answers with no connector of its own: a connector that is the old one is not proof, so the cause is not called fixed', async () => {
  const { backend, run, taken } = limitedAndDeaf({ oldConnectorStays: true })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.equal(taken.length, 1, `the launcher was asked to restart once, at ${taken.join(', ')} ms: ${run.logs.join('\n')}`)
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['usage_limit', 'free_limit', 'fixed'], ['daemon_down', 'restart_agent', 'not_fixed']], run.logs.join('\n'))
  assert.ok(run.logs.some((line: string) => / findings=C3:beacon_stale,C9:usage_limit /.test(line)), 'the connector ran, with a beacon that had stopped')
  assert.ok(run.logs.some((line: string) => /checkup 912: restarted on the new login in this check up; looked again, its connector is not seen, no longer found: none; no second restart$/.test(line)), run.logs.join('\n'))
  assertDtoShape(backend.progress('chk-1'))
})

test('restartlimit1: a repair of the plugin lands in the same check up, after the restart on the new login: the connector that restart brought back is fixed, the repair still needs a restart, and none is made on top', async () => {
  const { backend, run, taken, ran } = limitedAndDeaf({ stuckUpdate: true })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.equal(taken.length, 1, `the launcher was asked to restart once, at ${taken.join(', ')} ms: ${run.logs.join('\n')}`)
  assert.deepEqual(ran, [['refresh_marketplace', 'snapshot', 'reinstall_plugin', 'verify_installed']], 'the repair ran, after that restart')
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [
    ['usage_limit', 'free_limit', 'fixed'],
    ['stuck_update', 'repair', 'fixed'],
    ['daemon_down', 'restart_agent', 'fixed'],
    ['stuck_update', 'restart_agent', 'not_fixed'],
  ], run.logs.join('\n'))
  assert.equal(terminal.actions[3].detail, 'Not fixed yet: it was restarted on the new login just now, and one check up restarts an agent only once. Give it a few minutes; if it is still not right, tap Restart.')
  assert.match(terminal.message, /fixed 3, reported 0, not fixed yet 1 \(held: restarted_on_new_login\), failed 0$/)
  assertDtoShape(backend.progress('chk-1'))
})

test('item 5: a restart nothing here can carry out leaves the session as it was and says so (never killed with nothing to start it)', async () => {
  // No launcher, no service, no recipe: the restart ladder has no authority for this agent.
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState() })
  fs.rm(`${STATE_DIR}/launch.json`)
  fs.rm(`${STATE_DIR}/supervisor.json`)
  const backend = fakeBackend(ownerRestartJob())
  const run = rig(fs, backend, fakeClock(), PS_912, { alive: [3000, 5912, 4912] })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend, 'rst-1')
  assert.equal(terminal.state, 'failed')
  assert.match(terminal.message, /^not back: the restart failed \(manual_restart_required/)
  assert.deepEqual(run.kills, [[5912, 'SIGCONT']], 'woken, never ended')
  assert.deepEqual(run.spawns, [])
  assertDtoShape(backend.progress('rst-1'))
})

test('review F1: an owed reply with no readable transcript or spool is never a wedge restart (scenario A, the real job)', async () => {
  // The daemon owes the owner since 25 min ago; the watcher finds no transcript and no hook spool.
  const fs = agentFs({
    [`${PLUGIN_STATE}/agent-state.json`]: agentState({ turnInFlight: true, pendingMessages: 1, lastActivityAt: new Date(T0 - 25 * MIN).toISOString(), ownerWaitingSince: new Date(T0 - 25 * MIN).toISOString() }),
  })
  const backend = fakeBackend(checkupJob())
  const run = rig(fs, backend, fakeClock(), PS_912, { alive: [3000, 5912, 4912] })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.equal(restartRequested(fs), false, 'a working turn is never restarted on missing evidence')
  assert.deepEqual(run.kills, [])
  assert.deepEqual(terminal.actions.map((a: any) => [a.did, a.outcome]), [['restart_agent', 'not_fixed']])
  assert.match(terminal.actions[0].detail, /^Not fixed yet \(turn_in_flight: /)
})

// -- REVIEW-0432 F2: the guards on SIGKILL and on a second start, pinned ------------------------------

test('review F2 (M8): SIGKILL only reaches the SAME claude: a reused pid or a changed command line is left alone', async () => {
  const old = { pid: 5912, command: `claude --resume ${SID}`, startedAtMs: T0 - 60 * MIN }
  const run = async (row: Record<string, unknown> | null) => {
    const kills: Array<[number, string]> = []
    const clock = fakeClock()
    const out = await endOldClaudes({
      claudes: [old],
      kill: (pid: number, signal: string) => void kills.push([pid, signal]),
      pidAlive: () => true,
      sleep: clock.sleep,
      now: clock.now,
      relist: async () => (row ? [row as any] : []),
      id: '912',
      platform: 'linux',
    })
    return { kills, out }
  }
  const reused = await run({ pid: 5912, command: old.command, startedAtMs: T0 })
  assert.deepEqual(reused.kills, [], 'a later start is another process on a reused pid')
  const changed = await run({ pid: 5912, command: '/usr/bin/vim notes.md', startedAtMs: old.startedAtMs })
  assert.deepEqual(changed.kills, [], 'another program on that pid')
  assert.deepEqual((await run(null)).kills, [], 'gone from the listing')
  const same = await run({ ...old })
  assert.deepEqual(same.kills, [[5912, 'SIGCONT'], [5912, 'SIGKILL']])
})

test('SIGKILL needs both start times: a command line match alone (a relaunch on the old pid whose start cannot be read) is never killed', async () => {
  const old = { pid: 5912, command: `claude --resume ${SID}`, startedAtMs: T0 - 60 * MIN }
  const run = async (was: typeof old | { pid: number, command: string, startedAtMs: null }, now: Record<string, unknown>) => {
    const kills: Array<[number, string]> = []
    const clock = fakeClock()
    await endOldClaudes({ claudes: [was as any], kill: (pid: number, signal: string) => void kills.push([pid, signal]), pidAlive: () => true, sleep: clock.sleep, now: clock.now, relist: async () => [now as any], id: '912', platform: 'linux' })
    return kills
  }
  assert.deepEqual(await run(old, { pid: 5912, command: old.command, startedAtMs: null }), [], 'the fresh listing cannot read its start')
  assert.deepEqual(await run({ ...old, startedAtMs: null }, { ...old }), [], 'the check up could not read it')
  assert.deepEqual(await run({ ...old, startedAtMs: null }, { pid: 5912, command: old.command }), [], 'neither')
})

test('review F2 (M10): a claude tied to the folder only by a cwd lookup (a person\'s own session) is never signalled', async () => {
  // A hand-run `claude` in the agent's folder, no pin on its command line, no state naming it. An
  // owner message 40 min ago is unanswered, so the check up restarts the agent; it must not touch 6100.
  const fs = agentFs()
  writeTranscript(fs, [assistantTurn(T0 - 45 * MIN), ownerMessage(T0 - 40 * MIN)], T0 - 40 * MIN)
  const ps = [psLine(1, 0, '/sbin/init'), psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`), psLine(6100, 900, 'claude')].join('\n')
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  const run = rig(fs, backend, clock, ps, {
    alive: [3000, 6100],
    exec: async (file: string, args: string[]) => {
      if (file === 'ps') return { code: 0, stdout: `${ps}\n`, stderr: '', error: null, timedOut: false }
      if (file === 'readlink' && args[0] === '/proc/6100/cwd') return { code: 0, stdout: `${AVA}\n`, stderr: '', error: null, timedOut: false }
      return { code: 1, stdout: '', stderr: '', error: null, timedOut: false }
    },
  })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.deepEqual(terminal.findings.map((f: any) => f.cause), ['daemon_down', 'wedged_session'], JSON.stringify(terminal.findings))
  assert.equal(restartRequested(fs), true, 'the agent itself is restarted through its launcher')
  assert.deepEqual(run.kills, [], 'the cwd-only claude is never woken or killed')
})

/** Owner Restart where claude ends at its SIGKILL, the launcher stands down, and `after` says what is left. */
async function ownerRestartWhenLeft(after: { daemonLives: boolean; psReadable: boolean }) {
  const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState({ turnInFlight: true }) })
  writeTranscript(fs, [assistantTurn(T0 - 30 * MIN)], T0 - 30 * MIN)
  const clock = fakeClock()
  const live = new Set([4242, 3000, 5912, 4912])
  let ps = PS_912
  let psOk = true
  const backend = fakeBackend(ownerRestartJob())
  const run = rig(fs, backend, clock, ps, {
    pidAlive: (pid: number) => live.has(pid),
    exec: async (file: string) => {
      if (file === 'ps') return psOk ? { code: 0, stdout: `${ps}\n`, stderr: '', error: null, timedOut: false } : { code: 1, stdout: '', stderr: 'ps: busy', error: null, timedOut: false }
      return { code: 1, stdout: '', stderr: '', error: null, timedOut: false }
    },
    kill: (pid: number, signal: string) => {
      run.kills.push([pid, signal])
      if (signal === 'SIGKILL' && pid === 5912) {
        for (const gone of [5912, 3000, 4242]) live.delete(gone)
        fs.rm(`${STATE_DIR}/restart-requested.json`)
        if (after.daemonLives) {
          // The daemon outlived its claude (orphaned under init) and keeps its fresh state.
          ps = [psLine(1, 0, '/sbin/init'), psLine(4912, 1, `node ${ROOT}/server.ts`)].join('\n')
          clock.onSleep((_ms, nowMs) => fs.writeFile(`${PLUGIN_STATE}/agent-state.json`, agentState({ updatedAt: new Date(nowMs - 1_000).toISOString() })))
        } else {
          live.delete(4912)
          ps = psLine(1, 0, '/sbin/init')
        }
        if (!after.psReadable) psOk = false
      }
    },
  })
  await runWatcher(run.deps as any)
  return { terminal: terminalOf(backend, 'rst-1'), run }
}

test('review F2 (M15): the owner Restart never starts a second session beside a live daemon', async () => {
  const { terminal, run } = await ownerRestartWhenLeft({ daemonLives: true, psReadable: true })
  assert.equal(terminal.state, 'failed')
  assert.match(terminal.message, /^not back: /)
  assert.deepEqual(run.spawns, [], 'no start beside the live daemon')
})

test('review F2 (M15): the owner Restart never starts a session on a process table it could not read', async () => {
  const { terminal, run } = await ownerRestartWhenLeft({ daemonLives: false, psReadable: false })
  assert.equal(terminal.state, 'failed')
  assert.deepEqual(run.spawns, [], 'unknown is not down')
})

test('review F2 (M18/M19): ownerWaitingSince from a stale state is no delivery', async () => {
  // The state is 10 minutes old (its daemon gone): what it said it owed proves nothing now.
  const fs = agentFs({
    [`${PLUGIN_STATE}/agent-state.json`]: agentState({ pendingMessages: 1, updatedAt: new Date(T0 - 10 * MIN).toISOString(), ownerWaitingSince: new Date(T0 - 15 * MIN).toISOString() }),
  })
  writeTranscript(fs, [assistantTurn(T0 - 20 * MIN)], T0 - 20 * MIN)
  const backend = fakeBackend(checkupJob())
  const run = rig(fs, backend, fakeClock(), PS_912, { alive: [3000, 5912] })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.equal(terminal.findings.some((f: any) => f.cause === 'wedged_session'), false, JSON.stringify(terminal.findings))
})

test('review F2 (M20): a fix held by the pass deadline is "Not fixed yet", never a skipped step', async () => {
  const fs = runCFs()
  const backend = fakeBackend(checkupJob())
  const run = rig(fs, backend, fakeClock(), PS_912, { alive: [3000, 5912, 4912], checkupDeadlineMs: 10_000 })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['wedged_session', 'restart_agent', 'not_fixed']])
  assert.match(terminal.actions[0].detail, /^Not fixed yet \(pass_deadline: /)
  assert.match(terminal.message, /not fixed yet 1 \(held: pass_deadline\)/)
  assert.equal(restartRequested(fs), false)
})

// -- deafwatch: a live claude whose channel never came up (mission 298 goal 21) -------------------

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** `ps -o lstart=` for an instant, in the local zone the listing parser reads it in. */
function lstartOf(ms: number) {
  const d = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${WEEKDAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2, ' ')} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())} ${d.getFullYear()}`
}
/** The launcher and the agent's claude on its pin, started at `startedAt`, with NO MCP server under it. */
const deafPs = (startedAt: number) =>
  [psLine(1, 0, '/sbin/init'), psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`, lstartOf(startedAt - 1_000)), psLine(5912, 3000, `claude --resume ${SID}`, lstartOf(startedAt))].join('\n')

test('deafwatch: a check up during a slow start (claude up 2 min, its MCP server not up yet) finds nothing and restarts nothing', async () => {
  const fs = agentFs()
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  const run = rig(fs, backend, clock, deafPs(T0 - 2 * MIN), { alive: [3000, 5912] })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.equal(terminal.state, 'done')
  assert.deepEqual(terminal.findings, [], 'a launch still coming up is not a dead connector')
  assert.equal(restartRequested(fs), false)
  assert.equal(keepAliveRecord(fs), null, 'no restart spent')
})

test('deafwatch (Ares): past the grace with bin/bgos-launch.mjs removed, the check up names the missing file, restarts once, and reports not fixed while it stays deaf', async () => {
  const fs = agentFs()
  fs.rm(`${ROOT}/bin/bgos-launch.mjs`)
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  const run = rig(fs, backend, clock, deafPs(T0 - 11 * 60 * MIN), { alive: [3000, 5912] })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.deepEqual(terminal.findings.map((f: any) => [f.cause, f.status, f.detail]), [['daemon_down', 'FAIL', 'claude is running and no daemon is; missing bin/bgos-launch.mjs']])
  assert.equal(restartRequested(fs), true, 'restarted through the live launcher')
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['daemon_down', 'restart_agent', 'not_fixed']])
  assert.match(terminal.actions[0].detail, /did not answer: agent_deaf_after_restart/)
  assert.equal(terminal.state, 'failed')
  assert.equal(keepAliveRecord(fs).state, 'failed')
  assertDtoShape(backend.progress('chk-1'))
  assertNoSecrets(backend.calls.map((c) => JSON.stringify(c.body ?? {})), 'request body')
})

test('deafwatch (Ares 17:29Z): a daemon down past the grace is restarted though the session was active a minute ago (never "not fixed yet: recent_activity")', async () => {
  const fs = agentFs()
  // The session touched its transcript a minute ago; its channel has been down since it started 20 min ago.
  writeTranscript(fs, [assistantTurn(T0 - 1 * MIN)], T0 - 1 * MIN)
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  daemonAnswersProbe(fs, clock)
  const run = rig(fs, backend, clock, deafPs(T0 - 20 * MIN), { alive: [3000, 5912] })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.deepEqual(terminal.findings.map((f: any) => f.cause), ['daemon_down'])
  assert.equal(restartRequested(fs), true, 'restarted, not held')
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['daemon_down', 'restart_agent', 'fixed']])
  assert.ok(!terminal.actions.some((a: any) => /recent_activity/.test(a.detail)), JSON.stringify(terminal.actions))
  assert.equal(terminal.state, 'done')
})

test('deafwatch review F2 (red on 3b55728): hoai wrote claude-login-expired under THIS claude: the check up names the login and restarts nothing', async () => {
  const fs = agentFs()
  writeTranscript(fs, [assistantTurn(T0 - 1 * MIN)], T0 - 1 * MIN)
  // bin/hoai-core.mjs, 3 min into the claude that started 20 min ago: no heartbeat, the shared login failed, no relaunch.
  fs.writeFile(`${STATE_DIR}/launch-status`, '2026-10-06T18:43:00.000Z outcome=claude-login-expired waited=180s\n')
  fs.touch(`${STATE_DIR}/launch-status`, T0 - 17 * MIN)
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  daemonAnswersProbe(fs, clock)
  const run = rig(fs, backend, clock, deafPs(T0 - 20 * MIN), { alive: [3000, 5912] })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.ok(terminal.findings.some((f: any) => f.cause === 'login_expired'), JSON.stringify(terminal.findings))
  assert.equal(restartRequested(fs), false, 'a restart meets the same login')
  assert.ok(!terminal.actions.some((a: any) => a.did === 'restart_agent' && a.outcome === 'fixed'), JSON.stringify(terminal.actions))
})

test('deafwatch: a claude only a cwd lookup finds still gives its start time, so a deaf channel past the grace is restarted (Windows hand relaunch)', async () => {
  const fs = agentFs()
  writeTranscript(fs, [assistantTurn(T0 - 1 * MIN)], T0 - 1 * MIN)
  const backend = fakeBackend(checkupJob())
  const clock = fakeClock()
  daemonAnswersProbe(fs, clock)
  // A plain `claude` (no pin on its command line) in the agent's folder, under the live launcher.
  const ps = [psLine(1, 0, '/sbin/init'), psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`, lstartOf(T0 - 21 * MIN)), psLine(5912, 3000, 'claude', lstartOf(T0 - 20 * MIN))].join('\n')
  const run = rig(fs, backend, clock, ps, {
    alive: [3000, 5912],
    exec: async (file: string, args: string[]) => {
      if (file === 'ps') return { code: 0, stdout: `${ps}\n`, stderr: '', error: null, timedOut: false }
      if (file === 'readlink' && args[0] === '/proc/5912/cwd') return { code: 0, stdout: `${AVA}\n`, stderr: '', error: null, timedOut: false }
      return { code: 1, stdout: '', stderr: '', error: null, timedOut: false }
    },
  })
  await runWatcher(run.deps as any)
  const terminal = terminalOf(backend)
  assert.deepEqual(terminal.findings.map((f: any) => f.cause), ['daemon_down'])
  assert.deepEqual(terminal.actions.map((a: any) => [a.cause, a.did, a.outcome]), [['daemon_down', 'restart_agent', 'fixed']])
})

for (const [platform, scenario, interactive] of [
  ['win32', 'a proven Windows console', false],
  ['win32', 'an interactive Windows console', true],
  ['linux', 'a failed pane read', false],
] as const) {
  test('account checkup protects a wedged session on ' + scenario, async () => {
    const fs = agentFs({ [PLUGIN_STATE + '/agent-state.json']: agentState() })
    writeTranscript(fs, [assistantTurn(T0 - 20 * MIN), ownerMessage(T0 - 15 * MIN)], T0 - 15 * MIN)
    const backend = fakeBackend(checkupJob())
    const ps = [psLine(5912, 4242, 'claude --resume ' + SID), psLine(4912, 5912, 'node ' + ROOT + '/server.ts')].join('\n')
    const watches: string[][] = []
    const win = platform === 'win32'
    if (!win) fs.writeFile(STATE_DIR + '/account-stop.json', JSON.stringify({
      schemaVersion: 1, key: 'a'.repeat(32), login: 'login:' + 'b'.repeat(32), claudePid: 5912,
    }))
    const launcher = '"C:\\node.exe" "C:\\p\\bin\\hoai-core.mjs"' + (interactive ? '' : ' --keep-alive')
    const start = T0 - 60 * MIN
    fs.writeFile(STATE_DIR + '/supervisor.json', supervisorFileBody(4242, new Date(start).toISOString()))
    const run = rig(fs, backend, fakeClock(), ps, {
      platform, alive: [4912, 5912], ...(win && {
        env: { USER, SystemRoot: 'C:\\Windows' }, limitHelperDir: 'C:\\hoai\\bin', uid: null,
        execSync: () => ({ code: 0, stdout: JSON.stringify({ ProcessId: 4242, CommandLine: launcher, StartedAtMs: start - 2000 }) }),
        exec: winExecOf(winListing([
          [4242, 1, start, launcher], [5912, 4242, start + 1000, 'claude.exe --resume ' + SID],
          [4912, 5912, start + 2000, 'bun C:\\x\\server.ts'],
        ])),
        spawnImpl: (_file: string, args: string[]) => {
          watches.push(args)
          const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: () => true })
          const text = accountScreen({ marker: '>' })
          const hash = createHash('sha256').update(text).digest('hex')
          setImmediate(() => child.stdout.emit('data', Buffer.from('HOAI-CLAUDE 133790000000007001\r\nHOAI-SCREEN ' + hash + ' ' + Buffer.from(text).toString('base64') + '\r\n')))
          return child
        },
      }),
    })
    await runWatcher(run.deps as any)
    const terminal = terminalOf(backend)
    assert.deepEqual(terminal.findings.map((f: any) => f.cause), ['account_screen'])
    assert.deepEqual(terminal.actions.map((a: any) => a.did), ['report'])
    assert.equal(restartRequested(fs), false)
    assert.deepEqual(run.kills, [])
    if (win) {
      assert.equal(watches.length, 1)
      assert.ok(watches[0]!.includes('watch') && watches[0]!.includes('5912'))
      const stop = JSON.parse(fs.readFile(STATE_DIR + '/account-stop.json')!)
      assert.equal(stop.actionable, !interactive)
    }
  })
}

for (const [name, frame] of [
  ['wrapped menu', accountScreen().replace('to another', 'to\nanother')],
  ['wrapped confirmation', confirmScreen().replace('session to', 'session\nto')],
  ['partial heading', 'This session belongs to'],
  ['cropped confirmation', '❯ Continue\n  Go Back\n  enter to confirm · esc to cancel'],
] as const) {
  test('a stalled message under a ' + name + ' is report only', async () => {
    const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState() })
    writeTranscript(fs, [assistantTurn(T0 - 20 * MIN), ownerMessage(T0 - 15 * MIN)], T0 - 15 * MIN)
    const beacon = PLUGIN_STATE + '/channel-beacon.json'
    fs.writeFile(beacon, '{}')
    fs.touch(beacon, T0 - 5000)
    const ps = [psLine(3000, 4242, 'node ' + ROOT + '/bin/hoai-core.mjs'), psLine(5912, 3000, 'claude --resume ' + SID), psLine(4912, 5912, 'node ' + ROOT + '/server.ts')].join('\n')
    const backend = fakeBackend(checkupJob())
    const clock = fakeClock()
    daemonAnswersProbe(fs, clock)
    const run = rig(fs, backend, clock, ps, { alive: [3000, 5912, 4912] })
    const exec = run.deps.exec
    run.deps.exec = async (file, args) => {
      if (file !== 'tmux') return exec(file, args)
      assert.ok(args.includes('capture-pane'))
      return { code: 0, stdout: CHAT + '\n' + frame, stderr: '', error: null, timedOut: false }
    }
    await runWatcher(run.deps as any)
    const terminal = terminalOf(backend)
    assert.deepEqual(terminal.findings.map((f: any) => f.cause), ['account_screen'])
    assert.deepEqual(terminal.actions.map((a: any) => a.did), ['report'])
    assert.equal(restartRequested(fs), false)
    assert.deepEqual(run.kills, [])
    assert.doesNotMatch(JSON.stringify([terminal, run.logs]), /@|Next step, yours/)
  })
}

// Checker round 10: a session that is up again is left alone; a refusal at the wake costs nothing.

test('round 11: the owner\'s Restart brought the agent back after the same limit answered an Enter: the sweep leaves the new session alone, ten seconds later and four minutes later', async () => {
  const limitWatch = (fs: MemoryFs) => JSON.parse(fs.readFile(`${HOME}/.bgos-agent/watcher/limit-watch.json`)!).agents['912']
  for (const situation of ['ten seconds later', 'four minutes later', 'nobody restarted it'] as const) {
    const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState() })
    const reset = T0 + 3 * 24 * 60 * MIN
    writeTranscript(fs, [assistantTurn(T0 - 40 * MIN), limitEnvelope(T0 - 30 * MIN, reset)], T0 - 30 * MIN)
    seenAtLimit(fs, T0 - 30 * MIN, ACCOUNT_A)
    leftOutForNow(fs)
    // A check up presses the one Enter, the same limit answers it, and Claude Code's note holds the restart.
    const fake = limitExec(PS_912)
    const clock = fakeClock()
    let answered = false
    clock.onSleep((_ms, nowMs) => {
      if (answered || !fake.state.entered) return
      answered = true
      fs.writeFile(TRANSCRIPT, `${fs.readFile(TRANSCRIPT)!}${limitEnvelope(nowMs, reset)}\n`)
      fs.touch(TRANSCRIPT, nowMs)
    })
    const backend = fakeBackend(checkupJob())
    await runWatcher(rig(fs, backend, clock, PS_912, { alive: [3000, 5912, 4912], exec: fake.exec }).deps as any)
    assert.match(terminalOf(backend).actions[0].detail, /leaves HOAI out/, situation)
    assert.equal(restartRequested(fs), false, situation)

    // Sixteen minutes on the note is over, and the owner taps Restart: a new claude, with a connector that answers.
    const ownerAt = T0 + 16 * MIN
    const restarted = situation !== 'nobody restarted it'
    let ps = PS_912
    if (restarted) {
      const ownerClock = fakeClock(ownerAt)
      const ownerBackend = fakeBackend(ownerRestartJob())
      const live = liveSet(fs, ownerClock, { launcherEndsClaude: true })
      daemonAnswersProbe(fs, ownerClock)
      await runWatcher(rig(fs, ownerBackend, ownerClock, PS_912, { pidAlive: (pid: number) => live.has(pid) }).deps as any)
      assert.equal(terminalOf(ownerBackend, 'rst-1').state, 'done', `${situation}: ${terminalOf(ownerBackend, 'rst-1').message}`)
      assert.equal(restartRequested(fs), true, situation)
      assert.equal(keepAliveRecord(fs).reason, 'owner_restart', situation)
      // The launcher took the request and started them.
      fs.rm(`${STATE_DIR}/restart-requested.json`)
      fs.rm(`${STATE_DIR}/probe-requested.json`)
      ps = [psLine(1, 0, '/sbin/init'), psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`), psLine(5913, 3000, `claude --resume ${SID}`, lstartOf(ownerAt)), psLine(4913, 5913, `node ${ROOT}/server.ts`, lstartOf(ownerAt))].join('\n')
    }
    const before = JSON.stringify({ ...limitWatch(fs), restartedSince: undefined })

    // The sweep's next look. The new session is idle: its transcript still ends in that refusal.
    const sweepClock = fakeClock(ownerAt + (situation === 'ten seconds later' ? 10_000 : 4 * MIN))
    const claude = restarted ? 5913 : 5912
    fs.writeFile(`${PLUGIN_STATE}/agent-state.json`, agentState({ pid: claude - 1000, claudePid: claude, updatedAt: new Date(sweepClock.now()).toISOString(), turnInFlight: false }))
    const live = new Set([4242, 3000, claude, claude - 1000])
    sweepClock.onSleep(() => {
      if (!restartRequested(fs)) return
      live.delete(claude)
      live.delete(claude - 1000)
    })
    daemonAnswersProbe(fs, sweepClock)
    const sweep = rig(fs, fakeBackend({}), sweepClock, ps, { pidAlive: (pid: number) => live.has(pid), exec: limitExec(ps).exec, keepAliveSweep: async () => ({ enabled: true, agents: [{ id: '912' }] }) })
    await runWatcher(sweep.deps as any)
    assert.equal(restartRequested(fs), !restarted, `${situation}:\n${sweep.logs.join('\n')}`)
    if (!restarted) continue
    assert.deepEqual(sweep.kills, [], `${situation}: nothing of the new session is signalled`)
    assert.equal(JSON.stringify({ ...limitWatch(fs), restartedSince: undefined }), before, `${situation}: no try spent, nothing written off`)
    assert.equal(fs.readFile(`${STATE_DIR}/limit-notice.json`) ?? null, null, `${situation}: the owner is told nothing`)
  }
})

test('round 11: Claude Code\'s note comes up as the agent is woken for its restart: nothing was restarted, so no try is spent and the check up names the wait, also when the agent\'s processes end at that moment', async () => {
  for (const exits of [false, true]) {
    const name = exits ? 'its processes end as the note comes up' : 'its processes stay up'
    const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState() })
    const clock = fakeClock()
    writeTranscript(fs, [assistantTurn(T0 - 60 * MIN), limitEnvelope(T0 - 50 * MIN, T0 + 5 * 24 * 60 * MIN)], T0 - 50 * MIN)
    seenAtLimit(fs, T0 - 50 * MIN, ACCOUNT_A)
    const backend = fakeBackend(checkupJob())
    const live = new Set([4242, 3000, 5912, 4912])
    let table = PS_912
    let cameUp = false
    // No tmux here, so no key: the limit step restarts the agent on the new login.
    const run = rig(fs, backend, clock, table, {
      pidAlive: (pid: number) => live.has(pid),
      hasTmux: false,
      kill: (_pid: number, signal: string) => {
        if (signal !== 'SIGCONT') return
        cameUp = true
        leftOutForNow(fs)
        if (!exits) return
        live.delete(5912)
        live.delete(4912)
        table = [psLine(1, 0, '/sbin/init'), psLine(3000, 4242, `node ${ROOT}/bin/hoai-core.mjs`)].join('\n')
      },
      exec: async (file: string) => ({ code: file === 'ps' ? 0 : 1, stdout: file === 'ps' ? `${table}\n` : '', stderr: '', error: null, timedOut: false }),
    })
    await runWatcher(run.deps as any)
    const terminal = terminalOf(backend)
    assert.ok(cameUp, name)
    assert.equal(restartRequested(fs), false, `${name}: nothing was handed to the launcher`)
    assert.equal(JSON.parse(fs.readFile(`${HOME}/.bgos-agent/watcher/limit-watch.json`)!).agents['912'].limitRestart, undefined, `${name}: none of the three tries is spent\n${run.logs.join('\n')}`)
    assert.notEqual(keepAliveRecord(fs)?.reason, 'limit_restart_not_back', `${name}: no restart is written down as one that did not come back`)
    assert.deepEqual(terminal.actions.map((a: any) => [a.did, a.outcome]), [['free_limit', 'not_fixed']], name)
    assert.match(terminal.actions[0].detail, /^Not fixed yet: after a slow start, Claude Code leaves HOAI out for about \d+ more minutes?, so a restart now would not help\. If it is still stopped after that, tap Restart\.$/, name)
    assert.match(terminal.message, /not fixed yet 1 \(held: plugin_skipped\), failed 0$/, name)
    assert.equal(terminal.steps.some((s: any) => s.state === 'failed'), false, `${name}: ${JSON.stringify(terminal.steps)}`)
  }
})

// -- round 16: the login is asked for at the very start, and at a second one (checker A on c5cbea7285) ---------------

test('round 16: a restart on the new login is asked for once more in the same step as each start: the owner goes back to the limited login, or signs out, at the wake or before the second start, and no session is started on it', async () => {
  const watched = (fs: MemoryFs) => JSON.parse(fs.readFile(`${HOME}/.bgos-agent/watcher/limit-watch.json`) ?? '{"agents":{}}').agents?.['912'] ?? {}
  // The first look at the processes, the wake (SIGCONT), and the start again of an agent whose first start could not be written.
  for (const change of ['none', 'at the look', 'at the wake', 'at the second start', 'signed out at the second start', 'none, and the first start fails'] as const) {
    let disk!: MemoryFs
    let who = 'b'
    let looks = 0
    let switched = false
    const starts: string[] = []
    const owed: unknown[] = []
    const again = change.includes('second start') || change.endsWith('fails')
    const signIn = (id: string) => {
      who = id
      const file = id === 'out' ? { numStartups: 2 } : { oauthAccount: { accountUuid: `synthetic-${id}`, emailAddress: `${id}@seats.example.test`, organizationUuid: FIXTURE_ORG, profileFetchedAt: T0 - (id === 'a' ? 100 : 25) * MIN } }
      for (const dir of [HOME, CONFIG]) disk.writeFile(`${dir}/.claude.json`, JSON.stringify(file))
    }
    const goBack = () => {
      if (switched || change.startsWith('none')) return
      switched = true
      signIn(change.startsWith('signed out') ? 'out' : 'a')
    }
    const { fs, backend } = await limitSweep({
      backend: checkupJob(),
      prepare: (made: MemoryFs) => {
        disk = made
        signIn('b')
        // The daemon's record of an earlier stop: it names no login for this one, and is what a restart owes the wake in.
        disk.writeFile(`${STATE_DIR}/limit-wake/limit-wake.json`, JSON.stringify({ login: `login:${'0'.repeat(32)}`, woke: null }))
        disk.touch(`${STATE_DIR}/limit-wake/limit-wake.json`, T0 - 90 * MIN)
        const write = disk.writeFile
        disk.writeFile = (path, text, ...rest) => {
          if (path.endsWith('/restart-requested.json')) {
            starts.push(who)
            owed.push(JSON.parse(disk.readFile(`${STATE_DIR}/limit-wake/limit-wake.json`)!).relaunched)
            if (starts.length === 1 && again) {
              disk.rm(`${PLUGIN_STATE}/agent-state.json`)
              throw new Error('busy')
            }
          }
          write(path, text, ...rest)
        }
      },
      deps: {
        hasTmux: false,
        pidAlive: (pid: number) => [4242, 3000].includes(pid) || (starts.length === 0 && [5912, 4912].includes(pid)),
        kill: (_pid: number, signal: string) => void (signal === 'SIGCONT' && change === 'at the wake' && goBack()),
        exec: async (file: string) => {
          const acting = file === 'ps' && watched(disk).limitRestart
          if (acting) looks++
          if (acting && change === 'at the look') goBack()
          const down = acting && looks >= 2 && again
          if (down) goBack()
          return { code: file === 'ps' ? 0 : 1, stdout: file === 'ps' ? `${down ? PS_912.split('\n').slice(0, 2).join('\n') : PS_912}\n` : '', stderr: '', error: null, timedOut: false }
        },
        readClaudeAccount: () => ({ ok: true, token: who === 'b' ? ACCOUNT_B : ACCOUNT_A, readAt: T0 }),
      },
    }, { enabled: false, agents: [] })
    const detail = terminalOf(backend).actions[0].detail
    assert.equal(switched, !change.startsWith('none'), change)
    assert.deepEqual(starts, change === 'none' || (again && switched) ? ['b'] : again ? ['b', 'b'] : [], `${change}: started only while the free login was signed in`)
    assert.ok(owed.every((one) => one === true), `${change}: a new session is owed the wake before it starts`)
    if (!switched) {
      assert.equal(watched(fs).limitRestart.tries, 1, change)
      continue
    }
    assert.deepEqual([watched(fs).limitRestart, restartRequested(fs)], [undefined, false], `${change}: no session was started, and its try is taken back`)
    assert.notEqual(keepAliveRecord(fs)?.reason, 'limit_restart_not_back', `${change}: nor is it written down as a restart that did not bring the agent back`)
    assert.match(detail, change.startsWith('signed out') ? /^\S.*Nobody is signed in to Claude/s : /the one signed in right now, so it was not restarted/, change)
    if (starts.length === 0) assert.equal(JSON.parse(fs.readFile(`${STATE_DIR}/limit-wake/limit-wake.json`)!).relaunched, undefined, `${change}: nobody was restarted, so no wake is owed`)
  }
})

test('round 17: what Fix says of a usage limit is plain: no name of a rule or of a reason from the code, whatever came out', () => {
  const at = T0
  const reasons = ['selection_elsewhere', 'selection_unreadable', 'no_safe_option', 'limit_line_far', 'below_footer', 'two_dialogs', 'row_unread', 'no_tmux', 'no_console', 'screen_unreadable', 'unsupported']
  const outs: any[] = [
    ...reasons.map((reason) => ({ outcome: 'cannot_press', reason })),
    ...['screen_changed', 'record_unsaved', 'helper_timed_out', 'inject_failed', 'no_tmux', 'no_console', 'screen_unreadable', 'something_new'].map((reason) => ({ outcome: 'not_pressed', reason })),
    ...['login_changed', 'reset_passed'].flatMap((how) => [{ outcome: 'freed', how, answeredAtMs: at, pressedAtMs: at }, { outcome: 'closed', how, pressedAtMs: at }, { outcome: 'restart_due', how, pressedAtMs: at }]),
    ...['its limit screen is not safe to press (selection_elsewhere)', 'no key can be pressed here (no_tmux)', 'its limit screen is not up (no_picker)'].flatMap((reason) => [{ outcome: 'restart_due', reason }, { outcome: 'restart_due', reason, starting: true }]),
    { outcome: 'waiting' }, { outcome: 'limited' }, { outcome: 'none' }, { outcome: 'no_picker', reason: 'no_limit_line' }, { outcome: 'something_new', reason: 'odd_code' },
  ]
  for (const out of outs) {
    const { detail } = freeLimitResult(out)
    assert.doesNotMatch(detail, /[a-z]_[a-z]|undefined|\((?:limited|none|unsupported)\)|: ?\.|\( ?\)/, JSON.stringify(out))
  }
  // And it says no more than is known: a menu that is not seen may be there all the same, a history that cannot be read says nothing
  // of a limit, an Enter may have been pressed before the files could not be read, and one that was tried may not have gone out.
  const says = (out: any) => freeLimitResult(out).detail
  for (const reason of ['no_limit_line', 'no_footer', 'no_picker', 'empty']) assert.equal(says({ outcome: 'no_picker', reason }), 'Nothing pressed: the Helper does not see the choices of its usage limit screen. Tap Restart now if it is still stopped.')
  assert.equal(says({ outcome: 'none' }), 'Nothing pressed: the Helper sees no usage limit that stops it right now.')
  assert.equal(says({ outcome: 'waiting' }), 'Nothing pressed: the Helper already tried Enter on its usage limit screen less than an hour ago, and it does that at most once an hour.')
  for (const why of ['history_unreadable', 'account_file_unreadable', 'the_same_login', 'login_moved', 'no_login_in_account_file', 'its_own_limit', 'maybe_its_own_limit', 'stop_login_not_kept']) for (const out of [{ outcome: 'limited', noLogin: why }, { outcome: 'restart_due', noLogin: why, pressedAtMs: at }]) assert.doesNotMatch(says(out), /did nothing|pressed nothing|[a-z]_[a-z]/, `${why}: ${says(out)}`)
  // Nobody can say which login was at its limit: the one signed in was read, and only its owner knows whether it is another one.
  assert.equal(says({ outcome: 'limited', noLogin: 'stop_login_not_kept' }), 'Not fixed yet: The Helper cannot tell which Claude login hit the limit, so it did not restart it. If another one is signed in now, tap Restart.')
  assert.equal(says({ outcome: 'limited', noLogin: 'stop_login_not_kept', ownLogin: true }), 'Not fixed yet: The Helper cannot tell which Claude login hit the limit, so it did not restart it. If another one is signed in for this agent now, tap Restart.')
  assert.equal(freeLimitResult({ outcome: 'cannot_press', reason: 'selection_elsewhere' }).detail, 'Could not press Enter here (another choice than Stop and wait for limit to reset is marked on its screen). Tap Restart now, or choose Stop and wait for limit to reset in its window.')
})

test('round 17: the owner goes back to the limited login, or signs out, while the wake is written down for the new session: nothing is started, at the first start and at the second one, no try is spent and no wake is owed', async () => {
  const watched = (fs: MemoryFs) => JSON.parse(fs.readFile(`${HOME}/.bgos-agent/watcher/limit-watch.json`) ?? '{"agents":{}}').agents?.['912'] ?? {}
  const wake = `${STATE_DIR}/limit-wake/limit-wake.json`
  for (const start of ['first', 'second'] as const) for (const to of ['the limited login', 'nobody', 'the same login'] as const) for (const before of [false, true]) {
    const name = `${to}, at the ${start} start${before ? ', and an earlier restart owes that wake already' : ''}`
    let disk!: MemoryFs
    let who = 'b'
    let owed = 0
    let down = false
    const starts: string[] = []
    const signIn = (id: string) => {
      who = id
      const file = id === 'out' ? { numStartups: 2 } : { oauthAccount: { accountUuid: `synthetic-${id}`, emailAddress: `${id}@seats.example.test`, organizationUuid: FIXTURE_ORG, profileFetchedAt: T0 - (id === 'a' ? 100 : 25) * MIN } }
      for (const dir of [HOME, CONFIG]) disk.writeFile(`${dir}/.claude.json`, JSON.stringify(file))
    }
    const { fs, backend } = await limitSweep({
      backend: checkupJob(),
      prepare: (made: MemoryFs) => {
        disk = made
        signIn('b')
        disk.writeFile(wake, JSON.stringify({ login: `login:${'0'.repeat(32)}`, woke: null, ...(before ? { relaunched: true } : {}) }))
        disk.touch(wake, T0 - 90 * MIN)
        const write = disk.writeFile
        disk.writeFile = (path, text, ...rest) => {
          if (path.endsWith('/restart-requested.json')) {
            starts.push(who)
            if (starts.length === 1 && start === 'second') {
              down = true
              disk.rm(`${PLUGIN_STATE}/agent-state.json`)
              throw new Error('busy')
            }
          }
          write(path, text, ...rest)
          if (path !== wake || JSON.parse(text).relaunched !== true || ++owed !== (start === 'first' ? 1 : 2)) return
          signIn(to === 'nobody' ? 'out' : to === 'the limited login' ? 'a' : 'b')
        }
      },
      deps: {
        hasTmux: false,
        pidAlive: (pid: number) => [4242, 3000].includes(pid) || (!down && starts.length === 0 && [5912, 4912].includes(pid)),
        kill: () => {},
        exec: async (file: string) => ({ code: file === 'ps' ? 0 : 1, stdout: file === 'ps' ? `${down ? PS_912.split('\n').slice(0, 2).join('\n') : PS_912}\n` : '', stderr: '', error: null, timedOut: false }),
        readClaudeAccount: () => ({ ok: true, token: who === 'b' ? ACCOUNT_B : ACCOUNT_A, readAt: T0 }),
      },
    }, { enabled: false, agents: [] })
    const same = to === 'the same login'
    assert.equal(owed, start === 'first' ? 1 : 2, `${name}: the wake was written down`)
    assert.deepEqual(starts, [...(start === 'second' ? ['b'] : []), ...(same ? ['b'] : [])], `${name}: never asked for on another login`)
    assert.deepEqual([watched(fs).limitRestart?.tries, restartRequested(fs)], same ? [1, true] : [undefined, false], name)
    if (same) continue
    assert.match(terminalOf(backend).actions[0].detail, to === 'nobody' ? /Nobody is signed in to Claude/ : /the one signed in right now, so it was not restarted/, name)
    // After a first start that may have gone wrong half way the new session is still owed its wake.
    if (start === 'first') assert.equal(JSON.parse(fs.readFile(wake)!).relaunched, before ? true : undefined, `${name}: nobody was restarted, so no wake is owed but the one from before`)
  }
})

test('round 16: the restart was handed over and the agent stayed down: it is started again only while the login it is for is signed in, and then its try counts', async () => {
  for (const by of ['its marker', 'a service that did not answer in time'] as const) for (const [login, why] of [['free', null], ['limited', 'the_same_login'], ['signed out', 'no_login_in_account_file']] as const) {
    const fs = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState() })
    const clock = fakeClock()
    const live = new Set([4242, 3000, 5912, 4912])
    let who = 'free'
    const starts: string[] = []
    const write = fs.writeFile
    fs.writeFile = (path, text, ...rest) => {
      if (path.endsWith('/restart-requested.json')) starts.push(who)
      write(path, text, ...rest)
    }
    /** The old session ended, and the new one did not come up. */
    const down = () => {
      live.delete(5912)
      live.delete(4912)
      fs.rm(`${PLUGIN_STATE}/agent-state.json`)
      who = login
    }
    clock.onSleep(() => void (starts.length > 0 && down()))
    const run = rig(fs, fakeBackend(), clock, PS_912, {
      pidAlive: (pid: number) => live.has(pid),
      exec: async (file: string, args: readonly string[]) => {
        const asked = file !== 'ps' && args.includes('restart')
        if (asked) {
          starts.push(who)
          down()
        }
        return { code: file === 'ps' ? 0 : asked ? null : 1, stdout: file === 'ps' ? `${starts.length > 0 ? PS_912.split('\n').slice(0, 2).join('\n') : PS_912}\n` : '', stderr: '', error: null, timedOut: asked }
      },
    })
    const ctx = { ...run.deps, log: () => {}, manifest: { pluginRoot: ROOT, version: '0.38.4', files: [] }, pluginRootOverride: ROOT } as any
    const listed = listAgents({ ...ctx, now: T0 } as any).find((one: any) => one.assistantId === '912')!
    const row = by === 'its marker' ? listed : { ...listed, supervisor: 'service', launcherLive: false, service: { kind: 'systemd', handle: 'bgos-agent-912', via: 'unit', file: null } }
    const out: any = await relaunchOnNewLogin(ctx, row, { loginMoved: () => (who === 'free' ? null : why) })
    assert.deepEqual(starts, login === 'free' ? ['free', 'free'] : ['free'], `${by}, ${login}`)
    // The first start went out, so nobody may take this try back (lib/watcher-limit.mjs reads `moved` as "nothing was started").
    assert.deepEqual([out.ok, out.moved], login === 'free' ? [true, undefined] : [false, undefined], `${by}, ${login}`)
  }
})

test('round 16: the Helper holds a stop past its reset, for the login signed in then was refused for longer: a check up hours later still finds the usage limit', async () => {
  for (const held of [true, false]) {
    const at = T0 - 40 * 60 * MIN
    const { backend } = await limitSweep({
      backend: checkupJob(),
      prepare: (fs: MemoryFs) => {
        writeTranscript(fs, [assistantTurn(at - 10 * MIN), limitEnvelope(at, T0 - 30 * 60 * MIN)], at)
        const path = `${HOME}/.bgos-agent/watcher/limit-watch.json`
        const watch = JSON.parse(fs.readFile(path)!)
        if (held) watch.agents['912'].limitHeld = { limitAt: new Date(at).toISOString(), until: new Date(T0 + 60 * MIN).toISOString() }
        fs.writeFile(path, JSON.stringify(watch))
      },
    }, { enabled: false, agents: [] })
    assert.equal(terminalOf(backend).findings.some((finding: any) => finding.cause === 'usage_limit'), held)
  }
})

test('a Restart that comes up on the account question says so: never "it answered", and it does not wait its whole time for an answer', async () => {
  const { terminal, took } = await limitedOwnerRestart(({ fs, nowMs, sinceMs, live }) => {
    if (sinceMs < 10_000) return
    live.add(4242).add(5999)
    fs.writeFile(`${HOME}/.bgos-agent/912/launch-status`, '2026-12-21 07:00:00 outcome=gate-refused:account answered=[] compact=on\n')
    fs.touch(`${HOME}/.bgos-agent/912/launch-status`, nowMs)
    fs.writeFile(`${PLUGIN_STATE}/agent-state.json`, agentState({ pid: 4242, claudePid: 5999, updatedAt: new Date(nowMs).toISOString() }))
  })
  assert.deepEqual([terminal.state, terminal.message], ['done', 'restarted 912 via marker; it is up, and asks you in its chat which Claude account to go on with'])
  assert.ok(took < 60_000, `took ${took} ms`)
})
