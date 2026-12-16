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
 * table and the restart budget) and only REPORTS C8 and C9; the wedge window for C5 is 10 minutes of
 * owner messages unanswered with no transcript activity.
 *
 * Run: npx tsx --test test/watcher-checkup.test.ts
 */

// First: any real process listing, signal or launch from the loop fails this file instead of
// acting on the computer it runs on (board row afa70b0c, test/watcher-real-os.guard.test.ts).
import './helpers/real-os-sentinel.ts'

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { REQUEST_TIMEOUT_MS, freeLimitResult, runWatcher } from '../lib/watcher-core.mjs'
import { checkupTarget, endOldClaudes, isOwnerChannelText, observeAgentForCheckup, parseTranscriptTail } from '../lib/watcher-checkup.mjs'
import { agentServiceNamesFor, buildLaunchRecipe, listAgents } from '../lib/agent-inventory.mjs'
import { agentTaskSpec } from '../lib/agent-task-win32.mjs'
import { bundleFingerprint } from '../lib/watcher-bundle.mjs'
import { CHANNEL_CORE_FILES, buildKeepAliveCache } from '../lib/keepalive-plan.mjs'
import { keepAliveCachePath } from '../lib/watcher-keepalive.mjs'
import { isOwnerRestartMarker, supervisorFileBody } from '../bin/hoai-core.mjs'
import { memoryFs, type MemoryFs } from './helpers/memory-fs.ts'
import { fakeAgentTasks } from './helpers/fake-agent-tasks.ts'
import { seatToken } from './helpers/claude-auth-status.ts'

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
      // The two nodes it can start on: the Helper's own, and the one its launch record names.
      '/usr/local/bin/node': 'x',
      '/usr/bin/node': 'x',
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
      fs.writeFile(`${PLUGIN_STATE}/channel-live.json`, JSON.stringify({ firstLiveAt: 'x', lastLiveAt: new Date(nowMs).toISOString(), bootedAt: new Date(nowMs).toISOString() }))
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
      if (args[2] === 'send-keys') {
        state.entered += 1
        return { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
      }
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
    if (verb === 'capture-pane') assert.deepEqual(args, ['-L', SOCKET, 'capture-pane', '-p', '-t', `=${SOCKET}:`])
    else assert.deepEqual(args, ['-L', SOCKET, 'send-keys', '-t', `=${SOCKET}:`, 'Enter'])
  }
  assert.equal(restartRequested(fs), false, 'a usage limit is never restarted')
  assert.deepEqual(run.spawns, [])
  assert.deepEqual(run.kills, [])
  assertDtoShape(backend.progress('chk-1'))
})

test('a usage limit with usage back but a corrupt Enter record: the checkup reads and presses nothing for the hour, and keeps the bad copy', async () => {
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
  assert.deepEqual(fake.tmux, [], 'the screen is not even read')
  assert.equal(fs.readFile(`${watchFile}.lost`), torn, 'the bad copy is kept for a person')
  assert.equal(restartRequested(fs), false)
  assertDtoShape(backend.progress('chk-1'))
})

test('a usage limit still in force: the checkup reports it and never reads or presses the screen', async () => {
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
  assert.deepEqual(fake.tmux, [], 'nothing read, nothing pressed')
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
        fs.writeFile(`${HOME}/.bgos-plugin-state/${id}/channel-live.json`, JSON.stringify({ firstLiveAt: 'x', lastLiveAt: new Date(nowMs).toISOString(), bootedAt: new Date(nowMs).toISOString() }))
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
  // The relaunched session answers the probe once the old claude is gone.
  clock.onSleep((_ms, nowMs) => {
    if (!live.has(5912) && fs.files.has(`${STATE_DIR}/probe-requested.json`)) {
      fs.writeFile(`${PLUGIN_STATE}/channel-live.json`, JSON.stringify({ firstLiveAt: 'x', lastLiveAt: new Date(nowMs).toISOString(), bootedAt: new Date(nowMs).toISOString() }))
    }
  })
  const run = rig(fs, backend, clock, PS_912, {
    pidAlive: (pid: number) => live.has(pid),
    kill: (pid: number, signal: string) => {
      run.kills.push([pid, signal])
      if (signal === 'SIGKILL') live.delete(pid)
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
      fs.writeFile(`${PLUGIN_STATE}/channel-live.json`, JSON.stringify({ firstLiveAt: 'x', lastLiveAt: new Date(nowMs).toISOString(), bootedAt: new Date(nowMs).toISOString() }))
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

// -- RESTARTFIX1: the Restart really restarts, and says when it could not ----------------------------
//
// Agent Cho, 15 Dec 2026. The plugin on disk was new, its launcher an old copy that no longer reads
// restart markers, and the old daemon stayed up. The same shape with real processes is in
// test/owner-restart.real.test.ts; here the variants, over a fake process table.

const OLD_ROOT = `${CONFIG}/plugins/cache/hoai/hoai/0.37.0`
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** `ps -o lstart=` of that instant, local time, to the second. */
function lstart(ms: number) {
  const d = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${DAYS[d.getDay()]} ${MONTH_NAMES[d.getMonth()]} ${d.getDate()} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())} ${d.getFullYear()}`
}
/** `ps -o etime=` of a process that has run that long. */
function etime(ms: number) {
  const s = Math.floor(ms / 1000)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${Math.floor(s / 86_400)}-${two(Math.floor(s / 3600) % 24)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`
}

/**
 * 912 under an old launcher (4242, started a day ago) that never reads a marker and brings its claude
 * back on the old plugin whenever it ends. `answers`: the old daemon answers the Helper's question.
 * `service`: ending the launcher makes the agent's own service start the current one by itself.
 * `installed`: its own service (a launchd job) or, with `windows`, its own task is installed, and:
 *   own         the computer reads it as this HOME's and it starts the agent (`serviceRoot`: from there)
 *   absent      only its file is left, as `hoai-agent stop` leaves it
 *   foreign     it belongs to another HOME
 *   unreadable  the computer does not say
 *   refuses     it reads as this HOME's, and then does not start
 *   miscounts   it starts the agent, and the command that asked it to still reports a failure
 *   disabled    (Windows) its owner switched the task off
 *   idle        it accepts the start, and nothing of the agent ever comes up
 *   crashes     it accepts the start, and what comes up has gone again 30 s later
 *   late        it starts the agent, which answers only 40 s after that
 *   hangs       the command that asks it to start never returns
 * `lastStart`: how that service's last start ended, as its run.sh notes it in launch-status.
 * `quits`: the launcher ends with its claude and starts nothing again, as `hoai` typed by hand does; the
 *   one that does bring it back is `hoai --keep-alive`. `stuck`: it never ends.
 * `reused`: once the old session has ended, another program holds the number of its daemon or launcher.
 * `spawnFails`: the start from the launch record cannot be made.
 * `noDaemon`: the old claude has lost its connector, and its launcher takes the marker and does nothing.
 * `slow`: this computer takes 10 s to list its processes and 19 s to read a service back.
 * `child`: the old launcher is its own service's, so a Restart goes through that service, which ends the
 *   old session first; `stopMs` is how long that takes.
 * `gone`: the plugin (for its service, its task and its launch record alike) or every node is off the disk.
 */
function oldLauncherWorld(
  opts: {
    answers?: boolean
    recipe?: boolean
    service?: boolean
    comesBack?: boolean
    installed?: 'own' | 'absent' | 'foreign' | 'unreadable' | 'refuses' | 'miscounts' | 'disabled' | 'idle' | 'crashes' | 'late' | 'hangs'
    lastStart?: string
    spawnFails?: boolean
    noDaemon?: boolean
    slow?: boolean
    serviceRoot?: string
    windows?: boolean
    quits?: boolean
    stuck?: boolean
    reused?: 'daemon' | 'launcher'
    child?: boolean
    stopMs?: number
    gone?: 'plugin' | 'node'
  } = {},
) {
  const clock = fakeClock()
  const fs = agentFs({ [`${STATE_DIR}/supervisor.json`]: supervisorFileBody(4242, new Date(T0 - 23 * 60 * MIN).toISOString()) })
  if (opts.recipe === false) fs.rm(`${STATE_DIR}/launch.json`)
  if (opts.lastStart) fs.writeFile(`${STATE_DIR}/launch-status`, `2026-12-15 19:00:00 outcome=${opts.lastStart}\n`)
  const platform = opts.windows ? 'win32' : opts.installed ? 'darwin' : 'linux'
  const names = agentServiceNamesFor('912', HOME, platform)!.current
  const serviceCalls: string[] = []
  const tasks = fakeAgentTasks({ fs, fail: opts.installed === 'refuses' ? [{ match: 'schtasks.exe /Run', stderr: 'ERROR: Access is denied.' }] : opts.installed === 'unreadable' ? [{ match: '-Action probe' }] : [] })
  // What the service or task starts from, as the installer writes it: the node and the plugin.
  fs.writeFile(`${CONFIG}/plugins/installed_plugins.json`, JSON.stringify({ version: 2, plugins: { 'hoai@hoai': [{ scope: 'user', version: '0.38.4', installPath: ROOT }] } }))
  if (opts.installed && !opts.windows) {
    fs.writeFile(`${STATE_DIR}/run.sh`, `#!/usr/bin/env bash\nsd=${STATE_DIR}\nid=912\nnode_bin=/usr/bin/node\ntopology=marketplace\nplugin_key=hoai@hoai\nclone_root=''\nsock=x\n`)
    fs.writeFile(`${STATE_DIR}/supervisor-generation`, '2\n')
  }
  if (opts.gone === 'plugin') for (const path of [...fs.files.keys()].filter((p) => p.startsWith(`${ROOT}/`))) fs.rm(path)
  if (opts.gone === 'node') for (const path of ['/usr/local/bin/node', '/usr/bin/node']) fs.rm(path)
  if (opts.installed && opts.windows) {
    const vbs = `${STATE_DIR}/run-agent.vbs`
    fs.writeFile(vbs, agentTaskSpec({ assistantId: '912', home: HOME, nodePath: '/usr/bin/node', pluginRoot: ROOT, cwd: AVA }).files.find((f) => f.path.endsWith('run-agent.vbs'))!.content)
    if (opts.installed === 'foreign') tasks.seed.task(names.taskName, '/home/other/.bgos-agent/912/run-agent.vbs', { description: 'HOAI agent 912, installed from home=/home/other' })
    else if (opts.installed !== 'absent') tasks.seed.task(names.taskName, vbs, { description: `HOAI agent 912, installed from home=${HOME}`, disabled: opts.installed === 'disabled' })
  } else if (opts.installed) fs.writeFile(`${HOME}/Library/LaunchAgents/${names.launchdLabel}.plist`, '<plist/>')
  const startedByService = () => {
    if (opts.installed === 'idle') return
    const pid = next
    const at = clock.now()
    startLauncher(opts.serviceRoot ?? ROOT, opts.serviceRoot === OLD_ROOT ? '0.37.0' : '0.38.4', opts.installed !== 'late' && opts.installed !== 'crashes', at + 1_000)
    let done = false
    clock.onSleep((_ms, nowMs) => {
      if (done) return
      if (opts.installed === 'late' && nowMs >= at + 40_000) daemon!.answers = done = true
      if (opts.installed !== 'crashes' || nowMs < at + 30_000) return
      done = true
      endTree(pid)
      fs.rm(`${STATE_DIR}/supervisor.json`)
    })
  }
  const answer =(code: number, stdout = '', stderr = '') => ({ code, stdout, stderr, error: null, timedOut: false })
  /** What launchctl answers about the agent's own job; a `kickstart` of one that is loaded starts the agent. */
  const launchctl = (args: string[], timeoutMs = 0) => {
    const home = opts.installed === 'foreign' ? '/home/other' : HOME
    if (opts.installed === 'absent') return answer(113, '', 'Could not find service in domain for user gui: 501')
    if (args[0] === 'print') {
      if (opts.installed === 'unreadable') return answer(1, '', 'the domain does not answer')
      return answer(0, `x = {\n\tpath = ${home}/Library/LaunchAgents/${names.launchdLabel}.plist\n\targuments = {\n\t\t/bin/bash\n\t\t${home}/.bgos-agent/912/run.sh\n\t}\n\tenvironment = {\n\t\tHOME => ${home}\n\t}\n}\n`)
    }
    if (opts.installed === 'refuses') return answer(37, '', 'Operation already in progress')
    if (opts.installed === 'hangs') {
      clock.advance(timeoutMs)
      return { ...answer(0), code: null, timedOut: true }
    }
    if (opts.child && procs.has(4242)) {
      const stopMs = opts.stopMs ?? 1_000
      if (timeoutMs > 0 && stopMs > timeoutMs) {
        clock.advance(timeoutMs)
        return { ...answer(0), code: null, timedOut: true }
      }
      clock.advance(stopMs)
      endTree(4242)
      fs.rm(`${STATE_DIR}/supervisor.json`)
    }
    startedByService()
    return answer(opts.installed === 'miscounts' ? 1 : 0)
  }
  const winRows = (pids?: number[]) =>
    // Never an empty list: a computer always runs something of its own, and none at all reads as unreadable.
    JSON.stringify([...(pids ? [] : [[4, { ppid: 0, cmd: 'System', at: 0 }] as const]), ...procs].filter(([pid]) => !pids || pids.includes(pid)).map(([pid, p]) => ({ ProcessId: pid, ParentProcessId: p.ppid, CreationDate: p.at, StartedAtMs: p.at, CommandLine: p.cmd })))
  const procs = new Map<number, { ppid: number; cmd: string; at: number }>()
  let next = 7000
  let daemon: { pid: number; claudePid: number; version: string; answers: boolean } | null = null
  const startSession = (launcher: number, root: string, version: string, answers: boolean, at: number) => {
    const claude = next++
    const server = next++
    procs.set(claude, { ppid: launcher, cmd: `claude --resume ${SID}`, at })
    procs.set(server, { ppid: claude, cmd: `node ${root}/server.ts`, at })
    daemon = { pid: server, claudePid: claude, version, answers }
  }
  const startLauncher = (root: string, version: string, answers: boolean, at: number, pid = next++) => {
    procs.set(pid, { ppid: 1, cmd: `node ${root}/bin/hoai-core.mjs`, at })
    fs.writeFile(`${STATE_DIR}/supervisor.json`, supervisorFileBody(pid, new Date(at + 1_000).toISOString()))
    fs.rm(`${STATE_DIR}/restart-requested.json`)
    startSession(pid, root, version, answers, at)
  }
  startLauncher(OLD_ROOT, '0.37.0', opts.answers === true, T0 - 24 * 60 * MIN, 4242)
  if (opts.child) fs.writeFile(`${STATE_DIR}/supervisor.json`, JSON.stringify({ ...JSON.parse(fs.readFile(`${STATE_DIR}/supervisor.json`)!), supervised: true }))
  else if (!opts.quits) procs.get(4242)!.cmd += ' --keep-alive'
  if (opts.noDaemon) {
    procs.delete(daemon!.pid)
    clock.onSleep(() => fs.rm(`${STATE_DIR}/restart-requested.json`))
  }
  const publish = () => {
    if (!daemon || !procs.has(daemon.pid)) return
    fs.writeFile(`${PLUGIN_STATE}/agent-state.json`, agentState({ pid: daemon.pid, claudePid: daemon.claudePid, runningVersion: daemon.version, updatedAt: new Date(clock.now()).toISOString() }))
    if (!daemon.answers || !fs.files.has(`${STATE_DIR}/probe-requested.json`)) return
    fs.rm(`${STATE_DIR}/probe-requested.json`)
    const at = new Date(clock.now()).toISOString()
    fs.writeFile(`${PLUGIN_STATE}/channel-live.json`, JSON.stringify({ firstLiveAt: at, lastLiveAt: at, bootedAt: new Date(procs.get(daemon.pid)!.at).toISOString() }))
  }
  publish()
  clock.onSleep(publish)
  const endTree = (pid: number) => {
    for (const [child, p] of [...procs]) if (p.ppid === pid) endTree(child)
    procs.delete(pid)
  }
  const kills: Array<[number, string]> = []
  const spawns: string[] = []
  let spawnedAtMs = Infinity
  const backend = fakeBackend(ownerRestartJob())
  // Another program on a number of the old session. It names no launcher and its command line cannot be read.
  const REUSED = { ppid: 1, cmd: '', at: 0 }
  const run = rig(fs, backend, clock, '', {
    platform,
    pidAlive: (pid: number) => procs.has(pid),
    exec: async (file: string, args: string[], o?: { timeoutMs?: number }) => {
      if (opts.slow) clock.advance(file === 'ps' ? 10_000 : args[0] === 'print' ? 19_000 : 0)
      if (file === 'ps') return answer(0, `${[psLine(1, 0, '/sbin/init'), ...[...procs].map(([pid, p]) => psLine(pid, p.ppid, p.cmd || '?', lstart(p.at)))].join('\n')}\n`)
      if (file === 'powershell.exe' && args.includes('-Command')) return answer(0, winRows())
      serviceCalls.push(`${file} ${args.join(' ')}`)
      if (file === 'launchctl') return launchctl(args, o?.timeoutMs)
      if (!opts.windows) return answer(1)
      const out = await tasks.exec(file, args)
      if (file === 'schtasks.exe' && out.code === 0) startedByService()
      return out
    },
    execSync: (file: string, args: string[]) => {
      const seen = [...procs].filter(([, p]) => p.cmd).map(([pid]) => pid)
      if (file === 'powershell.exe') return { code: 0, stdout: winRows([...args.at(-1)!.matchAll(/ProcessId=(\d+)/g)].map((m) => Number(m[1])).filter((pid) => seen.includes(pid))) }
      const asked = file === 'ps' && args.includes('-p') ? args.at(-1)!.split(',').map(Number).filter((pid) => seen.includes(pid)) : []
      return { code: asked.length ? 0 : 1, stdout: asked.map((pid) => ` ${pid} ${etime(clock.now() - procs.get(pid)!.at)} ${procs.get(pid)!.cmd}`).join('\n') }
    },
    kill: (pid: number, signal: string) => {
      kills.push([pid, signal])
      const old = daemon
      if (opts.reused && old && pid === old.pid && signal === 'SIGTERM' && !procs.has(4242)) {
        daemon = null
        procs.delete(pid)
        procs.set(opts.reused === 'daemon' ? pid : 4242, { ...REUSED, at: clock.now() })
        return
      }
      const p = procs.get(pid)
      if (!p || signal === 'SIGCONT' || (opts.stuck && pid === 4242)) return
      const launcher = p.ppid
      endTree(pid)
      // The old launcher brings back a claude that ended under it.
      if (p.cmd.startsWith('claude') && procs.has(launcher)) {
        if (opts.quits) {
          procs.delete(launcher)
          fs.rm(`${STATE_DIR}/restart-requested.json`)
        } else startSession(launcher, OLD_ROOT, '0.37.0', opts.answers === true, clock.now())
      }
      if (pid === 4242 && opts.service) startLauncher(ROOT, '0.38.4', true, clock.now() + 1_000)
    },
    spawnDetached: (file: string, args: readonly string[]) => {
      spawns.push(`${file} ${args.join(' ')}`)
      spawnedAtMs = clock.now()
      if (opts.spawnFails) throw new Error(`spawn ${file} EAGAIN`)
      if (opts.comesBack !== false) startLauncher(ROOT, '0.38.4', true, clock.now() + 1_000)
      return { pid: 4343 }
    },
  })
  const running = () => [...procs.values()].map((p) => p.cmd)
  const go = async () => {
    await runWatcher(run.deps as any)
    const terminal = terminalOf(backend, 'rst-1')
    assertDtoShape(backend.progress('rst-1'))
    return terminal
  }
  /** The commands that start the agent's own service or task; reading it back is not one. */
  const serviceStarts = () => serviceCalls.filter((line) => /^launchctl kickstart|^schtasks\.exe \/Run/.test(line))
  /** What was left of the job's 170 s when the agent was started from its launch record. */
  const leftAtSpawnMs = () => T0 + 170_000 - spawnedAtMs
  return { fs, clock, kills, spawns, running, go, serviceStarts, leftAtSpawnMs, logs: run.logs, steps: () => terminalOf(backend, 'rst-1').steps as any[] }
}

/** The old session is gone and exactly one new one runs, from the plugin on disk. */
function assertBackOnce(w: ReturnType<typeof oldLauncherWorld>, terminal: any, name: string) {
  const all = `${name}: ${JSON.stringify(terminal)}\n${w.logs.join('\n')}`
  assert.equal(terminal.state, 'done', all)
  assert.equal(w.running().some((cmd) => cmd.includes(OLD_ROOT)), false, all)
  assert.equal(w.running().filter((cmd) => cmd.startsWith('claude')).length, 1, all)
}

test('RESTARTFIX2 finding 1: an agent whose own service or task cannot start it is started from its launch record, never left dead', async () => {
  // The service's file is there, its job is not loaded (`hoai-agent stop`), and the agent was started by hand.
  for (const windows of [false, true]) {
    for (const answers of [true, false]) {
      for (const installed of ['absent', 'foreign', 'unreadable', ...(windows ? ['disabled' as const] : [])] as const) {
        const name = `${windows ? 'task' : 'service'} ${installed}, the agent ${answers ? 'answers' : 'is silent'}`
        const w = oldLauncherWorld({ windows, answers, installed })
        const terminal = await w.go()
        assertBackOnce(w, terminal, name)
        assert.equal(w.spawns.length, 1, name)
        assert.deepEqual(w.serviceStarts(), [], `${name}: what cannot start it is not asked to`)
      }
      const own = oldLauncherWorld({ windows, answers, installed: 'own' })
      assertBackOnce(own, await own.go(), 'control: one that can start it')
      assert.equal(own.serviceStarts().length, 1)
      assert.deepEqual(own.spawns, [], 'control: through the service, not beside it')
    }
  }
})

test('RESTARTFIX2 finding 1: a service that reads well and then does not start the agent: its launch record does', async () => {
  for (const over of [{ windows: false }, { windows: true }, { windows: false, quits: true }]) {
    const w = oldLauncherWorld({ ...over, installed: 'refuses' })
    assertBackOnce(w, await w.go(), JSON.stringify(over))
    assert.equal(w.serviceStarts().length, 1)
    assert.equal(w.spawns.length, 1)
  }
  // It did start, whatever the command said: never a second session beside it.
  const up = oldLauncherWorld({ installed: 'miscounts' })
  assertBackOnce(up, await up.go(), 'miscounts')
  assert.deepEqual(up.spawns, [])
})

test('RESTARTFIX2 finding 1: with a service that cannot start it and no launch record, the old session is left running and the owner is told why', async () => {
  for (const [installed, why] of [
    ['absent', /its own service is not loaded, and this computer has no record of how to start it/],
    ['foreign', /its own service belongs to another home folder/],
    ['unreadable', /its own service could not be read/],
  ] as const) {
    const w = oldLauncherWorld({ installed, recipe: false })
    const terminal = await w.go()
    assert.equal(terminal.state, 'failed', installed)
    assert.match(terminal.message, why)
    assert.equal(w.kills.some(([pid]) => pid === 4242), false, installed)
    assert.equal(w.running().some((cmd) => cmd.startsWith('claude')), true, installed)
    const answers = oldLauncherWorld({ installed, recipe: false, answers: true })
    const done = await answers.go()
    assert.equal(done.state, 'done')
    assert.match(done.message, /still on plugin 0\.37\.0, not 0\.38\.4$/)
    assert.equal(answers.kills.some(([pid]) => pid === 4242), false, installed)
  }
})

test("RESTARTFIX2 finding 2: another program on a number the old session just had does not pass for the agent's new session", async () => {
  // `windows`: the start itself asks the same question there, and must not be held by that number either.
  for (const windows of [false, true]) {
    for (const installed of [undefined, 'own'] as const) {
      for (const reused of ['daemon', 'launcher'] as const) {
        const name = `${windows ? 'windows' : 'posix'}, ${installed ?? 'no service'}, the ${reused}'s number`
        const w = oldLauncherWorld({ windows, installed, reused })
        assertBackOnce(w, await w.go(), name)
        assert.deepEqual([w.serviceStarts().length, w.spawns.length], installed ? [1, 0] : [0, 1], `${name}: one start, through its own service when it has one`)
      }
    }
  }
})

test('RESTARTFIX2 finding 3: an old session that would not end is the reason on record, not the check that passed', async () => {
  const w = oldLauncherWorld({ answers: true, stuck: true })
  const terminal = await w.go()
  assert.equal(terminal.state, 'failed', `${JSON.stringify(terminal)}\n${w.logs.join('\n')}`)
  assert.match(terminal.message, /its old session would not end/)
  const verify = w.steps().find((s) => s.id === 'verify')
  assert.deepEqual([verify.state, verify.message], ['failed', 'its old session would not end'])
  assert.deepEqual([keepAliveRecord(w.fs).state, keepAliveRecord(w.fs).reason], ['failed', 'its old session would not end'])
})

test('RESTARTFIX2 note 5: an agent that came back on an old version after the takeover says so', async () => {
  const w = oldLauncherWorld({ installed: 'own', serviceRoot: OLD_ROOT })
  const terminal = await w.go()
  assert.equal(terminal.state, 'done', JSON.stringify(terminal))
  assert.match(terminal.message, /^restarted 912: started again via service; it answered at .*; still on plugin 0\.37\.0, not 0\.38\.4$/)
})

test('RESTARTFIX2 note 5: a start that failed is told in plain words; the command stays in the log', async () => {
  for (const [windows, plain, command] of [
    [false, 'its own service did not start it', 'launchctl kickstart'],
    [true, 'its own Windows task did not start it', 'schtasks.exe /Run'],
  ] as const) {
    const w = oldLauncherWorld({ windows, installed: 'refuses', recipe: false })
    const terminal = await w.go()
    assert.equal(terminal.message, `not back: the start failed (${plain})`)
    assert.equal(terminal.failedStep.message, terminal.message)
    assert.equal(w.logs.some((line) => line.includes(command)), true, w.logs.join('\n'))
  }
})

/** Words for a person, never a code. */
const CODE_RE = /[a-z]+_[a-z]+/

test('RESTARTFIX3 finding 1: a service or task that accepts the start and does not bring the agent up: its launch record does', async () => {
  for (const windows of [false, true]) {
    for (const over of [{ answers: true }, { answers: false }, { answers: true, quits: true }]) {
      for (const installed of ['idle', 'crashes'] as const) {
        const name = `${windows ? 'task' : 'service'} ${installed}, ${JSON.stringify(over)}`
        const w = oldLauncherWorld({ windows, installed, ...over })
        const terminal = await w.go()
        assertBackOnce(w, terminal, name)
        assert.match(terminal.message, /started again via recipe-/, name)
        assert.equal(w.spawns.length, 1, name)
        assert.ok(w.serviceStarts().length >= 1, `${name}: asked first`)
        assert.ok(w.leftAtSpawnMs() >= 15_000, `${name}: time to come up, ${w.leftAtSpawnMs()} ms`)
      }
    }
  }
})

test('RESTARTFIX3 finding 1: an agent its service did bring up, slow to answer, is waited for and never started a second time', async () => {
  for (const windows of [false, true]) {
    const w = oldLauncherWorld({ windows, answers: true, installed: 'late' })
    const terminal = await w.go()
    assertBackOnce(w, terminal, `windows ${windows}`)
    assert.match(terminal.message, /started again via (service|task);/)
    assert.deepEqual([w.serviceStarts().length, w.spawns.length], [1, 0])
  }
})

test("RESTARTFIX3 finding 1: a start command that never returns leaves time for the launch record", async () => {
  for (const answers of [true, false]) {
    const w = oldLauncherWorld({ answers, installed: 'hangs' })
    assertBackOnce(w, await w.go(), `answers ${answers}`)
    assert.deepEqual([w.serviceStarts().length, w.spawns.length], [1, 1])
    assert.ok(w.leftAtSpawnMs() >= 15_000, `time to come up, ${w.leftAtSpawnMs()} ms`)
  }
})

test('RESTARTFIX3 finding 1: with no time left for the launch record after the service, the old session is not ended', async () => {
  const w = oldLauncherWorld({ installed: 'idle', slow: true })
  const terminal = await w.go()
  assert.match(terminal.message, /there was no time left to start it again$/, `${JSON.stringify(terminal)}\n${w.logs.join('\n')}`)
  assert.equal(w.kills.some(([pid]) => pid === 4242), false, JSON.stringify(w.kills))
  assert.equal(w.running().some((cmd) => cmd.startsWith('claude')), true)
})

test('RESTARTFIX3 finding 1: when the launch record does not bring it back either, the owner is told both, in words', async () => {
  for (const [windows, what] of [[false, 'its own service'], [true, 'its own Windows task']] as const) {
    const rows: Array<[Parameters<typeof oldLauncherWorld>[0], string, RegExp]> = [
      [{ recipe: false }, 'verify-start', new RegExp(`^not back: ${what} did not bring it up, and this computer has no record of how to start it$`)],
      [{ comesBack: false }, 'verify-start', new RegExp(`^not back: ${what} did not bring it up; started from its launch record, but it did not answer$`)],
      [{ spawnFails: true }, 'start', new RegExp(`^not back: ${what} did not bring it up, and the start from its launch record failed`)],
    ]
    for (const [over, step, message] of rows) {
      const w = oldLauncherWorld({ windows, installed: 'idle', ...over })
      const terminal = await w.go()
      const all = `${JSON.stringify(over)} ${JSON.stringify(terminal)}\n${w.logs.join('\n')}`
      assert.equal(terminal.state, 'failed', all)
      assert.match(terminal.message, message, all)
      assert.doesNotMatch(terminal.message, CODE_RE)
      assert.equal(terminal.failedStep.id, step, all)
      assert.equal(keepAliveRecord(w.fs).state, 'failed', all)
      assert.ok(w.clock.now() - T0 <= 180_000, `took ${w.clock.now() - T0} ms`)
    }
  }
})

test('RESTARTFIX3 finding 1: a service whose last start found no node or no plugin is no way back', async () => {
  for (const lastStart of ['node-missing baked="/gone/node"', 'plugin-root-missing topology=marketplace']) {
    const w = oldLauncherWorld({ answers: true, installed: 'idle', lastStart })
    assertBackOnce(w, await w.go(), lastStart)
    assert.deepEqual([w.serviceStarts().length, w.spawns.length], [0, 1], `${lastStart}: what cannot start it is not asked to`)
    // Nothing else can start it: it is left running.
    const alone = oldLauncherWorld({ installed: 'idle', lastStart, recipe: false })
    const terminal = await alone.go()
    assert.equal(terminal.state, 'failed')
    assert.match(terminal.message, /its own service could not start it the last time it tried, and this computer has no record of how to start it/)
    assert.equal(alone.kills.some(([pid]) => pid === 4242), false)
    assert.equal(alone.running().some((cmd) => cmd.startsWith('claude')), true)
  }
})

test('RESTARTFIX3 finding 3: the old claude is not ended when nothing can start the agent again, and the owner is told why', async () => {
  const rows: Array<[Parameters<typeof oldLauncherWorld>[0], RegExp]> = [
    [{}, /this computer has no record of how to start it/],
    [{ installed: 'absent' }, /its own service is not loaded, and this computer has no record/],
    [{ installed: 'idle', lastStart: 'node-missing' }, /its own service could not start it the last time it tried/],
    [{ windows: true, installed: 'disabled' }, /its own Windows task is switched off, and this computer has no record/],
  ]
  for (const [over, why] of rows) {
    for (const answers of [true, false]) {
      const w = oldLauncherWorld({ ...over, answers, quits: true, recipe: false })
      const before = w.running()
      const terminal = await w.go()
      const all = `${JSON.stringify(over)} ${JSON.stringify(terminal)}\n${w.logs.join('\n')}`
      assert.equal(terminal.state, 'failed', all)
      assert.match(terminal.message, /^not back: restarted via marker, but /, all)
      assert.match(terminal.message, why, all)
      assert.doesNotMatch(terminal.message, CODE_RE)
      assert.deepEqual(w.running(), before, `the session that ran still runs: ${all}`)
      assert.deepEqual(w.kills.filter(([, signal]) => signal !== 'SIGCONT'), [], all)
    }
  }
  // With no connector there is no old version and no old daemon to tell it by: its claude alone says so.
  const alone = oldLauncherWorld({ quits: true, recipe: false, noDaemon: true })
  const left = await alone.go()
  assert.match(left.message, /^not back: restarted via marker, but its old session still runs, and this computer has no record of how to start it, so its old session was left as it is$/)
  assert.equal(alone.running().some((cmd) => cmd.startsWith('claude')), true)
  // With a way back it is ended, and started again, as before.
  for (const over of [{}, { installed: 'absent' }, { windows: true, installed: 'disabled' }] as const) {
    const w = oldLauncherWorld({ ...over, answers: true, quits: true })
    assertBackOnce(w, await w.go(), JSON.stringify(over))
    assert.equal(w.kills.some(([, signal]) => signal === 'SIGKILL'), true)
  }
})

test('RESTARTFIX4 finding 2: with the plugin or node gone nothing can start the agent, so nothing of it is ended, and the owner is told why', async () => {
  // While a session started by hand runs, the service waits behind it and its note says only that.
  const waiting = 'waiting-for-incumbent pids=7000'
  const rows: Array<[string, NonNullable<Parameters<typeof oldLauncherWorld>[0]>]> = [
    ['by hand, its service waits behind it', { installed: 'idle', quits: true, lastStart: waiting }],
    ['by hand, its service waits behind it, its launcher brings claude back', { installed: 'idle', lastStart: waiting }],
    ['by hand, with its Windows task', { windows: true, installed: 'idle', quits: true }],
    ['by hand, no service', { quits: true }],
    ['by its own service', { installed: 'idle', child: true, lastStart: 'live' }],
  ]
  for (const [name, over] of rows) {
    for (const gone of ['plugin', 'node'] as const) {
      for (const recipe of [true, false]) {
        const w = oldLauncherWorld({ ...over, answers: true, gone, recipe })
        // A live launcher starts its own claude again without a node of its own: only the plugin stops that.
        if (gone === 'node' && !over.quits && !over.child) continue
        const before = w.running()
        const terminal = await w.go()
        const all = `${name}, no ${gone}, launch record ${recipe}: ${JSON.stringify(terminal)}\n${w.logs.join('\n')}`
        assert.equal(terminal.state, 'failed', all)
        assert.deepEqual(w.running(), before, `what ran still runs: ${all}`)
        assert.deepEqual(w.kills.filter(([, signal]) => signal !== 'SIGCONT'), [], all)
        assert.deepEqual([w.serviceStarts(), w.spawns], [[], []], `nothing was asked to start: ${all}`)
        assert.match(terminal.message, /^not back: /, all)
        assert.match(terminal.message, /left as it is/, all)
        assert.match(terminal.message, gone === 'plugin' ? /plugin/ : recipe ? /node/ : /node|no record/, all)
        assert.doesNotMatch(terminal.message, CODE_RE, all)
      }
    }
  }
})

test('RESTARTFIX4 finding 2: an agent its own service runs is ended only once that service, or the launch record, can start it', async () => {
  // Its service can: restarted through it, as before, and not beside it.
  const own = oldLauncherWorld({ installed: 'own', child: true, answers: true })
  assertBackOnce(own, await own.go(), 'its own service')
  assert.deepEqual([own.serviceStarts().length, own.spawns.length], [1, 0])
  assert.deepEqual(own.kills.filter(([, signal]) => signal !== 'SIGCONT'), [], 'the service ends what it runs')
  // Its service cannot (no node for it), the launch record can: never asked, and started from the record.
  const record = oldLauncherWorld({ installed: 'idle', child: true, answers: true })
  record.fs.rm('/usr/bin/node')
  assertBackOnce(record, await record.go(), 'its launch record')
  assert.deepEqual([record.serviceStarts().length, record.spawns.length], [0, 1])
  // Its service refuses the restart and its old session runs on: that is ended before the second start.
  const refuses = oldLauncherWorld({ installed: 'refuses', child: true, answers: true })
  assertBackOnce(refuses, await refuses.go(), 'its service refuses')
  assert.deepEqual([refuses.serviceStarts().length, refuses.spawns.length], [1, 1])
  // With no launch record beside a service that refuses, the session it left running is not ended.
  const alone = oldLauncherWorld({ installed: 'refuses', child: true, answers: true, recipe: false })
  const before = alone.running()
  const terminal = await alone.go()
  assert.equal(terminal.message, 'not back: the restart failed (its own service did not start it)')
  assert.deepEqual(alone.running(), before)
})

test('RESTARTFIX4 finding 3: however long its service takes to stop the old session, the launch record still has its time', async () => {
  // The last one never ends on its own: the whole job is 170 s.
  for (const stopMs of [1_000, 60_000, 76_000, 80_000, 90_000, 110_000, 130_000, 600_000]) {
    const w = oldLauncherWorld({ installed: 'idle', child: true, answers: true, stopMs })
    const terminal = await w.go()
    assertBackOnce(w, terminal, `stops in ${stopMs} ms`)
    assert.match(terminal.message, /started again via recipe-/)
    assert.equal(w.spawns.length, 1, `${stopMs}`)
    assert.ok(w.leftAtSpawnMs() >= 15_000, `${stopMs}: time to come up, ${w.leftAtSpawnMs()} ms`)
    assert.ok(w.clock.now() - T0 <= 170_000, `${stopMs}: took ${w.clock.now() - T0} ms`)
  }
  // Slow to stop, and then it does bring the agent up: never a second start.
  const slow = oldLauncherWorld({ installed: 'own', child: true, answers: true, stopMs: 90_000 })
  assertBackOnce(slow, await slow.go(), 'slow, and fine')
  assert.deepEqual([slow.serviceStarts().length, slow.spawns.length], [1, 0])
})

test("RESTARTFIX1: the owner's Restart tells the launcher it is the owner's; a check up's restart does not", async () => {
  const bodyOf = async (backend: ReturnType<typeof fakeBackend>, fs: MemoryFs) => {
    const clock = fakeClock()
    const live = liveSet(fs, clock, { launcherEndsClaude: true })
    daemonAnswersProbe(fs, clock)
    await runWatcher(rig(fs, backend, clock, PS_912, { pidAlive: (pid: number) => live.has(pid) }).deps as any)
    return fs.files.get(`${STATE_DIR}/restart-requested.json`)
  }
  const healthy = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState() })
  assert.equal(isOwnerRestartMarker(await bodyOf(fakeBackend(ownerRestartJob()), healthy)), true)
  assert.equal(await bodyOf(fakeBackend(checkupJob()), runCFs()), '{}', 'a Helper restart stays under the cap')
})

test('RESTARTFIX1: an old launcher that ignored the marker is ended and the agent started from the current plugin', async () => {
  const w = oldLauncherWorld()
  const terminal = await w.go()
  assert.equal(terminal.state, 'done', `${JSON.stringify(terminal)}\n${w.logs.join('\n')}`)
  assert.match(terminal.message, /^restarted 912: started again via recipe-tmux; it answered at /)
  assert.equal(w.kills.some(([pid, signal]) => pid === 4242 && signal === 'SIGTERM'), true, JSON.stringify(w.kills))
  assert.equal(w.spawns.length, 1)
  assert.ok(w.spawns[0]!.includes(`${ROOT}/bin/hoai-core.mjs`), w.spawns[0])
  assert.equal(w.running().some((cmd) => cmd.includes(OLD_ROOT)), false, w.running().join('\n'))
  assert.equal(w.running().filter((cmd) => cmd.startsWith('claude')).length, 1)
  assert.ok(w.clock.now() - T0 <= 180_000, `took ${w.clock.now() - T0} ms`)
})

test('RESTARTFIX1: an agent that answers but came back on the old plugin is restarted on the one on disk', async () => {
  const w = oldLauncherWorld({ answers: true })
  const terminal = await w.go()
  assert.equal(terminal.state, 'done', `${JSON.stringify(terminal)}\n${w.logs.join('\n')}`)
  assert.equal(w.spawns.length, 1, 'started again, from the current plugin')
  assert.equal(JSON.parse(w.fs.readFile(`${PLUGIN_STATE}/agent-state.json`)!).runningVersion, '0.38.4')
  assert.equal(w.running().some((cmd) => cmd.includes(OLD_ROOT)), false)
})

test('RESTARTFIX1: an agent whose own service brings it back is not started a second time', async () => {
  const w = oldLauncherWorld({ service: true })
  const terminal = await w.go()
  assert.equal(terminal.state, 'done', `${JSON.stringify(terminal)}\n${w.logs.join('\n')}`)
  assert.deepEqual(w.spawns, [])
  assert.equal(w.running().filter((cmd) => cmd.startsWith('claude')).length, 1)
  // RESTARTFIX2 finding 4: nor restarted once more, which a marker for the new launcher would do.
  assert.equal(restartRequested(w.fs), false)
})

test('RESTARTFIX1: with no way to start it again the old session is left running, and the owner is told why', async () => {
  const w = oldLauncherWorld({ recipe: false })
  const terminal = await w.go()
  assert.equal(terminal.state, 'failed')
  assert.equal(w.kills.some(([pid]) => pid === 4242), false, 'its launcher is never ended with nothing to bring it back')
  assert.equal(w.running().some((cmd) => cmd.startsWith('claude')), true)
  assert.match(terminal.message, /^not back: restarted via marker, but .*no record of how to start it/)
})

test('RESTARTFIX1: a Restart that did not bring the agent back ends as failed, with the step and a plain reason, and is not left as restarted', async () => {
  // Two ways not to come back: the launcher relaunched it and it stayed silent; the Helper's own start did.
  const silent = agentFs({ [`${PLUGIN_STATE}/agent-state.json`]: agentState() })
  const backend = fakeBackend(ownerRestartJob())
  const clock = fakeClock()
  const live = liveSet(silent, clock, { launcherEndsClaude: true })
  clock.onSleep(() => silent.rm(`${STATE_DIR}/restart-requested.json`))
  await runWatcher(rig(silent, backend, clock, PS_912, { pidAlive: (pid: number) => live.has(pid) || pid === 5912 }).deps as any)
  const world = oldLauncherWorld({ comesBack: false })
  const rows: Array<[any, MemoryFs, string, RegExp]> = [
    [terminalOf(backend, 'rst-1'), silent, 'verify', /^not back: restarted via marker, but it did not answer/],
    [await world.go(), world.fs, 'verify-start', /^not back: started again via recipe-tmux, but it did not answer/],
  ]
  for (const [terminal, fs, step, message] of rows) {
    assert.equal(terminal.state, 'failed')
    assert.match(terminal.message, message)
    assert.doesNotMatch(terminal.message, /[a-z]+_[a-z]+/, 'words, not a code')
    assert.deepEqual(terminal.failedStep, { id: step, kind: 'verify_agent', target: '912', message: terminal.message })
    // What the next heartbeat carries for the agent: never only "restarted".
    assert.deepEqual([keepAliveRecord(fs).state, keepAliveRecord(fs).reason], ['failed', 'agent_deaf_after_restart'])
  }
})

test('RESTARTFIX1: a Restart refused before it starts names the step too', async () => {
  const backend = fakeBackend(ownerRestartJob('rst-1', { requestedBy: 'helper' }))
  await runWatcher(rig(agentFs(), backend, fakeClock(), PS_912).deps as any)
  assert.deepEqual(terminalOf(backend, 'rst-1').failedStep, { id: 'observe', kind: 'observe', message: 'restart_needs_owner' })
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
