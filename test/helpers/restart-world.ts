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
import { brainFingerprint } from '../../lib/claude-code-brain.mjs'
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
/** Where a package manager keeps the node of one version: gone with the next upgrade. */
export const VERSIONED_NODE = '/opt/pkg/Cellar/node/26.0.0/bin/node'
const CLAUDE = '/agent/bin/claude'
/** The key of the owner's provider, from their vault: the server hands it to whoever asks with the agent's pairing. */
const BRAIN_KEY = 'sk-or-v1-made-up-key-of-the-provider-0000000000'
/** What the server answers when asked which service this agent runs on (lib/claude-code-brain.mjs). */
const BRAIN = { source: 'provider', provider: 'openrouter', providerName: 'OpenRouter', baseUrl: 'https://openrouter.ai/api', format: 'anthropic', key: BRAIN_KEY, modelId: 'vendor/model-x', modelName: 'Model X', version: 3 }
const OTHER_BRAIN = { ...BRAIN, modelId: 'vendor/model-y', modelName: 'Model Y', version: 4 }
/** What a launcher records of the provider its claude runs on: a fingerprint, no key and no address. */
export const PROVIDER = brainFingerprint(BRAIN)
export const OTHER_PROVIDER = brainFingerprint(OTHER_BRAIN)
/** The token a launcher's own bridge hands its claude starts like this (lib/claude-code-brain.mjs on main). */
const BRIDGE_TOKEN = 'hoai-local-bridge-token-'
/** A person's own claude in the agent's folder, and the shell it was typed into. */
export const STRANGER_PID = 9101
/** A second claude the agent's own claude started in its folder (its Bash tool ran `claude -p`). */
export const SECOND_CLAUDE_PID = 9201
/** The lane of another person who uses the agent: its supervisor (bin/hoai-lane.mjs), which the agent's
 *  connector starts detached, and that person's claude in a folder of its own. */
export const LANE_PID = 9301
export const LANE_CLAUDE_PID = 9302
/** Another agent, started from this one's Bash tool: its launcher, and its claude. */
export const OTHER_AGENT_PID = 9401
export const OTHER_AGENT_CLAUDE_PID = 9402
/** A claude the agent started in some other folder: no start of the agent waits for it. */
export const ELSEWHERE_CLAUDE_PID = 9501
/** What a Restart of the agent never touches, whoever started it. */
export const NOT_ITS_OWN_PIDS = [LANE_PID, LANE_CLAUDE_PID, OTHER_AGENT_PID, OTHER_AGENT_CLAUDE_PID, ELSEWHERE_CLAUDE_PID]
/** A pairing file of its own that the agent was pointed at when it was started (BGOS_CREDENTIALS_PATH). */
export const OWN_PAIRING_PATH = `${HOME}/pairings/agent-912-of-another-owner.json`
const OWN_PAIRING_TOKEN = 'pairing-secret-of-another-owner-912'
const BOOT_ID = '5b1f6c0e-0000-4000-8000-00000000b007'
const SECRETS = [AGENT_KEY, OTHER_KEY, HELPER_KEY, TOKEN, 'agent-secret-912', BRIDGE_TOKEN, BRAIN_KEY, OWN_PAIRING_TOKEN]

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
  /** The account the agent was started as: its own Claude folder, that and an API key, or neither.
   *  `bedrock`: its folder, and Amazon Bedrock as the AWS profile client-a. */
  account?: 'folder' | 'key' | 'default' | 'bedrock'
  /** The Helper's own environment: none of the agent's, the agent's key too, or a key of its own.
   *  `bedrock-same`: Bedrock as the agent's own AWS profile; `bedrock-other`: as another customer's. */
  helper?: 'plain' | 'holds' | 'other' | 'bedrock-same' | 'bedrock-other'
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
  /** One question where a program runs takes this computer that long. */
  foldersTakeMs?: number
  /** RESTARTFIX10: only that many of those questions, from the first one on; the later ones take no time. */
  foldersSlowFor?: number
  /** RESTARTFIX9: that many questions of the Helper where a program runs are not answered, from the first
   *  one on, or from the `foldersFailFrom`th. Whatever starts the agent does get its answers. */
  foldersFail?: number
  foldersFailFrom?: number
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
  // -- RESTARTFIX6: what the review of round 5 met ----------------------------------------------------
  /** Just before this Restart the owner chose another Claude login for the agent: a saved one, or its
   *  own again (with `savedLogin`). A launcher takes the choice at the next start of its claude. */
  choosesLater?: 'saved' | 'own'
  /** Its launcher does not take a login chosen since: its claude comes back on the one it had. */
  launcherKeepsLogin?: boolean
  /** It runs on a provider the owner chose: its launcher hands its claude a local address and a token of
   *  the launcher's own, new with every launcher (main, 0.92.32). `'changed'`: the owner chose another
   *  provider just before this Restart. */
  provider?: boolean | 'changed'
  /** Its folder does not say which agent it is: its launcher was told in its environment, and this
   *  computer has a second paired agent, so a launcher that is not told cannot tell and quits. */
  unnamed?: boolean
  /** Node was upgraded since the agent started: the file it runs on is gone, and `node` on its PATH is
   *  the new one. */
  nodeUpgraded?: boolean
  /** A person's own claude is open in the agent's folder. A new launcher waits for it and gives up. */
  stranger?: boolean
  /** Linux: the clock was set forward by this much after the agent started (no clock battery). */
  clockSetForward?: number
  /** Asked to restart, its launcher ends its claude and then itself, and brings nothing back. */
  launcherDiesAsked?: boolean
  /** Its service is taken off this computer the moment the old session has ended. */
  serviceVanishes?: boolean
  // -- RESTARTFIX7: what the review of round 6 met ----------------------------------------------------
  /** The shell the agent was started from sets cloud settings for other tools (AWS_REGION, AWS_PROFILE,
   *  GOOGLE_CLOUD_PROJECT and the like), with no provider switch on: a normal Claude account.
   *  `'switch-off'`: with CLAUDE_CODE_USE_BEDROCK=0 beside them, which switches nothing on. */
  shellCloud?: boolean | 'switch-off'
  /** What the Helper's own environment says of the saved logins: switched off for itself (as a Helper
   *  started for a test is), or nothing at all (as one started in the background is). */
  helperLogins?: 'off' | 'unset'
  /** The agent was started with the saved logins switched off for it (HOAI_HELPER_ACCOUNTS=false), or
   *  pointed at a pairing file of its own (BGOS_CREDENTIALS_PATH, another owner's pairing): either way
   *  a saved login that is this computer's default (`savedLogin`) is not its login. */
  startedWith?: 'logins-off' | 'own-pairing'
  /** What starts the launcher for the Helper gives it an environment without those two settings
   *  (something on the way cleans it): the launcher that comes up is not the start that was recorded. */
  startLosesLogins?: boolean
  /** The saved login the owner chose for this agent is not on this computer any more: every new start
   *  of its claude refuses (lib/helper-account-launch.mjs, account_profile_unavailable).
   *  `'unreadable-later'`: the login is there and the launcher starts on it, and the saved logins
   *  cannot be asked any more once the Restart is under way (from the second question on). */
  chosenLoginGone?: boolean | 'unreadable-later'
  /** Its own claude started a second claude in its folder, which lives on when its parent ends.
   *  `'detached'`: that one already sits under the computer's first process, so nothing says whose it is.
   *  `'under-launcher'`: its launcher started it, beside its claude.
   *  `'started-later'`: it is started while the Restart runs, after the Helper's first look. */
  ownSecondClaude?: boolean | 'detached' | 'under-launcher' | 'started-later'
  /** The server that says which service the agent runs on does not answer any more: nobody (`'down'`),
   *  or only the launcher's own question (`'launcher-down'`), which then stays on what it has.
   *  `'late'`: it does not answer the first question, the Helper's before anything is ended, and answers
   *  everybody from then on (an outage that is over a moment later). */
  brainServer?: 'ok' | 'down' | 'launcher-down' | 'late'
  // -- RESTARTFIX8: what the review of round 7 met ----------------------------------------------------
  /** Another person uses the agent: their lane runs, below the agent's connector, in its own folder. */
  lane?: boolean
  /** The agent started another agent from its Bash tool. `'in-its-folder'`: and that one's claude runs
   *  in THIS agent's folder, where every new start of this agent waits for it. */
  otherAgent?: boolean | 'in-its-folder'
  /** The agent started a claude in another folder than its own. `'under-launcher-later'`: its launcher
   *  starts one there while the Restart runs, after the Helper's first look. */
  claudeElsewhere?: boolean | 'under-launcher-later'
  /** With `provider`: the owner chooses the other provider while the Restart runs, after the Helper
   *  asked the server which one it is and before the launcher that comes up asks. */
  providerChangesDuring?: boolean
  /** The saved login chosen for it (`savedLogin`) is there, and a file that has to go with it cannot be
   *  carried: every new start of its claude refuses, its own launcher's too (the parts that
   *  lib/helper-account-launch.mjs names). It was all right when the agent started. */
  loginBlocked?: 'login_settings' | 'login_instructions' | 'login_files' | 'login_conversation'
}

type Proc = { ppid: number; cmd: string; at: number; env: Record<string, string>; cwd: string; provider?: string | null; outlives?: boolean }
/** What every node of this computer answers to `--version`. */
const NODE_VERSION = 'v22.12.0'
type Launcher = {
  root: string; version: string; env: Record<string, string>; keepAlive: boolean; writes: boolean; mode: 'acts' | 'capped' | 'hung'; answers: boolean; cwd: string; node: string; bridge: number
  serviceFiles: Array<{ path: string; hash: string }>
  /** The provider this launcher holds a bridge to, in its own memory: null for the account, undefined before its first read. */
  brain?: string | null
}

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

function fakeBackend(rpcId: string, brain: (pairing: string) => { status: number; json: any }) {
  const calls: Array<{ method: string; path: string; body: any }> = []
  let served = false
  const respond = (status: number, json: any) => ({ ok: status < 400, status, text: async () => JSON.stringify(json), json: async () => json })
  const job = { rpcId, op: 'restart_agent', intent: 'restart_agent', machineId: MACHINE_ID, requestedBy: 'owner', targets: [{ pairingId: 3, assistantId: 912 }] }
  const fetch = async (url: string, init: any) => {
    const u = new URL(url)
    const path = u.pathname + u.search
    calls.push({ method: init?.method ?? 'GET', path, body: init?.body ? JSON.parse(init.body) : undefined })
    // Which service agent 912 runs on, asked with that agent's own pairing (lib/claude-code-brain.mjs).
    if (u.pathname.endsWith('/integrations/claude-code-brain')) {
      const answer = brain(String(init?.headers?.['X-BGOS-Pairing'] ?? ''))
      return respond(answer.status, answer.json)
    }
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
  const bedrock = (profile: string) => ({ CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: profile, AWS_REGION: 'us-east-1' })
  const ownAccount: Record<string, string> =
    o.account === 'default' ? {}
    : o.account === 'key' ? { CLAUDE_CONFIG_DIR: OWN_DIR, ANTHROPIC_API_KEY: AGENT_KEY }
    : o.account === 'bedrock' ? { CLAUDE_CONFIG_DIR: OWN_DIR, ...bedrock('client-a') }
    : { CLAUDE_CONFIG_DIR: OWN_DIR }
  const shellPath = o.shell === 'bash' ? '/bin/bash' : '/bin/zsh'
  /** What a person's shell sets for other tools. None of it picks a Claude account while no provider switch is on. */
  const shellCloud: Record<string, string> = o.shellCloud
    ? {
        AWS_REGION: 'eu-west-1', AWS_PROFILE: 'work', GOOGLE_CLOUD_PROJECT: 'my-project', GOOGLE_APPLICATION_CREDENTIALS: `${HOME}/.gcp/key.json`, AZURE_TENANT_ID: 'tenant-1',
        ...(o.shellCloud === 'switch-off' ? { CLAUDE_CODE_USE_BEDROCK: '0' } : {}),
      }
    : {}
  const agentEnv: Record<string, string> = {
    HOME, USER, PATH: AGENT_PATH, SHELL: shellPath, ...ownAccount, ...shellCloud,
    // The one thing that tells a launcher in a folder with no pin which agent it is.
    ...(o.unnamed ? { BGOS_ASSISTANT_ID: '912' } : {}),
    ...(o.noisyEnv ? { GREETING: `cd /x && ANTHROPIC_API_KEY=${OTHER_KEY} claude` } : {}),
    // What its launcher reads of the saved logins, off its own environment (bin/hoai-core.mjs readSelection).
    ...(o.startedWith === 'logins-off' ? { HOAI_HELPER_ACCOUNTS: 'false' } : {}),
    ...(o.startedWith === 'own-pairing' ? { BGOS_CREDENTIALS_PATH: OWN_PAIRING_PATH } : {}),
  }
  const helperEnv: Record<string, string> = {
    USER, HOME, PATH: '/usr/bin:/bin', LOGNAME: USER,
    // Its saved logins watcher is another packet, and waits in real time at every heartbeat: off here,
    // unless a test is about a Helper that says nothing of them (then that watcher is given nothing to do).
    ...(o.helperLogins === 'unset' ? {} : { HOAI_HELPER_ACCOUNTS: 'false' }),
    ...(o.helper === 'holds' && ownAccount.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: AGENT_KEY } : {}),
    ...(o.helper === 'other' ? { ANTHROPIC_API_KEY: HELPER_KEY } : {}),
    ...(o.helper === 'bedrock-same' ? bedrock('client-a') : o.helper === 'bedrock-other' ? bedrock('client-b') : {}),
  }
  const serviceBase: Record<string, string> = { HOME, USER, PATH: AGENT_PATH, HOAI_SUPERVISED: '1', HOAI_SUPERVISED_ASSISTANT_ID: '912' }
  /** What its service starts it with from now on. */
  const serviceEnv: Record<string, string> = { ...serviceBase, ...(o.serviceAccount === 'other' ? { CLAUDE_CONFIG_DIR: SERVICE_DIR } : ownAccount) }
  /** What the owner chose for the agent, as it is NOW: a saved login or its own, and a provider or none.
   *  A launcher reads both at every start of its claude, never before. */
  let savedChosen = o.savedLogin === true
  let providerNow: string | null = o.provider ? PROVIDER : null
  /** The saved login the owner chose is gone from this computer (set once the agent runs: it was there then). */
  let loginGone = false
  let loginQuestions = 0
  /** A file that goes with the chosen login cannot be carried any more (set once the agent runs). */
  let loginBlocked = false
  /** Who the server no longer tells which service the agent runs on (set once the agent runs). */
  let brainDown: 'nobody' | 'launcher' | 'all' = 'nobody'
  /**
   * Does a saved login the owner chose apply to a launcher with this environment? Not with the saved
   * logins switched off for it, and not when it is pointed at another owner's pairing: the choice is
   * this owner's, for this pairing (lib/helper-account-launch.mjs selectedLogin).
   */
  const savedApplies = (env: Record<string, string>) => savedChosen && env.HOAI_HELPER_ACCOUNTS !== 'false' && !env.BGOS_CREDENTIALS_PATH
  /**
   * What a launcher gives its claude: the saved login the owner chose, in place of its own account, and
   * for a provider the address and token of that launcher's own bridge (`bridge`: which launcher's) in
   * place of every login. The provider's key stays in the launcher's memory.
   */
  const sessionEnvOf = (env: Record<string, string>, bridge = 0, saved = savedApplies(env), provider: string | null = providerNow) => {
    let next = { ...env }
    if (saved) {
      for (const name of Object.keys(next)) if (/^(ANTHROPIC_|CLAUDE_CODE_OAUTH|CLAUDE_CODE_USE_|CLAUDE_CODE_GATEWAY)/.test(name)) delete next[name]
      next = { ...next, CLAUDE_CONFIG_DIR: SAVED_LOGIN_DIR }
    }
    if (provider) {
      for (const name of Object.keys(next)) if (/^(ANTHROPIC_|CLAUDE_CODE_OAUTH|CLAUDE_CODE_USE_)/.test(name)) delete next[name]
      next = { ...next, HOAI_PROVIDER_BRIDGE: '1', ANTHROPIC_BASE_URL: `http://127.0.0.1:${41_000 + bridge}`, ANTHROPIC_AUTH_TOKEN: `${BRIDGE_TOKEN}${bridge}`, ANTHROPIC_MODEL: 'vendor/model-x' }
    }
    return next
  }
  /** The account an environment runs claude as, on the provider the owner's choice names now. */
  const identityOf = (env: Record<string, string>) => (accountIdentityOf as any)(env, { provider: providerNow }) as ReturnType<typeof accountIdentityOf>
  /** The clock of this computer was set forward after the agent started: what it wrote before says the old time. */
  const step = o.clockSetForward ?? 0
  const wrote = (at: number) => iso(at < T0 ? at - step : at)
  /** Linux counts a second clock from its start, which setting the time does not move. */
  const BOOT_AT = T0 - 30 * DAY
  const bootAt = (at: number) => (platform === 'linux' ? { id: BOOT_ID, uptimeMs: at - BOOT_AT } : null)

  // -- the disk -------------------------------------------------------------------------------------
  const fs: MemoryFs = memoryFs(
    {
      [`${HOME}/.bgos-agent/watcher/credentials.json`]: JSON.stringify({ pairingId: 77, token: TOKEN, backendUrl: 'https://api.example.test', machineId: MACHINE_ID }),
      [`${HOME}/.bgos-agent/credentials-912.json`]: JSON.stringify({ assistantId: 912, pairingToken: 'agent-secret-912', backendUrl: 'https://api.example.test' }),
      // The pairing file an agent can be pointed at instead (BGOS_CREDENTIALS_PATH): another owner's pairing of it.
      ...(o.startedWith === 'own-pairing' ? { [OWN_PAIRING_PATH]: JSON.stringify({ assistantId: 912, pairingToken: OWN_PAIRING_TOKEN, backendUrl: 'https://api.example.test' }) } : {}),
      [`${STATE_DIR}/session-id`]: `${SID}\n`,
      [`${AVA}/.bgos-agent-id`]: '912\n',
      ...Object.fromEntries([ROOT, OLD_ROOT].flatMap((root) => CHANNEL_CORE_FILES.map((rel) => [`${root}/${rel}`, rel.endsWith('.json') ? '{"name":"hoai"}' : '// x\n']))),
      '/usr/local/bin/node': 'x',
      [NODE]: 'x',
      [VERSIONED_NODE]: 'x',
      [CLAUDE]: 'x',
      // A second agent paired on this computer: a launcher that is not told which one it is cannot tell.
      ...(o.unnamed ? { [`${HOME}/.bgos-agent/credentials-913.json`]: JSON.stringify({ pairingToken: 'pairing-of-913', backendUrl: 'x' }) } : {}),
      [`${CONFIG}/plugins/installed_plugins.json`]: JSON.stringify({ version: 2, plugins: { 'hoai@hoai': [{ scope: 'user', version: '0.38.4', installPath: ROOT }] } }),
    },
    [AVA],
  )
  if (o.unnamed) fs.rm(`${AVA}/.bgos-agent-id`)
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
  /** Does the launcher's own note of its last start say a provider (bin/hoai-core.mjs lastBrain)? */
  const notedProvider = () => {
    try {
      return JSON.parse(fs.readFile(`${STATE_DIR}/brain-applied.json`) ?? 'null')?.source === 'provider'
    } catch {
      return false
    }
  }
  const startSession = (launcherPid: number, at: number) => {
    const l = launchers.get(launcherPid)!
    /** A launcher that may not start its claude ends, with nothing started. */
    const givesUp = () => {
      procs.delete(launcherPid)
      fs.rm(SUPERVISOR)
    }
    // The saved login chosen for it is gone: its start refuses (lib/helper-account-launch.mjs applyHelperAccount).
    // So it does when a file that has to go with that login cannot be carried (carryGuardrails).
    if ((loginGone || loginBlocked) && savedApplies(l.env)) return givesUp()
    // Which service it runs on is asked of the server before every start (bin/hoai-core.mjs applyBrain).
    if (brainDown === 'nobody') l.brain = providerNow
    else if (typeof l.brain !== 'string') {
      // It holds no bridge of its own. One whose last start ran on a provider cannot confirm that, and
      // starts nothing; any other runs on its Claude account.
      if (notedProvider()) return givesUp()
      l.brain = null
    }
    // Else it stays on the provider it holds a bridge to.
    const provider = l.brain ?? null
    const sessionEnv = sessionEnvOf(l.env, l.bridge, o.launcherKeepsLogin ? o.savedLogin === true : savedApplies(l.env), provider)
    // A launcher that runs its claude on a provider keeps a note of which one: a fingerprint, no key.
    // It writes it when the server answered; one that stays on what it has leaves the note as it is.
    if (o.provider && brainDown === 'nobody') fs.writeFile(`${STATE_DIR}/brain-applied.json`, `${JSON.stringify({ fingerprint: provider, source: 'provider', provider: 'vendor', modelId: 'vendor/model-x', at: wrote(at) })}\n`)
    // The launcher notes its launch record, and its own start, before it starts its claude.
    fs.writeFile(`${STATE_DIR}/launch.json`, JSON.stringify(buildLaunchRecipe({
      assistantId: '912', cwd: l.cwd, argv: l.keepAlive ? ['--keep-alive'] : [], installMethod: 'marketplace', pluginRoot: l.root, node: l.node,
      startedAt: wrote(at), pid: launcherPid, ...(sessionEnv.CLAUDE_CONFIG_DIR ? { claudeConfigDir: sessionEnv.CLAUDE_CONFIG_DIR } : {}),
    })))
    const claudePath = claudeFor(l.env)
    const record = () =>
      (buildStartRecord as any)({
        assistantId: '912', pid: launcherPid, childPid: claudePath ? next : null, writtenAt: wrote(at),
        argv: [l.node, `${l.root}/bin/hoai-core.mjs`, ...(l.keepAlive ? ['--keep-alive'] : [])], again: l.keepAlive ? ['--keep-alive'] : [],
        cwd: l.cwd, node: l.node, claude: claudePath, path: l.env.PATH, home: HOME, supervised: l.env.HOAI_SUPERVISED === '1',
        // What its service starts from, as it read when this launcher started: never read again later.
        startedBy: startedByOf(l.env), serviceFiles: l.serviceFiles, ownEnv: l.env, sessionEnv,
        provider, boot: bootAt(at),
        // What it read of the saved logins off its own environment (bin/hoai-core.mjs loginsNow).
        logins: { off: l.env.HOAI_HELPER_ACCOUNTS === 'false', pairingPath: l.env.BGOS_CREDENTIALS_PATH || null },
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
    procs.set(claude, { ppid: launcherPid, cmd: `claude --resume ${SID}`, at, env: sessionEnv, cwd: l.cwd, provider })
    procs.set(server, { ppid: claude, cmd: `node ${l.root}/server.ts`, at, env: sessionEnv, cwd: l.cwd })
    daemon = { pid: server, claudePid: claude, version: l.version, answers: l.answers }
  }
  /** The agents paired on this computer. */
  const paired = () => [...fs.files.keys()].filter((path) => /\/\.bgos-agent\/credentials-\d+\.json$/.test(path)).length
  /** Does a launcher started in this folder with this environment know that it is agent 912? Its folder
   *  says so, else its environment, else it is the only agent paired here (bin/hoai-core.mjs buildRunPlan). */
  const knowsItself = (cwd: string, env: Record<string, string>) => {
    const pin = fs.readFile(`${cwd}/.bgos-agent-id`)
    if (pin != null) return pin.trim() === '912'
    if (env.BGOS_ASSISTANT_ID) return env.BGOS_ASSISTANT_ID === '912'
    if (env.HOAI_SUPERVISED === '1' && env.HOAI_SUPERVISED_ASSISTANT_ID) return env.HOAI_SUPERVISED_ASSISTANT_ID === '912'
    return paired() <= 1
  }
  let bridges = 0
  const launch = (p: Partial<Launcher> & { env: Record<string, string>; at: number; pid?: number }) => {
    const pid = p.pid ?? next++
    const l: Launcher = {
      root: p.root ?? ROOT, version: (p.root ?? ROOT) === OLD_ROOT ? '0.37.0' : '0.38.4', env: p.env, keepAlive: p.keepAlive ?? true,
      writes: p.writes ?? true, mode: p.mode ?? 'acts', answers: p.answers ?? true, cwd: p.cwd ?? AVA, node: p.node ?? NODE,
      // Its bridge to a provider is its own: another launcher has another address and another token.
      bridge: ++bridges, serviceFiles: fingerprintFiles(serviceFiles, fs.readFile),
    }
    // A claude that is already in its folder, its own or a person's: a launcher that starts waits for it
    // to go, and gives up (bin/hoai-core.mjs waitForIncumbent; Windows has no such wait).
    if (!windows && [...procs.values()].some((other) => other.cmd.startsWith('claude') && other.cwd === l.cwd)) return pid
    procs.set(pid, { ppid: 1, cmd: `node ${l.root}/bin/hoai-core.mjs${l.keepAlive ? ' --keep-alive' : ''}`, at: p.at, env: l.env, cwd: l.cwd })
    launchers.set(pid, l)
    const body = supervisorFileBody(pid, wrote(p.at + 1_000), bootAt(p.at + 1_000))
    fs.writeFile(SUPERVISOR, l.env.HOAI_SUPERVISED === '1' && l.env.HOAI_STARTED_FROM_RECORD !== '1' ? JSON.stringify({ ...JSON.parse(body), supervised: true }) : body)
    fs.rm(MARKER)
    startSession(pid, p.at)
    return pid
  }
  const endTree = (pid: number) => {
    for (const [child, p] of [...procs]) {
      if (p.ppid !== pid) continue
      // What outlives its parent is left under the computer's first process.
      if (p.outlives) p.ppid = 1
      else endTree(child)
    }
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
    // Started from the folder a package manager keeps one version of node in.
    ...(o.nodeUpgraded ? { node: VERSIONED_NODE } : {}),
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
  // The upgrade took the old version's folder away. What its PATH finds is the new node.
  fs.rm(VERSIONED_NODE)
  if (o.recordFails) canRecord = false
  // A person opened a claude of their own in the agent's folder, from a shell of theirs.
  if (o.stranger) {
    procs.set(STRANGER_PID - 1, { ppid: 1, cmd: '-zsh', at: T0 - 2 * 60 * MIN, env: {}, cwd: AVA })
    procs.set(STRANGER_PID, { ppid: STRANGER_PID - 1, cmd: 'claude', at: T0 - 60 * MIN, env: { HOME, USER, PATH: '/usr/bin:/bin' }, cwd: AVA })
  }
  // The agent's own claude started a second claude in its folder (its Bash tool ran `claude -p`), which
  // lives on when its parent ends. Detached, it sits under the computer's first process already.
  if (o.ownSecondClaude && daemon && procs.has(daemon.claudePid)) {
    procs.set(SECOND_CLAUDE_PID, {
      ppid: o.ownSecondClaude === 'detached' ? 1 : o.ownSecondClaude === 'under-launcher' ? ([...launchers.keys()].find((pid) => procs.has(pid)) ?? 1) : daemon.claudePid, cmd: "claude -p 'summarise the notes'", at: T0 - 10 * MIN,
      env: { HOME, USER, PATH: AGENT_PATH }, cwd: AVA, outlives: true,
    })
  }
  /** Set while that second claude has still to be started: while the Helper tries the programs of the proof. */
  let secondComes = o.ownSecondClaude === 'started-later' && procs.delete(SECOND_CLAUDE_PID)
  const startSecondNow = () => {
    if (!secondComes || !daemon || !procs.has(daemon.claudePid)) return
    secondComes = false
    procs.set(SECOND_CLAUDE_PID, { ppid: daemon.claudePid, cmd: "claude -p 'summarise the notes'", at: clock.now(), env: { HOME, USER, PATH: AGENT_PATH }, cwd: AVA, outlives: true })
  }
  // What the agent started that is not part of its own session. Each is detached: it lives on when what
  // started it ends, under the computer's first process. With the agent down it sits there already.
  const daemonUp = daemon !== null && procs.has(daemon.pid)
  if (o.lane) {
    procs.set(LANE_PID, { ppid: daemonUp ? daemon!.pid : 1, cmd: `node ${ROOT}/bin/hoai-lane.mjs run --assistant 912 --lane person-7`, at: T0 - 40 * MIN, env: { HOME, USER, PATH: AGENT_PATH }, cwd: AVA, outlives: true })
    procs.set(LANE_CLAUDE_PID, { ppid: LANE_PID, cmd: 'claude --strict-mcp-config --session-id of-person-7', at: T0 - 39 * MIN, env: { HOME, USER, PATH: AGENT_PATH }, cwd: `${HOME}/.bgos-agent/912/people/person-7/work` })
  }
  if (o.otherAgent) {
    procs.set(OTHER_AGENT_PID, { ppid: daemonUp ? daemon!.claudePid : 1, cmd: `node ${ROOT}/bin/hoai-core.mjs --keep-alive`, at: T0 - 30 * MIN, env: { HOME, USER, PATH: AGENT_PATH }, cwd: `${HOME}/hoai-agents/bea`, outlives: true })
    procs.set(OTHER_AGENT_CLAUDE_PID, { ppid: OTHER_AGENT_PID, cmd: 'claude --session-id of-agent-913', at: T0 - 29 * MIN, env: { HOME, USER, PATH: AGENT_PATH }, cwd: o.otherAgent === 'in-its-folder' ? AVA : `${HOME}/hoai-agents/bea` })
  }
  const elsewhere = (ppid: number, at: number) => procs.set(ELSEWHERE_CLAUDE_PID, { ppid, cmd: "claude -p 'tidy the notes'", at, env: { HOME, USER, PATH: AGENT_PATH }, cwd: `${HOME}/notes`, outlives: true })
  if (o.claudeElsewhere === true && daemonUp) elsewhere(daemon!.claudePid, T0 - 8 * MIN)
  let elsewhereComes = o.claudeElsewhere === 'under-launcher-later'
  // What was true when the agent started and is not any more.
  if (o.chosenLoginGone === true) loginGone = true
  if (o.loginBlocked) loginBlocked = true
  if (o.brainServer === 'down') brainDown = 'all'
  if (o.brainServer === 'launcher-down') brainDown = 'launcher'

  const before = {
    pids: [...procs.keys()].sort(),
    record: fs.readFile(START_RECORD),
    own: accountIdentityOf(firstEnv),
    session: identityOf(sessionEnvOf(firstEnv)),
  }
  // The owner chooses another login, or another provider, and presses Restart.
  if (o.choosesLater) savedChosen = o.choosesLater === 'saved'
  if (o.provider === 'changed') providerNow = OTHER_PROVIDER
  /** What the agent is meant to run as from its next start on: its launcher's own account, and for its
   *  claude the login and the provider the owner's choice names NOW. */
  const meant = { own: before.own, session: identityOf(sessionEnvOf(firstEnv)) }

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
      if (o.launcherDiesAsked) {
        // It ends its claude for the request, and ends itself before it started it again.
        endTree(pid)
        fs.rm(SUPERVISOR)
        continue
      }
      // Its claude alone: what else it started lives on.
      for (const [child, p] of [...procs]) if (p.ppid === pid && !p.outlives) endTree(child)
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
  const canComeUp = (cwd: string, node: string, core: string, env: Record<string, string>) => fs.exists(cwd) && knowsItself(cwd, env) && nodeRuns(node) && fs.exists(core)
  const startedByService = () => {
    serviceStarted += 1
    if (o.serviceStart === 'idle' || !canComeUp(AVA, NODE, `${ROOT}/bin/hoai-core.mjs`, serviceEnv)) return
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
  /** `hoai-agent uninstall`: nothing of its service is left on this computer. */
  const serviceTakenAway = () => {
    serviceWants = false
    for (const path of serviceFiles) fs.rm(path)
    fs.rm(`${STATE_DIR}/supervisor-generation`)
  }
  const serviceNotices = () => {
    // Its run.sh waits for a claude in the agent's own folder, and for no other (bin/bgos-agent).
    if (!serviceWants || launcherRuns() || [...procs.values()].some((p) => p.cmd.startsWith('claude') && p.cwd === AVA)) return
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
  let folderAsks = 0
  let listFails = false
  let spawnedAtMs = Infinity
  /** Who asked the server which service the agent runs on, by the pairing they showed. */
  const brainAsks: string[] = []
  const backend = fakeBackend('rst-1', (pairing) => {
    brainAsks.push(pairing)
    if (brainDown === 'all' || (o.brainServer === 'late' && brainAsks.length === 1)) return { status: 500, json: { message: 'Internal Server Error' } }
    // Only the pairing the agent itself runs with is answered.
    if (pairing !== (o.startedWith === 'own-pairing' ? OWN_PAIRING_TOKEN : 'agent-secret-912')) return { status: 401, json: { code: 'pairing_invalid' } }
    const said = { status: 200, json: providerNow === OTHER_PROVIDER ? OTHER_BRAIN : providerNow ? BRAIN : { source: 'account', version: 1 } }
    if (o.providerChangesDuring && providerNow !== OTHER_PROVIDER) {
      // The Helper has its answer. A moment later the owner chooses another one, before any start.
      providerNow = OTHER_PROVIDER
      meant.session = identityOf(sessionEnvOf(firstEnv))
    }
    return said
  })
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
    if (o.startLosesLogins) {
      env = { ...env }
      delete env.HOAI_HELPER_ACCOUNTS
      delete env.BGOS_CREDENTIALS_PATH
    }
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
        // Linux: which start of the computer this is, and how long ago that was.
        if (platform === 'linux' && path === '/proc/sys/kernel/random/boot_id') return `${BOOT_ID}\n`
        if (platform === 'linux' && path === '/proc/uptime') return `${((clock.now() - BOOT_AT) / 1000).toFixed(2)} 0.00\n`
        return fs.readFile(path)
      },
    },
    exec: async (file: string, args: string[], eo?: { timeoutMs?: number }) => {
      if (o.slow) clock.advance(file === 'ps' ? 10_000 : args[0] === 'print' ? 19_000 : 0)
      const asksFolders = (file === 'lsof' && args.includes('cwd')) || file === 'readlink'
      const foldersTakeMs = folderAsks < (o.foldersSlowFor ?? Infinity) ? (o.foldersTakeMs ?? 0) : 0
      if (asksFolders) clock.advance(Math.min(foldersTakeMs, eo?.timeoutMs ?? Infinity))
      if (file === 'ps' && listFails) return answer(1, '', 'ps: busy')
      if (file === 'ps') return answer(0,`${[psLine(1, 0, '/sbin/init', lstart(0)), ...[...procs].map(([pid, p]) => psLine(pid, p.ppid, p.cmd || '?', lstart(p.at)))].join('\n')}\n`)
      if (file === 'powershell.exe' && args.includes('-Command')) return answer(0, winRows())
      // The folder a program runs in: lsof on a Mac, /proc on Linux. Windows has no such question.
      if (asksFolders) {
        folderAsks += 1
        if (foldersTakeMs > (eo?.timeoutMs ?? Infinity)) return { ...answer(null), timedOut: true }
        const from = o.foldersFailFrom ?? 1
        if (folderAsks >= from && folderAsks < from + (o.foldersFail ?? 0)) return answer(1)
      }
      if (file === 'lsof' && args.includes('cwd')) {
        const asked = String(args[args.indexOf('-p') + 1] ?? '').split(',').map(Number).filter((pid) => procs.has(pid))
        return answer(asked.length ? 0 : 1, asked.map((pid) => `p${pid}\nfcwd\nn${procs.get(pid)!.cwd}\n`).join(''))
      }
      if (file === 'readlink') {
        const p = procs.get(Number(/^\/proc\/(\d+)\/cwd$/.exec(args[0] ?? '')?.[1] ?? -1))
        return p ? answer(0, `${p.cwd}\n`) : answer(1)
      }
      ran.push(`${file} ${args.join(' ')}`)
      if (args[0] === '--version') {
        startSecondNow()
        if (elsewhereComes && procs.has(4242)) {
          elsewhereComes = false
          elsewhere(4242, clock.now())
        }
        if (/node$/.test(file)) return nodeRuns(file) ? answer(0, `${NODE_VERSION}\n`) : answer(fs.exists(file) ? 134 : null, '', 'dyld: Library not loaded')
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
      const comes = o.comesBack && node !== undefined && core !== undefined && canComeUp(s.cwd, node, core, s.env) && !launcherRuns()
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
      // The Helper has looked at the agent's service by now: it is taken away before the Helper uses it.
      if (o.serviceVanishes && signal === 'SIGCONT') serviceTakenAway()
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
      // A launcher waits for the claude of its session alone, not for another one it started.
      if (!p.cmd.startsWith('claude --resume') || !l || !procs.has(parent)) return serviceNotices()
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
    // Which Claude folder the owner's choice gives the next start of an agent (the saved logins of this
    // computer, lib/helper-account-launch.mjs nextAccountConfigDir): the one chosen, else the launcher's own.
    // A choice is this owner's, for this pairing: a launcher pointed at another owner's pairing keeps its
    // own login. A chosen login that is gone refuses the start, and this says so by throwing.
    nextAccountConfigDir: ({ env }: { env: Record<string, string | undefined> }) => {
      const applies = savedChosen && !env.BGOS_CREDENTIALS_PATH
      loginQuestions += 1
      if (applies && (loginGone || (o.chosenLoginGone === 'unreadable-later' && loginQuestions > 1))) throw new Error('account_profile_unavailable')
      return applies ? SAVED_LOGIN_DIR : env.CLAUDE_CONFIG_DIR || null
    },
    // Would a launcher that starts now refuse that login (the same module's checkAccountStart): because it
    // is gone, or because of what has to go with it? The real one reads the disk, and has its own tests
    // on a real one.
    checkAccountStart: ({ env }: { env: Record<string, string | undefined> }) => {
      const applies = savedChosen && !env.BGOS_CREDENTIALS_PATH
      loginQuestions += 1
      if (applies && loginGone) throw Object.assign(new Error('account_profile_unavailable'), { part: 'login', words: 'it is gone' })
      if (applies && loginBlocked) {
        throw Object.assign(new Error('account_profile_unavailable'), { part: o.loginBlocked, words: 'a file that goes with it cannot be carried' })
      }
    },
    // A Helper that says nothing of the saved logins runs their watcher: here it has nothing to look at.
    ...(o.helperLogins === 'unset' ? { accountPorts: { list: () => [], probe: async () => true } } : {}),
  }

  // -- what a test reads off the computer afterwards ------------------------------------------------
  /** The agent's own sessions: a person's own claude in its folder is not one. */
  const sessions = () => [...procs.values()].filter((p) => p.cmd.startsWith('claude --resume')).length
  /** The account the agent runs as now: of its launcher, and of its claude. Null when neither runs. */
  const accountNow = () => {
    const launcher = [...launchers].find(([pid]) => procs.has(pid))
    const claude = [...procs.values()].find((p) => p.cmd.startsWith('claude --resume'))
    if (!claude) return null
    return { own: launcher ? accountIdentityOf(launcher[1].env) : null, session: (accountIdentityOf as any)(claude.env, { provider: claude.provider ?? null }) as ReturnType<typeof accountIdentityOf>, cwd: claude.cwd }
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
    o, fs, clock, kills, spawns, ran, logs, envReads, before, meant, go, sessions, accountNow, platform,
    /** Does the launcher that ran before the Restart still run (the very one, not its number)? */
    oldLauncherRuns: () => before.pids.includes(4242) && launchers.has(4242) && procs.has(4242),
    /** Is the person's own claude in the agent's folder still open? */
    strangerRuns: () => procs.has(STRANGER_PID),
    /** Does the second claude the agent's own claude started still run? */
    secondClaudeRuns: () => procs.has(SECOND_CLAUDE_PID),
    /** What ran before the Restart and is not part of the agent's own session, of other people and agents. */
    notItsOwn: () => before.pids.filter((pid) => NOT_ITS_OWN_PIDS.includes(pid)),
    /** Those of them that are gone, or that the Helper sent any signal at all. */
    disturbed: () => before.pids.filter((pid) => NOT_ITS_OWN_PIDS.includes(pid) && (!procs.has(pid) || kills.some(([to]) => to === pid))),
    /** The environment the agent's launcher runs with now, or null. */
    launcherEnv: () => [...launchers].find(([pid]) => procs.has(pid))?.[1].env ?? null,
    /** The pairings shown to the server when it was asked which service the agent runs on. */
    brainAsks: () => [...brainAsks],
    /** What the Helper left for the agent to tell its owner (lib/restart-notice.mjs), or null. */
    notice: () => {
      try {
        return JSON.parse(fs.readFile(`${STATE_DIR}/restart-notice.json`) ?? 'null') as Record<string, any> | null
      } catch {
        return null
      }
    },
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
      if (text.startsWith(`${HOME}/.bgos-agent/credentials-912.json`) || text.startsWith(`${HOME}/.bgos-agent/watcher/credentials.json`) || text.startsWith(OWN_PAIRING_PATH)) continue
      assert.equal(text.includes(secret), false, `${name}: a secret is in: ${text.slice(0, 160)}`)
    }
  }
}
