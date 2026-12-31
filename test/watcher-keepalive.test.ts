/**
 * lib/watcher-keepalive.mjs: the watcher's keep-alive sweep (design 5), run in a
 * fully faked machine: an in-memory fake HOME (no real ~ is read or written), a
 * recording exec that answers ps / lsof / launchctl / bash, a recording kill, a
 * fake clock, and a fake backend answer for the keep-alive list. What it pins:
 *
 *   consent     disabled (or no answer and no fresh cache) => NO effect at all;
 *               a failed fetch restarts a running agent from a cache younger than 1 h,
 *               starts a stopped one only from a cache younger than 15 min, and past
 *               1 h holds everything, said once in the log
 *   supervise   a cleared agent with no supervisor => exactly one
 *               `bash <CURRENT root>/bin/bgos-agent install ... --always-on --no-clone`;
 *               an uncleared one, one with no folder, a bespoke keepalive => none
 *   safe moment a background job under claude => waiting_idle background_job and
 *               NO restart (finding 9); an unreadable process table => no restart
 *   restart     idle + update_pending => restart through the service, then verify;
 *               a verified keepalive => SIGTERM to its claudePid only; a
 *               generation 1 supervisor => reinstall (upgrade) then verify
 *   gates       one restart per sweep, one per agent per 30 min, 3 attempts per
 *               target then failed, a failed install retried hourly
 *   state       ~/.bgos-agent/watcher/keepalive-state.json and the per agent
 *               heartbeat entries (waitingSince after 24 h)
 *
 * Run: npx tsx --test test/watcher-keepalive.test.ts
 */

import { test as nodeTest, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  INSTALL_TIMEOUT_MS,
  KEEP_ONLINE_TICK_MS,
  TASK_CHECK_RETRY_MS,
  hookSpoolPathFor,
  installProductSupervisor,
  keepAliveCachePath,
  mungeCwd,
  transcriptPathFor,
  keepAliveStatePath,
  missingChannelFiles,
  readKeepAliveReport,
  runKeepAliveSweep,
  supervisorInstallCommand,
} from '../lib/watcher-keepalive.mjs'
import { buildLaunchRecipe } from '../lib/agent-inventory.mjs'
import { agentTaskSpec } from '../lib/agent-task-win32.mjs'
import { RESTART_EXEC_TIMEOUT_MS } from '../lib/agent-restart.mjs'
import { runShTemplate } from '../lib/run-sh-refresh.mjs'
import { CHANNEL_DEAF_CONFIRM_MS, CHANNEL_DEAF_EPISODE_CLEAR_MS, buildKeepAliveCache } from '../lib/keepalive-plan.mjs'
import { parseStoppedJobs, stoppedJobsNotice } from '../lib/update-deadline.mjs'
import { decideComputerRestart } from '../lib/idle-update.mjs'
import { RESTART_NOTICE_FILE_NAME, parseRestartNotice, restartLine } from '../lib/restart-notice.mjs'
import { memoryFs, type MemoryFs } from './helpers/memory-fs.ts'
import { fakeAgentTasks, type FakeAgentTaskOptions, type FakeAgentTasks } from './helpers/fake-agent-tasks.ts'

const HOME = '/Users/kc'
const CONFIG = `${HOME}/.claude`
const OLD_ROOT = `${CONFIG}/plugins/cache/hoai/hoai/0.62.0`
const ROOT = `${CONFIG}/plugins/cache/hoai/hoai/0.62.1`
const T0 = Date.parse('2026-10-06T19:00:00.000Z')
const MIN = 60_000
const AVA = `${HOME}/hoai-agents/ava`
const GURU = `${HOME}/hoai-agents/guru`
// The HOME ids the per-agent service names carry (board row d6198bb6): watcherHomeId in
// lib/watcher-service.mjs, the first 8 hex of sha256 of the canonical HOME, computed once and
// pinned here so a change to that hashing fails by name. '/Users/kc' (darwin, linux) -> 5156882f;
// 'C:\Users\user' (win32, hashed as c:\users\user) -> f46cb28a.
const HID = '5156882f'
const WHID = 'f46cb28a'
/** The Windows HOME the win32 tests run in (its id is WHID). */
const WHOME = 'C:\\Users\\user'

/**
 * Every test here is bounded. node:test's default timeout is INFINITE, so a
 * sweep left awaiting something that never settles would hold `tsx --test`
 * open for good. A loop that never yields at all is a different hang no timer
 * can stop (an F8 run sat at 100% CPU for 50 minutes): verify's polls and the
 * keepOnline ticks are bounded in the code for that.
 */
const TEST_TIMEOUT_MS = 20_000
function test(name: string, fn: (t: TestContext) => void | Promise<void>): Promise<void>
function test(name: string, options: { timeout?: number }, fn: (t: TestContext) => void | Promise<void>): Promise<void>
function test(name: string, a: unknown, b?: unknown) {
  if (typeof a === 'function') return nodeTest(name, { timeout: TEST_TIMEOUT_MS }, a as (t: TestContext) => void | Promise<void>)
  return nodeTest(name, { timeout: TEST_TIMEOUT_MS, ...(a as { timeout?: number }) }, b as (t: TestContext) => void | Promise<void>)
}

// -- the fake machine --------------------------------------------------------------------------

function fakeClock(start = T0) {
  let nowMs = start
  const hooks: Array<(ms: number, at: number) => void> = []
  return {
    now: () => nowMs,
    sleep: async (ms: number) => {
      nowMs += ms
      for (const h of hooks) h(ms, nowMs)
    },
    advance: (ms: number) => {
      nowMs += ms
    },
    onSleep: (h: (ms: number, at: number) => void) => hooks.push(h),
  }
}

type AgentSpec = {
  id: string
  cwd: string | null
  service?: 'canonical' | 'none'
  generation?: string | null
  state?: Record<string, unknown> | null
  keepalive?: { pid: number; claudePid: number } | null
}

function stateBody(id: string, at: number, overrides: Record<string, unknown> = {}) {
  const running = 'runningVersion' in overrides ? overrides.runningVersion : '0.62.0'
  return JSON.stringify({
    schemaVersion: 1,
    assistantId: id,
    pid: Number(`4${id}`),
    claudePid: Number(`5${id}`),
    runningVersion: '0.62.0',
    // What the daemon itself reads from the installed_plugins.json machine() writes
    // (0.62.1): a fresh daemon's answer is the one the sweep acts on (daemon F7).
    pendingRestartVersion: running === '0.62.1' ? null : '0.62.1',
    turnInFlight: false,
    pendingMessages: 0,
    pendingPermissions: 0,
    activeOperations: 0,
    lastActivityAt: new Date(at - 60 * MIN).toISOString(),
    sessionId: null,
    updatedAt: new Date(at - 10_000).toISOString(),
    turnSignal: 'hooks',
    ...overrides,
  })
}

/** The v2 bin/bgos-agent stamps <statedir>/supervisor-generation; v1 never mentions it. */
const BGOS_AGENT_V2 = '#!/usr/bin/env bash\nprintf "%s\\n" "$SUPERVISOR_GENERATION" > "$statedir/supervisor-generation"\n'
const BGOS_AGENT_V1 = '#!/usr/bin/env bash\nwrite_run_expect "$statedir/run.expect"\n'

/**
 * A canonical service is written under the OLD names by default (ai.bgos.agent.<id>,
 * bgos-agent-<id>: an agent 0.69.2 installed, not renamed yet, which the sweep still supervises
 * under that name); `scoped` writes the names bin/bgos-agent installs now, which carry this
 * HOME's id (ai.bgos.agent.<id>.home-<hid>, bgos-agent-<id>-home-<hid>).
 */
function machine(agents: AgentSpec[], opts: { platform?: string; installedVersion?: string; lastUpdated?: string; bgosAgent?: string; scoped?: boolean } = {}): MemoryFs {
  const files: Record<string, string> = {
    [`${ROOT}/bin/bgos-agent`]: opts.bgosAgent ?? BGOS_AGENT_V2,
    [`${HOME}/.bgos-agent/watcher/manifest.json`]: JSON.stringify({ version: '0.62.1', fingerprint: 'f', installedAt: 'x', pluginRoot: OLD_ROOT, files: [] }),
    [`${CONFIG}/plugins/installed_plugins.json`]: JSON.stringify({
      version: 2,
      plugins: { 'hoai@hoai': [{ scope: 'user', version: opts.installedVersion ?? '0.62.1', installPath: ROOT, lastUpdated: opts.lastUpdated ?? '2026-10-06T18:30:00.000Z' }] },
    }),
  }
  const dirs: string[] = []
  for (const a of agents) {
    files[`${HOME}/.bgos-agent/credentials-${a.id}.json`] = '{"pairingToken":"agent-secret"}'
    if (a.cwd) {
      files[`${HOME}/.bgos-agent/${a.id}/launch.json`] = JSON.stringify(
        buildLaunchRecipe({ assistantId: a.id, cwd: a.cwd, argv: [], installMethod: 'marketplace', pluginRoot: OLD_ROOT, node: '/usr/local/bin/node', startedAt: 'x', pid: null }),
      )
      files[`${a.cwd}/.bgos-agent-id`] = `${a.id}\n`
      dirs.push(a.cwd)
    }
    if (a.service === 'canonical') {
      // As bin/bgos-agent writes it, the unit records the HOME it was installed from and this
      // agent's run.sh: what the read back before a restart judges, with its fragment path.
      if (opts.platform === 'linux') {
        files[`${HOME}/.config/systemd/user/bgos-agent-${a.id}${opts.scoped ? `-home-${HID}` : ''}.service`] =
          `[Service]\nWorkingDirectory=${a.cwd ?? HOME}\nExecStart=/bin/bash "${HOME}/.bgos-agent/${a.id}/run.sh"\nEnvironment=HOME=${HOME}\n`
      } else files[`${HOME}/Library/LaunchAgents/ai.bgos.agent.${a.id}${opts.scoped ? `.home-${HID}` : ''}.plist`] = '<plist/>'
      if (a.generation !== null) files[`${HOME}/.bgos-agent/${a.id}/supervisor-generation`] = `${a.generation ?? '2'}\n`
    }
    if (a.state) files[`${HOME}/.bgos-plugin-state/${a.id}/agent-state.json`] = stateBody(a.id, T0, a.state)
    if (a.keepalive) {
      files[`${HOME}/.bgos-agent/${a.id}/keepalive.json`] = JSON.stringify({ kind: 'keepalive', pid: a.keepalive.pid, claudePid: a.keepalive.claudePid, capabilities: ['relaunch'], tmuxSession: `agent-${a.id}` })
    }
  }
  return memoryFs(files, dirs)
}

const psLine = (pid: number, ppid: number, cmd: string, start = 'Tue Oct  6 18:00:00 2026', uid = 501) => ` ${pid} ${ppid} ${uid} ${start} ${cmd}`

/**
 * The files a plugin root carries that its channel starts from (keepalive-plan CHANNEL_CORE_FILES, and
 * the MCP servers the manifest names), so a fixture's root is a whole install: deafwatch names a missing one.
 */
function channelFilesAt(root: string, sep = '/'): Record<string, string> {
  const at = (rel: string) => `${root}${sep}${rel.split('/').join(sep)}`
  return {
    [at('.claude-plugin/plugin.json')]: JSON.stringify({
      name: 'hoai',
      mcpServers: {
        bgos: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/bin/bgos-launch.mjs', '${CLAUDE_PLUGIN_ROOT}/server.ts'] },
        'hoai-browser': { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/bin/hoai-browser-launch.mjs'] },
      },
    }),
    [at('server.ts')]: '// the daemon\n',
    [at('bin/bgos-launch.mjs')]: '// the MCP launcher\n',
    [at('bin/hoai-core.mjs')]: HOAI_CORE_KEEP_ALIVE_TEXT,
    [at('bin/hoai-browser-launch.mjs')]: '// the browser host launcher\n',
    [at('bin/hoai-browser-mcp.mjs')]: '// the browser host MCP\n',
  }
}
/** Mirrors HOAI_CORE_KEEP_ALIVE (declared further down, with the Windows tests): a --keep-alive launcher. */
const HOAI_CORE_KEEP_ALIVE_TEXT = "export const RUN_KEEP_ALIVE_FLAGS = Object.freeze(['--keep-alive'])\n"

/**
 * The Windows agents whose logon task this HOME (C:\Users\user) has registered in the default
 * win32 world (`recorder()`'s `win32Task: 'own'`): agent 912, and agent 913 of the "two crashed
 * together" test. Each is seeded exactly as lib/agent-task-win32.mjs registers it from this HOME
 * (board row d6198bb6): the name carrying WHID, the description naming the HOME, the action
 * running that HOME's run-agent.vbs. Literals, never derived from the script a test probes.
 */
const WIN32_AGENT_IDS = ['912', '913']

/** What this HOME's Task Scheduler holds for one agent, by the `win32Task` the recorder was given. */
function seedWin32Task(tasks: FakeAgentTasks, id: string, world: 'own' | 'absent' | 'legacy') {
  const vbs = `${WHOME}\\.bgos-agent\\${id}\\run-agent.vbs`
  // This HOME's task under its own name, as 0.69.5 registers it.
  if (world === 'own') tasks.seed.task(`HOAI Agent ${id} home-${WHID}`, vbs, { description: `HOAI agent ${id}, installed from home=${WHOME}` })
  // This HOME's task as 0.69.2 registered it: the old name, no description, the same launcher.
  if (world === 'legacy') tasks.seed.task(`HOAI Agent ${id}`, vbs)
}

/** `launchctl print gui/<uid>/<label>` of a job loaded from THIS HOME's plist (the shape test/helpers/fake-service-host.ts prints). */
function ownLaunchdPrint(target: string) {
  const label = target.split('/').slice(2).join('/')
  const id = /^ai\.bgos\.agent\.(\d+)/.exec(label)?.[1] ?? ''
  return [
    `${target} = {`,
    '\tactive count = 1',
    `\tpath = ${HOME}/Library/LaunchAgents/${label}.plist`,
    '\ttype = LaunchAgent',
    '\tstate = running',
    '',
    '\tprogram = /bin/bash',
    '\targuments = {',
    '\t\t/bin/bash',
    `\t\t${HOME}/.bgos-agent/${id}/run.sh`,
    '\t}',
    '',
    '\tenvironment = {',
    `\t\tHOME => ${HOME}`,
    `\t\tXPC_SERVICE_NAME => ${label}`,
    '\t}',
    '}',
    '',
  ].join('\n')
}

/** `systemctl --user show --property=LoadState,...` of a loaded unit whose fragment is THIS HOME's unit file. */
function ownUnitShow(unit: string) {
  return [`Environment=HOME=${HOME}`, 'WorkingDirectory=', `FragmentPath=${HOME}/.config/systemd/user/${unit}.service`, 'LoadState=loaded', 'ActiveState=active'].join('\n') + '\n'
}

/** The read-only probes every act now makes first (board row d6198bb6): no act of its own. */
const readOnlyProbe = (c: { file: string; args: string[] }) =>
  (c.file === 'powershell.exe' && c.args.includes('-File') && ['probe', 'probe-legacy'].includes(c.args[c.args.length - 1] ?? '')) ||
  (c.file === 'launchctl' && c.args[0] === 'print') ||
  (c.file === 'systemctl' && c.args.some((a) => a.startsWith('--property=LoadState')))

/**
 * The recording exec. Every act on an agent service reads the registration back first (board row
 * d6198bb6); the recorder answers those read-only probes as a real host answers them, so the act
 * under test proceeds:
 *   - win32: the task script's actions (`powershell.exe ... -File <install-agent-task.ps1> -Action
 *     <a>`) and `schtasks.exe /Run` go to a faked Task Scheduler (test/helpers/fake-agent-tasks.ts)
 *     bound to the machine's fs (`useTaskHost`, which windowsCtx calls). It reads $name,
 *     $legacyName, $vbs and $description from the script on disk when the command runs, and
 *     answers `-Action probe` / `probe-legacy` only for a task registered under THAT name: this
 *     HOME's tasks for WIN32_AGENT_IDS (`win32Task: 'own'`, the default), none (`'absent'`: none
 *     until the script's `-Action install` registers one), or the old 0.69.2 ones (`'legacy'`).
 *     A script that probes another name, or another HOME's, is answered "task absent". `fail`
 *     makes a task command fail as the faked Task Scheduler's own `fail` entries do ({ match,
 *     code, stderr, times }, matched as a substring of the command line).
 *   - `launchctl print` the job of this HOME's plist, `systemctl --user show
 *     --property=LoadState,...` a loaded unit from this HOME's unit file. With the user bus down
 *     (`systemctlShow` null) every `systemctl --user show` fails alike, the read back included.
 */
function recorder(opts: { ps?: string | null; lsof?: string; lsofCode?: number | null; bashCode?: number; launchctlCode?: number; win32Ps?: string; systemctlShow?: string | null; win32Task?: 'own' | 'absent' | 'legacy'; fail?: FakeAgentTaskOptions['fail'] } = {}) {
  const calls: Array<{ file: string; args: string[]; opts: any }> = []
  let tasks: FakeAgentTasks | null = null
  let tasksFs: MemoryFs | null = null
  /** Bind the faked Task Scheduler to the machine whose task scripts it reads (once per recorder). */
  const useTaskHost = (fs: MemoryFs) => {
    if (tasksFs === fs) return tasks!
    if (tasksFs) throw new Error('recorder: its task host is already bound to another machine')
    tasksFs = fs
    tasks = fakeAgentTasks({ fs, fail: opts.fail })
    for (const id of WIN32_AGENT_IDS) seedWin32Task(tasks, id, opts.win32Task ?? 'own')
    return tasks
  }
  const busDown = { code: 1, stdout: '', stderr: 'Failed to connect to bus', error: null, timedOut: false }
  const exec = async (file: string, args: readonly string[], o: any = {}) => {
    calls.push({ file, args: [...args], opts: o })
    if ((file === 'powershell.exe' && args.includes('-File')) || file === 'schtasks.exe') {
      if (!tasks) return { code: 1, stdout: '', stderr: 'recorder: no task host bound (windowsCtx binds one to the machine fs)', error: null, timedOut: false }
      return tasks.exec(file, args)
    }
    if (file === 'powershell.exe' && args.includes('-Command') && opts.win32Ps != null) return { code: 0, stdout: opts.win32Ps, stderr: '', error: null, timedOut: false }
    if (file === 'ps') return opts.ps == null ? { code: 1, stdout: '', stderr: 'ps: denied', error: null, timedOut: false } : { code: 0, stdout: opts.ps, stderr: '', error: null, timedOut: false }
    if (file === 'lsof') return { code: opts.lsofCode === undefined ? 0 : opts.lsofCode, stdout: opts.lsof ?? '', stderr: '', error: null, timedOut: opts.lsofCode === null }
    if (file === 'bash') return { code: opts.bashCode ?? 0, stdout: '', stderr: opts.bashCode ? `x  no .mcp.json in ${GURU} and no creds given` : '', error: null, timedOut: false }
    if (file === 'launchctl' && args[0] === 'print') return { code: 0, stdout: ownLaunchdPrint(String(args[1])), stderr: '', error: null, timedOut: false }
    if (file === 'launchctl') return { code: opts.launchctlCode ?? 0, stdout: '', stderr: '', error: null, timedOut: false }
    if (file === 'systemctl' && args.includes('show')) {
      // The user bus down fails every show alike: the cgroup read and the read back.
      if (opts.systemctlShow == null) return busDown
      if (args.some((a) => a.startsWith('--property=LoadState'))) return { code: 0, stdout: ownUnitShow(String(args[args.length - 1])), stderr: '', error: null, timedOut: false }
      return { code: 0, stdout: opts.systemctlShow, stderr: '', error: null, timedOut: false }
    }
    return { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
  }
  const kills: Array<[number, string]> = []
  const kill = (pid: number, signal: string) => {
    kills.push([pid, signal])
    return true
  }
  const spawns: any[] = []
  const spawnDetached = (file: string, args: readonly string[]) => {
    spawns.push({ file, args: [...args] })
    return { pid: 1 }
  }
  return { calls, exec, kills, kill, spawns, spawnDetached, useTaskHost }
}

/** listAgents' sync probes: no loaded jobs; `ps -o comm=` answers from a table, `ps -A` (the keepalive check's table) from `procs`. */
function execSyncFor(comm: Record<number, string> = {}, procs: Array<[number, number, number, string]> | null = null) {
  return (file: string, args: string[]) => {
    if (file === 'ps' && args[1] === 'comm=') {
      const name = comm[Number(args[3])]
      return name ? { code: 0, stdout: `${name}\n` } : { code: 1, stdout: '' }
    }
    if (file === 'ps' && args[0] === '-A' && procs) return { code: 0, stdout: procs.map((r) => r.join(' ')).join('\n') + '\n' }
    return { code: 1, stdout: '' }
  }
}

function consent(json: unknown, ok = true, status = 200) {
  const calls: number[] = []
  return {
    calls,
    fetchKeepAlive: async () => {
      calls.push(1)
      return { ok, status, json, text: JSON.stringify(json), error: ok ? null : 'down' }
    },
  }
}

function ctxFor(fs: MemoryFs, rec: ReturnType<typeof recorder>, clock: ReturnType<typeof fakeClock>, extra: Record<string, unknown> = {}) {
  const logs: string[] = []
  return {
    logs,
    ctx: {
      home: HOME,
      env: { PATH: '/usr/bin' },
      platform: 'darwin',
      fs,
      exec: rec.exec,
      execSync: execSyncFor(),
      spawnDetached: rec.spawnDetached,
      kill: rec.kill,
      now: clock.now,
      sleep: clock.sleep,
      log: (l: string) => logs.push(l),
      pidAlive: (pid: number) => [4912, 5912, 47, 57, 4100].includes(pid),
      nodePath: '/usr/local/bin/node',
      uid: 501,
      manifest: { version: '0.62.1', fingerprint: 'f', installedAt: 'x', pluginRoot: OLD_ROOT, files: [], claudeConfigDir: null },
      hasTmux: true,
      hasScript: true,
      hasCommand: () => false,
      verifyTimeoutMs: 30_000,
      fetchKeepAlive: consent({ enabled: true, enabledAt: 'e', assistantIds: [912, 7] }).fetchKeepAlive,
      // Midday on this computer, whatever zone the suite runs in: the update deadline's bound is the day one.
      localHour: () => 12,
      ...extra,
    },
  }
}

/** The daemon answers the liveness probe right after a restart (agent-verify). */
function answerProbes(fs: MemoryFs, clock: ReturnType<typeof fakeClock>, ids: string[]) {
  clock.onSleep((_ms, at) => {
    for (const id of ids) {
      if (fs.files.has(`${HOME}/.bgos-agent/${id}/probe-requested.json`)) {
        fs.writeFile(`${HOME}/.bgos-plugin-state/${id}/channel-live.json`, JSON.stringify({ firstLiveAt: 'x', lastLiveAt: new Date(at).toISOString(), bootedAt: new Date(at).toISOString() }))
      }
    }
  })
}

/**
 * A canonical launchd restart of agent 912 (the plist machine() writes, under its OLD label): its
 * registration is read back first (`launchctl print`, read only; board row d6198bb6), then kicked.
 */
const KICKSTART_912 = [['print', 'gui/501/ai.bgos.agent.912'], ['kickstart', '-k', 'gui/501/ai.bgos.agent.912']]

const IDLE_PS = [psLine(1, 0, '/sbin/launchd'), psLine(5912, 4100, 'claude --dangerously-skip-permissions'), psLine(4912, 5912, `node ${OLD_ROOT}/server.ts`)].join('\n')
const JOB_PS = `${IDLE_PS}\n${psLine(6000, 5912, `/bin/zsh -c source ${HOME}/.claude/shell-snapshots/snapshot-zsh-1.sh && eval 'python monitor.py'`)}\n${psLine(6001, 6000, 'python monitor.py')}`

function agentWrites(fs: MemoryFs) {
  return [...fs.files.keys()].filter((p) => p.startsWith(`${HOME}/.bgos-agent/`) && !p.startsWith(`${HOME}/.bgos-agent/watcher/`))
}

// -- consent ---------------------------------------------------------------------------------------

test('disabled: the switch off means NO act at all (no install, no restart, no kill, no spawn, no agent file), even with work to do; the one command it starts is the read only process listing of the deaf watch', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'none' }])
  const before = agentWrites(fs).sort()
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  const { ctx } = ctxFor(fs, rec, clock, { fetchKeepAlive: consent({ enabled: false, enabledAt: null, assistantIds: [912] }).fetchKeepAlive })
  const report = await runKeepAliveSweep(ctx as any)
  // The only claude here is not proven 912's, nor proven anybody else's: the look cannot be sure 912 runs
  // none, so it names nobody as looked at.
  assert.deepEqual(report, { enabled: false, source: 'live', agents: [], showAgentWindows: false })
  // Every agent is looked at for a deaf channel, switch on or off. That look reads the
  // process table once and touches nothing; the list the answer carried is not acted on while off.
  assert.deepEqual(rec.calls.map((c) => c.file), ['ps'])
  assert.deepEqual(rec.kills, [])
  assert.deepEqual(rec.spawns, [])
  assert.deepEqual(agentWrites(fs).sort(), before)
})

/** The saved list as it was `ageMs` before T0, naming agent 912 (the fetch that follows fails). */
function saveList(fs: MemoryFs, ageMs: number, extra: Record<string, unknown> = {}, home = HOME) {
  fs.writeFile(keepAliveCachePath(home), buildKeepAliveCache({ enabled: true, enabledAt: 'e', assistantIds: ['912'], switchState: 'on', ...extra }, T0 - ageMs))
}
/** The server fails the way an outage does: an answer that is neither good nor a refusal. */
const serverDown = () => consent({ message: 'Internal Server Error' }, false, 500).fetchKeepAlive
const rowsOf = (report: any) => report.agents.map((a: any) => [a.id, a.state, a.reason])
/** What a held agent's row says: the saved list is too old for what the sweep would do. */
const LIST_OLD = 'keep_alive_list_old'

test('saved list, 15 min limit: a stopped agent with no supervisor is installed (and so started) from a 14 min old list, never from a 16 min old one', async () => {
  for (const [age, installs, row] of [
    [14, 1, ['912', 'installing', 'installed']],
    [16, 0, ['912', 'installing', LIST_OLD]],
  ] as const) {
    const fs = machine([{ id: '912', cwd: AVA, service: 'none' }])
    saveList(fs, age * MIN)
    const rec = recorder({ ps: psLine(1, 0, '/sbin/launchd') })
    const report = await runKeepAliveSweep(ctxFor(fs, rec, fakeClock(), { fetchKeepAlive: serverDown() }).ctx as any)
    assert.equal(report.source, 'cache', `${age} min`)
    assert.equal(rec.calls.filter((c) => c.file === 'bash').length, installs, `${age} min`)
    assert.deepEqual(rowsOf(report), [row], `${age} min`)
  }
})

test('saved list, 15 min limit: a generation 1 supervisor whose agent is stopped is reinstalled (and so started) from a 14 min old list, never from a 16 min old one, and the hold spends no attempt', async () => {
  for (const [age, installs, row] of [
    [14, 1, ['912', 'restarted', 'reinstall']],
    [16, 0, ['912', 'upgrade_pending', LIST_OLD]],
  ] as const) {
    const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', generation: null, state: null }])
    saveList(fs, age * MIN)
    const rec = recorder({ ps: psLine(1, 0, '/sbin/launchd') })
    const clock = fakeClock()
    answerProbes(fs, clock, ['912'])
    const report = await runKeepAliveSweep(ctxFor(fs, rec, clock, { fetchKeepAlive: serverDown() }).ctx as any)
    assert.equal(rec.calls.filter((c) => c.file === 'bash').length, installs, `${age} min`)
    assert.deepEqual(rowsOf(report), [row], `${age} min`)
    const record = JSON.parse(fs.files.get(keepAliveStatePath(HOME))!).agents['912']
    assert.equal(record.attempts, installs, `${age} min`)
    // A reinstall is an update restart: stamped on its own field, never the recovery's.
    assert.equal('lastUpdateRestartAt' in record, installs === 1, `${age} min`)
    assert.equal('lastRestartAt' in record, false, `${age} min`)
  }
})

test('saved list, 1 h limit: an agent that RUNS is restarted from a 59 min old list, never from a 61 min old one', async () => {
  for (const [age, source, launchctl, rows] of [
    [16, 'cache', KICKSTART_912, [['912', 'restarted', 'service']]],
    [59, 'cache', KICKSTART_912, [['912', 'restarted', 'service']]],
    [61, 'none', [], []],
  ] as const) {
    const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }])
    saveList(fs, age * MIN)
    const rec = recorder({ ps: IDLE_PS })
    const clock = fakeClock()
    answerProbes(fs, clock, ['912'])
    const report = await runKeepAliveSweep(ctxFor(fs, rec, clock, { fetchKeepAlive: serverDown() }).ctx as any)
    assert.equal(report.source, source, `${age} min`)
    assert.deepEqual(rec.calls.filter((c) => c.file === 'launchctl').map((c) => c.args), launchctl, `${age} min`)
    assert.deepEqual(rowsOf(report), rows, `${age} min`)
  }
})

test('saved list: its age is read again right before each act, so a sweep that runs long never acts past a limit', async () => {
  // 14 min old when the sweep starts; agent 7's install takes 5 min, so stopped agent 912 is not started after it.
  const starts = machine([{ id: '912', cwd: AVA, service: 'canonical', generation: null, state: null }, { id: '7', cwd: GURU, service: 'none' }])
  saveList(starts, 14 * MIN, { assistantIds: ['7', '912'] })
  const rec = recorder({ ps: psLine(1, 0, '/sbin/launchd') })
  const clock = fakeClock()
  const slowInstall = async (file: string, args: readonly string[], o: any) => {
    if (file === 'bash') clock.advance(5 * MIN)
    return rec.exec(file, args, o)
  }
  const first = await runKeepAliveSweep(ctxFor(starts, rec, clock, { exec: slowInstall, fetchKeepAlive: serverDown() }).ctx as any)
  assert.deepEqual(rowsOf(first), [['7', 'installing', 'installed'], ['912', 'upgrade_pending', LIST_OLD]])
  assert.equal(rec.calls.filter((c) => c.file === 'bash').length, 1)
  // 59.5 min old when the sweep starts; the process listing takes 1 min, so running agent 912 is not restarted after it.
  const restarts = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }])
  saveList(restarts, 59.5 * MIN)
  const rec2 = recorder({ ps: IDLE_PS })
  const clock2 = fakeClock()
  const slowListing = async (file: string, args: readonly string[], o: any) => {
    if (file === 'ps') clock2.advance(MIN)
    return rec2.exec(file, args, o)
  }
  const second = await runKeepAliveSweep(ctxFor(restarts, rec2, clock2, { exec: slowListing, fetchKeepAlive: serverDown() }).ctx as any)
  assert.deepEqual(rowsOf(second), [['912', 'update_pending', LIST_OLD]])
  assert.equal(rec2.calls.some((c) => c.file === 'launchctl'), false)
})

test('saved list: after 1 h with no good answer the sweep holds and its log says why, once, until a good answer ends the hold', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'none' }])
  saveList(fs, 59 * MIN)
  const rec = recorder({ ps: psLine(1, 0, '/sbin/launchd') })
  const clock = fakeClock()
  let answer: any = { ok: false, status: 500, json: null }
  const { ctx, logs } = ctxFor(fs, rec, clock, { fetchKeepAlive: async () => answer })
  const holds = () => logs.filter((l) => l.startsWith('keep-alive: HOLDING'))
  await runKeepAliveSweep(ctx as any)
  assert.deepEqual(holds(), [], '59 min: not held yet')
  for (let sweep = 0; sweep < 3; sweep++) {
    clock.advance(2 * MIN)
    const report = await runKeepAliveSweep(ctx as any)
    assert.deepEqual([report.enabled, report.source, report.agents], [false, 'none', []])
  }
  assert.deepEqual(holds(), ['keep-alive: HOLDING (status 500): no good answer from the server for 61 min, so no agent is started or restarted from the saved list until one arrives'])
  assert.deepEqual(rec.calls.filter((c) => c.file !== 'ps'), [])
  // A good answer ends the hold, and the agent it clears is installed at once.
  answer = { ok: true, status: 200, json: { enabled: true, enabledAt: 'e', assistantIds: [912] } }
  clock.advance(MIN)
  assert.deepEqual(rowsOf(await runKeepAliveSweep(ctx as any)), [['912', 'installing', 'installed']])
  // The next outage that lasts that long is a hold of its own, and is said again.
  answer = { ok: false, status: 0, json: null }
  clock.advance(61 * MIN)
  await runKeepAliveSweep(ctx as any)
  assert.deepEqual(holds().slice(1), ['keep-alive: HOLDING (no reply): no good answer from the server for 61 min, so no agent is started or restarted from the saved list until one arrives'])
})

test('saved list: a watcher that never had a good answer says that, not an age', async () => {
  const { ctx, logs } = ctxFor(machine([]), recorder({ ps: IDLE_PS }), fakeClock(), { fetchKeepAlive: serverDown() })
  await runKeepAliveSweep(ctx as any)
  await runKeepAliveSweep(ctx as any)
  assert.deepEqual(logs, ['keep-alive: HOLDING (status 500): no good answer from the server yet, so no agent is started or restarted until one arrives'])
})

test('saved list: the owner window settings outlive the hold for as long as they did before (24 h), because a window starts no agent', async () => {
  for (const [age, show] of [[61, true], [23 * 60, true], [25 * 60, false]] as const) {
    const fs = machine([])
    saveList(fs, age * MIN, { showAgentWindows: true, agentWindows: { '912': true } })
    const report = await runKeepAliveSweep(ctxFor(fs, recorder({ ps: IDLE_PS }), fakeClock(), { fetchKeepAlive: serverDown() }).ctx as any)
    assert.deepEqual([report.enabled, report.source, report.showAgentWindows], [false, 'none', show], `${age} min`)
    assert.deepEqual(report.agentWindows, show ? { '912': true } : undefined, `${age} min`)
  }
})

test('consent: a failed fetch with no cache is OFF; with a young enough cache the cached list is acted on', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'none' }])
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  const down = consent(null, false, 0)
  const { ctx } = ctxFor(fs, rec, clock, { fetchKeepAlive: down.fetchKeepAlive })
  assert.deepEqual(await runKeepAliveSweep(ctx as any), { enabled: false, source: 'none', agents: [], showAgentWindows: false })
  // Nothing but the deaf watch's read only process listing.
  assert.deepEqual(rec.calls.filter((c) => c.file !== 'ps'), [])
  // A 404 (backend not deployed yet) is the same: off, unless a fresh cache exists.
  saveList(fs, 5 * MIN)
  const notFound = consent({ message: 'Not Found' }, false, 404)
  const second = ctxFor(fs, rec, clock, { fetchKeepAlive: notFound.fetchKeepAlive })
  const report = await runKeepAliveSweep(second.ctx as any)
  assert.equal(report.enabled, true)
  assert.equal(report.source, 'cache')
  assert.equal(rec.calls.filter((c) => c.file === 'bash').length, 1)
})

test('consent: a 401 or 403 (the pairing was revoked) is a definitive OFF, never the cache; the cache is overwritten so a later outage cannot revive it', async () => {
  for (const status of [401, 403]) {
    const fs = machine([{ id: '912', cwd: AVA, service: 'none' }])
    saveList(fs, 5 * MIN)
    const rec = recorder({ ps: IDLE_PS })
    const clock = fakeClock()
    const refused = consent({ message: 'Invalid pairing token' }, false, status)
    const report = await runKeepAliveSweep(ctxFor(fs, rec, clock, { fetchKeepAlive: refused.fetchKeepAlive }).ctx as any)
    assert.deepEqual(report, { enabled: false, source: 'refused', agents: [], showAgentWindows: false }, String(status))
    assert.deepEqual(rec.calls.filter((c) => c.file !== 'ps'), [], `${status}: no install, no restart, no task start`)
    assert.equal(JSON.parse(fs.files.get(keepAliveCachePath(HOME))!).enabled, false, `${status}: the ON cache is gone`)
    // The network then goes down: the cache bridges the outage as OFF.
    clock.advance(5 * MIN)
    const down = consent(null, false, 0)
    const later = await runKeepAliveSweep(ctxFor(fs, rec, clock, { fetchKeepAlive: down.fetchKeepAlive }).ctx as any)
    assert.equal(later.enabled, false, `${status}: an outage after a refusal stays off`)
    assert.deepEqual(rec.calls.filter((c) => c.file !== 'ps'), [])
  }
})

test('consent: a live answer is cached in ~/.bgos-agent/watcher/keepalive.json (design 3.4 shape)', async () => {
  const fs = machine([])
  const { ctx } = ctxFor(fs, recorder(), fakeClock())
  await runKeepAliveSweep(ctx as any)
  assert.deepEqual(JSON.parse(fs.files.get(keepAliveCachePath(HOME))!), {
    schemaVersion: 1,
    enabled: true,
    enabledAt: 'e',
    assistantIds: ['7', '912'],
    switchState: 'on',
    showAgentWindows: false,
    fetchedAt: new Date(T0).toISOString(),
  })
})

test('consent: the owner Show agent windows setting rides the sweep report whether the switch is on or off (board row d133ddb2), and an answer without it reads as off', async () => {
  for (const enabled of [true, false]) {
    const fs = machine([])
    const on = consent({ enabled, enabledAt: enabled ? 'e' : null, assistantIds: [], showAgentWindows: true })
    const report = await runKeepAliveSweep(ctxFor(fs, recorder(), fakeClock(), { fetchKeepAlive: on.fetchKeepAlive }).ctx as any)
    assert.equal(report.showAgentWindows, true, `switch ${enabled}`)
    const older = consent({ enabled, enabledAt: enabled ? 'e' : null, assistantIds: [] })
    const plain = await runKeepAliveSweep(ctxFor(machine([]), recorder(), fakeClock(), { fetchKeepAlive: older.fetchKeepAlive }).ctx as any)
    assert.equal(plain.showAgentWindows, false, `switch ${enabled}, older backend`)
  }
})

test('consent: agentWindows (one On or Off per agent) rides the sweep report beside showAgentWindows whether the switch is on or off; an answer without it adds no field', async () => {
  for (const enabled of [true, false]) {
    const fs = machine([])
    const per = consent({ enabled, enabledAt: enabled ? 'e' : null, assistantIds: [], showAgentWindows: false, agentWindows: { '912': true, '7': false } })
    const report = await runKeepAliveSweep(ctxFor(fs, recorder(), fakeClock(), { fetchKeepAlive: per.fetchKeepAlive }).ctx as any)
    assert.deepEqual(report.agentWindows, { '7': false, '912': true }, `switch ${enabled}`)
    assert.equal(report.showAgentWindows, false)
    assert.deepEqual(JSON.parse(fs.files.get(keepAliveCachePath(HOME))!).agentWindows, { '7': false, '912': true }, `switch ${enabled}: cached`)
    const older = consent({ enabled, enabledAt: enabled ? 'e' : null, assistantIds: [], showAgentWindows: true })
    const plain = await runKeepAliveSweep(ctxFor(machine([]), recorder(), fakeClock(), { fetchKeepAlive: older.fetchKeepAlive }).ctx as any)
    assert.equal('agentWindows' in plain, false, `switch ${enabled}, older server`)
  }
})

// -- supervise -----------------------------------------------------------------------------------

test('installProductSupervisor (shared by the sweep and create_agent): win32 registers the agent task (hidden launcher) and starts it only when asked; posix runs bgos-agent install --always-on from the given root, node dirs first on PATH; no root is a named failure', async () => {
  // No task registered yet: the read back finds none under either name, then the install registers it.
  const rec = recorder({ win32Task: 'absent' })
  const { calls, exec } = rec
  const fs = memoryFs()
  const host = rec.useTaskHost(fs)
  const base = { assistantId: '55', home: 'C:\\Users\\user', env: { PATH: 'C:\\Windows' }, fs, exec, nodePath: 'C:\\Program Files\\nodejs\\node.exe', pluginRoot: 'C:\\root', cwd: 'C:\\Users\\user\\hoai-agents\\agent-c' }
  // `run` is how the sweep keeps the watcher online through the install: the win32 install goes
  // through it once, as the posix one does.
  let wrapped = 0
  const run = (w: Promise<unknown>) => (wrapped++, w)
  /** The task script's action (powershell.exe ... -Action <a>) or schtasks' verb, to name a command in a message. */
  const actionOf = (c: { file: string; args: string[] }) => `${c.file} ${c.file === 'schtasks.exe' ? c.args[0] : c.args[c.args.length - 1]}`
  const started = await installProductSupervisor({ ...base, platform: 'win32', start: true, run } as any)
  assert.equal(started.ok, true, started.message)
  // Read back first (this HOME's name, then the old one), then registered and started under this HOME's name.
  assert.deepEqual(calls.map((c) => [c.file, c.args[c.args.length - 1]]), [
    ['powershell.exe', 'probe'],
    ['powershell.exe', 'probe-legacy'],
    ['powershell.exe', 'install'],
    ['schtasks.exe', `HOAI Agent 55 home-${WHID}`],
  ])
  // Every one of those commands is bounded on its own, and the install as a whole went through `run`.
  for (const c of calls) assert.equal(c.opts?.timeoutMs, RESTART_EXEC_TIMEOUT_MS, `${actionOf(c)} is bounded`)
  assert.equal(wrapped, 1, 'the win32 install (start) runs inside run, once')
  // The one task now registered is this HOME's, started: its name carries WHID, its description
  // names C:\Users\user, its action runs that HOME's launcher. The result names it for the sweep's record.
  assert.deepEqual([...host.tasks], [
    [`HOAI Agent 55 home-${WHID}`, { description: 'HOAI agent 55, installed from home=C:\\Users\\user', action: 'wscript.exe //B "C:\\Users\\user\\.bgos-agent\\55\\run-agent.vbs"', state: 'Running' }],
  ])
  // (The cast: installProductSupervisor's JSDoc @returns is { ok, message } only, which is the type
  // tsc gives `started`; its win32 branch returns installAgentTask's result, whose @returns does
  // list taskName.)
  assert.equal((started as { taskName?: string }).taskName, `HOAI Agent 55 home-${WHID}`)
  assert.match(fs.files.get('C:\\Users\\user\\.bgos-agent\\55\\run-agent.vbs')!, /--keep-alive", 0, True\)\r\n$/)
  calls.length = 0
  wrapped = 0
  const registered = await installProductSupervisor({ ...base, platform: 'win32', start: false, run } as any)
  assert.equal(registered.ok, true)
  assert.deepEqual(calls.map((c) => [c.file, c.args[c.args.length - 1]]), [['powershell.exe', 'probe'], ['powershell.exe', 'probe-legacy'], ['powershell.exe', 'install']], 'registered, not started')
  for (const c of calls) assert.equal(c.opts?.timeoutMs, RESTART_EXEC_TIMEOUT_MS, `${actionOf(c)} is bounded (no start)`)
  assert.equal(wrapped, 1, 'the win32 install (no start) runs inside run, once')
  calls.length = 0
  const posix = await installProductSupervisor({ ...base, platform: 'darwin', home: '/Users/kc', env: { PATH: '/usr/bin' }, nodePath: '/opt/homebrew/bin/node', pluginRoot: '/root', cwd: '/Users/kc/hoai-agents/wolf' } as any)
  // bgos-agent printed no `service note:` line: no notes ride out.
  assert.deepEqual(posix, { ok: true, message: 'installed', notes: [] })
  assert.deepEqual(calls.map((c) => [c.file, ...c.args]), [['bash', '/root/bin/bgos-agent', 'install', '--assistant', '55', '--dir', '/Users/kc/hoai-agents/wolf', '--always-on', '--no-clone']])
  assert.equal(calls[0]!.opts.env.PATH, '/opt/homebrew/bin:/usr/bin')
  assert.equal(calls[0]!.opts.timeoutMs, INSTALL_TIMEOUT_MS)
  assert.deepEqual(await installProductSupervisor({ ...base, platform: 'linux', pluginRoot: null } as any), { ok: false, message: 'plugin_root_unknown' })
})

test('supervise: a cleared agent with no supervisor gets exactly ONE bgos-agent install from the CURRENT plugin root', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'none' }, { id: '300', cwd: GURU, service: 'none' }])
  const rec = recorder({ ps: IDLE_PS })
  const { ctx } = ctxFor(fs, rec, fakeClock())
  const report = await runKeepAliveSweep(ctx as any)
  const bash = rec.calls.filter((c) => c.file === 'bash')
  assert.deepEqual(bash.map((c) => c.args), [[`${ROOT}/bin/bgos-agent`, 'install', '--assistant', '912', '--dir', AVA, '--always-on', '--no-clone']])
  assert.equal(bash[0]!.opts.timeoutMs, INSTALL_TIMEOUT_MS)
  assert.deepEqual(supervisorInstallCommand({ pluginRoot: ROOT, assistantId: '912', cwd: AVA }), { file: 'bash', args: bash[0]!.args })
  // 300 is on disk but the backend did not clear it: nothing, not even a report row.
  assert.deepEqual(report.agents.map((a: any) => [a.id, a.state, a.reason ?? null]), [['912', 'installing', 'installed']])
  assert.deepEqual(rec.kills, [])
})

test('supervise (supervisor F3): the install runs with the agent\'s own node dir (its launch recipe) and the watcher\'s node dir FIRST on PATH, so it bakes the node the agent really uses', async () => {
  const NVM = `${HOME}/.nvm/versions/node/v22.1.0/bin`
  const fs = machine([{ id: '912', cwd: AVA, service: 'none' }])
  fs.writeFile(
    `${HOME}/.bgos-agent/912/launch.json`,
    JSON.stringify(buildLaunchRecipe({ assistantId: '912', cwd: AVA, argv: [], installMethod: 'marketplace', pluginRoot: OLD_ROOT, node: `${NVM}/node`, startedAt: 'x', pid: null })),
  )
  fs.writeFile(`${NVM}/node`, '')
  const rec = recorder({ ps: IDLE_PS })
  // An upgraded watcher keeps the fixed service PATH it was installed with: no nvm on it.
  await runKeepAliveSweep(ctxFor(fs, rec, fakeClock(), { nodePath: '/opt/watcher-node/bin/node', env: { PATH: '/usr/local/bin:/usr/bin:/bin' } }).ctx as any)
  const bash = rec.calls.filter((c) => c.file === 'bash')
  assert.equal(bash.length, 1)
  assert.equal(bash[0]!.opts.env.PATH, `${NVM}:/opt/watcher-node/bin:/usr/local/bin:/usr/bin:/bin`)
  // A recipe node that is gone is not put on PATH; a dir already there is not repeated.
  const gone = machine([{ id: '912', cwd: AVA, service: 'none' }])
  gone.writeFile(
    `${HOME}/.bgos-agent/912/launch.json`,
    JSON.stringify(buildLaunchRecipe({ assistantId: '912', cwd: AVA, argv: [], installMethod: 'marketplace', pluginRoot: OLD_ROOT, node: `${NVM}/node`, startedAt: 'x', pid: null })),
  )
  const rec2 = recorder({ ps: IDLE_PS })
  await runKeepAliveSweep(ctxFor(gone, rec2, fakeClock(), { nodePath: '/usr/local/bin/node', env: { PATH: '/usr/local/bin:/usr/bin' } }).ctx as any)
  assert.equal(rec2.calls.find((c) => c.file === 'bash')!.opts.env.PATH, '/usr/local/bin:/usr/bin')
})

test('supervise: no known folder is needs_first_launch; a verified bespoke keepalive is supervised (never a second supervisor, G11)', async () => {
  const fs = machine([{ id: '912', cwd: null, service: 'none' }, { id: '7', cwd: GURU, service: 'none', keepalive: { pid: 47, claudePid: 57 } }])
  const rec = recorder({ ps: IDLE_PS })
  const { ctx } = ctxFor(fs, rec, fakeClock(), { execSync: execSyncFor({ 57: 'claude' }) })
  const report = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(report.agents.map((a: any) => [a.id, a.state, a.reason ?? null]), [['7', 'supervised', 'keepalive'], ['912', 'needs_first_launch', 'no_known_folder']])
  assert.equal(rec.calls.filter((c) => c.file === 'bash').length, 0)
})

test('supervise (G11): a keepalive.json whose script is alive but whose claude is between two relaunches is supervised: no install beside it', async () => {
  // 47 (the script) is alive; 58 (the claude it names) has just exited.
  const fs = machine([{ id: '7', cwd: GURU, service: 'none', keepalive: { pid: 47, claudePid: 58 } }])
  const rec = recorder({ ps: IDLE_PS })
  const { ctx } = ctxFor(fs, rec, fakeClock(), { execSync: execSyncFor({ 57: 'claude' }) })
  const report = await runKeepAliveSweep(ctx as any)
  assert.equal(rec.calls.filter((c) => c.file === 'bash').length, 0, 'no second supervisor racing the bespoke loop')
  assert.deepEqual(report.agents.map((a: any) => [a.id, a.state, a.reason]), [['7', 'supervised', 'keepalive']])
})

test('restart (G11): an update for a keepalive that is declared but NOT verified waits: no SIGTERM, no service kick, no relaunch of our own', async () => {
  // The bespoke loop has relaunched claude as 57; keepalive.json still names the old 58.
  const fs = machine([{ id: '7', cwd: GURU, service: 'none', keepalive: { pid: 47, claudePid: 58 }, state: { pid: 4100, claudePid: 57 } }])
  const ps = [psLine(1, 0, '/sbin/launchd'), psLine(47, 1, '/bin/bash keepalive.sh'), psLine(57, 47, 'claude --x')].join('\n')
  const rec = recorder({ ps })
  const { ctx } = ctxFor(fs, rec, fakeClock(), { execSync: execSyncFor({ 57: 'claude' }) })
  const report = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(rec.kills, [])
  assert.deepEqual(rec.spawns, [], 'never a second session from the recipe')
  assert.deepEqual(rec.calls.filter((c) => c.file !== 'ps'), [])
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['update_pending', 'keepalive_unverified']])
  assert.equal(JSON.parse(fs.files.get(keepAliveStatePath(HOME))!).agents['7'].attempts, 0, 'no attempt spent')
})

test('supervise: a failed install is reported (scrubbed, bounded) and retried at most once an hour; one install per sweep', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'none' }, { id: '7', cwd: GURU, service: 'none' }])
  const rec = recorder({ ps: IDLE_PS, bashCode: 1 })
  const clock = fakeClock()
  const { ctx } = ctxFor(fs, rec, clock, { scrub: (l: string) => l.split(HOME).join('~') })
  const first = await runKeepAliveSweep(ctx as any)
  assert.equal(rec.calls.filter((c) => c.file === 'bash').length, 1, 'one install per sweep')
  const byId = Object.fromEntries(first.agents.map((a: any) => [a.id, a]))
  assert.equal(byId['7'].state, 'failed')
  assert.match(byId['7'].reason, /^install_failed:bgos-agent install rc 1: x no \.mcp\.json in ~\/hoai-agents\/guru/)
  assert.equal(byId['7'].reason.includes(HOME), false, 'the home path never leaves the machine')
  assert.ok(byId['7'].reason.length <= 120)
  assert.equal(byId['912'].reason, 'one_install_per_sweep')
  clock.advance(30 * MIN)
  await runKeepAliveSweep(ctx as any)
  // 7 waits out its hour; 912 gets its turn.
  assert.deepEqual(rec.calls.filter((c) => c.file === 'bash').map((c) => c.args[3]), ['7', '912'])
  clock.advance(31 * MIN)
  await runKeepAliveSweep(ctx as any)
  assert.deepEqual(rec.calls.filter((c) => c.file === 'bash').map((c) => c.args[3]), ['7', '912', '7'], 'retried after an hour')
})

// -- the safe moment ----------------------------------------------------------------------------

test('safe moment: a background job under claude => waiting_idle background_job and NO restart (finding 9)', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }])
  const rec = recorder({ ps: JOB_PS })
  const { ctx } = ctxFor(fs, rec, fakeClock())
  const report = await runKeepAliveSweep(ctx as any)
  // The heartbeat also says since when the update has waited (it landed at 18:30) and when its deadline falls.
  assert.deepEqual(report.agents, [{ id: '912', state: 'waiting_idle', reason: 'background_job', since: new Date(T0).toISOString(), pending: 'update', pendingSince: '2026-10-06T18:30:00.000Z', deadlineAt: '2026-10-07T00:30:00.000Z' }])
  assert.deepEqual(rec.calls.filter((c) => c.file !== 'ps').map((c) => c.file), [], 'no launchctl, no bash')
  assert.deepEqual(rec.kills, [])
})

test('safe moment: an unreadable process table never restarts (process_tree_unreadable)', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }])
  const rec = recorder({ ps: null })
  const { ctx } = ctxFor(fs, rec, fakeClock())
  const report = await runKeepAliveSweep(ctx as any)
  assert.equal(report.agents[0].reason, 'process_tree_unreadable')
  assert.equal(rec.calls.some((c) => c.file === 'launchctl'), false)
})

test('safe moment: a turn in flight waits; after 24 h of waiting the entry carries waitingSince ("or ask")', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: { turnInFlight: true } }])
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  const { ctx } = ctxFor(fs, rec, clock)
  const first = await runKeepAliveSweep(ctx as any)
  // `pending: update` (design 6 and 13): the app offers Restart now only for an
  // entry that says the wait is for an update.
  assert.deepEqual(first.agents[0], { id: '912', state: 'waiting_idle', reason: 'turn_in_flight', since: new Date(T0).toISOString(), pending: 'update', pendingSince: '2026-10-06T18:30:00.000Z', deadlineAt: '2026-10-07T00:30:00.000Z' })
  clock.advance(25 * 60 * MIN)
  fs.writeFile(`${HOME}/.bgos-plugin-state/912/agent-state.json`, stateBody('912', clock.now(), { turnInFlight: true }))
  const later = await runKeepAliveSweep(ctx as any)
  assert.equal(later.agents[0].waitingSince, new Date(T0).toISOString())
  assert.equal(later.agents[0].pending, 'update')
  // The heartbeat between sweeps reads the same entry from the saved state.
  assert.deepEqual(readKeepAliveReport({ home: HOME, fs, now: clock.now() }).agents[0], later.agents[0])
  assert.equal(rec.calls.some((c) => c.file === 'launchctl'), false)
})

test('safe moment: a running thread turn or By the way fork holds an update, and the restart goes ahead once the work is over', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: { threadWork: 1 } }])
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const { ctx } = ctxFor(fs, rec, clock)
  const held = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(held.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'thread_work']])
  assert.equal(rec.calls.some((c) => c.file === 'launchctl'), false)
  assert.deepEqual(rec.kills, [])
  fs.writeFile(`${HOME}/.bgos-plugin-state/912/agent-state.json`, stateBody('912', clock.now(), { threadWork: 0 }))
  const free = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(free.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
  assert.deepEqual(rec.calls.filter((c) => c.file === 'launchctl').map((c) => c.args), KICKSTART_912)
})

test('safe moment: a daemon from before thread work publishes no count, and the sweep reads that as none, as it always has', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }])
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const { ctx } = ctxFor(fs, rec, clock)
  const report = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
})

test('safe moment: a turn flag that has been quiet for 3 h with no job under claude is stale: the NORMAL restart path, never a kill', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: { turnInFlight: true, lastActivityAt: new Date(T0 - 180 * MIN).toISOString() } }])
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const { ctx } = ctxFor(fs, rec, clock)
  const report = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(rec.calls.filter((c) => c.file === 'launchctl').map((c) => c.args), KICKSTART_912)
  assert.deepEqual(rec.kills, [])
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
  // The same flag with a job still running under claude is a live turn.
  const busy = machine([{ id: '912', cwd: AVA, service: 'canonical', state: { turnInFlight: true, lastActivityAt: new Date(T0 - 180 * MIN).toISOString() } }])
  const busyRec = recorder({ ps: JOB_PS })
  const held = await runKeepAliveSweep(ctxFor(busy, busyRec, fakeClock()).ctx as any)
  assert.deepEqual(held.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'turn_in_flight']])
  assert.equal(busyRec.calls.some((c) => c.file === 'launchctl'), false)
})

test('safe moment: a fresh state WITHOUT the hook turn signal is judged by the legacy 30 min window (its turnInFlight=false is unknown, not idle)', async () => {
  const quiet15 = { lastActivityAt: new Date(T0 - 15 * MIN).toISOString() }
  const unsignalled = machine([{ id: '912', cwd: AVA, service: 'canonical', state: { ...quiet15, turnSignal: 'none' } }])
  const held = recorder({ ps: IDLE_PS })
  const report = await runKeepAliveSweep(ctxFor(unsignalled, held, fakeClock()).ctx as any)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'recent_activity']])
  assert.equal(held.calls.some((c) => c.file === 'launchctl'), false)
  // The same quiet with the signal is idle: the 10 min window.
  const signalled = machine([{ id: '912', cwd: AVA, service: 'canonical', state: quiet15 }])
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  answerProbes(signalled, clock, ['912'])
  const ok = await runKeepAliveSweep(ctxFor(signalled, rec, clock).ctx as any)
  assert.deepEqual(ok.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
})

// -- restart -------------------------------------------------------------------------------------

test('restart: idle + update_pending => restart through the canonical service, then verify the channel is live', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }])
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const { ctx } = ctxFor(fs, rec, clock)
  const report = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(rec.calls.filter((c) => c.file === 'launchctl').map((c) => c.args), KICKSTART_912)
  assert.equal(fs.files.has(`${HOME}/.bgos-agent/912/probe-requested.json`), true, 'the boot hello probe was asked for')
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
  const saved = JSON.parse(fs.files.get(keepAliveStatePath(HOME))!)
  assert.equal(saved.agents['912'].attempts, 1)
  assert.equal(saved.agents['912'].target, '0.62.1')
  // An update restart is stamped on its own field; the recovery stamp is untouched.
  assert.equal(saved.agents['912'].lastUpdateRestartAt, new Date(T0).toISOString())
  assert.equal(saved.agents['912'].lastRestartAt, undefined)
  assert.equal('updateRestartNotSentAt' in saved.agents['912'], false, 'it went out: no mark of one that may not have')
  assert.deepEqual(rec.kills, [])
  // The job bin/bgos-agent installs now carries this HOME's id (board row d6198bb6): the same
  // restart, read back and kicked under that label.
  const scoped = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }], { scoped: true })
  const scopedRec = recorder({ ps: IDLE_PS })
  const scopedClock = fakeClock()
  answerProbes(scoped, scopedClock, ['912'])
  const scopedReport = await runKeepAliveSweep(ctxFor(scoped, scopedRec, scopedClock).ctx as any)
  assert.deepEqual(scopedRec.calls.filter((c) => c.file === 'launchctl').map((c) => c.args), [['print', `gui/501/ai.bgos.agent.912.home-${HID}`], ['kickstart', '-k', `gui/501/ai.bgos.agent.912.home-${HID}`]])
  assert.deepEqual(scopedReport.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
})

// -- The installed start script follows the plugin (lib/run-sh-refresh.mjs) --------------------------

const REAL_BGOS_AGENT = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'bgos-agent'), 'utf8')
const OLD_RUN_SH_BODY = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'run-sh', '0.92.53.body.sh'), 'utf8')
const runShOf = (id: string, body: string) =>
  `#!/usr/bin/env bash\n# Auto-generated by bgos-agent: the always-on supervisor, generation 2.\nsd=${HOME}/.bgos-agent/${id}\nid=${id}\nnode_bin=/usr/local/bin/node\ntopology=marketplace\nplugin_key=hoai@hoai\nclone_root=''\nsock=hoai-${id}-home-${HID}\n${body}`
const runShPath = (id: string) => `${HOME}/.bgos-agent/${id}/run.sh`

for (const platform of ['darwin', 'linux']) {
  test(`start script (${platform}): a kept agent installed with 0.92.53 gets this version's run.sh in place, and nothing is restarted for it`, async () => {
    const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: { runningVersion: '0.62.1' } }], { platform, bgosAgent: REAL_BGOS_AGENT, scoped: true })
    fs.writeFile(runShPath('912'), runShOf('912', OLD_RUN_SH_BODY))
    const rec = recorder({ ps: IDLE_PS })
    const { ctx } = ctxFor(fs, rec, fakeClock())
    await runKeepAliveSweep({ ...ctx, platform } as any)
    assert.equal(fs.readFile(runShPath('912')), runShOf('912', runShTemplate(REAL_BGOS_AGENT)!))
    assert.notEqual(runShTemplate(REAL_BGOS_AGENT), OLD_RUN_SH_BODY)
    assert.equal(rec.calls.some((c) => c.args.includes('kickstart') || c.args.includes('restart') || c.file === 'bash'), false)
    assert.deepEqual(rec.kills, [])
  })
}

test('start script: an update\'s own restart already reads the new run.sh', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }], { bgosAgent: REAL_BGOS_AGENT, scoped: true })
  fs.writeFile(runShPath('912'), runShOf('912', OLD_RUN_SH_BODY))
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const { ctx } = ctxFor(fs, rec, clock)
  let atRestart: string | null = null
  const exec = (ctx as any).exec
  const watched = async (file: string, args: string[], opts: unknown) => {
    if (args.includes('kickstart')) atRestart = fs.readFile(runShPath('912'))
    return exec(file, args, opts)
  }
  const report = await runKeepAliveSweep({ ...ctx, exec: watched } as any)
  assert.deepEqual(report.agents.map((a: any) => a.state), ['restarted'])
  assert.equal(atRestart, runShOf('912', runShTemplate(REAL_BGOS_AGENT)!))
})

test('start script: an agent the owner does not keep running is never touched, and neither is a script changed by hand', async () => {
  const fs = machine(
    [
      { id: '912', cwd: AVA, service: 'canonical', state: { runningVersion: '0.62.1' } },
      { id: '913', cwd: GURU, service: 'canonical', state: { runningVersion: '0.62.1' } },
    ],
    { bgosAgent: REAL_BGOS_AGENT, scoped: true },
  )
  const mine = `${runShOf('912', OLD_RUN_SH_BODY)}# mine\n`
  fs.writeFile(runShPath('912'), mine)
  fs.writeFile(runShPath('913'), runShOf('913', OLD_RUN_SH_BODY))
  const { ctx } = ctxFor(fs, recorder({ ps: IDLE_PS }), fakeClock())
  await runKeepAliveSweep(ctx as any)
  assert.equal(fs.readFile(runShPath('912')), mine)
  assert.equal(fs.readFile(runShPath('913')), runShOf('913', OLD_RUN_SH_BODY))
})

test('start script: one from an older supervisor, or with no service of ours to start it, is left for the reinstall', async () => {
  const fs = machine(
    [
      { id: '912', cwd: AVA, service: 'canonical', generation: '1', state: { runningVersion: '0.62.1' } },
      { id: '913', cwd: GURU, service: 'none', state: { runningVersion: '0.62.1' } },
    ],
    { bgosAgent: REAL_BGOS_AGENT, scoped: true },
  )
  fs.writeFile(`${HOME}/.bgos-agent/913/supervisor-generation`, '2\n')
  for (const id of ['912', '913']) fs.writeFile(runShPath(id), runShOf(id, OLD_RUN_SH_BODY))
  const { ctx } = ctxFor(fs, recorder({ ps: IDLE_PS }), fakeClock(), {
    fetchKeepAlive: consent({ enabled: true, enabledAt: 'e', assistantIds: [912, 913] }).fetchKeepAlive,
  })
  await runKeepAliveSweep(ctx as any)
  for (const id of ['912', '913']) assert.equal(fs.readFile(runShPath(id)), runShOf(id, OLD_RUN_SH_BODY), id)
})

/** run.sh's singleton wait, as it rewrites launch-status every 5 s (bin/bgos-agent). */
function waitingBehind(fs: MemoryFs, id: string, at: number, outcome = 'waiting-for-incumbent pids=5912 ') {
  const path = `${HOME}/.bgos-agent/${id}/launch-status`
  fs.writeFile(path, `2026-10-06 19:00:00 outcome=${outcome}\n`)
  fs.touch(path, at)
}

test('restart (D4): a live hoai launcher with the canonical supervisor waiting behind it is restarted through the MARKER, never a kickstart of the waiting run.sh', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }])
  // The person's own `hoai` (pid 4100, claude's parent) holds the folder; run.sh waits.
  fs.writeFile(`${HOME}/.bgos-agent/912/supervisor.json`, JSON.stringify({ pid: 4100, capabilities: ['relaunch'], startedAt: 'x' }))
  waitingBehind(fs, '912', T0 - 5_000)
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const { ctx } = ctxFor(fs, rec, clock)
  const report = await runKeepAliveSweep(ctx as any)
  assert.equal(fs.files.get(`${HOME}/.bgos-agent/912/restart-requested.json`), '{}')
  assert.equal(rec.calls.some((c) => c.file === 'launchctl'), false)
  assert.deepEqual(rec.kills, [])
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'marker']])
})

test('restart (design): the canonical v2 service\'s OWN live hoai is restarted through the service (hoai itself moves onto the installed code), never only its claude', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }])
  fs.writeFile(`${HOME}/.bgos-agent/912/supervisor.json`, JSON.stringify({ pid: 3000, capabilities: ['relaunch'], startedAt: 'x' }))
  const ps = [
    psLine(1, 0, '/sbin/launchd'),
    psLine(2900, 1, `tmux -L hoai-912 new-session -d -s hoai-912 -x 200 -y 50 -c ${AVA} /usr/bin/env HOAI_SUPERVISED=1 node ${OLD_ROOT}/bin/hoai-core.mjs`),
    psLine(3000, 2900, `node ${OLD_ROOT}/bin/hoai-core.mjs`),
    psLine(5912, 3000, 'claude --resume 8c1f0000-0000-4000-8000-000000000001'),
    psLine(4912, 5912, `node ${OLD_ROOT}/server.ts`),
  ].join('\n')
  const rec = recorder({ ps })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const report = await runKeepAliveSweep(ctxFor(fs, rec, clock, { pidAlive: (pid: number) => [3000, 4912, 5912].includes(pid) }).ctx as any)
  assert.deepEqual(rec.calls.filter((c) => c.file === 'launchctl').map((c) => c.args), KICKSTART_912)
  assert.equal(fs.files.has(`${HOME}/.bgos-agent/912/restart-requested.json`), false)
  assert.equal(rec.calls.filter((c) => c.file === 'ps').length, 1, 'the sweep hands its own listing to the ladder')
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
  // The job bin/bgos-agent installs now carries this HOME's id, and so does the tmux socket and
  // session its run.sh starts hoai on (board row d6198bb6). HID is watcherHomeId('/Users/kc',
  // 'darwin'), pinned as the literal 5156882f: the sweep judges the socket for the ROW's platform
  // (launcherIsServiceChild takes it), whatever host runs this file. The same own live hoai is
  // read back and kicked under that label, never only its claude.
  const scoped = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }], { scoped: true })
  scoped.writeFile(`${HOME}/.bgos-agent/912/supervisor.json`, JSON.stringify({ pid: 3000, capabilities: ['relaunch'], startedAt: 'x' }))
  const scopedPs = [
    psLine(1, 0, '/sbin/launchd'),
    psLine(2900, 1, `tmux -L hoai-912-home-5156882f new-session -d -s hoai-912-home-5156882f -x 200 -y 50 -c ${AVA} /usr/bin/env HOAI_SUPERVISED=1 node ${OLD_ROOT}/bin/hoai-core.mjs`),
    psLine(3000, 2900, `node ${OLD_ROOT}/bin/hoai-core.mjs`),
    psLine(5912, 3000, 'claude --resume 8c1f0000-0000-4000-8000-000000000001'),
    psLine(4912, 5912, `node ${OLD_ROOT}/server.ts`),
  ].join('\n')
  const scopedRec = recorder({ ps: scopedPs })
  const scopedClock = fakeClock()
  answerProbes(scoped, scopedClock, ['912'])
  const scopedReport = await runKeepAliveSweep(ctxFor(scoped, scopedRec, scopedClock, { pidAlive: (pid: number) => [3000, 4912, 5912].includes(pid) }).ctx as any)
  assert.deepEqual(scopedRec.calls.filter((c) => c.file === 'launchctl').map((c) => c.args), [['print', 'gui/501/ai.bgos.agent.912.home-5156882f'], ['kickstart', '-k', 'gui/501/ai.bgos.agent.912.home-5156882f']])
  assert.equal(scoped.files.has(`${HOME}/.bgos-agent/912/restart-requested.json`), false, 'scoped: no marker')
  assert.equal(scopedRec.calls.filter((c) => c.file === 'ps').length, 1, 'scoped: the sweep hands its own listing to the ladder')
  assert.deepEqual(scopedReport.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
})

test('restart (design): a job the agent started on its OWN tmux server (`tmux new-session -d`, outside claude\'s tree) keeps the marker: the service restart would kill that server, and the job with it', async () => {
  for (const platform of ['darwin', 'linux']) {
    const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }], { platform })
    fs.writeFile(`${HOME}/.bgos-agent/912/supervisor.json`, JSON.stringify({ pid: 3000, capabilities: ['relaunch'], startedAt: 'x' }))
    const ps = [
      psLine(1, 0, platform === 'linux' ? '/sbin/init' : '/sbin/launchd', undefined, 0),
      psLine(2900, 1, platform === 'linux' ? 'tmux: server (/tmp/tmux-501/hoai-912)' : `tmux -L hoai-912 new-session -d -s hoai-912 -x 200 -y 50 -c ${AVA} /usr/bin/env HOAI_SUPERVISED=1 node ${OLD_ROOT}/bin/hoai-core.mjs`),
      psLine(3000, 2900, `node ${OLD_ROOT}/bin/hoai-core.mjs`),
      psLine(5912, 3000, 'claude --resume 8c1f0000-0000-4000-8000-000000000001'),
      psLine(4912, 5912, `node ${OLD_ROOT}/server.ts`),
      psLine(6100, 2900, 'npm run dev'),
    ].join('\n')
    const rec = recorder({ ps, systemctlShow: `MainPID=1000\nControlGroup=/user.slice/bgos-agent-912.service\n` })
    const clock = fakeClock()
    answerProbes(fs, clock, ['912'])
    const report = await runKeepAliveSweep(ctxFor(fs, rec, clock, { platform, pidAlive: (pid: number) => [3000, 4912, 5912, 6100].includes(pid) }).ctx as any)
    assert.equal(rec.calls.some((c) => c.file === 'launchctl' || (c.file === 'systemctl' && c.args.includes('restart'))), false, `${platform}: no service restart over the job`)
    assert.equal(fs.files.get(`${HOME}/.bgos-agent/912/restart-requested.json`), '{}', `${platform}: claude alone restarts`)
    assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'marker']], platform)
  }
})

test('restart (D4): a plain hand-run claude the canonical supervisor waits behind is waiting_idle manual_session: no restart, no kill, no attempt spent', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }])
  waitingBehind(fs, '912', T0 - 5_000)
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  const { ctx } = ctxFor(fs, rec, clock)
  for (let sweep = 0; sweep < 4; sweep++) {
    waitingBehind(fs, '912', clock.now() - 5_000)
    fs.writeFile(`${HOME}/.bgos-plugin-state/912/agent-state.json`, stateBody('912', clock.now()))
    const report = await runKeepAliveSweep(ctx as any)
    // No pending (review 3 F3): a plain restart cannot end this wait, so the app offers none.
    assert.deepEqual(report.agents, [{ id: '912', state: 'waiting_idle', reason: 'manual_session', since: new Date(T0).toISOString() }], `sweep ${sweep}`)
    clock.advance(31 * MIN)
  }
  assert.deepEqual(rec.calls.filter((c) => c.file !== 'ps' && c.file !== 'lsof'), [], 'no launchctl, no bash')
  assert.deepEqual(rec.kills, [])
  assert.equal(fs.files.has(`${HOME}/.bgos-agent/912/restart-requested.json`), false)
  assert.equal(JSON.parse(fs.files.get(keepAliveStatePath(HOME))!).agents['912'].attempts, 0)
})

test('restart (D4): a generation 1 supervisor waiting behind a hand-run claude is still UPGRADED (the reinstall never touches that session, and the takeover then resumes the pin)', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', generation: null, state: { runningVersion: '0.62.1' } }])
  waitingBehind(fs, '912', T0 - 5_000)
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const report = await runKeepAliveSweep(ctxFor(fs, rec, clock).ctx as any)
  assert.deepEqual(rec.calls.filter((c) => c.file === 'bash').map((c) => c.args[1]), ['install'])
  assert.deepEqual(rec.kills, [])
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'reinstall']])
})

test('restart (D4): a launch-status that is not a FRESH wait does not hold the restart (run.sh has moved on, or died waiting)', async () => {
  for (const [name, outcome, age] of [
    ['an old wait', 'waiting-for-incumbent pids=5912 ', 10 * MIN],
    ['a fresh status that is not a wait', 'starting compact=on', 5_000],
  ] as Array<[string, string, number]>) {
    const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }])
    waitingBehind(fs, '912', T0 - age, outcome)
    const rec = recorder({ ps: IDLE_PS })
    const clock = fakeClock()
    answerProbes(fs, clock, ['912'])
    const report = await runKeepAliveSweep(ctxFor(fs, rec, clock).ctx as any)
    assert.deepEqual(rec.calls.filter((c) => c.file === 'launchctl').map((c) => c.args), KICKSTART_912, name)
    assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']], name)
  }
})

test('restart: a verified keepalive is restarted by SIGTERM to its claudePid ONLY', async () => {
  const fs = machine([{ id: '7', cwd: GURU, service: 'none', keepalive: { pid: 47, claudePid: 57 }, state: { claudePid: 57, pid: 47 } }])
  const ps = [psLine(1, 0, '/sbin/launchd'), psLine(57, 1, 'claude --x'), psLine(47, 1, '/bin/bash keepalive.sh')].join('\n')
  const rec = recorder({ ps })
  const clock = fakeClock()
  answerProbes(fs, clock, ['7'])
  const { ctx } = ctxFor(fs, rec, clock, { execSync: execSyncFor({ 57: 'claude' }) })
  const report = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(rec.kills, [[57, 'SIGTERM']])
  assert.deepEqual(rec.calls.filter((c) => c.file !== 'ps').map((c) => c.file), [], 'no launchctl, no bash, no lsof')
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'keepalive']])
})

test('restart (F6): a keepalive.json whose claudePid is a live claude that is NOT this agent\'s (a reused pid) is never signalled: keepalive_unverified', async () => {
  // The agent's own claude is 60 (its daemon says so); the stale marker still names 57, now a person's claude elsewhere.
  const fs = machine([{ id: '7', cwd: GURU, service: 'none', keepalive: { pid: 47, claudePid: 57 }, state: { claudePid: 60, pid: 4100 } }])
  const ps = [psLine(1, 0, '/sbin/launchd'), psLine(47, 1, '/bin/bash keepalive.sh'), psLine(60, 47, 'claude --x'), psLine(4000, 1, 'zsh'), psLine(57, 4000, 'claude --y')].join('\n')
  const rec = recorder({ ps })
  const procs: Array<[number, number, number, string]> = [[1, 0, 0, '9-00:00:00'], [47, 1, 501, '02:00:00'], [60, 47, 501, '01:00:00'], [4000, 1, 501, '03:00:00'], [57, 4000, 501, '01:30:00']]
  const { ctx } = ctxFor(fs, rec, fakeClock(), { execSync: execSyncFor({ 57: 'claude', 60: 'claude' }, procs), pidAlive: (pid: number) => [47, 57, 60, 4100, 4000].includes(pid) })
  const report = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(rec.kills, [], 'never a SIGTERM to a claude that is not provably this agent\'s')
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['update_pending', 'keepalive_unverified']])
})

test('restart (F6): the keepalive is verified again right before its SIGTERM; a claude pid that stopped being this agent\'s while the sweep ran is not signalled', async () => {
  const FIVE = `${HOME}/hoai-agents/five`
  const fs = machine([
    { id: '5', cwd: FIVE, service: 'none' },
    { id: '7', cwd: GURU, service: 'none', keepalive: { pid: 47, claudePid: 57 }, state: { claudePid: 57, pid: 47 } },
  ])
  const ps = [psLine(1, 0, '/sbin/launchd'), psLine(57, 1, 'claude --x'), psLine(47, 1, '/bin/bash keepalive.sh')].join('\n')
  const rec = recorder({ ps })
  // While agent 5's install ran, claude 57 exited and its pid went to a tmux server.
  const before = execSyncFor({ 57: 'claude' })
  const after = execSyncFor({ 57: 'tmux' })
  const execSync = (file: string, args: string[]) => (rec.calls.some((c) => c.file === 'bash') ? after : before)(file, args)
  const { ctx } = ctxFor(fs, rec, fakeClock(), { execSync, fetchKeepAlive: consent({ enabled: true, enabledAt: 'e', assistantIds: [5, 7] }).fetchKeepAlive })
  const report = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(rec.calls.filter((c) => c.file === 'bash').map((c) => c.args[3]), ['5'])
  assert.deepEqual(rec.kills, [])
  assert.deepEqual(report.agents.map((a: any) => [a.id, a.state, a.reason]), [['5', 'installing', 'installed'], ['7', 'update_pending', 'keepalive_unverified']])
})

test('restart: a canonical generation 1 supervisor is upgraded by a reinstall at an idle moment, then verified', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', generation: null, state: { runningVersion: '0.62.1' } }])
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const { ctx } = ctxFor(fs, rec, clock)
  const report = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(rec.calls.filter((c) => c.file === 'bash').map((c) => c.args), [[`${ROOT}/bin/bgos-agent`, 'install', '--assistant', '912', '--dir', AVA, '--always-on', '--no-clone']])
  assert.equal(rec.calls.some((c) => c.file === 'launchctl'), false)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'reinstall']])
})

test('a v1 bin/bgos-agent at the current root is never used: no install, no upgrade (it would restart onto a FRESH session, finding 7)', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', generation: null, state: { runningVersion: '0.62.1' } }, { id: '7', cwd: GURU, service: 'none' }], { bgosAgent: BGOS_AGENT_V1 })
  const rec = recorder({ ps: IDLE_PS })
  const { ctx } = ctxFor(fs, rec, fakeClock())
  const report = await runKeepAliveSweep(ctx as any)
  assert.equal(rec.calls.some((c) => c.file === 'bash'), false)
  assert.deepEqual(report.agents.map((a: any) => [a.id, a.state, a.reason]), [
    ['7', 'failed', 'supervisor_v2_unavailable'],
    ['912', 'upgrade_pending', 'supervisor_v2_unavailable'],
  ])
})

test('restart: a daemon too old to publish its state is judged by time (claude found by cwd, started before the install landed, 30 min quiet)', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: null }], { lastUpdated: '2026-10-06T18:30:00.000Z' })
  // claude 5912 started 18:00 local, the install landed 18:30Z: the test pins local
  // time to the same instant as the fixture's lstart so the comparison is exact.
  const startLocal = new Date(Date.parse('2026-10-06T18:00:00.000Z'))
  const lstart = startLocal.toString().replace(/^(\w{3}) (\w{3}) (\d{2}) (\d{4}) (\d{2}:\d{2}:\d{2}).*$/, (_m, wd, mon, d, y, t) => `${wd} ${mon} ${String(Number(d)).padStart(2, ' ')} ${t} ${y}`)
  const ps = [psLine(1, 0, '/sbin/launchd'), psLine(5912, 4100, 'claude --x', lstart)].join('\n')
  const rec = recorder({ ps, lsof: `p5912\nfcwd\nn${AVA}\n` })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const { ctx } = ctxFor(fs, rec, clock)
  const report = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(rec.calls.filter((c) => c.file === 'lsof').map((c) => c.args), [['-a', '-d', 'cwd', '-p', '5912', '-Fn']])
  assert.deepEqual(rec.calls.filter((c) => c.file === 'launchctl').map((c) => c.args), KICKSTART_912)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
})

test('restart: a legacy daemon with recent activity and no claude visible is NOT treated as stopped', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', generation: null, state: null }])
  fs.writeFile(`${HOME}/.bgos-agent/912/session-id`, '8c1f0000-0000-4000-8000-000000000001\n')
  const events = `${HOME}/.bgos-plugin-state/hooks/8c1f0000-0000-4000-8000-000000000001/events.jsonl`
  fs.writeFile(events, '{}\n')
  fs.touch(events, T0 - 5 * MIN)
  const rec = recorder({ ps: [psLine(1, 0, '/sbin/launchd')].join('\n') })
  const { ctx } = ctxFor(fs, rec, fakeClock())
  const report = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'recent_activity']])
  assert.equal(rec.calls.some((c) => c.file === 'bash'), false, 'no reinstall over a session we could not see')
})

test('safe moment (F3): the process table is read again after an install: a job started while the install ran is seen, never judged on the old table', async () => {
  const FIVE = `${HOME}/hoai-agents/five`
  // 5: canonical, a daemon too old to publish state (its observe takes the first listing);
  // 7: no supervisor (the install runs here, up to 10 min); 912: fresh state, update pending.
  const fs = machine([
    { id: '5', cwd: FIVE, service: 'canonical', state: null },
    { id: '7', cwd: GURU, service: 'none' },
    { id: '912', cwd: AVA, service: 'canonical', state: {} },
  ])
  const rec = recorder({ ps: IDLE_PS })
  let listings = 0
  const exec = async (file: string, args: readonly string[], o: any = {}) => {
    if (file === 'ps') {
      listings += 1
      // While 7's install ran, 912 started a background monitor.
      const bashRan = rec.calls.some((c) => c.file === 'bash')
      rec.calls.push({ file, args: [...args], opts: o })
      return { code: 0, stdout: bashRan ? JOB_PS : IDLE_PS, stderr: '', error: null, timedOut: false }
    }
    return rec.exec(file, args, o)
  }
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const { ctx } = ctxFor(fs, rec, clock, { exec, fetchKeepAlive: consent({ enabled: true, enabledAt: 'e', assistantIds: [5, 7, 912] }).fetchKeepAlive })
  const report = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(rec.calls.filter((c) => c.file === 'bash').map((c) => c.args[3]), ['7'])
  assert.ok(listings >= 2, 'a fresh listing after the install')
  assert.equal(rec.calls.some((c) => c.file === 'launchctl'), false, 'no kickstart -k over the live job')
  assert.deepEqual(report.agents.map((a: any) => [a.id, a.state, a.reason]).filter((r: any) => r[0] === '912'), [['912', 'waiting_idle', 'background_job']])
})

test('state (F8): an act is persisted BEFORE its verify, so a watcher killed mid verify keeps the attempt and the 30 min limit', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }])
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  let release: () => void = () => {}
  const parked = new Promise<void>((resolve) => (release = resolve))
  // verify sleeps between probes: park it there, the moment a kill would land.
  const { ctx } = ctxFor(fs, rec, clock, {
    sleep: async (ms: number) => {
      await parked
      clock.advance(ms)
    },
  })
  const running = runKeepAliveSweep(ctx as any)
  try {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
    assert.deepEqual(rec.calls.filter((c) => c.file === 'launchctl').map((c) => c.args), KICKSTART_912, 'the restart happened (read back, then kicked)')
    const saved = JSON.parse(fs.files.get(keepAliveStatePath(HOME)) ?? '{}')
    assert.equal(saved.agents?.['912']?.attempts, 1, 'the attempt is on disk while verify runs')
    // The update restart's own stamp, which the next update restart waits its 30 min on.
    assert.equal(saved.agents?.['912']?.lastUpdateRestartAt, new Date(T0).toISOString())
    assert.equal(saved.agents?.['912']?.target, '0.62.1')
    assert.equal('updateRestartNotSentAt' in saved.agents['912'], false, 'on disk as gone out, also when the Helper is stopped during the verify')
  } finally {
    release()
    await running
  }
})

test('state (F8): a throw during verify still counts the attempt (counted before the act, never rebuilt from the old record)', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }])
  const rec = recorder({ ps: IDLE_PS })
  const { ctx } = ctxFor(fs, rec, fakeClock(), {
    sleep: async () => {
      throw new Error('boom')
    },
  })
  const report = await runKeepAliveSweep(ctx as any)
  assert.match(report.agents[0].reason, /^internal_error:boom/)
  const saved = JSON.parse(fs.files.get(keepAliveStatePath(HOME))!)
  assert.equal(saved.agents['912'].attempts, 1)
  assert.equal(saved.agents['912'].lastUpdateRestartAt, new Date(T0).toISOString())
  assert.equal('updateRestartNotSentAt' in saved.agents['912'], false, 'the restart itself went out before that')
})

test('state: a restart is marked as not known to have gone out from before the act, so a throw in it, or a Helper killed in it, never leaves a time that reads as a restart that brought a new session', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }])
  const rec = recorder({ ps: IDLE_PS })
  let during: any = null
  const { ctx } = ctxFor(fs, rec, fakeClock(), {
    exec: async (file: string, args: string[], o: any) => {
      if (file === 'launchctl' && args[0] === 'kickstart') {
        during = JSON.parse(fs.files.get(keepAliveStatePath(HOME))!).agents['912']
        throw new Error('boom')
      }
      return rec.exec(file, args, o)
    },
  })
  const report = await runKeepAliveSweep(ctx as any)
  assert.equal(report.agents[0].state, 'failed')
  assert.deepEqual([during.lastUpdateRestartAt, during.updateRestartNotSentAt], [new Date(T0).toISOString(), new Date(T0).toISOString()], 'on disk before the act')
  const saved = JSON.parse(fs.files.get(keepAliveStatePath(HOME))!).agents['912']
  assert.deepEqual([saved.lastUpdateRestartAt, saved.updateRestartNotSentAt], [new Date(T0).toISOString(), new Date(T0).toISOString()])
})

test('state (F8): a supervisor install is on disk BEFORE it runs, so a watcher killed mid install waits out the retry hour instead of installing again at once', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'none' }])
  const rec = recorder({ ps: IDLE_PS })
  let duringInstall: string | null = null
  const exec = async (file: string, args: readonly string[], o: any = {}) => {
    // What a kill at this moment (bun install running) would leave on disk.
    if (file === 'bash') duringInstall = fs.files.get(keepAliveStatePath(HOME)) ?? null
    return rec.exec(file, args, o)
  }
  await runKeepAliveSweep(ctxFor(fs, rec, fakeClock(), { exec }).ctx as any)
  assert.equal(rec.calls.filter((c) => c.file === 'bash').length, 1)
  const saved = JSON.parse(duringInstall ?? '{}')
  assert.equal(saved.agents?.['912']?.lastInstallAt, new Date(T0).toISOString(), 'the install is recorded before bgos-agent runs')
  assert.deepEqual([saved.agents?.['912']?.state, saved.agents?.['912']?.reason], ['installing', 'install_in_progress'])
  // The watcher died there: the next start reads that file, and does not install again within the hour.
  const killed = machine([{ id: '912', cwd: AVA, service: 'none' }])
  killed.writeFile(keepAliveStatePath(HOME), duringInstall!)
  const again = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  clock.advance(5 * MIN)
  const report = await runKeepAliveSweep(ctxFor(killed, again, clock).ctx as any)
  assert.deepEqual(again.calls.filter((c) => c.file === 'bash'), [])
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['installing', 'install_retry_wait']])
})

test('online (F8): a long sweep keeps the watcher online: keepOnline between agents, through a long install, and through verify', { timeout: 10_000 }, async () => {
  const fs = machine([
    { id: '7', cwd: GURU, service: 'none' },
    { id: '912', cwd: AVA, service: 'canonical', state: {} },
  ])
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  // The install takes 5 minutes of (fake) wall time.
  let installDone: () => void = () => {}
  const installAt = { start: 0 }
  clock.onSleep((_ms, at) => {
    if (installAt.start && at - installAt.start >= 5 * MIN) installDone()
  })
  const exec = async (file: string, args: readonly string[], o: any = {}) => {
    if (file === 'bash') {
      rec.calls.push({ file, args: [...args], opts: o })
      installAt.start = clock.now()
      await new Promise<void>((resolve) => (installDone = resolve))
      return { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
    }
    return rec.exec(file, args, o)
  }
  const touches: Array<[string, number]> = []
  let phase = 'start'
  const keepOnline = async () => {
    touches.push([phase, clock.now()])
  }
  answerProbes(fs, clock, [])
  const { ctx } = ctxFor(fs, rec, clock, { exec, keepOnline, verifyTimeoutMs: 120_000, fetchKeepAlive: consent({ enabled: true, enabledAt: 'e', assistantIds: [7, 912] }).fetchKeepAlive })
  clock.onSleep(() => {
    phase = rec.calls.some((c) => c.file === 'launchctl' && c.args[0] === 'kickstart') ? 'verify' : rec.calls.some((c) => c.file === 'bash') ? 'install' : 'start'
  })
  await runKeepAliveSweep(ctx as any)
  assert.equal(rec.calls.filter((c) => c.file === 'bash').length, 1)
  assert.deepEqual(rec.calls.filter((c) => c.file === 'launchctl').map((c) => c.args), KICKSTART_912)
  const during = (name: string) => touches.filter(([p]) => p === name).length
  assert.ok(during('install') >= 5, `touched through the 5 min install (${during('install')})`)
  assert.ok(during('verify') >= 1, `touched through the 2 min verify (${during('verify')})`)
  // No gap between two touches (or the sweep start) long enough to leave the backend's 3 min online window.
  const stamps = [T0, ...touches.map(([, at]) => at)]
  for (let i = 1; i < stamps.length; i++) assert.ok(stamps[i]! - stamps[i - 1]! < 3 * MIN, `gap ${i}`)
})

test('online (F8): an install that ends on a later event loop turn (a real child process) still ends the sweep when the sleep resolves at once: the keepOnline ticks are bounded, never a microtask loop that starves it', async () => {
  const fs = machine([{ id: '7', cwd: GURU, service: 'none' }])
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  let ticks = 0
  const sleep = async (ms: number) => {
    ticks += 1
    // Only so the defect fails this test instead of hanging the file.
    if (ticks > 2000) throw new Error('keepOnline never stopped ticking')
    await clock.sleep(ms)
  }
  const exec = async (file: string, args: readonly string[], o: any = {}) => {
    if (file !== 'bash') return rec.exec(file, args, o)
    rec.calls.push({ file, args: [...args], opts: o })
    // Settles on a macrotask, as a real child's exit does: a loop that only
    // ever awaits resolved promises never lets this run.
    return new Promise((resolve) => setImmediate(() => resolve({ code: 0, stdout: '', stderr: '', error: null, timedOut: false })))
  }
  let touches = 0
  const keepOnline = async () => {
    touches += 1
  }
  const report = await runKeepAliveSweep(ctxFor(fs, rec, clock, { exec, sleep, keepOnline, fetchKeepAlive: consent({ enabled: true, enabledAt: 'e', assistantIds: [7] }).fetchKeepAlive }).ctx as any)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['installing', 'installed']])
  assert.equal(ticks, Math.ceil(INSTALL_TIMEOUT_MS / KEEP_ONLINE_TICK_MS) + 1, 'ticks for as long as the install may take, then only waits')
  assert.ok(touches >= ticks, `kept online through every tick (${touches})`)
})

test('online (F8): a service restart that takes long (systemd stopping a slow cgroup, up to 90 s) keeps the watcher online through it, and the bound is the restart\'s own', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }])
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  // The read back (launchctl print) and then the kickstart each return 100 s
  // (fake) after they started, or, for a sweep that never ticks the clock while
  // it waits (the defect), after a real 200 ms, so the defect fails this test
  // instead of hanging it. Both run inside one keep-online wait (the restart's),
  // whose bound must cover both: a bound of one command's time limit (7 ticks of
  // 20 s) stops ticking 40 s into the kickstart.
  let release: (() => void) | null = null
  let commandAt = 0
  clock.onSleep((_ms, at) => {
    if (release && at - commandAt >= 100_000) release()
  })
  /** When each slow command started and returned, on the fake clock. */
  const spans: Record<string, { from: number; to: number }> = {}
  const slow = async (name: string) => {
    commandAt = clock.now()
    await new Promise<void>((resolve) => {
      release = resolve
      setTimeout(resolve, 200)
    })
    release = null
    spans[name] = { from: commandAt, to: clock.now() }
  }
  const exec = async (file: string, args: readonly string[], o: any = {}) => {
    if (file === 'launchctl' && args[0] === 'print') {
      await slow('print')
      // Then answered (and recorded) as the recorder answers it: this HOME's own job.
      return rec.exec(file, args, o)
    }
    if (file !== 'launchctl' || args[0] !== 'kickstart') return rec.exec(file, args, o)
    rec.calls.push({ file, args: [...args], opts: o })
    await slow('kickstart')
    return { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
  }
  const touches: number[] = []
  const keepOnline = async () => {
    touches.push(clock.now())
  }
  answerProbes(fs, clock, ['912'])
  const report = await runKeepAliveSweep(ctxFor(fs, rec, clock, { exec, keepOnline }).ctx as any)
  assert.deepEqual(rec.calls.filter((c) => c.file === 'launchctl').map((c) => c.args), KICKSTART_912)
  // Every command of the restart is bounded on its own: the read back (launchctl print) and the kickstart.
  for (const c of rec.calls.filter((c) => c.file === 'launchctl')) assert.equal(c.opts?.timeoutMs, RESTART_EXEC_TIMEOUT_MS, `launchctl ${c.args[0]} is bounded`)
  const { print, kickstart } = spans
  assert.ok(print && kickstart, `both commands ran slow (${JSON.stringify(spans)})`)
  const within = (from: number, to: number) => touches.filter((at) => at > from && at <= to).length
  const inPrint = within(print.from, kickstart.from)
  const inKick = within(kickstart.from, kickstart.to)
  assert.ok(inPrint + inKick >= 9, `touched through both commands, about 200 s (${inPrint} + ${inKick})`)
  assert.ok(inPrint >= 4, `touched every 20 s through the 100 s read back (${inPrint})`)
  assert.ok(inKick >= 4, `touched every 20 s through the 100 s kickstart (${inKick})`)
  // Each one took its 100 s on the fake clock: the sweep kept ticking through both.
  assert.ok(print.to - print.from >= 100_000, `the read back took its 100 s (${print.to - print.from} ms)`)
  assert.ok(kickstart.to - kickstart.from >= 100_000, `the kickstart took its 100 s (${kickstart.to - kickstart.from} ms)`)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
})

// -- F1: a cwd lookup that failed or spelled the folder differently is never "not running" ----------

test('F1: a cwd lookup that FAILED is unknown, never "stopped": a generation 1 supervisor over a live claude with a job is not reinstalled', async () => {
  for (const [name, lsof] of [
    ['lsof exit 1 with nothing printed', { lsofCode: 1, lsof: '' }],
    ['lsof timed out', { lsofCode: null, lsof: '' }],
    ['lsof answered, but not for our live claude', { lsofCode: 0, lsof: '' }],
  ] as Array<[string, Record<string, unknown>]>) {
    const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', generation: null, state: null }])
    const rec = recorder({ ps: JOB_PS, ...lsof })
    const report = await runKeepAliveSweep(ctxFor(fs, rec, fakeClock()).ctx as any)
    assert.deepEqual(rec.calls.filter((c) => c.file === 'bash'), [], `${name}: no reinstall over the job`)
    assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'process_tree_unreadable']], name)
  }
})

test('F1: the folder is compared by its realpath (the kernel reports the physical path): the job under that claude is seen', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', generation: null, state: null }])
  const rec = recorder({ ps: JOB_PS, lsof: `p5912\nfcwd\nn/Volumes/Data${AVA}\n` })
  const realpath = (path: string) => (path === AVA ? `/Volumes/Data${AVA}` : path)
  const report = await runKeepAliveSweep(ctxFor(fs, rec, fakeClock(), { realpath }).ctx as any)
  assert.deepEqual(rec.calls.filter((c) => c.file === 'bash'), [])
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'background_job']])
  // The wait is for the generation 2 upgrade: the app never offers it a plain restart.
  assert.equal(report.agents[0].pending, 'upgrade')
})

test('F1: another user\'s claude (its cwd is not ours to read) never makes this agent unknown; with no claude of ours it is really stopped', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', generation: null, state: null }])
  const ps = [psLine(1, 0, '/sbin/launchd', undefined, 0), psLine(1618, 1, 'claude --x', undefined, 502)].join('\n')
  const rec = recorder({ ps, lsofCode: 1, lsof: '' })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const report = await runKeepAliveSweep(ctxFor(fs, rec, clock, { pidAlive: (pid: number) => pid === 1618 }).ctx as any)
  assert.deepEqual(rec.calls.filter((c) => c.file === 'bash').map((c) => c.args[1]), ['install'])
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'reinstall']])
})

test('F1: a daemon too old to publish its state still holds the pairing lock: its claude (the one above it) is the agent\'s, no cwd needed', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', generation: null, state: null }])
  fs.writeFile(`${HOME}/.bgos-agent/credentials-912.json.lock`, JSON.stringify({ pid: 4912, heartbeatAt: T0 - 3_000, bootedAt: T0 - 60 * MIN }))
  // lsof cannot help at all, yet the job under the lock holder's claude is found.
  const rec = recorder({ ps: JOB_PS, lsofCode: 1, lsof: '' })
  const report = await runKeepAliveSweep(ctxFor(fs, rec, fakeClock()).ctx as any)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'background_job']])
  assert.equal(rec.calls.some((c) => c.file === 'lsof'), false, 'no cwd lookup needed')
  assert.deepEqual(rec.calls.filter((c) => c.file === 'bash'), [])
  // A lock nobody has stamped for 10 minutes names no live daemon (its pid may be anyone's now).
  fs.writeFile(`${HOME}/.bgos-agent/credentials-912.json.lock`, JSON.stringify({ pid: 4912, heartbeatAt: T0 - 10 * MIN }))
  const stale = recorder({ ps: JOB_PS, lsofCode: 1, lsof: '' })
  const staleReport = await runKeepAliveSweep(ctxFor(fs, stale, fakeClock()).ctx as any)
  assert.deepEqual(staleReport.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'process_tree_unreadable']])
  assert.equal(stale.calls.some((c) => c.file === 'lsof'), true, 'back to the cwd lookup')
})

test('F1 hardening: a LIVE pairing-lock daemon with no recognisable claude above it and none in its folder is UNKNOWN (waits), never stopped: nothing is reinstalled under it', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', generation: null, state: null }])
  fs.writeFile(`${HOME}/.bgos-agent/credentials-912.json.lock`, JSON.stringify({ pid: 4300, heartbeatAt: T0 - 3_000, bootedAt: T0 - 60 * MIN }))
  // The daemon runs under something the watcher does not recognise as claude.
  const ps = [psLine(1, 0, '/sbin/launchd', undefined, 0), psLine(4200, 1, '/opt/tools/agent-wrapper --session'), psLine(4300, 4200, `node ${OLD_ROOT}/server.ts`)].join('\n')
  const rec = recorder({ ps, lsofCode: 1, lsof: '' })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const report = await runKeepAliveSweep(ctxFor(fs, rec, clock, { pidAlive: (pid: number) => pid === 4300 || pid === 4200 }).ctx as any)
  assert.deepEqual(rec.calls.filter((c) => c.file === 'bash' || c.file === 'launchctl'), [], 'no reinstall, no restart under a live daemon')
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'process_tree_unreadable']])
  // The same table with a lock nobody stamps any more: no live daemon, really stopped.
  fs.writeFile(`${HOME}/.bgos-agent/credentials-912.json.lock`, JSON.stringify({ pid: 4300, heartbeatAt: T0 - 10 * MIN }))
  const stale = recorder({ ps, lsofCode: 1, lsof: '' })
  const staleClock = fakeClock()
  answerProbes(fs, staleClock, ['912'])
  const stopped = await runKeepAliveSweep(ctxFor(fs, stale, staleClock, { pidAlive: (pid: number) => pid === 4300 || pid === 4200 }).ctx as any)
  assert.deepEqual(stale.calls.filter((c) => c.file === 'bash').map((c) => c.args[1]), ['install'])
  assert.deepEqual(stopped.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'reinstall']])
})

// -- F5: a systemd restart kills the unit's whole cgroup, so a job orphaned out of claude's tree counts --------

const CGROUP = '/user.slice/user-501.slice/user@501.service/app.slice/bgos-agent-912.service'
const UNIT_SHOW = `MainPID=1000\nControlGroup=${CGROUP}\n`

/** A v2 unit: run.sh 1000 (main) waiting on tmux; tmux server 2900 > hoai-core 3000 > claude 5912 > daemon 4912. */
function unitTable(orphan: boolean, tmuxTitle = 'tmux: server (/tmp/tmux-501/hoai-912)') {
  const rows = [
    psLine(1, 0, '/sbin/init', undefined, 0),
    psLine(900, 1, '/lib/systemd/systemd --user'),
    psLine(1000, 900, `/bin/bash ${HOME}/.bgos-agent/912/run.sh`),
    psLine(1100, 1000, 'sleep 5'),
    psLine(2900, 900, tmuxTitle),
    psLine(3000, 2900, `node ${OLD_ROOT}/bin/hoai-core.mjs`),
    psLine(5912, 3000, 'claude --resume x'),
    psLine(4912, 5912, `node ${OLD_ROOT}/server.ts`),
  ]
  // `nohup python monitor.py &` from a Bash tool call: its shell exited, systemd --user reaped it.
  if (orphan) rows.push(psLine(7000, 900, 'python monitor.py'))
  const members = [1000, 1100, 2900, 3000, 5912, 4912, ...(orphan ? [7000] : [])]
  return { ps: rows.join('\n'), procs: `${members.join('\n')}\n` }
}

test('F5 (linux): a background job orphaned out of claude\'s tree but still in the unit\'s cgroup holds a service restart (systemd would kill it): background_job', async () => {
  const busy = unitTable(true)
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }], { platform: 'linux' })
  fs.writeFile(`/sys/fs/cgroup${CGROUP}/cgroup.procs`, busy.procs)
  const rec = recorder({ ps: busy.ps, systemctlShow: UNIT_SHOW })
  const report = await runKeepAliveSweep(ctxFor(fs, rec, fakeClock(), { platform: 'linux' }).ctx as any)
  assert.equal(rec.calls.some((c) => c.file === 'systemctl' && c.args.includes('restart')), false, 'no systemctl --user restart over the job')
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'background_job']])
  // The same unit with nothing outside the supervisor and claude restarts.
  const idle = unitTable(false)
  const quiet = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }], { platform: 'linux' })
  quiet.writeFile(`/sys/fs/cgroup${CGROUP}/cgroup.procs`, idle.procs)
  const ok = recorder({ ps: idle.ps, systemctlShow: UNIT_SHOW })
  const clock = fakeClock()
  answerProbes(quiet, clock, ['912'])
  const done = await runKeepAliveSweep(ctxFor(quiet, ok, clock, { platform: 'linux' }).ctx as any)
  assert.deepEqual(ok.calls.filter((c) => c.file === 'systemctl' && c.args.includes('restart')).map((c) => c.args), [['--user', 'restart', 'bgos-agent-912']])
  // Its cgroup is read, then its registration is read back (read only, board row d6198bb6), then it restarts.
  assert.deepEqual(ok.calls.filter((c) => c.file === 'systemctl').map((c) => c.args), [
    ['--user', 'show', '-p', 'MainPID', '-p', 'ControlGroup', 'bgos-agent-912'],
    ['--user', 'show', '--property=LoadState,ActiveState,FragmentPath,WorkingDirectory,Environment', 'bgos-agent-912'],
    ['--user', 'restart', 'bgos-agent-912'],
  ])
  assert.deepEqual(done.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
  // The unit bin/bgos-agent installs now carries this HOME's id (board row d6198bb6), and so does
  // the tmux socket its run.sh starts hoai on: the same cgroup read, read back and restart, under that name.
  const SCOPED_CGROUP = `/user.slice/user-501.slice/user@501.service/app.slice/bgos-agent-912-home-${HID}.service`
  const scopedTable = unitTable(false, `tmux: server (/tmp/tmux-501/hoai-912-home-${HID})`)
  const scopedFs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }], { platform: 'linux', scoped: true })
  scopedFs.writeFile(`/sys/fs/cgroup${SCOPED_CGROUP}/cgroup.procs`, scopedTable.procs)
  const scopedRec = recorder({ ps: scopedTable.ps, systemctlShow: `MainPID=1000\nControlGroup=${SCOPED_CGROUP}\n` })
  const scopedClock = fakeClock()
  answerProbes(scopedFs, scopedClock, ['912'])
  const scopedDone = await runKeepAliveSweep(ctxFor(scopedFs, scopedRec, scopedClock, { platform: 'linux' }).ctx as any)
  assert.deepEqual(scopedRec.calls.filter((c) => c.file === 'systemctl').map((c) => c.args), [
    ['--user', 'show', '-p', 'MainPID', '-p', 'ControlGroup', `bgos-agent-912-home-${HID}`],
    ['--user', 'show', '--property=LoadState,ActiveState,FragmentPath,WorkingDirectory,Environment', `bgos-agent-912-home-${HID}`],
    ['--user', 'restart', `bgos-agent-912-home-${HID}`],
  ])
  assert.deepEqual(scopedDone.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
  // A tmux whose title says nothing about its socket is still claude's ancestor in the group: accounted, not a job.
  const plain = unitTable(false, 'tmux')
  const plainFs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }], { platform: 'linux' })
  plainFs.writeFile(`/sys/fs/cgroup${CGROUP}/cgroup.procs`, plain.procs)
  const plainRec = recorder({ ps: plain.ps, systemctlShow: UNIT_SHOW })
  const plainClock = fakeClock()
  answerProbes(plainFs, plainClock, ['912'])
  const plainReport = await runKeepAliveSweep(ctxFor(plainFs, plainRec, plainClock, { platform: 'linux' }).ctx as any)
  assert.deepEqual(plainReport.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
})

test('F5 (linux): a generation 1 unit is not reinstalled (its active unit restarted) over an orphaned job; a cgroup that cannot be read is unreadable, never "no job"', async () => {
  const gen1 = [
    psLine(1, 0, '/sbin/init', undefined, 0),
    psLine(900, 1, '/lib/systemd/systemd --user'),
    psLine(1000, 900, `/bin/bash ${HOME}/.bgos-agent/912/run.sh`),
    psLine(1050, 1000, `expect ${HOME}/.bgos-agent/912/run.expect`),
    psLine(5912, 1050, 'claude --x'),
    psLine(7000, 900, 'python monitor.py'),
  ].join('\n')
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', generation: null, state: { runningVersion: '0.62.1' } }], { platform: 'linux' })
  fs.writeFile(`/sys/fs/cgroup${CGROUP}/cgroup.procs`, '1000\n1050\n5912\n7000\n')
  const rec = recorder({ ps: gen1, systemctlShow: UNIT_SHOW })
  const report = await runKeepAliveSweep(ctxFor(fs, rec, fakeClock(), { platform: 'linux' }).ctx as any)
  assert.deepEqual(rec.calls.filter((c) => c.file === 'bash'), [])
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'background_job']])
  const blind = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }], { platform: 'linux' })
  const noBus = recorder({ ps: unitTable(false).ps, systemctlShow: null })
  const unread = await runKeepAliveSweep(ctxFor(blind, noBus, fakeClock(), { platform: 'linux' }).ctx as any)
  assert.equal(noBus.calls.some((c) => c.file === 'systemctl' && c.args.includes('restart')), false)
  // The bus is down for every `systemctl --user show` (the recorder fails the read back too): the
  // cgroup read is the one systemctl call, and its failure alone holds the restart.
  assert.deepEqual(noBus.calls.filter((c) => c.file === 'systemctl').map((c) => c.args), [['--user', 'show', '-p', 'MainPID', '-p', 'ControlGroup', 'bgos-agent-912']])
  assert.deepEqual(unread.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'process_tree_unreadable']])
})

test('F5 (linux): a stray in the cgroup of a unit whose OWN hoai is live restarts claude through the MARKER (the stray lives on), never waits for good', async () => {
  // A daemonized process the agent left behind (an ssh ControlPersist master,
  // a gpg-agent, a `nohup` dev server): reparented to systemd --user, still in
  // the unit's cgroup, and it may live for ever. The service restart would
  // kill it; the marker SIGTERMs only claude, exactly as for a person's hoai.
  const busy = unitTable(true)
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }], { platform: 'linux' })
  fs.writeFile(`/sys/fs/cgroup${CGROUP}/cgroup.procs`, busy.procs)
  fs.writeFile(`${HOME}/.bgos-agent/912/supervisor.json`, JSON.stringify({ pid: 3000, capabilities: ['relaunch'], startedAt: 'x' }))
  const rec = recorder({ ps: busy.ps, systemctlShow: UNIT_SHOW })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const report = await runKeepAliveSweep(ctxFor(fs, rec, clock, { platform: 'linux', pidAlive: (pid: number) => [3000, 4912, 5912, 7000].includes(pid) }).ctx as any)
  assert.equal(rec.calls.some((c) => c.file === 'systemctl' && c.args.includes('restart')), false, 'no systemctl --user restart over the stray')
  assert.equal(fs.files.get(`${HOME}/.bgos-agent/912/restart-requested.json`), '{}', 'claude alone restarts')
  assert.deepEqual(rec.kills, [], 'the stray is never signalled')
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'marker']])
  // The same group with nothing outside the supervisor and claude keeps the service restart (hoai itself moves).
  const idle = unitTable(false)
  const quiet = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }], { platform: 'linux' })
  quiet.writeFile(`/sys/fs/cgroup${CGROUP}/cgroup.procs`, idle.procs)
  quiet.writeFile(`${HOME}/.bgos-agent/912/supervisor.json`, JSON.stringify({ pid: 3000, capabilities: ['relaunch'], startedAt: 'x' }))
  const ok = recorder({ ps: idle.ps, systemctlShow: UNIT_SHOW })
  const okClock = fakeClock()
  answerProbes(quiet, okClock, ['912'])
  const done = await runKeepAliveSweep(ctxFor(quiet, ok, okClock, { platform: 'linux', pidAlive: (pid: number) => [3000, 4912, 5912].includes(pid) }).ctx as any)
  assert.deepEqual(ok.calls.filter((c) => c.file === 'systemctl' && c.args.includes('restart')).map((c) => c.args), [['--user', 'restart', 'bgos-agent-912']])
  assert.deepEqual(done.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
  // The unit bin/bgos-agent installs now carries this HOME's id, and so does the tmux socket its
  // run.sh starts hoai on (board row d6198bb6). The hid 5156882f is watcherHomeId('/Users/kc',
  // 'linux'), pinned as a literal: the sweep judges the socket for the ROW's platform
  // (launcherIsServiceChild takes it), whatever host runs this file. The same two cases, under that name.
  const SCOPED_UNIT = 'bgos-agent-912-home-5156882f'
  const SCOPED_CGROUP = `/user.slice/user-501.slice/user@501.service/app.slice/${SCOPED_UNIT}.service`
  const SCOPED_TMUX = 'tmux: server (/tmp/tmux-501/hoai-912-home-5156882f)'
  const scopedBusy = unitTable(true, SCOPED_TMUX)
  const scopedFs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }], { platform: 'linux', scoped: true })
  scopedFs.writeFile(`/sys/fs/cgroup${SCOPED_CGROUP}/cgroup.procs`, scopedBusy.procs)
  scopedFs.writeFile(`${HOME}/.bgos-agent/912/supervisor.json`, JSON.stringify({ pid: 3000, capabilities: ['relaunch'], startedAt: 'x' }))
  const scopedRec = recorder({ ps: scopedBusy.ps, systemctlShow: `MainPID=1000\nControlGroup=${SCOPED_CGROUP}\n` })
  const scopedClock = fakeClock()
  answerProbes(scopedFs, scopedClock, ['912'])
  const scopedReport = await runKeepAliveSweep(ctxFor(scopedFs, scopedRec, scopedClock, { platform: 'linux', pidAlive: (pid: number) => [3000, 4912, 5912, 7000].includes(pid) }).ctx as any)
  // Its cgroup is read under the scoped name; the stray holds the service restart, so nothing is read back or restarted.
  assert.deepEqual(scopedRec.calls.filter((c) => c.file === 'systemctl').map((c) => c.args), [['--user', 'show', '-p', 'MainPID', '-p', 'ControlGroup', SCOPED_UNIT]])
  assert.equal(scopedFs.files.get(`${HOME}/.bgos-agent/912/restart-requested.json`), '{}', 'scoped: claude alone restarts')
  assert.deepEqual(scopedRec.kills, [], 'scoped: the stray is never signalled')
  assert.deepEqual(scopedReport.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'marker']])
  const scopedIdle = unitTable(false, SCOPED_TMUX)
  const scopedQuiet = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }], { platform: 'linux', scoped: true })
  scopedQuiet.writeFile(`/sys/fs/cgroup${SCOPED_CGROUP}/cgroup.procs`, scopedIdle.procs)
  scopedQuiet.writeFile(`${HOME}/.bgos-agent/912/supervisor.json`, JSON.stringify({ pid: 3000, capabilities: ['relaunch'], startedAt: 'x' }))
  const scopedOk = recorder({ ps: scopedIdle.ps, systemctlShow: `MainPID=1000\nControlGroup=${SCOPED_CGROUP}\n` })
  const scopedOkClock = fakeClock()
  answerProbes(scopedQuiet, scopedOkClock, ['912'])
  const scopedDone = await runKeepAliveSweep(ctxFor(scopedQuiet, scopedOk, scopedOkClock, { platform: 'linux', pidAlive: (pid: number) => [3000, 4912, 5912].includes(pid) }).ctx as any)
  assert.deepEqual(scopedOk.calls.filter((c) => c.file === 'systemctl').map((c) => c.args), [
    ['--user', 'show', '-p', 'MainPID', '-p', 'ControlGroup', SCOPED_UNIT],
    ['--user', 'show', '--property=LoadState,ActiveState,FragmentPath,WorkingDirectory,Environment', SCOPED_UNIT],
    ['--user', 'restart', SCOPED_UNIT],
  ])
  assert.equal(scopedQuiet.files.has(`${HOME}/.bgos-agent/912/restart-requested.json`), false, 'scoped: no marker')
  assert.deepEqual(scopedDone.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
})

// -- gates -------------------------------------------------------------------------------------------

test('gates: one restart per sweep; the second pending agent waits its turn', async () => {
  const fs = machine([
    { id: '912', cwd: AVA, service: 'canonical', state: {} },
    { id: '7', cwd: GURU, service: 'canonical', state: { pid: 47, claudePid: 57 } },
  ])
  const ps = [IDLE_PS, psLine(57, 1, 'claude --y')].join('\n')
  const rec = recorder({ ps })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912', '7'])
  const { ctx } = ctxFor(fs, rec, clock)
  const report = await runKeepAliveSweep(ctx as any)
  // Agent 7 alone is read back and kicked; 912 is not even read back.
  assert.deepEqual(rec.calls.filter((c) => c.file === 'launchctl').map((c) => c.args), [['print', 'gui/501/ai.bgos.agent.7'], ['kickstart', '-k', 'gui/501/ai.bgos.agent.7']])
  assert.deepEqual(report.agents.map((a: any) => [a.id, a.state, a.reason]), [['7', 'restarted', 'service'], ['912', 'update_pending', 'one_restart_per_sweep']])
})

test('gates: at most one restart per agent per 30 min, 3 attempts per target version, then failed (visible)', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }])
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  // The daemon never comes back on the new version: verify times out every time.
  const { ctx } = ctxFor(fs, rec, clock, { verifyTimeoutMs: 3_000 })
  const kicks = () => rec.calls.filter((c) => c.file === 'launchctl' && c.args[0] === 'kickstart').length
  const sweepAt = async () => {
    fs.writeFile(`${HOME}/.bgos-plugin-state/912/agent-state.json`, stateBody('912', clock.now()))
    return runKeepAliveSweep(ctx as any)
  }
  const first = await sweepAt()
  assert.equal(kicks(), 1)
  assert.deepEqual(first.agents.map((a: any) => [a.state, a.reason]), [['failed', 'agent_deaf_after_restart']])
  clock.advance(10 * MIN)
  const limited = await sweepAt()
  assert.equal(kicks(), 1)
  assert.deepEqual(limited.agents.map((a: any) => [a.state, a.reason]), [['update_pending', 'restart_rate_limited']])
  clock.advance(21 * MIN)
  await sweepAt()
  clock.advance(31 * MIN)
  await sweepAt()
  assert.equal(kicks(), 3)
  clock.advance(31 * MIN)
  const exhausted = await sweepAt()
  assert.equal(kicks(), 3, 'never a fourth attempt at the same target')
  // Each attempt read its job back first; a limited or exhausted sweep runs no launchctl at all.
  assert.deepEqual(rec.calls.filter((c) => c.file === 'launchctl').map((c) => c.args[0]), ['print', 'kickstart', 'print', 'kickstart', 'print', 'kickstart'])
  assert.deepEqual(exhausted.agents.map((a: any) => [a.state, a.reason]), [['failed', 'attempts_exhausted']])
})

test('gates: once 3 attempts at a target are spent the row is failed attempts_exhausted, busy or idle, and its since holds still', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }])
  const spentAt = new Date(T0 - 5 * 60 * MIN).toISOString()
  fs.writeFile(
    keepAliveStatePath(HOME),
    JSON.stringify({
      schemaVersion: 1,
      enabled: true,
      consentSource: 'live',
      agents: { '912': { state: 'failed', reason: 'attempts_exhausted', since: spentAt, target: '0.62.1', attempts: 3, lastRestartAt: new Date(T0 - 6 * 60 * MIN).toISOString() } },
    }),
  )
  const clock = fakeClock()
  const busy = recorder({ ps: JOB_PS })
  const first = await runKeepAliveSweep(ctxFor(fs, busy, clock).ctx as any)
  assert.deepEqual(first.agents, [{ id: '912', state: 'failed', reason: 'attempts_exhausted', since: spentAt }], 'a background job does not turn it back into waiting_idle')
  clock.advance(1 * MIN)
  fs.writeFile(`${HOME}/.bgos-plugin-state/912/agent-state.json`, stateBody('912', clock.now(), { turnInFlight: true }))
  const turn = await runKeepAliveSweep(ctxFor(fs, recorder({ ps: IDLE_PS }), clock).ctx as any)
  assert.deepEqual(turn.agents, [{ id: '912', state: 'failed', reason: 'attempts_exhausted', since: spentAt }], 'nor does a turn in flight')
  clock.advance(1 * MIN)
  fs.writeFile(`${HOME}/.bgos-plugin-state/912/agent-state.json`, stateBody('912', clock.now()))
  const idle = recorder({ ps: IDLE_PS })
  const quiet = await runKeepAliveSweep(ctxFor(fs, idle, clock).ctx as any)
  assert.deepEqual(quiet.agents, [{ id: '912', state: 'failed', reason: 'attempts_exhausted', since: spentAt }])
  assert.equal([...busy.calls, ...idle.calls].some((c) => c.file === 'launchctl'), false, 'never a fourth attempt')
})

// -- Windows ----------------------------------------------------------------------------------------

const WCWD = 'C:\\Users\\user\\hoai-agents\\agent-a'
const WROOT = 'C:\\Users\\user\\.claude\\plugins\\cache\\hoai\\hoai\\0.62.1'
const WSTATE = 'C:\\Users\\user\\.bgos-agent\\912'

/** The hoai-core.mjs text a --keep-alive launcher carries (bin/hoai-core.mjs RUN_KEEP_ALIVE_FLAGS); an older one never mentions it. */
const HOAI_CORE_KEEP_ALIVE = "export const RUN_KEEP_ALIVE_FLAGS = Object.freeze(['--keep-alive'])\n"
const HOAI_CORE_OLD = "export const RUN_FRESH_FLAGS = Object.freeze(['--new'])\n"

function windowsMachine(extra: Record<string, string> = {}) {
  return memoryFs(
    {
      // A whole plugin root: every file the channel starts from is there (deafwatch names a missing one).
      ...channelFilesAt(WROOT, '\\'),
      [`${WROOT}\\bin\\hoai-core.mjs`]: HOAI_CORE_KEEP_ALIVE,
      [`${WHOME}\\.bgos-agent\\credentials-912.json`]: '{}',
      [`${WSTATE}\\launch.json`]: JSON.stringify(buildLaunchRecipe({ assistantId: '912', cwd: WCWD, argv: [], installMethod: 'marketplace', pluginRoot: WROOT, node: 'node', startedAt: 'x', pid: null })),
      [`${WCWD}\\.bgos-agent-id`]: '912\n',
      [`${WHOME}\\.claude\\plugins\\installed_plugins.json`]: JSON.stringify({ plugins: { 'hoai@hoai': [{ scope: 'user', version: '0.62.1', installPath: WROOT, lastUpdated: '2026-10-06T18:30:00.000Z' }] } }),
      ...extra,
    },
    [WCWD],
  )
}

/** A win32 sweep's context; the recorder's faked Task Scheduler reads this machine's task scripts. */
function windowsCtx(fs: MemoryFs, rec: ReturnType<typeof recorder>, extraIn: Record<string, unknown> = {}) {
  rec.useTaskHost(fs)
  const { clock, ...extra } = extraIn as { clock?: ReturnType<typeof fakeClock> } & Record<string, unknown>
  return ctxFor(fs, rec, clock ?? fakeClock(), {
    home: WHOME,
    platform: 'win32',
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    manifest: { version: '0.62.1', fingerprint: 'f', installedAt: 'x', pluginRoot: WROOT, files: [], claudeConfigDir: null },
    execSync: execSyncFor(),
    ...extra,
  }).ctx
}

const notListing = (c: { file: string; args: string[] }) => c.file !== 'powershell.exe' || !c.args.includes('-Command')
/** What acts on the task: neither the process listing nor the read-only read back (the task script's probe, probe-legacy). */
const acting = (c: { file: string; args: string[] }) => notListing(c) && !readOnlyProbe(c)
/** This HOME's task name for agent 912 (WHID is the id of C:\Users\user). */
const WTASK = `HOAI Agent 912 home-${WHID}`

test('win32: a cleared agent with no supervisor gets the HOAI Agent <id> logon task (files + Register-ScheduledTask), started when it is not running', async () => {
  const fs = windowsMachine()
  // No task registered yet (no supervisor): the read back finds none under either name.
  const rec = recorder({ win32Task: 'absent' })
  const report = await runKeepAliveSweep(windowsCtx(fs, rec) as any)
  assert.equal(fs.files.get(`${WHOME}\\.bgos-agent\\912\\supervisor-generation`), '2\n')
  assert.ok(fs.files.get(`${WHOME}\\.bgos-agent\\912\\run-agent.vbs`)!.includes(`${WROOT}\\bin\\hoai-core.mjs"" --keep-alive`))
  // Read back first (this HOME's name, then the old one), then registered and started under this HOME's name.
  assert.deepEqual(rec.calls.filter(notListing).map((c) => [c.file, c.args[c.args.length - 1]]), [
    ['powershell.exe', 'probe'],
    ['powershell.exe', 'probe-legacy'],
    ['powershell.exe', 'install'],
    ['schtasks.exe', WTASK],
  ])
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['installing', 'installed']])
})

test('win32: the task is registered but NOT started while the agent may be running by hand (fresh state); never a second session', async () => {
  const fs = windowsMachine({ ['C:\\Users\\user\\.bgos-plugin-state\\912\\agent-state.json']: stateBody('912', T0) })
  const rec = recorder({ win32Task: 'absent' })
  await runKeepAliveSweep(windowsCtx(fs, rec) as any)
  assert.deepEqual(rec.calls.filter(notListing).map((c) => [c.file, c.args[c.args.length - 1]]), [['powershell.exe', 'probe'], ['powershell.exe', 'probe-legacy'], ['powershell.exe', 'install']])
})

test('win32 (board row d6198bb6): a task the sweep\'s own install registered is recorded by name once a read back proves it (round 2 H1): the next sweep reads both names back once, and the sweep after reads nothing back (no task script runs at all)', async () => {
  const fs = windowsMachine()
  const rec = recorder({ win32Task: 'absent' })
  const clock = fakeClock()
  const ctx = windowsCtx(fs, rec, { now: clock.now, sleep: clock.sleep, pidAlive: (pid: number) => pid === 777 })
  const first = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(first.agents.map((a: any) => [a.state, a.reason]), [['installing', 'installed']])
  assert.deepEqual(rec.calls.filter(notListing).map((c) => [c.file, c.args[c.args.length - 1]]), [
    ['powershell.exe', 'probe'],
    ['powershell.exe', 'probe-legacy'],
    ['powershell.exe', 'install'],
    ['schtasks.exe', WTASK],
  ])
  // The install read nothing back after it registered: the once-per-agent check is not done yet.
  assert.equal(JSON.parse(fs.files.get(keepAliveStatePath(WHOME))!).agents['912'].taskName, undefined)
  // The launcher that /Run started is up by the next sweep.
  fs.writeFile(`${WSTATE}\\supervisor.json`, JSON.stringify({ pid: 777, capabilities: ['relaunch'] }))
  clock.advance(5 * MIN)
  rec.calls.length = 0
  const second = await runKeepAliveSweep(ctx as any)
  // The check reads this HOME's task back (kept as it is: nothing registered again, nothing started).
  assert.deepEqual(rec.calls.filter(notListing).map((c) => [c.file, c.args[c.args.length - 1]]), [
    ['powershell.exe', 'probe'],
    ['powershell.exe', 'probe-legacy'],
  ])
  assert.deepEqual(second.agents.map((a: any) => [a.state, a.reason]), [['supervised', 'canonical']])
  assert.equal(JSON.parse(fs.files.get(keepAliveStatePath(WHOME))!).agents['912'].taskName, WTASK, 'checked: the name is on the record')
  clock.advance(5 * MIN)
  rec.calls.length = 0
  await runKeepAliveSweep(ctx as any)
  assert.deepEqual(rec.calls.filter((c) => c.file === 'powershell.exe' && c.args.includes('-File')), [], 'no probe, probe-legacy or install once the name is recorded')
  assert.deepEqual(rec.calls.filter(notListing), [], 'nothing acts on the task either')
})

test('win32 (board row d6198bb6, round 2 M2): a sweep install whose read back of the OLD name failed registers NOTHING (that old task may be this HOME\'s): refused by name, tried again after the install hour, and the name recorded only once a read back proves this HOME\'s task', async () => {
  const fs = windowsMachine()
  // No task registered yet, and the install's read back of the old name "HOAI Agent 912" fails once.
  const rec = recorder({ win32Task: 'absent', fail: [{ match: '-Action probe-legacy', code: 1, stderr: 'Get-ScheduledTask : Access is denied.', times: 1 }] })
  const clock = fakeClock()
  const logs: string[] = []
  const ctx = windowsCtx(fs, rec, { now: clock.now, sleep: clock.sleep, pidAlive: (pid: number) => pid === 777, log: (l: string) => logs.push(l) })
  const record = () => JSON.parse(fs.files.get(keepAliveStatePath(WHOME))!).agents['912']
  const first = await runKeepAliveSweep(ctx as any)
  // A second task beside an old one that may be this HOME's could start the agent twice: nothing is registered.
  assert.deepEqual(rec.calls.filter(notListing).map((c) => [c.file, c.args[c.args.length - 1]]), [
    ['powershell.exe', 'probe'],
    ['powershell.exe', 'probe-legacy'],
  ])
  assert.equal(first.agents[0].state, 'failed')
  assert.match(first.agents[0].reason, /^install_failed:refused: the old Scheduled Task "HOAI Agent 912" could not be read back/)
  assert.equal(record().taskName, undefined, 'the old task could not be read back: the once-per-agent check is not done')
  // An hour on, the old name answers (no task under it): this HOME's task is registered and started.
  clock.advance(TASK_CHECK_RETRY_MS)
  rec.calls.length = 0
  const retried = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(retried.agents.map((a: any) => [a.state, a.reason]), [['installing', 'installed']])
  assert.deepEqual(rec.calls.filter(notListing).map((c) => [c.file, c.args[c.args.length - 1]]), [
    ['powershell.exe', 'probe'],
    ['powershell.exe', 'probe-legacy'],
    ['powershell.exe', 'install'],
    ['schtasks.exe', WTASK],
  ])
  assert.equal(record().taskName, undefined, 'the install read nothing back after it registered')
  // The launcher that /Run started is up by the next sweep.
  fs.writeFile(`${WSTATE}\\supervisor.json`, JSON.stringify({ pid: 777, capabilities: ['relaunch'] }))
  clock.advance(5 * MIN)
  rec.calls.length = 0
  const second = await runKeepAliveSweep(ctx as any)
  // The check reads both names back: this HOME's task is kept as it is (nothing registered again,
  // nothing started), and the old name answers (no task under it).
  assert.deepEqual(rec.calls.filter(notListing).map((c) => [c.file, c.args[c.args.length - 1]]), [
    ['powershell.exe', 'probe'],
    ['powershell.exe', 'probe-legacy'],
  ])
  assert.deepEqual(second.agents.map((a: any) => [a.state, a.reason]), [['supervised', 'canonical']])
  assert.equal(record().taskName, WTASK, 'checked: the name is on the record')
  assert.equal(record().lastTaskCheckError, null)
  // Done: the sweep after it reads nothing back.
  clock.advance(5 * MIN)
  rec.calls.length = 0
  await runKeepAliveSweep(ctx as any)
  assert.deepEqual(rec.calls.filter((c) => c.file === 'powershell.exe' && c.args.includes('-File')), [], 'no probe, probe-legacy or install once the name is recorded')
})

test('win32: a canonical task whose launcher is dead and agent stopped is started (schtasks /Run); its launcher follows the CURRENT plugin root', async () => {
  const stale = "' old launcher pointing at 0.62.0\r\n"
  const fs = windowsMachine({ [`${WSTATE}\\run-agent.vbs`]: stale, [`${WSTATE}\\supervisor-generation`]: '2\n' })
  const rec = recorder()
  const report = await runKeepAliveSweep(windowsCtx(fs, rec) as any)
  assert.deepEqual(rec.calls.filter(acting).map((c) => [c.file, ...c.args]), [['schtasks.exe', '/Run', '/TN', WTASK]])
  // Board row d6198bb6: the sweep's once-per-agent check reads the task back (this HOME's own, so it
  // is kept as it is: nothing registered again), and the start reads it back again right before /Run.
  assert.deepEqual(rec.calls.filter(notListing).map((c) => [c.file, c.args[c.args.length - 1]]), [
    ['powershell.exe', 'probe'],
    ['powershell.exe', 'probe-legacy'],
    ['powershell.exe', 'probe'],
    ['schtasks.exe', WTASK],
  ])
  assert.ok(fs.files.get(`${WSTATE}\\run-agent.vbs`)!.includes(`${WROOT}\\bin\\hoai-core.mjs`), 'the vbs was rewritten for the current root')
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['supervised', 'task_started']])
  // A live launcher is left alone.
  const live = windowsMachine({ [`${WSTATE}\\run-agent.vbs`]: stale, [`${WSTATE}\\supervisor.json`]: JSON.stringify({ pid: 777, capabilities: ['relaunch'] }) })
  const quiet = recorder()
  await runKeepAliveSweep(windowsCtx(live, quiet, { pidAlive: (pid: number) => pid === 777 }) as any)
  assert.equal(quiet.calls.some((c) => c.file === 'schtasks.exe'), false)
})

test('saved list, 15 min limit (win32): a stopped agent\'s task is started from a 14 min old list, never from a 16 min old one, and the hold spends no start', async () => {
  for (const [age, runs, row] of [
    [14, 1, ['912', 'supervised', 'task_started']],
    [16, 0, ['912', 'waiting_idle', LIST_OLD]],
  ] as const) {
    const fs = windowsMachine({ [`${WSTATE}\\run-agent.vbs`]: 'x', [`${WSTATE}\\supervisor-generation`]: '2\n' })
    saveList(fs, age * MIN, {}, WHOME)
    const rec = recorder()
    const report = await runKeepAliveSweep(windowsCtx(fs, rec, { fetchKeepAlive: serverDown() }) as any)
    assert.equal(rec.calls.filter((c) => c.file === 'schtasks.exe').length, runs, `${age} min`)
    assert.deepEqual(rowsOf(report), [row], `${age} min`)
    assert.equal(JSON.parse(fs.files.get(keepAliveStatePath(WHOME))!).agents['912'].taskStarts, runs, `${age} min`)
  }
})

test('saved list, 15 min limit (win32): a logon task that is gone is registered again from a 14 min old list, never from a 16 min old one (it would start the agent at the next logon)', async () => {
  for (const [age, registered] of [[14, 1], [16, 0]] as const) {
    const fs = windowsMachine({ [`${WSTATE}\\run-agent.vbs`]: 'x', [`${WSTATE}\\supervisor-generation`]: '2\n', [`${WSTATE}\\supervisor.json`]: JSON.stringify({ pid: 777, capabilities: ['relaunch'] }) })
    saveList(fs, age * MIN, {}, WHOME)
    const rec = recorder({ win32Task: 'absent' })
    await runKeepAliveSweep(windowsCtx(fs, rec, { fetchKeepAlive: serverDown(), pidAlive: (pid: number) => pid === 777 }) as any)
    assert.equal(rec.calls.filter((c) => c.file === 'powershell.exe' && c.args[c.args.length - 1] === 'install').length, registered, `${age} min`)
  }
})

test('online (F8, win32): a task start is kept online through its read backs and its command like a service restart', async () => {
  const fs = windowsMachine({ [`${WSTATE}\\run-agent.vbs`]: "' launcher\r\n", [`${WSTATE}\\supervisor-generation`]: '2\n' })
  // This HOME's task under its OLD name (an agent 0.69.2 installed, not renamed yet). The sweep's
  // once-per-agent rename check failed ten minutes ago (the old task's record could not be read
  // then), so this sweep does not repeat it (TASK_CHECK_RETRY_MS): the start reads both names back
  // itself, this HOME's own (none yet), then the old one (this HOME's now), and starts that.
  fs.writeFile(
    keepAliveStatePath(WHOME),
    JSON.stringify({ schemaVersion: 1, enabled: true, agents: { '912': { lastTaskCheckAt: new Date(T0 - 10 * MIN).toISOString(), lastTaskCheckError: 'old task "HOAI Agent 912" could not be read back' } } }),
  )
  const rec = recorder({ win32Task: 'legacy' })
  const clock = fakeClock()
  // Each read back (probe, then probe-legacy) returns 100 s (fake) after it
  // started and schtasks /Run 60 s (three ticks), or, for a sweep that never
  // ticks the clock while it waits (the defect), after a real 200 ms, so the
  // defect fails this test instead of hanging it. All three run inside one
  // keep-online wait (the start's), whose bound must cover all three: a bound
  // of one command's time limit (7 ticks of 20 s) stops ticking 40 s into the
  // second read back.
  let release: (() => void) | null = null
  let commandAt = 0
  let takes = 0
  clock.onSleep((_ms, at) => {
    if (release && at - commandAt >= takes) release()
  })
  /** When each slow command started and returned, on the fake clock, in order. */
  const spans: Array<{ name: string; from: number; to: number }> = []
  const slow = async (name: string, ms: number) => {
    commandAt = clock.now()
    takes = ms
    await new Promise<void>((resolve) => {
      release = resolve
      setTimeout(resolve, 200)
    })
    release = null
    spans.push({ name, from: commandAt, to: clock.now() })
  }
  const exec = async (file: string, args: readonly string[], o: any = {}) => {
    if (readOnlyProbe({ file, args: [...args] })) await slow(String(args[args.length - 1]), 100_000)
    else if (file === 'schtasks.exe' && args[0] === '/Run') await slow('/Run', 60_000)
    // Then answered (and recorded) by the faked Task Scheduler.
    return rec.exec(file, args, o)
  }
  const touches: number[] = []
  const keepOnline = async () => {
    touches.push(clock.now())
  }
  const report = await runKeepAliveSweep(windowsCtx(fs, rec, { exec, now: clock.now, sleep: clock.sleep, keepOnline }) as any)
  // No rename check this sweep: only the start's read backs, then the old task started by its name.
  assert.deepEqual(rec.calls.filter(notListing).map((c) => [c.file, c.args[c.args.length - 1]]), [
    ['powershell.exe', 'probe'],
    ['powershell.exe', 'probe-legacy'],
    ['schtasks.exe', 'HOAI Agent 912'],
  ])
  assert.deepEqual(rec.calls.filter(acting).map((c) => [c.file, ...c.args]), [['schtasks.exe', '/Run', '/TN', 'HOAI Agent 912']])
  // Every command of the start is bounded on its own.
  for (const c of rec.calls.filter(notListing)) assert.equal(c.opts?.timeoutMs, RESTART_EXEC_TIMEOUT_MS, `${c.file} ${c.args[c.args.length - 1]} is bounded`)
  assert.deepEqual(spans.map((s) => s.name), ['probe', 'probe-legacy', '/Run'])
  const [probe, legacy, run] = spans
  const within = (from: number, to: number) => touches.filter((at) => at > from && at <= to).length
  const inProbe = within(probe.from, legacy.from)
  const inLegacy = within(legacy.from, run.from)
  const inRun = within(run.from, run.to)
  assert.ok(inProbe + inLegacy >= 9, `touched through both read backs, about 200 s (${inProbe} + ${inLegacy})`)
  assert.ok(inProbe >= 4, `touched every 20 s through the 100 s probe (${inProbe})`)
  assert.ok(inLegacy >= 4, `touched every 20 s through the 100 s probe-legacy (${inLegacy})`)
  assert.ok(inRun >= 2, `touched while schtasks ran (${inRun})`)
  // Each one took its time on the fake clock: the sweep kept ticking through all three.
  assert.ok(probe.to - probe.from >= 100_000 && legacy.to - legacy.from >= 100_000, `the read backs took their 100 s (${JSON.stringify(spans)})`)
  assert.ok(run.to - run.from >= 60_000, `schtasks /Run took its 60 s (${run.to - run.from} ms)`)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['supervised', 'task_started']])
})

test('win32: a dead launcher gets the restart limits (1 task start per 30 min, 3 per death episode, then failed task_start_failed); 10 min alive ends the episode', async () => {
  const fs = windowsMachine({
    [`${WSTATE}\\run-agent.vbs`]: "' old launcher\r\n",
    [`${WSTATE}\\supervisor-generation`]: '2\n',
    [`${WSTATE}\\supervisor.json`]: JSON.stringify({ pid: 777, capabilities: ['relaunch'] }),
  })
  const rec = recorder()
  const clock = fakeClock()
  let launcherAlive = false
  const ctx = windowsCtx(fs, rec, { now: clock.now, sleep: clock.sleep, pidAlive: (pid: number) => launcherAlive && pid === 777 })
  const starts = () => rec.calls.filter((c) => c.file === 'schtasks.exe').length
  const sweep = async () => (await runKeepAliveSweep(ctx as any)).agents.map((a: any) => [a.state, a.reason])
  assert.deepEqual(await sweep(), [['supervised', 'task_started']])
  assert.equal(starts(), 1)
  clock.advance(1 * MIN)
  // Board row 69337efa: a start that waits is a wait (with when), never `supervised`.
  assert.deepEqual(await sweep(), [['waiting_idle', 'task_start_rate_limited']])
  assert.equal(starts(), 1, 'not a schtasks /Run every sweep')
  clock.advance(30 * MIN)
  await sweep()
  assert.equal(starts(), 2)
  clock.advance(31 * MIN)
  await sweep()
  assert.equal(starts(), 3)
  clock.advance(31 * MIN)
  assert.deepEqual(await sweep(), [['failed', 'task_start_failed']])
  clock.advance(60 * MIN)
  assert.deepEqual(await sweep(), [['failed', 'task_start_failed']])
  assert.equal(starts(), 3, 'never a fourth start in one launcher death episode')
  const failedSince = JSON.parse(fs.files.get(keepAliveStatePath(WHOME))!).agents['912'].since
  assert.equal(failedSince, new Date(clock.now() - 60 * MIN).toISOString(), 'the failed row holds still')
  // The launcher comes back (a logon, the task's own RestartCount) and stays up 10 minutes: the episode is over.
  launcherAlive = true
  assert.deepEqual(await sweep(), [['supervised', 'canonical']])
  clock.advance(10 * MIN)
  await sweep()
  launcherAlive = false
  clock.advance(1 * MIN)
  assert.deepEqual(await sweep(), [['supervised', 'task_started']])
  assert.equal(starts(), 4)
})

test('win32: a launcher that dies again within 10 minutes of coming back is the SAME death episode', async () => {
  const fs = windowsMachine({
    [`${WSTATE}\\run-agent.vbs`]: "' old launcher\r\n",
    [`${WSTATE}\\supervisor.json`]: JSON.stringify({ pid: 777, capabilities: ['relaunch'] }),
  })
  const rec = recorder()
  const clock = fakeClock()
  let launcherAlive = false
  const ctx = windowsCtx(fs, rec, { now: clock.now, sleep: clock.sleep, pidAlive: (pid: number) => launcherAlive && pid === 777 })
  const starts = () => rec.calls.filter((c) => c.file === 'schtasks.exe').length
  for (let i = 0; i < 3; i++) {
    launcherAlive = false
    await runKeepAliveSweep(ctx as any)
    clock.advance(1 * MIN)
    launcherAlive = true
    await runKeepAliveSweep(ctx as any)
    clock.advance(30 * MIN)
  }
  assert.equal(starts(), 3)
  launcherAlive = false
  const report = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['failed', 'task_start_failed']])
  assert.equal(starts(), 3)
})

test('win32: a CURRENT root whose hoai-core has no --keep-alive gets no task registered (supervisor_v2_unavailable)', async () => {
  const old = { [`${WROOT}\\bin\\hoai-core.mjs`]: HOAI_CORE_OLD }
  // No supervisor yet: no files, no Register-ScheduledTask.
  const fresh = windowsMachine(old)
  const rec = recorder()
  const report = await runKeepAliveSweep(windowsCtx(fresh, rec) as any)
  assert.deepEqual(rec.calls.filter(notListing), [])
  assert.equal(fresh.files.has(`${WSTATE}\\run-agent.vbs`), false)
  assert.equal(fresh.files.has(`${WSTATE}\\install-agent-task.ps1`), false)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['failed', 'supervisor_v2_unavailable']])
})

test('win32: a task whose launcher is dead is never started onto a hoai-core with no --keep-alive, nor repointed at it', async () => {
  const old = { [`${WROOT}\\bin\\hoai-core.mjs`]: HOAI_CORE_OLD }
  // The agent stopped: not started, its vbs left alone.
  const stale = "' old launcher pointing at 0.62.0\r\n"
  const dead = windowsMachine({ ...old, [`${WSTATE}\\run-agent.vbs`]: stale, [`${WSTATE}\\supervisor-generation`]: '2\n' })
  const deadRec = recorder()
  const deadReport = await runKeepAliveSweep(windowsCtx(dead, deadRec) as any)
  assert.deepEqual(deadRec.calls.filter(notListing), [])
  assert.equal(dead.files.get(`${WSTATE}\\run-agent.vbs`), stale)
  assert.deepEqual(deadReport.agents.map((a: any) => [a.state, a.reason]), [['failed', 'supervisor_v2_unavailable']])
})

test('win32: an update at an idle moment with the launcher dead (a schtasks /Run too) is not made onto a hoai-core with no --keep-alive', async () => {
  const old = { [`${WROOT}\\bin\\hoai-core.mjs`]: HOAI_CORE_OLD }
  const stale = "' old launcher pointing at 0.62.0\r\n"
  const pending = windowsMachine({
    ...old,
    [`${WSTATE}\\run-agent.vbs`]: stale,
    ['C:\\Users\\user\\.bgos-plugin-state\\912\\agent-state.json']: stateBody('912', T0),
  })
  const listing = JSON.stringify([
    { ProcessId: 4100, ParentProcessId: 1, CreationDate: T0 - 120 * MIN, CommandLine: 'cmd.exe' },
    { ProcessId: 5912, ParentProcessId: 4100, CreationDate: T0 - 120 * MIN, CommandLine: '"C:\\Users\\user\\.local\\bin\\claude.exe" --x' },
    { ProcessId: 4912, ParentProcessId: 5912, CreationDate: T0 - 120 * MIN, CommandLine: 'node server.ts' },
  ])
  const pendingRec = recorder({ win32Ps: listing })
  const pendingReport = await runKeepAliveSweep(windowsCtx(pending, pendingRec) as any)
  assert.deepEqual(pendingRec.calls.filter(notListing), [])
  assert.deepEqual(pendingReport.agents.map((a: any) => [a.state, a.reason]), [['failed', 'supervisor_v2_unavailable']])
})

// -- F2: Windows finds the agent's claude above its daemon ----------------------------------------------

/** The CIM listing of a Windows agent: claude.exe 5912 > bgos-launch 6000 > daemon 4912, optionally a job. */
function winListing(withJob = false) {
  return JSON.stringify([
    { ProcessId: 4100, ParentProcessId: 1, CreationDate: T0 - 120 * MIN, CommandLine: 'C:\\Windows\\System32\\cmd.exe' },
    { ProcessId: 5912, ParentProcessId: 4100, CreationDate: T0 - 120 * MIN, CommandLine: '"C:\\Users\\user\\.local\\bin\\claude.exe" --resume 8c1f0000-0000-4000-8000-000000000001' },
    { ProcessId: 6000, ParentProcessId: 5912, CreationDate: T0 - 120 * MIN, CommandLine: 'node C:\\x\\bin\\bgos-launch.mjs C:\\x\\server.ts' },
    { ProcessId: 4912, ParentProcessId: 6000, CreationDate: T0 - 120 * MIN, CommandLine: 'bun C:\\x\\server.ts' },
    ...(withJob
      ? [{ ProcessId: 7100, ParentProcessId: 5912, CreationDate: T0 - 5 * MIN, CommandLine: 'C:\\Program Files\\Git\\bin\\bash.exe -c source C:\\Users\\user\\.claude\\shell-snapshots\\snapshot-bash-1.sh && python monitor.py' }]
      : []),
  ])
}

test('F2 (win32): with claudePid null (the daemon has no ps there) the claude above the daemon is found: an idle agent restarts onto the staged update, a job still waits', async () => {
  const files = {
    [`${WSTATE}\\run-agent.vbs`]: "' launcher\r\n",
    [`${WSTATE}\\supervisor-generation`]: '2\n',
    [`${WSTATE}\\supervisor.json`]: JSON.stringify({ pid: 777, capabilities: ['relaunch'] }),
    ['C:\\Users\\user\\.bgos-plugin-state\\912\\agent-state.json']: stateBody('912', T0, { claudePid: null }),
  }
  const alive = (pid: number) => [777, 4912, 5912].includes(pid)
  const idle = windowsMachine(files)
  const rec = recorder({ win32Ps: winListing(false) })
  const clock = fakeClock()
  clock.onSleep((_ms, at) => {
    if (idle.files.has(`${WSTATE}\\probe-requested.json`)) idle.writeFile('C:\\Users\\user\\.bgos-plugin-state\\912\\channel-live.json', JSON.stringify({ firstLiveAt: 'x', lastLiveAt: new Date(at).toISOString(), bootedAt: new Date(at).toISOString() }))
  })
  const report = await runKeepAliveSweep(windowsCtx(idle, rec, { now: clock.now, sleep: clock.sleep, pidAlive: alive }) as any)
  assert.equal(idle.files.get(`${WSTATE}\\restart-requested.json`), '{}', 'the live launcher restarts claude in place')
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'marker']])
  const busy = windowsMachine(files)
  const busyRec = recorder({ win32Ps: winListing(true) })
  const held = await runKeepAliveSweep(windowsCtx(busy, busyRec, { pidAlive: alive }) as any)
  assert.deepEqual(held.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'background_job']])
  assert.equal(busy.files.has(`${WSTATE}\\restart-requested.json`), false)
})

// -- F4: Windows never starts a second session beside a live one ------------------------------------------

test('F4 (win32): an update for an agent whose launcher died but whose claude still runs waits (session_without_launcher): no schtasks /Run beside it, no attempt spent', async () => {
  const fs = windowsMachine({
    [`${WSTATE}\\run-agent.vbs`]: "' launcher\r\n",
    [`${WSTATE}\\supervisor-generation`]: '2\n',
    ['C:\\Users\\user\\.bgos-plugin-state\\912\\agent-state.json']: stateBody('912', T0),
  })
  const rec = recorder({ win32Ps: winListing(false) })
  const report = await runKeepAliveSweep(windowsCtx(fs, rec, { pidAlive: (pid: number) => [4912, 5912].includes(pid) }) as any)
  assert.equal(rec.calls.some((c) => c.file === 'schtasks.exe'), false)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'session_without_launcher']])
  assert.equal(JSON.parse(fs.files.get(keepAliveStatePath(WHOME))!).agents['912'].attempts, 0)
})

// Review 3 F3: the wait above is the Windows twin of D4. The sweep writes it on
// the record that carries the update's target, so after 24 h its entry carried
// both waitingSince and pending 'update', and the app offered Restart now. That
// restart is the task tier, which refuses session_without_launcher for as long
// as that daemon lives: the job failed every time. A wait a plain restart cannot
// end says nothing about what it waits for (no pending, so no button).
test('review 3 F3 (win32): a session_without_launcher wait carries no pending even after 24 h, so the app never offers a Restart now the task tier must refuse', async () => {
  const fs = windowsMachine({
    [`${WSTATE}\\run-agent.vbs`]: "' launcher\r\n",
    [`${WSTATE}\\supervisor-generation`]: '2\n',
    ['C:\\Users\\user\\.bgos-plugin-state\\912\\agent-state.json']: stateBody('912', T0),
  })
  const clock = fakeClock()
  const alive = (pid: number) => [4912, 5912].includes(pid)
  const first = await runKeepAliveSweep(windowsCtx(fs, recorder({ win32Ps: winListing(false) }), { now: clock.now, sleep: clock.sleep, pidAlive: alive }) as any)
  assert.deepEqual(first.agents, [{ id: '912', state: 'waiting_idle', reason: 'session_without_launcher', since: new Date(T0).toISOString() }])
  clock.advance(25 * 60 * MIN)
  fs.writeFile('C:\\Users\\user\\.bgos-plugin-state\\912\\agent-state.json', stateBody('912', clock.now()))
  const rec = recorder({ win32Ps: winListing(false) })
  const later = await runKeepAliveSweep(windowsCtx(fs, rec, { now: clock.now, sleep: clock.sleep, pidAlive: alive }) as any)
  assert.equal(rec.calls.some((c) => c.file === 'schtasks.exe'), false)
  assert.deepEqual(later.agents, [{ id: '912', state: 'waiting_idle', reason: 'session_without_launcher', since: new Date(T0).toISOString(), waitingSince: new Date(T0).toISOString() }])
  assert.equal(JSON.parse(fs.files.get(keepAliveStatePath(WHOME))!).agents['912'].target, '0.62.1', 'the target still rides on the record: the update lands with the task start')
})

test('F4 (win32): a daemon too old to publish state but holding the pairing lock (a person\'s plain claude) is running: the task is registered, never started beside it', async () => {
  const lock = { ['C:\\Users\\user\\.bgos-agent\\credentials-912.json.lock']: JSON.stringify({ pid: 4912, heartbeatAt: T0 - 3_000 }) }
  // No task yet: registered for the next logon, not started.
  const fresh = windowsMachine(lock)
  const rec = recorder({ win32Ps: winListing(false), win32Task: 'absent' })
  const report = await runKeepAliveSweep(windowsCtx(fresh, rec, { pidAlive: (pid: number) => [4912, 5912].includes(pid) }) as any)
  assert.deepEqual(rec.calls.filter(notListing).map((c) => [c.file, c.args[c.args.length - 1]]), [['powershell.exe', 'probe'], ['powershell.exe', 'probe-legacy'], ['powershell.exe', 'install']])
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['installing', 'installed']])
  // Task installed, launcher dead: still not started.
  const installed = windowsMachine({ ...lock, [`${WSTATE}\\run-agent.vbs`]: "' launcher\r\n", [`${WSTATE}\\supervisor-generation`]: '2\n' })
  const quiet = recorder({ win32Ps: winListing(false) })
  const later = await runKeepAliveSweep(windowsCtx(installed, quiet, { pidAlive: (pid: number) => [4912, 5912].includes(pid) }) as any)
  assert.equal(quiet.calls.some((c) => c.file === 'schtasks.exe'), false)
  // Not a refused start either (no task start spent): that claude started before the
  // install landed, so it is an update waiting for the session to end.
  assert.deepEqual(later.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'session_without_launcher']])
  assert.equal(JSON.parse(installed.files.get(keepAliveStatePath(WHOME))!).agents['912'].taskStarts, 0)
})

// -- Board row 69337efa: a crashed Windows agent is started at once ---------------------------------------

const PIN = '8c1f0000-0000-4000-8000-000000000912'
const OTHER_PIN = '8c1f0000-0000-4000-8000-000000000077'
const WPLUGIN_STATE = 'C:\\Users\\user\\.bgos-plugin-state\\912'
const WLOCK = 'C:\\Users\\user\\.bgos-agent\\credentials-912.json.lock'
const WNODE = 'C:\\Program Files\\nodejs\\node.exe'

/**
 * The install-agent-task.ps1 0.69.2 wrote beside an agent's launcher (byte for byte what
 * test/agent-task-win32.test.ts pinned at v0.69.2): four actions, the old unscoped name, no probe.
 * A HOME upgraded from 0.69.2 holds it until the first act on the task rewrites it.
 */
function taskScript0692(id: string) {
  return [
    `# HOAI Agent ${id}: logon task that keeps this agent running (generated by lib/agent-task-win32.mjs).`,
    'param([Parameter(Mandatory = $true)][ValidateSet("install", "run", "uninstall", "status")][string]$Action)',
    `$name = 'HOAI Agent ${id}'`,
    `$vbs = 'C:\\Users\\user\\.bgos-agent\\${id}\\run-agent.vbs'`,
    'function Register-Task {',
    '  $action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "//B `"$vbs`""',
    '  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME',
    '  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew',
    '  $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited',
    '  Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force -ErrorAction Stop | Out-Null',
    '}',
    'switch ($Action) {',
    '  "install" {',
    '    try { Register-Task; Write-Output "task registered"; exit 0 }',
    '    catch { Write-Output ("task registration refused: " + $_.Exception.Message); exit 1 }',
    '  }',
    '  "run" {',
    '    try { Start-ScheduledTask -TaskName $name -ErrorAction Stop; Write-Output "task started"; exit 0 }',
    '    catch { Write-Output ("task start refused: " + $_.Exception.Message); exit 1 }',
    '  }',
    '  "uninstall" {',
    '    try { Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction Stop } catch {}',
    '    Write-Output "unregistered"; exit 0',
    '  }',
    '  "status" {',
    '    $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue',
    '    if ($task) { Write-Output ("task " + $task.State); exit 0 }',
    '    Write-Output "not registered"; exit 1',
    '  }',
    '}',
    '',
  ].join('\r\n')
}

/**
 * Agent 1078 on AlienAres, 2026-10-11 07:54:15Z, as agent 912 here: its task is installed (and its
 * launcher file current), its launcher (a plain hoai, pid 777) exited with claude, and the daemon
 * (pid 4912) died with them. Its last state, its pairing lock and its transcript were all written a
 * minute ago, so by the activity stamps it "was active a minute ago".
 *
 * `world` is the recorder's `win32Task` the machine goes with, and the task script beside the
 * launcher is the one that world's task was registered with: 'own' (the default, as the recorder's)
 * this HOME's task as 0.69.5 registers it, so the current install-agent-task.ps1; 'legacy' the old
 * task 0.69.2 registered, so the 0.69.2 script (taskScript0692), which a HOME upgraded from 0.69.2
 * holds until the first act on the task rewrites it.
 */
function crashedMachine(extra: Record<string, string> = {}, opts: { activityAt?: number; id?: string; cwd?: string; pin?: string; world?: 'own' | 'legacy' } = {}) {
  const id = opts.id ?? '912'
  const cwd = opts.cwd ?? WCWD
  const pin = opts.pin ?? PIN
  const state = `C:\\Users\\user\\.bgos-agent\\${id}`
  const activityAt = opts.activityAt ?? T0 - 1 * MIN
  const spec = agentTaskSpec({ assistantId: id, home: WHOME, nodePath: WNODE, pluginRoot: WROOT, cwd })
  const fs = windowsMachine({
    [`${WHOME}\\.bgos-agent\\credentials-${id}.json`]: '{}',
    [`${state}\\launch.json`]: JSON.stringify(buildLaunchRecipe({ assistantId: id, cwd, argv: [], installMethod: 'marketplace', pluginRoot: WROOT, node: 'node', startedAt: 'x', pid: null })),
    [`${cwd}\\.bgos-agent-id`]: `${id}\n`,
    [spec.files[0].path]: spec.files[0].content,
    // The task script of the world's registration (see above): every act on the task rewrites it
    // before its read back, so in the 'legacy' world the first one after the upgrade changes this
    // file (and only this one); in the 'own' world it rewrites the same bytes.
    [spec.files[1].path]: (opts.world ?? 'own') === 'legacy' ? taskScript0692(id) : spec.files[1].content,
    [`${state}\\supervisor-generation`]: '2\n',
    [`${state}\\supervisor.json`]: JSON.stringify({ pid: 777, capabilities: ['relaunch'] }),
    [`${state}\\session-id`]: `${pin}\n`,
    [`C:\\Users\\user\\.bgos-plugin-state\\${id}\\agent-state.json`]: stateBody(id, activityAt + 10_000, { lastActivityAt: new Date(activityAt).toISOString(), sessionId: pin, claudePid: null, runningVersion: '0.62.1' }),
    [`${WHOME}\\.bgos-agent\\credentials-${id}.json.lock`]: JSON.stringify({ pid: Number(`4${id}`), heartbeatAt: activityAt + 5_000 }),
    ...extra,
  })
  fs.dirs.add(cwd)
  const transcript = transcriptPathFor({ configDir: `${WHOME}\\.claude`, cwd, sessionId: pin })
  fs.writeFile(transcript, '{"type":"assistant"}\n')
  fs.touch(transcript, activityAt)
  return fs
}

/** What runs on the computer after the crash: the watcher, and another agent's claude on its own pin. */
const AFTER_CRASH: Array<Record<string, unknown>> = [
  { ProcessId: 4, ParentProcessId: 0, CreationDate: null, CommandLine: null },
  { ProcessId: 4100, ParentProcessId: 1, CreationDate: T0 - 600 * MIN, CommandLine: 'C:\\Windows\\explorer.exe' },
  { ProcessId: 3100, ParentProcessId: 4100, CreationDate: T0 - 300 * MIN, CommandLine: `"${WNODE}" C:\\Users\\user\\.bgos-agent\\watcher\\bundle\\watcher.mjs` },
  { ProcessId: 8100, ParentProcessId: 4100, CreationDate: T0 - 120 * MIN, CommandLine: `"C:\\Users\\user\\.local\\bin\\claude.exe" --resume ${OTHER_PIN}` },
  { ProcessId: 8200, ParentProcessId: 8100, CreationDate: T0 - 120 * MIN, CommandLine: 'bun C:\\x\\server.ts' },
]
const listed = (extra: Array<Record<string, unknown>> = []) => JSON.stringify([...AFTER_CRASH, ...extra])
const aliveIn = (extra: Array<Record<string, unknown>> = []) => (pid: number) => [...AFTER_CRASH, ...extra].some((p) => p.ProcessId === pid && pid !== 4)
const starts = (rec: ReturnType<typeof recorder>) => rec.calls.filter((c) => c.file === 'schtasks.exe').map((c) => c.args.join(' '))

test('board row 69337efa (win32): a crashed agent (launcher dead, lock holder dead, no claude of its own listed, activity a minute ago) is started in the SAME sweep', async () => {
  const fs = crashedMachine()
  const before = new Map(fs.files)
  /** Every path the sweep writes outside the watcher's own folder, in order (a rewrite of the same bytes too). */
  const recordWrites = (machine: MemoryFs) => {
    const writes: string[] = []
    const write = machine.writeFile
    machine.writeFile = (path, text, o) => {
      if (!path.startsWith(`${WHOME}\\.bgos-agent\\watcher\\`)) writes.push(path)
      write(path, text, o)
    }
    return writes
  }
  const writes = recordWrites(fs)
  const rec = recorder({ win32Ps: listed() })
  const report = await runKeepAliveSweep(windowsCtx(fs, rec, { pidAlive: aliveIn() }) as any)
  assert.deepEqual(starts(rec), [`/Run /TN ${WTASK}`], 'started now, not 30 minutes after its own last writes')
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['supervised', 'task_started']])
  assert.equal(JSON.parse(fs.files.get(keepAliveStatePath(WHOME))!).agents['912'].taskStarts, 1, 'the start is counted')
  // This HOME's task was registered by 0.69.5 (the 'own' world), and its files are the current ones.
  // What the sweep writes outside the watcher's own folder: the once-per-agent check
  // (installAgentTask, keep) writes the task script before its read back, then the launcher and the
  // generation stamp once the read back allows it (and registers nothing: the task is this HOME's
  // own); the start (runAgentTask) writes the task script again before its own read back. Every one
  // of those writes is the same bytes as on disk, so nothing outside the watcher's folder changed.
  const script = `${WSTATE}\\install-agent-task.ps1`
  assert.deepEqual(writes, [script, `${WSTATE}\\run-agent.vbs`, `${WSTATE}\\supervisor-generation`, script])
  const changed = [...fs.files.keys()].filter((p) => before.get(p) !== fs.files.get(p))
  assert.deepEqual(changed.filter((p) => !p.startsWith(`${WHOME}\\.bgos-agent\\watcher\\`)), [], 'no file outside the watcher folder changed')
  assert.equal(fs.files.get(script), agentTaskSpec({ assistantId: '912', home: WHOME, nodePath: WNODE, pluginRoot: WROOT, cwd: WCWD }).files[1].content)
  // The same crash in a HOME 0.69.2 left as it was, its task too (the old name, no description,
  // this HOME's launcher): the sweep's once-per-agent check renames it in place (the new task
  // registered, then the old one retired, the agent neither stopped nor started), then the start
  // reads the new one back and starts it, in the same sweep. Only the task script changed.
  const upgraded = crashedMachine({}, { world: 'legacy' })
  const upgradedBefore = new Map(upgraded.files)
  assert.equal(upgradedBefore.get(script), taskScript0692('912'), 'it held the 0.69.2 script')
  const upgradedWrites = recordWrites(upgraded)
  const upgradedRec = recorder({ win32Ps: listed(), win32Task: 'legacy' })
  const upgradedReport = await runKeepAliveSweep(windowsCtx(upgraded, upgradedRec, { pidAlive: aliveIn() }) as any)
  assert.deepEqual(upgradedRec.calls.filter(notListing).map((c) => [c.file, c.args[c.args.length - 1]]), [
    ['powershell.exe', 'probe'],
    ['powershell.exe', 'probe-legacy'],
    ['powershell.exe', 'install'],
    ['powershell.exe', 'retire-legacy-task'],
    // Round 2 H1: the check reads back what it registered before it records the agent as checked.
    ['powershell.exe', 'probe'],
    ['powershell.exe', 'probe'],
    ['schtasks.exe', WTASK],
  ])
  const host = upgradedRec.useTaskHost(upgraded)
  assert.equal(host.tasks.has('HOAI Agent 912'), false, 'the old task is retired')
  assert.deepEqual(host.tasks.get(WTASK), { description: 'HOAI agent 912, installed from home=C:\\Users\\user', action: `wscript.exe //B "${WSTATE}\\run-agent.vbs"`, state: 'Running' })
  assert.deepEqual(upgradedReport.agents.map((a: any) => [a.state, a.reason]), [['supervised', 'task_started']])
  assert.equal(JSON.parse(upgraded.files.get(keepAliveStatePath(WHOME))!).agents['912'].taskName, WTASK, 'renamed: the check is not repeated')
  // The same writes as in the 'own' world (the check's script, launcher and stamp, the start's
  // script); the rename itself is the Task Scheduler's, no file.
  assert.deepEqual(upgradedWrites, [script, `${WSTATE}\\run-agent.vbs`, `${WSTATE}\\supervisor-generation`, script])
  const upgradedChanged = [...upgraded.files.keys()].filter((p) => upgradedBefore.get(p) !== upgraded.files.get(p))
  assert.deepEqual(upgradedChanged.filter((p) => !p.startsWith(`${WHOME}\\.bgos-agent\\watcher\\`)), [script])
  assert.equal(upgraded.files.get(script), agentTaskSpec({ assistantId: '912', home: WHOME, nodePath: WNODE, pluginRoot: WROOT, cwd: WCWD }).files[1].content, 'now the current script')
})

test('board row 69337efa (win32): a live claude carrying the agent\'s pinned session id still blocks the start (its daemon dead, recent activity or none)', async () => {
  const own = [{ ProcessId: 5912, ParentProcessId: 4100, CreationDate: T0 - 30 * MIN, CommandLine: `"C:\\Users\\user\\.local\\bin\\claude.exe" --resume ${PIN} --dangerously-load-development-channels server:hoai` }]
  for (const activityAt of [T0 - 1 * MIN, T0 - 40 * MIN]) {
    const fs = crashedMachine({}, { activityAt })
    const rec = recorder({ win32Ps: listed(own) })
    const clock = fakeClock()
    const report = await runKeepAliveSweep(windowsCtx(fs, rec, { pidAlive: aliveIn(own), clock }) as any)
    assert.deepEqual(starts(rec), [], `never a second session on its pin (activity ${(T0 - activityAt) / MIN} min ago)`)
    // deafwatch review F1: one look at a deaf channel is not acted on; the first sweep still waits for that session.
    assert.deepEqual(report.agents, [{ id: '912', state: 'waiting_idle', reason: 'session_without_launcher', since: new Date(T0).toISOString() }], 'no time: it waits for that session to end')
    // deafwatch: a sweep 2 min later still sees that claude (up 30 min, its daemon dead, no beacon) DEAF, not merely
    // waiting: the row is the failed no-channel-heartbeat finding the Helper reads (Stuck, never connected),
    // still with no time and still held for the same reason, never a task start beside it.
    clock.advance(CHANNEL_DEAF_CONFIRM_MS)
    const confirmed = await runKeepAliveSweep(windowsCtx(fs, rec, { pidAlive: aliveIn(own), clock }) as any)
    assert.deepEqual(starts(rec), [])
    assert.deepEqual(confirmed.agents, [{ id: '912', state: 'failed', reason: 'no-channel-heartbeat: no live channel (session_without_launcher)', since: new Date(clock.now()).toISOString() }], 'no time: it waits for that session to end')
  }
})

test('board row 69337efa (win32): a live pairing lock holder still blocks the start (F4), and so does a hung one whose claude still runs; a reused pid does not', async () => {
  // A plain claude (no pin on its command line) whose daemon holds the lock: a person's own session.
  const session = [
    { ProcessId: 5912, ParentProcessId: 4100, CreationDate: T0 - 30 * MIN, CommandLine: '"C:\\Users\\user\\.local\\bin\\claude.exe"' },
    { ProcessId: 6000, ParentProcessId: 5912, CreationDate: T0 - 29 * MIN, CommandLine: 'node C:\\x\\bin\\bgos-launch.mjs C:\\x\\server.ts' },
    { ProcessId: 4912, ParentProcessId: 6000, CreationDate: T0 - 29 * MIN, CommandLine: 'bun C:\\x\\server.ts' },
  ]
  // The daemon's last state is 10 minutes old (not fresh), so the LOCK is what says it lives;
  // the transcript, written a minute ago, is the recent activity.
  const oldState = { [`${WPLUGIN_STATE}\\agent-state.json`]: stateBody('912', T0 - 10 * MIN + 10_000, { lastActivityAt: new Date(T0 - 10 * MIN).toISOString(), sessionId: PIN, claudePid: null, runningVersion: '0.62.1' }) }
  const live = crashedMachine({ ...oldState, [WLOCK]: JSON.stringify({ pid: 4912, heartbeatAt: T0 - 3_000 }) })
  const liveRec = recorder({ win32Ps: listed(session) })
  const liveReport = await runKeepAliveSweep(windowsCtx(live, liveRec, { pidAlive: aliveIn(session) }) as any)
  assert.deepEqual(starts(liveRec), [])
  assert.deepEqual(liveReport.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'session_without_launcher']])
  // Its heartbeat stale (a hung daemon), the same process still under its claude: still a session.
  const hung = crashedMachine({ ...oldState, [WLOCK]: JSON.stringify({ pid: 4912, heartbeatAt: T0 - 10 * MIN }) })
  const hungRec = recorder({ win32Ps: listed(session) })
  const hungClock = fakeClock()
  const hungFirst = await runKeepAliveSweep(windowsCtx(hung, hungRec, { pidAlive: aliveIn(session), clock: hungClock }) as any)
  assert.deepEqual(hungFirst.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'session_without_launcher']], 'one deaf look is not acted on (review F1)')
  hungClock.advance(CHANNEL_DEAF_CONFIRM_MS)
  const hungReport = await runKeepAliveSweep(windowsCtx(hung, hungRec, { pidAlive: aliveIn(session), clock: hungClock }) as any)
  assert.deepEqual(starts(hungRec), [])
  // deafwatch: a hung daemon (no heartbeat for 10 min) under a claude up 30 min, still so 2 min later, is a deaf
  // channel: reported as the failed no-channel-heartbeat finding, held for the same reason, never a start beside it.
  assert.deepEqual(hungReport.agents.map((a: any) => [a.state, a.reason]), [['failed', 'no-channel-heartbeat: no live channel (session_without_launcher)']])
  // Its pid now names a process started after the last heartbeat (another agent's daemon): not this agent.
  const reused = [{ ProcessId: 4912, ParentProcessId: 8100, CreationDate: T0 - 2 * MIN, CommandLine: 'bun C:\\x\\server.ts' }]
  const gone = crashedMachine({ ...oldState, [WLOCK]: JSON.stringify({ pid: 4912, heartbeatAt: T0 - 10 * MIN }) })
  const goneRec = recorder({ win32Ps: listed(reused) })
  await runKeepAliveSweep(windowsCtx(gone, goneRec, { pidAlive: aliveIn(reused) }) as any)
  assert.deepEqual(starts(goneRec), [`/Run /TN ${WTASK}`])
})

test('board row 69337efa (win32): an update for an agent whose launcher died waits (session_without_launcher) for a claude its last state named, though its daemon is gone: never a schtasks /Run beside it', async () => {
  // The daemon died (pid 4912 gone) but claude 5912, which its last state named, still runs: started before
  // the installed version landed, so an update is pending, and the agent has been quiet for 40 minutes.
  const own = [{ ProcessId: 5912, ParentProcessId: 4100, CreationDate: T0 - 120 * MIN, CommandLine: '"C:\\Users\\user\\.local\\bin\\claude.exe"' }]
  const fs = crashedMachine({ [`${WPLUGIN_STATE}\\agent-state.json`]: stateBody('912', T0 - 40 * MIN + 10_000, { lastActivityAt: new Date(T0 - 40 * MIN).toISOString(), sessionId: PIN, claudePid: 5912, runningVersion: '0.62.0' }) }, { activityAt: T0 - 40 * MIN })
  const rec = recorder({ win32Ps: listed(own) })
  const report = await runKeepAliveSweep(windowsCtx(fs, rec, { pidAlive: aliveIn(own) }) as any)
  assert.deepEqual(starts(rec), [], 'the task tier would start a second session on the pin beside it')
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'session_without_launcher']])
  assert.equal(JSON.parse(fs.files.get(keepAliveStatePath(WHOME))!).agents['912'].attempts, 0, 'no attempt spent')
})

// A process of record whose start cannot be read is held, never waited out: the claude its last state
// names, or its hung daemon (the lock holder, under a claude), still runs, but the listing cannot read
// its CreationDate, so the start rule cannot tell it from a reused pid. Read as "maybe running", the
// task would start after 30 quiet minutes: a second session on the same pin. It waits for that session.
test('win32: a process of record whose start cannot be read holds the task start, even after 30 quiet minutes: never a second session on the pin', async () => {
  const quietAt = T0 - 40 * MIN
  const claude = [{ ProcessId: 5912, ParentProcessId: 4100, CreationDate: null, CommandLine: '"C:\\Users\\user\\.local\\bin\\claude.exe"' }]
  const fs = crashedMachine({ [`${WPLUGIN_STATE}\\agent-state.json`]: stateBody('912', quietAt + 10_000, { lastActivityAt: new Date(quietAt).toISOString(), sessionId: PIN, claudePid: 5912, runningVersion: '0.62.1' }) }, { activityAt: quietAt })
  const rec = recorder({ win32Ps: listed(claude) })
  const report = await runKeepAliveSweep(windowsCtx(fs, rec, { pidAlive: aliveIn(claude) }) as any)
  assert.deepEqual(starts(rec), [], 'the claude its state named, start unreadable')
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'session_without_launcher']])
  const hungDaemon = [
    { ProcessId: 5914, ParentProcessId: 4100, CreationDate: quietAt - 60 * MIN, CommandLine: '"C:\\Users\\user\\.local\\bin\\claude.exe"' },
    { ProcessId: 4912, ParentProcessId: 5914, CreationDate: null, CommandLine: 'bun C:\\x\\server.ts' },
  ]
  const hungFs = crashedMachine({}, { activityAt: quietAt })
  const hungRec = recorder({ win32Ps: listed(hungDaemon) })
  const hungReport = await runKeepAliveSweep(windowsCtx(hungFs, hungRec, { pidAlive: aliveIn(hungDaemon) }) as any)
  assert.deepEqual(starts(hungRec), [], 'the hung daemon its lock names, start unreadable')
  assert.deepEqual(hungReport.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'session_without_launcher']])
})

// Review: an agent whose folder is the home folder (the pairing default before 2026-09-21) holds
// every claude installed under it on a command line; none of them is a session run in it.
test('board row 69337efa (win32): an agent whose folder holds the claude install (a home folder agent) is still started at once', async () => {
  const fs = crashedMachine({}, { cwd: WHOME })
  const rec = recorder({ win32Ps: listed() })
  const report = await runKeepAliveSweep(windowsCtx(fs, rec, { pidAlive: aliveIn() }) as any)
  assert.deepEqual(starts(rec), [`/Run /TN ${WTASK}`], 'C:\\Users\\user\\.local\\bin\\claude.exe is not a claude run in C:\\Users\\user')
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['supervised', 'task_started']])
})

// Review: "the pairing lock holder pid is dead (or no lock)". A holder that still runs as itself (started
// before its last heartbeat) with no claude visible above it (an orphaned or hung daemon, or a claude this
// watcher cannot read) is not a dead one: the session is not ruled out, so the quiet window holds.
test('board row 69337efa (win32): a lock holder that still runs as itself with no claude above it keeps the quiet window (never an immediate start)', async () => {
  const daemon = [{ ProcessId: 4912, ParentProcessId: 4100, CreationDate: T0 - 60 * MIN, CommandLine: 'bun C:\\x\\server.ts' }]
  const stale = (at: number) => ({
    [`${WPLUGIN_STATE}\\agent-state.json`]: stateBody('912', at + 10_000, { lastActivityAt: new Date(at).toISOString(), sessionId: PIN, claudePid: null, runningVersion: '0.62.1' }),
    [WLOCK]: JSON.stringify({ pid: 4912, heartbeatAt: at }),
  })
  // Its heartbeat 10 minutes old, the transcript written a minute ago.
  const fs = crashedMachine(stale(T0 - 10 * MIN))
  const rec = recorder({ win32Ps: listed(daemon) })
  const report = await runKeepAliveSweep(windowsCtx(fs, rec, { pidAlive: aliveIn(daemon) }) as any)
  assert.deepEqual(starts(rec), [])
  assert.deepEqual(report.agents, [{ id: '912', state: 'waiting_idle', reason: 'quiet_window', since: new Date(T0).toISOString(), restartAt: new Date(T0 + 29 * MIN).toISOString() }])
  // Quiet for 40 minutes: the legacy rule starts it, as before.
  const quiet = crashedMachine(stale(T0 - 40 * MIN), { activityAt: T0 - 40 * MIN })
  const quietRec = recorder({ win32Ps: listed(daemon) })
  await runKeepAliveSweep(windowsCtx(quiet, quietRec, { pidAlive: aliveIn(daemon) }) as any)
  assert.deepEqual(starts(quietRec), [`/Run /TN ${WTASK}`])
})

test('board row 69337efa (win32): a process table that cannot be read keeps the 30 min quiet window, reported as waiting_idle quiet_window with restartAt', async () => {
  const fs = crashedMachine()
  const clock = fakeClock()
  const rec = recorder() // powershell answers nothing parseable: the table is unreadable
  const ctx = windowsCtx(fs, rec, { now: clock.now, sleep: clock.sleep, pidAlive: aliveIn() })
  const first = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(starts(rec), [], 'a session it cannot see is not ruled out')
  const restartAt = new Date(T0 - 1 * MIN + 30 * MIN).toISOString()
  assert.deepEqual(first.agents, [{ id: '912', state: 'waiting_idle', reason: 'quiet_window', since: new Date(T0).toISOString(), restartAt }])
  assert.deepEqual(readKeepAliveReport({ home: WHOME, fs, now: clock.now() }).agents, first.agents, 'the heartbeat carries the same entry')
  clock.advance(28 * MIN)
  assert.deepEqual((await runKeepAliveSweep(ctx as any)).agents.map((a: any) => [a.state, a.reason, a.restartAt]), [['waiting_idle', 'quiet_window', restartAt]])
  assert.deepEqual(starts(rec), [])
  clock.advance(1 * MIN)
  const started = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(starts(rec), [`/Run /TN ${WTASK}`], 'started when the window it named ends')
  assert.deepEqual(started.agents, [{ id: '912', state: 'supervised', reason: 'task_started', since: new Date(clock.now()).toISOString() }], 'no stale restartAt')
})

test('board row 69337efa (win32): the gates still bound a crash loop (1 start per 30 min, 3 per death episode, then failed), and each wait says when', async () => {
  const fs = crashedMachine()
  const clock = fakeClock()
  const rec = recorder({ win32Ps: listed() })
  const ctx = windowsCtx(fs, rec, { now: clock.now, sleep: clock.sleep, pidAlive: aliveIn() })
  // Every session the task starts crashes within the minute: its stamps are always a minute old.
  const crashAgain = () => {
    const at = clock.now() - 1 * MIN
    fs.writeFile(`${WPLUGIN_STATE}\\agent-state.json`, stateBody('912', at + 10_000, { lastActivityAt: new Date(at).toISOString(), sessionId: PIN, claudePid: null, runningVersion: '0.62.1' }))
  }
  const sweep = async () => {
    crashAgain()
    return (await runKeepAliveSweep(ctx as any)).agents.map((a: any) => [a.state, a.reason, a.restartAt ?? null])
  }
  assert.deepEqual(await sweep(), [['supervised', 'task_started', null]])
  clock.advance(1 * MIN)
  assert.deepEqual(await sweep(), [['waiting_idle', 'task_start_rate_limited', new Date(T0 + 30 * MIN).toISOString()]])
  clock.advance(30 * MIN)
  assert.deepEqual(await sweep(), [['supervised', 'task_started', null]])
  clock.advance(31 * MIN)
  assert.deepEqual(await sweep(), [['supervised', 'task_started', null]])
  clock.advance(31 * MIN)
  assert.deepEqual(await sweep(), [['failed', 'task_start_failed', null]])
  clock.advance(120 * MIN)
  assert.deepEqual(await sweep(), [['failed', 'task_start_failed', null]])
  assert.equal(starts(rec).length, 3, 'never a fourth start in one death episode')
})

test('board row 69337efa (win32): one start per sweep: two agents that crashed together are started one sweep apart', async () => {
  const fs = crashedMachine()
  const second = crashedMachine({}, { id: '913', cwd: 'C:\\Users\\user\\hoai-agents\\agent-b', pin: '8c1f0000-0000-4000-8000-000000000913' })
  for (const [path, text] of second.files) if (!fs.files.has(path)) fs.writeFile(path, text)
  fs.touch(transcriptPathFor({ configDir: `${WHOME}\\.claude`, cwd: 'C:\\Users\\user\\hoai-agents\\agent-b', sessionId: '8c1f0000-0000-4000-8000-000000000913' }), T0 - 1 * MIN)
  fs.dirs.add('C:\\Users\\user\\hoai-agents\\agent-b')
  const clock = fakeClock()
  const rec = recorder({ win32Ps: listed() })
  const fetchKeepAlive = consent({ enabled: true, enabledAt: 'e', assistantIds: [912, 913] }).fetchKeepAlive
  const ctx = windowsCtx(fs, rec, { now: clock.now, sleep: clock.sleep, pidAlive: aliveIn(), fetchKeepAlive })
  const first = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(starts(rec), [`/Run /TN ${WTASK}`])
  assert.deepEqual(first.agents.map((a: any) => [a.id, a.state, a.reason]), [['912', 'supervised', 'task_started'], ['913', 'waiting_idle', 'one_restart_per_sweep']])
  clock.advance(1 * MIN)
  await runKeepAliveSweep(ctx as any)
  assert.deepEqual(starts(rec), [`/Run /TN ${WTASK}`, `/Run /TN HOAI Agent 913 home-${WHID}`])
})

// -- the report --------------------------------------------------------------------------------------

test('readKeepAliveReport: the persisted state as the heartbeat block (bounded to 64 agents)', () => {
  const fs = memoryFs()
  const agents: Record<string, unknown> = {}
  for (let i = 1; i <= 70; i++) agents[String(i)] = { state: 'supervised', reason: 'canonical', since: new Date(T0).toISOString() }
  fs.writeFile(keepAliveStatePath(HOME), JSON.stringify({ schemaVersion: 1, enabled: true, agents }))
  const report = readKeepAliveReport({ home: HOME, fs, now: T0 })
  assert.equal(report.enabled, true)
  assert.equal(report.agents.length, 64)
  assert.deepEqual(report.agents[0], { id: '1', state: 'supervised', reason: 'canonical', since: new Date(T0).toISOString() })
  assert.deepEqual(readKeepAliveReport({ home: HOME, fs: memoryFs(), now: T0 }), { enabled: false, agents: [] })
})

test('activity paths mirror their writers: the transcript (bin/hoai-core.mjs) and the hook spool (bin/hoai-hook.mjs)', async () => {
  const core = await import('../bin/hoai-core.mjs')
  const hook = await import('../bin/hoai-hook.mjs')
  const sid = '8c1f0000-0000-4000-8000-000000000001'
  assert.equal(mungeCwd('/Users/kc/hoai agents/ava.x'), core.mungeSessionCwd('/Users/kc/hoai agents/ava.x'))
  assert.equal(transcriptPathFor({ configDir: CONFIG, cwd: AVA, sessionId: sid }), core.sessionTranscriptPath(HOME, AVA, sid, CONFIG))
  // The hook joins with the HOST's separator and the watcher with the home's own, so a POSIX
  // home on a Windows runner differs only in the separator; the same file either way.
  assert.equal(normalize(hookSpoolPathFor({ env: {}, home: HOME, sessionId: sid })), normalize(hook.spoolPath(sid, {}, HOME)))
  assert.equal(
    normalize(hookSpoolPathFor({ env: { BGOS_PLUGIN_STATE_DIR: '/s' }, home: HOME, sessionId: sid })),
    normalize(hook.spoolPath(sid, { BGOS_PLUGIN_STATE_DIR: '/s' }, HOME)),
  )
})

/** ps's lstart for an instant, in this machine's local time (what ps prints). */
function lstartFor(isoString: string) {
  return new Date(Date.parse(isoString))
    .toString()
    .replace(/^(\w{3}) (\w{3}) (\d{2}) (\d{4}) (\d{2}:\d{2}:\d{2}).*$/, (_m, wd, mon, d, y, t) => `${wd} ${mon} ${String(Number(d)).padStart(2, ' ')} ${t} ${y}`)
}

test('an agent with its own CLAUDE_CONFIG_DIR is judged against ITS installed plugin, and restarted onto that root', async () => {
  const ALT = `${HOME}/.claude-alt`
  const ALT_ROOT = `${ALT}/plugins/cache/hoai/hoai/0.70.0`
  // The agent's daemon reads ITS config dir, so it is the one that names 0.70.0.
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: { runningVersion: '0.62.1', pendingRestartVersion: '0.70.0' } }])
  fs.writeFile(
    `${HOME}/.bgos-agent/912/launch.json`,
    JSON.stringify(buildLaunchRecipe({ assistantId: '912', cwd: AVA, argv: [], installMethod: 'marketplace', pluginRoot: ALT_ROOT, node: '/usr/local/bin/node', claudeConfigDir: ALT, startedAt: 'x', pid: null } as any)),
  )
  fs.writeFile(`${ALT}/plugins/installed_plugins.json`, JSON.stringify({ plugins: { 'hoai@hoai': [{ scope: 'user', version: '0.70.0', installPath: ALT_ROOT, lastUpdated: '2026-10-06T18:40:00.000Z' }] } }))
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const { ctx } = ctxFor(fs, rec, clock)
  const report = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
  assert.equal(JSON.parse(fs.files.get(keepAliveStatePath(HOME))!).agents['912'].target, '0.70.0', "its own install, not the watcher's 0.62.1")
})

test('daemon F7: a FRESH daemon that reports nothing pending is not restarted, whatever installed version the watcher itself reads', async () => {
  // The daemon runs under another CLAUDE_CONFIG_DIR the watcher knows nothing of
  // (no launch recipe says so), and there its plugin is current: it publishes null.
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: { runningVersion: '0.62.0', pendingRestartVersion: null } }])
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const report = await runKeepAliveSweep(ctxFor(fs, rec, clock).ctx as any)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['supervised', 'canonical']])
  assert.deepEqual(rec.calls.filter((c) => c.file === 'launchctl'), [], 'no restart onto the watcher\'s 0.62.1')
  // The same daemon naming its own pending version is restarted onto THAT version.
  const named = machine([{ id: '912', cwd: AVA, service: 'canonical', state: { runningVersion: '0.62.0', pendingRestartVersion: '0.62.3' } }])
  const rec2 = recorder({ ps: IDLE_PS })
  const clock2 = fakeClock()
  answerProbes(named, clock2, ['912'])
  const restarted = await runKeepAliveSweep(ctxFor(named, rec2, clock2).ctx as any)
  assert.deepEqual(restarted.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
  assert.equal(JSON.parse(named.files.get(keepAliveStatePath(HOME))!).agents['912'].target, '0.62.3')
})

test("a stale state's claudePid that now belongs to some other process is not the agent's claude (pid reuse)", async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: { updatedAt: new Date(T0 - 10 * MIN).toISOString() } }])
  // 5912 was the agent's claude and is now a python worker started before the
  // install landed; the agent's real claude is 7000, started after it.
  const ps = [
    psLine(1, 0, '/sbin/launchd'),
    psLine(5912, 1, 'python worker.py', lstartFor('2026-10-06T17:00:00.000Z')),
    psLine(7000, 1, 'claude --x', lstartFor('2026-10-06T18:45:00.000Z')),
  ].join('\n')
  const rec = recorder({ ps, lsof: `p7000\nfcwd\nn${AVA}\n` })
  const { ctx } = ctxFor(fs, rec, fakeClock())
  const report = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['supervised', 'canonical']])
  assert.equal(rec.calls.some((c) => c.file === 'launchctl'), false)
})

// -- a null claudePid (claude run as `node cli.js`, or Windows): the cwd fallback -----------------------

/** claude hosted by node: comm is `node`, so the daemon's ancestor walk publishes claudePid null. */
const NODE_CLAUDE = 'node /Users/kc/.npm-global/lib/node_modules/@anthropic-ai/claude-code/cli.js --dangerously-skip-permissions'
const SNAPSHOT_JOB = `/bin/zsh -c source ${HOME}/.claude/shell-snapshots/snapshot-zsh-1.sh && eval 'python monitor.py'`

test('null claudePid, fresh state: the background job scan walks the claude found by its working directory (a live shell-snapshot child is background_job)', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: { claudePid: null } }])
  // The daemon is not listed under it (the walk above the daemon finds nothing): the cwd is the evidence.
  const ps = [psLine(1, 0, '/sbin/launchd'), psLine(7000, 4100, NODE_CLAUDE), psLine(4912, 1, `node ${OLD_ROOT}/server.ts`), psLine(7100, 7000, SNAPSHOT_JOB)].join('\n')
  const rec = recorder({ ps, lsof: `p7000\nfcwd\nn${AVA}\n` })
  const report = await runKeepAliveSweep(ctxFor(fs, rec, fakeClock()).ctx as any)
  assert.deepEqual(rec.calls.filter((c) => c.file === 'lsof').map((c) => c.args), [['-a', '-d', 'cwd', '-p', '7000', '-Fn']])
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'background_job']])
  assert.equal(rec.calls.some((c) => c.file === 'launchctl'), false)
  assert.deepEqual(rec.kills, [])
})

test('null claudePid, stale state: the not-running decision also uses the cwd claude (running, with a job: background_job, never not_running)', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: { claudePid: null, updatedAt: new Date(T0 - 10 * MIN).toISOString() } }])
  // Started before the install landed (the legacy pending rule), a job running under it.
  const ps = [psLine(1, 0, '/sbin/launchd'), psLine(7000, 4100, NODE_CLAUDE, lstartFor('2026-10-06T17:00:00.000Z')), psLine(7100, 7000, SNAPSHOT_JOB)].join('\n')
  const rec = recorder({ ps, lsof: `p7000\nfcwd\nn${AVA}\n` })
  const report = await runKeepAliveSweep(ctxFor(fs, rec, fakeClock()).ctx as any)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'background_job']])
  assert.equal(rec.calls.some((c) => c.file === 'launchctl'), false)
})

test('null claudePid, fresh state, no claude found by cwd (Windows has no cwd lookup): unreadable, never "not running"', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: { claudePid: null } }])
  const rec = recorder({ ps: [psLine(1, 0, '/sbin/launchd'), psLine(4912, 1, `node ${OLD_ROOT}/server.ts`)].join('\n') })
  const report = await runKeepAliveSweep(ctxFor(fs, rec, fakeClock()).ctx as any)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'process_tree_unreadable']])
  assert.equal(rec.calls.some((c) => c.file === 'launchctl'), false)
})

test('an upgrade with no known folder is reported, and spends neither an attempt nor the sweep restart', async () => {
  const fs = machine([
    { id: '7', cwd: null, service: 'canonical', generation: null, state: { pid: 47, claudePid: 57 } },
    { id: '912', cwd: AVA, service: 'canonical', state: {} },
  ])
  const rec = recorder({ ps: [IDLE_PS, psLine(57, 1, 'claude --y')].join('\n') })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const { ctx } = ctxFor(fs, rec, clock)
  const report = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(report.agents.map((a: any) => [a.id, a.state, a.reason]), [['7', 'upgrade_pending', 'no_known_folder'], ['912', 'restarted', 'service']])
  assert.equal(JSON.parse(fs.files.get(keepAliveStatePath(HOME))!).agents['7'].attempts, undefined)
})

// -- a failed agent stays failed until something proves it is up (board row 84296679, fix 4) ----------------------

const NO_CLAUDE_PS = [psLine(1, 0, '/sbin/launchd')].join('\n')

function seedFailed(fs: MemoryFs, id: string, reasonText: string) {
  fs.writeFile(
    keepAliveStatePath(HOME),
    JSON.stringify({
      schemaVersion: 1,
      enabled: true,
      consentSource: 'live',
      agents: { [id]: { state: 'failed', reason: reasonText, since: new Date(T0 - 60_000).toISOString(), attempts: 1, lastRestartAt: new Date(T0 - 60_000).toISOString() } },
    }),
  )
}

test('fix 4 (kc-server 871, 10:42:33 failed then 10:42:59 supervised): the sweep AFTER a failed verify keeps the agent failed while nothing runs', async () => {
  // Up to date (nothing pending), its unit file present, its launch crash looping: the old code
  // classified it by the unit file alone and wrote `supervised canonical`.
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: null }], { installedVersion: '0.62.0' })
  seedFailed(fs, '912', 'agent_deaf_after_restart')
  const rec = recorder({ ps: NO_CLAUDE_PS })
  const clock = fakeClock()
  const report = await runKeepAliveSweep(ctxFor(fs, rec, clock).ctx as any)
  assert.deepEqual(report.agents.map((a: any) => [a.id, a.state, a.reason]), [['912', 'failed', 'agent_deaf_after_restart']])
})

// Review follow-up 5: agent 912 is dead and failed. Its last agent-state.json, two days old, names claude
// 5300. After a reboot ANOTHER agent's claude holds pid 5300, started after that state was written. The
// sweep counted any claude on the state's pid as 912's and cleared failed to supervised. The pid is 912's
// only while it is still the same process (started no later than the state) or a claude on 912's own
// pinned session; another claude on the pid keeps the agent failed.
const ITEM5_PIN = '8c1f0000-0000-4000-8000-000000000912'
function staleStateOnReusedPid(claudeStart: string, claudeCommand: string) {
  const fs = machine([
    {
      id: '912',
      cwd: AVA,
      service: 'canonical',
      state: { pid: 4999, claudePid: 5300, sessionId: ITEM5_PIN, updatedAt: new Date(T0 - 2 * 24 * 60 * MIN).toISOString(), lastActivityAt: new Date(T0 - 2 * 24 * 60 * MIN).toISOString(), runningVersion: '0.62.1' },
    },
  ], { installedVersion: '0.62.1', lastUpdated: '2026-10-01T00:00:00.000Z' })
  seedFailed(fs, '912', 'agent_deaf_after_restart')
  const ps = [psLine(1, 0, '/sbin/launchd'), psLine(5300, 1, claudeCommand, claudeStart)].join('\n')
  // The other claude works in its own folder.
  const rec = recorder({ ps, lsof: `p5300\nfcwd\nn${HOME}/hoai-agents/other\n` })
  return { fs, rec }
}

test('item 5: a stale state\'s claude pid that ANOTHER claude now holds (started later) never clears a failed agent', async () => {
  const { fs, rec } = staleStateOnReusedPid('Tue Oct  6 18:00:00 2026', `claude --resume ${OTHER_PIN}`)
  const report = await runKeepAliveSweep(ctxFor(fs, rec, fakeClock(), { pidAlive: (pid: number) => pid === 5300 }).ctx as any)
  assert.deepEqual(report.agents.map((a: any) => [a.id, a.state, a.reason]), [['912', 'failed', 'agent_deaf_after_restart']])
})

test('item 5 controls: the same process (started before the state) or a claude on the agent\'s own pin still proves it up', async () => {
  // Started before the state was written: the claude the state named, still running.
  const same = staleStateOnReusedPid('Sat Oct  3 08:00:00 2026', `claude --resume ${OTHER_PIN}`)
  const kept = await runKeepAliveSweep(ctxFor(same.fs, same.rec, fakeClock(), { pidAlive: (pid: number) => pid === 5300 }).ctx as any)
  assert.deepEqual(kept.agents.map((a: any) => [a.id, a.state]), [['912', 'supervised']])
  // Started later, but on 912's own pinned session: its own claude.
  const pinned = staleStateOnReusedPid('Tue Oct  6 18:00:00 2026', `claude --resume ${ITEM5_PIN}`)
  const own = await runKeepAliveSweep(ctxFor(pinned.fs, pinned.rec, fakeClock(), { pidAlive: (pid: number) => pid === 5300 }).ctx as any)
  assert.deepEqual(own.agents.map((a: any) => [a.id, a.state]), [['912', 'supervised']])
})

test('fix 4: a launch that is itself failing is failed with no earlier record, and a live daemon ends the hold', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: null }], { installedVersion: '0.62.0' })
  const statusPath = `${HOME}/.bgos-agent/912/launch-status`
  fs.writeFile(statusPath, "2026-10-12 10:41:03 outcome=exited-during-startup answered=[] screen=\"error: unknown option\" rc=1\n")
  fs.writeFile(`${HOME}/.bgos-agent/912/failcount`, '9\n')
  const clock = fakeClock()
  fs.touch(statusPath, clock.now() - 20_000)
  const looping = await runKeepAliveSweep(ctxFor(fs, recorder({ ps: NO_CLAUDE_PS }), clock).ctx as any)
  assert.deepEqual(looping.agents.map((a: any) => [a.state, a.reason]), [['failed', 'launch_failing:exited-during-startup']])

  // The daemon comes up and publishes a fresh state: proof, so it is supervised again.
  clock.advance(60_000)
  fs.writeFile(`${HOME}/.bgos-plugin-state/912/agent-state.json`, stateBody('912', clock.now(), { runningVersion: '0.62.1' }))
  const up = await runKeepAliveSweep(ctxFor(fs, recorder({ ps: IDLE_PS }), clock).ctx as any)
  assert.deepEqual(up.agents.map((a: any) => a.state), ['supervised'])
})

// -- A fresh start is never restarted again (Mark, agent 909, 2026-10-12 17:17:10) ----------------
//
// A marker restart leaves a gap: the old daemon removes agent-state.json on its
// clean stop and the new one publishes only once it holds the pairing lock, so a
// sweep in that gap judges the agent by time ('started_before_install'). The
// launcher had just started claude, yet nothing the sweep counted as activity
// said so: a hand restart was followed 9 s later by a '{}' marker and a second,
// unrequested restart.

function freshStartMachine(ageMs: number, landedAgoMs: number) {
  const startedAt = T0 - ageMs
  return windowsMachine({
    [`${WSTATE}\\run-agent.vbs`]: "' launcher\r\n",
    [`${WSTATE}\\supervisor-generation`]: '2\n',
    [`${WSTATE}\\supervisor.json`]: JSON.stringify({ pid: 777, capabilities: ['relaunch'] }),
    // hoai-core rewrites launch.json right before the claude it starts.
    [`${WSTATE}\\launch.json`]: JSON.stringify(buildLaunchRecipe({ assistantId: '912', cwd: WCWD, argv: [], installMethod: 'marketplace', pluginRoot: WROOT, node: 'node', startedAt: new Date(startedAt - 200).toISOString(), pid: 777 })),
    // The new daemon holds the lock; it has not published agent-state.json yet.
    [`${WHOME}\\.bgos-agent\\credentials-912.json.lock`]: JSON.stringify({ pid: 4912, heartbeatAt: T0 - 1000 }),
    [`${WHOME}\\.claude\\plugins\\installed_plugins.json`]: JSON.stringify({ plugins: { 'hoai@hoai': [{ scope: 'user', version: '0.62.1', installPath: WROOT, lastUpdated: new Date(T0 - landedAgoMs).toISOString() }] } }),
  })
}

function freshStartListing(ageMs: number) {
  return JSON.stringify([
    { ProcessId: 777, ParentProcessId: 1, CreationDate: T0 - 120 * MIN, CommandLine: `"C:\\Program Files\\nodejs\\node.exe" ${WROOT}\\bin\\hoai-core.mjs --keep-alive` },
    { ProcessId: 5912, ParentProcessId: 777, CreationDate: T0 - ageMs, CommandLine: '"C:\\Users\\user\\.local\\bin\\claude.exe" --resume 8c1f0000-0000-4000-8000-000000000001' },
    { ProcessId: 4912, ParentProcessId: 5912, CreationDate: T0 - ageMs + 500, CommandLine: 'bun C:\\x\\server.ts' },
  ])
}

test('win32: a session the launcher started 9 s ago is never restarted by the sweep, whatever the time rule says (the relaunch gap)', async () => {
  const alive = (pid: number) => [777, 4912, 5912].includes(pid)
  const fresh = freshStartMachine(9_000, 5_000)
  const report = await runKeepAliveSweep(windowsCtx(fresh, recorder({ win32Ps: freshStartListing(9_000) }), { pidAlive: alive }) as any)
  assert.equal(fresh.files.has(`${WSTATE}\\restart-requested.json`), false, 'a fresh start must never request another restart')
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'fresh_start']])
  // Control: the same session two hours old (and the install landed after it) restarts as before.
  const old = freshStartMachine(120 * MIN, 30 * MIN)
  const clock = fakeClock()
  clock.onSleep((_ms, at) => {
    if (old.files.has(`${WSTATE}\\probe-requested.json`)) old.writeFile('C:\\Users\\user\\.bgos-plugin-state\\912\\channel-live.json', JSON.stringify({ firstLiveAt: 'x', lastLiveAt: new Date(at).toISOString(), bootedAt: new Date(at).toISOString() }))
  })
  await runKeepAliveSweep(windowsCtx(old, recorder({ win32Ps: freshStartListing(120 * MIN) }), { pidAlive: alive, now: clock.now, sleep: clock.sleep }) as any)
  assert.equal(old.files.get(`${WSTATE}\\restart-requested.json`), '{}')
})

test('fresh start (agent 909, 2026-10-12): a restart judged on the session before a relaunch is never written onto the session after it', async () => {
  const statePath = 'C:\\Users\\user\\.bgos-plugin-state\\912\\agent-state.json'
  const fs = windowsMachine({
    [`${WSTATE}\\run-agent.vbs`]: "' launcher\r\n",
    [`${WSTATE}\\supervisor-generation`]: '2\n',
    [`${WSTATE}\\supervisor.json`]: JSON.stringify({ pid: 777, capabilities: ['relaunch'] }),
    // The OLD daemon's fresh state: an update is pending and the session has been quiet an hour.
    [statePath]: stateBody('912', T0, { claudePid: null }),
  })
  const clock = fakeClock()
  const alive = new Set([777, 4912, 5912])
  const rec = recorder({ win32Ps: winListing(false) })
  let relaunched = false
  const exec = async (file: string, args: readonly string[], o: any = {}) => {
    if (file === 'powershell.exe' && args.includes('-Command') && !relaunched) {
      // While the sweep's listing runs, a person's marker restarts claude: the
      // old daemon removes its state, the launcher rewrites launch.json and
      // starts a new claude, whose daemon takes the lock and publishes.
      relaunched = true
      for (const pid of [4912, 5912]) alive.delete(pid)
      for (const pid of [4913, 6912]) alive.add(pid)
      fs.rm(statePath)
      fs.writeFile(`${WSTATE}\\launch.json`, JSON.stringify(buildLaunchRecipe({ assistantId: '912', cwd: WCWD, argv: [], installMethod: 'marketplace', pluginRoot: WROOT, node: 'node', startedAt: new Date(T0 + 1_158).toISOString(), pid: 777 })))
      fs.writeFile(`${WHOME}\\.bgos-agent\\credentials-912.json.lock`, JSON.stringify({ pid: 4913, heartbeatAt: T0 + 2_000 }))
      fs.writeFile(statePath, stateBody('912', T0 + 9_400, { pid: 4913, claudePid: null, pendingRestartVersion: null, lastActivityAt: new Date(T0 + 1_500).toISOString() }))
      clock.advance(9_400)
      return {
        code: 0,
        stdout: JSON.stringify([
          { ProcessId: 4100, ParentProcessId: 1, CreationDate: T0 - 120 * MIN, CommandLine: 'C:\\Windows\\System32\\cmd.exe' },
          { ProcessId: 6912, ParentProcessId: 4100, CreationDate: T0 + 1_100, CommandLine: '"C:\\Users\\user\\.local\\bin\\claude.exe" --resume 8c1f0000-0000-4000-8000-000000000001' },
          { ProcessId: 6001, ParentProcessId: 6912, CreationDate: T0 + 1_200, CommandLine: 'node C:\\x\\bin\\bgos-launch.mjs C:\\x\\server.ts' },
          { ProcessId: 4913, ParentProcessId: 6001, CreationDate: T0 + 1_300, CommandLine: 'bun C:\\x\\server.ts' },
        ]),
        stderr: '',
        error: null,
        timedOut: false,
      }
    }
    return rec.exec(file, args, o)
  }
  const report = await runKeepAliveSweep(windowsCtx(fs, rec, { exec, now: clock.now, sleep: clock.sleep, pidAlive: (pid: number) => alive.has(pid) }) as any)
  assert.ok(relaunched, 'the relaunch happened during the listing')
  assert.equal(fs.files.has(`${WSTATE}\\restart-requested.json`), false, 'the judgement was about the session before the relaunch; it is never written onto the new one')
  assert.equal(fs.files.has(`${WSTATE}\\probe-requested.json`), false)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'fresh_start']])
})

test('a restart marker already on disk (a person\'s, or one the takeover still owes) is never rewritten and spends nothing', async () => {
  const mark = '{"reason":"marker proof","requestedBy":"mark"}' + ' '.repeat(22)
  const fs = windowsMachine({
    [`${WSTATE}\\run-agent.vbs`]: "' launcher\r\n",
    [`${WSTATE}\\supervisor-generation`]: '2\n',
    [`${WSTATE}\\supervisor.json`]: JSON.stringify({ pid: 777, capabilities: ['relaunch'] }),
    ['C:\\Users\\user\\.bgos-plugin-state\\912\\agent-state.json']: stateBody('912', T0, { claudePid: null }),
    [`${WSTATE}\\restart-requested.json`]: mark,
  })
  // Written 20 s ago: a pending request the launcher or the takeover is about to act on.
  fs.touch(`${WSTATE}\\restart-requested.json`, T0 - 20_000)
  const report = await runKeepAliveSweep(windowsCtx(fs, recorder({ win32Ps: winListing(false) }), { pidAlive: (pid: number) => [777, 4912, 5912].includes(pid) }) as any)
  assert.equal(fs.files.get(`${WSTATE}\\restart-requested.json`), mark, 'byte for byte')
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['waiting_idle', 'restart_already_requested']])
})

test('a marker stranded longer than anyone takes to act on it does not block the restart: the sweep rewrites it', async () => {
  const fs = windowsMachine({
    [`${WSTATE}\\run-agent.vbs`]: "' launcher\r\n",
    [`${WSTATE}\\supervisor-generation`]: '2\n',
    [`${WSTATE}\\supervisor.json`]: JSON.stringify({ pid: 777, capabilities: ['relaunch'] }),
    ['C:\\Users\\user\\.bgos-plugin-state\\912\\agent-state.json']: stateBody('912', T0, { claudePid: null }),
    [`${WSTATE}\\restart-requested.json`]: '{"left":"by an exhausted launcher"}',
  })
  fs.touch(`${WSTATE}\\restart-requested.json`, T0 - 10 * MIN)
  const clock = fakeClock()
  clock.onSleep((_ms, at) => {
    if (fs.files.has(`${WSTATE}\\probe-requested.json`)) fs.writeFile('C:\\Users\\user\\.bgos-plugin-state\\912\\channel-live.json', JSON.stringify({ firstLiveAt: 'x', lastLiveAt: new Date(at).toISOString(), bootedAt: new Date(at).toISOString() }))
  })
  const report = await runKeepAliveSweep(windowsCtx(fs, recorder({ win32Ps: winListing(false) }), { now: clock.now, sleep: clock.sleep, pidAlive: (pid: number) => [777, 4912, 5912].includes(pid) }) as any)
  assert.equal(fs.files.get(`${WSTATE}\\restart-requested.json`), '{}')
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'marker']])
})

test('off the marker tier a marker on disk never blocks the restart (a canonical service restarts through the service)', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }])
  fs.writeFile(`${HOME}/.bgos-agent/912/supervisor.json`, JSON.stringify({ pid: 3000, capabilities: ['relaunch'], startedAt: 'x' }))
  fs.writeFile(`${HOME}/.bgos-agent/912/restart-requested.json`, '{"left":"by an exhausted launcher"}')
  const ps = [
    psLine(1, 0, '/sbin/launchd'),
    psLine(2900, 1, `tmux -L hoai-912 new-session -d -s hoai-912 -x 200 -y 50 -c ${AVA} /usr/bin/env HOAI_SUPERVISED=1 node ${OLD_ROOT}/bin/hoai-core.mjs`),
    psLine(3000, 2900, `node ${OLD_ROOT}/bin/hoai-core.mjs`),
    psLine(5912, 3000, 'claude --resume 8c1f0000-0000-4000-8000-000000000001'),
    psLine(4912, 5912, `node ${OLD_ROOT}/server.ts`),
  ].join('\n')
  const rec = recorder({ ps })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const report = await runKeepAliveSweep(ctxFor(fs, rec, clock, { pidAlive: (pid: number) => [3000, 4912, 5912].includes(pid) }).ctx as any)
  assert.deepEqual(rec.calls.filter((c) => c.file === 'launchctl').map((c) => c.args), KICKSTART_912)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
})

// -- the restart line: the watcher's own restarts tell the session they bring up -------

const NOTICE_912 = `${HOME}/.bgos-agent/912/${RESTART_NOTICE_FILE_NAME}`

test('restart line: the sweep restarting an idle agent onto an installed update leaves "restarted by the watcher ... to load an update"', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }])
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const report = await runKeepAliveSweep(ctxFor(fs, rec, clock).ctx as any)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
  const notice = parseRestartNotice(fs.files.get(NOTICE_912) ?? null)
  assert.deepEqual(notice, { by: 'watcher', atMs: T0, why: 'update' })
  assert.equal(restartLine(notice), `[hoai] You were restarted by the watcher at ${new Date(T0).toISOString().slice(11, 16)} UTC to load an update; your conversation continued.`)
})

test('restart line: the sweep upgrading a generation 1 supervisor (a reinstall that restarts the agent) leaves the same notice', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', generation: null, state: { runningVersion: '0.62.1' } }])
  const rec = recorder({ ps: IDLE_PS })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const report = await runKeepAliveSweep(ctxFor(fs, rec, clock).ctx as any)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'reinstall']])
  assert.deepEqual(parseRestartNotice(fs.files.get(NOTICE_912) ?? null), { by: 'watcher', atMs: T0, why: 'update' })
})

test('restart line: a sweep that restarts nothing (a turn in flight) leaves no notice', async () => {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: { turnInFlight: true, lastActivityAt: new Date(T0 - 60_000).toISOString() } }])
  const rec = recorder({ ps: IDLE_PS })
  const report = await runKeepAliveSweep(ctxFor(fs, rec, fakeClock()).ctx as any)
  assert.notEqual(report.agents[0]?.state, 'restarted')
  assert.equal(fs.files.has(NOTICE_912), false)
})

test('restart line (win32): a crash the watcher recovers by starting the task is a restart nobody asked for: no notice, as on posix where the service relaunches it', async () => {
  const fs = crashedMachine()
  const rec = recorder({ win32Ps: listed() })
  const report = await runKeepAliveSweep(windowsCtx(fs, rec, { pidAlive: aliveIn() }) as any)
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['supervised', 'task_started']])
  assert.equal([...fs.files.keys()].some((p) => p.endsWith(RESTART_NOTICE_FILE_NAME)), false)
})

// -- deafwatch: a live claude whose channel never came up (mission 298 goal 21) -------------------
//
// Ares's Windows PC, 2026-11-13: antivirus removed bin/bgos-launch.mjs (with hoai-core.mjs and the
// browser host's launch and MCP scripts). Ares relaunched, claude came up, the bgos MCP server died
// at once with MODULE_NOT_FOUND, and the session sat deaf for 11 hours: the sweep saw the claude
// process and wrote `supervised`. The channel's own heartbeat (the daemon's beacon) is now part of
// the health check: a claude of the agent up past CHANNEL_START_GRACE_MS (5 min) with no live channel
// is the failed `no-channel-heartbeat` finding the Helper reads, restarted through the usual gates
// and logged as not fixed while it stays deaf, naming any plugin file the channel needs that is gone.

const DEAF_PIN = '8c1f0000-0000-4000-8000-0000000d0912'
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** `ps -o lstart=` for an instant, in the local zone the listing parser reads it in. */
function lstartOf(ms: number) {
  const d = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${WEEKDAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2, ' ')} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())} ${d.getFullYear()}`
}
const BEACON_912 = `${HOME}/.bgos-plugin-state/912/channel-beacon.json`

/**
 * Agent 912 under its canonical service, nothing to update, its plugin root whole but for `missing`.
 * Its last daemon's state is 11 hours old (that daemon is gone); `beaconAt` is its channel's last beat.
 */
function deafMachine(opts: { missing?: string[]; beaconAt?: number | null; freshState?: boolean } = {}) {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: null }], { lastUpdated: '2026-10-06T06:00:00.000Z' })
  for (const [path, text] of Object.entries(channelFilesAt(ROOT))) {
    if (!(opts.missing ?? []).some((rel) => path === `${ROOT}/${rel}`)) fs.writeFile(path, text)
  }
  fs.writeFile(`${HOME}/.bgos-agent/912/session-id`, `${DEAF_PIN}\n`)
  const stateAt = opts.freshState ? T0 : T0 - 11 * 60 * MIN
  fs.writeFile(`${HOME}/.bgos-plugin-state/912/agent-state.json`, stateBody('912', stateAt, { sessionId: DEAF_PIN, runningVersion: '0.62.1', lastActivityAt: new Date(stateAt - 60 * MIN).toISOString() }))
  if (opts.beaconAt != null) {
    fs.writeFile(BEACON_912, JSON.stringify({ beaconAt: opts.beaconAt, pid: 4912 }))
    fs.touch(BEACON_912, opts.beaconAt)
  }
  return fs
}

/** The process table: the agent's claude on its pinned session, started at `startedAt`, and its MCP server only when it runs. */
function deafPs(startedAt: number, opts: { mcp?: boolean; pin?: boolean } = {}) {
  const claude = opts.pin === false ? 'claude --dangerously-skip-permissions' : `claude --resume ${DEAF_PIN} --dangerously-load-development-channels server:bgos`
  const lines = [psLine(1, 0, '/sbin/launchd'), psLine(5912, 4100, claude, lstartOf(startedAt))]
  if (opts.mcp) lines.push(psLine(4912, 5912, `node ${ROOT}/bin/bgos-launch.mjs ${ROOT}/server.ts`, lstartOf(startedAt + 2_000)))
  return lines.join('\n')
}

const deafRecord = (fs: MemoryFs) => JSON.parse(fs.files.get(keepAliveStatePath(HOME))!).agents['912']
const kicks = (rec: ReturnType<typeof recorder>) => rec.calls.filter((c) => c.file === 'launchctl' && c.args[0] === 'kickstart').length

/** The watcher's own pace: one sweep a minute for `minutes` minutes; the report of the last. */
async function sweepFor(ctx: unknown, clock: ReturnType<typeof fakeClock>, minutes: number) {
  let last: any = null
  for (let i = 0; i < minutes; i++) {
    clock.advance(MIN)
    last = await runKeepAliveSweep(ctx as any)
  }
  return last
}
/** A first deaf look, then the minute sweeps up to the one that confirms it (review F1); the report of that one. */
async function confirmedSweep(ctx: unknown, clock: ReturnType<typeof fakeClock>) {
  await runKeepAliveSweep(ctx as any)
  return sweepFor(ctx, clock, CHANNEL_DEAF_CONFIRM_MS / MIN)
}

test('deafwatch (red first): a claude whose MCP never started (bin/bgos-launch.mjs removed) is flagged once past the start grace, restarted, and logged not fixed while it stays deaf; it names the missing file', async () => {
  const clock = fakeClock()
  const startedAt = T0 - 2 * MIN
  const fs = deafMachine({ missing: ['bin/bgos-launch.mjs'], beaconAt: T0 - 11 * 60 * MIN })
  const rec = recorder({ ps: deafPs(startedAt) })
  const { ctx, logs } = ctxFor(fs, rec, clock, { pidAlive: (pid: number) => [5912, 4100].includes(pid) })

  // 2 min after the launch: a start still coming up is no finding, and nothing is touched.
  const early = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(early.agents.map((a: any) => [a.state, a.reason]), [['supervised', 'canonical']])
  assert.equal(kicks(rec), 0)

  // 6 min after it (past the 5 min grace): deaf at first look, and one look is not acted on (review F1).
  clock.advance(4 * MIN)
  const first = await runKeepAliveSweep(ctx as any)
  assert.equal(kicks(rec), 0, 'a first deaf look restarts nothing')
  assert.deepEqual(first.agents.map((a: any) => [a.state, a.reason]), [['supervised', 'canonical']])
  assert.ok(logs.some((l) => l.includes('keep-alive 912: no live channel seen (no_channel_process); acting only if a sweep 2 min from now still sees it')), logs.join('\n'))

  // 8 min after it, every minute's sweep having seen it deaf: confirmed. The sweep restarts it through its
  // service, the channel does not come back (the file is still gone), and the row says so and names the file.
  const deaf = await sweepFor(ctx, clock, 2)
  assert.equal(kicks(rec), 1, 'one restart through the agent\'s own service')
  assert.deepEqual(deaf.agents.map((a: any) => [a.state, a.reason]), [['failed', 'no-channel-heartbeat: missing bin/bgos-launch.mjs; no live channel (agent_deaf_after_restart)']])
  const record = deafRecord(fs)
  assert.equal(record.target, 'channel-deaf')
  assert.equal(record.attempts, 1)
  assert.deepEqual(record.missingFiles, ['bin/bgos-launch.mjs'], 'the record names the missing plugin file')
  assert.ok(
    logs.some((l) => l.includes('keep-alive 912: claude up 8 min with no live channel (no_channel_process, last beacon 666 min ago); plugin files missing at the plugin root: bin/bgos-launch.mjs')),
    logs.join('\n'),
  )
  // No personal path rides the heartbeat: plugin relative names only.
  assert.ok(!deaf.agents[0].reason.includes(HOME))

  // The next sweep: still deaf, inside the 30 min restart interval. Still failed, still named, the
  // same `since` (the finding holds, it does not churn), and no second restart.
  clock.advance(1 * MIN)
  const held = await runKeepAliveSweep(ctx as any)
  assert.equal(kicks(rec), 1)
  assert.deepEqual(held.agents.map((a: any) => [a.state, a.reason, a.since]), [['failed', 'no-channel-heartbeat: missing bin/bgos-launch.mjs; no live channel (restart_rate_limited)', deaf.agents[0].since]])
  assert.equal(logs.filter((l) => l.includes('with no live channel')).length, 1, 'the full finding is logged once per episode')
})

test('deafwatch: the three restarts a deaf channel gets are the usual budget (one per 30 min), then failed attempts_exhausted, still named', async () => {
  const clock = fakeClock()
  const fs = deafMachine({ missing: ['bin/bgos-launch.mjs', 'bin/hoai-core.mjs', 'bin/hoai-browser-launch.mjs', 'bin/hoai-browser-mcp.mjs'] })
  const rec = recorder({ ps: deafPs(T0 - 11 * 60 * MIN) })
  const { ctx } = ctxFor(fs, rec, clock, { pidAlive: (pid: number) => [5912, 4100].includes(pid) })
  // A sweep a minute, as the watcher runs, for 100 minutes: confirmed at minute 2, then one restart per 30 min.
  await runKeepAliveSweep(ctx as any)
  const spent = await sweepFor(ctx, clock, 100)
  assert.equal(kicks(rec), 3, 'no fourth restart')
  assert.deepEqual(spent.agents.map((a: any) => [a.state, a.reason]), [['failed', 'no-channel-heartbeat: missing bin/bgos-launch.mjs, bin/hoai-core.mjs +2; no live channel (attempts_exhausted)']])
  assert.deepEqual(deafRecord(fs).missingFiles, ['bin/bgos-launch.mjs', 'bin/hoai-core.mjs', 'bin/hoai-browser-launch.mjs', 'bin/hoai-browser-mcp.mjs'])
  // Never offered as an update to restart onto: no pending on the entry.
  assert.equal('pending' in spent.agents[0], false)
})

test('deafwatch: a restart that brings the channel back is `restarted`, and a channel that then stays live for 30 min ends the episode (its attempts start over)', async () => {
  const clock = fakeClock()
  const fs = deafMachine({ beaconAt: T0 - 11 * 60 * MIN })
  const rec = recorder({ ps: deafPs(T0 - 11 * 60 * MIN) })
  answerProbes(fs, clock, ['912'])
  const { ctx } = ctxFor(fs, rec, clock, { pidAlive: (pid: number) => [5912, 4100].includes(pid) })
  const fixed = await confirmedSweep(ctx, clock)
  assert.equal(kicks(rec), 1)
  assert.deepEqual(fixed.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
  assert.equal('missingFiles' in deafRecord(fs), false)
  const beat = () => {
    fs.writeFile(BEACON_912, JSON.stringify({ beaconAt: clock.now(), pid: 4912 }))
    fs.touch(BEACON_912, clock.now())
  }
  // The new daemon beacons: supervised at once, and no run of deaf looks is left on the record.
  clock.advance(2 * MIN)
  beat()
  const live = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(live.agents.map((a: any) => [a.state, a.reason]), [['supervised', 'canonical']])
  assert.equal('deafSince' in deafRecord(fs), false)
  // Review F5: a short live spell does not give the episode's restarts back.
  assert.equal(deafRecord(fs).attempts, 1)
  assert.equal(deafRecord(fs).target, 'channel-deaf')
  // Live for CHANNEL_DEAF_EPISODE_CLEAR_MS: the episode ends.
  clock.advance(CHANNEL_DEAF_EPISODE_CLEAR_MS)
  beat()
  await runKeepAliveSweep(ctx as any)
  assert.equal(deafRecord(fs).attempts, 0)
  assert.equal(deafRecord(fs).target, null)
  assert.equal('deafLiveSince' in deafRecord(fs), false)
})

test('restart line (deafwatch): a deaf channel the sweep restarts is told the watcher restarted it, never "to load an update", since no update was loaded', async () => {
  const clock = fakeClock()
  const fs = deafMachine({ beaconAt: T0 - 11 * 60 * MIN })
  const rec = recorder({ ps: deafPs(T0 - 11 * 60 * MIN) })
  answerProbes(fs, clock, ['912'])
  const { ctx } = ctxFor(fs, rec, clock, { pidAlive: (pid: number) => [5912, 4100].includes(pid) })
  const fixed = await confirmedSweep(ctx, clock)
  assert.equal(kicks(rec), 1)
  assert.deepEqual(fixed.agents.map((a: any) => [a.state, a.reason]), [['restarted', 'service']])
  const notice = parseRestartNotice(fs.files.get(NOTICE_912) ?? null)
  assert.ok(notice, 'the session the restart brings up is told it was restarted')
  assert.deepEqual({ by: notice.by, why: notice.why }, { by: 'watcher', why: undefined })
  assert.ok(notice.atMs > T0 && notice.atMs <= clock.now(), 'stamped at the restart')
  assert.match(restartLine(notice), /^\[hoai\] You were restarted by the watcher at \d\d:\d\d UTC; your conversation continued\.$/)
})

test('deafwatch review F5: a channel that comes back after each restart and dies again is ONE episode: three restarts, then failed attempts_exhausted, never a restart every 30 min for ever', async () => {
  const clock = fakeClock()
  const fs = deafMachine({ beaconAt: T0 - 11 * 60 * MIN })
  const rec = recorder({ ps: deafPs(T0 - 11 * 60 * MIN) })
  answerProbes(fs, clock, ['912'])
  const { ctx } = ctxFor(fs, rec, clock, { pidAlive: (pid: number) => [5912, 4100].includes(pid) })
  let report: any = null
  for (let round = 0; round < 5; round++) {
    // Deaf until a restart lands (the beacon left 11 h old or as the last live spell left it), swept every minute...
    report = await confirmedSweep(ctx, clock)
    report = await sweepFor(ctx, clock, 30)
    // ...then live for 5 minutes after each restart, and silent again.
    fs.writeFile(BEACON_912, JSON.stringify({ beaconAt: clock.now(), pid: 4912 }))
    fs.touch(BEACON_912, clock.now())
    await sweepFor(ctx, clock, 1)
    clock.advance(CHANNEL_DEAF_EPISODE_CLEAR_MS / 6)
  }
  assert.equal(kicks(rec), 3, 'the episode\'s three restarts, and no more')
  assert.equal(deafRecord(fs).attempts, 3)
  assert.match(report.agents[0].reason, /^no-channel-heartbeat: .*\(attempts_exhausted\)$/)
})

test('deafwatch: once the channel is live again the record no longer names missing files', async () => {
  const clock = fakeClock()
  const fs = deafMachine({ missing: ['bin/bgos-launch.mjs'] })
  const rec = recorder({ ps: deafPs(T0 - 11 * 60 * MIN) })
  const { ctx } = ctxFor(fs, rec, clock, { pidAlive: (pid: number) => [5912, 4100].includes(pid) })
  await confirmedSweep(ctx, clock)
  assert.deepEqual(deafRecord(fs).missingFiles, ['bin/bgos-launch.mjs'])
  // The file is put back (a reinstall), the agent comes up and beacons.
  fs.writeFile(`${ROOT}/bin/bgos-launch.mjs`, '// back\n')
  clock.advance(2 * MIN)
  fs.writeFile(BEACON_912, JSON.stringify({ beaconAt: clock.now(), pid: 4912 }))
  fs.touch(BEACON_912, clock.now())
  const live = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(live.agents.map((a: any) => a.state), ['supervised'])
  assert.equal('missingFiles' in deafRecord(fs), false)
})

test('deafwatch: a deaf failure is not undone by a relaunched claude still inside its grace; only a live channel ends it', async () => {
  const clock = fakeClock()
  const fs = deafMachine({ missing: ['bin/bgos-launch.mjs'] })
  const rec = recorder({ ps: deafPs(T0 - 11 * 60 * MIN) })
  const { ctx } = ctxFor(fs, rec, clock, { pidAlive: (pid: number) => [5912, 4100].includes(pid) })
  const deaf = await confirmedSweep(ctx, clock)
  assert.equal(deaf.agents[0].state, 'failed')
  // Someone relaunched it a minute ago: the new claude has proven nothing yet.
  clock.advance(2 * MIN)
  const relaunched = recorder({ ps: deafPs(clock.now() - 1 * MIN) })
  const again = await runKeepAliveSweep(ctxFor(fs, relaunched, clock, { pidAlive: (pid: number) => [5912, 4100].includes(pid) }).ctx as any)
  assert.deepEqual(again.agents.map((a: any) => [a.state, a.reason, a.since]), [[deaf.agents[0].state, deaf.agents[0].reason, deaf.agents[0].since]])
  assert.equal(kicks(relaunched), 0)
})

test('deafwatch: no false alarm. A healthy agent, a daemon whose beacon is fresh, a daemon that never beaconed, a channel that went quiet a minute ago, and a claude only its folder ties to the agent are all left as they were', async () => {
  const cases: Array<{ name: string; fs: MemoryFs; ps: string; alive: number[] }> = [
    // A live daemon (fresh state) beaconing a few seconds ago, claude up for hours.
    { name: 'healthy', fs: deafMachine({ freshState: true, beaconAt: T0 - 5_000 }), ps: deafPs(T0 - 3 * 60 * MIN, { mcp: true }), alive: [4912, 5912, 4100] },
    // A daemon that runs and has written no beacon (one standing down beside another session): unknown, not deaf.
    { name: 'no beacon yet', fs: deafMachine({ freshState: true }), ps: deafPs(T0 - 3 * 60 * MIN, { mcp: true }), alive: [4912, 5912, 4100] },
    // The daemon went away a minute ago; its last beat is 1 min old: not deaf yet (a restart of the MCP takes seconds).
    { name: 'beacon still fresh', fs: deafMachine({ beaconAt: T0 - 1 * MIN }), ps: deafPs(T0 - 3 * 60 * MIN), alive: [5912, 4100] },
    // A plain claude in the folder with nothing on its command line that says it is the agent's.
    { name: 'not proven the agent\'s', fs: deafMachine(), ps: deafPs(T0 - 3 * 60 * MIN, { pin: false }), alive: [5912, 4100] },
  ]
  for (const c of cases) {
    const rec = recorder({ ps: c.ps, lsof: `p5912\nn${AVA}\n` })
    const report = await runKeepAliveSweep(ctxFor(c.fs, rec, fakeClock(), { pidAlive: (pid: number) => c.alive.includes(pid) }).ctx as any)
    assert.deepEqual(report.agents.map((a: any) => a.state), ['supervised'], c.name)
    assert.equal(kicks(rec), 0, c.name)
  }
})

test('deafwatch: a daemon that runs but whose beacon went stale (channel silent) past the grace is deaf too', async () => {
  const clock = fakeClock()
  const fs = deafMachine({ freshState: true, beaconAt: T0 - 20 * MIN })
  const rec = recorder({ ps: deafPs(T0 - 3 * 60 * MIN, { mcp: true }) })
  const { ctx } = ctxFor(fs, rec, clock, { pidAlive: (pid: number) => [4912, 5912, 4100].includes(pid) })
  // The daemon keeps publishing its state every minute; only its beacon is stale.
  const publish = () => fs.writeFile(`${HOME}/.bgos-plugin-state/912/agent-state.json`, stateBody('912', clock.now(), { sessionId: DEAF_PIN, runningVersion: '0.62.1', lastActivityAt: new Date(T0 - 60 * MIN).toISOString() }))
  let report: any = await runKeepAliveSweep(ctx as any)
  for (let i = 0; i < CHANNEL_DEAF_CONFIRM_MS / MIN; i++) {
    clock.advance(MIN)
    publish()
    report = await runKeepAliveSweep(ctx as any)
  }
  assert.equal(report.agents[0].state, 'failed')
  assert.match(report.agents[0].reason, /^no-channel-heartbeat: channel silent \(/)
})

test('deafwatch (win32, Ares): the launcher\'s hoai-core.mjs and the MCP launcher removed, claude up on its pin for 11 h with no daemon: failed no-channel-heartbeat naming the files, never a task start beside it', async () => {
  const own = [{ ProcessId: 5912, ParentProcessId: 4100, CreationDate: T0 - 11 * 60 * MIN, CommandLine: `"C:\\Users\\user\\.local\\bin\\claude.exe" --resume ${PIN} --dangerously-load-development-channels server:hoai` }]
  const fs = crashedMachine({}, { activityAt: T0 - 11 * 60 * MIN })
  for (const rel of ['bin\\bgos-launch.mjs', 'bin\\hoai-core.mjs', 'bin\\hoai-browser-launch.mjs', 'bin\\hoai-browser-mcp.mjs']) fs.rm(`${WROOT}\\${rel}`)
  const rec = recorder({ win32Ps: listed(own) })
  const logs: string[] = []
  const report = await runKeepAliveSweep(windowsCtx(fs, rec, { pidAlive: aliveIn(own), log: (l: string) => logs.push(l) }) as any)
  assert.deepEqual(starts(rec), [])
  assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['failed', 'no-channel-heartbeat: missing bin/bgos-launch.mjs, bin/hoai-core.mjs +2; no live channel (supervisor_v2_unavailable)']])
  assert.deepEqual(JSON.parse(fs.files.get(keepAliveStatePath(WHOME))!).agents['912'].missingFiles, ['bin/bgos-launch.mjs', 'bin/hoai-core.mjs', 'bin/hoai-browser-launch.mjs', 'bin/hoai-browser-mcp.mjs'])
  assert.ok(logs.some((l) => l.includes('plugin files missing at the plugin root: bin/bgos-launch.mjs, bin/hoai-core.mjs, bin/hoai-browser-launch.mjs, bin/hoai-browser-mcp.mjs')), logs.join('\n'))
})

test('deafwatch (Ares 17:29Z): a deaf channel is restarted though its session wrote a minute ago; a job under claude still holds it', async () => {
  for (const job of [false, true]) {
    const clock = fakeClock()
    const fs = deafMachine({ missing: ['bin/bgos-launch.mjs'] })
    // The session's transcript, touched a minute ago.
    const transcript = transcriptPathFor({ configDir: CONFIG, cwd: AVA, sessionId: DEAF_PIN })
    fs.writeFile(transcript, '{"type":"assistant"}\n')
    fs.touch(transcript, T0 - 1 * MIN)
    const ps = deafPs(T0 - 20 * MIN) + (job ? `\n${psLine(6000, 5912, `/bin/zsh -c source ${HOME}/.claude/shell-snapshots/snapshot-zsh-1.sh && eval 'python monitor.py'`)}` : '')
    const rec = recorder({ ps })
    const report = await confirmedSweep(ctxFor(fs, rec, clock, { pidAlive: (pid: number) => [5912, 4100, 6000].includes(pid) }).ctx, clock)
    if (job) {
      assert.equal(kicks(rec), 0, 'never a kill of a job')
      assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['failed', 'no-channel-heartbeat: missing bin/bgos-launch.mjs; no live channel (background_job)']])
    } else {
      assert.equal(kicks(rec), 1, 'restarted, not held for recent_activity')
      assert.deepEqual(report.agents.map((a: any) => [a.state, a.reason]), [['failed', 'no-channel-heartbeat: missing bin/bgos-launch.mjs; no live channel (agent_deaf_after_restart)']])
    }
  }
})

// -- deafwatch round 2 (review rvdeafwatch) ------------------------------------------------------

/** What a daemon that slept with its computer left behind: its state and beacon, both written at `at`. */
function daemonWroteAt(fs: MemoryFs, at: number) {
  const statePath = `${HOME}/.bgos-plugin-state/912/agent-state.json`
  fs.writeFile(statePath, stateBody('912', at, { sessionId: DEAF_PIN, runningVersion: '0.62.1', lastActivityAt: new Date(at - 10 * MIN).toISOString() }))
  fs.touch(statePath, at)
  fs.writeFile(BEACON_912, JSON.stringify({ beaconAt: at, pid: 4912 }))
  fs.touch(BEACON_912, at)
}

test('deafwatch review F1 (red on 3b55728): a laptop that wakes from 2 h of sleep is not restarted by the first sweep, before its daemon ticks', async () => {
  const clock = fakeClock()
  const fs = deafMachine()
  // The computer slept 2 h with the agent up: every file its healthy daemon writes is 2 h old, its claude 3 h old,
  // and its MCP server is right there under claude.
  daemonWroteAt(fs, T0 - 120 * MIN)
  const rec = recorder({ ps: deafPs(T0 - 180 * MIN, { mcp: true }) })
  const { ctx } = ctxFor(fs, rec, clock, { pidAlive: (pid: number) => [4912, 5912, 4100].includes(pid) })
  // The watcher's loop runs the sweep the moment it wakes.
  const woke = await runKeepAliveSweep(ctx as any)
  assert.equal(kicks(rec), 0, 'no restart on the first look after wake')
  assert.deepEqual(woke.agents.map((a: any) => [a.state, a.reason]), [['supervised', 'canonical']])
  // The daemon's first tick lands within the minute: the next sweep finds it live, and nothing is left on the record.
  clock.advance(MIN)
  daemonWroteAt(fs, clock.now())
  const next = await runKeepAliveSweep(ctx as any)
  assert.equal(kicks(rec), 0)
  assert.deepEqual(next.agents.map((a: any) => [a.state, a.reason]), [['supervised', 'canonical']])
  assert.equal('deafSince' in deafRecord(fs), false)
})

test('deafwatch review F1: a sleep between two deaf looks starts the confirmation over; a channel deaf through 2 min awake is still restarted', async () => {
  const clock = fakeClock()
  const fs = deafMachine({ beaconAt: T0 - 120 * MIN })
  const rec = recorder({ ps: deafPs(T0 - 180 * MIN) })
  const { ctx } = ctxFor(fs, rec, clock, { pidAlive: (pid: number) => [5912, 4100].includes(pid) })
  await runKeepAliveSweep(ctx as any)
  // It sleeps again for 2 h right after that look: what was seen before the sleep proves nothing now.
  clock.advance(120 * MIN)
  await runKeepAliveSweep(ctx as any)
  await sweepFor(ctx, clock, 1)
  assert.equal(kicks(rec), 0, 'two looks with a sleep between them are not one run')
  // Awake and deaf at every minute's sweep for 2 min: confirmed, restarted.
  await sweepFor(ctx, clock, 1)
  assert.equal(kicks(rec), 1)
})

test('deafwatch review F2 (red on 3b55728): hoai wrote claude-login-expired for THIS claude (the shared login failed, it chose not to relaunch): reported as the login, never restarted, never "never connected"', async () => {
  const statusPath = `${HOME}/.bgos-agent/912/launch-status`
  for (const which of ['this launch', 'an earlier launch'] as const) {
    const clock = fakeClock()
    const fs = deafMachine()
    // bin/hoai-core.mjs launchStatusLine, as it writes the alert after 3 min with no heartbeat.
    fs.writeFile(statusPath, '2026-10-06T18:43:00.000Z outcome=claude-login-expired waited=180s failedAt=2026-10-06T18:40:00.000Z\n')
    fs.touch(statusPath, which === 'this launch' ? T0 - 17 * MIN : T0 - 25 * MIN)
    const rec = recorder({ ps: deafPs(T0 - 20 * MIN) })
    const { ctx, logs } = ctxFor(fs, rec, clock, { pidAlive: (pid: number) => [5912, 4100].includes(pid) })
    await confirmedSweep(ctx, clock)
    const report = await sweepFor(ctx, clock, 3)
    if (which === 'this launch') {
      assert.equal(kicks(rec), 0, 'a restart cannot fix the login')
      assert.equal(report.agents[0].state, 'failed')
      assert.match(report.agents[0].reason, /^claude-login-expired: /, 'the Helper reads Signed out')
      assert.ok(!report.agents[0].reason.includes('no-channel-heartbeat'), 'never "never connected"')
      assert.equal(logs.filter((l) => l.includes('the Claude login failed (claude-login-expired)')).length, 1, logs.join('\n'))
    } else {
      // A status from before this claude started says nothing about it: the deaf channel is restarted as usual.
      assert.equal(kicks(rec), 1, which)
      assert.match(report.agents[0].reason, /^no-channel-heartbeat: /)
    }
  }
})

test('deafwatch review F4 (K2): the NEWEST claude of the agent is judged: a relaunch still inside its grace beside an older one is no alarm', async () => {
  const clock = fakeClock()
  const fs = deafMachine({ beaconAt: T0 - 11 * 60 * MIN })
  const pinned = `claude --resume ${DEAF_PIN} --dangerously-load-development-channels server:bgos`
  const ps = [psLine(1, 0, '/sbin/launchd'), psLine(5912, 4100, pinned, lstartOf(T0 - 180 * MIN)), psLine(5913, 4100, pinned, lstartOf(T0 - 1 * MIN))].join('\n')
  const rec = recorder({ ps })
  const { ctx } = ctxFor(fs, rec, clock, { pidAlive: (pid: number) => [5912, 5913, 4100].includes(pid) })
  const report = await confirmedSweep(ctx, clock)
  assert.equal(kicks(rec), 0)
  assert.deepEqual(report.agents.map((a: any) => a.state), ['supervised'])
})

test('deafwatch review F4 (K6): a claude known only as the parent of the agent\'s live daemon is judged (its beacon silent 20 min: deaf)', async () => {
  const clock = fakeClock()
  const fs = deafMachine({ beaconAt: T0 - 20 * MIN })
  const statePath = `${HOME}/.bgos-plugin-state/912/agent-state.json`
  // The daemon publishes every minute and names no claude; nothing on claude's command line says whose it is.
  const publish = () => {
    fs.writeFile(statePath, stateBody('912', clock.now(), { sessionId: DEAF_PIN, claudePid: null, runningVersion: '0.62.1', lastActivityAt: new Date(T0 - 60 * MIN).toISOString() }))
    fs.touch(statePath, clock.now())
  }
  publish()
  const rec = recorder({ ps: deafPs(T0 - 180 * MIN, { mcp: true, pin: false }) })
  const { ctx } = ctxFor(fs, rec, clock, { pidAlive: (pid: number) => [4912, 5912, 4100].includes(pid) })
  let report: any = await runKeepAliveSweep(ctx as any)
  for (let i = 0; i < CHANNEL_DEAF_CONFIRM_MS / MIN; i++) {
    clock.advance(MIN)
    publish()
    report = await runKeepAliveSweep(ctx as any)
  }
  assert.equal(report.agents[0].state, 'failed')
  assert.match(report.agents[0].reason, /^no-channel-heartbeat: channel silent \(/)
})

test('deafwatch review F4 (K3): the claude a verified keepalive names is judged, though nothing on its command line says whose it is', async () => {
  const clock = fakeClock()
  const fs = deafMachine({ beaconAt: T0 - 11 * 60 * MIN })
  fs.writeFile(`${HOME}/.bgos-agent/912/keepalive.json`, JSON.stringify({ kind: 'keepalive', pid: 47, claudePid: 5912, capabilities: ['relaunch'], tmuxSession: 'agent-912' }))
  // The script (47) relaunches claude (5912) under itself; claude's command line names neither the pin nor the folder.
  const ps = [psLine(1, 0, '/sbin/launchd'), psLine(47, 1, '/bin/bash keepalive.sh'), psLine(5912, 47, 'claude --dangerously-skip-permissions', lstartOf(T0 - 180 * MIN))].join('\n')
  const rec = recorder({ ps })
  const procs: Array<[number, number, number, string]> = [[1, 0, 0, '9-00:00:00'], [47, 1, 501, '04:00:00'], [5912, 47, 501, '03:00:00']]
  const { ctx, logs } = ctxFor(fs, rec, clock, { execSync: execSyncFor({ 5912: 'claude' }, procs), pidAlive: (pid: number) => [47, 5912].includes(pid) })
  await confirmedSweep(ctx, clock)
  assert.ok(logs.some((l) => l.includes('keep-alive 912: claude up') && l.includes('with no live channel')), logs.join('\n'))
})

test('deafwatch review F4 (K4): a plugin file that cannot be read is not named missing; only one proven absent is', () => {
  const root = '/plugins/hoai'
  const fs = {
    readFile: () => null,
    exists: (path: string) => {
      if (path.endsWith('server.ts')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
      return !path.endsWith('bgos-launch.mjs')
    },
  }
  assert.deepEqual(missingChannelFiles({ pluginRoot: root, fs }), ['bin/bgos-launch.mjs'])
})

// -- deafwatch for every agent -----------------------------------------------
//
// A retest on a Windows computer: four agents, the keep-alive list named only one of them (an agent on its own service),
// and the channel process of a launcher-live agent was stopped while its claude and its launcher kept
// running. For twenty minutes the watcher saw nothing and its log did not grow: the sweep kept only
// cleared ids before it looked, and returned before it looked at all with the switch off. Now every
// agent the inventory lists is looked at with the same guards. Only cleared ids are ever restarted;
// any other deaf agent gets one log line and rides the heartbeat as the `failed no-channel-heartbeat`
// finding the Helper reads, held `not_cleared`.

const WATCH_PIN = '8c1f0000-0000-4000-8000-0000000d0913'
const SECOND = `${HOME}/hoai-agents/second`
const THIRD = `${HOME}/hoai-agents/third`
const NOT_KEPT = 'no-channel-heartbeat: no live channel (not_cleared)'
/** The keep-alive answer of the retest: the switch is on and lists only one agent, agent 7. */
const onlyOneKept = () => consent({ enabled: true, enabledAt: 'e', assistantIds: [7] }).fetchKeepAlive
const switchOff = () => consent({ enabled: false, enabledAt: null, assistantIds: [] }).fetchKeepAlive
const watchedOf = (report: any) => (report.watched ?? []).map((a: any) => [a.id, a.state, a.reason])
const watchedRecords = (fs: MemoryFs) => JSON.parse(fs.files.get(keepAliveStatePath(HOME))!).watched ?? {}
const linesFor = (logs: string[], id: string) => logs.filter((l) => l.includes(`keep-alive ${id}:`))
/** Everything the sweep ran that is not the read only process listing. */
const notPs = (rec: ReturnType<typeof recorder>) => rec.calls.filter((c) => c.file !== 'ps')

/** A healthy agent's daemon ticks: its state and its beacon, both written at `at`. */
function healthyAt(fs: MemoryFs, id: string, at: number) {
  const statePath = `${HOME}/.bgos-plugin-state/${id}/agent-state.json`
  fs.writeFile(statePath, stateBody(id, at, { runningVersion: '0.62.1' }))
  fs.touch(statePath, at)
  const beacon = `${HOME}/.bgos-plugin-state/${id}/channel-beacon.json`
  fs.writeFile(beacon, JSON.stringify({ beaconAt: at, pid: Number(`4${id}`) }))
  fs.touch(beacon, at)
}

/**
 * The retest scene. Only agent 7 is on the keep-alive list:
 *   7    the one kept agent, on its own service, healthy
 *   300  a second service agent, healthy
 *   301  an agent with no launcher, not running
 *   913  a live hoai launcher (pid 3913) whose claude (5913) runs on its pin; its channel process is gone,
 *        its last daemon's state is 11 hours old and its beacon last beat 20 minutes ago
 */
function retestScene() {
  const fs = machine(
    [
      { id: '7', cwd: GURU, service: 'canonical', state: { runningVersion: '0.62.1' } },
      { id: '300', cwd: SECOND, service: 'canonical', state: { runningVersion: '0.62.1' } },
      { id: '301', cwd: THIRD, service: 'none' },
      { id: '913', cwd: AVA, service: 'none' },
    ],
    { lastUpdated: '2026-10-06T06:00:00.000Z' },
  )
  for (const [path, text] of Object.entries(channelFilesAt(ROOT))) fs.writeFile(path, text)
  healthyAt(fs, '7', T0)
  healthyAt(fs, '300', T0)
  fs.writeFile(`${HOME}/.bgos-agent/913/session-id`, `${WATCH_PIN}\n`)
  fs.writeFile(`${HOME}/.bgos-agent/913/supervisor.json`, JSON.stringify({ pid: 3913, capabilities: ['relaunch'], startedAt: 'x' }))
  const stateAt = T0 - 11 * 60 * MIN
  fs.writeFile(`${HOME}/.bgos-plugin-state/913/agent-state.json`, stateBody('913', stateAt, { sessionId: WATCH_PIN, runningVersion: '0.62.1', lastActivityAt: new Date(stateAt - 60 * MIN).toISOString() }))
  const beacon = `${HOME}/.bgos-plugin-state/913/channel-beacon.json`
  fs.writeFile(beacon, JSON.stringify({ beaconAt: T0 - 20 * MIN, pid: 4913 }))
  fs.touch(beacon, T0 - 20 * MIN)
  return fs
}

/** The scene's process table: each healthy agent's claude with its channel under it; agent 913's launcher and claude, and no channel. */
function retestPs() {
  const up = lstartOf(T0 - 3 * 60 * MIN)
  return [
    psLine(1, 0, '/sbin/launchd'),
    psLine(57, 1, 'claude --dangerously-skip-permissions', up),
    psLine(47, 57, `node ${ROOT}/bin/bgos-launch.mjs ${ROOT}/server.ts`, up),
    psLine(5300, 1, 'claude --dangerously-skip-permissions', up),
    psLine(4300, 5300, `node ${ROOT}/bin/bgos-launch.mjs ${ROOT}/server.ts`, up),
    psLine(3913, 1, `node ${ROOT}/bin/hoai-core.mjs`, up),
    psLine(5913, 3913, `claude --resume ${WATCH_PIN} --dangerously-load-development-channels server:bgos`, up),
  ].join('\n')
}
const retestAlive = (pid: number) => [47, 57, 4300, 5300, 3913, 5913].includes(pid)

test('deafwatch for every agent: the retest scene. Only one agent is cleared, and the launcher-live agent whose channel process stopped is noticed, logged once and reported, with nothing touched', async () => {
  const clock = fakeClock()
  const fs = retestScene()
  const before = agentWrites(fs).sort()
  const rec = recorder({ ps: retestPs() })
  const { ctx, logs } = ctxFor(fs, rec, clock, { fetchKeepAlive: onlyOneKept(), pidAlive: retestAlive })

  // The first look: one look is not a finding (the same two sweep confirmation a cleared agent gets).
  const first = await runKeepAliveSweep(ctx as any)
  assert.deepEqual(first.agents.map((a: any) => [a.id, a.state, a.reason]), [['7', 'supervised', 'canonical']])
  assert.equal('watched' in first, false, 'nothing is reported on one look')
  assert.deepEqual(linesFor(logs, '913'), [])

  // Every minute's sweep still sees it deaf: confirmed two minutes on.
  let report: any = first
  for (let i = 0; i < CHANNEL_DEAF_CONFIRM_MS / MIN; i++) {
    clock.advance(MIN)
    healthyAt(fs, '7', clock.now())
    healthyAt(fs, '300', clock.now())
    report = await runKeepAliveSweep(ctx as any)
  }
  // Reported the way the Helper already learns an agent's state: a keep-alive entry, the Helper's own word first.
  assert.deepEqual(report.watched, [{ id: '913', state: 'failed', reason: NOT_KEPT, since: new Date(clock.now()).toISOString() }])
  // The kept agent's own row is what it always was, and the watched agent is never among the cleared ones.
  assert.deepEqual(report.agents.map((a: any) => [a.id, a.state, a.reason]), [['7', 'supervised', 'canonical']])
  // One plain line in watcher.log, and none for the healthy agent or the one that is not running.
  assert.deepEqual(linesFor(logs, '913'), ['keep-alive 913: claude up 182 min with no live channel (no_channel_process, last beacon 22 min ago); not restarted, this agent is not kept running'])
  assert.deepEqual([...linesFor(logs, '300'), ...linesFor(logs, '301')], [])
  // Nothing was touched: no command but the process listing, no signal, no spawn, no file in any agent's folder.
  assert.deepEqual(notPs(rec), [])
  assert.deepEqual(rec.kills, [])
  assert.deepEqual(rec.spawns, [])
  assert.deepEqual(agentWrites(fs).sort(), before)
  // On disk: the cleared agent's record under `agents`, the watched one apart from it.
  const state = JSON.parse(fs.files.get(keepAliveStatePath(HOME))!)
  assert.deepEqual(Object.keys(state.agents), ['7'])
  assert.deepEqual(Object.keys(state.watched), ['913'])
  assert.equal(state.enabled, true)
})

test('deafwatch for every agent: the sweep names in `looked` the agents it looked at and found not deaf. A deaf one is never named, before or after its finding is confirmed, and a kept agent is the sweep\'s own, never named either', async () => {
  const clock = fakeClock()
  const fs = retestScene()
  const rec = recorder({ ps: retestPs() })
  const { ctx } = ctxFor(fs, rec, clock, { fetchKeepAlive: onlyOneKept(), pidAlive: retestAlive })
  // 300 beats fresh: seen fine. 301 has no claude of its own, but the other agents' bare claudes here are
  // not proven anyone's, so the look cannot be sure 301 runs none, and does not name it. 913 is deaf, one look so far.
  assert.deepEqual((await runKeepAliveSweep(ctx as any)).looked, ['300'])
  let report: any
  for (let i = 0; i < CHANNEL_DEAF_CONFIRM_MS / MIN; i++) {
    clock.advance(MIN)
    healthyAt(fs, '7', clock.now())
    healthyAt(fs, '300', clock.now())
    report = await runKeepAliveSweep(ctx as any)
  }
  assert.deepEqual(watchedOf(report), [['913', 'failed', NOT_KEPT]])
  assert.deepEqual(report.looked, ['300'])
})

test('deafwatch for every agent: with the switch off for the whole computer nothing is kept, so every agent the sweep saw fine is named in `looked`', async () => {
  const fs = retestScene()
  const rec = recorder({ ps: retestPs() })
  const report: any = await runKeepAliveSweep(ctxFor(fs, rec, fakeClock(), { fetchKeepAlive: switchOff(), pidAlive: retestAlive }).ctx as any)
  assert.equal(report.enabled, false)
  assert.deepEqual(report.looked, ['7', '300'])
})

test('deafwatch for every agent: only a look that saw the agent fine names it in `looked`. A fresh beacon and a listing with no claude at all do; a claude not proven the agent\'s, a claude that only names its folder, a daemon of record running with no claude above it, a daemon that never beaconed, a slow start, an unreadable listing and a look that throws never do', async () => {
  const cases: Array<{ name: string; fs: MemoryFs; ps: string | null; alive: number[]; looked: string[] }> = [
    { name: 'healthy', fs: deafMachine({ freshState: true, beaconAt: T0 - 5_000 }), ps: deafPs(T0 - 3 * 60 * MIN, { mcp: true }), alive: [4912, 5912, 4100], looked: ['912'] },
    { name: 'no claude of the agent', fs: deafMachine({ beaconAt: T0 - 20 * MIN }), ps: psLine(1, 0, '/sbin/launchd'), alive: [], looked: ['912'] },
    // Round 5: a claude the look cannot prove is the agent's, or anybody else's, may be the agent's.
    { name: 'not proven the agent\'s', fs: deafMachine({ beaconAt: T0 - 20 * MIN }), ps: deafPs(T0 - 3 * 60 * MIN, { pin: false }), alive: [5912, 4100], looked: [] },
    { name: 'a claude that only names the agent\'s folder', fs: deafMachine({ beaconAt: T0 - 20 * MIN }), ps: [psLine(1, 0, '/sbin/launchd'), psLine(800, 1, `claude --add-dir ${AVA}`, lstartOf(T0 - 10 * MIN))].join('\n'), alive: [800], looked: [] },
    // The daemon its own state names still runs, with no claude visible above it: a claude this watcher cannot see.
    { name: 'a daemon of record running with no claude above it', fs: deafMachine({ freshState: true }), ps: [psLine(1, 0, '/sbin/launchd'), psLine(4912, 1, `node ${ROOT}/bin/bgos-launch.mjs ${ROOT}/server.ts`, lstartOf(T0 - 60 * MIN))].join('\n'), alive: [4912], looked: [] },
    { name: 'no beacon yet', fs: deafMachine({ freshState: true }), ps: deafPs(T0 - 3 * 60 * MIN, { mcp: true }), alive: [4912, 5912, 4100], looked: [] },
    { name: 'a slow start', fs: deafMachine({ beaconAt: T0 - 20 * MIN }), ps: deafPs(T0 - 2 * MIN), alive: [5912, 4100], looked: [] },
    { name: 'an unreadable listing', fs: deafMachine({ beaconAt: T0 - 20 * MIN }), ps: null, alive: [5912, 4100], looked: [] },
    { name: 'deaf, one look', fs: deafMachine({ beaconAt: T0 - 20 * MIN }), ps: deafPs(T0 - 3 * 60 * MIN), alive: [5912, 4100], looked: [] },
  ]
  for (const c of cases) {
    const rec = recorder({ ps: c.ps, lsof: `p5912\nn${AVA}\n` })
    const report: any = await runKeepAliveSweep(ctxFor(c.fs, rec, fakeClock(), { fetchKeepAlive: onlyOneKept(), pidAlive: (pid: number) => c.alive.includes(pid) }).ctx as any)
    assert.deepEqual(report.looked ?? [], c.looked, c.name)
  }
  // A look that throws settles nothing: the healthy agent whose beacon cannot be read is not named.
  const fs = retestScene()
  const stat = fs.stat.bind(fs)
  fs.stat = ((path: string) => {
    if (path === `${HOME}/.bgos-plugin-state/300/channel-beacon.json`) throw new Error('EIO: read failed')
    return stat(path)
  }) as typeof fs.stat
  const report: any = await runKeepAliveSweep(ctxFor(fs, recorder({ ps: retestPs() }), fakeClock(), { fetchKeepAlive: onlyOneKept(), pidAlive: retestAlive }).ctx as any)
  // 301 is not sure either (see the retest above): nobody is named.
  assert.deepEqual(report.looked ?? [], [])
})

/** The stamp an agent's daemon writes for its claude (lib/claude-stamp.mjs), as the file on disk. */
function stampClaude(fs: MemoryFs, folderId: string, pid: number, startedAtMs: number, over: Record<string, unknown> = {}) {
  fs.writeFile(
    `${HOME}/.bgos-plugin-state/${folderId}/claude-stamp.json`,
    JSON.stringify({ schemaVersion: 1, assistantId: folderId, claudePid: pid, claudeStartedAtMs: startedAtMs, stampedAt: new Date(T0).toISOString(), ...over }),
  )
}
/** The retest scene's claudes, each stamped by its own agent: 7's (pid 57), 300's (5300), 913's (5913). */
const RETEST_UP = T0 - 3 * 60 * MIN
function stampRetest(fs: MemoryFs, skip: string[] = []) {
  for (const [id, pid] of [['7', 57], ['300', 5300], ['913', 5913]] as const) if (!skip.includes(id)) stampClaude(fs, id, pid, RETEST_UP)
}
function retestWithStamps() {
  const fs = retestScene()
  stampRetest(fs)
  return fs
}

test('lone repair (red first): several agents of one person, every claude stamped by its own agent: the stopped one is named in `looked`, and nothing is touched', async () => {
  const fs = retestScene()
  stampRetest(fs)
  const before = agentWrites(fs).sort()
  const rec = recorder({ ps: retestPs() })
  const { ctx, logs } = ctxFor(fs, rec, fakeClock(), { fetchKeepAlive: onlyOneKept(), pidAlive: retestAlive })
  const report: any = await runKeepAliveSweep(ctx as any)
  // 301 runs no claude: every claude here is another agent's, by its stamp. 300 beats fresh. 913 is deaf, 7 is kept.
  assert.deepEqual(report.looked, ['300', '301'])
  // The watcher only looks: the Helper decides, and it checks up 301 alone. No act here, no extra command.
  assert.deepEqual(notPs(rec), [])
  assert.deepEqual(rec.kills, [])
  assert.deepEqual(rec.spawns, [])
  assert.deepEqual(agentWrites(fs).sort(), before)
  assert.deepEqual(linesFor(logs, '301'), [])
  // With the switch off nothing is kept, and the stopped agent is named the same way.
  const off: any = await runKeepAliveSweep(ctxFor(fs, recorder({ ps: retestPs() }), fakeClock(), { fetchKeepAlive: switchOff(), pidAlive: retestAlive }).ctx as any)
  assert.deepEqual(off.looked, ['7', '300', '301'])
})

test('lone repair: a look alike claude, with no stamp, another agent\'s stamp from an older process, a copied stamp, two stamps, or the stopped agent\'s own, keeps the stopped agent out of `looked`; an older plugin with no stamps keeps today\'s answer', async () => {
  const cases: Array<{ name: string; setup: (fs: MemoryFs) => void; ps?: string }> = [
    { name: 'an older plugin: no stamps at all', setup: () => {} },
    { name: 'one claude nobody stamped', setup: (fs) => stampRetest(fs, ['300']) },
    { name: 'a stamp of an older process with that pid', setup: (fs) => { stampRetest(fs, ['300']); stampClaude(fs, '300', 5300, RETEST_UP - 1_000) } },
    { name: 'a stamp copied into another agent\'s folder', setup: (fs) => { stampRetest(fs, ['300']); stampClaude(fs, '300', 5300, RETEST_UP, { assistantId: '7' }) } },
    { name: 'two agents claim one claude', setup: (fs) => { stampRetest(fs); stampClaude(fs, '7', 5300, RETEST_UP) } },
    { name: 'the stopped agent\'s own stamp on a live claude', setup: (fs) => { stampRetest(fs, ['300']); stampClaude(fs, '301', 5300, RETEST_UP) } },
    {
      name: 'a person\'s claude session beside the agents',
      setup: (fs) => stampRetest(fs),
      ps: [retestPs(), psLine(7000, 1, 'claude', lstartOf(T0 - 10 * MIN))].join('\n'),
    },
    {
      name: 'a claude whose start the listing cannot read',
      setup: (fs) => stampRetest(fs),
      ps: retestPs().replace(` 5300 1 501 ${lstartOf(RETEST_UP)}`, ' 5300 1 501 Tue Okt  6 16:00:00 2026'),
    },
  ]
  for (const c of cases) {
    const fs = retestScene()
    c.setup(fs)
    const rec = recorder({ ps: c.ps ?? retestPs() })
    const report: any = await runKeepAliveSweep(ctxFor(fs, rec, fakeClock(), { fetchKeepAlive: onlyOneKept(), pidAlive: (pid: number) => retestAlive(pid) || pid === 7000 }).ctx as any)
    assert.ok(!(report.looked ?? []).includes('301'), `${c.name}: ${JSON.stringify(report.looked)}`)
    assert.deepEqual(rec.kills, [], c.name)
    assert.deepEqual(rec.spawns, [], c.name)
  }
})

test('lone repair: a stamp does not lift the other holds. A claude naming the stopped agent\'s folder and a hidden command line still keep it out of `looked`', async () => {
  // Every agent claude stamped, plus a claude that names 301's folder (a look alike started there by hand).
  const fs = retestScene()
  stampRetest(fs)
  const rec = recorder({ ps: [retestPs(), psLine(800, 1, `claude --add-dir ${THIRD}`, lstartOf(T0 - 10 * MIN))].join('\n') })
  const report: any = await runKeepAliveSweep(ctxFor(fs, rec, fakeClock(), { fetchKeepAlive: onlyOneKept(), pidAlive: (pid: number) => retestAlive(pid) || pid === 800 }).ctx as any)
  assert.ok(!(report.looked ?? []).includes('301'), JSON.stringify(report.looked))
  // And stamped as another agent's, it is still the folder's look alike: never named.
  stampClaude(fs, '913', 800, T0 - 10 * MIN)
  const again: any = await runKeepAliveSweep(ctxFor(fs, recorder({ ps: [retestPs(), psLine(800, 1, `claude --add-dir ${THIRD}`, lstartOf(T0 - 10 * MIN))].join('\n') }), fakeClock(), { fetchKeepAlive: onlyOneKept(), pidAlive: (pid: number) => retestAlive(pid) || pid === 800 }).ctx as any)
  assert.ok(!(again.looked ?? []).includes('301'), JSON.stringify(again.looked))
  // A process whose command line cannot be read may be a claude of 301's: stamps prove nothing about it.
  const hidden: any = await runKeepAliveSweep(ctxFor(retestWithStamps(), recorder({ ps: [retestPs(), ' 9100 1 501 ' + lstartOf(T0 - 10 * MIN)].join('\n') }), fakeClock(), { fetchKeepAlive: onlyOneKept(), pidAlive: retestAlive }).ctx as any)
  assert.ok(!(hidden.looked ?? []).includes('301'), JSON.stringify(hidden.looked))
  // A stamp file the watcher cannot read is no stamp: never a throw that stops the other agents' looks.
  const broken = retestScene()
  stampRetest(broken)
  const read = broken.readFile.bind(broken)
  broken.readFile = ((path: string) => {
    if (path === `${HOME}/.bgos-plugin-state/300/claude-stamp.json`) throw new Error('EIO: read failed')
    return read(path)
  }) as typeof broken.readFile
  const brokenRun = ctxFor(broken, recorder({ ps: retestPs() }), fakeClock(), { fetchKeepAlive: onlyOneKept(), pidAlive: retestAlive })
  const report2: any = await runKeepAliveSweep(brokenRun.ctx as any)
  assert.deepEqual(report2.looked, ['300'])
  // 301's look ran to its end (not sure: 300's claude is nobody's now), it did not fail on the file.
  assert.deepEqual(linesFor(brokenRun.logs, '301'), [])
})

test('deafwatch for every agent: on Windows a command line the watcher cannot read (an elevated claude.exe shows none) may be the agent\'s, so the agent is not named in `looked`', async () => {
  const listing = (hidden: boolean) =>
    JSON.stringify([
      { ProcessId: 4100, ParentProcessId: 1, CreationDate: T0 - 120 * MIN, CommandLine: 'C:\\Windows\\System32\\cmd.exe' },
      { ProcessId: 5912, ParentProcessId: 4100, CreationDate: T0 - 120 * MIN, CommandLine: hidden ? null : 'C:\\Windows\\System32\\conhost.exe' },
    ])
  for (const hidden of [false, true]) {
    const ctx = windowsCtx(windowsMachine(), recorder({ win32Ps: listing(hidden) }), { fetchKeepAlive: switchOff(), pidAlive: () => false })
    const report: any = await runKeepAliveSweep(ctx as any)
    // Every command line readable and none a claude: 912 surely runs none. One hidden: not sure.
    assert.deepEqual(report.looked ?? [], hidden ? [] : ['912'], `hidden ${hidden}`)
  }
})

test('deafwatch for every agent: `looked` names at most 64 agents, the lowest ids first, by number', async () => {
  const ids = Array.from({ length: 70 }, (_, i) => String(i + 1))
  const fs = machine(ids.map((id) => ({ id, cwd: `${HOME}/hoai-agents/n${id}`, service: 'none' as const })))
  for (const id of ids) healthyAt(fs, id, T0)
  const report: any = await runKeepAliveSweep(ctxFor(fs, recorder({ ps: psLine(1, 0, '/sbin/launchd') }), fakeClock(), { fetchKeepAlive: switchOff() }).ctx as any)
  // '1' to '64': a text sort would put '10' second and keep '7' to '9' out.
  assert.deepEqual(report.looked, ids.slice(0, 64))
})

test('deafwatch for every agent: the boot read never names an agent as looked at. Only a look of this process can', () => {
  const fs = retestScene()
  fs.writeFile(
    keepAliveStatePath(HOME),
    JSON.stringify({ schemaVersion: 1, enabled: true, agents: {}, watched: { '913': { state: 'failed', reason: NOT_KEPT, since: 'x' } }, looked: ['300', '301'] }),
  )
  assert.equal('looked' in readKeepAliveReport({ home: HOME, fs, now: T0 } as any), false)
})

test('deafwatch for every agent: one process listing a sweep serves the cleared agents and the watched ones alike', async () => {
  const fs = retestScene()
  const rec = recorder({ ps: retestPs() })
  await runKeepAliveSweep(ctxFor(fs, rec, fakeClock(), { fetchKeepAlive: onlyOneKept(), pidAlive: retestAlive }).ctx as any)
  assert.deepEqual(rec.calls.map((c) => c.file), ['ps'])
})

test('deafwatch for every agent: with the switch off for the whole computer a deaf agent is still noticed, logged once and reported, and still nothing is touched', async () => {
  const clock = fakeClock()
  const fs = deafMachine({ beaconAt: T0 - 20 * MIN })
  const before = agentWrites(fs).sort()
  const rec = recorder({ ps: deafPs(T0 - 3 * 60 * MIN) })
  const { ctx, logs } = ctxFor(fs, rec, clock, { fetchKeepAlive: switchOff(), pidAlive: (pid: number) => [5912, 4100].includes(pid) })
  const report = await confirmedSweep(ctx, clock)
  assert.deepEqual(report, {
    enabled: false,
    source: 'live',
    agents: [],
    watched: [{ id: '912', state: 'failed', reason: NOT_KEPT, since: new Date(clock.now()).toISOString() }],
    showAgentWindows: false,
  })
  assert.equal(linesFor(logs, '912').filter((l) => l.includes('with no live channel')).length, 1, logs.join('\n'))
  assert.deepEqual(notPs(rec), [])
  assert.deepEqual(rec.kills, [])
  assert.deepEqual(rec.spawns, [])
  assert.deepEqual(agentWrites(fs).sort(), before)
  // The state file still says the switch is off (the idle update reads that), and holds the finding.
  const state = JSON.parse(fs.files.get(keepAliveStatePath(HOME))!)
  assert.equal(state.enabled, false)
  assert.equal(state.watched['912'].state, 'failed')
})

test('deafwatch for every agent: a deaf agent that is not cleared is never restarted, however long it stays deaf; the finding holds its since, names a missing plugin file and is logged once', async () => {
  const clock = fakeClock()
  const fs = deafMachine({ missing: ['bin/bgos-launch.mjs'], beaconAt: T0 - 11 * 60 * MIN })
  const before = agentWrites(fs).sort()
  const rec = recorder({ ps: deafPs(T0 - 11 * 60 * MIN) })
  const { ctx, logs } = ctxFor(fs, rec, clock, { fetchKeepAlive: onlyOneKept(), pidAlive: (pid: number) => [5912, 4100].includes(pid) })
  const found = await confirmedSweep(ctx, clock)
  // A sweep a minute for 100 minutes: a cleared agent would have had its three restarts by now.
  const later = await sweepFor(ctx, clock, 100)
  assert.equal(kicks(rec), 0, 'never restarted')
  assert.deepEqual(notPs(rec), [])
  assert.deepEqual(rec.kills, [])
  assert.deepEqual(rec.spawns, [])
  assert.deepEqual(agentWrites(fs).sort(), before, 'no restart marker, no probe request, no file in the agent folder')
  assert.deepEqual(watchedOf(later), [['912', 'failed', 'no-channel-heartbeat: missing bin/bgos-launch.mjs; no live channel (not_cleared)']])
  assert.equal(later.watched[0].since, found.watched[0].since, 'the finding holds, it does not churn')
  assert.deepEqual(watchedRecords(fs)['912'].missingFiles, ['bin/bgos-launch.mjs'])
  assert.deepEqual(linesFor(logs, '912'), ['keep-alive 912: claude up 662 min with no live channel (no_channel_process, last beacon 662 min ago); not restarted, this agent is not kept running; plugin files missing at the plugin root: bin/bgos-launch.mjs'])
  // No personal path rides the heartbeat, and nothing offers a restart for it.
  assert.ok(!later.watched[0].reason.includes(HOME))
  assert.equal('pending' in later.watched[0], false)
  assert.deepEqual(later.agents, [])
})

test('deafwatch for every agent: no false alarm for an agent that is not cleared. A healthy one, a fresh beacon, a daemon that never beaconed, a claude not proven the agent\'s, a slow start and a listing that cannot be read are all left unreported', async () => {
  const cases: Array<{ name: string; fs: MemoryFs; ps: string | null; alive: number[]; tick?: (fs: MemoryFs, at: number) => void; noListing?: boolean }> = [
    // A live daemon beaconing every minute, claude up for hours: answered from the beacon file alone.
    { name: 'healthy', fs: deafMachine({ freshState: true, beaconAt: T0 - 5_000 }), ps: deafPs(T0 - 3 * 60 * MIN, { mcp: true }), alive: [4912, 5912, 4100], tick: daemonWroteAt, noListing: true },
    // The daemon went away a minute ago; its last beat is still inside the fresh window through all three sweeps.
    { name: 'beacon still fresh', fs: deafMachine({ beaconAt: T0 - 1 * MIN }), ps: deafPs(T0 - 3 * 60 * MIN), alive: [5912, 4100], noListing: true },
    // A daemon that runs and has written no beacon (one standing down beside another session): unknown, not deaf.
    {
      name: 'no beacon yet',
      fs: deafMachine({ freshState: true }),
      ps: deafPs(T0 - 3 * 60 * MIN, { mcp: true }),
      alive: [4912, 5912, 4100],
      tick: (fs, at) => {
        const statePath = `${HOME}/.bgos-plugin-state/912/agent-state.json`
        fs.writeFile(statePath, stateBody('912', at, { sessionId: DEAF_PIN, runningVersion: '0.62.1' }))
        fs.touch(statePath, at)
      },
    },
    // A plain claude in the folder with nothing on its command line that says it is the agent's.
    { name: 'not proven the agent\'s', fs: deafMachine({ beaconAt: T0 - 20 * MIN }), ps: deafPs(T0 - 3 * 60 * MIN, { pin: false }), alive: [5912, 4100] },
    // Somebody's own claude, working elsewhere, that only NAMES the agent's folder (`--add-dir`), while the agent itself
    // is stopped. A folder on a command line is enough to make a restart wait; it is never proof that the agent runs.
    { name: 'a claude that only names the agent\'s folder', fs: deafMachine({ beaconAt: T0 - 20 * MIN }), ps: [psLine(1, 0, '/sbin/launchd'), psLine(800, 1, `claude --add-dir ${AVA}`, lstartOf(T0 - 10 * MIN))].join('\n'), alive: [800] },
    // Launched two minutes ago: four minutes old at the last sweep, still inside the start grace.
    { name: 'a slow start', fs: deafMachine({ beaconAt: T0 - 20 * MIN }), ps: deafPs(T0 - 2 * MIN), alive: [5912, 4100] },
    // The process table cannot be read: unknown is not a finding.
    { name: 'an unreadable listing', fs: deafMachine({ beaconAt: T0 - 20 * MIN }), ps: null, alive: [5912, 4100] },
  ]
  for (const c of cases) {
    const clock = fakeClock()
    const rec = recorder({ ps: c.ps, lsof: `p5912\nn${AVA}\n` })
    const { ctx, logs } = ctxFor(c.fs, rec, clock, { fetchKeepAlive: onlyOneKept(), pidAlive: (pid: number) => c.alive.includes(pid) })
    let report: any = await runKeepAliveSweep(ctx as any)
    for (let i = 0; i < CHANNEL_DEAF_CONFIRM_MS / MIN; i++) {
      clock.advance(MIN)
      c.tick?.(c.fs, clock.now())
      report = await runKeepAliveSweep(ctx as any)
    }
    assert.equal('watched' in report, false, c.name)
    assert.deepEqual(linesFor(logs, '912'), [], c.name)
    assert.deepEqual(notPs(rec), [], c.name)
    assert.deepEqual(watchedRecords(c.fs), {}, c.name)
    // A beacon that beat inside the fresh window answers from the file: a healthy agent costs no process listing.
    if (c.noListing) assert.deepEqual(rec.calls, [], c.name)
  }
})

test('deafwatch for every agent: one look is never reported, and a sleep between two looks starts the confirmation over', async () => {
  const clock = fakeClock()
  const fs = deafMachine({ beaconAt: T0 - 120 * MIN })
  const rec = recorder({ ps: deafPs(T0 - 180 * MIN) })
  const { ctx, logs } = ctxFor(fs, rec, clock, { fetchKeepAlive: onlyOneKept(), pidAlive: (pid: number) => [5912, 4100].includes(pid) })
  assert.equal('watched' in (await runKeepAliveSweep(ctx as any)), false, 'a first look')
  // The run of looks is on disk, and it is not a report row.
  assert.deepEqual(Object.keys(watchedRecords(fs)['912']).sort(), ['deafSeenAt', 'deafSince'])
  // The computer sleeps 2 h right after that look: what was seen before it proves nothing now.
  clock.advance(120 * MIN)
  assert.equal('watched' in (await runKeepAliveSweep(ctx as any)), false, 'the first look after the sleep')
  assert.equal('watched' in (await sweepFor(ctx, clock, 1)), false, 'one minute awake')
  assert.deepEqual(linesFor(logs, '912'), [])
  // Awake and deaf at every minute's sweep for 2 min: confirmed.
  assert.deepEqual(watchedOf(await sweepFor(ctx, clock, 1)), [['912', 'failed', NOT_KEPT]])
  assert.equal(linesFor(logs, '912').length, 1)
})

test('deafwatch for every agent: a deaf channel its launcher explains (the shared Claude login failed) is reported as the login, never as not kept running; an earlier launch\'s status explains nothing', async () => {
  const statusPath = `${HOME}/.bgos-agent/912/launch-status`
  for (const which of ['this launch', 'an earlier launch'] as const) {
    const clock = fakeClock()
    const fs = deafMachine({ beaconAt: T0 - 60 * MIN })
    fs.writeFile(statusPath, '2026-10-06T18:43:00.000Z outcome=claude-login-expired waited=180s failedAt=2026-10-06T18:40:00.000Z\n')
    fs.touch(statusPath, which === 'this launch' ? T0 - 17 * MIN : T0 - 25 * MIN)
    const rec = recorder({ ps: deafPs(T0 - 20 * MIN) })
    const { ctx, logs } = ctxFor(fs, rec, clock, { fetchKeepAlive: onlyOneKept(), pidAlive: (pid: number) => [5912, 4100].includes(pid) })
    await confirmedSweep(ctx, clock)
    const report = await sweepFor(ctx, clock, 3)
    assert.equal(report.watched.length, 1, which)
    assert.equal(report.watched[0].state, 'failed')
    if (which === 'this launch') {
      assert.match(report.watched[0].reason, /^claude-login-expired: /, 'the Helper reads Signed out')
      assert.ok(!report.watched[0].reason.includes('no-channel-heartbeat'))
      assert.deepEqual(linesFor(logs, '912'), ['keep-alive 912: no live channel, and its launcher says the Claude login failed (claude-login-expired); not restarted, sign in with /login'])
    } else {
      assert.equal(report.watched[0].reason, NOT_KEPT)
      assert.equal(linesFor(logs, '912').length, 1)
    }
    assert.deepEqual(notPs(rec), [], which)
  }
})

test('deafwatch for every agent: a reported finding ends when the channel is live again or the claude is gone, and stands through a relaunch still inside its grace', async () => {
  const start = async () => {
    const clock = fakeClock()
    const fs = deafMachine({ beaconAt: T0 - 20 * MIN })
    const alive = (pid: number) => [5912, 4100].includes(pid)
    const { ctx, logs } = ctxFor(fs, recorder({ ps: deafPs(T0 - 3 * 60 * MIN) }), clock, { fetchKeepAlive: onlyOneKept(), pidAlive: alive })
    const found = await confirmedSweep(ctx, clock)
    assert.deepEqual(watchedOf(found), [['912', 'failed', NOT_KEPT]])
    const next = (ps: string) => runKeepAliveSweep(ctxFor(fs, recorder({ ps }), clock, { fetchKeepAlive: onlyOneKept(), pidAlive: alive, log: (l: string) => logs.push(l) }).ctx as any)
    return { clock, fs, logs, found, next }
  }
  // The channel is back (someone restarted it, its daemon beacons): the finding and its record are gone.
  const back = await start()
  back.clock.advance(MIN)
  back.fs.writeFile(BEACON_912, JSON.stringify({ beaconAt: back.clock.now(), pid: 4912 }))
  back.fs.touch(BEACON_912, back.clock.now())
  assert.equal('watched' in (await back.next(deafPs(T0 - 3 * 60 * MIN))), false, 'live again')
  assert.deepEqual(watchedRecords(back.fs), {})
  // Its claude is gone: the agent is stopped, not deaf.
  const gone = await start()
  gone.clock.advance(MIN)
  assert.equal('watched' in (await gone.next(psLine(1, 0, '/sbin/launchd'))), false, 'no claude of the agent')
  assert.deepEqual(watchedRecords(gone.fs), {})
  // Relaunched a minute ago: the new claude has proven nothing, so the finding stands, word for word, and is not logged again.
  const relaunched = await start()
  relaunched.clock.advance(MIN)
  const standing = await relaunched.next(deafPs(relaunched.clock.now() - 1 * MIN))
  assert.deepEqual(standing.watched, relaunched.found.watched)
  // That claude passes its grace and is deaf too: still the one finding, the one log line.
  relaunched.clock.advance(10 * MIN)
  const still = await relaunched.next(deafPs(relaunched.clock.now() - 11 * MIN))
  assert.deepEqual(still.watched, relaunched.found.watched)
  assert.equal(linesFor(relaunched.logs, '912').length, 1, relaunched.logs.join('\n'))
})

test('deafwatch for every agent: once the owner keeps a watched deaf agent running, the very next sweep restarts it (its confirmed looks carry over), and it leaves the watched list', async () => {
  const clock = fakeClock()
  const fs = deafMachine({ beaconAt: T0 - 20 * MIN })
  const rec = recorder({ ps: deafPs(T0 - 3 * 60 * MIN) })
  answerProbes(fs, clock, ['912'])
  let ids = [7]
  const fetchKeepAlive = async () => ({ ok: true, status: 200, json: { enabled: true, enabledAt: 'e', assistantIds: ids }, text: '', error: null })
  const { ctx } = ctxFor(fs, rec, clock, { fetchKeepAlive, pidAlive: (pid: number) => [5912, 4100].includes(pid) })
  const watched = await confirmedSweep(ctx, clock)
  assert.deepEqual(watchedOf(watched), [['912', 'failed', NOT_KEPT]])
  assert.equal(kicks(rec), 0)
  // The owner presses the button: the next keep-alive answer lists the agent.
  ids = [7, 912]
  const kept = await sweepFor(ctx, clock, 1)
  assert.equal(kicks(rec), 1, 'restarted by the first sweep that sees it cleared, with no second confirmation')
  assert.deepEqual(kept.agents.map((a: any) => [a.id, a.state, a.reason]), [['912', 'restarted', 'service']])
  assert.equal('watched' in kept, false)
  assert.deepEqual(watchedRecords(fs), {})
})

test('deafwatch for every agent: a cleared deaf agent the owner stops keeping running goes on being reported, now held not_cleared, and is never restarted again', async () => {
  const clock = fakeClock()
  const fs = deafMachine({ beaconAt: T0 - 20 * MIN })
  const rec = recorder({ ps: deafPs(T0 - 3 * 60 * MIN) })
  let ids = [7, 912]
  const fetchKeepAlive = async () => ({ ok: true, status: 200, json: { enabled: true, enabledAt: 'e', assistantIds: ids }, text: '', error: null })
  const { ctx } = ctxFor(fs, rec, clock, { fetchKeepAlive, pidAlive: (pid: number) => [5912, 4100].includes(pid) })
  const cleared = await confirmedSweep(ctx, clock)
  assert.equal(kicks(rec), 1)
  assert.deepEqual(cleared.agents.map((a: any) => [a.id, a.state, a.reason]), [['912', 'failed', 'no-channel-heartbeat: no live channel (agent_deaf_after_restart)']])
  ids = [7]
  const after = await sweepFor(ctx, clock, 1)
  assert.deepEqual(after.agents, [])
  assert.deepEqual(watchedOf(after), [['912', 'failed', NOT_KEPT]])
  await sweepFor(ctx, clock, 60)
  assert.equal(kicks(rec), 1, 'no restart once it is no longer cleared')
})

test('readKeepAliveReport: the watched findings ride beside the cleared entries (reported records only, junk dropped, bounded to 64), and are absent when there are none', () => {
  const fs = memoryFs()
  const since = new Date(T0).toISOString()
  const watched: Record<string, unknown> = {
    '913': { state: 'failed', reason: NOT_KEPT, since, deafSince: since, deafSeenAt: since, missingFiles: ['bin/bgos-launch.mjs'] },
    // A run of looks not confirmed yet is not a report row; junk is dropped.
    '914': { deafSince: since, deafSeenAt: since },
    '915': null,
    'not-an-id': { state: 'failed', reason: NOT_KEPT, since },
  }
  fs.writeFile(keepAliveStatePath(HOME), JSON.stringify({ schemaVersion: 1, enabled: true, agents: { '7': { state: 'supervised', reason: 'canonical', since } }, watched }))
  assert.deepEqual(readKeepAliveReport({ home: HOME, fs, now: T0 }), {
    enabled: true,
    agents: [{ id: '7', state: 'supervised', reason: 'canonical', since }],
    watched: [{ id: '913', state: 'failed', reason: NOT_KEPT, since }],
  })
  const many: Record<string, unknown> = {}
  // Each a deaf finding as the sweep writes it, last looked at now (a finding with no look time waits for the first sweep).
  for (let i = 1; i <= 70; i++) many[String(i)] = { state: 'failed', reason: NOT_KEPT, since, deafSince: since, deafSeenAt: since }
  fs.writeFile(keepAliveStatePath(HOME), JSON.stringify({ schemaVersion: 1, enabled: false, agents: {}, watched: many }))
  const bounded = readKeepAliveReport({ home: HOME, fs, now: T0 })
  assert.equal(bounded.watched!.length, 64)
  assert.equal(bounded.enabled, false)
  // A state file from before this change has no watched map: the report has no such field.
  fs.writeFile(keepAliveStatePath(HOME), JSON.stringify({ schemaVersion: 1, enabled: true, agents: {} }))
  assert.deepEqual(readKeepAliveReport({ home: HOME, fs, now: T0 }), { enabled: true, agents: [] })
})

test('deafwatch for every agent (win32, the retest itself): a launcher-live agent outside the keep-alive list whose channel process was stopped is reported and logged once, with no task read, registered or started; a claude whose start the listing did not give is never a finding', async () => {
  for (const which of ['started 3 h ago', 'start not given'] as const) {
    const clock = fakeClock()
    // Its hoai launcher (3912) and its claude on the pin (5912) run; the channel process under claude is gone.
    const own = [
      { ProcessId: 3912, ParentProcessId: 4100, CreationDate: T0 - 300 * MIN, CommandLine: `"${WNODE}" ${WROOT}\\bin\\hoai-core.mjs` },
      { ProcessId: 5912, ParentProcessId: 3912, CreationDate: which === 'started 3 h ago' ? T0 - 180 * MIN : null, CommandLine: `"C:\\Users\\user\\.local\\bin\\claude.exe" --resume ${PIN} --dangerously-load-development-channels server:hoai` },
    ]
    const fs = windowsMachine({
      [`${WSTATE}\\session-id`]: `${PIN}\n`,
      [`${WSTATE}\\supervisor.json`]: JSON.stringify({ pid: 3912, capabilities: ['relaunch'], startedAt: 'x' }),
      'C:\\Users\\user\\.bgos-plugin-state\\912\\agent-state.json': stateBody('912', T0 - 11 * 60 * MIN, { sessionId: PIN, claudePid: null, runningVersion: '0.62.1' }),
    })
    const before = new Map(fs.files)
    const rec = recorder({ win32Ps: listed(own) })
    const logs: string[] = []
    const ctx = windowsCtx(fs, rec, { clock, pidAlive: aliveIn(own), log: (l: string) => logs.push(l), fetchKeepAlive: onlyOneKept() })
    const report = await confirmedSweep(ctx, clock)
    if (which === 'started 3 h ago') {
      assert.deepEqual(report.watched, [{ id: '912', state: 'failed', reason: NOT_KEPT, since: new Date(clock.now()).toISOString() }])
      assert.deepEqual(linesFor(logs, '912'), ['keep-alive 912: claude up 182 min with no live channel (no_channel_process, never beaconed); not restarted, this agent is not kept running'])
    } else {
      // Unknown is not a finding: nothing is reported and nothing is logged.
      assert.equal('watched' in report, false, which)
      assert.deepEqual(linesFor(logs, '912'), [], which)
    }
    assert.deepEqual(report.agents, [], which)
    // The one command is the process listing: no task script, no schtasks, and no file outside the watcher's own folder.
    assert.deepEqual(rec.calls.filter(notListing), [], which)
    assert.deepEqual(rec.kills, [], which)
    assert.deepEqual(rec.spawns, [], which)
    const changed = [...fs.files.keys()].filter((p) => before.get(p) !== fs.files.get(p))
    assert.deepEqual(changed.filter((p) => !p.startsWith(`${WHOME}\\.bgos-agent\\watcher\\`)), [], which)
  }
})

// -- deafwatch for every agent, after its review ----------------------------------------------------

test('deafwatch for every agent: a look that throws is that agent\'s alone. The others are still looked at, the cleared agent is still kept, and the failure is logged once, not every minute', async () => {
  const clock = fakeClock()
  const fs = retestScene()
  // The file adapter breaks for ONE watched agent's beacon (the healthy agent 300).
  const stat = fs.stat.bind(fs)
  const beacon300 = `${HOME}/.bgos-plugin-state/300/channel-beacon.json`
  fs.stat = ((path: string) => {
    if (path === beacon300) throw new Error('EIO: read failed')
    return stat(path)
  }) as typeof fs.stat
  const rec = recorder({ ps: retestPs() })
  const { ctx, logs } = ctxFor(fs, rec, clock, { fetchKeepAlive: onlyOneKept(), pidAlive: retestAlive })
  let report: any = await runKeepAliveSweep(ctx as any)
  for (let i = 0; i < 4; i++) {
    clock.advance(MIN)
    healthyAt(fs, '7', clock.now())
    report = await runKeepAliveSweep(ctx as any)
  }
  // The sweep goes on: the deaf agent is still found, and the cleared one still has its row.
  assert.deepEqual(watchedOf(report), [['913', 'failed', NOT_KEPT]])
  assert.deepEqual(report.agents.map((a: any) => [a.id, a.state, a.reason]), [['7', 'supervised', 'canonical']])
  // Five sweeps, one line about the look that keeps failing, and it is not a finding.
  assert.deepEqual(linesFor(logs, '300'), ['keep-alive 300: deaf check failed: EIO: read failed'])
  assert.equal(linesFor(logs, '913').length, 1)
  assert.deepEqual(notPs(rec), [])
  // The adapter works again: the next look is a plain healthy one, and a later failure would be said again.
  fs.stat = stat as typeof fs.stat
  clock.advance(MIN)
  healthyAt(fs, '7', clock.now())
  healthyAt(fs, '300', clock.now())
  await runKeepAliveSweep(ctx as any)
  assert.equal('300' in watchedRecords(fs), false)
})

test('deafwatch for every agent: with the keep-alive list unreadable (no answer, no cache) a deaf agent is still reported, and both the reason and the log say the list is not known, not that the agent is not kept running', async () => {
  const clock = fakeClock()
  const fs = deafMachine({ beaconAt: T0 - 20 * MIN })
  const rec = recorder({ ps: deafPs(T0 - 3 * 60 * MIN) })
  const { ctx, logs } = ctxFor(fs, rec, clock, { fetchKeepAlive: consent(null, false, 0).fetchKeepAlive, pidAlive: (pid: number) => [5912, 4100].includes(pid) })
  const report = await confirmedSweep(ctx, clock)
  assert.equal(report.source, 'none')
  assert.deepEqual(watchedOf(report), [['912', 'failed', 'no-channel-heartbeat: no live channel (consent_unknown)']])
  assert.deepEqual(linesFor(logs, '912'), ['keep-alive 912: claude up 182 min with no live channel (no_channel_process, last beacon 22 min ago); not restarted, the keep-alive list could not be read'])
  assert.deepEqual(notPs(rec), [])
})

test('deafwatch for every agent: the switch goes off and on again. The first sweep that may restart the agent uses the look of the last minute, never an old one frozen on its cleared record', async () => {
  const clock = fakeClock()
  const fs = deafMachine({ beaconAt: T0 - 20 * MIN })
  const rec = recorder({ ps: deafPs(T0 - 3 * 60 * MIN) })
  answerProbes(fs, clock, ['912'])
  let answer: unknown = { enabled: true, enabledAt: 'e', assistantIds: [912] }
  const fetchKeepAlive = async () => ({ ok: true, status: 200, json: answer, text: '', error: null })
  const { ctx } = ctxFor(fs, rec, clock, { fetchKeepAlive, pidAlive: (pid: number) => [5912, 4100].includes(pid) })
  // Cleared, one deaf look: stamped on its cleared record, nothing restarted yet.
  await runKeepAliveSweep(ctx as any)
  assert.equal(deafRecord(fs).deafSince, new Date(T0).toISOString())
  // The owner turns the computer's switch off for ten minutes: the agent is watched, and reported once confirmed.
  answer = { enabled: false, enabledAt: null, assistantIds: [] }
  const off = await sweepFor(ctx, clock, 10)
  assert.deepEqual(watchedOf(off), [['912', 'failed', NOT_KEPT]])
  assert.equal(kicks(rec), 0)
  // Its cleared record sat frozen all that time with the look of ten minutes ago.
  assert.equal(deafRecord(fs).deafSeenAt, new Date(T0).toISOString())
  // The switch goes on again: this sweep restarts it, on the look it was watched with a minute ago.
  answer = { enabled: true, enabledAt: 'e', assistantIds: [912] }
  const on = await sweepFor(ctx, clock, 1)
  assert.equal(kicks(rec), 1, 'no second confirmation')
  assert.deepEqual(on.agents.map((a: any) => [a.id, a.state, a.reason]), [['912', 'restarted', 'service']])
})

test('deafwatch for every agent: after the switch goes off, a run of looks that ended stays ended. The frozen cleared record does not start it again', async () => {
  const clock = fakeClock()
  const fs = deafMachine({ beaconAt: T0 - 20 * MIN })
  const alive = (pid: number) => [5912, 4100].includes(pid)
  let answer: unknown = { enabled: true, enabledAt: 'e', assistantIds: [912] }
  const fetchKeepAlive = async () => ({ ok: true, status: 200, json: answer, text: '', error: null })
  const sweep = (ps: string | null) => runKeepAliveSweep(ctxFor(fs, recorder({ ps }), clock, { fetchKeepAlive, pidAlive: alive }).ctx as any)
  const deaf = deafPs(T0 - 3 * 60 * MIN)
  // 19:00 cleared, a first deaf look. 19:01 the switch is off: the agent is watched, and the look carries over.
  await sweep(deaf)
  answer = { enabled: false, enabledAt: null, assistantIds: [] }
  clock.advance(MIN)
  assert.equal('watched' in (await sweep(deaf)), false)
  assert.deepEqual(Object.keys(watchedRecords(fs)['912']).sort(), ['deafSeenAt', 'deafSince'])
  // 19:02 the process table cannot be read: the run of looks ends, as any look that does not see it deaf ends it.
  clock.advance(MIN)
  assert.equal('watched' in (await sweep(null)), false)
  assert.deepEqual(watchedRecords(fs), {})
  // 19:03 deaf again: a FIRST look. The look of 19:00, still on the frozen cleared record, must not confirm it.
  clock.advance(MIN)
  assert.equal('watched' in (await sweep(deaf)), false, 'one look after a broken run is never a finding')
  assert.equal(watchedRecords(fs)['912'].deafSince, new Date(clock.now()).toISOString())
  // Two more minutes of it: confirmed.
  clock.advance(MIN)
  await sweep(deaf)
  clock.advance(MIN)
  assert.deepEqual(watchedOf(await sweep(deaf)), [['912', 'failed', NOT_KEPT]])
})

test('deafwatch for every agent (F8): the state written BEFORE an act on a cleared agent carries the watched findings too, so a watcher killed mid restart forgets none of them', async () => {
  const clock = fakeClock()
  // 912 is cleared and deaf (it will be restarted); 913 is watched and deaf.
  const fs = deafMachine({ beaconAt: T0 - 20 * MIN })
  fs.writeFile(`${HOME}/.bgos-agent/credentials-913.json`, '{"pairingToken":"agent-secret"}')
  fs.writeFile(`${HOME}/.bgos-agent/913/launch.json`, JSON.stringify(buildLaunchRecipe({ assistantId: '913', cwd: GURU, argv: [], installMethod: 'marketplace', pluginRoot: OLD_ROOT, node: '/usr/local/bin/node', startedAt: 'x', pid: null })))
  fs.writeFile(`${GURU}/.bgos-agent-id`, '913\n')
  fs.writeFile(`${HOME}/.bgos-agent/913/session-id`, `${WATCH_PIN}\n`)
  const up = lstartOf(T0 - 3 * 60 * MIN)
  const ps = [deafPs(T0 - 3 * 60 * MIN), psLine(5913, 4100, `claude --resume ${WATCH_PIN} --dangerously-load-development-channels server:bgos`, up)].join('\n')
  const rec = recorder({ ps })
  /** The state file as it is on disk at the moment the restart command runs. */
  let atKick: any = null
  const exec = async (file: string, args: readonly string[], o: any) => {
    if (file === 'launchctl' && args[0] === 'kickstart') atKick = JSON.parse(fs.files.get(keepAliveStatePath(HOME))!)
    return rec.exec(file, args, o)
  }
  const { ctx } = ctxFor(fs, rec, clock, { exec, fetchKeepAlive: consent({ enabled: true, enabledAt: 'e', assistantIds: [912] }).fetchKeepAlive, pidAlive: (pid: number) => [5912, 5913, 4100].includes(pid) })
  await confirmedSweep(ctx, clock)
  assert.equal(kicks(rec), 1)
  assert.ok(atKick, 'the restart ran')
  assert.equal(atKick.agents['912'].reason.startsWith('no-channel-heartbeat'), true, 'the act in flight is on disk')
  assert.equal(atKick.watched['913'].state, 'failed', 'and so is the watched finding')
  assert.equal(atKick.watched['913'].reason, NOT_KEPT)
})

// -- the update deadline: an agent that is never idle still loads its update ----------------------
//
// A long background shell (a poller the agent started with run_in_background) keeps `background_job` true for
// good, and an agent people talk to all day is never quiet for 10 minutes. Without a bound such an agent waits
// on its staged build forever. Past the bound it restarts at the next moment between turns, the jobs it ends are
// recorded first, and its first wake names them (test/catch-up-after-deploy.e2e.test.ts, the deadline restart).

const DEADLINE_CMD = 'python3 inbox_poll.py --every 60'
const DEADLINE_WRAP = `/bin/zsh -c source ${HOME}/.claude/shell-snapshots/snapshot-zsh-1.sh && eval '${DEADLINE_CMD}' \\< /dev/null && pwd -P >| /var/folders/xy/T/claude-1a2b-cwd`
const DEADLINE_PS = `${IDLE_PS}\n${psLine(6000, 5912, DEADLINE_WRAP)}\n${psLine(6001, 6000, DEADLINE_CMD)}`
const JOB_DIR = `${AVA}/inbox`
const stoppedJobsAt = (id = '912') => `${HOME}/.bgos-agent/${id}/stopped-jobs.json`
const agentStateAt = (id = '912') => `${HOME}/.bgos-plugin-state/${id}/agent-state.json`

/** The computer's update files the idle update keeps (lib/idle-update.mjs), which a watcher deadline restart takes part in. */
const IDLE_MACHINE = `${HOME}/.bgos-agent/idle-update`
/** A file in that folder, joined the way lib/idle-update.mjs joins its own files (node:path), so the keys match on Windows too. */
const machineAt = (...parts: string[]) => join(IDLE_MACHINE, ...parts)
const idleRecordAt = (id = '912') => `${HOME}/.bgos-agent/${id}/idle-update.json`
/** The build the agent runs, still on disk: the way back a deadline restart needs (its manifest names its version). */
const oldBuildOnDisk = (fs: MemoryFs) => fs.writeFile(`${OLD_ROOT}/.claude-plugin/plugin.json`, JSON.stringify({ name: 'hoai', version: '0.62.0' }))

/**
 * Agent 912 as a never idle agent leaves it: the staged build landed at T0, a job runs under its claude, and its
 * daemon (one that publishes its open questions and its update switch) says it was busy 5 minutes ago (no turn in
 * flight, nothing pending). `busy(over)` writes that state again at the clock's now. `atKick` is what
 * stopped-jobs.json held when the restart command ran. `answer: false` leaves the restarted session silent.
 */
function neverIdle(opts: { exec?: (file: string, args: readonly string[], o: any) => any; extra?: Record<string, unknown>; answer?: boolean } = {}) {
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }], { lastUpdated: new Date(T0).toISOString() })
  oldBuildOnDisk(fs)
  const rec = recorder({ ps: DEADLINE_PS, lsof: `p6000\nfcwd\nn${JOB_DIR}\n` })
  const clock = fakeClock()
  if (opts.answer !== false) answerProbes(fs, clock, ['912'])
  const busy = (over: Record<string, unknown> = {}) =>
    fs.writeFile(agentStateAt(), stateBody('912', clock.now(), { lastActivityAt: new Date(clock.now() - 5 * MIN).toISOString(), openAsks: 0, autoUpdateEnabled: true, ...over }))
  busy()
  const atKick: Array<string | null> = []
  const exec = async (file: string, args: readonly string[], o: any) => {
    if (file === 'launchctl' && args[0] === 'kickstart') atKick.push(fs.files.get(stoppedJobsAt()) ?? null)
    return opts.exec ? opts.exec(file, args, o) : rec.exec(file, args, o)
  }
  const { ctx, logs } = ctxFor(fs, rec, clock, { exec, localHour: () => 12, tmuxPath: '/usr/bin/tmux', ...opts.extra })
  return { fs, rec, clock, ctx, logs, busy, atKick }
}

test('update deadline: a never idle agent (a job under its claude, busy minutes ago) restarts onto the staged build once it has waited 6 h, between turns, its job recorded before the restart', async () => {
  const w = neverIdle()
  assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'waiting_idle', 'background_job']])
  // Under the bound it waits exactly as before.
  w.clock.advance(6 * 60 * MIN - 2 * MIN)
  w.busy()
  assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'waiting_idle', 'background_job']])
  assert.equal(kicks(w.rec), 0)
  // Past it: busy 5 minutes ago, the job still running, no turn in flight. One restart, through its service.
  w.clock.advance(3 * MIN)
  w.busy()
  const report = await runKeepAliveSweep(w.ctx as any)
  assert.deepEqual(rowsOf(report), [['912', 'restarted', 'update_deadline:service']])
  assert.deepEqual(w.rec.calls.filter((c) => c.file === 'launchctl').map((c) => c.args), KICKSTART_912)
  // The job was written down BEFORE the restart ran, with the folder it ran in.
  assert.equal(w.atKick.length, 1)
  const kept = JSON.parse(w.atKick[0] ?? 'null')
  assert.equal(kept?.reason, 'update_deadline')
  assert.equal(kept?.assistantId, '912')
  assert.equal(kept?.from, '0.62.0')
  assert.equal(kept?.target, '0.62.1')
  assert.deepEqual(kept?.jobs, [{ command: DEADLINE_CMD, cwd: JOB_DIR }])
  // What the next session's daemon reads from it and tells its agent in the first wake (server.ts tellStoppedJobs,
  // run by a real daemon in test/catch-up-after-deploy.e2e.test.ts): the job, its folder, and to start it again.
  const told = stoppedJobsNotice(parseStoppedJobs(w.atKick[0], { assistantId: '912', now: w.clock.now() + 2 * MIN }))
  assert.ok(told?.includes(DEADLINE_CMD) && told.includes(JOB_DIR) && /start it again/.test(told), String(told))
  // And the log says why it went now, and what it ended.
  assert.ok(
    w.logs.some((l) => l.startsWith('keep-alive 912: update deadline:') && l.includes('0.62.1') && l.includes('1 background job')),
    w.logs.filter((l) => l.startsWith('keep-alive 912')).join('\n'),
  )
})

test('update deadline: overnight (01:00 to 06:00 on this computer) the bound is 2 h, by day it is 6 h', async () => {
  for (const [hour, kicked] of [[3, 1], [12, 0], [6, 0]] as const) {
    const w = neverIdle({ extra: { localHour: () => hour } })
    await runKeepAliveSweep(w.ctx as any)
    w.clock.advance(2 * 60 * MIN + MIN)
    w.busy()
    await runKeepAliveSweep(w.ctx as any)
    assert.equal(kicks(w.rec), kicked, `local hour ${hour}`)
  }
})

test('update deadline: past the bound it still never restarts mid turn, with a message or a question waiting, inside 2 min of a turn, with updates off, a person attached or a restart already asked for', async () => {
  const tmuxAttached = (rec: ReturnType<typeof recorder>) => async (file: string, args: readonly string[], o: any) => {
    if (file === '/usr/bin/tmux' && args.includes('list-clients')) return { code: 0, stdout: '0\n', stderr: '', error: null, timedOut: false }
    return rec.exec(file, args, o)
  }
  const cases: Array<[string, Record<string, unknown>, string, ((w: ReturnType<typeof neverIdle>) => void)?]> = [
    // A turn in flight covers every subagent the turn started: the daemon keeps the turn open while one is carried.
    ['a turn in flight', { turnInFlight: true }, 'turn_in_flight'],
    ['a message taken in and not answered', { pendingMessages: 1 }, 'pending_messages'],
    ['a delivery running', { activeOperations: 1 }, 'pending_messages'],
    ['a permission question open', { pendingPermissions: 1 }, 'pending_permission'],
    ['an open question card', { openAsks: 1 }, 'open_ask'],
    ['a thread turn running', { threadWork: 1 }, 'thread_work'],
    ['a turn ended a minute ago', { lastActivityAt: 'one minute ago' }, 'between_turns'],
    ['no hook signal (a turn cannot be seen)', { turnSignal: 'none' }, 'no_turn_signal'],
    ['automatic updates off on the daemon', { autoUpdateEnabled: false }, 'updates_disabled'],
    [
      'automatic updates off in the app (a daemon too old to say so)',
      { autoUpdateEnabled: undefined, openAsks: undefined },
      'updates_disabled',
      (w) => w.fs.writeFile(`${HOME}/.bgos-plugin-state/912/auto-update-owner.json`, JSON.stringify({ schemaVersion: 1, enabled: false, changedAt: 'x', marketplaceHeld: false })),
    ],
    ['a restart already asked for (the Helper\'s Restart)', {}, 'restart_already_requested', (w) => {
      w.fs.writeFile(`${HOME}/.bgos-agent/912/restart-requested.json`, '{}')
      w.fs.touch(`${HOME}/.bgos-agent/912/restart-requested.json`, w.clock.now() - 30_000)
    }],
  ]
  for (const [label, over, reason, before] of cases) {
    const w = neverIdle()
    await runKeepAliveSweep(w.ctx as any)
    w.clock.advance(6 * 60 * MIN + MIN)
    const state = { ...over }
    if (state.lastActivityAt === 'one minute ago') state.lastActivityAt = new Date(w.clock.now() - MIN).toISOString()
    w.busy(state)
    before?.(w)
    const report = await runKeepAliveSweep(w.ctx as any)
    assert.deepEqual(rowsOf(report), [['912', 'waiting_idle', reason]], label)
    assert.equal(kicks(w.rec), 0, label)
    assert.equal(w.fs.files.has(stoppedJobsAt()), false, `${label}: nothing recorded`)
  }
  // A person attached read-write to the agent's tmux session.
  const rec = recorder({ ps: DEADLINE_PS, lsof: `p6000\nfcwd\nn${JOB_DIR}\n` })
  const typing = neverIdle({ exec: tmuxAttached(rec) })
  await runKeepAliveSweep(typing.ctx as any)
  typing.clock.advance(6 * 60 * MIN + MIN)
  typing.busy()
  assert.deepEqual(rowsOf(await runKeepAliveSweep(typing.ctx as any)), [['912', 'waiting_idle', 'person_attached']])
  assert.equal(typing.atKick.length, 0)
})

test('update deadline: a Helper Restart that lands first is the one restart: the new session is a fresh start, not restarted again', async () => {
  const w = neverIdle()
  await runKeepAliveSweep(w.ctx as any)
  w.clock.advance(6 * 60 * MIN + MIN)
  w.busy()
  // The person's restart just relaunched claude (hoai rewrites launch.json before every launch).
  w.fs.writeFile(
    `${HOME}/.bgos-agent/912/launch.json`,
    JSON.stringify(buildLaunchRecipe({ assistantId: '912', cwd: AVA, argv: [], installMethod: 'marketplace', pluginRoot: OLD_ROOT, node: '/usr/local/bin/node', startedAt: new Date(w.clock.now() - MIN).toISOString(), pid: null })),
  )
  assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'waiting_idle', 'fresh_start']])
  assert.equal(kicks(w.rec), 0)
})

test('update deadline: one restart per sweep on a computer, and the heartbeat carries when the deadline falls', async () => {
  const fs = machine(
    [
      { id: '912', cwd: AVA, service: 'canonical', state: {} },
      { id: '7', cwd: GURU, service: 'canonical', state: {} },
    ],
    { lastUpdated: new Date(T0).toISOString() },
  )
  oldBuildOnDisk(fs)
  const ps = [DEADLINE_PS, psLine(57, 4100, 'claude --dangerously-skip-permissions'), psLine(47, 57, `node ${OLD_ROOT}/server.ts`), psLine(6100, 57, DEADLINE_WRAP)].join('\n')
  const rec = recorder({ ps, lsof: `p6000\nfcwd\nn${JOB_DIR}\n` })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912', '7'])
  const busy = () => {
    for (const id of ['912', '7']) fs.writeFile(agentStateAt(id), stateBody(id, clock.now(), { lastActivityAt: new Date(clock.now() - 5 * MIN).toISOString(), openAsks: 0, autoUpdateEnabled: true }))
  }
  busy()
  const { ctx } = ctxFor(fs, rec, clock, { localHour: () => 12, tmuxPath: '/usr/bin/tmux' })
  const first = await runKeepAliveSweep(ctx as any)
  const deadlineAt = new Date(T0 + 6 * 60 * MIN).toISOString()
  for (const entry of first.agents) assert.equal(entry.deadlineAt, deadlineAt, `${entry.id} says when its deadline falls`)
  clock.advance(6 * 60 * MIN + MIN)
  busy()
  const second = await runKeepAliveSweep(ctx as any)
  assert.equal(kicks(rec), 1, 'one restart per sweep')
  assert.deepEqual(second.agents.map((a: any) => [a.state, a.reason]).sort(), [['restarted', 'update_deadline:service'], ['update_pending', 'one_restart_per_sweep']])
})

test('update deadline: a newer release landing while the agent waits does not start its clock again', async () => {
  const w = neverIdle()
  assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'waiting_idle', 'background_job']])
  // Four hours in, 0.62.2 is published and installed: the agent is still behind, now by two builds.
  w.clock.advance(4 * 60 * MIN)
  w.fs.writeFile(
    `${CONFIG}/plugins/installed_plugins.json`,
    JSON.stringify({ version: 2, plugins: { 'hoai@hoai': [{ scope: 'user', version: '0.62.2', installPath: ROOT, lastUpdated: new Date(w.clock.now()).toISOString() }] } }),
  )
  w.busy({ pendingRestartVersion: '0.62.2' })
  const mid = await runKeepAliveSweep(w.ctx as any)
  assert.deepEqual(rowsOf(mid), [['912', 'waiting_idle', 'background_job']])
  assert.equal(mid.agents[0].pendingSince, new Date(T0).toISOString(), 'behind since T0, whichever build is newest')
  // Six hours after it first fell behind, it goes onto the newest.
  w.clock.advance(2 * 60 * MIN + MIN)
  w.busy({ pendingRestartVersion: '0.62.2' })
  assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'restarted', 'update_deadline:service']])
  assert.equal(JSON.parse(w.atKick[0] ?? 'null')?.target, '0.62.2')
})

test('update deadline: the clock starts again once the agent has caught up', async () => {
  const w = neverIdle()
  await runKeepAliveSweep(w.ctx as any)
  w.clock.advance(6 * 60 * MIN + MIN)
  w.busy()
  assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'restarted', 'update_deadline:service']])
  // The new session runs 0.62.1 with nothing pending: settled.
  w.clock.advance(31 * MIN)
  w.busy({ runningVersion: '0.62.1', pendingRestartVersion: null })
  await runKeepAliveSweep(w.ctx as any)
  // A later release: its wait starts when it landed, not when the last one did.
  w.clock.advance(MIN)
  w.fs.writeFile(
    `${CONFIG}/plugins/installed_plugins.json`,
    JSON.stringify({ version: 2, plugins: { 'hoai@hoai': [{ scope: 'user', version: '0.62.2', installPath: ROOT, lastUpdated: new Date(w.clock.now()).toISOString() }] } }),
  )
  w.busy({ runningVersion: '0.62.1', pendingRestartVersion: '0.62.2' })
  const fresh = await runKeepAliveSweep(w.ctx as any)
  assert.deepEqual(rowsOf(fresh), [['912', 'waiting_idle', 'background_job']])
  assert.equal(fresh.agents[0].pendingSince, new Date(w.clock.now()).toISOString())
})

/** Past the bound with the agent busy 5 min ago and its job running: the sweep that would restart it. */
async function pastTheBound(w: ReturnType<typeof neverIdle>) {
  await runKeepAliveSweep(w.ctx as any)
  w.clock.advance(6 * 60 * MIN + MIN)
  w.busy()
}

test('update deadline: a turn flag with a job under claude is a turn in flight however long it has been quiet, so past the bound it is never restarted', async () => {
  const w = neverIdle()
  await pastTheBound(w)
  // Three quiet hours: a stale flag by the clock, but the job under claude is what the turn may be running.
  w.busy({ turnInFlight: true, lastActivityAt: new Date(w.clock.now() - 3 * 60 * MIN).toISOString() })
  assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'waiting_idle', 'turn_in_flight']])
  assert.equal(kicks(w.rec), 0)
  assert.equal(w.fs.files.has(stoppedJobsAt()), false)
})

test('update deadline: a turn that starts while the sweep asks tmux whether a person is attached is not cut', async () => {
  const box: { w?: ReturnType<typeof neverIdle> } = {}
  let flipped = 0
  const w = neverIdle({
    exec: async (file, args, o) => {
      // A person's message arrives and the daemon starts a turn while the sweep waits on this answer.
      if (box.w && file === '/usr/bin/tmux' && args.includes('list-clients') && flipped === 0) {
        flipped += 1
        box.w.busy({ turnInFlight: true, lastActivityAt: new Date(box.w.clock.now()).toISOString() })
      }
      return box.w!.rec.exec(file, args, o)
    },
  })
  await pastTheBound(w)
  box.w = w
  assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'waiting_idle', 'turn_in_flight']])
  assert.equal(flipped, 1)
  assert.equal(kicks(w.rec), 0, 'the turn that started meanwhile was not restarted')
  assert.equal(w.fs.files.has(stoppedJobsAt()), false, 'and no job is said to have stopped')
})

test('update deadline: the state, a relaunch and a restart marker are read again after the jobs are recorded, the last wait before the restart', async () => {
  const relaunch = (w: ReturnType<typeof neverIdle>) =>
    w.fs.writeFile(
      `${HOME}/.bgos-agent/912/launch.json`,
      JSON.stringify(buildLaunchRecipe({ assistantId: '912', cwd: AVA, argv: [], installMethod: 'marketplace', pluginRoot: OLD_ROOT, node: '/usr/local/bin/node', startedAt: new Date(w.clock.now()).toISOString(), pid: null })),
    )
  const cases: Array<[string, (w: ReturnType<typeof neverIdle>) => void, string]> = [
    // A Helper Restart relaunches claude (hoai rewrites launch.json before every launch) while the jobs are read.
    ['a Helper Restart relaunches the agent', relaunch, 'fresh_start'],
    // A person's restart marker, written while the jobs are read.
    ['a person asks for a restart', (w) => {
      w.fs.writeFile(`${HOME}/.bgos-agent/912/restart-requested.json`, '{}')
      w.fs.touch(`${HOME}/.bgos-agent/912/restart-requested.json`, w.clock.now())
    }, 'restart_already_requested'],
    // A message taken in, and its turn started, while the jobs are read.
    ['a message is taken in', (w) => w.busy({ turnInFlight: true, pendingMessages: 1, lastActivityAt: new Date(w.clock.now()).toISOString() }), 'turn_in_flight'],
    // The re-read holds on every one of the deadline's own rules, each alone: the safe moment is not asked again.
    ['a message waits, no turn yet', (w) => w.busy({ pendingMessages: 1 }), 'pending_messages'],
    ['an operation runs', (w) => w.busy({ activeOperations: 1 }), 'pending_messages'],
    ['a permission request waits', (w) => w.busy({ pendingPermissions: 1 }), 'pending_permission'],
    ['a thread turn starts', (w) => w.busy({ threadWork: 1 }), 'thread_work'],
    // The owner turns updates off meanwhile.
    ['the owner turns updates off', (w) => w.busy({ autoUpdateEnabled: false }), 'updates_disabled'],
    // A turn started and ended meanwhile: the agent was busy a moment ago, so this is no moment between turns.
    ['a turn starts and ends', (w) => w.busy({ lastActivityAt: new Date(w.clock.now()).toISOString() }), 'between_turns'],
    // A state gone stale meanwhile no longer names the daemon the sweep judged: the fresh start check holds it first.
    ['the state goes stale', (w) => w.fs.writeFile(agentStateAt(), stateBody('912', w.clock.now() - 60 * MIN, { lastActivityAt: new Date(w.clock.now() - 5 * MIN).toISOString(), openAsks: 0, autoUpdateEnabled: true })), 'fresh_start'],
  ]
  for (const [label, land, reason] of cases) {
    const box: { w?: ReturnType<typeof neverIdle>; armed?: boolean; landed?: boolean } = {}
    const w = neverIdle({
      exec: async (file, args, o) => {
        if (box.armed && !box.landed && String(file).endsWith('lsof') && args.includes('6000')) {
          box.landed = true
          land(box.w!)
        }
        return box.w!.rec.exec(file, args, o)
      },
    })
    box.w = w
    await pastTheBound(w)
    box.armed = true
    assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'waiting_idle', reason]], label)
    assert.equal(box.landed, true, `${label}: it landed while the jobs were read`)
    assert.equal(kicks(w.rec), 0, `${label}: one restart, not two`)
    assert.equal(w.fs.files.has(stoppedJobsAt()), false, `${label}: the jobs record of a restart that did not run is taken back`)
    assert.equal(w.fs.files.has(idleRecordAt()), false, `${label}: no restart is on the record`)
  }
})

test('update deadline: a watcher deadline restart is the computer\'s canary: it takes the one lease and leaves the record the new build validates itself on', async () => {
  const w = neverIdle()
  await pastTheBound(w)
  assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'restarted', 'update_deadline:service']])
  const lease = JSON.parse(w.fs.files.get(machineAt('lease.json')) ?? 'null')
  assert.equal(lease?.assistantId, '912')
  assert.equal(lease?.target, '0.62.1')
  assert.equal(JSON.parse(w.fs.files.get(machineAt('0.62.1', 'canary-1')) ?? 'null')?.assistantId, '912', 'canary 1 for this computer')
  // The record the daemon on 0.62.1 settles at boot and validates (lib/idle-update.mjs settle, validate, rollback),
  // and that hoai rolls back if that daemon never reports in (rollBackNeverArrived).
  const record = JSON.parse(w.fs.files.get(idleRecordAt()) ?? 'null')
  assert.equal(record?.state, 'requested')
  assert.equal(record?.schema, 1)
  assert.equal(record?.target, '0.62.1')
  assert.equal(record?.from, '0.62.0')
  assert.equal(record?.fromRoot, OLD_ROOT, 'the way back: the build it ran, still on disk')
  assert.equal(record?.installMethod, 'marketplace')
  assert.equal(record?.canaryN, 1)
  assert.equal(record?.nonce, lease?.nonce, 'the lease is the attempt\'s, released when it validates or goes back')
  assert.deepEqual(record?.attempts?.map((a: any) => a.outcome), ['requested'])
})

test('update deadline: on a watcher computer the next agent waits for the canary, and a target held bad is never restarted onto', async () => {
  const fs = machine(
    [
      { id: '912', cwd: AVA, service: 'canonical', state: {} },
      { id: '7', cwd: GURU, service: 'canonical', state: {} },
    ],
    { lastUpdated: new Date(T0).toISOString() },
  )
  oldBuildOnDisk(fs)
  const ps = [DEADLINE_PS, psLine(57, 4100, 'claude --dangerously-skip-permissions'), psLine(47, 57, `node ${OLD_ROOT}/server.ts`), psLine(6100, 57, DEADLINE_WRAP)].join('\n')
  const rec = recorder({ ps, lsof: `p6000\nfcwd\nn${JOB_DIR}\n` })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912', '7'])
  const busy = () => {
    for (const id of ['912', '7']) fs.writeFile(agentStateAt(id), stateBody(id, clock.now(), { lastActivityAt: new Date(clock.now() - 5 * MIN).toISOString(), openAsks: 0, autoUpdateEnabled: true }))
  }
  busy()
  const { ctx } = ctxFor(fs, rec, clock, { localHour: () => 12, tmuxPath: '/usr/bin/tmux' })
  await runKeepAliveSweep(ctx as any)
  clock.advance(6 * 60 * MIN + MIN)
  busy()
  await runKeepAliveSweep(ctx as any)
  assert.equal(kicks(rec), 1, 'the canary')
  // Whichever agent the sweep reached first is the canary; the other one follows it.
  const canary = JSON.parse(fs.files.get(machineAt('lease.json')) ?? 'null')?.assistantId
  assert.ok(canary === '912' || canary === '7', String(canary))
  const other = canary === '912' ? '7' : '912'
  const row7 = async () => {
    const row = (await runKeepAliveSweep(ctx as any)).agents.find((a: any) => a.id === other)
    assert.ok(row, `agent ${other} is swept`)
    return row
  }
  // A minute on, the other agent is overdue as well, and between turns: the canary holds the computer's lease.
  clock.advance(MIN)
  busy()
  const busyComputer = await row7()
  assert.deepEqual([busyComputer.state, busyComputer.reason], ['waiting_idle', 'machine_busy'])
  // The canary's daemon lets the lease go; it has not validated the build yet.
  fs.rm(machineAt('lease.json'))
  clock.advance(MIN)
  busy()
  const pending = await row7()
  assert.deepEqual([pending.state, pending.reason], ['waiting_idle', 'canary_unconfirmed'])
  assert.equal(kicks(rec), 1, 'nobody else goes onto a build no agent has proved here')
  // The build failed on the canary (its daemon rolled it back and held it bad): never restarted onto, for good.
  fs.writeFile(machineAt('0.62.1', 'bad'), JSON.stringify({ assistantId: canary, at: new Date(clock.now()).toISOString(), reason: 'deadline' }))
  clock.advance(MIN)
  busy()
  const held = await row7()
  assert.deepEqual([held.state, held.reason], ['waiting_idle', 'version_held_bad'])
  assert.equal(kicks(rec), 1)
  assert.equal(fs.files.has(stoppedJobsAt(other)), false)
})

/** The computer's word on agent `id` going onto 0.62.1 now (lib/idle-update.mjs decideComputerRestart), over the watcher's files. */
function computerWord(w: ReturnType<typeof neverIdle>, id = '7') {
  const fs = { readFile: (p: string) => w.fs.readFile(p), mtimeMs: (p: string) => w.fs.stat(p)?.mtimeMs ?? null, listDir: (p: string) => w.fs.listDir(p) }
  return decideComputerRestart({ assistantId: id, target: '0.62.1', machineDir: IDLE_MACHINE, fs, now: w.clock.now() })
}

test('update deadline: a deadline restart that does not come up live holds its build on this computer for a day, not for good, and then the build is tried again', async () => {
  const w = neverIdle({ answer: false })
  await pastTheBound(w)
  const report = await runKeepAliveSweep(w.ctx as any)
  assert.equal(kicks(w.rec), 1)
  assert.equal(report.agents[0].state, 'failed')
  assert.match(String(report.agents[0].reason), /agent_deaf_after_restart/)
  const failedAt = w.clock.now()
  // A session that did not answer a 2 min probe is not a broken build (a usage limit, a slow first start, an outage).
  assert.equal(w.fs.files.has(machineAt('0.62.1', 'bad')), false, 'one session that did not answer never holds the build for good')
  // The record stays asked for: a daemon of the new build that boots after all still validates and goes back itself.
  const record = JSON.parse(w.fs.files.get(idleRecordAt()) ?? 'null')
  assert.equal(record?.state, 'requested')
  // On the record as the attempt's silence: its own nonce, so the build validating on that attempt takes it back.
  const silent = JSON.parse(w.fs.files.get(machineAt('0.62.1', 'silent-1')) ?? 'null')
  assert.equal(silent?.assistantId, '912')
  assert.equal(silent?.nonce, record?.nonce)
  // The lease stays to its end, then the hold: no other agent here goes onto the build meanwhile.
  assert.deepEqual(computerWord(w), { ok: false, reason: 'machine_busy' })
  w.clock.advance(60 * MIN)
  assert.deepEqual(computerWord(w), { ok: false, reason: 'silent_hold' })
  w.clock.advance(22 * 60 * MIN)
  assert.deepEqual(computerWord(w), { ok: false, reason: 'silent_hold' }, 'held for a day')
  // A day on, the build is tried again: by another agent of this computer, or by this one at its next moment.
  w.clock.advance(failedAt + 24 * 60 * MIN + MIN - w.clock.now())
  assert.deepEqual(computerWord(w), { ok: true })
  w.busy()
  const again = await runKeepAliveSweep(w.ctx as any)
  assert.equal(kicks(w.rec), 2, `the agent is restarted onto it again: ${JSON.stringify(rowsOf(again))}`)
})

test('update deadline: a build whose deadline restart does not come up live a second time is held on this computer for good', async () => {
  const w = neverIdle({ answer: false })
  await pastTheBound(w)
  await runKeepAliveSweep(w.ctx as any)
  const failedAt = w.clock.now()
  w.clock.advance(failedAt + 24 * 60 * MIN + MIN - w.clock.now())
  w.busy()
  const again = await runKeepAliveSweep(w.ctx as any)
  assert.equal(kicks(w.rec), 2, `tried again a day on: ${JSON.stringify(rowsOf(again))}`)
  assert.equal(again.agents[0].state, 'failed', 'and its session did not come up live again')
  // Each attempt's silence is on the record with that attempt's nonce.
  const record = JSON.parse(w.fs.files.get(idleRecordAt()) ?? 'null')
  assert.equal(JSON.parse(w.fs.files.get(machineAt('0.62.1', 'silent-2')) ?? 'null')?.nonce, record?.nonce)
  assert.deepEqual(record?.attempts?.map((a: any) => a.outcome), ['requested', 'requested'])
  // Two silences past the slowest validation: held bad here, and no hold of a day ends it.
  w.clock.advance(2 * 60 * MIN)
  assert.deepEqual(computerWord(w), { ok: false, reason: 'version_held_bad' })
  w.clock.advance(7 * 24 * 60 * MIN)
  assert.deepEqual(computerWord(w), { ok: false, reason: 'version_held_bad' })
  assert.deepEqual(computerWord(w, '912'), { ok: false, reason: 'version_held_bad' }, 'the agent itself is never restarted onto it again')
})

test('update deadline: no deadline restart without a way back (the build it runs no longer on disk)', async () => {
  const w = neverIdle()
  w.fs.rm(`${OLD_ROOT}/.claude-plugin/plugin.json`)
  await pastTheBound(w)
  assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'waiting_idle', 'no_way_back']])
  assert.equal(kicks(w.rec), 0)
  assert.equal(w.fs.files.has(stoppedJobsAt()), false)
})

test('update deadline: a deadline restart that fails leaves a real recovery its budget: a deaf channel after it is restarted at once', async () => {
  const alive = new Set([4912, 5912, 47, 57, 4100])
  const psNow = { ps: DEADLINE_PS as string | null, lsof: `p6000\nfcwd\nn${JOB_DIR}\n` }
  const rec = recorder(psNow)
  const w = neverIdle({ answer: false, exec: (file, args, o) => rec.exec(file, args, o), extra: { pidAlive: (pid: number) => alive.has(pid) } })
  for (const [path, text] of Object.entries(channelFilesAt(ROOT))) w.fs.writeFile(path, text)
  await pastTheBound(w)
  const failed = await runKeepAliveSweep(w.ctx as any)
  assert.equal(kicks(rec), 1, 'the deadline restart ran')
  assert.equal(failed.agents[0].state, 'failed', 'and its session never came up live')
  const restartedAt = w.clock.now()
  // The new session's daemon died at once: its claude runs with no channel, and the old daemon's state is stale.
  alive.delete(4912)
  psNow.ps = deafPs(restartedAt)
  w.fs.writeFile(agentStateAt(), stateBody('912', restartedAt - 20 * MIN, { runningVersion: '0.62.1', sessionId: DEAF_PIN }))
  // Past the start grace, seen deaf, and confirmed: well inside 30 min of the failed update restart.
  w.clock.advance(6 * MIN)
  await runKeepAliveSweep(w.ctx as any)
  w.clock.advance(CHANNEL_DEAF_CONFIRM_MS)
  const recovery = await runKeepAliveSweep(w.ctx as any)
  assert.equal(kicks(rec), 2, `the recovery restart ran: ${JSON.stringify(rowsOf(recovery))}\n${w.logs.filter((l) => l.startsWith('keep-alive 912')).join('\n')}`)
  const record = JSON.parse(w.fs.files.get(keepAliveStatePath(HOME))!).agents['912']
  assert.equal(record.target, 'channel-deaf')
})

test('an idle update restart that fails leaves a real recovery its budget too: a deaf channel after it is restarted at once', async () => {
  const alive = new Set([4912, 5912, 47, 57, 4100])
  const psNow = { ps: IDLE_PS as string | null, lsof: '' }
  const rec = recorder(psNow)
  const w = neverIdle({ answer: false, exec: (file, args, o) => rec.exec(file, args, o), extra: { pidAlive: (pid: number) => alive.has(pid) } })
  for (const [path, text] of Object.entries(channelFilesAt(ROOT))) w.fs.writeFile(path, text)
  // No job, quiet for 30 min: the ordinary idle update restart, long before any deadline.
  w.busy({ lastActivityAt: new Date(w.clock.now() - 30 * MIN).toISOString() })
  const failed = await runKeepAliveSweep(w.ctx as any)
  assert.equal(kicks(rec), 1, `the idle update restart ran: ${JSON.stringify(rowsOf(failed))}`)
  assert.equal(failed.agents[0].state, 'failed', 'and its session never came up live')
  assert.equal(w.fs.files.has(idleRecordAt()), false, 'not a deadline restart: no claim on the computer')
  const restartedAt = w.clock.now()
  // The new session's daemon died at once: its claude runs with no channel, and the old daemon's state is stale.
  alive.delete(4912)
  psNow.ps = deafPs(restartedAt)
  w.fs.writeFile(agentStateAt(), stateBody('912', restartedAt - 20 * MIN, { runningVersion: '0.62.1', sessionId: DEAF_PIN }))
  // Past the start grace, seen deaf, and confirmed: well inside 30 min of the failed update restart.
  w.clock.advance(6 * MIN)
  await runKeepAliveSweep(w.ctx as any)
  w.clock.advance(CHANNEL_DEAF_CONFIRM_MS)
  const recovery = await runKeepAliveSweep(w.ctx as any)
  assert.equal(kicks(rec), 2, `the recovery restart ran: ${JSON.stringify(rowsOf(recovery))}`)
  assert.equal(JSON.parse(w.fs.files.get(keepAliveStatePath(HOME))!).agents['912'].target, 'channel-deaf')
})

test('update deadline: the Helper check up is not held by a deadline restart; the update restarts that follow still are', async () => {
  const w = neverIdle({ answer: false })
  await pastTheBound(w)
  await runKeepAliveSweep(w.ctx as any)
  const record = JSON.parse(w.fs.files.get(keepAliveStatePath(HOME))!).agents['912']
  // The recovery stamp the check up and a deaf channel read is untouched; the deadline restart has its own.
  assert.equal(record.lastRestartAt, undefined)
  assert.equal(record.lastUpdateRestartAt, new Date(T0 + 6 * 60 * MIN + MIN).toISOString())
  // The next update restart of this agent still waits its 30 min.
  w.clock.advance(5 * MIN)
  w.busy()
  // Not the day's hold the failed attempt left on the build: only the budget holds it.
  assert.ok(w.fs.files.has(machineAt('0.62.1', 'silent-1')))
  w.fs.rm(machineAt('0.62.1', 'silent-1'))
  const next = await runKeepAliveSweep(w.ctx as any)
  assert.deepEqual([next.agents[0].state, next.agents[0].reason], ['update_pending', 'restart_rate_limited'])
})

test('update deadline: a daemon too old to publish its open questions is given the full quiet window, not 2 min', async () => {
  const w = neverIdle()
  await pastTheBound(w)
  // Busy 5 min ago, a job running: a new daemon would be restarted now. An old one may hold an open question card.
  w.busy({ openAsks: undefined, autoUpdateEnabled: undefined })
  assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'waiting_idle', 'open_ask_unknown']])
  assert.equal(kicks(w.rec), 0)
  // Ten quiet minutes: only the job held it, and past the bound the job no longer does.
  w.clock.advance(6 * MIN)
  w.busy({ openAsks: undefined, autoUpdateEnabled: undefined, lastActivityAt: new Date(w.clock.now() - 11 * MIN).toISOString() })
  assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'restarted', 'update_deadline:service']])
})

test('update deadline: a deadline restart whose command fails gives the computer back: the attempt on the record as failed, its canary voided, the lease released', async () => {
  const box: { w?: ReturnType<typeof neverIdle> } = {}
  const w = neverIdle({
    exec: async (file, args, o) => {
      const out = await box.w!.rec.exec(file, args, o)
      return file === 'launchctl' && args[0] === 'kickstart' ? { ...out, code: 1, stderr: 'kickstart refused' } : out
    },
  })
  box.w = w
  await pastTheBound(w)
  const report = await runKeepAliveSweep(w.ctx as any)
  assert.equal(report.agents[0].state, 'failed', JSON.stringify(rowsOf(report)))
  assert.match(String(report.agents[0].reason), /restart_failed/)
  // Stamped before the act, so the failure is marked with that very time: the limit watch never takes it for a restart
  // that brought a new session, and the mark stays when a later sweep moves the record on.
  const keptNow = () => JSON.parse(w.fs.files.get(`${HOME}/.bgos-agent/watcher/keepalive-state.json`)!).agents['912']
  const failedAt = keptNow().lastUpdateRestartAt
  assert.equal(typeof failedAt, 'string')
  assert.equal(keptNow().updateRestartNotSentAt, failedAt)
  await runKeepAliveSweep(w.ctx as any)
  assert.notEqual(keptNow().state, 'failed')
  assert.deepEqual([keptNow().lastUpdateRestartAt, keptNow().updateRestartNotSentAt], [failedAt, failedAt])
  const record = JSON.parse(w.fs.files.get(idleRecordAt()) ?? 'null')
  assert.equal(record?.state, 'no_authority', 'the attempt is on the record as failed')
  assert.deepEqual(record?.attempts?.map((a: any) => a.outcome), ['requested', 'no_authority'])
  assert.equal(w.fs.files.has(machineAt('lease.json')), false, 'the lease is given back')
  assert.ok(w.fs.files.has(machineAt('0.62.1', 'void-1')), 'its canary is voided')
  assert.equal(w.fs.files.has(machineAt('0.62.1', 'bad')), false, 'a command that never ran says nothing of the build')
})

test('update deadline: no record, no restart: a claim on the computer that cannot be written holds it, and takes the jobs record back', async () => {
  const w = neverIdle()
  const rename = w.fs.rename.bind(w.fs)
  ;(w.fs as any).rename = (from: string, to: string) => {
    if (to === idleRecordAt()) throw new Error('disk full')
    return rename(from, to)
  }
  await pastTheBound(w)
  assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'waiting_idle', 'record_failed']])
  assert.equal(kicks(w.rec), 0)
  assert.equal(w.fs.files.has(stoppedJobsAt()), false, 'no job said to have stopped by a restart that never ran')
  assert.equal(w.fs.files.has(machineAt('lease.json')), false, 'the lease is given back')
  assert.ok(w.fs.files.has(machineAt('0.62.1', 'void-1')), 'and the canary it took is voided: no agent here waits on a restart that never ran')
})

test('update deadline: a clone install has no way back the watcher can name, so it is never restarted at the deadline', async () => {
  const w = neverIdle()
  w.fs.writeFile(
    `${HOME}/.bgos-agent/912/launch.json`,
    JSON.stringify(buildLaunchRecipe({ assistantId: '912', cwd: AVA, argv: [], installMethod: 'clone', pluginRoot: OLD_ROOT, node: '/usr/local/bin/node', startedAt: 'x', pid: null })),
  )
  await pastTheBound(w)
  assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'waiting_idle', 'no_way_back']])
  assert.equal(kicks(w.rec), 0)
})

test('update deadline: the way back is the build the agent runs, from the recipe\'s folder or the one beside the staged build, and only a folder that holds that version', async () => {
  const KEPT = `${HOME}/kept/hoai-0.62.0`
  const recipeAt = (w: ReturnType<typeof neverIdle>, pluginRoot: string) =>
    w.fs.writeFile(`${HOME}/.bgos-agent/912/launch.json`, JSON.stringify(buildLaunchRecipe({ assistantId: '912', cwd: AVA, argv: [], installMethod: 'marketplace', pluginRoot, node: '/usr/local/bin/node', startedAt: 'x', pid: null })))
  const manifest = (w: ReturnType<typeof neverIdle>, root: string, version: string) => w.fs.writeFile(`${root}/.claude-plugin/plugin.json`, JSON.stringify({ name: 'hoai', version }))
  const cases: Array<[string, (w: ReturnType<typeof neverIdle>) => void]> = [
    // The folder holds another build now: a rollback onto it would not be the build the agent ran.
    ['the folder holds another version', (w) => manifest(w, OLD_ROOT, '0.61.9')],
    // The recipe names a folder gone since; the build beside the staged one is the agent's.
    ['only the build beside the staged one', (w) => recipeAt(w, '/opt/gone/hoai')],
    // The recipe's folder holds the build; nothing beside the staged one does.
    ['only the recipe folder', (w) => {
      w.fs.rm(`${OLD_ROOT}/.claude-plugin/plugin.json`)
      manifest(w, KEPT, '0.62.0')
      recipeAt(w, KEPT)
    }],
  ]
  const seen: Record<string, unknown> = {}
  for (const [label, arrange] of cases) {
    const w = neverIdle()
    arrange(w)
    await pastTheBound(w)
    const rows = rowsOf(await runKeepAliveSweep(w.ctx as any))
    seen[label] = [rows[0][2], JSON.parse(w.fs.files.get(idleRecordAt()) ?? 'null')?.fromRoot ?? null]
  }
  assert.deepEqual(seen, {
    'the folder holds another version': ['no_way_back', null],
    'only the build beside the staged one': ['update_deadline:service', OLD_ROOT],
    'only the recipe folder': ['update_deadline:service', KEPT],
  })
})

test('update deadline: the record names the session the restart resumes (its pin), as the idle update\'s own record does', async () => {
  const PINNED = '8c1f0000-0000-4000-8000-0000000e0912'
  const w = neverIdle()
  await pastTheBound(w)
  w.busy({ sessionId: PINNED })
  assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'restarted', 'update_deadline:service']])
  assert.equal(JSON.parse(w.fs.files.get(idleRecordAt()) ?? 'null')?.pin, PINNED)
})

test('update deadline (linux): a job in the unit\'s group outside claude\'s tree waits under the bound, and past it ends with the restart, recorded first', async () => {
  const busy = unitTable(true)
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }], { platform: 'linux', lastUpdated: new Date(T0).toISOString() })
  oldBuildOnDisk(fs)
  fs.writeFile(`/sys/fs/cgroup${CGROUP}/cgroup.procs`, busy.procs)
  const rec = recorder({ ps: busy.ps, systemctlShow: UNIT_SHOW })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  // Quiet for 20 minutes, no job under claude: only the stray in the group holds the restart.
  const quiet = () => fs.writeFile(agentStateAt(), stateBody('912', clock.now(), { lastActivityAt: new Date(clock.now() - 20 * MIN).toISOString(), openAsks: 0, autoUpdateEnabled: true }))
  quiet()
  const atRestart: Array<string | null> = []
  const exec = async (file: string, args: readonly string[], o: any) => {
    if (file === 'systemctl' && args.includes('restart')) atRestart.push(fs.files.get(stoppedJobsAt()) ?? null)
    return rec.exec(file, args, o)
  }
  const { ctx } = ctxFor(fs, rec, clock, { platform: 'linux', exec, tmuxPath: '/usr/bin/tmux' })
  assert.deepEqual(rowsOf(await runKeepAliveSweep(ctx as any)), [['912', 'waiting_idle', 'background_job']])
  clock.advance(6 * 60 * MIN + MIN)
  quiet()
  assert.deepEqual(rowsOf(await runKeepAliveSweep(ctx as any)), [['912', 'restarted', 'update_deadline:service']])
  assert.equal(atRestart.length, 1)
  assert.deepEqual(JSON.parse(atRestart[0] ?? 'null')?.jobs?.map((j: any) => j.command), ['python monitor.py'], 'the stray, written down before the restart')
})

test('update deadline (linux): with a job under claude as well, the stray in the unit\'s group is written down beside it', async () => {
  const table = unitTable(true)
  const ps = `${table.ps}\n${psLine(6000, 5912, DEADLINE_WRAP)}\n${psLine(6001, 6000, DEADLINE_CMD)}`
  const fs = machine([{ id: '912', cwd: AVA, service: 'canonical', state: {} }], { platform: 'linux', lastUpdated: new Date(T0).toISOString() })
  oldBuildOnDisk(fs)
  fs.writeFile(`/sys/fs/cgroup${CGROUP}/cgroup.procs`, `${table.procs}6000\n6001\n`)
  const rec = recorder({ ps, systemctlShow: UNIT_SHOW })
  const clock = fakeClock()
  answerProbes(fs, clock, ['912'])
  const busy = () => fs.writeFile(agentStateAt(), stateBody('912', clock.now(), { lastActivityAt: new Date(clock.now() - 5 * MIN).toISOString(), openAsks: 0, autoUpdateEnabled: true }))
  busy()
  const { ctx } = ctxFor(fs, rec, clock, { platform: 'linux', tmuxPath: '/usr/bin/tmux' })
  await runKeepAliveSweep(ctx as any)
  clock.advance(6 * 60 * MIN + MIN)
  busy()
  assert.deepEqual(rowsOf(await runKeepAliveSweep(ctx as any)), [['912', 'restarted', 'update_deadline:service']])
  const kept = JSON.parse(fs.files.get(stoppedJobsAt()) ?? 'null')?.jobs?.map((j: any) => j.command)
  assert.ok(kept?.includes(DEADLINE_CMD) && kept.includes('python monitor.py'), JSON.stringify(kept))
})

test('update deadline: a chatty agent with no job (busy minutes ago, never 10 quiet minutes) is restarted between turns once past the bound', async () => {
  const box: { w?: ReturnType<typeof neverIdle> } = {}
  const w = neverIdle({ exec: async (file, args, o) => (file === 'ps' ? { code: 0, stdout: IDLE_PS, stderr: '', error: null, timedOut: false } : box.w!.rec.exec(file, args, o)) })
  box.w = w
  assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'waiting_idle', 'recent_activity']])
  w.clock.advance(6 * 60 * MIN + MIN)
  w.busy()
  assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'restarted', 'update_deadline:service']])
  assert.deepEqual(JSON.parse(w.fs.files.get(stoppedJobsAt()) ?? 'null')?.jobs, [], 'no job to end, none recorded')
})

test('update deadline: a jobs record that cannot be written holds the restart: no job is ended unnamed, and the computer is not taken', async () => {
  const w = neverIdle()
  const write = w.fs.writeFile.bind(w.fs)
  ;(w.fs as any).writeFile = (path: string, text: string, opts?: any) => {
    if (path === stoppedJobsAt()) throw new Error('disk full')
    return write(path, text, opts)
  }
  await pastTheBound(w)
  assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'waiting_idle', 'jobs_unrecorded']])
  assert.equal(kicks(w.rec), 0)
  assert.equal(w.fs.files.has(idleRecordAt()), false)
  assert.equal(w.fs.files.has(machineAt('lease.json')), false)
})

test('update deadline: updates off in the watcher\'s own env, or a tmux that cannot say who is attached, or a person attached, each hold it', async () => {
  const cases: Array<[string, Record<string, unknown>, ((file: string, args: readonly string[]) => any) | null, string]> = [
    ['BGOS_AUTO_UPDATE=off', { env: { PATH: '/usr/bin', BGOS_AUTO_UPDATE: 'off' } }, null, 'updates_disabled'],
    ['tmux answers with an error', {}, (file) => (file === '/usr/bin/tmux' ? { code: 1, stdout: '', stderr: 'server exited unexpectedly', error: null, timedOut: false } : null), 'person_attached'],
    ['a person attached read write', {}, (file) => (file === '/usr/bin/tmux' ? { code: 0, stdout: '0\n', stderr: '', error: null, timedOut: false } : null), 'person_attached'],
  ]
  for (const [label, extra, answer, reason] of cases) {
    const box: { w?: ReturnType<typeof neverIdle> } = {}
    const w = neverIdle({ extra, exec: async (file, args, o) => answer?.(file, args) ?? box.w!.rec.exec(file, args, o) })
    box.w = w
    await pastTheBound(w)
    assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'waiting_idle', reason]], label)
    assert.equal(kicks(w.rec), 0, label)
  }
})

test('an idle update restart reads the session again after its last await: a turn or a thread that started meanwhile holds it', async () => {
  for (const [label, over, reason] of [
    ['a turn started', { turnInFlight: true }, 'turn_in_flight'],
    ['a thread turn started', { threadWork: 1 }, 'thread_work'],
  ] as const) {
    const box: { w?: ReturnType<typeof neverIdle> } = {}
    const w = neverIdle({ exec: async (file, args, o) => (file === 'ps' ? { code: 0, stdout: IDLE_PS, stderr: '', error: null, timedOut: false } : box.w!.rec.exec(file, args, o)) })
    box.w = w
    // Quiet for 20 minutes, no job: the plain idle update, nowhere near its deadline.
    w.busy({ lastActivityAt: new Date(w.clock.now() - 20 * MIN).toISOString() })
    const quiet = w.fs.files.get(agentStateAt())!
    const busyNow = stateBody('912', w.clock.now(), { lastActivityAt: new Date(w.clock.now() - 20 * MIN).toISOString(), openAsks: 0, autoUpdateEnabled: true, ...over })
    // The first read of the state is the sweep's; every read after it sees what started since.
    let reads = 0
    const read = w.fs.readFile.bind(w.fs)
    ;(w.fs as any).readFile = (path: string) => {
      if (path !== agentStateAt()) return read(path)
      reads += 1
      return reads === 1 ? quiet : busyNow
    }
    assert.deepEqual(rowsOf(await runKeepAliveSweep(w.ctx as any)), [['912', 'waiting_idle', reason]], label)
    assert.ok(reads >= 2, `${label}: read again (${reads})`)
    assert.equal(kicks(w.rec), 0, label)
  }
})
