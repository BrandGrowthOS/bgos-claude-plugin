/**
 * A fake computer for the owner's Restart (lib/watcher-core.mjs runOwnerRestartJob) under the start
 * record rule (RESTARTFIX5). One agent, 912, in ~/hoai-agents/ava, and everything a Restart can meet:
 * its launcher (which records its own start, as bin/hoai-core.mjs does), its claude and connector, a
 * service or a Windows task, the person's shell start file, the Helper's own environment.
 *
 * It models the PRIMITIVES and never the decisions. A start is whatever the Helper really asked this
 * computer for: the fake tmux, script and wscript take the very arguments and environment they were
 * given, a text handed to a shell meets the person's shell start file, a launcher that comes up records
 * the account of the environment it really got. So a test reads the outcome off the computer, never
 * off what the Helper says it did.
 *
 * Nothing real is run, read, started or signalled. Used by test/owner-restart-record.test.ts (the
 * scenarios of the review's findings) and test/owner-restart-sweep.test.ts (every combination).
 */

import './real-os-sentinel.ts'

import assert from 'node:assert/strict'

import { runWatcher } from '../../lib/watcher-core.mjs'
import { AGENT_TASK_LAUNCHER_FILE_NAME, agentServiceNamesFor, buildLaunchRecipe, serviceFilePath } from '../../lib/agent-inventory.mjs'
import { agentTaskSpec } from '../../lib/agent-task-win32.mjs'
import { bundleFingerprint } from '../../lib/watcher-bundle.mjs'
import { CHANNEL_CORE_FILES } from '../../lib/keepalive-plan.mjs'
import { accountsRoot } from '../../lib/helper-accounts.mjs'
import { supervisorFileBody } from '../../bin/hoai-core.mjs'
import { accountIdentityOf, buildStartRecord, fingerprintFiles, startedByOf } from '../../lib/start-record.mjs'
import { memoryFs, type MemoryFs } from './memory-fs.ts'
import { fakeAgentTasks } from './fake-agent-tasks.ts'
import { seatToken } from './claude-auth-status.ts'

// Not under /home: on a Mac that folder is an automount, and the home folder is looked up for real
// (lib/agent-inventory.mjs realHome), which there takes 12 ms a time. This one is nowhere, at once.
export const HOME = '/hoai-fake-home/person'
export const USER = 'person'
const TOKEN = 'bgp_' + 'S3cretPairingTokenValue0123456789'
export const CONFIG = `${HOME}/.claude`
export const ROOT = `${CONFIG}/plugins/cache/hoai/hoai/0.38.4`
export const OLD_ROOT = `${CONFIG}/plugins/cache/hoai/hoai/0.37.0`
export const T0 = Date.parse('2026-12-16T12:00:00.000Z')
const MIN = 60_000
const DAY = 24 * 60 * MIN
const MACHINE_ID = '0f3b3c1e-7d3a-4d0c-9a4c-1f2e3d4c5b6a'
const SID = '8c1f0000-0000-4000-8000-000000000001'
export const AVA = `${HOME}/hoai-agents/ava`
export const STATE_DIR = `${HOME}/.bgos-agent/912`
const PLUGIN_STATE = `${HOME}/.bgos-plugin-state/912`
const KEEPALIVE_STATE = `${HOME}/.bgos-agent/watcher/keepalive-state.json`
export const START_RECORD = `${STATE_DIR}/start-record.json`
const MARKER = `${STATE_DIR}/restart-requested.json`
const SUPERVISOR = `${STATE_DIR}/supervisor.json`

/** The accounts of this computer. The keys are fixture text; no real key is named. */
export const OWN_DIR = '/accounts/own'
export const AGENT_KEY = 'sk-ant-key-of-the-agent-0123456789'
export const OTHER_DIR = '/accounts/B'
export const OTHER_KEY = 'sk-ant-key-of-B-9876543210'
export const HELPER_KEY = 'sk-ant-key-of-the-helper-5555555555'
export const SERVICE_DIR = '/accounts/A'
export const SAVED_LOGIN_DIR = `${accountsRoot(HOME)}/seat-b`
const AGENT_PATH = '/agent/bin:/usr/bin'
const NODE = '/usr/bin/node'
const CLAUDE = '/agent/bin/claude'
const SECRETS = [AGENT_KEY, OTHER_KEY, HELPER_KEY, TOKEN, 'agent-secret-912']

export type WorldOptions = {
  /** What there is of the agent's own record of its start: its launcher's own, none (an older hoai
   *  runs it), one of an earlier start (an older hoai started it since), or a file that cannot be read. */
  record?: 'own' | 'none' | 'older' | 'unreadable'
  /** What runs: its launcher with its claude, only its claude (the launcher is gone), or nothing. */
  runs?: 'launcher' | 'claude' | 'nothing'
  /** Its launcher and a restart request: it acts on it, it does not (past its three an hour) but still
   *  looks after its claude, or it does nothing at all any more. */
  launcher?: 'acts' | 'capped' | 'hung'
  /** `hoai --keep-alive`: it starts its claude again whenever that ends. Without, it ends with it. */
  keepAlive?: boolean
  /** Its launcher runs an older plugin than the one on disk, and brings that one back. */
  oldPlugin?: boolean
  /** The connector of the session that runs now answers the Helper's question. */
  answers?: boolean
  /** The account the agent was started as: its own Claude folder, that and an API key, or neither. */
  account?: 'folder' | 'key' | 'default'
  /** The Helper's own environment: none of the agent's, the agent's key too, or a key of its own. */
  helper?: 'plain' | 'holds' | 'other'
  /** Its claude runs in a saved login the owner chose, while its launcher keeps the agent's own account. */
  savedLogin?: boolean
  /** The person's shell start file (~/.zshenv) sets another account. `shell` is their login shell. */
  zshenv?: boolean
  shell?: 'zsh' | 'bash'
  /** Its environment holds texts that the list `ps -E` prints cannot be cut up right. */
  noisyEnv?: boolean
  /** Its service (a launchd job; with `windows` its task): it made this start, it waits behind a start
   *  made by hand, or only its file is left (`hoai-agent stop`). */
  service?: 'none' | 'made' | 'waiting' | 'unloaded'
  /** The account its service starts it as. */
  serviceAccount?: 'same' | 'other'
  /** Asked to start the agent, its service does, accepts and brings nothing up, refuses, or never answers.
   *  `late`: it starts the agent, which answers only 40 s after that. `crashes`: what it brings up has
   *  gone again 30 s later. `miscounts`: it starts the agent, and the command that asked still reports a
   *  failure. */
  serviceStart?: 'ok' | 'idle' | 'refuses' | 'hangs' | 'late' | 'crashes' | 'miscounts'
  /** How long its service takes to end the session it runs, when asked to restart it (1 s). */
  stopMs?: number
  /** Once the old session has ended, another program holds the number of its connector or launcher. */
  reused?: 'daemon' | 'launcher'
  /** Busy by every signal: a turn in flight, a reply owed, activity a minute ago, a job under its claude. */
  busy?: boolean
  /** Its connector outlives its claude (left under the computer's first process), keeps publishing, and
   *  does not end for a signal. */
  daemonOutlives?: boolean
  /** Once its claude has ended, the list of this computer's processes cannot be read any more. */
  listFailsAfterEnd?: boolean
  /** What its service starts from was rewritten after the start it made. */
  serviceChanged?: boolean
  windows?: boolean
  platform?: 'linux' | 'darwin'
  /** What a start would need and is not there any more. `pin`: its folder now belongs to another agent.
   *  `node`: the file is there and does not start. */
  gone?: 'folder' | 'pin' | 'claude' | 'node' | 'plugin'
  /** This computer takes 10 s to list its processes and 19 s to read a service back. */
  slow?: boolean
  /** Its launcher never ends. */
  stuck?: boolean
  /** A start by the Helper brings the agent up; false: nothing comes of it. */
  comesBack?: boolean
  /** The program that would start it cannot be run. */
  spawnFails?: boolean
  /** No tmux on this computer: `script` is what starts it hidden. */
  noTmux?: boolean
  /** From now on no launcher can write its start record (a full disk). */
  recordFails?: boolean
  /** A tmux that runs even separate words through the person's shell: what rule 4 is there to catch. */
  tmuxRunsShell?: boolean
}

type Proc = { ppid: number; cmd: string; at: number; env: Record<string, string>; cwd: string }
type Launcher = { root: string; version: string; env: Record<string, string>; keepAlive: boolean; writes: boolean; mode: 'acts' | 'capped' | 'hung'; answers: boolean; cwd: string; node: string }

function fakeClock(start = T0) {
  let nowMs = start
  const hooks: Array<(ms: number, nowMs: number) => void> = []
  return {
    now: () => nowMs,
    sleep: async (ms: number) => {
      nowMs += ms
      for (const hook of hooks) hook(ms, nowMs)
    },
    onSleep: (hook: (ms: number, nowMs: number) => void) => hooks.push(hook),
    advance: (ms: number) => {
      nowMs += ms
    },
  }
}

function fakeBackend(rpcId: string) {
  const calls: Array<{ method: string; path: string; body: any }> = []
  let served = false
  const respond = (status: number, json: any) => ({ ok: status < 400, status, text: async () => JSON.stringify(json) })
  const job = { rpcId, op: 'restart_agent', intent: 'restart_agent', machineId: MACHINE_ID, requestedBy: 'owner', targets: [{ pairingId: 3, assistantId: 912 }] }
  const fetch = async (url: string, init: any) => {
    const u = new URL(url)
    const path = u.pathname + u.search
    calls.push({ method: init?.method ?? 'GET', path, body: init?.body ? JSON.parse(init.body) : undefined })
    if (path.includes('/machine-rpc/pending')) {
      if (served) return respond(200, { frames: [] })
      served = true
      return respond(200, { frames: [{ rpcId, op: 'restart_agent' }] })
    }
    const m = /\/machine-rpc\/([^/]+)$/.exec(u.pathname)
    if (m && init?.method === 'GET') return respond(200, decodeURIComponent(m[1]!) === rpcId ? job : {})
    return respond(200, {})
  }
  const progress = () => calls.filter((c) => c.path.endsWith(`/machine-rpc/${rpcId}/progress`)).map((c) => c.body)
  return { calls, fetch, progress }
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const two = (n: number) => String(n).padStart(2, '0')
/** `ps -o lstart=` of that instant, local time, to the second. */
function lstart(ms: number) {
  const d = new Date(ms)
  return `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())} ${d.getFullYear()}`
}
/** `ps -o etime=` of a process that has run that long. */
function etime(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 86_400)}-${two(Math.floor(s / 3600) % 24)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`
}
const psLine = (pid: number, ppid: number, cmd: string, start: string) => ` ${pid} ${ppid} 501 ${start} ${cmd}`
const iso = (ms: number) => new Date(ms).toISOString()

/** The words of a text a POSIX shell is given, for the plain single quoted words the Helper writes. */
function shellWords(text: string): string[] {
  const words: string[] = []
  for (const m of text.matchAll(/'((?:[^']|'\\'')*)'|(\S+)/g)) words.push(m[1] !== undefined ? m[1].replace(/'\\''/g, "'") : m[2]!)
  return words
}

export function restartWorld(opts: WorldOptions = {}) {
  const o = {
    record: 'own', runs: 'launcher', launcher: 'acts', keepAlive: true, answers: true, account: 'folder', helper: 'plain',
    service: 'none', serviceAccount: 'same', serviceStart: 'ok', comesBack: true, shell: 'zsh', ...opts,
  } as Required<Pick<WorldOptions, 'record' | 'runs' | 'launcher' | 'keepAlive' | 'answers' | 'account' | 'helper' | 'service' | 'serviceAccount' | 'serviceStart' | 'comesBack' | 'shell'>> & WorldOptions
  const windows = o.windows === true
  const platform = windows ? 'win32' : (o.platform ?? (o.service !== 'none' ? 'darwin' : 'linux'))
  const clock = fakeClock()
  const names = agentServiceNamesFor('912', HOME, platform)!.current

  // -- the accounts ---------------------------------------------------------------------------------
  const ownAccount: Record<string, string> = o.account === 'default' ? {} : o.account === 'key' ? { CLAUDE_CONFIG_DIR: OWN_DIR, ANTHROPIC_API_KEY: AGENT_KEY } : { CLAUDE_CONFIG_DIR: OWN_DIR }
  const shellPath = o.shell === 'bash' ? '/bin/bash' : '/bin/zsh'
  const agentEnv: Record<string, string> = {
    HOME, USER, PATH: AGENT_PATH, SHELL: shellPath, ...ownAccount,
    ...(o.noisyEnv ? { GREETING: `cd /x && ANTHROPIC_API_KEY=${OTHER_KEY} claude` } : {}),
  }
  const helperEnv: Record<string, string> = {
    // Its saved logins watcher is another packet, and waits in real time at every heartbeat: off here.
    USER, HOME, PATH: '/usr/bin:/bin', LOGNAME: USER, HOAI_HELPER_ACCOUNTS: 'false',
    ...(o.helper === 'holds' && ownAccount.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: AGENT_KEY } : {}),
    ...(o.helper === 'other' ? { ANTHROPIC_API_KEY: HELPER_KEY } : {}),
  }
  const serviceBase: Record<string, string> = { HOME, USER, PATH: AGENT_PATH, HOAI_SUPERVISED: '1', HOAI_SUPERVISED_ASSISTANT_ID: '912' }
  /** What its service starts it with from now on. */
  const serviceEnv: Record<string, string> = { ...serviceBase, ...(o.serviceAccount === 'other' ? { CLAUDE_CONFIG_DIR: SERVICE_DIR } : ownAccount) }
  /** What a launcher gives its claude: the saved login the owner chose, in place of its own account. */
  const sessionEnvOf = (env: Record<string, string>) => {
    if (!o.savedLogin) return env
    const next = { ...env }
    for (const name of Object.keys(next)) if (/^(ANTHROPIC_|CLAUDE_CODE_OAUTH|CLAUDE_CODE_USE_|CLAUDE_CODE_GATEWAY)/.test(name)) delete next[name]
    return { ...next, CLAUDE_CONFIG_DIR: SAVED_LOGIN_DIR }
  }

  // -- the disk -------------------------------------------------------------------------------------
  const fs: MemoryFs = memoryFs(
    {
      [`${HOME}/.bgos-agent/watcher/credentials.json`]: JSON.stringify({ pairingId: 77, token: TOKEN, backendUrl: 'https://api.example.test', machineId: MACHINE_ID }),
      [`${HOME}/.bgos-agent/credentials-912.json`]: JSON.stringify({ pairingToken: 'agent-secret-912', backendUrl: 'x' }),
      [`${STATE_DIR}/session-id`]: `${SID}\n`,
      [`${AVA}/.bgos-agent-id`]: '912\n',
      ...Object.fromEntries([ROOT, OLD_ROOT].flatMap((root) => CHANNEL_CORE_FILES.map((rel) => [`${root}/${rel}`, rel.endsWith('.json') ? '{"name":"hoai"}' : '// x\n']))),
      '/usr/local/bin/node': 'x',
      [NODE]: 'x',
      [CLAUDE]: 'x',
      [`${CONFIG}/plugins/installed_plugins.json`]: JSON.stringify({ version: 2, plugins: { 'hoai@hoai': [{ scope: 'user', version: '0.38.4', installPath: ROOT }] } }),
    },
    [AVA],
  )
  fs.writeFile(`${HOME}/.bgos-agent/watcher/manifest.json`, JSON.stringify({ version: '0.38.4', fingerprint: bundleFingerprint(ROOT, fs), installedAt: 'x', pluginRoot: ROOT, files: [] }))
  /** What the service or task starts from, as the launcher fingerprints it (bin/hoai-core.mjs). */
  const serviceFiles = [
    `${STATE_DIR}/run.sh`,
    `${STATE_DIR}/${AGENT_TASK_LAUNCHER_FILE_NAME}`,
    serviceFilePath(platform, HOME, '912', names.homeId),
    serviceFilePath(platform, HOME, '912', ''),
  ].filter((path, i, all) => path && all.indexOf(path) === i) as string[]
  const tasks = fakeAgentTasks({ fs, fail: o.serviceStart === 'refuses' ? [{ match: 'schtasks.exe /Run', stderr: 'ERROR: Access is denied.' }] : [] })
  if (o.service !== 'none' && !windows) {
    fs.writeFile(`${STATE_DIR}/run.sh`, `#!/usr/bin/env bash\nsd=${STATE_DIR}\nid=912\nnode_bin=${NODE}\ntopology=marketplace\nplugin_key=hoai@hoai\nclone_root=''\nsock=x\n`)
    fs.writeFile(`${STATE_DIR}/supervisor-generation`, '2\n')
    fs.writeFile(serviceFilePath(platform, HOME, '912', names.homeId)!, '<plist/>')
  }
  if (o.service !== 'none' && windows) {
    const vbs = `${STATE_DIR}/${AGENT_TASK_LAUNCHER_FILE_NAME}`
    fs.writeFile(vbs, agentTaskSpec({ assistantId: '912', home: HOME, nodePath: NODE, pluginRoot: ROOT, cwd: AVA }).files.find((f) => f.path.endsWith(AGENT_TASK_LAUNCHER_FILE_NAME))!.content)
    if (o.service !== 'unloaded') tasks.seed.task(names.taskName, vbs, { description: `HOAI agent 912, installed from home=${HOME}` })
  }

  // -- the processes --------------------------------------------------------------------------------
  const procs = new Map<number, Proc>()
  const launchers = new Map<number, Launcher>()
  let next = 7000
  let canRecord = true
  let daemon = null as { pid: number; claudePid: number; version: string; answers: boolean } | null
  /** Where a launcher finds claude: by name, in its own PATH (bin/hoai-core.mjs resolveClaudePath). */
  const claudeFor = (env: Record<string, string>) => String(env.PATH ?? '').split(':').map((dir) => `${dir}/claude`).find((path) => fs.exists(path)) ?? null
  const startSession = (launcherPid: number, at: number) => {
    const l = launchers.get(launcherPid)!
    const sessionEnv = sessionEnvOf(l.env)
    // The launcher notes its launch record, and its own start, before it starts its claude.
    fs.writeFile(`${STATE_DIR}/launch.json`, JSON.stringify(buildLaunchRecipe({
      assistantId: '912', cwd: l.cwd, argv: l.keepAlive ? ['--keep-alive'] : [], installMethod: 'marketplace', pluginRoot: l.root, node: l.node,
      startedAt: iso(at), pid: launcherPid, ...(sessionEnv.CLAUDE_CONFIG_DIR ? { claudeConfigDir: sessionEnv.CLAUDE_CONFIG_DIR } : {}),
    })))
    const claudePath = claudeFor(l.env)
    const record = () =>
      buildStartRecord({
        assistantId: '912', pid: launcherPid, childPid: claudePath ? next : null, writtenAt: iso(at),
        argv: [l.node, `${l.root}/bin/hoai-core.mjs`, ...(l.keepAlive ? ['--keep-alive'] : [])], again: l.keepAlive ? ['--keep-alive'] : [],
        cwd: l.cwd, node: l.node, claude: claudePath, path: l.env.PATH, home: HOME, supervised: l.env.HOAI_SUPERVISED === '1',
        startedBy: startedByOf(l.env), serviceFiles: fingerprintFiles(serviceFiles, fs.readFile), ownEnv: l.env, sessionEnv,
      })
    if (l.writes && canRecord) fs.writeFile(START_RECORD, `${JSON.stringify(record(), null, 2)}\n`)
    if (!claudePath) {
      // No claude to start: the launcher ends, as the real one does.
      procs.delete(launcherPid)
      fs.rm(SUPERVISOR)
      return
    }
    const claude = next++
    const server = next++
    procs.set(claude, { ppid: launcherPid, cmd: `claude --resume ${SID}`, at, env: sessionEnv, cwd: l.cwd })
    procs.set(server, { ppid: claude, cmd: `node ${l.root}/server.ts`, at, env: sessionEnv, cwd: l.cwd })
    daemon = { pid: server, claudePid: claude, version: l.version, answers: l.answers }
  }
  const launch = (p: Partial<Launcher> & { env: Record<string, string>; at: number; pid?: number }) => {
    const pid = p.pid ?? next++
    const l: Launcher = {
      root: p.root ?? ROOT, version: (p.root ?? ROOT) === OLD_ROOT ? '0.37.0' : '0.38.4', env: p.env, keepAlive: p.keepAlive ?? true,
      writes: p.writes ?? true, mode: p.mode ?? 'acts', answers: p.answers ?? true, cwd: p.cwd ?? AVA, node: p.node ?? NODE,
    }
    procs.set(pid, { ppid: 1, cmd: `node ${l.root}/bin/hoai-core.mjs${l.keepAlive ? ' --keep-alive' : ''}`, at: p.at, env: l.env, cwd: l.cwd })
    launchers.set(pid, l)
    const body = supervisorFileBody(pid, iso(p.at + 1_000))
    fs.writeFile(SUPERVISOR, l.env.HOAI_SUPERVISED === '1' && l.env.HOAI_STARTED_FROM_RECORD !== '1' ? JSON.stringify({ ...JSON.parse(body), supervised: true }) : body)
    fs.rm(MARKER)
    startSession(pid, p.at)
    return pid
  }
  const endTree = (pid: number) => {
    for (const [child, p] of [...procs]) if (p.ppid === pid) endTree(child)
    procs.delete(pid)
  }
  const launcherRuns = () => [...launchers.keys()].some((pid) => procs.has(pid))

  // -- how the agent came to run as it does now -----------------------------------------------------
  const madeByService = o.service === 'made'
  const firstEnv = madeByService ? { ...serviceBase, ...ownAccount } : agentEnv
  if (o.record === 'older') {
    // A hoai that records its start ran it three days ago; an older one, which records nothing, since.
    launch({ env: firstEnv, at: T0 - 3 * DAY, pid: 3131, keepAlive: o.keepAlive })
    endTree(3131)
    launchers.delete(3131)
  }
  launch({
    root: o.oldPlugin ? OLD_ROOT : ROOT, env: firstEnv, at: T0 - DAY, pid: 4242, keepAlive: o.keepAlive, mode: o.launcher,
    writes: o.record === 'own' || o.record === 'unreadable', answers: o.answers,
  })
  if (o.record === 'unreadable') fs.writeFile(START_RECORD, '{"schemaVersion":1,"assistantId":"912","pid":')
  // The service's files may have been rewritten since: it is then no longer what made this start.
  if (o.serviceChanged && !windows) fs.writeFile(`${STATE_DIR}/run.sh`, `${fs.readFile(`${STATE_DIR}/run.sh`)}# reinstalled\n`)
  if (o.serviceChanged && windows) fs.writeFile(`${STATE_DIR}/${AGENT_TASK_LAUNCHER_FILE_NAME}`, `${fs.readFile(`${STATE_DIR}/${AGENT_TASK_LAUNCHER_FILE_NAME}`)}' reinstalled\r\n`)
  if (o.runs === 'claude') {
    // Its launcher is gone and its claude runs on, under the computer's first process.
    procs.delete(4242)
    for (const p of procs.values()) if (p.ppid === 4242) p.ppid = 1
  }
  if (o.runs === 'nothing') endTree(4242)
  if (o.busy && daemon) procs.set(next++, { ppid: daemon.claudePid, cmd: `/bin/zsh -c source ${HOME}/.claude/shell-snapshots/snapshot-zsh-1.sh && eval 'npm run dev'`, at: T0 - MIN, env: {}, cwd: AVA })
  // What a start would need and is not there any more.
  if (o.gone === 'folder') fs.rm(AVA)
  if (o.gone === 'pin') fs.writeFile(`${AVA}/.bgos-agent-id`, '913\n')
  if (o.gone === 'claude') fs.rm(CLAUDE)
  if (o.gone === 'plugin') for (const path of [...fs.files.keys()].filter((p) => p.startsWith(`${ROOT}/`) || p.startsWith(`${OLD_ROOT}/`))) fs.rm(path)
  const nodeRuns = (path: string) => fs.exists(path) && o.gone !== 'node'
  if (o.recordFails) canRecord = false

  const before = {
    pids: [...procs.keys()].sort(),
    record: fs.readFile(START_RECORD),
    own: accountIdentityOf(firstEnv),
    session: accountIdentityOf(sessionEnvOf(firstEnv)),
  }

  // -- the connector publishes its state and answers the Helper's question --------------------------
  const publish = () => {
    if (!daemon || !procs.has(daemon.pid)) return
    fs.writeFile(`${PLUGIN_STATE}/agent-state.json`, JSON.stringify({
      schemaVersion: 1, assistantId: '912', pid: daemon.pid, claudePid: daemon.claudePid, runningVersion: daemon.version, pendingRestartVersion: null,
      turnInFlight: o.busy === true, pendingMessages: o.busy ? 1 : 0, pendingPermissions: 0, activeOperations: 0, lastActivityAt: iso(T0 - (o.busy ? 1 : 20) * MIN), sessionId: SID,
      updatedAt: iso(clock.now()), turnSignal: 'hooks',
    }))
    if (!daemon.answers || !fs.files.has(`${STATE_DIR}/probe-requested.json`)) return
    fs.rm(`${STATE_DIR}/probe-requested.json`)
    const at = iso(clock.now())
    fs.writeFile(`${PLUGIN_STATE}/channel-live.json`, JSON.stringify({ firstLiveAt: at, lastLiveAt: at, bootedAt: iso(procs.get(daemon.pid)!.at) }))
  }
  // A launcher that acts on a restart request ends its claude and starts it again, recording that start.
  clock.onSleep(() => {
    for (const [pid, l] of launchers) {
      if (!procs.has(pid) || l.mode !== 'acts' || !fs.files.has(MARKER)) continue
      fs.rm(MARKER)
      for (const [child, p] of [...procs]) if (p.ppid === pid) endTree(child)
      startSession(pid, clock.now())
    }
  })
  publish()
  clock.onSleep(publish)

  // -- its service or task --------------------------------------------------------------------------
  const serviceCalls: string[] = []
  let serviceStarted = 0
  // A launchd job that waits behind a start made by hand wants to start the agent from the outset; one
  // that was asked to start it wants to from then on. Its run.sh waits for a session that still runs.
  let serviceWants = o.service === 'waiting' && !windows
  /** A launcher comes up only where it can: its folder is there and its own, its node starts, its file is on disk. */
  const canComeUp = (cwd: string, node: string, core: string) => fs.exists(cwd) && (fs.readFile(`${cwd}/.bgos-agent-id`) ?? '912').trim() === '912' && nodeRuns(node) && fs.exists(core)
  const startedByService = () => {
    serviceStarted += 1
    if (o.serviceStart === 'idle' || !canComeUp(AVA, NODE, `${ROOT}/bin/hoai-core.mjs`)) return
    const at = clock.now()
    const slow = o.serviceStart === 'late' || o.serviceStart === 'crashes'
    const pid = launch({ env: serviceEnv, at: at + 1_000, keepAlive: false, answers: !slow })
    if (!slow) return
    let over = false
    clock.onSleep((_ms, nowMs) => {
      if (over) return
      if (o.serviceStart === 'late' && nowMs >= at + 40_000) {
        over = true
        launchers.get(pid)!.answers = true
        if (daemon) daemon.answers = true
      }
      if (o.serviceStart === 'crashes' && nowMs >= at + 30_000) {
        over = true
        endTree(pid)
        fs.rm(SUPERVISOR)
      }
    })
  }
  const serviceNotices = () => {
    if (!serviceWants || launcherRuns() || [...procs.values()].some((p) => p.cmd.startsWith('claude'))) return
    serviceWants = false
    startedByService()
  }
  const answer = (code: number | null, stdout = '', stderr = '') => ({ code, stdout, stderr, error: null, timedOut: false })
  const launchctl = (args: string[], timeoutMs = 0) => {
    if (o.service === 'unloaded') return answer(113, '', 'Could not find service in domain for user gui: 501')
    if (args[0] === 'print') {
      return answer(0, `x = {\n\tpath = ${HOME}/Library/LaunchAgents/${names.launchdLabel}.plist\n\targuments = {\n\t\t/bin/bash\n\t\t${STATE_DIR}/run.sh\n\t}\n\tenvironment = {\n\t\tHOME => ${HOME}\n\t}\n}\n`)
    }
    if (o.serviceStart === 'refuses') return answer(37, '', 'Operation already in progress')
    if (o.serviceStart === 'hangs') {
      clock.advance(timeoutMs)
      return { ...answer(null), timedOut: true }
    }
    // kickstart -k: what the service runs is ended first, then started again.
    for (const pid of [...launchers.keys()]) {
      if (!procs.has(pid) || launchers.get(pid)!.env.HOAI_SUPERVISED !== '1') continue
      const stopMs = o.stopMs ?? 1_000
      if (timeoutMs > 0 && stopMs > timeoutMs) {
        // Still stopping when the Helper stops waiting for the command.
        clock.advance(timeoutMs)
        return { ...answer(null), timedOut: true }
      }
      clock.advance(stopMs)
      endTree(pid)
      fs.rm(SUPERVISOR)
    }
    serviceWants = true
    serviceNotices()
    return answer(o.serviceStart === 'miscounts' ? 1 : 0)
  }
  const winRows = (pids?: number[]) =>
    JSON.stringify([...(pids ? [] : [[4, { ppid: 0, cmd: 'System', at: 0 }] as const]), ...procs].filter(([pid]) => !pids || pids.includes(pid)).map(([pid, p]) => ({ ProcessId: pid, ParentProcessId: p.ppid, CreationDate: p.at, StartedAtMs: p.at, CommandLine: p.cmd })))

  // -- what the Helper may do to this computer ------------------------------------------------------
  const kills: Array<[number, string]> = []
  const spawns: Array<{ file: string; args: string[]; env: Record<string, string>; throughShell: boolean }> = []
  const ran: string[] = []
  const envReads: string[] = []
  const logs: string[] = []
  let markers = 0
  const markerBodies: string[] = []
  let planned = 0
  let listFails = false
  let spawnedAtMs = Infinity
  const backend = fakeBackend('rst-1')
  /** A start the Helper made: the words it gave, and whether a shell of the person's ran them. */
  const started = (file: string, args: readonly string[], env: Record<string, string>, dir: string | undefined) => {
    const base = file.slice(file.lastIndexOf('/') + 1)
    let words: string[] = []
    let cwd = dir ?? AVA
    let throughShell = false
    if (base === 'tmux') {
      const at = args.indexOf('-c')
      cwd = args[at + 1]!
      const rest = args.slice(at + 2)
      // tmux runs one text through the person's shell, and several words as they are.
      words = rest.length === 1 ? shellWords(rest[0]!) : [...rest]
      throughShell = rest.length === 1 || o.tmuxRunsShell === true
    } else if (base === 'script' && args[0] === '-qc') {
      // util-linux script hands its text to $SHELL.
      throughShell = env.SHELL !== '/bin/sh'
      const text = args[1]!
      const shell = /SHELL='([^']*)'; export SHELL/.exec(text)?.[1]
      env = { ...env }
      if (shell) env.SHELL = shell
      else if (/^unset SHELL;/.test(text)) delete env.SHELL
      words = shellWords(text.slice(text.indexOf('exec ') >= 0 ? text.indexOf('exec ') + 5 : 0))
    } else if (base === 'script') {
      words = args.slice(2)
    } else if (base === 'wscript.exe') {
      const vbs = fs.readFile(args[1]!) ?? ''
      const line = vbs.split(/\r?\n/).find((l) => l.startsWith('shell.Run ')) ?? ''
      words = [...line.matchAll(/""([^"]+)""/g)].map((m) => m[1]!)
      env = { ...env, HOAI_SUPERVISED: '1', HOAI_SUPERVISED_ASSISTANT_ID: '912' }
    }
    // zsh reads ~/.zshenv for every start, a text included; bash reads nothing for a text.
    if (throughShell && o.zshenv && o.shell === 'zsh') env = { ...env, CLAUDE_CONFIG_DIR: OTHER_DIR, ANTHROPIC_API_KEY: OTHER_KEY }
    return { words, cwd, env, throughShell }
  }
  const deps = {
    home: HOME,
    env: helperEnv,
    platform,
    fetch: backend.fetch as any,
    fs: {
      ...fs,
      writeFile: (path: string, text: string, wo?: { mode?: number }) => {
        if (path === MARKER) markers += 1
        if (path === MARKER) markerBodies.push(text)
        fs.writeFile(path, text, wo)
      },
      rename: (from: string, to: string) => {
        if (to === MARKER) markers += 1
        if (to === MARKER) markerBodies.push(fs.readFile(from) ?? '')
        fs.rename(from, to)
      },
      readFile: (path: string) => {
        if (/^\/proc\/\d+\/environ$/.test(path)) {
          envReads.push(path)
          const p = procs.get(Number(path.split('/')[2]))
          return p ? Object.entries(p.env).map(([k, v]) => `${k}=${v}`).join('\0') : null
        }
        return fs.readFile(path)
      },
    },
    exec: async (file: string, args: string[], eo?: { timeoutMs?: number }) => {
      if (o.slow) clock.advance(file === 'ps' ? 10_000 : args[0] === 'print' ? 19_000 : 0)
      if (file === 'ps' && listFails) return answer(1, '', 'ps: busy')
      if (file === 'ps') return answer(0,`${[psLine(1, 0, '/sbin/init', lstart(0)), ...[...procs].map(([pid, p]) => psLine(pid, p.ppid, p.cmd || '?', lstart(p.at)))].join('\n')}\n`)
      if (file === 'powershell.exe' && args.includes('-Command')) return answer(0, winRows())
      ran.push(`${file} ${args.join(' ')}`)
      if (args[0] === '--version') {
        if (/node$/.test(file)) return nodeRuns(file) ? answer(0, 'v22.12.0\n') : answer(fs.exists(file) ? 134 : null, '', 'dyld: Library not loaded')
        return fs.exists(file) ? answer(0, '2.1.330 (Claude Code)\n') : { ...answer(null), error: 'spawn ENOENT' }
      }
      serviceCalls.push(`${file} ${args.join(' ')}`)
      if (file === 'launchctl') return o.service === 'none' ? answer(113, '', 'Could not find service') : launchctl(args, eo?.timeoutMs)
      if (!windows) return answer(1)
      const out = await tasks.exec(file, args)
      if (file === 'schtasks.exe' && out.code === 0) startedByService()
      return out
    },
    execSync: (file: string, args: string[]) => {
      // A program whose command line cannot be read is not listed by name.
      const seen = [...procs].filter(([, p]) => p.cmd).map(([pid]) => pid)
      if (file === 'powershell.exe') return { code: 0, stdout: winRows([...args.at(-1)!.matchAll(/ProcessId=(\d+)/g)].map((m) => Number(m[1])).filter((pid) => seen.includes(pid))) }
      if (file !== 'ps' || !args.includes('-p')) return { code: 1, stdout: '' }
      const asked = args.at(-1)!.split(',').map(Number).filter((pid) => seen.includes(pid))
      // `ps -E -o command=`: the command, and behind it the environment as one text.
      if (args.includes('command=')) {
        const p = procs.get(asked[0] ?? -1)
        if (!p) return { code: 1, stdout: '' }
        if (!args.includes('-E')) return { code: 0, stdout: `${p.cmd}\n` }
        envReads.push(`ps -E ${asked[0]}`)
        return { code: 0, stdout: `${p.cmd} ${Object.entries(p.env).map(([k, v]) => `${k}=${v}`).join(' ')}\n` }
      }
      return { code: asked.length ? 0 : 1, stdout: asked.map((pid) => ` ${pid} ${etime(clock.now() - procs.get(pid)!.at)} ${procs.get(pid)!.cmd}`).join('\n') }
    },
    spawnDetached: (file: string, args: readonly string[], so: { env?: Record<string, string>; cwd?: string } = {}) => {
      const s = started(file, args, { ...(so.env ?? {}) }, so.cwd)
      spawns.push({ file, args: [...args], env: { ...(so.env ?? {}) }, throughShell: s.throughShell })
      spawnedAtMs = clock.now()
      if (o.spawnFails) throw new Error(`spawn ${file} EAGAIN`)
      const [node, core, ...rest] = s.words
      // Whatever was asked for is what this computer does: a node that does not start, a launcher file
      // that is not there or a folder that is gone bring nothing up.
      const comes = o.comesBack && node !== undefined && core !== undefined && canComeUp(s.cwd, node, core) && !launcherRuns()
      if (comes) launch({ root: core!.replace(/\/bin\/hoai-core\.mjs$/, ''), env: s.env, at: clock.now() + 1_000, keepAlive: rest.includes('--keep-alive'), cwd: s.cwd, node })
      return { pid: 4343, exited: Promise.resolve(0) }
    },
    now: clock.now,
    sleep: clock.sleep,
    once: true,
    nodePath: '/usr/local/bin/node',
    uid: 501,
    username: USER,
    pidAlive: (pid: number) => procs.has(pid),
    kill: (pid: number, signal: string) => {
      kills.push([pid, signal])
      if (o.reused && daemon && pid === daemon.pid && signal === 'SIGTERM' && !launcherRuns()) {
        // The connector ends, and another program gets a number of the old session. It names no
        // launcher and its command line cannot be read.
        const number = o.reused === 'daemon' ? pid : 4242
        daemon = null
        procs.delete(pid)
        launchers.delete(number)
        procs.set(number, { ppid: 1, cmd: '', at: clock.now(), env: {}, cwd: '/' })
        return
      }
      const p = procs.get(pid)
      if (!p || signal === 'SIGCONT') return
      if (o.daemonOutlives && daemon && pid === daemon.pid) return
      if (launchers.has(pid)) {
        if (o.stuck) return
        endTree(pid)
        serviceNotices()
        return
      }
      const parent = p.ppid
      const claude = p.cmd.startsWith('claude')
      if (claude && o.daemonOutlives) {
        for (const child of procs.values()) if (child.ppid === pid) child.ppid = 1
        procs.delete(pid)
      } else endTree(pid)
      if (claude && o.listFailsAfterEnd) listFails = true
      const l = launchers.get(parent)
      if (!p.cmd.startsWith('claude') || !l || !procs.has(parent)) return serviceNotices()
      if (l.mode === 'hung') return
      const asked = l.mode === 'acts' && fs.files.has(MARKER)
      if (l.keepAlive || asked) {
        if (asked) fs.rm(MARKER)
        startSession(parent, clock.now())
        return
      }
      // A hoai typed by hand ends with its claude.
      procs.delete(parent)
      fs.rm(MARKER)
      serviceNotices()
    },
    hasTmux: !o.noTmux,
    hasScript: true,
    echo: (line: string) => logs.push(line),
    modules: {
      planMachine: () => {
        planned += 1
        return { verdict: 'nothing_to_do', targetVersion: null, steps: [] }
      },
      executePlan: async () => {
        throw new Error('executePlan must not run in this test')
      },
      observeMarketplaceInstall: async () => ({
        marketplaceRegistered: true,
        marketplaceInstallLocation: null,
        marketplaceLatest: { version: '0.38.4', ref: 'v0.38.4' },
        installed: { present: true, version: '0.38.4', installPath: ROOT },
        enabled: true,
      }),
      runClaudeCli: async () => ({ code: 0, stdout: '', stderr: '', timedOut: false }),
    },
    keepAliveSweep: async () => ({ enabled: false, agents: [] }),
    windowsPass: async () => ({ memory: {}, report: { mode: 'none', reason: 'unsupported' } }),
    readClaudeAccount: () => ({ ok: true, token: seatToken('b'), readAt: clock.now() }),
  }

  // -- what a test reads off the computer afterwards ------------------------------------------------
  const sessions = () => [...procs.values()].filter((p) => p.cmd.startsWith('claude')).length
  /** The account the agent runs as now: of its launcher, and of its claude. Null when neither runs. */
  const accountNow = () => {
    const launcher = [...launchers].find(([pid]) => procs.has(pid))
    const claude = [...procs.values()].find((p) => p.cmd.startsWith('claude'))
    if (!claude) return null
    return { own: launcher ? accountIdentityOf(launcher[1].env) : null, session: accountIdentityOf(claude.env), cwd: claude.cwd }
  }
  const go = async () => {
    await runWatcher(deps as any)
    const bodies = backend.progress()
    const terminal = bodies.at(-1)!
    for (const body of bodies) {
      assert.ok(['planning', 'running', 'done', 'failed', 'rolled_back'].includes(body.state), `state ${body.state}`)
      if (body.message != null) assert.ok(body.message.length <= 300, `message over 300: ${body.message}`)
      for (const s of body.steps ?? []) if (s.message != null) assert.ok(s.message.length <= 300, `step message over 300: ${s.message}`)
    }
    return terminal as { state: string; message: string; steps: any[]; failedStep?: { id: string; kind: string; message: string } }
  }
  return {
    o, fs, clock, kills, spawns, ran, logs, envReads, before, go, sessions, accountNow, platform,
    /** Everything that left the Helper as text: what it told the server, its log, and every command line. */
    said: () => [...backend.calls.map((c) => JSON.stringify(c.body ?? {})), ...logs, ...ran, ...spawns.map((s) => `${s.file} ${s.args.join(' ')}`)],
    /** Every file as it is now. */
    written: () => [...fs.files].map(([path, body]) => `${path}\n${body}`),
    pids: () => [...procs.keys()].sort(),
    running: () => [...procs.values()].map((p) => p.cmd),
    /** The signals that end something: a wake (SIGCONT) ends nothing. */
    ended: () => kills.filter(([, signal]) => signal !== 'SIGCONT'),
    serviceStarts: () => serviceCalls.filter((line) => /^launchctl kickstart|^schtasks\.exe \/Run/.test(line)),
    serviceStarted: () => serviceStarted,
    /** How often the Helper asked the launcher to restart (its marker file). */
    asked: () => markers,
    /** What each of those requests said. */
    askedWith: () => [...markerBodies],
    /** How often the reconcile planner ran. */
    planned: () => planned,
    keepAliveRecord: () => JSON.parse(fs.readFile(KEEPALIVE_STATE) ?? '{"agents":{}}').agents?.['912'] ?? null,
    record: () => fs.readFile(START_RECORD),
    leftMs: () => T0 + 170_000 - clock.now(),
    /** What was left of the job's 170 s when the Helper last started the agent itself. */
    leftAtSpawnMs: () => T0 + 170_000 - spawnedAtMs,
    tookMs: () => clock.now() - T0,
  }
}

export type RestartWorld = ReturnType<typeof restartWorld>
export const SECRET_TEXTS = SECRETS

/** No key of anybody's, and no pairing secret, in anything the Helper said or wrote. */
export function assertNoSecrets(w: RestartWorld, name: string) {
  for (const text of [...w.said(), ...w.written()]) {
    for (const secret of SECRETS) {
      // The agent's own credentials file and the Helper's hold their pairing secrets by design.
      if (text.startsWith(`${HOME}/.bgos-agent/credentials-912.json`) || text.startsWith(`${HOME}/.bgos-agent/watcher/credentials.json`)) continue
      assert.equal(text.includes(secret), false, `${name}: a secret is in: ${text.slice(0, 160)}`)
    }
  }
}
