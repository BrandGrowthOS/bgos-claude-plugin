#!/usr/bin/env node
/**
 * hoai-core: the one command for a HOAI Claude Code agent folder.
 *
 * The troubleshooting story of one-click onboarding is "open the folder, run
 * hoai". Every decision lives HERE; bin/hoai (bash), bin/hoai.ps1 and
 * bin/hoai.cmd are thin dispatchers that only find a JS runtime and hand over.
 *
 *   hoai              launch the agent from this folder with the CORRECT
 *                     channel flag. The flag is resolved, never guessed: this
 *                     folder's .mcp.json decides when it declares a HOAI
 *                     server, else install-method detection does. Both
 *                     directions of getting it wrong are silent: on 2026-08-21
 *                     a marketplace install launched with the clone spec
 *                     dropped every inbound message, and the mirror image
 *                     (detection overruling a workspace that publishes its own
 *                     server) did the same to .mcp.json agents. The launch
 *                     is SUPERVISED: while claude runs, hoai watches the
 *                     agent's state dir for a restart-requested.json marker
 *                     (written by the daemon's one-click update handler) and
 *                     relaunches claude resuming THIS agent's own pinned session
 *                     (never --continue, which would resume a neighbour's
 *                     session in a shared cwd) when it appears, so interactive
 *                     sessions, Windows included, finally have a restart
 *                     authority.
 *   hoai -c           the same thing, spelled the way people type it.
 *   hoai --continue     -c, --continue and --resume are SYNONYMS of a bare
 *   hoai --resume       hoai; none of them forwards --continue to claude.
 *   hoai --new        start a genuinely NEW session for THIS agent in this
 *                     folder (the escape hatch when a conversation is stuck
 *                     or too long). Still identity safe: a new pinned id for
 *                     this agent, with the same detected channel flag.
 *   hoai --force      launch NOW: skip the wait for another claude that looks
 *                     like it owns this folder. The escape hatch for the
 *                     incumbent check itself, combinable with --new.
 *   hoai install-cli  put the `hoai` command itself on this machine's PATH
 *                     (what `hoai setup` does for you on a first run)
 *   hoai doctor       diagnose this host (hands off to bin/bgos-doctor.mjs)
 *   hoai pair <CODE>  pair this folder (hands off to bin/bgos-pair.mjs); a
 *                     bare BGOS-/OC- code routes here too
 *   hoai setup <CODE> first-run onboarding in ONE command: add the HOAI
 *                     marketplace, install the plugin, then pair. This exists
 *                     so the app has a line it can hand to ANY shell. It used
 *                     to hand out `claude plugin marketplace add ... && claude
 *                     plugin install ... && npx ... hoai-pair <CODE>`, and
 *                     `&&` is a parse error in Windows PowerShell 5.1, so the
 *                     whole paste died before the first step on the shell most
 *                     Windows owners have open. Sequencing the three steps
 *                     HERE means the pasted line carries no shell syntax at
 *                     all, and the code and assistant id reach bgos-pair as
 *                     argv entries rather than being re-parsed by whichever
 *                     shell pasted them.
 *   hoai logs         show the last lines of this agent's daemon log
 *   hoai help         usage
 *
 * Identity comes from the launch folder: pairing bakes a .bgos-agent-id pin
 * (see bin/bgos-pair.mjs bakeLaunchPin), server.ts self-resolves from it, so a
 * bare `hoai` in the agent's folder needs no env vars at all.
 *
 * Self-contained plain JavaScript: node >= 18 builtins only, no imports from
 * the TS plugin sources. Import-safe: every helper is exported and main() only
 * runs when the file is executed directly, so tests can import the pure pieces.
 */

import { spawn, spawnSync } from 'node:child_process'
import { applyHelperAccount, isManagedProfile, profileEnvOf } from '../lib/helper-account-launch.mjs'
import {
  BRAIN_RECORD_FILE_NAME,
  EXIT_BRAIN_UNREADABLE,
  applyBrainEnv,
  brainFingerprint,
  brainLogLine,
  brainRecordBody,
  fetchClaudeCodeBrain,
  readBrainRecord,
} from '../lib/claude-code-brain.mjs'
import { startBrainRelay, startBrainTranslator } from '../lib/brain-translator.mjs'
import { probeClaudeSignedIn } from '../lib/claude-subscription-status.mjs'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve as resolvePath } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  channelFlagArgsForSpec,
  claudeConfigDir,
  detectInstallMethod,
  installedPluginsPath,
  marketplaceNameFromPluginPath,
} from './bgos-install-method.mjs'
import {
  BEACON_HEARTBEAT_FILE_NAME,
  buildLaunchRecipe,
  isSupervisorWriter,
  parseSupervisorRecord,
  pluginStateDirFor,
  readBootClock,
  readLauncherProcesses,
  runsHoaiLauncher,
  writeLaunchRecipe,
} from '../lib/agent-inventory.mjs'
import { readChildProcesses, startLauncherWatchdog } from '../lib/launcher-liveness.mjs'
import { WIN32_PROCESS_ROWS_SCRIPT, parseWin32ProcessRows, win32ShimTargets } from '../lib/process-tree.mjs'
export { decideWatchdogAction, startLauncherWatchdog } from '../lib/launcher-liveness.mjs'
import {
  HOAI_MARKETPLACE as HOAI_MARKETPLACE_NAME,
  observeMarketplaceInstall,
} from '../lib/plugin-cli.mjs'
import {
  clearConnectFailure,
  connectFailureStanding,
  ensureHookEntries,
  ensureMarketplaceAutoUpdate,
  launchSkippedConnect,
  preseedClaudeTrust,
  readConnectFailure,
  retireCloneHooks,
  namedSession,
  sessionActivityMs,
} from '../lib/claude-preseed.mjs'
import { agentLoginEmail, signsInWithFolderAccount } from '../lib/claude-login-email.mjs'
import { ACCOUNT_CONSOLE_DIR, consoleLease, watchConsoleAccount, win32ShimClaude } from '../lib/account-keys.mjs'
import { declaredCheckout } from '../lib/clone-hooks.mjs'
import { CONNECT_LIMIT_MS, EARLY_LOOK_MS, HEARTBEAT_WAIT_MS, QUIET_MS, connectRanOut, decideDeafRelaunch, heartbeatWaitMs, launchedClaudePids, missingPluginFiles, pluginStillStarting } from '../lib/deaf-relaunch.mjs'
import { parseInstalledPluginRecord, parsePairingLock } from '../lib/keepalive-plan.mjs'
import { ATTACH_SCOPE_DIR_ENV, ATTACH_SCOPE_ENV } from '../lib/attach-scope.mjs'
import {
  MCP_CONFIG_FILE_NAME,
  parseMcpChannelServerName,
  readFolderIdentity,
} from '../lib/service-supervision.mjs'
import { WIN_PATH_HELPER_FILE, installWrapper } from '../lib/hoai-wrapper-install.mjs'
import {
  IDENTITY_FLAG,
  IDENTITY_REFRESH_TIMEOUT_MS,
  agentIdentityText,
  cleanIdentityName,
  fetchAgentIdentity,
  identityFilePath,
  identityLaunchArgs,
  identityNamesOfText,
  identityNoticePath,
  pairingFromCredentials,
  writePrivateText,
} from '../lib/agent-identity.mjs'
import { PROBE_TIMEOUT_MS, classifyFlagProbe } from '../lib/claude-binary.mjs'
import { RESTART_NOTICE_FILE_NAME, dropUnmadeRestartNotice, launchedRestartNotice, restampedRestartNotice } from '../lib/restart-notice.mjs'

/** Mirror of bgos-pair.mjs FOLDER_PIN_FILE_NAME / agent-credentials.ts
 *  FOLDER_PIN_FILE: the launch-folder pin whose number IS the assistant id. */
export const FOLDER_PIN_FILE = '.bgos-agent-id'

/** The unsubstituted plugin userConfig placeholder is not a real assistant id
 *  (mirror of the constant in bgos-pair.mjs / agent-credentials.ts). */
const ASSISTANT_ID_PLACEHOLDER = '${user_config.assistant_id}'

/** POSIX convention for "command not found". */
export const EXIT_NOT_FOUND = 127

/** A bare `hoai` that refuses to start because a live supervisor already owns
 *  this agent (the singleton guard). Distinct so a wrapper can tell "declined,
 *  already running" from a claude failure. */
export const EXIT_ALREADY_SUPERVISED = 3

/** A launch or relaunch that refuses because no channel spec could be resolved
 *  (the install method is undetermined and this folder publishes no .mcp.json).
 *  Distinct so a wrapper can tell "would have been deaf" from a claude crash. */
export const EXIT_CHANNEL_UNRESOLVED = 4

/** A launch that gave up waiting for an incumbent claude: INCUMBENT_WAIT_TIMEOUT_MS
 *  passed and a process still looked like it owned this folder. Distinct so a
 *  wrapper (and a KeepAlive) can tell "waited, then declined" from a claude
 *  crash, from the already-supervised refusal (3) and from an unresolved
 *  channel (4). It is the exit code the wait never had: before 2026-09-21 the
 *  wait had no end, so there was nothing to report. */
export const EXIT_INCUMBENT_TIMEOUT = 5

/** An UNATTENDED launch (HOAI_SUPERVISED=1 under bin/bgos-agent's run.sh, or
 *  --keep-alive under the Windows logon task) that only a person can unblock:
 *  no identity at all (pair this folder first), two agents and nothing saying
 *  which (choose one), or a folder that names two different agents. A launch
 *  in front of a person prints the same reason and waits for them; with nobody
 *  there, the honest outcome is to stop with a code a supervisor can count and
 *  a reason in launch-status, never a session that looks healthy while it
 *  waits for an answer nobody will give. */
export const EXIT_UNATTENDED_NEEDS_PERSON = 6

/** A supervised launch whose folder declares one agent while the service that
 *  started it was installed for another. Launching would bring up the folder's
 *  agent (a second session of it, somewhere else) under a supervisor that
 *  believes it is running a different one. */
export const EXIT_SUPERVISED_IDENTITY_MISMATCH = 7

/** A supervised posix launch with no `expect`: claude would sit on its first
 *  startup screen (the dev-channels warning shows on every launch) with
 *  nobody to answer it, looking alive and hearing nothing. */
export const EXIT_SUPERVISED_NO_EXPECT = 8

/** The supervised expect tail's three named failures (the gate block's
 *  outcomes, lib/gate-block.tcl): a startup screen hoai will not answer for
 *  anyone, claude exiting before its session was up, and a claude that came up
 *  signed out. Generation 1 spelled them 3, 4 and 5 in run.expect; those
 *  numbers already mean other things for hoai (above), so they moved here. */
export const EXIT_SUPERVISED_GATE = 9
export const EXIT_SUPERVISED_STARTUP_EXIT = 10
export const EXIT_SUPERVISED_SIGNED_OUT = 11

/** Exits that are not a rejected resume, so the one-shot fresh fallback must
 *  not spend itself on them: a fresh session meets the same screen, the same
 *  signed-out account. */
const SUPERVISED_NO_FRESH_RETRY = new Set([EXIT_SUPERVISED_GATE, EXIT_SUPERVISED_SIGNED_OUT])

/** HOAI_SUPERVISED=1: set by bin/bgos-agent's run.sh (supervisor generation 2)
 *  for a launch NOBODY is sitting in front of. Every path that would wait for a
 *  person exits with a named code and writes launch-status instead.
 *  HOAI_SUPERVISED_ASSISTANT_ID is the agent the service was installed for. */
export const SUPERVISED_ENV = 'HOAI_SUPERVISED'
export const SUPERVISED_ASSISTANT_ID_ENV = 'HOAI_SUPERVISED_ASSISTANT_ID'

/** The agent's Claude login, from hoai to the expect script it starts (the account rule,
 *  lib/gate-block.tcl): through the environment and never in the script, which is an argument of
 *  expect that any user of the computer can read in a process list. The script takes it out of the
 *  environment before it starts claude. */
export const GATE_LOGIN_ENV = 'HOAI_GATE_LOGIN'
/** In the agent's state dir: what a hoai a person started records when its gate copied the chat to the
 *  new login (Copy and Continue pressed, and the session came up). It never writes launch-status
 *  (lib/agent-restart.mjs tells the two kinds by that). */
export const ACCOUNT_LAUNCH_FILE_NAME = 'account-launch'

/** @param {Record<string, string | undefined> | undefined} env */
export function isSupervisedLaunch(env) {
  return String(env?.[SUPERVISED_ENV] ?? '') === '1'
}

/**
 * The environment claude (and expect, which starts it) is spawned with: hoai's
 * own, without SUPERVISED_ENV and SUPERVISED_ASSISTANT_ID_ENV (and GATE_LOGIN_ENV,
 * which only the launch itself may set). hoai is their
 * only reader, and inherited they made every `hoai` an agent's Bash tool ran
 * act as THIS agent's service: in another agent's folder it stopped with
 * identity-mismatch (7), in a pinless one with already-supervised (3), and
 * both overwrote this agent's launch-status. hoai's own env keeps them (a
 * relaunch resolves the service identity from them). Names are case
 * insensitive on win32, as Windows treats them. Never mutates `env`.
 * @param {Record<string, string | undefined> | undefined} env
 * @param {string} [platform]
 * @returns {Record<string, string>}
 */
export function childEnvWithoutSupervision(env, platform = process.platform) {
  const drop = new Set([SUPERVISED_ENV, SUPERVISED_ASSISTANT_ID_ENV, GATE_LOGIN_ENV])
  const out = {}
  for (const [key, value] of Object.entries(env ?? {})) {
    if (value === undefined) continue
    if (drop.has(platform === 'win32' ? key.toUpperCase() : key)) continue
    out[key] = value
  }
  return out
}

/** The service's assistant id (digits only), or ''. @param {Record<string, string | undefined> | undefined} env */
export function supervisedServiceId(env) {
  const value = String(env?.[SUPERVISED_ASSISTANT_ID_ENV] ?? '').trim()
  return /^\d+$/.test(value) ? value : ''
}

/** The remote compact state a supervised launch reports in launch-status: ON
 *  exactly when the session sits in tmux under the name the daemon will type
 *  /compact into (BGOS_TMUX_SESSION, lib/compact-inject.ts), else OFF with the
 *  reason run.sh had for running without tmux. */
export function compactStatus(env) {
  return String(env?.BGOS_TMUX_SESSION ?? '').trim() ? 'compact=on' : 'compact=off reason=no-tmux'
}

/** The message printed instead of relaunching on an unresolved channel. */
export function unresolvedChannelMessage(resolution) {
  const reason = String(resolution?.reason ?? '').trim() || 'no evidence of an install was found'
  return (
    `[hoai] STOPPING rather than relaunching: no channel could be resolved for this folder. ` +
    `${reason} Nothing was launched, because an agent on a guessed channel starts, reports ` +
    'Connected, and never receives a message.'
  )
}

// -- Small pure helpers -------------------------------------------------------

/** Is this pid alive on THIS host? Mirror of lib/update-readiness.ts
 *  defaultPidAlive: signal 0 probes without touching the process, EPERM means
 *  it exists under another user (still alive). Kept in plain JS because hoai
 *  runs under bare node and must not import the TS sources. */
export function defaultPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

/** How long reading one pid's command line may take. PowerShell's cold start
 *  is the slow one; ps answers at once. */
export const PID_COMMAND_LINE_TIMEOUT_MS = 10_000

/**
 * The command line and start time of `pid` on THIS host ({command,
 * startedAtMs}, either one null when it cannot be read), or null when nothing
 * can be read at all (the pid is gone, the query failed or timed out, `pid` is
 * not a pid). The query is lib/agent-inventory.mjs readLauncherProcesses, the
 * one the watcher's launcherLive uses, so hoai and the watcher judge a
 * supervisor.json pid the same way.
 * On Linux the reading also carries its start on the boot clock (read through
 * `opts.readFile`), which decideSupervisorArming compares with the file's
 * own boot stamp (review 3 F1).
 * @param {number} pid
 * @param {string} [platform]
 * @param {{ spawn?: typeof spawnSync, now?: number, readFile?: (path: string) => string | null }} [opts]
 * @returns {{ command: string | null, startedAtMs: number | null,
 *   boot?: { id: string, startedUptimeMs: number } } | null}
 */
export function defaultPidProcess(pid, platform = process.platform, opts = {}) {
  const run = opts.spawn ?? spawnSync
  const execSync = (file, args) => {
    const res = run(file, args, {
      encoding: 'utf8',
      timeout: PID_COMMAND_LINE_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    // A timed-out spawnSync reports status null: unreadable.
    return { code: typeof res?.status === 'number' ? res.status : 1, stdout: String(res?.stdout ?? '') }
  }
  const bootClock = () => readBootClock({ platform, readFile: opts.readFile ?? defaultReadText })
  return readLauncherProcesses({ platform, pids: [pid], execSync, now: opts.now ?? Date.now(), bootClock }).get(pid) ?? null
}

/** Best-effort text read; null when absent or unreadable. */
function defaultReadText(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

/** Best-effort directory listing; [] when missing or unreadable. */
function defaultListDir(path) {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}

/** Join dir + name preserving the dir's separator style, so a win32 path stays
 *  win32 and a posix path stays posix (detection is tolerant of both). */
export function joinDir(dir, name) {
  const base = String(dir ?? '').replace(/[\\/]+$/, '')
  if (!base) return String(name ?? '')
  const sep = base.includes('\\') || /^[A-Za-z]:$/.test(base) ? '\\' : '/'
  return `${base}${sep}${name}`
}

/** <home>/.bgos-agent in the home path's separator style. */
export function agentDir(home) {
  return joinDir(home, '.bgos-agent')
}

/** The numeric id in a <cwd>/.bgos-agent-id pin, or '' when absent or junk
 *  (mirror of readFolderPinId in lib/agent-credentials.ts). */
export function readFolderPin(cwd, readFile = defaultReadText) {
  const dir = String(cwd ?? '').trim()
  if (!dir) return ''
  const raw = readFile(joinDir(dir, FOLDER_PIN_FILE))
  if (raw == null) return ''
  const id = String(raw).trim()
  return /^\d+$/.test(id) ? id : ''
}

/** The trimmed BGOS_ASSISTANT_ID, with the unsubstituted placeholder ignored. */
export function configuredAssistantId(env) {
  const value = String(env?.BGOS_ASSISTANT_ID ?? '').trim()
  return value && value !== ASSISTANT_ID_PLACEHOLDER ? value : ''
}

/**
 * The line hoai adds when it launches the host's sole agent from a folder its
 * daemon will refuse: the agent's credentials file records a home elsewhere,
 * and the folder declares no pin, so the daemon's home check (lib/agent-
 * credentials.ts decideHomeBinding) refuses it and the agent does not answer
 * (board fc75c7c3). '' when there is no home, it is this folder, or the file
 * cannot be read. Reads homeDir and homeSource only; never the token. The
 * comparison mirrors normalizeHomeDir (a .mjs never imports a .ts here).
 */
export function soleAgentHomeNote({ home, assistantId, cwd, readFile = defaultReadText, platform = process.platform }) {
  const id = String(assistantId ?? '').trim()
  if (!id) return ''
  let creds = null
  try {
    creds = JSON.parse(String(readFile(joinDir(agentDir(home), `credentials-${id}.json`)) ?? ''))
  } catch {
    return ''
  }
  const homeDir = typeof creds?.homeDir === 'string' ? creds.homeDir.trim() : ''
  if (!homeDir) return ''
  const norm = (dir) => {
    const raw = String(dir ?? '').trim()
    const out = raw.replace(/[\\/]+$/, '') || raw.slice(0, 1)
    return platform === 'win32' || platform === 'darwin' ? out.toLowerCase() : out
  }
  if (norm(homeDir) === norm(cwd)) return ''
  const source =
    creds.homeSource === 'pairing'
      ? 'set by pairing'
      : creds.homeSource === 'pin'
        ? 'confirmed by a start from its pinned folder'
        : 'unconfirmed, recorded by plugin 0.64.3 or earlier'
  return (
    `[hoai] WARNING: this folder is not agent ${id}'s home (${homeDir}, ${source}), and it ` +
    `has no ${FOLDER_PIN_FILE}, so the agent's daemon will refuse to connect here and the agent ` +
    `will not answer. Run hoai from ${homeDir}, or pin this folder: echo ${id} > ${FOLDER_PIN_FILE}`
  )
}

/** The assistant ids that have a credentials-<id>.json in the agent dir,
 *  ascending (mirror of listPerAssistantIds in lib/agent-credentials.ts). */
export function listPairedAssistantIds(home, listDir = defaultListDir) {
  return listDir(agentDir(home))
    .map((name) => /^credentials-(\d+)\.json$/.exec(name)?.[1])
    .filter((found) => Boolean(found))
    .sort((a, b) => Number(a) - Number(b))
}

// -- Action routing -----------------------------------------------------------

/**
 * The flags that mean "bring this agent back as itself", all SYNONYMS of a
 * bare `hoai`. They exist because people type them: before this, `hoai -c`
 * printed the help and left the user with nothing to run.
 *
 * They are spelled after the claude flags on purpose, and they do NOT forward
 * those flags to claude. `claude --continue` resumes whatever conversation is
 * NEWEST in the folder, which on a shared fleet folder brought several agents
 * up as the same assistant, fought over one pairing and drained the account
 * (2026-08-23). The run path instead resumes THIS agent's own pinned session
 * id (see sessionArgsFor), which is what the user meant by "continue" anyway.
 */
export const RUN_RESUME_FLAGS = Object.freeze(['-c', '--continue', '--resume'])

/**
 * The flags that mean "start a genuinely NEW session for this agent". The
 * escape hatch for a conversation that is stuck or has grown too long: without
 * it, a user whose `hoai` always resumes has to fall back to the long raw
 * claude command line, which is the exact thing this command exists to avoid.
 * Still identity safe: a new session for THIS agent in THIS folder, launched
 * with the install-method-correct channel flag.
 */
export const RUN_FRESH_FLAGS = Object.freeze(['--new'])

/**
 * The flags that mean "launch now, do not wait for any other claude in this
 * folder". The escape hatch for the incumbent wait itself (2026-09-21): the
 * wait can only ever see what `ps` and `lsof` will tell it, and an owner who
 * knows the other process is not a conflict must be able to say so rather than
 * sit at a terminal reading the same notice every thirty seconds.
 */
export const RUN_FORCE_FLAGS = Object.freeze(['--force'])

/**
 * The flag that makes hoai itself the keep-alive loop (design section 4): the
 * Windows per agent logon task runs `hoai-core.mjs --keep-alive`, because
 * Windows has no launchd or systemd to bring claude back. With it, an exit of
 * claude on its own is followed by a relaunch of the SAME pinned session after
 * a backoff, instead of hoai returning (see decideKeepAliveBackoff).
 */
export const RUN_KEEP_ALIVE_FLAGS = Object.freeze(['--keep-alive'])

/**
 * Classify one token as a run flag: 'resume' (a synonym of bare `hoai`),
 * 'new' (force a fresh session), 'force' (skip the incumbent wait),
 * 'keep-alive' (relaunch claude after every exit of its own), or null (not a
 * run flag).
 * @param {unknown} token
 * @returns {'resume' | 'new' | 'force' | 'keep-alive' | null}
 */
export function classifyRunFlag(token) {
  const value = String(token ?? '')
    .trim()
    .toLowerCase()
  if (!value) return null
  if (RUN_RESUME_FLAGS.includes(value)) return 'resume'
  if (RUN_FRESH_FLAGS.includes(value)) return 'new'
  if (RUN_FORCE_FLAGS.includes(value)) return 'force'
  if (RUN_KEEP_ALIVE_FLAGS.includes(value)) return 'keep-alive'
  return null
}

/**
 * Peel the leading run flags off a token list. They COMBINE, because they are
 * about different things: --new picks the session, --force answers the
 * incumbent check, and `hoai --new --force` is a sensible thing to type after
 * a crash left both a stuck conversation and a process hoai cannot inspect.
 * Consuming a run of them (rather than exactly one) is also what keeps
 * `hoai --force --new` off the unknown-flag path, which prints the help.
 * @param {readonly string[]} tokens
 * @returns {{ rest: string[], fresh: boolean, force: boolean, keepAlive: boolean }}
 */
function collectRunFlags(tokens) {
  let fresh = false
  let force = false
  let keepAlive = false
  let index = 0
  while (index < tokens.length) {
    const kind = classifyRunFlag(tokens[index])
    if (!kind) break
    if (kind === 'new') fresh = true
    if (kind === 'force') force = true
    if (kind === 'keep-alive') keepAlive = true
    index += 1
  }
  return { rest: tokens.slice(index), fresh, force, keepAlive }
}

/**
 * Route argv to an action. The first token decides:
 *   (nothing) / run  -> run     doctor -> doctor     pair -> pair
 *   setup -> setup              logs -> logs         help / -h / --help -> help
 *   install-cli -> install-cli (put the hoai command on PATH)
 * A run flag (-c / --continue / --resume, --new, --force and --keep-alive)
 * routes to run, either as the first token or right after `run`; `fresh`,
 * `force` and `keepAlive` say which ones were given, and they combine.
 * `keepAlive` is present only when given, so every route that does not ask for
 * it keeps exactly the shape it always had.
 * An unknown first token that LOOKS like a pair code (BGOS-... / OC-...)
 * routes to pair with itself prepended, so `hoai BGOS-7F3A-2K` just works.
 * Anything else routes to help (with the tokens kept, so main can name them).
 * @param {readonly string[]} argv
 * @returns {{ action: 'run' | 'doctor' | 'pair' | 'setup' | 'logs' | 'install-cli' | 'help',
 *             rest: string[], fresh: boolean, force: boolean, keepAlive?: true }}
 */
export function resolveHoaiAction(argv) {
  const args = Array.isArray(argv) ? argv.map((value) => String(value ?? '')) : []
  const route = (action, rest, fresh = false, force = false, keepAlive = false) =>
    keepAlive ? { action, rest, fresh, force, keepAlive: true } : { action, rest, fresh, force }
  if (args.length === 0) return route('run', [])
  const first = args[0]
  const lowered = first.toLowerCase()
  const rest = args.slice(1)
  if (lowered === 'run') {
    const run = collectRunFlags(rest)
    return route('run', run.rest, run.fresh, run.force, run.keepAlive)
  }
  if (lowered === 'doctor') return route('doctor', rest)
  if (lowered === 'pair') return route('pair', rest)
  if (lowered === 'setup') return route('setup', rest)
  if (lowered === 'logs') return route('logs', rest)
  if (lowered === 'install-cli') return route('install-cli', rest)
  if (lowered === 'vault-host') return route('vault-host', rest)
  if (lowered === 'help' || lowered === '-h' || lowered === '--help') {
    return route('help', rest)
  }
  if (classifyRunFlag(first)) {
    const run = collectRunFlags(args)
    return route('run', run.rest, run.fresh, run.force, run.keepAlive)
  }
  if (/^(BGOS|OC)-/i.test(first)) return route('pair', [first, ...rest])
  return route('help', args)
}

// -- Which channel this folder's agent actually listens on --------------------

/**
 * The channel spec for a launch from `cwd`, and where it came from.
 *
 * Two sources, and the ORDER is the whole point:
 *
 *   1. The workspace itself. If <cwd>/.mcp.json declares an MCP server of ours,
 *      Claude Code loads that entry's channel as `server:<entry name>`. That is
 *      not a guess, it is what the folder publishes, so it wins.
 *   2. Install-method detection, unchanged, for a folder that declares nothing.
 *      That is the bootstrap-installed case: the marketplace branch of
 *      hoai-bootstrap writes NO .mcp.json, so there is nothing to read and the
 *      plugin's own location is the only evidence there is.
 *
 * Why the order had to change. Detection answers "where do the plugin FILES
 * live", which is a PROXY for "how will the channel be loaded", and the proxy
 * breaks on exactly the population this repo has: an agent whose identity and
 * channel live only in its folder's .mcp.json, on a machine that ALSO has the
 * marketplace plugin installed. Detection there says `marketplace`, hoai would
 * launch `plugin:hoai@hoai`, and the workspace publishes `bgos`: the session
 * comes up, `claude mcp list` says Connected, and not one inbound message is
 * ever delivered. Silent deafness, which is the 2026-08-21 failure signature.
 * It also made the restart advice ("/exit, then run hoai from the same folder")
 * quietly wrong for every bgos-agent and bgos-claim workspace, which is worse
 * than having no advice at all.
 *
 * Reading, not guessing, is also what makes a RENAMED server work: the spec is
 * the entry's actual name, so a workspace whose server is `atlas` launches
 * `server:atlas`.
 *
 * `conflict` (two of our servers in one .mcp.json) falls back to detection
 * rather than picking one, because there is no single right answer and the
 * fallback is at least today's behavior.
 *
 * A detection that comes back UNDETERMINED (running through npx on a machine
 * with no readable install record) yields `spec: ''`. That is not a failure to
 * paper over: launchArgsFor refuses it and buildRunPlan turns it into a
 * refusal the user can read and act on, because a guessed spec launches an
 * agent that reports Connected and hears nothing.
 *
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, home?: string,
 *   readFile?: (path: string) => string | null, scriptDir?: string }} [opts]
 * @returns {{ spec: string, source: 'workspace' | 'install-method',
 *             method: string, serverName: string, conflict: boolean, reason: string }}
 */
export function resolveChannelSpec({
  cwd = process.cwd(),
  env = process.env,
  home = homedir(),
  readFile = defaultReadText,
  scriptDir = '',
} = {}) {
  const detection = detectInstallMethod({
    scriptPath: joinDir(scriptDir, 'bgos-install-method.mjs'),
    env,
    home,
  })
  const declared = parseMcpChannelServerName(readFile(joinDir(cwd, MCP_CONFIG_FILE_NAME)))
  if (declared && declared !== 'conflict') {
    return {
      spec: `server:${declared}`,
      source: 'workspace',
      method: detection.method,
      serverName: declared,
      conflict: false,
      reason: '',
    }
  }
  return {
    spec: detection.channelSpec,
    source: 'install-method',
    method: detection.method,
    serverName: '',
    conflict: declared === 'conflict',
    reason: String(detection.reason ?? ''),
  }
}

/** True when a resolution names a channel we can actually launch on. */
export function isResolvedChannel(resolution) {
  return Boolean(String(resolution?.spec ?? '').trim())
}

/** The full claude argv prefix for a launch from `cwd`: the permissions flag
 *  plus the channel flag pair for the resolved spec. One place, so the launch
 *  path and the relaunch path can never disagree about the spec.
 *
 *  Throws on an unresolved spec rather than emitting a flag with an empty
 *  value: `--dangerously-load-development-channels ''` is precisely the silent
 *  misconnection this whole module exists to prevent. Check isResolvedChannel
 *  first and present the reason. */
export function launchArgsFor(resolution) {
  if (!isResolvedChannel(resolution)) {
    throw new Error(
      'launchArgsFor: no channel spec was resolved for this launch. Refuse the launch and show ' +
        'the reason instead of spelling an empty channel flag.',
    )
  }
  return ['--dangerously-skip-permissions', ...channelFlagArgsForSpec(resolution.spec)]
}

/** The human line explaining WHICH channel was chosen and why, or WHY none
 *  could be chosen. */
export function channelNote(resolution) {
  if (resolution.source === 'workspace') {
    return (
      `[hoai] channel ${resolution.spec} (declared by this folder's ${MCP_CONFIG_FILE_NAME}; ` +
      `install method ${resolution.method})`
    )
  }
  if (!isResolvedChannel(resolution)) {
    const reason = String(resolution?.reason ?? '').trim() || 'no evidence of an install was found'
    return `[hoai] install method: UNDETERMINED, so no channel could be chosen. ${reason}`
  }
  const conflictNote = resolution.conflict
    ? ` (this folder's ${MCP_CONFIG_FILE_NAME} declares MORE than one HOAI server, so it was ` +
      'not used; name exactly one to make the choice explicit)'
    : ''
  return `[hoai] install method: ${resolution.method}; channel ${resolution.spec}${conflictNote}`
}

// -- The run plan -------------------------------------------------------------

/**
 * Environment every hoai launch adds.
 *
 * CLAUDE_CODE_ENABLE_TODO_TOOLS=1 turns on the CLI's TaskCreate / TaskUpdate
 * tools, which are the ONLY source of the live Steps strip in the app. Without
 * it every other part of the activity rail works and the strip stays empty for
 * ever, which reads as a broken feature rather than a missing flag. The
 * bootstraps and bgos-agent have carried it since 0.40.0; hoai is the launcher
 * an agent folder actually starts with, day after day, and it did not.
 *
 * MCP_TIMEOUT is how long Claude Code waits for a plugin to connect. Its own 30 s
 * is too short for the first start after a boot, when the disk is still busy, and
 * an agent whose plugin did not connect hears nobody. Like every entry here it only
 * fills a gap: a value already in the environment stands.
 */
export const LAUNCH_ENV = Object.freeze({ CLAUDE_CODE_ENABLE_TODO_TOOLS: '1', MCP_TIMEOUT: String(CONNECT_LIMIT_MS) })

/**
 * The settings entries a CLONE launch must register, or null for a marketplace
 * one.
 *
 * Claude Code reads a plugin's own hooks/hooks.json only for an INSTALLED
 * plugin under the plugins cache. A clone reaches the session as an MCP server
 * entry in the workspace .mcp.json, which is not an installed plugin, so
 * nothing would ever read its hooks file and no activity would appear, with no
 * error to notice. The workspace settings file IS read. A marketplace install
 * already has the rail and must be skipped, or every event fires twice.
 */
export function hookRegistrationFor({ cwd, scriptDir, method }) {
  if (String(method ?? '') === 'marketplace') return null
  const forwarderPath = joinDir(scriptDir, 'hoai-hook.mjs')
  if (!String(scriptDir ?? '').trim()) return null
  return {
    settingsPath: joinDir(joinDir(cwd, '.claude'), 'settings.local.json'),
    forwarderPath,
  }
}

/**
 * The bin folder whose hooks a launch from `cwd` should register: that of the
 * checkout the folder's own .mcp.json starts (lib/clone-hooks.mjs
 * declaredCheckout: its server.ts, or the wrapper's --plugin-dir), when that is
 * an absolute path holding a forwarder; else this launcher's own bin. The hooks
 * talk to the daemon that checkout runs, and the daemon's own boot
 * registration (board row f83db4b7) writes that checkout's hooks too: a launch
 * that wrote its OWN checkout's instead had the two rewriting each other's
 * block on every launch whenever `hoai` came from another checkout.
 * @param {{ cwd: string, scriptDir: string, serverName: string,
 *   readFile: (path: string) => string | null, exists: (path: string) => boolean }} input
 */
export function hookScriptDirFor({ cwd, scriptDir, serverName, readFile, exists }) {
  if (!serverName) return scriptDir
  const served = declaredCheckout(readFile(joinDir(cwd, MCP_CONFIG_FILE_NAME)), serverName)
  if (!/^([A-Za-z]:[\\/]|[\\/])/.test(served)) return scriptDir
  const bin = joinDir(served.replace(/[\\/]+$/, ''), 'bin')
  return exists(joinDir(bin, 'hoai-hook.mjs')) ? bin : scriptDir
}

/**
 * The bin folder of the plugin Claude Code starts the channel from now, for a launch from `cwd`. A marketplace
 * update lands in a folder of its own, and a launcher outlives it (it only starts claude again): in the folder the
 * launcher runs from, a plugin that is whole again reads as broken for good, and a broken one as whole. So it is the
 * folder installed_plugins.json names, as the Helper reads it. A clone, and a record nobody can read: scriptDir.
 * @param {{ cwd: string, env: Record<string, string | undefined>, home: string, scriptDir: string,
 *   readFile: (path: string) => string | null }} input
 */
function channelBinDir({ cwd, env, home, scriptDir, readFile }) {
  if (resolveChannelSpec({ cwd, env, home, readFile, scriptDir }).method !== 'marketplace') return scriptDir
  const root = parseInstalledPluginRecord(readFile(installedPluginsPath(claudeConfigDir({ env, home }))))?.installPath
  return root ? joinDir(root, 'bin') : scriptDir
}

/**
 * Name the agent this launch is for in the env claude (and so the HOAI daemon
 * claude starts) inherits: HOAI_ATTACH_SCOPE (lib/attach-scope.mjs, board row
 * bab90cdb, design BGOS #1244). The daemon compares it with the agent it
 * resolves, so a session launched for one agent never quietly attaches as
 * another. Unlike the rest of the plan's env, an inherited value is
 * OVERRIDDEN: a `hoai` run from an agent's Bash tool inherits that agent's
 * scope, and passing it down would scope this launch to the wrong agent. With
 * no agent to name, an inherited scope is removed for the same reason.
 * HOAI_ATTACH_SCOPE_DIR names the folder launched, the same way.
 * @param {Record<string, string | undefined>} env
 * @param {string | undefined} scope
 * @param {string} [dir]
 */
export function applyAttachScope(env, scope, dir) {
  const id = String(scope ?? '').trim()
  if (/^\d{1,12}$/.test(id)) env[ATTACH_SCOPE_ENV] = id
  else delete env[ATTACH_SCOPE_ENV]
  // The folder this launch is for, set even when no agent can be named: it is
  // how the daemon tells "hoai launched me here" from a scope a child carried
  // into another folder (inherited, so not this session's).
  const folder = String(dir ?? '').trim()
  if (folder) env[ATTACH_SCOPE_DIR_ENV] = folder
  else delete env[ATTACH_SCOPE_DIR_ENV]
}

/**
 * Decide HOW a bare `hoai` launches the agent from this folder.
 *
 * The channel flag comes from install-method detection (the sibling
 * bgos-install-method.mjs is the evidence path). Identity precedence mirrors
 * the daemon's own resolver (lib/agent-credentials.ts):
 *   1. a <cwd>/.bgos-agent-id folder pin: launch is safe, the daemon
 *      self-resolves from the pin, NO env var needed;
 *   2. an explicit BGOS_ASSISTANT_ID env pin: also safe;
 *   3. neither, on a SUPERVISED launch (HOAI_SUPERVISED=1) whose service
 *      names its agent (HOAI_SUPERVISED_ASSISTANT_ID): that agent, handed to
 *      the daemon as BGOS_ASSISTANT_ID in the plan's env;
 *   4. none of those, and MORE THAN ONE credentials-<id>.json under
 *      <home>/.bgos-agent: refuse with both remedies, because the daemon
 *      would refuse to boot for the same reason and a launch that dies at
 *      boot is worse than a clear message here;
 *   5. none of those, and zero or one paired agent: launch, the daemon resolves it.
 * @param {{
 *   cwd?: string,
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   readFile?: (path: string) => string | null,
 *   exists?: (path: string) => boolean,
 *   listDir?: (path: string) => string[],
 *   scriptDir?: string,
 * }} [opts]
 * @returns {{ ok: true, command: 'claude', args: string[], note: string,
 *             env: Record<string, string>, attachScope: string, attachScopeDir: string,
 *             hooks: { settingsPath: string, forwarderPath: string } | null,
 *             detection: { method: string, channelSpec: string, pluginRoot: string } }
 *         | { ok: false, reason: string,
 *             code: 'channel-unresolved' | 'identity-conflict' | 'identity-ambiguous' }}
 *
 * `code` names the refusal for an unattended launch (HOAI_SUPERVISED), which
 * writes it to launch-status instead of waiting for someone to read `reason`.
 */
export function buildRunPlan({
  cwd = process.cwd(),
  env = process.env,
  home = homedir(),
  readFile = defaultReadText,
  exists = existsSync,
  listDir = defaultListDir,
  scriptDir = '',
} = {}) {

  // The channel: what this FOLDER publishes if it publishes anything, else
  // install-method detection. See resolveChannelSpec for why that order.
  //
  // BOTH specs travel on --dangerously-load-development-channels; only the spec
  // differs. A comment here once said marketplace installs use the approved
  // --channels flag and only a clone needs the dangerous one. That was never
  // what this code does, and it is not true: verified live on 2.1.239,
  // --channels loads a marketplace plugin's tools promptlessly, `claude mcp
  // list` even reports Connected, and it wires NO inbound delivery for a
  // channel that is not on Anthropic's allowlist (HOAI is not, yet). It is a
  // third silent-drop vector, and a comment recommending it is how someone
  // re-introduces the bug while believing they follow the design.
  const resolution = resolveChannelSpec({ cwd, env, home, readFile, scriptDir })
  // No channel, no launch. This is the loud half of the 2026-08-24 fix: when
  // this folder publishes no .mcp.json AND the install method is undetermined
  // (hoai reached through npx, whose temp directory is not an install), the
  // only honest outcome is a refusal naming what to do. Launching on a guessed
  // spec would start a session that reports Connected and hears nothing, which
  // is the failure a user cannot see and cannot report.
  if (!isResolvedChannel(resolution)) {
    return {
      ok: false,
      code: 'channel-unresolved',
      reason:
        `${String(resolution.reason ?? '').trim() || 'the install method could not be determined'} ` +
        'hoai will not launch on a guessed channel: a wrong one starts an agent that looks ' +
        'connected and never receives a message.',
    }
  }
  const detection = {
    method: resolution.method,
    channelSpec: resolution.spec,
    pluginRoot: detectInstallMethod({
      scriptPath: joinDir(scriptDir, 'bgos-install-method.mjs'),
      env,
      home,
    }).pluginRoot,
  }
  const args = launchArgsFor(resolution)
  const methodLine = channelNote(resolution)
  // What the launch needs BESIDES the argv: the task tools flag, and (for a
  // clone) the hook entries that carry the activity rail into the session.
  const launchEnv = { ...LAUNCH_ENV }
  const hooks = hookRegistrationFor({
    cwd,
    scriptDir: hookScriptDirFor({ cwd, scriptDir, serverName: resolution.serverName, readFile, exists }),
    method: resolution.method,
  })

  const declared = folderIdentity(cwd, readFile)
  if (declared.conflict) {
    // Two sources naming two agents is not a missing pin, and saying so would
    // send the user to fix the wrong thing.
    return {
      ok: false,
      code: 'identity-conflict',
      reason:
        `this folder declares TWO different assistant ids (${FOLDER_PIN_FILE} and ` +
        `${MCP_CONFIG_FILE_NAME} disagree, or two ${MCP_CONFIG_FILE_NAME} servers name different ` +
        'ids). hoai will not guess which agent this folder is: make them agree, then re-run.',
    }
  }
  if (declared.id) {
    const via =
      declared.source === 'mcp'
        ? `the BGOS_ASSISTANT_ID this folder's ${MCP_CONFIG_FILE_NAME} declares`
        : `the ${FOLDER_PIN_FILE} folder pin`
    return {
      ok: true,
      command: 'claude',
      args,
      env: launchEnv,
      attachScope: declared.id,
      attachScopeDir: cwd,
      hooks,
      detection,
      note:
        `${methodLine}\n` +
        `[hoai] launching as assistant ${declared.id} via ${via}; ` +
        `no BGOS_ASSISTANT_ID env pin is needed, the daemon self-resolves from this folder.`,
    }
  }

  const envId = configuredAssistantId(env)
  if (envId) {
    return {
      ok: true,
      command: 'claude',
      args,
      env: launchEnv,
      attachScope: envId,
      attachScopeDir: cwd,
      hooks,
      detection,
      note: `${methodLine}\n[hoai] launching as assistant ${envId} (BGOS_ASSISTANT_ID env pin).`,
    }
  }

  // A SUPERVISED launch knows its agent even when the folder does not: the
  // service was installed for HOAI_SUPERVISED_ASSISTANT_ID. Asked BEFORE the
  // multi-agent refusal below, which otherwise stopped a pinless folder on a
  // host with two paired agents (identity-ambiguous, exit 6) before that id
  // was ever consulted, so run.sh lapped on a folder it was installed for. The
  // id also goes into the launch env as BGOS_ASSISTANT_ID, because the daemon
  // claude starts reads its identity from there and refuses to boot unpinned
  // on a multi-agent host for the same reason. Only when the folder declares
  // nothing: a folder that names ANOTHER agent was answered above, and
  // superviseClaude stops that launch as identity-mismatch (exit 7).
  const serviceId = isSupervisedLaunch(env) ? supervisedServiceId(env) : ''
  if (serviceId) {
    return {
      ok: true,
      command: 'claude',
      args,
      env: { ...launchEnv, BGOS_ASSISTANT_ID: serviceId },
      attachScope: serviceId,
      attachScopeDir: cwd,
      hooks,
      detection,
      note:
        `${methodLine}\n[hoai] launching as assistant ${serviceId}, the agent this supervisor was ` +
        `installed for (${SUPERVISED_ASSISTANT_ID_ENV}); this folder declares none, so the daemon ` +
        `is handed BGOS_ASSISTANT_ID=${serviceId}.`,
    }
  }

  const explicitPath = String(env.BGOS_CREDENTIALS_PATH ?? '').trim()
  const ids = explicitPath ? [] : listPairedAssistantIds(home, listDir)
  if (ids.length > 1) {
    // Short mirror of lib/agent-credentials.ts formatCredentialsRefusal: the
    // daemon itself refuses to boot unpinned on a multi-agent host.
    return {
      ok: false,
      code: 'identity-ambiguous',
      reason:
        `this host has ${ids.length} paired agents (ids: ${ids.join(', ')}) and this folder ` +
        `declares no assistant (no ${FOLDER_PIN_FILE} pin and no BGOS_ASSISTANT_ID in ` +
        `${MCP_CONFIG_FILE_NAME}), so hoai cannot tell which one to launch. ` +
        `Run hoai from the agent's own folder (pairing bakes the pin there, and ` +
        `bgos-agent / bgos-claim write the id into ${MCP_CONFIG_FILE_NAME}), ` +
        `or set BGOS_ASSISTANT_ID=${ids[0]} in this agent's environment.`,
    }
  }
  // Claude applies the marketplace configuration after this plan. Without an
  // explicit identity, hand over the launch folder and let the daemon resolve
  // its agent from that effective configuration. A credentials guess here can
  // conflict with the configured agent and make a valid launch go dormant.
  const legacyPath = joinDir(agentDir(home), 'credentials.json')
  const legacy = explicitPath ? null : readFile(legacyPath)
  const homeNote = ids.length === 1 && !explicitPath && legacy === null && !exists(legacyPath)
    ? soleAgentHomeNote({ home, assistantId: ids[0], cwd, readFile }) : ''
  const identityLine =
    explicitPath || legacy !== null || exists(legacyPath)
      ? `[hoai] launching with ${explicitPath ? 'explicit' : 'legacy'} credentials available; the daemon self-resolves from its effective configuration.`
      : ids.length === 1
      ? `[hoai] this host has one paired agent (assistant ${ids[0]}); the daemon self-resolves from its effective configuration.` +
        (homeNote ? `\n${homeNote}` : '')
      : `[hoai] no pairing on this host yet; if the agent cannot connect, run: hoai pair <CODE> (code from the HOAI app).`
  return {
    ok: true,
    command: 'claude',
    args,
    env: launchEnv,
    attachScope: '',
    attachScopeDir: cwd,
    hooks,
    detection,
    note: `${methodLine}\n${identityLine}`,
  }
}

// -- The supervise loop (one-click updates) -----------------------------------

/** Mirror of lib/update-readiness.ts SUPERVISOR_FILE / RESTART_MARKER_FILE:
 *  the daemon detects and pokes this launcher through these two files in the
 *  agent's state dir (~/.bgos-agent/<id>/). Pinned by
 *  test/update-readiness.test.ts, which imports both sides. */
export const SUPERVISOR_FILE_NAME = 'supervisor.json'
export const RESTART_MARKER_FILE_NAME = 'restart-requested.json'
/** Mirror of lib/update-readiness.ts KEEPALIVE_MARKER_FILE: what a keepalive
 *  SCRIPT (not this launcher) declares so the daemon can accept it as a
 *  restart authority. Pinned by test/update-readiness.test.ts. */
export const KEEPALIVE_MARKER_FILE_NAME = 'keepalive.json'
/** The agent's pinned resume identity (GAP 1: identity-safe relaunch). A UUID
 *  minted once and stored here so every (re)launch resumes THIS agent's own
 *  session by id, never `--continue` (newest-in-shared-cwd, the identity bleed
 *  that caused the 2026-08-23 fleet incident). */
export const SESSION_ID_FILE_NAME = 'session-id'
/** A fresh session this launcher started and will pin once it outlives the
 *  health window: {sessionId, startedAt}. On disk from its spawn, so a launcher
 *  that dies or stops ticking inside that window (agent 867) does not take it
 *  along: the next launch pins it when its transcript proves it lived on
 *  (decidePendingPin). */
export const PENDING_PIN_FILE_NAME = 'session-id.pending'

/** Taking over a holder that supervises nothing (board row fabeef45, agent
 *  867). The holder must stay idle for the whole confirm window, read every
 *  poll, before anything is sent: a launcher between two children (a marker
 *  relaunch, the fresh retry) has one again within a second. Then SIGTERM, and
 *  SIGKILL when it is still there after the TERM wait. One launcher at a time
 *  takes over (the lock beside supervisor.json); a lock older than its stale
 *  age, empty, unreadable, or whose launcher is gone, was left by a takeover
 *  that died. */
export const TAKEOVER_CONFIRM_MS = 10_000
export const TAKEOVER_POLL_MS = 1_000
export const TAKEOVER_TERM_WAIT_MS = 5_000
export const TAKEOVER_KILL_WAIT_MS = 3_000
export const TAKEOVER_LOCK_SUFFIX = '.takeover'
export const TAKEOVER_LOCK_STALE_MS = 2 * 60_000
/** How long past its time a declared relaunch deadline (relaunchBy, written
 *  for the keep-alive backoff) still counts. */
export const RELAUNCH_DEADLINE_SLACK_MS = 30_000

/** Marker-triggered relaunch budget: 3 per rolling hour. A daemon stuck in
 *  an update-crash loop must not bounce the session forever. */
export const MAX_RELAUNCHES_PER_WINDOW = 3
/** Health relaunches (an unproven gate, no channel heartbeat) have a budget of their own, 3 per
 *  rolling hour too: a gate that keeps failing must never use up the update restarts, nor an update
 *  loop the relaunches that bring a broken launch back (board row 31583f86). */
export const MAX_HEALTH_RELAUNCHES_PER_WINDOW = 3
export const RELAUNCH_WINDOW_MS = 60 * 60 * 1000
export const MARKER_POLL_MS = 3000

/** How long a relaunched session must survive to count as healthy. A resumed
 *  relaunch that dies faster than this (non-zero) is treated as a rejected
 *  resume and retried once as a fresh session, so the supervisor never leaves
 *  the agent dead after its own kill. Mirrors the tmux/expect keepalive.sh
 *  "resumed session died in <25s, retrying fresh" window. */
export const RELAUNCH_HEALTHY_MS = 25_000

/** <statedir>/launch-status: ONE line saying how the most recent launch went,
 *  shared by every writer (bin/bgos-agent run.sh, the supervised expect tail
 *  below, and this loop), and read by `hoai-agent status` and the WEDGED line. */
export const LAUNCH_STATUS_FILE_NAME = 'launch-status'

/** The local `YYYY-MM-DD HH:MM:SS` stamp every launch-status writer uses (the
 *  Tcl side spells it `clock format ... {%Y-%m-%d %H:%M:%S}`, run.sh `date`). */
export function launchStatusStamp(at = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return (
    `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ` +
    `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`
  )
}

/**
 * One launch-status line: `<stamp> outcome=<outcome> key=value ...`. A value
 * with a space is double quoted; quotes and line breaks inside it are dropped,
 * because the file is ONE line by contract and a reader splits on spaces. A list is written as the
 * gate writes it: `answered=[account copy]`.
 * @param {{ outcome: string, fields?: Record<string, string | number | string[]>, at?: Date }} input
 * @returns {string}
 */
export function launchStatusLine({ outcome, fields = {}, at = new Date() }) {
  const parts = [`outcome=${outcome}`]
  for (const [key, raw] of Object.entries(fields)) {
    if (Array.isArray(raw)) {
      parts.push(`${key}=[${raw.join(' ')}]`)
      continue
    }
    const value = String(raw ?? '').replace(/["\r\n]+/g, ' ').trim()
    parts.push(/\s/.test(value) ? `${key}="${value}"` : `${key}=${value}`)
  }
  return `${launchStatusStamp(at)} ${parts.join(' ')}`
}

/**
 * What launch-status says about the account question at a start on Windows (lib/account-keys.mjs), in
 * the words the start up gate uses for it on macOS and Linux. Null when that screen never came.
 * @param {import('../lib/account-keys.mjs').AccountResult} came
 * @returns {{ outcome: string, fields: Record<string, string | string[]> } | null}
 */
export function accountLaunchStatus({ outcome, gate, why, answered, words }) {
  if (outcome === 'answered') return { outcome: 'live', fields: { answered } }
  if (gate === null) return null
  // held: the question is up and nobody here answered it (another walk kept the console).
  // ON PURPOSE NOT what macOS and Linux do with the same screen. There the supervised tail ends a claude
  // whose gate went unanswered, and a refused account screen counts as the third try at once (gate-held:),
  // so the Helper's check up finds no claude and only reports the failed launch. Here claude is left
  // running on its question, for a person who opens the agent's window, and these words go to
  // launch-status beside a live claude. The check up reads that as a stuck screen (watcher-checkup
  // stuckScreen, agent-checkup C5) and may restart the agent: once in 30 minutes, 3 times, then failed,
  // and each new start meets the same question. hoai itself does not start it again (accountHeld).
  const named = outcome === 'refused' ? 'gate-refused' : outcome === 'stuck' || outcome === 'held' ? 'gate-selection-stuck' : 'gate-unreadable'
  return { outcome: `${named}:${gate}`, fields: { why: why.replaceAll('_', '-'), answered, screen: words } }
}

/** How long the channel must have been up before the Windows watch for the account question may end. */
const ACCOUNT_WATCH_AFTER_UP_MS = 30_000

/** --keep-alive backoff (design section 4): 5 s, 10 s, 20 s, 40 s, then 60 s
 *  for every further quick exit, back to 5 s once a session has stayed up for
 *  KEEP_ALIVE_HEALTHY_RESET_MS. Fast enough that a one-off crash costs seconds,
 *  slow enough that an agent that cannot start does not burn the machine (or
 *  the account) relaunching claude in a tight loop. */
export const KEEP_ALIVE_BACKOFF_BASE_MS = 5_000
export const KEEP_ALIVE_BACKOFF_CAP_MS = 60_000
export const KEEP_ALIVE_HEALTHY_RESET_MS = 10 * 60 * 1000

/** A crash loop: CRASH_LOOP_EXITS or more exits inside CRASH_LOOP_WINDOW_MS.
 *  Recorded in launch-status so it is visible, not silent (fact 5 is this
 *  exact failure in the watcher: a loop every 5 s that nobody heard about). */
export const CRASH_LOOP_EXITS = 3
export const CRASH_LOOP_WINDOW_MS = 5 * 60 * 1000

/**
 * The keep-alive backoff. `streak` is how many relaunches the current run of
 * unhealthy exits has already cost; `ranMs` how long the session that just
 * exited stayed up. A session that stayed up KEEP_ALIVE_HEALTHY_RESET_MS ends
 * the streak, so the next wait is the first step again. Junk in, first step
 * out: never NaN, never less than 5 s, never more than 60 s.
 * @param {{ streak: number, ranMs: number, healthyResetMs?: number }} input
 * @returns {{ delayMs: number, streak: number }}
 */
export function decideKeepAliveBackoff({ streak, ranMs, healthyResetMs = KEEP_ALIVE_HEALTHY_RESET_MS }) {
  const prior = Number.isFinite(streak) && streak > 0 ? Math.floor(streak) : 0
  const healthy = Number.isFinite(ranMs) && ranMs >= healthyResetMs
  const step = healthy ? 0 : prior
  // The exponent is clamped so a streak of a million never computes 2 ** 1e6.
  const delayMs = Math.min(KEEP_ALIVE_BACKOFF_BASE_MS * 2 ** Math.min(step, 16), KEEP_ALIVE_BACKOFF_CAP_MS)
  return { delayMs, streak: step + 1 }
}

/**
 * Is the agent in a crash loop? `exitsAt` are the exit times the caller keeps
 * (the current one included); `recent` is the pruned window to keep for next
 * time. An exit exactly CRASH_LOOP_WINDOW_MS ago has left the window.
 * @param {{ exitsAt: readonly number[], now: number, windowMs?: number, threshold?: number }} input
 * @returns {{ crashLoop: boolean, recent: number[] }}
 */
export function decideCrashLoop({ exitsAt, now, windowMs = CRASH_LOOP_WINDOW_MS, threshold = CRASH_LOOP_EXITS }) {
  const recent = (Array.isArray(exitsAt) ? exitsAt : []).filter(
    (at) => Number.isFinite(at) && at <= now && now - at < windowMs,
  )
  return { crashLoop: recent.length >= threshold, recent }
}

/**
 * The assistant id this launch supervises: folder pin, else env pin, else
 * this host's sole paired agent, else '' (supervision off, launch exactly as
 * before). Mirrors buildRunPlan's identity precedence; ids are digits-only
 * (the state dirs are numeric), anything else disables supervision.
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, home?: string,
 *   readFile?: (path: string) => string | null, listDir?: (path: string) => string[] }} [opts]
 */
export function superviseAssistantId({
  cwd,
  env = {},
  home = homedir(),
  readFile = defaultReadText,
  listDir = defaultListDir,
} = {}) {
  const pinned = readFolderDeclaredId(cwd, readFile) || configuredAssistantId(env)
  if (pinned) return /^\d+$/.test(pinned) ? pinned : ''
  const ids = listPairedAssistantIds(home, listDir)
  return ids.length === 1 ? ids[0] : ''
}

/**
 * The assistant id THIS FOLDER declares, from either source of truth: the
 * `.bgos-agent-id` pin, or `.mcp.json`'s BGOS_ASSISTANT_ID.
 *
 * Why the second source matters here and not in the daemon: Claude Code
 * injects an MCP server entry's `env` block into the DAEMON's process
 * environment, so `configuredAssistantId(env)` finds the id there. `hoai` runs
 * OUTSIDE claude, launching it, so the launcher's own environment never
 * contains it. An agent installed by `bgos-agent install --key --user` or by
 * `bgos-claim` has its id only in `.mcp.json` and no `credentials-<id>.json`
 * at all, so every launcher-side reader that consulted the pin and the env
 * came back empty for it: `hoai` refused to launch it on a multi-agent host,
 * supervision was skipped so it had no launcher restart authority, and its
 * logs were keyed `unknown`.
 *
 * '' for a folder that declares nothing, and '' for a folder that declares two
 * DIFFERENT ids: an identity that cannot be established must not be launched,
 * supervised or logged under a guess. Callers that can say something useful
 * about the conflict check `.conflict` themselves.
 *
 * @param {string} cwd
 * @param {(path: string) => string | null} [readFile]
 * @returns {string}
 */
export function readFolderDeclaredId(cwd, readFile = defaultReadText) {
  return folderIdentity(cwd, readFile).id ?? ''
}

/** The full verdict, for callers that report WHERE the identity came from. */
export function folderIdentity(cwd, readFile = defaultReadText) {
  return readFolderIdentity(cwd, readFile)
}

/** supervisor.json body: what the daemon validates before trusting this
 *  launcher as a restart authority (the pid must still be alive and the
 *  relaunch capability must be declared). `boot` is the boot clock read with
 *  `startedAt` (lib/agent-inventory.mjs readBootClock, Linux only, review 3
 *  F1): it lets a reader prove this pid is still the writer on the clock ps
 *  measures etime with, which a wall clock step does not move. Written only
 *  when there is one.
 * `relaunchBy` (ISO) is written only while the launcher is between two
 * children on purpose, the keep-alive backoff: it has no child then, and
 * says by when it will have one again (holderActivity).
 * @param {number} pid
 * @param {string} startedAt
 * @param {{ id: string, uptimeMs: number } | null} [boot]
 * @param {{ relaunchBy?: string }} [extra]
 * @returns {string} */
export function supervisorFileBody(pid, startedAt, boot = null, { relaunchBy } = {}) {
  return JSON.stringify({ pid, capabilities: ['relaunch'], startedAt, ...(boot ? { boot } : {}), ...(relaunchBy ? { relaunchBy } : {}) })
}

/**
 * keepalive.json body: what a keepalive SCRIPT declares so the daemon inside
 * the session it launched can accept it as a restart authority
 * (lib/update-readiness.ts parseKeepaliveMarker validates exactly this).
 *
 * Unlike supervisor.json, the pid here is not the only reading that matters:
 * a keepalive starts claude inside a detached tmux, so its own pid is nowhere
 * in the daemon's ancestry and cannot prove ownership. `claudePid` is the
 * proof AND the restart target, so it is required.
 *
 * `boot` is the boot clock read with `startedAt` (supervisorFileBody says why),
 * written only when there is one.
 *
 * @param {{ pid: number, claudePid: number, tmuxSession?: string | null,
 *   startedAt: string, boot?: { id: string, uptimeMs: number } | null }} opts
 * @returns {string}
 */
export function keepaliveMarkerBody({ pid, claudePid, tmuxSession, startedAt, boot = null }) {
  return JSON.stringify({
    kind: 'keepalive',
    pid,
    claudePid,
    tmuxSession: tmuxSession ?? null,
    capabilities: ['relaunch'],
    startedAt,
    ...(boot ? { boot } : {}),
  })
}

/**
 * Pure relaunch budget: prior marker-relaunch timestamps plus now in,
 * decision out. `recent` is the pruned rolling window the caller keeps.
 * @param {readonly number[]} relaunchesAt
 * @param {number} now
 * @param {number} [max] the budget; health relaunches pass MAX_HEALTH_RELAUNCHES_PER_WINDOW
 * @returns {{ allow: boolean, recent: number[] }}
 */
export function decideMarkerRelaunch(relaunchesAt, now, max = MAX_RELAUNCHES_PER_WINDOW) {
  const recent = (Array.isArray(relaunchesAt) ? relaunchesAt : []).filter(
    (at) => Number.isFinite(at) && now - at < RELAUNCH_WINDOW_MS,
  )
  return { allow: recent.length < max, recent }
}

/**
 * Whether a restart marker was written for a saved brain (server.ts
 * actOnBrainFrame writes `reason: 'brain_changed'`). Such a relaunch is a
 * person's Save, not an update, so it is outside the marker budget (review
 * rvproviderfix3 F1): the daemon writes one per saved version only. Any other
 * body, junk included, is an ordinary marker.
 * @param {string | null | undefined} raw
 * @returns {boolean}
 */
export function isBrainRestartMarker(raw) {
  try {
    return JSON.parse(String(raw ?? ''))?.reason === 'brain_changed'
  } catch {
    return false
  }
}

/**
 * The singleton guard's decision: given the CURRENT supervisor.json body (raw,
 * or null when absent), our own pid, and a pid-liveness probe, decide whether
 * this launch may arm as the restart authority for the agent.
 *
 * A second `hoai` in the same folder (a stray terminal, a launcher plus a
 * manual run) would otherwise produce two claude sessions AND two supervisors
 * racing the same marker. A restart authority must be a singleton per agent.
 *
 * Fails toward NOT double-launching a LIVE owner, but never wedges on junk:
 *   - absent/empty body                         -> arm (nothing owns it)
 *   - a valid authority (integer pid + 'relaunch' cap) whose pid is ALIVE, is
 *     not our own, and is still the launcher that
 *     wrote the file (isSupervisorWriter)       -> refuse, name the owner
 *   - our own pid, a dead pid, a live pid that is
 *     not that writer, malformed json, or a body
 *     without the relaunch capability           -> arm and reclaim (a crashed
 *                                                  prior run left a stale file)
 *
 * The pid identity is the writer's, not just "a hoai": it started no later
 * than the file's startedAt (plus a minute of slack; on Linux on the boot
 * clock the file also records, so a wall clock step after the stamp changes
 * nothing, review 3 F1) and runs hoai-core.mjs as its script. The record the agent's daemon writes for a declared marker
 * launcher (BGOS_SUPERVISOR_KIND=launcher) names the daemon's own pid, a
 * `bun server.ts`: its start alone proves it, and while it lives a bespoke
 * launcher owns the agent (a second session here is G11). A launcher that dies without its finally block (a power cut, a
 * panic, a SIGKILL, a Windows logoff) leaves the file behind, and after a
 * reboot its pid can belong to any process, another agent's hoai or tmux
 * server included: refusing behind it kept the agent down, lap after lap of
 * exit 3, for as long as that process ran. What cannot be read (pidProcess
 * answers null, and the default when no reader is given does) keeps the
 * liveness answer.
 *
 * A live writer is not yet a supervisor (board row fabeef45, kc-server agent
 * 867: two days down, 5,393 restarts of exit 3). Its loop can stop, and then
 * its claude is a zombie nobody reaps or relaunches. So a holder proven to be
 * a hoai launcher is asked for its children (holderChildren, holderActivity):
 * one with no live child and no relaunch deadline comes back with
 * `takeover: true`, which superviseClaude confirms over a window and then
 * acts on. Children that cannot be read (the default) keep the claim.
 * @param {{ existingRaw: string | null | undefined, ownPid: number,
 *   pidAlive?: (pid: number) => boolean,
 *   pidProcess?: (pid: number) => { command: string | null, startedAtMs: number | null } | null,
 *   holderChildren?: (pid: number) => Array<{ zombie: boolean, startedAtMs?: number | null }> | null,
 *   now?: number }} params
 * @returns {{ arm: true, reclaimedStale?: true } | { arm: false, ownerPid: number,
 *   takeover?: true, reason?: 'claude-zombie' | 'no-child' }}
 */
export function decideSupervisorArming({
  existingRaw,
  ownPid,
  pidAlive = defaultPidAlive,
  pidProcess = () => null,
  holderChildren = () => null,
  holderInFolder = () => null,
  now = Date.now(),
}) {
  if (existingRaw == null || String(existingRaw).length === 0) return { arm: true }
  let parsed
  try {
    parsed = JSON.parse(String(existingRaw))
  } catch {
    return { arm: true, reclaimedStale: true }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { arm: true, reclaimedStale: true }
  }
  const pid = parsed.pid
  const capabilities = Array.isArray(parsed.capabilities) ? parsed.capabilities : []
  const isAuthority =
    typeof pid === 'number' &&
    Number.isInteger(pid) &&
    pid > 0 &&
    capabilities.includes('relaunch')
  if (!isAuthority) return { arm: true, reclaimedStale: true }
  if (pid === ownPid) return { arm: true, reclaimedStale: true }
  if (!pidAlive(pid)) return { arm: true, reclaimedStale: true }
  const record = parseSupervisorRecord(String(existingRaw))
  const proc = pidProcess(pid)
  if (!isSupervisorWriter(record, proc)) return { arm: true, reclaimedStale: true }
  // Alive, and the launcher that wrote the claim. Does it still supervise a
  // claude? Asked only of a holder PROVEN to be a hoai launcher (its command
  // line read, running hoai-core.mjs): one that could not be read, or the
  // daemon's declared-launcher record, keeps the claim exactly as before.
  if (!proc || typeof proc.command !== 'string' || !runsHoaiLauncher(proc.command) || record?.declaredLauncher) {
    return { arm: false, ownerPid: pid }
  }
  // On posix the launcher's child is the expect it runs claude under, so a
  // live expect over a zombie claude read as 'supervising' (kc-server agent
  // 867, 2 Nov 2026: 4,681 restarts of exit 3, the fourth wedge). An expect
  // counts as alive only while it has a live child of its own; one whose
  // children could not be read keeps the old answer.
  const staleExpects = []
  const children = expectsOverDeadClaude(holderChildren(pid), holderChildren, staleExpects)
  const activity = holderActivity({ relaunchBy: parsed.relaunchBy, holderStartedAtMs: proc.startedAtMs, children, now })
  if (activity !== 'idle') return { arm: false, ownerPid: pid }
  // Ended only when it is provably THIS agent's launcher, not merely a hoai:
  // the writer check allows a minute of slack, and inside it a dead writer's
  // pid can be another agent's launcher in its own incumbent wait (no child
  // either), even one in the same folder. It started no later than its own
  // stamp, and its working folder is not another one: in this agent's folder
  // (linux, darwin) within HOLDER_START_TOLERANCE_MS, and where the folder
  // cannot be read (win32), to the ms.
  const inFolder = holderInFolder(pid)
  if (inFolder === false || !startedByStamp(record, proc, inFolder === true ? HOLDER_START_TOLERANCE_MS : 0)) {
    return { arm: false, ownerPid: pid }
  }
  return {
    arm: false,
    ownerPid: pid,
    takeover: true,
    reason: children.some((child) => child?.zombie === true) ? 'claude-zombie' : 'no-child',
    ...(staleExpects.length > 0 ? { staleExpects } : {}),
  }
}

/**
 * The holder's children with each expect that has no live child of its own
 * marked as a zombie (its claude exited and nobody reaped it), and that
 * expect's pid pushed to `staleExpects` so the takeover can end it too: left
 * alone it outlives the launcher, holding the dead claude. Children that are
 * not an array, and an expect whose own children cannot be read, pass through.
 * @param {Array<{ pid?: number, zombie: boolean, name?: string }> | null} children
 * @param {(pid: number) => Array<{ zombie: boolean }> | null} readChildren
 * @param {number[]} staleExpects
 */
export function expectsOverDeadClaude(children, readChildren, staleExpects) {
  if (!Array.isArray(children)) return children
  return children.map((child) => {
    if (!child || child.zombie === true || child.name !== 'expect' || typeof child.pid !== 'number') return child
    const grand = readChildren(child.pid)
    if (!Array.isArray(grand) || grand.some((g) => g && g.zombie !== true)) return child
    staleExpects.push(child.pid)
    return { ...child, zombie: true }
  })
}

/** ps reads a start time in whole seconds (etime), so a writer read that way
 *  can look up to a second younger than it is. */
const HOLDER_START_TOLERANCE_MS = 2_000

/** Did `proc` start no later than `record`'s stamp, plus `toleranceMs`? On the
 *  boot clock when both carry it (a wall clock step moves neither), else on
 *  the wall clock. Unreadable is no. */
function startedByStamp(record, proc, toleranceMs) {
  if (record?.boot && proc?.boot) {
    return record.boot.id === proc.boot.id && proc.boot.startedUptimeMs <= record.boot.uptimeMs + toleranceMs
  }
  return typeof proc?.startedAtMs === 'number' && typeof record?.startedAtMs === 'number' && proc.startedAtMs <= record.startedAtMs + toleranceMs
}

/**
 * Does `pid` run in the folder `cwd` (both resolved)? true / false, or null
 * when it cannot be read: linux /proc/<pid>/cwd, darwin lsof; null on win32,
 * where reading another process's folder is no cheap call.
 * @param {number} pid
 * @param {string} [platform]
 * @param {string} [cwd]
 * @param {{ run?: typeof spawnSync }} [opts]
 * @returns {boolean | null}
 */
export function defaultHolderInFolder(pid, platform = process.platform, cwd = process.cwd(), { run = spawnSync } = {}) {
  try {
    const want = realpathSync(cwd)
    if (platform === 'linux') {
      try {
        return realpathSync(`/proc/${pid}/cwd`) === want
      } catch (err) {
        // A folder deleted under it reads as gone; another user's process cannot be read at all.
        return err?.code === 'ENOENT' ? false : null
      }
    }
    if (platform === 'darwin') {
      const res = run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8', timeout: PROCESS_PROBE_TIMEOUT_MS })
      const line = String(res?.stdout ?? '').split('\n').find((l) => l.startsWith('n'))
      return line ? realpathSync(line.slice(1)) === want : null
    }
    return null
  } catch {
    return null
  }
}

/**
 * What a live holder that wrote supervisor.json is doing with its claim
 * (board row fabeef45, agent 867):
 *   'supervising'  a child of it is alive: the claude it started, or the
 *                  expect it runs claude under. A zombie is not alive;
 *   'relaunching'  no child, inside the relaunch deadline it declared
 *                  (relaunchBy), and that deadline is no further out than a
 *                  keep-alive backoff can be: a wall clock stepped back must not
 *                  make a dead launcher look busy for days;
 *   'idle'         no live child, no deadline: it supervises nothing;
 *   'unknown'      its children could not be read, which proves nothing.
 * A child that started before its parent is not its child: Windows keeps a
 * dead parent's pid in ParentProcessId, and reuses pids.
 * @param {{ relaunchBy?: unknown, holderStartedAtMs?: number | null,
 *   children: Array<{ zombie: boolean, startedAtMs?: number | null }> | null, now: number }} input
 * @returns {'supervising' | 'relaunching' | 'idle' | 'unknown'}
 */
export function holderActivity({ relaunchBy, holderStartedAtMs = null, children, now }) {
  if (!Array.isArray(children)) return 'unknown'
  const olderThanHolder = (child) =>
    typeof holderStartedAtMs === 'number' && typeof child?.startedAtMs === 'number' && child.startedAtMs < holderStartedAtMs - 1_000
  if (children.some((child) => child && child.zombie !== true && !olderThanHolder(child))) return 'supervising'
  const by = typeof relaunchBy === 'string' ? Date.parse(relaunchBy) : Number.NaN
  if (Number.isFinite(by) && now <= by + RELAUNCH_DEADLINE_SLACK_MS && by - now <= KEEP_ALIVE_BACKOFF_CAP_MS + RELAUNCH_DEADLINE_SLACK_MS) {
    return 'relaunching'
  }
  return 'idle'
}

/**
 * The fresh session a launcher left in PENDING_PIN_FILE_NAME, judged by the
 * next launch: 'promote' it to the pin when its transcript was still being
 * written after the health window (it lived on, the launcher did not: agent
 * 867 lost two days of context to the older pin), 'drop' it when it died
 * inside the window (zaid 2026-09-02: a fast death must never take the pin),
 * has no transcript, is already the pin, or the file is junk; 'none' when
 * there is no file. It is also dropped when the pin is no longer the one it
 * was written beside (pinAtWrite): a pin rewritten meanwhile (the daemon pins
 * the live session, a /clear moved it on) names the live session and wins.
 * @param {{ pendingRaw: string | null | undefined, pinnedId: string, healthyMs: number,
 *   transcriptMtimeMs: (sessionId: string) => number | null }} input
 * @returns {{ action: 'promote', sessionId: string } | { action: 'drop' | 'none' }}
 */
export function decidePendingPin({ pendingRaw, pinnedId, healthyMs, transcriptMtimeMs }) {
  if (pendingRaw == null) return { action: 'none' }
  let parsed
  try {
    parsed = JSON.parse(String(pendingRaw))
  } catch {
    return { action: 'drop' }
  }
  const sessionId = String(parsed?.sessionId ?? '').trim()
  const startedAtMs = typeof parsed?.startedAt === 'string' ? Date.parse(parsed.startedAt) : Number.NaN
  if (!isSessionIdLike(sessionId) || !Number.isFinite(startedAtMs) || sessionId === pinnedId) return { action: 'drop' }
  if (typeof parsed?.pinAtWrite !== 'string' || parsed.pinAtWrite.trim() !== pinnedId) return { action: 'drop' }
  const lastWrite = transcriptMtimeMs(sessionId)
  if (typeof lastWrite !== 'number' || lastWrite < startedAtMs + healthyMs) return { action: 'drop' }
  return { action: 'promote', sessionId }
}

/**
 * Relaunch-verify decision (never leave the agent dead): after a self-initiated
 * child exit (no marker asked for the restart), decide whether to recover.
 *
 * `isResumeAttempt` is true when the child that exited was RESUMING an existing
 * session (--resume <id>): a marker relaunch, OR the initial launch of a fresh
 * hoai process whose pinned session already exists on disk (e.g. the external
 * keepalive restarted it). A resume that exits NON-ZERO inside the health window
 * is a rejected/corrupt/locked session (the keepalive.sh "resumed session died
 * in <25s" failure), so returning here would leave the agent dead or loop the
 * external supervisor on the same rejection forever. It retries ONCE as a fresh,
 * brand-new OWN session instead. A CLEAN exit (code 0) is a deliberate quit and
 * is always honored, never hijacked; a slow exit, an already-tried fallback, and
 * a fresh CREATE (--session-id, never a resume) all return unchanged, so a
 * fundamentally broken launch (e.g. claude not installed) is not looped on.
 * @param {{ isResumeAttempt: boolean, exitCode: number | null, elapsedMs: number,
 *   freshTried: boolean, healthyMs?: number }} params
 * @returns {{ action: 'return' | 'retry-fresh' }}
 */
export function decideRelaunchRecovery({
  isResumeAttempt,
  exitCode,
  elapsedMs,
  freshTried,
  healthyMs = RELAUNCH_HEALTHY_MS,
}) {
  if (
    isResumeAttempt &&
    !freshTried &&
    exitCode !== 0 &&
    Number.isFinite(elapsedMs) &&
    elapsedMs < healthyMs
  ) {
    return { action: 'retry-fresh' }
  }
  return { action: 'return' }
}

// -- Identity-safe session args (GAP 1) --------------------------------------

/** Claude Code's project-dir munge: every non-alphanumeric char of the cwd
 *  becomes '-'. Mirror of lib/usage-report.ts mungeCwd (kept in plain JS; hoai
 *  runs under bare node and must not import the TS sources). A session's
 *  transcript lives under ~/.claude/projects/<munged-cwd>/. */
export function mungeSessionCwd(cwd) {
  return String(cwd ?? '').replace(/[^a-zA-Z0-9]/g, '-')
}

/** Where Claude Code writes THIS session's transcript. Its existence is how we
 *  tell "resume my session" from "create it with a known id". */
export function sessionTranscriptPath(home, cwd, sessionId, configDir = '') {
  // CLAUDE_CONFIG_DIR moves the whole config tree, transcripts included.
  const base = String(configDir ?? '').trim() || joinDir(home, '.claude')
  const projects = joinDir(base, 'projects')
  const dir = joinDir(projects, mungeSessionCwd(cwd))
  return joinDir(dir, `${sessionId}.jsonl`)
}

/** A pinned id looks like a UUID; anything else is treated as no pin (we never
 *  pass junk to --session-id / --resume). */
export function isSessionIdLike(value) {
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(
    String(value ?? '').trim(),
  )
}

/**
 * The identity-safe launch args for a pinned session id. Resume the agent's OWN
 * session when its transcript already exists, otherwise create it with that
 * exact id. NEVER --continue (newest-in-shared-cwd, the identity bleed). Empty
 * when no id is resolvable, so the caller falls back to a plain fresh launch.
 * @param {string} sessionId
 * @param {boolean} sessionExists
 * @returns {string[]}
 */
export function sessionArgsFor(sessionId, sessionExists) {
  if (!sessionId) return []
  return sessionExists ? ['--resume', sessionId] : ['--session-id', sessionId]
}

/**
 * Read the agent's pinned session id, or mint and persist one. Returns '' only
 * when there is neither a valid pin nor a way to write one (then the caller
 * launches a plain fresh session, exactly as before pinning existed).
 * @param {{ path: string, readFile: (p: string) => string | null,
 *   writeFile: (p: string, c: string) => boolean, generateId?: () => string }} deps
 * @returns {string}
 */
export function ensurePinnedSessionId({ path, readFile, writeFile, generateId = randomUUID }) {
  const existing = String(readFile(path) ?? '').trim()
  if (isSessionIdLike(existing)) return existing
  const fresh = String(generateId()).trim()
  if (!fresh) return ''
  return writeFile(path, fresh) ? fresh : ''
}

/**
 * `hoai --new`: mint a NEW pinned session id and repin the agent to it, so this
 * launch starts a clean conversation AND every later bare `hoai` resumes the
 * new one rather than the abandoned one. The old transcript is left on disk,
 * nothing is deleted.
 *
 * Returns '' when the repin cannot be written; the caller then launches a plain
 * fresh session (claude mints its own id), which is still a NEW session, just
 * an unpinned one. It NEVER falls back to reading the old pin, because the one
 * thing --new must not do is resume the session the user asked to leave.
 * @param {{ path: string, writeFile: (p: string, c: string) => boolean,
 *   generateId?: () => string }} deps
 * @returns {string}
 */
export function freshPinnedSessionId({ path, writeFile, generateId = randomUUID }) {
  const fresh = String(generateId()).trim()
  if (!fresh) return ''
  return writeFile(path, fresh) ? fresh : ''
}

// -- Startup-gate auto-accept (GAP 2) ----------------------------------------

/** Every launch that carries --dangerously-load-development-channels shows the
 *  "WARNING: Loading development channels" confirm at (re)start, for a
 *  marketplace install as much as for a clone (verified live on Claude Code
 *  2.1.241, Windows, 2026-08-25 disposable E2E; the earlier belief that a
 *  marketplace install never prompts was wrong). Its default answer is
 *  "I am using this for local development", one Enter accepts it, and no
 *  settings key silences it. So every (re)launch needs the gate accepted:
 *  under `expect` on posix, through the console-input helper on win32. The
 *  parameter is kept so callers stay explicit about what they detected. */
export function relaunchNeedsGateAutoAccept(installMethod) {
  return installMethod === 'clone' || installMethod === 'marketplace'
}

/** The win32 gate helper (bin/win32-accept-dev-channels.ps1): attaches to the
 *  console this launcher shares with claude, waits until the gate stands ON
 *  SCREEN, read whole, then injects exactly one Enter (the gate's default). It
 *  never presses blindly, so a prompt with a dangerous default (the bypass
 *  warning, which the settings file suppresses anyway) is never answered by
 *  it. After the gate it presses one more Enter only on Claude Code's question
 *  about an old chat, on the row that keeps the chat, read word for word (the
 *  helper's THE OLD CHAT QUESTION). Pure argv builder so the spawn is
 *  unit-testable. */
export const WIN32_GATE_HELPER_FILE = 'win32-accept-dev-channels.ps1'
export function win32GateHelperArgs({ scriptDir = '', consolePid, timeoutSeconds = 120, logFile = '' }) {
  return [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    joinDir(scriptDir, WIN32_GATE_HELPER_FILE),
    '-ConsolePid',
    String(consolePid),
    '-TimeoutSeconds',
    String(timeoutSeconds),
    ...(logFile ? ['-LogFile', logFile] : []),
  ]
}

/** The helper's exit when it wrote the Enter but could not record both `attached` and
 *  `accepted` in its log. Agent 888, 16 Oct 07:59Z, a cold start after logon: the log had
 *  `start` and `accepted`, no `attached`, and claude never started its MCP server. The old
 *  helper lost a log line silently (PowerShell 5.1 Add-Content refuses a file another process
 *  has open for reading, as a non-terminating error) and exited 0 anyway, and hoai never looked
 *  at its exit. A 6 is a gate nobody can show was answered, so an unattended launch relaunches
 *  claude for it (superviseClaude, under the health relaunch budget). */
export const WIN32_GATE_EXIT_UNPROVEN = 6

/** How long after a launch an unattended hoai gives the channel to send its first heartbeat.
 *  A healthy daemon touches its beacon within seconds of finishing its boot sweep (and about every
 *  5 s after; a poll cycle that ran counts, so a backend that refuses does not stop it); 888 sat
 *  with no MCP server at all for 10 minutes. Longer than the connect limit, so a plugin that is
 *  only slow is never cut off (lib/deaf-relaunch.mjs). */
export const CHANNEL_HEARTBEAT_WAIT_MS = HEARTBEAT_WAIT_MS

/** The daemon's channel beacon (lib/pairing-lock.ts touchBeaconHeartbeat, `{ beaconAt, pid }`,
 *  in the plugin state dir), or null for anything else. */
export function parseChannelBeacon(raw) {
  if (typeof raw !== 'string' || !raw) return null
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  const beaconAt = Number(parsed?.beaconAt)
  const pid = Number(parsed?.pid)
  if (!Number.isFinite(beaconAt) || !Number.isInteger(pid) || pid <= 0) return null
  return { beaconAt, pid }
}

/** How long after a launch a beacon from the daemon the file already named still counts as a
 *  predecessor's: one winding down beacons within seconds of its claude's end, never a minute on. */
const PREDECESSOR_BEACON_GRACE_MS = 60_000

/** Has the agent's channel sent a heartbeat since THIS launch started? A beacon written since then
 *  counts, except one from the daemon the file named at that moment written in the first minute:
 *  the previous claude's daemon, winding down, can beacon once more after the relaunch, and that
 *  proves nothing. The same daemon still beaconing a minute on is a live channel (another session
 *  of this agent holds it), and relaunching this claude would not change that.
 *  @param {{ beacon: { beaconAt: number, pid: number } | null, startedAt: number, stalePid?: number | null }} input */
export function channelHeartbeatSince({ beacon, startedAt, stalePid = null }) {
  if (!beacon || beacon.beaconAt < startedAt) return false
  if (beacon.pid !== stalePid) return true
  return beacon.beaconAt - startedAt >= PREDECESSOR_BEACON_GRACE_MS
}

/**
 * The idle update's way back for a staged build that never reported in (lib/idle-update.mjs rollBackNeverArrived;
 * docs/idle-update/DESIGN.md, Rollback, "A build that dies at import"). Asked once a launch has sent no channel
 * heartbeat: when this agent's record still says `requested` for a build the install names, the relaunch onto it
 * never brought a daemon up, so the install goes back to the last good build and the build is held bad on this
 * computer, before hoai's own relaunch (the one it makes for a launch with no heartbeat anyway) starts claude
 * again. It restarts nothing itself. Its modules are imported only here, so the launcher's own start never depends
 * on them; a failure anywhere is no rollback and leaves the launch as it was.
 * @param {{ assistantId: string, stateDir: string, home: string, env: Record<string, string | undefined>, cwd: string, launchedAtMs: number, now: number }} input
 * @returns {Promise<{ outcome: string, reason: string, record: any } | null>}
 */
export async function idleRollbackNeverArrived({ assistantId, stateDir, home, env, cwd, launchedAtMs, now }) {
  const [idle, host] = await Promise.all([import('../lib/idle-update.mjs'), import('../lib/idle-update-host.mjs')])
  const configDir = resolvePath(cwd, claudeConfigDir({ env, home }))
  const pluginsPath = installedPluginsPath(configDir)
  const machineDir = joinDir(agentDir(home), idle.IDLE_UPDATE_DIR_NAME)
  const fs = idle.nodeIdleUpdateFs()
  return idle.rollBackNeverArrived({
    assistantId: String(assistantId),
    recordPath: joinDir(stateDir, idle.IDLE_UPDATE_FILE_NAME),
    machineDir,
    fs,
    installedVersion: idle.installedPluginsVersion(fs.readFile(pluginsPath)),
    cameBack: 'none',
    launchedAtMs,
    now,
    rollbackInstall: (record) => {
      // As the daemon's own (server.ts idleRollbackInstall): the marketplace the build being gone back to came from.
      const marketplace = marketplaceNameFromPluginPath(record.fromRoot, { env, home }) || undefined
      return host.rollbackMarketplaceInstall({
        record,
        installedPluginsPath: pluginsPath,
        holdPath: joinDir(machineDir, host.enrolmentHoldFileName(configDir)),
        marketplace,
        configDir,
        fs,
        heldBad: (version) => idle.isVersionHeldBad(version, { machineDir, fs }),
        // Only ever a switch-off, as on the daemon's rollback.
        setAutoUpdate: () => ensureMarketplaceAutoUpdate({ configDir, marketplace, enabled: false }),
        now,
      })
    },
  })
}

/** Login records older than this never count (lib/claude-login.ts LOGIN_STALE_MS, the daemon's rule). */
export const LOGIN_STALE_MS = 10 * 60_000
/** How much of each fresh transcript the shared-login check reads, from the end (the daemon's startup tail). */
export const LOGIN_TAIL_BYTES = 64 * 1024

// eslint-disable-next-line no-control-regex
const LOGIN_TEXT_CONTROL = /[\u0000-\u001f\u007f]/g

/**
 * The LAST login signal in a transcript chunk: `{ type: 'login_failed', at, text }` for the CLI's own
 * `authentication_failed` record, `{ type: 'activity', at }` for a real assistant turn (not synthetic,
 * not a sidechain), or null. A mirror of lib/claude-login.ts extractLoginSignal, which hoai cannot
 * import: it runs under bare node. Pinned against it by test/hoai-core.win-relaunch.test.ts.
 * @param {string} chunk
 * @param {number} nowMs
 */
export function loginSignalOf(chunk, nowMs) {
  let signal = null
  for (const line of String(chunk ?? '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let e
    try {
      e = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (typeof e !== 'object' || e === null || e.type !== 'assistant') continue
    const m = e.message
    if (typeof m !== 'object' || m === null) continue
    const at = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) || 0 : 0
    if (at === 0 || at < nowMs - LOGIN_STALE_MS) continue
    if (e.isApiErrorMessage === true) {
      if (e.error !== 'authentication_failed') continue
      const text = (Array.isArray(m.content) ? m.content : [])
        .filter((b) => typeof b === 'object' && b !== null && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join(' ')
        .replace(LOGIN_TEXT_CONTROL, ' ')
        .trim()
        .slice(0, 160)
      signal = { type: 'login_failed', at, text }
    } else {
      if (e.isSidechain === true || m.model === '<synthetic>') continue
      signal = { type: 'activity', at }
    }
  }
  return signal
}

/** The newest login signal (loginSignalOf) across every agent folder's transcripts under
 *  `<configDir>/projects`, counting only records from `since` on; files not written since then are not
 *  read. Null when there is none. Never throws. */
function fleetNewestLoginSignal({ configDir, since, listDir, mtimeMs, readTail }) {
  const projects = joinDir(configDir, 'projects')
  const list = (path) => {
    try {
      return listDir(path) ?? []
    } catch {
      return []
    }
  }
  let newest = null
  for (const folder of list(projects)) {
    const dir = joinDir(projects, folder)
    for (const name of list(dir)) {
      if (!String(name).endsWith('.jsonl')) continue
      const path = joinDir(dir, name)
      const mtime = mtimeMs(path)
      if (mtime == null || mtime < since) continue
      // loginSignalOf counts records from LOGIN_STALE_MS before its clock: this clock makes that `since`.
      const signal = loginSignalOf(readTail(path) ?? '', since + LOGIN_STALE_MS)
      if (signal && (!newest || signal.at >= newest.at)) newest = signal
    }
  }
  return newest
}

/**
 * Has the Claude login every agent of this credential store shares failed? The newest login signal
 * across the fresh transcripts (LOGIN_STALE_MS, the daemon's rule) of every agent folder under
 * `<configDir>/projects` decides: the CLI's failure record, unless some agent answered after it.
 * Returns `{ at, text }` (the CLI's words) or null; never throws.
 * @param {{ configDir: string, now: number, listDir: (path: string) => string[],
 *   mtimeMs: (path: string) => number | null, readTail: (path: string) => string | null }} input
 */
export function fleetClaudeLoginFailure({ configDir, now, listDir, mtimeMs, readTail }) {
  const newest = fleetNewestLoginSignal({ configDir, since: now - LOGIN_STALE_MS, listDir, mtimeMs, readTail })
  return newest?.type === 'login_failed' ? { at: newest.at, text: newest.text } : null
}

/**
 * Has some agent of this credential store answered since a login failure at `since`, at any age, with
 * no failure after that answer? Only that proves the login works again: a failure nobody has tried
 * past is still a failure once it is older than LOGIN_STALE_MS (lib/claude-login.ts reduceLoginState:
 * "a dead login stays dead until proven otherwise"). Never throws.
 * @param {{ configDir: string, since: number, listDir: (path: string) => string[],
 *   mtimeMs: (path: string) => number | null, readTail: (path: string) => string | null }} input
 */
export function fleetClaudeLoginAnswered({ configDir, since, listDir, mtimeMs, readTail }) {
  return fleetNewestLoginSignal({ configDir, since, listDir, mtimeMs, readTail })?.type === 'activity'
}

/** Did the CLI sign in again after a failure at `since`? It rewrites `<configDir>/.credentials.json` on
 *  /login (and on each token refresh, which also proves the login works). Only the file's time is
 *  looked at, never what it holds. macOS uses the separate status probe below because its login is
 *  in the Keychain, and a credential file there is not proof of that login.
 *  @param {{ configDir: string, since: number, mtimeMs: (path: string) => number | null }} input */
export function claudeSignedInSince({ configDir, since, mtimeMs }) {
  const written = mtimeMs(joinDir(configDir, '.credentials.json'))
  return written != null && written > since
}

export { probeClaudeSignedIn } from '../lib/claude-subscription-status.mjs'

/** At most one macOS status command per three minutes, only while a login failure is held.
 *  Never cache success: a later failure needs a new proof. Other platforms keep the stat-only path.
 *  @param {{ platform: string, configDir: string, env?: Record<string, string | undefined>,
 *    now?: () => number, mtimeMs?: (path: string) => number | null, run?: typeof spawnSync,
 *    onUnsupportedVersion?: () => void, probe?: () => boolean }} input */
export function createClaudeSignInCheck({ platform, configDir, env, now = Date.now, mtimeMs = fileMtimeMs, run, onUnsupportedVersion = () => {}, probe }) {
  let nextProbeAt = 0
  let versionNoticeSent = false
  const statusProbe = probe ?? (() => probeClaudeSignedIn({ env, run, onUnsupportedVersion: () => {
    if (versionNoticeSent) return
    versionNoticeSent = true
    onUnsupportedVersion()
  } }))
  return (since) => {
    if (platform !== 'darwin') return claudeSignedInSince({ configDir, since, mtimeMs })
    const at = now()
    if (at <= since || at < nextProbeAt) return false
    nextProbeAt = at + 180_000
    try {
      return statusProbe() === true
    } catch {
      return false
    }
  }
}

/** A file's modification time in ms, or null. Never throws. */
export function fileMtimeMs(path) {
  try {
    return statSync(path).mtimeMs
  } catch {
    return null
  }
}

/** The last `bytes` of a file as text, from its first whole line on, or null. Never throws. */
export function readFileTail(path, bytes) {
  let fd = null
  try {
    fd = openSync(path, 'r')
    const size = fstatSync(fd).size
    const from = Math.max(0, size - bytes)
    const buf = Buffer.alloc(size - from)
    const text = buf.subarray(0, readSync(fd, buf, 0, buf.length, from)).toString('utf8')
    return from > 0 ? text.slice(text.indexOf('\n') + 1) : text
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Nothing more to do with it.
      }
    }
  }
}

/**
 * The shared startup gate block (lib/gate-block.tcl): ONE copy of the rules for
 * answering Claude Code's first-run screens, embedded here in the launcher's
 * expect script and copied by bin/bgos-agent into the supervisor's run.expect.
 * Two hand-kept copies is how the 2026-09-21 fix landed in this file and never
 * reached the supervisor that desktop one-click actually installs.
 * @param {(path: string) => string} [read]
 * @returns {string}
 */
export const GATE_BLOCK_FILE = 'gate-block.tcl'
export function readGateBlock(read = (p) => readFileSync(p, 'utf8')) {
  return String(read(fileURLToPath(new URL(`../lib/${GATE_BLOCK_FILE}`, import.meta.url))))
}

/**
 * The launcher's expect script: spawn claude, run the shared gate block, then
 * hand the terminal to the person with interact. A SIGTERM trap kills the
 * spawned claude before exiting, so when the supervisor SIGTERMs this expect
 * process claude cannot be orphaned into a second live session (which would
 * reintroduce the identity bleed).
 *
 * WHAT CHANGED, AND WHY (2026-09-21, measured against Claude Code 2.1.278).
 * This script used to press Enter on the single word "confirm", on the theory
 * that Enter "accepts folder-trust, dev-channels, and bypass gates alike". It
 * does not. Folder trust and the bypass warning list "No, exit" FIRST, so that
 * Enter declined them: claude exited in two seconds, code 0, nothing printed,
 * on exactly the launch where the pre-seed had missed. The earlier fix removed
 * the Enter on TIMEOUT and left this one, so "never presses blind" was true of
 * the timeout branch only. The gate block now reads each screen and derives
 * the key from it; see the file for the rules and the measurements.
 *
 * It also stops a failed launch from being silent. A claude that exits during
 * startup, and a screen the block cannot answer, each print one plain line
 * saying which, with the words that were on the screen. An unanswerable screen
 * is still handed to interact, because in a terminal a person may be right
 * there to answer it; the supervisor, which has nobody, exits with the reason
 * instead (bin/bgos-agent).
 *
 * Each arg is brace-quoted (Tcl literal, no substitution) so a future arg with
 * a space or a Tcl-special char cannot break or inject into the script; today's
 * args are fixed flags plus a regex-validated UUID, so this is defense in depth.
 *
 * SUPERVISED (HOAI_SUPERVISED=1, bin/bgos-agent's run.sh, nobody at the
 * terminal): `supervised` swaps the person-facing tail for the one generation
 * 1's run.expect carried, now in ONE place. The fail count run.sh keeps feeds
 * the extra settle (a launch that lost the startup race waits longer next
 * time, measured 2026-09-22); the measured outcome, plus the remote compact
 * state, is written to <stateDir>/launch-status; and a screen nobody can
 * answer, an exit during startup and a signed-out claude each stop with a
 * NAMED exit (EXIT_SUPERVISED_*) instead of waiting for a person. A live
 * session is then relayed with `interact` when there is a terminal (tmux,
 * where /compact is typed in, finding 8) and HELD with `expect eof` when there
 * is none (no tmux, stdin is /dev/null): interact would read EOF there at once
 * and end the agent the moment it came up.
 * THE LOGIN (the account rule, lib/gate-block.tcl): the login this computer's Claude Code uses now
 * for the agent reaches the block through the environment (GATE_LOGIN_ENV), so no address is in this
 * script. Without it the block answers no account screen that names a login. `savedAccount`: HOAI itself
 * chose the config folder of this start (a saved account, applyHelperAccount), so the block
 * answers the form that says "your current account" too. It is a line of this script and no variable of
 * the environment, so nothing a person or an agent sets there can say it. `copiedDir`: where a hoai a person started
 * records that its gate copied the chat (ACCOUNT_LAUNCH_FILE_NAME), since only a supervised launch writes
 * launch-status; the agent's daemon tells the owner from either.
 * @param {{ claudePath: string, args: readonly string[], gateBlock?: string, copiedDir?: string, savedAccount?: boolean,
 *   supervised?: { stateDir: string, interactive: boolean, compact: string, denyPermissionPrompts?: boolean,
 *     gateWaitSeconds?: number, signedOutWaitSeconds?: number } | null }} params
 * @returns {string}
 */
export function buildGateAutoAcceptExpect({ claudePath, args, gateBlock = readGateBlock(), supervised = null, copiedDir = '', savedAccount = false }) {
  // supervised.gateWaitSeconds: how long an unanswered startup screen is given before
  // that claude is ended (gatefix1). 60 unless a whole number says otherwise; 0 is off.
  // supervised.signedOutWaitSeconds: how long a live start is given to say it is signed out. 20 unless a
  // whole number says otherwise. A person's own hoai always gets 3.
  const quoted = (args ?? []).map((a) => `{${a}}`).join(' ')
  const spawnLine = quoted ? `spawn ${claudePath} ${quoted}` : `spawn ${claudePath}`
  const loginLines = [
    `if {[info exists env(${GATE_LOGIN_ENV})]} {`,
    `  set hoai_login_email $env(${GATE_LOGIN_ENV})`,
    `  unset env(${GATE_LOGIN_ENV})`,
    '}',
    ...(savedAccount === true ? ['set hoai_saved_account 1'] : []),
  ]
  if (supervised) {
    return [
      `set hoai_statedir ${tclQuote(supervised.stateDir)}`,
      'set hoai_extra_settle 0',
      'catch {',
      '  set hoai_fh [open "$hoai_statedir/failcount"]',
      '  set hoai_fails [string trim [read $hoai_fh]]',
      '  close $hoai_fh',
      '  if {[string is integer -strict $hoai_fails] && $hoai_fails > 0} {',
      '    set hoai_extra_settle [expr {$hoai_fails >= 5 ? 10 : 2 * $hoai_fails}]',
      '  }',
      '}',
      // gatefix1: launches in a row whose startup screen stayed unanswered. Each one settles
      // 5 s longer before its first key (a launch that lost the paint race wins on a later one),
      // and the third stops the agent (gate-held, run.sh holds).
      'set hoai_gate_tries 0',
      'catch {',
      '  set hoai_fh [open "$hoai_statedir/gate-unanswered"]',
      '  set hoai_gate_tries [string trim [read $hoai_fh]]',
      '  close $hoai_fh',
      '}',
      'if {![string is integer -strict $hoai_gate_tries] || $hoai_gate_tries < 0} { set hoai_gate_tries 0 }',
      'if {5 * $hoai_gate_tries > $hoai_extra_settle} { set hoai_extra_settle [expr {min(15, 5 * $hoai_gate_tries)}] }',
      `set hoai_gate_wait ${gateWaitSecondsOf(supervised)}`,
      // Claude Code says it is signed out about 10 s after its live footer (lib/gate-block.tcl, CLAUDE CODE 2.1.353).
      `set hoai_signed_out_wait ${signedOutWaitSecondsOf(supervised)}`,
      'set hoai_why ""',
      // Defaults for a gate block that does not set them (a caller's own block, as lanes and
      // their tests may pass): the tail reads them whatever block ran.
      'set hoai_dropped 0',
      ...loginLines,
      spawnLine,
      // The pid of THIS launch's claude: the only process an unanswered gate may end.
      'set hoai_claude_pid [exp_pid]',
      // Kill the spawned claude on SIGTERM so a supervisor kill never orphans it.
      'trap {catch {exec kill [exp_pid]}; exit 143} SIGTERM',
      gateBlock,
      // Never hang silently on a startup screen (gatefix1). A gate the block did not answer, or
      // a launch that never showed a live footer, gets hoai_gate_wait seconds to go live.
      // hoai_gate_wait 0 (lanes: they have their own watcher) keeps the old tail: a gate exits
      // at once, uncounted, and no-live-marker goes on.
      'if {$hoai_gate_wait > 0 && [llength [info procs hoai_wait_unanswered]] && ([string match "gate-*" $hoai_outcome] || $hoai_outcome eq "no-live-marker")} { hoai_wait_unanswered $hoai_gate_wait }',
      'set hoai_killed ""',
      'if {$hoai_gate_wait == 0 && [string match "gate-*" $hoai_outcome]} {',
      '  catch {close}',
      '} elseif {[string match "gate-*" $hoai_outcome]} {',
      // A screen the block refuses by rule (the other-account screen) comes back on every
      // relaunch of the same session: it stops the agent on the first sighting.
      '  if {[string match "gate-refused:*" $hoai_why] && $hoai_gate_tries < 2} { set hoai_gate_tries 2 }',
      '  incr hoai_gate_tries',
      '  if {$hoai_gate_tries >= 3} { regsub {^gate-[a-z-]+:} $hoai_outcome {gate-held:} hoai_outcome }',
      '  catch { set hoai_fh [open "$hoai_statedir/gate-unanswered" w]; puts $hoai_fh $hoai_gate_tries; close $hoai_fh }',
      // End that claude only: TERM to its recorded pid, KILL if it is still there 3 s later.
      '  catch {exec kill $hoai_claude_pid}',
      '  expect {',
      '    -timeout 3',
      '    -re {.+} { exp_continue -continue_timer }',
      '    eof {}',
      '    timeout { catch {exec kill -KILL $hoai_claude_pid} }',
      '  }',
      '  catch {close}',
      '  catch {wait}',
      '  set hoai_killed $hoai_claude_pid',
      '} elseif {[string match "live*" $hoai_outcome]} {',
      '  catch { set hoai_fh [open "$hoai_statedir/gate-unanswered" w]; puts $hoai_fh 0; close $hoai_fh }',
      '}',
      // A claude that exited during startup: its exit code and its last words go to hoai.err
      // (the file run.sh reads back and prints) and to the status line, so a CLI too old for
      // the launch flag says so instead of crash looping in silence (board row 84296679).
      'set hoai_rc ""',
      'if {$hoai_outcome eq "exited-during-startup"} {',
      '  set hoai_rc "?"',
      '  catch { set hoai_w [wait]; set hoai_rc [lindex $hoai_w 3] }',
      '  catch {',
      '    set hoai_ef [open "$hoai_statedir/hoai.err" a]',
      '    puts $hoai_ef "[clock format [clock seconds] -format {%Y-%m-%d %H:%M:%S}] claude exited during startup (rc=$hoai_rc): $hoai_screen"',
      '    close $hoai_ef',
      '  }',
      '}',
      // The question about an old chat in other words than the ones HOAI answers (lib/gate-block.tcl, WHAT IT SAYS): it may
      // name a price (any share of the usage limit goes on, all of it too). The agent's log says in plain words that nothing
      // was pressed: hoai.err is read back into that log by run.sh, and where there is no tmux this output is the log.
      'if {[string match "gate-*" $hoai_outcome] && [regexp {^gate-unreadable:(?:resume|conversation)$} [expr {$hoai_why eq "" ? $hoai_outcome : $hoai_why}]]} {',
      '  set hoai_says "Claude Code asks whether to go on with this agent\'s old chat, in words HOAI does not answer by itself. It may cost money, so HOAI pressed nothing."',
      '  puts "\\n\\[hoai\\] $hoai_says"',
      '  catch {',
      '    set hoai_ef [open "$hoai_statedir/hoai.err" a]',
      '    puts $hoai_ef "[clock format [clock seconds] -format {%Y-%m-%d %H:%M:%S}] $hoai_says"',
      '    close $hoai_ef',
      '  }',
      '}',
      'set hoai_line "outcome=$hoai_outcome"',
      'if {$hoai_why ne "" && $hoai_why ne $hoai_outcome} { append hoai_line " why=$hoai_why" }',
      'append hoai_line " answered=\\[$hoai_answered\\]"',
      'if {$hoai_rc ne ""} { append hoai_line " rc=$hoai_rc" }',
      // A double quote inside the words would end the field early for every reader of it.
      'if {$hoai_screen ne ""} { append hoai_line " screen=\\"[string map {\\" {\'}} $hoai_screen]\\"" }',
      'if {$hoai_killed ne ""} { append hoai_line " tries=$hoai_gate_tries killed=$hoai_killed" }',
      'if {$hoai_dropped > 0} { append hoai_line " dropped=$hoai_dropped" }',
      // Static text from this launcher, brace-quoted: compact=on | compact=off reason=no-tmux.
      `append hoai_line { ${String(supervised.compact ?? '').replace(/[{}\\]/g, '')}}`,
      'catch {',
      '  set hoai_f [open "$hoai_statedir/launch-status" w]',
      '  puts $hoai_f "[clock format [clock seconds] -format {%Y-%m-%d %H:%M:%S}] $hoai_line"',
      '  close $hoai_f',
      '}',
      // Not into a LIVE session: Claude Code has drawn its screen by then, the line
      // lands on the message box's bottom rule and is never repainted, so the
      // model picker can no longer find the box (seen on 2026-11-12). launch-status
      // above records every outcome, live included.
      'if {$hoai_outcome ne "live"} { puts "\\n\\[hoai\\] launch: $hoai_line" }',
      `if {[string match "gate-*" $hoai_outcome]} { exit ${EXIT_SUPERVISED_GATE} }`,
      `if {$hoai_outcome eq "exited-during-startup"} { exit ${EXIT_SUPERVISED_STARTUP_EXIT} }`,
      `if {$hoai_outcome eq "live-but-not-signed-in"} { catch {close}; exit ${EXIT_SUPERVISED_SIGNED_OUT} }`,
      // A live session whose claude ended during the block's signed out wait: the end the wait below is
      // for came already, so the tail ends here as it always ended after it (code 0).
      'if {[info exists hoai_ended_late]} { catch {close}; catch {wait}; exit 0 }',
      'set timeout -1',
      ...(supervised.denyPermissionPrompts ? [
        // Only a CLI hook event can stop the unattended tail.
        'set timeout 1',
        'expect {',
        '  timeout {',
        '    if {[file exists "$hoai_statedir/permission-pending"]} { catch {exec kill [exp_pid]}; catch {close}; exit 88 }',
        '    exp_continue',
        '  }',
        '  eof {}',
        '  -re {.+} {',
        '    if {[file exists "$hoai_statedir/permission-pending"]} { catch {exec kill [exp_pid]}; catch {close}; exit 88 }',
        '    exp_continue -continue_timer',
        '  }',
        '}',
      ] : [supervised.interactive ? 'interact' : 'expect eof']),
    ].join('\n')
  }
  return [
    ...loginLines,
    spawnLine,
    // Kill the spawned claude on SIGTERM so a supervisor kill never orphans it.
    'trap {catch {exec kill [exp_pid]}; exit 143} SIGTERM',
    // A person's terminal is handed over after the 3 s it always waited: what they type meanwhile is dropped,
    // and nothing here acts on a signed out start.
    `set hoai_signed_out_wait ${PERSON_SIGNED_OUT_WAIT_SECONDS}`,
    gateBlock,
    'if {$hoai_outcome eq "exited-during-startup"} {',
    '  puts stderr "\\n\\[hoai\\] Claude Code exited during startup, before its session was up. Gates answered first: \\[$hoai_answered\\]. Run: hoai doctor"',
    '  exit 1',
    '}',
    'if {[string match "gate-*" $hoai_outcome]} {',
    '  puts stderr "\\n\\[hoai\\] Claude Code is showing a screen hoai will not answer for you ($hoai_outcome): $hoai_screen"',
    // After arrows (a selection hoai could not read back), the marker may have moved: say so.
    '  if {[string match "gate-selection-stuck:*" $hoai_outcome]} {',
    '    puts stderr "\\[hoai\\] It is waiting for an answer in this window. hoai moved the selection with the arrow keys and pressed no Enter on this screen: check which line is marked before you press Enter."',
    '  } else {',
    '    puts stderr "\\[hoai\\] It is waiting for an answer in this window. Nothing was pressed on this screen."',
    '  }',
    '}',
    ...(copiedDir ? [
      // Copied: Continue was pressed, and the session is up, or words are and no start up screen.
      'if {[lsearch -exact $hoai_answered copy] >= 0 && ($hoai_outcome eq "live" || ($hoai_outcome eq "no-live-marker"' +
        ' && [hoai_has_words $hoai_pending] && ![hoai_still_asked ""] && [hoai_prompt_name $hoai_pending] eq ""))} {',
      '  catch {',
      `    set hoai_f [open ${tclQuote(joinDir(copiedDir, ACCOUNT_LAUNCH_FILE_NAME))} w]`,
      '    puts $hoai_f "[clock format [clock seconds] -format {%Y-%m-%d %H:%M:%S}] outcome=$hoai_outcome answered=\\[$hoai_answered\\]"',
      '    close $hoai_f',
      '  }',
      '}',
    ] : []),
    'set timeout -1',
    'interact',
  ].join('\n')
}

/** Seconds an unanswered startup screen is given under the supervisor (gatefix1). 0 turns the
 *  wait, the count and the hold off (a lane, which has its own watcher). */
export const SUPERVISED_GATE_WAIT_SECONDS = 60
function gateWaitSecondsOf(supervised) {
  const n = supervised?.gateWaitSeconds
  return Number.isSafeInteger(n) && n >= 0 ? n : SUPERVISED_GATE_WAIT_SECONDS
}

/** Seconds a supervised live start is given to say it is signed out (lib/gate-block.tcl, CLAUDE CODE 2.1.353):
 *  its notice comes about 10 s after the live footer. A person's own hoai keeps the 3 s it always had. The
 *  block always looks for the first 3 s, so any value up to 3 means those 3 s. */
export const SUPERVISED_SIGNED_OUT_WAIT_SECONDS = 20
export const PERSON_SIGNED_OUT_WAIT_SECONDS = 3
function signedOutWaitSecondsOf(supervised) {
  const n = supervised?.signedOutWaitSeconds
  return Number.isSafeInteger(n) && n >= 0 ? n : SUPERVISED_SIGNED_OUT_WAIT_SECONDS
}

/** A Tcl double-quoted word whose every special character is escaped, so a
 *  path (spaces, brackets, $, quotes, backslashes) is data, never code. */
export function tclQuote(value) {
  return `"${String(value ?? '').replace(/[\\$\[\]"{}]/g, (c) => `\\${c}`)}"`
}

/**
 * The args for a relaunch: the channel resolved FRESH (an update can move a
 * marketplace cache dir, and a workspace can gain or lose an .mcp.json, so the
 * spec is re-resolved and never reused blind) plus the caller's identity-safe
 * session args (--resume <own-id> / --session-id <own-id>, or [] for a plain
 * fresh session). NEVER --continue: that resumes the newest session in a shared
 * cwd, which is another agent's (GAP 1).
 *
 * Returns null when the fresh resolution names no channel. The relaunch path is
 * UNATTENDED, so this is the one place where "carry on with something" would
 * cost the most: it would bring the agent back on an empty channel flag and
 * nobody would be watching. The caller stops and prints instead.
 * `extraArgs` (the agent's identity flag, lib/agent-identity.mjs) go between
 * the two, so a relaunch is told who it is exactly like the first launch.
 * @param {{ scriptDir?: string, env?: Record<string, string | undefined>,
 *   home?: string, cwd?: string, readFile?: (path: string) => string | null,
 *   sessionArgs?: readonly string[], extraArgs?: readonly string[] }} [opts]
 * @returns {string[] | null}
 */
export function relaunchClaudeArgs({
  scriptDir = '',
  env = process.env,
  home = homedir(),
  cwd = process.cwd(),
  readFile = defaultReadText,
  sessionArgs = [],
  extraArgs = [],
} = {}) {
  // Resolved the SAME way as the first launch (workspace .mcp.json first, then
  // detection). A relaunch that resolved the channel differently from the
  // launch would bring the agent back deaf on a spec it was never listening on,
  // and the marker relaunch path is unattended, so nobody would see it happen.
  const resolution = resolveChannelSpec({ cwd, env, home, readFile, scriptDir })
  if (!isResolvedChannel(resolution)) return null
  return [...launchArgsFor(resolution), ...extraArgs, ...sessionArgs]
}

/** The install method for a relaunch (fresh detection), used to decide whether
 *  the startup gate needs auto-accepting (GAP 2). */
export function relaunchInstallMethod({ scriptDir = '', env = process.env, home = homedir() } = {}) {
  return detectInstallMethod({
    scriptPath: joinDir(scriptDir, 'bgos-install-method.mjs'),
    env,
    home,
  }).method
}

/** Is a file there? Only one proven gone is not: one that cannot be looked at (no access, held, a disk error) is there. */
export function fileThere(path, stat = statSync) {
  try {
    return stat(path, { throwIfNoEntry: false }) !== undefined
  } catch {
    return true
  }
}

/** Best-effort write with parent mkdir; false on failure. */
function defaultWriteFile(path, content) {
  try {
    mkdirSync(dirname(path), { recursive: true })
  } catch {
    return false
  }
  // Whole or not at all (board row fabeef45): a reader never sees the file
  // half written, so an empty supervisor.json can only be what a crash or a
  // power cut left, and reads as stale. The temp file sits beside the target,
  // on the same disk, so the rename is atomic. Windows refuses a rename onto a
  // file another process holds open without delete sharing (an antivirus
  // scan): that one write goes in place, as before.
  const temp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temp, content)
    renameSync(temp, path)
    return true
  } catch {
    defaultRemoveFile(temp)
  }
  try {
    writeFileSync(path, content)
    return true
  } catch {
    return false
  }
}

/** Create `path` with `content` only when it does not exist yet: 'created',
 *  'exists', or 'failed' (no folder, no permission, a full disk). Of two
 *  launchers that find no claim, one wins. The content is written to a temp
 *  file first and hard linked into place, which fails when the name exists
 *  and never shows the file empty (and is the exclusive create that also
 *  holds on NFS). A disk without hard links (FAT, some network shares) gets an
 *  exclusive open instead. */
function defaultCreateExclusive(path, content) {
  const temp = `${path}.${process.pid}.new`
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(temp, content)
  } catch {
    defaultRemoveFile(temp)
    return 'failed'
  }
  try {
    linkSync(temp, path)
    return 'created'
  } catch (err) {
    if (err?.code === 'EEXIST') return 'exists'
  } finally {
    defaultRemoveFile(temp)
  }
  try {
    writeFileSync(path, content, { flag: 'wx' })
    return 'created'
  } catch (err) {
    return err?.code === 'EEXIST' ? 'exists' : 'failed'
  }
}

/** Best-effort delete; false when the file was not removed. */
function defaultRemoveFile(path) {
  try {
    unlinkSync(path)
    return true
  } catch {
    return false
  }
}

/** Spawn the win32 gate helper detached and hidden (stdio ignored, unref'd)
 *  so it outlives nothing and blocks nothing; the console pid is this
 *  launcher's own, which claude shares. */
function defaultSpawnGateHelper({ scriptDir, consolePid, spawnImpl = spawn, writeErr, home = homedir() }) {
  const logFile = joinDir(joinDir(agentDir(home), 'logs'), 'win32-gate-helper.log')
  // The helper's own stdout/stderr go to the log too, so a PowerShell that
  // refuses to run the script (policy, AMSI, a bad path) leaves a reason.
  let logFd = 'ignore'
  try {
    mkdirSync(dirname(logFile), { recursive: true })
    logFd = openSync(logFile, 'a')
  } catch {}
  // NOT detached: a DETACHED_PROCESS powershell exits 0 without running the
  // script at all (measured 2026-08-25: detached -> silent exit 0, attached
  // -> runs, attaches, polls). Hidden so no second window flashes.
  const child = spawnImpl('powershell.exe', win32GateHelperArgs({ scriptDir, consolePid, logFile }), {
    stdio: ['ignore', logFd, logFd],
    detached: false,
    windowsHide: true,
    shell: false,
  })
  child.on?.('error', (err) => writeErr?.(`[hoai] dev-channels gate helper failed to start: ${err?.message ?? err}\n`))
  child.unref?.()
  return child
}

/** What hoai writes to the console before a relaunch on Windows: leave an alternate screen buffer a
 *  killed claude left active (conhost discards it), erase the screen and the scrollback, cursor home.
 *  The gate helper reads the active buffer from 40 lines above the cursor to the window's end; after this there is
 *  nothing of the old claude's there (measured on conhost with the real helper, alternate and main
 *  screen both). */
export const WIN32_CONSOLE_CLEAR = '\x1b[?1049l\x1b[2J\x1b[3J\x1b[H'

/** Write WIN32_CONSOLE_CLEAR to a console stream. Nothing for a stream that is not a TTY (a redirected
 *  stdout: claude draws nowhere a helper reads then). True when it was written. */
export function clearWin32Console(stream) {
  if (!stream?.isTTY) return false
  try {
    stream.write(WIN32_CONSOLE_CLEAR)
    return true
  } catch {
    return false
  }
}

export { parseWin32ProcessRows, win32ShimTargets }

/** Every process on this Windows computer (pid, parent pid, start, name), or null when it could not be
 *  listed. Fails closed: with no SystemRoot there is no System32 powershell to name, and a bare
 *  `powershell.exe` would be looked up in the current folder (the agent's) first.
 *  @param {{ spawnSyncImpl?: typeof spawnSync, env?: Record<string, string | undefined> }} [opts] */
export function listWin32Processes({ spawnSyncImpl = spawnSync, env = process.env } = {}) {
  const root = String(env.SystemRoot ?? env.SYSTEMROOT ?? '').trim()
  if (!root) return null
  const powershell = joinDir(joinDir(joinDir(joinDir(root, 'System32'), 'WindowsPowerShell'), 'v1.0'), 'powershell.exe')
  try {
    const r = spawnSyncImpl(powershell, ['-NoProfile', '-NonInteractive', '-Command', WIN32_PROCESS_ROWS_SCRIPT], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
    })
    if (r?.status !== 0) return null
    return parseWin32ProcessRows(r.stdout)
  } catch {
    return null
  }
}

/** End a claude hoai started through a shim: the processes the shim started (win32ShimTargets), then
 *  the shim. A claude installed by npm is `claude.cmd`, which hoai starts as `cmd.exe /c claude.cmd`,
 *  and node's kill() of that child is TerminateProcess on cmd.exe alone: the real claude under it (node
 *  running cli.js) is not in libuv's kill-on-close job either (it breaks away silently), so it ran on
 *  beside the relaunched one (board row 978da5db, measured with a fake claude behind a real cmd-shim
 *  claude.cmd). True once the listing found the shim and every kill was sent; false (nothing ended,
 *  the caller's own kill() is the fallback) when the processes could not be listed.
 *  @param {number} pid
 *  @param {{ spawnSyncImpl?: typeof spawnSync, env?: Record<string, string | undefined>, kill?: (pid: number) => unknown }} [opts] */
export function endWin32ShimTree(pid, { spawnSyncImpl = spawnSync, env = process.env, kill = (target) => process.kill(target) } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  const processes = listWin32Processes({ spawnSyncImpl, env })
  if (!processes || !processes.some((p) => p.pid === pid)) return false
  for (const target of [...win32ShimTargets(processes, pid), pid]) {
    try {
      kill(target)
    } catch {
      // Already gone.
    }
  }
  return true
}

/**
 * Is `expect` available to auto-accept the dev-channels startup gate? Never on
 * win32 (no expect; win32 uses the console-input helper instead).
 *
 * The well-known paths, AND every PATH directory: spawnExpectScript starts
 * `expect` by name through PATH, and bin/bgos-agent requires only `command -v
 * expect` at install and puts that directory on the service PATH. Checking the
 * fixed list alone would call a Nix or Linuxbrew expect missing, and under
 * HOAI_SUPERVISED that is a refusal (expect-missing): an agent kept down on a
 * host where the installer had just found expect.
 * @param {{ platform: string, env?: Record<string, string | undefined>,
 *   exists?: (path: string) => boolean }} input
 * @returns {boolean}
 */
export function hostHasExpect({ platform, env = process.env, exists = existsSync }) {
  if (platform === 'win32') return false
  const onPath = String(env?.PATH ?? '')
    .split(':')
    .filter((dir) => dir.startsWith('/'))
    .map((dir) => `${dir.replace(/\/+$/, '')}/expect`)
  return ['/usr/bin/expect', '/opt/homebrew/bin/expect', '/usr/local/bin/expect', '/bin/expect', ...onPath].some(
    (p) => {
      try {
        return exists(p)
      } catch {
        return false
      }
    },
  )
}

/**
 * Launch claude and supervise it: while the child runs, poll the agent's
 * state dir for a restart-requested.json marker (written by the daemon's
 * update_rpc handler). Marker present: delete it, SIGTERM the child, await
 * its exit, and relaunch with the correct channel flags RESUMING this agent's
 * own pinned session (--resume <id>, never --continue). This is the restart
 * authority for interactive sessions, Windows included, where no launchd/systemd
 * service exists.
 *
 * Guarantees:
 *   - marker CONTENTS are ignored, existence only, so the marker can never
 *     carry commands (and a stale marker from a previous run is consumed
 *     before the first spawn, never acted on);
 *   - a child exit WITHOUT a marker is a normal exit, no relaunch, exactly
 *     today's behavior;
 *   - at most MAX_RELAUNCHES_PER_WINDOW marker relaunches per rolling hour,
 *     then supervision stops (printed) and the session runs on to a normal
 *     exit;
 *   - supervisor.json is written at start and removed on the way out, and
 *     carries this launcher's pid so the daemon can verify liveness.
 * @param {readonly string[]} args
 * @param {{
 *   platform?: string, env?: Record<string, string | undefined>, home?: string,
 *   cwd?: string, scriptDir?: string,
 *   readFile?: (path: string) => string | null,
 *   listDir?: (path: string) => string[],
 *   spawnImpl?: typeof spawn, writeErr?: (text: string) => void,
 *   exists?: (path: string) => boolean,
 *   writeFile?: (path: string, content: string) => boolean,
 *   removeFile?: (path: string) => boolean,
 *   pollMs?: number, now?: () => number, print?: (line: string) => void,
 *   pidAlive?: (pid: number) => boolean,
 *   pidProcess?: (pid: number) => { command: string | null, startedAtMs: number | null } | null,
 *   generateId?: () => string, hasExpect?: boolean,
 *   freshSession?: boolean,
 *   listProcesses?: () => Array<{ pid: number, uid?: number | null, comm: string, cwd: string | null }>,
 *   sleep?: (ms: number) => Promise<void>,
 *   force?: boolean, incumbentTimeoutMs?: number,
 *   healthyMs?: number,
 *   setTimer?: (fn: () => void, ms: number) => unknown,
 *   clearTimer?: (handle: unknown) => void,
 *   idleRollback?: ((input: { assistantId: string, stateDir: string, home: string, env: Record<string, string | undefined>, cwd: string, launchedAtMs: number, now: number }) => Promise<any>) | null,
 *   keepAlive?: boolean, signal?: AbortSignal | null,
 *   endProcessTree?: ((pid: number) => boolean) | null,
 *   spawnSyncImpl?: typeof spawnSync,
 *   clearConsole?: () => unknown,
 *   claudeLoginFailure?: () => { at: number, text: string } | null,
 *   claudeLoginBackSince?: (at: number) => boolean,
 *   probeClaudeSignedIn?: () => boolean,
 * }} [opts]
 * @returns {Promise<number>}
 *
 * keepAlive (`hoai --keep-alive`, design section 4): an exit of claude on its
 * own is no longer the end. After the fresh fallback has had its one chance,
 * claude is relaunched RESUMING the pinned session after decideKeepAliveBackoff
 * says how long to wait, a crash loop is written to launch-status, and
 * supervisor.json is re-written before every relaunch. `signal` is the stop
 * request: once it aborts, the live claude is stopped and nothing is
 * relaunched (main wires SIGTERM and SIGHUP to it for --keep-alive and for a
 * supervised launch). A stop before anything is armed returns at once.
 */
/** Basename of a comm/path, lowercased, without a trailing .exe. */
function commBase(comm) {
  const base = String(comm ?? '').split(/[\\/]/).pop() ?? ''
  return base.toLowerCase().replace(/\.exe$/, '')
}

/** Normalise a cwd for comparison: forward slashes, no trailing slash,
 *  case-insensitive for win32-style paths (drive letter or backslashes). */
function normalizeCwd(p) {
  const s = String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
  return /^[a-zA-Z]:\//.test(s) || /\\/.test(String(p ?? '')) ? s.toLowerCase() : s
}

/**
 * The caller's own pid plus every ancestor reachable by walking `ppid`, as a
 * Set.
 *
 * It exists because `ownPid` was never enough. hoai and `hoai doctor` are both
 * typed INTO a claude session, so the node process doing the screening has a
 * claude PARENT sitting in exactly the folder being screened. Excluding only
 * our own pid left that parent looking like a same-cwd incumbent: measured live
 * on 2026-09-21, `probeIncumbent({cwd: process.cwd()})` answered
 * {hit:{pid:77299,reason:'same-cwd'},blocks:true} where 77299 was the claude
 * running the probe, so the doctor told the operator to `kill` the session they
 * were typing into, and the launcher waited the full ninety seconds on it and
 * then exited EXIT_INCUMBENT_TIMEOUT naming that same pid.
 *
 * The walk is hostile-input safe by construction: a pid already seen ends it
 * (a ppid cycle, which a reparented process table can show), and so does a
 * parent that is not in the list at all (ps raced us, or the parent already
 * exited). It never loops forever, because that would hang the very probe
 * whose whole job is to not hang.
 * @param {{ processes: Array<{ pid: number, ppid?: number | null }>, pid: number }} input
 * @returns {Set<number>}
 */
export function selfAndAncestorPids({ processes, pid }) {
  const parentOf = new Map()
  for (const p of Array.isArray(processes) ? processes : []) {
    if (!p) continue
    const self = Number(p.pid)
    if (!Number.isFinite(self)) continue
    const parent = Number(p.ppid)
    parentOf.set(self, Number.isFinite(parent) ? parent : null)
  }
  const seen = new Set()
  let cur = Number(pid)
  // `seen.has(cur)` is the cycle brake; `parent == null` is the missing-parent
  // brake. pid 0 is the kernel's placeholder for "no parent", never a process.
  while (Number.isFinite(cur) && cur > 0 && !seen.has(cur)) {
    seen.add(cur)
    const parent = parentOf.get(cur)
    if (parent == null) break
    cur = parent
  }
  return seen
}

/**
 * The incumbent check the singleton guard never had (board row 01a06223,
 * Poseidon 2026-09-02). decideSupervisorArming keys on supervisor.json, a
 * live LAUNCHER; a claude started by hand in the same folder was invisible to
 * it, so a KeepAlive around hoai beside such a session spawned a second claude
 * on the same pinned id. Three rules, each learned by hitting it:
 *   - the process list comes from ps, never pgrep (macOS pgrep omits the
 *     caller's own ancestors, so a session screening its own folder never
 *     sees itself);
 *   - only our own uid is in scope (only that uid can resume the pin), so
 *     another user's agent in an identical path is not ours to wait for;
 *   - within our uid an UNREADABLE cwd is REPORTED but no longer counts as
 *     occupied (2026-09-21). The rule used to be the opposite ("fail toward
 *     waiting, never toward a double launch"), and it stranded a real first
 *     install: one claude under the same uid whose cwd lsof would not show
 *     made every hoai launch wait forever, reprinting a notice every thirty
 *     seconds, on a machine with no conflict at all. An unreadable cwd is not
 *     evidence of a conflict, only an absence of evidence, so the hit is
 *     surfaced as a WARNING (see incumbentBlocks / waitForIncumbent) and the
 *     launch proceeds. A genuine same-cwd process is still a hard block.
 * A same-cwd hit WINS over an unreadable one, whatever order ps lists them in:
 * returning the first unreadable process would hide the real incumbent behind
 * it and hand back exactly the double launch this check exists to prevent.
 *
 * `ignorePids` is the fourth rule, added 2026-09-21: a caller that is itself
 * running INSIDE a claude session passes its own ancestry (see
 * selfAndAncestorPids), because that session is the caller, not a rival for
 * the pin. Without it both callers indicted their own parent: the doctor
 * printed a fix line saying to kill the pid the operator was typing into, and
 * the launcher waited ninety seconds on it and gave up. `ownPid` keeps working
 * exactly as before and is simply the degenerate one-pid case of the same idea.
 * @param {{ processes: Array<{ pid: number, ppid?: number | null, uid?: number | null, comm: string, cwd: string | null }>,
 *   cwd: string, uid?: number | null, ownPid: number,
 *   ignorePids?: Iterable<number> | null }} input
 * @returns {{ pid: number, reason: 'same-cwd' | 'unreadable-cwd' } | null}
 */
export function findIncumbentClaude({ processes, cwd, uid, ownPid, ignorePids = [] }) {
  const target = normalizeCwd(cwd)
  // Guarded the same way `processes` below it is: this is a pure decision
  // surface and every caller injects, so a list that is missing or malformed
  // has to mean "ignore nothing" rather than throw inside the launch path.
  const ignored =
    ignorePids instanceof Set
      ? ignorePids
      : new Set(typeof ignorePids?.[Symbol.iterator] === 'function' ? ignorePids : [])
  let unreadable = null
  for (const p of Array.isArray(processes) ? processes : []) {
    if (!p || p.pid === ownPid || ignored.has(p.pid)) continue
    if (commBase(p.comm) !== 'claude') continue
    if (uid != null && p.uid != null && p.uid !== uid) continue
    if (p.cwd == null) {
      if (!unreadable) unreadable = { pid: p.pid, reason: 'unreadable-cwd' }
      continue
    }
    if (normalizeCwd(p.cwd) === target) return { pid: p.pid, reason: 'same-cwd' }
  }
  return unreadable
}

/**
 * Does a findIncumbentClaude hit justify holding a launch back? Only a
 * 'same-cwd' hit does: that process demonstrably sits in this folder and a
 * pinned session can only be resumed once. An 'unreadable-cwd' hit is an
 * unknown, not a conflict, and treating unknown as occupied is what left a
 * first install waiting forever (2026-09-21). The two callers that matter,
 * the launch wait and the doctor row, must agree on this verdict, so it lives
 * here rather than being spelled out at each of them.
 * @param {{ pid: number, reason: 'same-cwd' | 'unreadable-cwd' } | null | undefined} hit
 * @returns {boolean}
 */
export function incumbentBlocks(hit) {
  return hit?.reason === 'same-cwd'
}

/** How long a launch waits for a blocking incumbent before it gives up and
 *  says so. Ninety seconds is long enough for a session being closed by hand
 *  ("/exit, then run hoai") and short enough that an operator gets an answer
 *  instead of a terminal that never returns. Overridable per call (timeoutMs)
 *  because the tests must not spend real seconds. */
export const INCUMBENT_WAIT_TIMEOUT_MS = 90_000

/**
 * The message printed instead of launching when the incumbent wait times out.
 * It names the pid and what to do about it, and it claims nothing it has not
 * established: hoai saw a process that looks like this folder's claude, which
 * on a recycled pid can be something else entirely, so "confirm before you
 * kill it" is part of the instruction, exactly as in the already-supervised
 * refusal.
 * @param {{ pid: number | null, cwd: string, waitedMs?: number }} input
 * @returns {string}
 */
export function incumbentTimeoutMessage({ pid, cwd, waitedMs = INCUMBENT_WAIT_TIMEOUT_MS }) {
  const seconds = Math.max(1, Math.round(Number(waitedMs) / 1000))
  return (
    `[hoai] STOPPING rather than launching: another claude (pid ${pid}) still looks like it ` +
    `owns ${cwd} after waiting ${seconds}s for it to exit, and a pinned session can only be ` +
    `resumed once. Inspect it with \`ps -p ${pid}\`, and stop it with \`kill ${pid}\` only ` +
    'after confirming it really is this agent (a reused pid could be an unrelated process). ' +
    'To launch anyway without waiting at all, run `hoai --force`.'
  )
}

/**
 * Wait until no BLOCKING incumbent claude owns `cwd` (see findIncumbentClaude
 * and incumbentBlocks). Prints once at the start and then about every thirty
 * seconds, so an operator at the terminal knows why hoai is not launching, and
 * gives up at `timeoutMs` rather than waiting out the user's whole afternoon:
 * an endless wait is indistinguishable from a hang, and that is how it was
 * reported (2026-09-21). A non-blocking unreadable-cwd hit prints one WARNING
 * naming the pid and does not hold the launch. The clock, the timers and the
 * process list are injected so tests are deterministic and never sleep.
 * `ignorePids` is forwarded to findIncumbentClaude unchanged, so a launcher
 * started from inside a claude session can hand over its own ancestry and not
 * spend ninety seconds waiting for the session that is running it (2026-09-21).
 * `stopped` ends the wait the moment the launch is asked to stop (the service
 * stopping an unattended launch), so a stop is never held for the full wait.
 * @param {{ cwd: string, uid?: number | null, ownPid: number,
 *   listProcesses: () => Array<{ pid: number, ppid?: number | null, uid?: number | null, comm: string, cwd: string | null }>,
 *   sleep: (ms: number) => Promise<void>, print: (line: string) => void,
 *   pollMs?: number, now?: () => number, timeoutMs?: number,
 *   ignorePids?: Iterable<number> | null, stopped?: () => boolean }} input
 * @returns {Promise<{ waited: boolean, polls: number, lastPid: number | null, timedOut: boolean, stopped?: true }>}
 */
export async function waitForIncumbent({
  cwd,
  uid,
  ownPid,
  listProcesses,
  sleep,
  print,
  pollMs = 1000,
  now = Date.now,
  timeoutMs = INCUMBENT_WAIT_TIMEOUT_MS,
  ignorePids = [],
  stopped = () => false,
}) {
  let polls = 0
  let lastPid = null
  let lastPrintPoll = -Infinity
  let warnedUnreadable = false
  const startedAt = now()
  const limit = Math.max(0, Number(timeoutMs))
  const printEvery = Math.max(1, Math.round(30_000 / Math.max(1, pollMs)))
  while (true) {
    // Asked to stop (the service is stopping this launch): the caller arms
    // nothing, so there is nothing left to wait for.
    if (stopped()) return { waited: polls > 1, polls, lastPid, timedOut: false, stopped: true }
    polls += 1
    const hit = findIncumbentClaude({ processes: listProcesses(), cwd, uid, ownPid, ignorePids })
    if (hit && !incumbentBlocks(hit) && !warnedUnreadable) {
      warnedUnreadable = true
      print(
        `[hoai] WARNING: another claude of yours (pid ${hit.pid}) is running and its working ` +
          `directory could not be read, so hoai cannot tell whether it is in ${cwd}. Launching ` +
          'anyway, because an unreadable directory is not evidence of a conflict. If this agent ' +
          `ends up with two live sessions, check that pid with \`ps -p ${hit.pid}\` and stop one.`,
      )
    }
    if (!incumbentBlocks(hit)) return { waited: polls > 1, polls, lastPid, timedOut: false }
    lastPid = hit.pid
    if (now() - startedAt >= limit) return { waited: polls > 1, polls, lastPid, timedOut: true }
    if (polls - lastPrintPoll >= printEvery) {
      lastPrintPoll = polls
      print(
        `[hoai] waiting for an incumbent claude (pid ${hit.pid}) in ${cwd} to exit before ` +
          'taking over; a pinned session can only be resumed once',
      )
    }
    await sleep(pollMs)
  }
}

/** How long `ps` and each `lsof` get before the incumbent probe gives up on
 *  them. Neither command has a deadline of its own, and `lsof -p <pid> -d cwd`
 *  blocks INDEFINITELY when any mount on the host is wedged (a dead NFS or
 *  FUSE server is the classic one). Unbounded, that made `hoai doctor` inherit
 *  the very hang it exists to diagnose: it printed not one row, and the
 *  bootstrap preflight stalled with no output at all (2026-09-21). Two seconds
 *  is far longer than either command needs on a healthy host, and a probe that
 *  times out simply leaves that process's cwd null, which since 2026-09-21 is
 *  the SAFE direction: an unreadable cwd is reported and no longer blocks a
 *  launch (see incumbentBlocks). */
export const PROCESS_PROBE_TIMEOUT_MS = 2_000

/** Posix process list for the incumbent check: `ps -Axo pid=,ppid=,uid=,comm=`,
 *  then the cwd of every claude through lsof (null when unreadable).
 *
 *  Two things beyond "every claude" are in the list on purpose.
 *
 *  ppid, so a caller can exclude its own claude ancestry (selfAndAncestorPids);
 *  without it the launcher and the doctor both indicted the session they were
 *  running inside (2026-09-21).
 *
 *  And the caller's OWN ancestry rows, claude or not. The chain from a `hoai`
 *  typed into a claude session runs node -> zsh -> claude -> tmux -> launchd:
 *  a claude-only list cannot bridge the shell in the middle, so the ancestry
 *  walk stopped at the node process and the claude parent was still reported
 *  as a blocking incumbent (measured that way on 2026-09-21 after ppid alone
 *  had been added). These extra rows cost nothing to the readers: every caller
 *  runs them through findIncumbentClaude, which keeps only comm === claude.
 *
 *  win32 returns an empty list in this phase: the fleet's Windows switch script
 *  kills the tmux claude before starting hoai, and a cwd probe for another
 *  process there is a different tool (documented on board row 01a06223).
 *  `spawn` and `selfPid` are injected only so the tests can drive the parse,
 *  the ancestry and the timeouts without a real ps or a real wedged mount.
 *  @param {string} [platform]
 *  @param {{ spawn?: typeof spawnSync, timeoutMs?: number, selfPid?: number }} [opts] */
export function defaultListProcesses(platform = process.platform, opts = {}) {
  if (platform === 'win32') return []
  const run = opts.spawn ?? spawnSync
  const timeout = opts.timeoutMs ?? PROCESS_PROBE_TIMEOUT_MS
  const selfPid = opts.selfPid ?? process.pid
  try {
    const ps = run('ps', ['-Axo', 'pid=,ppid=,uid=,comm='], { encoding: 'utf8', timeout })
    // A timed-out spawnSync reports status null, which this already rejects.
    if (ps.status !== 0 || !ps.stdout) return []
    const all = []
    for (const line of ps.stdout.split('\n')) {
      // Four fields now, and comm stays the trailing catch-all because a
      // command name may legitimately contain spaces ("Google Chrome Helper").
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/)
      if (!m) continue
      all.push({ pid: Number(m[1]), ppid: Number(m[2]), uid: Number(m[3]), comm: m[4].trim(), cwd: null })
    }
    const ancestry = selfAndAncestorPids({ processes: all, pid: selfPid })
    const out = []
    for (const p of all) {
      const isClaude = commBase(p.comm) === 'claude'
      if (!isClaude && !ancestry.has(p.pid)) continue
      // lsof is only asked about claude: nothing else can be an incumbent, and
      // every probe skipped is a probe that cannot wedge.
      if (isClaude) {
        try {
          const lsof = run('lsof', ['-a', '-p', String(p.pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8', timeout })
          // A killed-on-timeout lsof leaves no usable 'n' line, so cwd stays
          // null: unreadable, which warns rather than blocking.
          const n = String(lsof?.stdout ?? '').split('\n').find((l) => l.startsWith('n'))
          if (n) p.cwd = n.slice(1)
        } catch {
          p.cwd = null
        }
      }
      out.push(p)
    }
    return out
  } catch {
    return []
  }
}

export async function superviseClaude(args, opts = {}) {
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  const home = opts.home ?? homedir()
  const cwd = opts.cwd ?? process.cwd()
  const scriptDir = opts.scriptDir ?? ''
  const readFile = opts.readFile ?? defaultReadText
  const listDir = opts.listDir ?? defaultListDir
  const spawnImpl = opts.spawnImpl ?? spawn
  const writeErr = opts.writeErr ?? ((text) => process.stderr.write(text))
  const exists = opts.exists ?? existsSync
  const writeFile = opts.writeFile ?? defaultWriteFile
  const removeFile = opts.removeFile ?? defaultRemoveFile
  const pollMs = opts.pollMs ?? MARKER_POLL_MS
  const now = opts.now ?? Date.now
  const print = opts.print ?? ((line) => console.log(line))
  const pidAlive = opts.pidAlive ?? defaultPidAlive
  const pidProcess = opts.pidProcess ?? ((pid) => defaultPidProcess(pid, platform, { readFile }))
  // The boot clock every supervisor.json stamp carries (review 3 F1), read
  // through the same reader as everything else here; null off Linux.
  const bootClock = opts.bootClock ?? (() => readBootClock({ platform, readFile }))
  // Taking over a holder that supervises nothing (decideSupervisorArming). The
  // real process table and the real kill only go together with the real pid
  // readers: a test that fakes a pid never has a real process read or signalled
  // under that number.
  const realPids = opts.pidAlive === undefined && opts.pidProcess === undefined
  const holderChildren = opts.holderChildren ?? (realPids ? (pid) => readChildProcesses({ platform, pid }) : () => null)
  const holderInFolder = opts.holderInFolder ?? (realPids ? (pid) => defaultHolderInFolder(pid, platform, cwd) : () => true)
  const signalPid =
    opts.signalPid ??
    (realPids && opts.holderChildren === undefined
      ? (pid, signal) => {
          try {
            process.kill(pid, signal)
            return true
          } catch {
            return false
          }
        }
      : () => false)
  const createExclusive =
    opts.createExclusive ??
    (opts.writeFile ? (path, content) => (exists(path) ? 'exists' : writeFile(path, content) ? 'created' : 'failed') : defaultCreateExclusive)
  // The launcher's own watchdog (lib/launcher-liveness.mjs). Only over a real
  // claude: a child from an injected spawn is no process it could look at.
  const startWatchdog = opts.startWatchdog ?? (spawnImpl === spawn ? startLauncherWatchdog : () => null)
  const takeoverConfirmMs = opts.takeoverConfirmMs ?? TAKEOVER_CONFIRM_MS
  const takeoverPollMs = opts.takeoverPollMs ?? TAKEOVER_POLL_MS
  const takeoverTermWaitMs = opts.takeoverTermWaitMs ?? TAKEOVER_TERM_WAIT_MS
  const takeoverKillWaitMs = opts.takeoverKillWaitMs ?? TAKEOVER_KILL_WAIT_MS
  const mtimeMs = opts.mtimeMs ?? fileMtimeMs
  const generateId = opts.generateId ?? randomUUID
  const hasExpect = opts.hasExpect ?? hostHasExpect({ platform, env, exists: opts.expectExists ?? existsSync })
  const freshSession = opts.freshSession === true
  const healthyMs = opts.healthyMs ?? RELAUNCH_HEALTHY_MS
  const setTimer = opts.setTimer ?? setTimeout
  const clearTimer = opts.clearTimer ?? clearTimeout
  // The idle update's way back for a launch with no channel heartbeat (idleRollbackNeverArrived). Real only over the
  // real files (main hands its reader on, which is the real one unless a test faked it): a test that fakes them passes
  // its own, or has none.
  const idleRollback = opts.idleRollback !== undefined ? opts.idleRollback : readFile === defaultReadText ? idleRollbackNeverArrived : null
  const noteIdleWayBack = (back) => {
    const rec = back?.record
    if (!rec || back.outcome === 'none') return
    if (back.outcome === 'rolled_back') {
      print(`[hoai] the restart onto ${rec.target} never reported in (no daemon came up on it): the install is back on ${rec.from}, and ${rec.target} is held on this computer`)
    } else if (back.outcome === 'rollback_failed') {
      print(`[hoai] the restart onto ${rec.target} never reported in, and putting the install back on ${rec.from} did not take (${back.reason}); ${rec.target} is held on this computer`)
    } else {
      print(`[hoai] the restart onto ${rec.target} never reported in; this agent has used its one way back, so the install stays on ${rec.target}`)
    }
  }
  const listProcesses = opts.listProcesses ?? (() => defaultListProcesses(platform))
  const force = opts.force === true
  const incumbentTimeoutMs = opts.incumbentTimeoutMs ?? INCUMBENT_WAIT_TIMEOUT_MS
  const probeIdentityFlag = opts.probeIdentityFlag ?? (() => defaultProbeIdentityFlag({ platform, env }))
  const keepAlive = opts.keepAlive === true
  const stopSignal = opts.signal ?? null
  // Has the Claude login every agent of this credential store shares failed? Asked only for a launch
  // with no channel heartbeat: the CLI's own records, in the store it signs in through.
  const loginStore = { configDir: claudeConfigDir({ env, home }), listDir, mtimeMs: fileMtimeMs, readTail: (path) => readFileTail(path, LOGIN_TAIL_BYTES) }
  const claudeLoginFailure = opts.claudeLoginFailure ?? (() => fleetClaudeLoginFailure({ ...loginStore, now: now() }))
  const createLoginCheck = () => createClaudeSignInCheck({
    platform, configDir: loginStore.configDir, env, now, run: opts.spawnSyncImpl, probe: opts.probeClaudeSignedIn,
    onUnsupportedVersion: () => print(
      '[hoai] Automatic login status checks require Claude Code 2.1.317 or newer. Update Claude Code to 2.1.317 or newer ' +
      'to enable them. The login failure stays held until a safe status check succeeds or an agent answers after the failure.',
    ),
  })
  let signedInSince = createLoginCheck()
  // Has the login come back since a failure: a sign-in after it, or an agent's answer after it.
  const claudeLoginBackSince =
    opts.claudeLoginBackSince ??
    ((at) => signedInSince(at) || fleetClaudeLoginAnswered({ ...loginStore, since: at }))
  // The shared login failure an alert was made for: it stands, across relaunches too, until the
  // login comes back after it.
  let loginFailure = null
  // Nobody at the terminal (bin/bgos-agent run.sh v2): see SUPERVISED_ENV.
  const supervised = isSupervisedLaunch(env)
  // In tmux the launcher has a terminal and relays it; under launchd with no
  // tmux stdin is /dev/null (see buildGateAutoAcceptExpect).
  const stdinIsTTY = opts.stdinIsTTY ?? Boolean(process.stdin?.isTTY)
  // Set once the agent's state dir is known; the supervised expect tail writes
  // launch-status there and reads run.sh's fail count from it.
  let supervisedStateDir = ''
  // Every wait here (the incumbent wait, the keep-alive backoff) ends early on a
  // stop request: a launcher told to stop must not sit out a 60 s timer first
  // (and a ref'd timer would hold the process open for that long). An injected
  // sleep (tests) is used as given.
  const sleep =
    opts.sleep ??
    ((ms) =>
      new Promise((resolve) => {
        if (stopSignal?.aborted) return resolve()
        let handle = null
        const done = () => {
          if (handle !== null) clearTimer(handle)
          stopSignal?.removeEventListener?.('abort', done)
          resolve()
        }
        stopSignal?.addEventListener?.('abort', done, { once: true })
        handle = setTimer(done, ms)
      }))

  // Ending claude for a relaunch or a stop. On Windows the claude under the shim too, not the shim
  // alone (endWin32ShimTree: the cmd.exe of the npm shim left the real claude running), and never
  // deeper (what the daemon detached lives on). Only a claude node's own spawn started and whose exit
  // is not recorded yet, so its pid is still its own: a child from an injected spawn (a test's fake)
  // is ended by its own kill(), never by a kill aimed at a made up pid that may be anyone's.
  const endProcessTree =
    opts.endProcessTree ??
    (platform === 'win32' && spawnImpl === spawn ? (pid) => endWin32ShimTree(pid, { spawnSyncImpl: opts.spawnSyncImpl ?? spawnSync, env }) : null)
  // Only the npm shim hides claude: a native claude.exe is ended by its own kill(), its children with
  // its job as on main, and pays for no listing.
  const shimFile = String(env.ComSpec ?? env.COMSPEC ?? '').trim() || 'cmd.exe'
  const endClaude = (child) => {
    if (platform === 'win32' && endProcessTree && child.spawnfile === shimFile && child.exitCode == null && child.signalCode == null) {
      if (endProcessTree(child.pid)) return
      print(`[hoai] could not list the processes under claude (pid ${child.pid}); ending that process alone`)
    }
    child.kill()
  }

  // GAP 2: a clone (dev) launch shows the dev-channels confirm prompt at
  // (re)start; an unattended supervised launch strands on it. When expect is
  // available, spawn claude under it and auto-accept the gate (mirror of the
  // fleet's run.expect); otherwise spawn directly and warn once.
  let warnedGate = false
  const spawnGateHelper = opts.spawnGateHelper ?? defaultSpawnGateHelper
  const clearConsole = opts.clearConsole ?? (() => clearWin32Console(process.stdout))
  // As endProcessTree above: a caller with its own spawn (a test) gets no real helper.
  const watchAccountScreen = opts.watchAccountScreen ?? (spawnImpl === spawn ? watchConsoleAccount : null)
  // The claude under the npm shim, the process the watch guards (win32ShimClaude). Likewise none for a caller with its
  // own spawn: a shim child of its gets no watch.
  const shimClaude = opts.shimClaude ?? (spawnImpl === spawn ? (pid, still) => win32ShimClaude(pid, { env, still }) : async () => null)
  let spawnsSoFar = 0
  // THE ACCOUNT QUESTION (lib/gate-block.tcl) is answered for an agent HOAI itself brings back: its
  // service started it, or a restart was asked for (the app, an update: the restart marker). A person
  // who types hoai is there to answer it, so their launch gets no login and the block presses nothing.
  let helperStarted = supervised
  // Where a launch that is not supervised records a copied chat, for the owner's notice.
  let copiedDir = ''
  // HOAI itself chose a saved account's folder for the coming start: written only by readSelection, from
  // applyHelperAccount's answer.
  let savedAccountChosen = false
  // Windows has no expect, so there a helper on this console answers the question (lib/account-keys.mjs),
  // for the same launches. An agent's own task starts hoai with --keep-alive and nothing else that says so.
  const watchesAccount = () => platform === 'win32' && watchAccountScreen !== null && (helperStarted || keepAlive)
  const spawnSupervised = (spawnArgs, onSpawn, onGateHelperExit) => {
    const relaunch = spawnsSoFar > 0
    spawnsSoFar += 1
    const method = relaunchInstallMethod({ scriptDir, env, home })
    // The login (and its enabled plugins) can change between two children.
    opts.prepareHooks?.(method, relaunch)
    // Built at every spawn: main() adds the plan's env before the first one.
    const childEnv = childEnvWithoutSupervision(env, platform)
    // Supervised, the gate is handled whatever detection says: every launch
    // carries the dev-channels flag, so the warning shows on every launch, and
    // an 'unknown' method (a workspace .mcp.json beside an npx root) would
    // otherwise hand claude a screen nobody will ever answer.
    if (supervised || relaunchNeedsGateAutoAccept(method)) {
      if (platform === 'win32') {
        // No expect on Windows: claude gets the console, and a hidden helper
        // attached to that same console accepts the gate once it is on screen.
        // A relaunch shares this console with the claude it replaced, which has
        // ended by now, and a killed claude leaves its last screen behind (the
        // gate in the alternate screen buffer included). The new helper reads the
        // screen seconds before the new claude draws anything, so a gate left
        // there got this launch's one Enter and the new gate none (board row
        // 978da5db, measured with a fake claude). Cleared first, screen and
        // scrollback, hoai's own lines about the relaunch included; never before
        // the first launch, so what a person had on screen before hoai is kept.
        if (relaunch) clearConsole()
        const exited = spawnClaude(spawnArgs, { platform, env, spawnImpl, writeErr, onSpawn, childEnv })
        try {
          const helper = spawnGateHelper({ scriptDir, consolePid: process.pid, spawnImpl, writeErr, home })
          print(`[hoai] dev-channels gate helper armed (helper pid ${helper?.pid ?? '?'}, console ${process.pid})`)
          // Its exit code says whether the gate is PROVEN answered (WIN32_GATE_EXIT_UNPROVEN).
          helper?.on?.('exit', (code) => onGateHelperExit?.(code))
        } catch (err) {
          writeErr(`[hoai] could not start the dev-channels gate helper: ${err?.message ?? err}\n`)
        }
        return exited
      }
      if (hasExpect) {
        const script = buildGateAutoAcceptExpect({
          claudePath: 'claude',
          args: spawnArgs,
          supervised:
            supervised && supervisedStateDir
              ? { stateDir: supervisedStateDir, interactive: stdinIsTTY, compact: compactStatus(env) }
              : null,
          copiedDir,
          // Its account is taken for the folder's only when nothing known signs claude in otherwise.
          savedAccount: helperStarted && savedAccountChosen && signsInWithFolderAccount({ env: childEnv, home, cwd, read: readFile, exists }),
        })
        // The login claude will run as (its env, so its config folder), for the account rule.
        const login = helperStarted ? agentLoginEmail({ env: childEnv, home, read: readFile }) : null
        if (login) childEnv[GATE_LOGIN_ENV] = login
        return spawnExpectScript(script, { spawnImpl, writeErr, onSpawn, childEnv })
      }
      if (!warnedGate) {
        warnedGate = true
        writeErr(
          '[hoai] this restart may block on the dev-channels confirmation prompt, and ' +
            'no `expect` was found to auto-accept it. Install expect (e.g. brew install ' +
            'expect, or apt install expect) so unattended restarts can pass the gate.\n',
        )
      }
    }
    // The account watch reads this console too, so what a killed claude left on it goes first.
    if (relaunch && watchesAccount()) clearConsole()
    return spawnClaude(spawnArgs, { platform, env, spawnImpl, writeErr, onSpawn, childEnv })
  }

  const resolvedId = superviseAssistantId({ cwd, env, home, readFile, listDir })
  // The agent the SERVICE was installed for. It fills in for a folder that
  // declares nothing (finding 7: the pin must still be this agent's), and it
  // must agree with a folder that does declare one.
  const serviceId = supervised ? supervisedServiceId(env) : ''
  if (resolvedId && serviceId && resolvedId !== serviceId) {
    writeFile(
      joinDir(joinDir(agentDir(home), serviceId), LAUNCH_STATUS_FILE_NAME),
      `${launchStatusLine({ outcome: 'identity-mismatch', fields: { folder: resolvedId, service: serviceId }, at: new Date(now()) })}\n`,
    )
    print(
      `[hoai] STOPPING (identity-mismatch): this service was installed for agent ${serviceId}, but ${cwd} ` +
        `is agent ${resolvedId}. Launching would start agent ${resolvedId} under a supervisor that believes ` +
        `it runs ${serviceId}. Reinstall the service with the folder that belongs to agent ${serviceId}.`,
    )
    return EXIT_SUPERVISED_IDENTITY_MISMATCH
  }
  const id = resolvedId || serviceId
  if (!id) {
    // No identity, so no pin, so every relaunch of a keep-alive loop would be a
    // brand NEW conversation (finding 7, the exact defect that made Ava add
    // --resume by hand). Unattended, the honest answer is to stop and say so.
    if (keepAlive || supervised) {
      print(
        '[hoai] STOPPING (identity-unknown): an unattended launch needs to know which agent this folder is, ' +
          'so that every relaunch resumes that agent\'s own conversation. This folder has no ' +
          `${FOLDER_PIN_FILE} pin and no BGOS_ASSISTANT_ID, and this host has no single paired agent. ` +
          'Pair this folder first (hoai pair <CODE>), then start it again.',
      )
      return EXIT_UNATTENDED_NEEDS_PERSON
    }
    return spawnSupervised(args)
  }
  const stateDir = joinDir(agentDir(home), id)
  const supervisorPath = joinDir(stateDir, SUPERVISOR_FILE_NAME)
  // On the way out the claim goes only while it is still this launcher's own
  // (review rvproviderfix3 F2): read, compare, remove. An overlapping restart
  // may already have written a newer launcher's record there; deleting it left
  // that live launcher unclaimed. A record that cannot be read is not proven
  // ours and is left; the next arming reclaims a malformed one as stale.
  const releaseOwnClaim = () => {
    let holder = null
    try {
      holder = JSON.parse(String(readFile(supervisorPath) ?? 'null'))?.pid ?? null
    } catch {
      holder = null
    }
    if (Number(holder) === process.pid) removeFile(supervisorPath)
  }
  const markerPath = joinDir(stateDir, RESTART_MARKER_FILE_NAME)
  // What whoever wrote that marker left for the session the restart brings up (lib/restart-notice.mjs). The restart is
  // made now, however long the marker waited; a saved brain starts a fresh chat, which has nothing to be told. A notice
  // that was not left with this marker (written at `markerAtMs`) is another restart's: it goes, and nobody is named.
  const noticePath = joinDir(stateDir, RESTART_NOTICE_FILE_NAME)
  const noticeRestartMade = (brainSaved, markerAtMs) => {
    const notice = brainSaved ? null : restampedRestartNotice(readFile(noticePath), { markerAtMs, atMs: now() })
    if (notice) writeFile(noticePath, notice)
    else removeFile(noticePath)
  }
  // A restart this launcher does not make: no later session is told it was. One left after that marker is another's.
  const dropNotice = (markerAtMs) => dropUnmadeRestartNotice({ fs: { readFile, rm: removeFile }, stateDir, markerAtMs })
  // On Windows the daemon takes a restart this launcher refused over (lib/marker-takeover.mjs TAKEOVER_OFF_ENV turns that off).
  const daemonTakesOver = platform === 'win32' && String(env.HOAI_MARKER_TAKEOVER ?? '').trim().toLowerCase() !== 'off'
  /** When the marker of a refused restart was written, until the next claude starts: that one may be the takeover's. */
  let refusedMarkerAtMs = null
  // Right before each claude: only the launcher knows whether that one resumes its conversation or starts an empty one.
  const noticeBeforeLaunch = (launchArgs) => {
    if (refusedMarkerAtMs !== null) dropNotice(refusedMarkerAtMs)
    refusedMarkerAtMs = null
    const notice = launchedRestartNotice(readFile(noticePath), { resumed: launchArgs.includes('--resume') })
    if (notice) writeFile(noticePath, notice)
  }
  // How this agent's most recent launch went, for `hoai-agent status`, the
  // WEDGED line and the watcher. Only an unattended launch writes it: a person
  // at a terminal reads the same words on screen.
  // The next try launch-status names: the Helper leaves this agent to it (lib/agent-restart.mjs decideDeafBudget),
  // so it is written again whenever that time moves, and after any other word took its place.
  let namedAtMs = null
  /** False only when the write failed. */
  const noteStatus = (outcome, fields = {}) => {
    if (outcome !== 'no-channel-heartbeat') namedAtMs = null
    if (!keepAlive && !supervised) return true
    return writeFile(
      joinDir(stateDir, LAUNCH_STATUS_FILE_NAME),
      `${launchStatusLine({ outcome, fields, at: new Date(now()) })}\n`,
    ) !== false
  }
  if (supervised) supervisedStateDir = stateDir
  else copiedDir = stateDir
  // Nobody at the terminal: the launches noteStatus reports on, and the only ones hoai relaunches
  // for a gate that is not proven answered or a channel that never sent a heartbeat (board row
  // d806c69f). A person at the terminal sees the screen and is never relaunched under.
  const unattended = keepAlive || supervised
  // The channel's heartbeat: the beacon the daemon touches while it delivers (lib/pairing-lock.ts).
  const beaconPath = joinDir(pluginStateDirFor({ env, home, assistantId: id, cwd }), BEACON_HEARTBEAT_FILE_NAME)
  /** The agent's pairing lock, held by its plugin from its start (lib/pairing-lock.ts). */
  const lockPath = `${String(env.BGOS_CREDENTIALS_PATH ?? '').trim() || joinDir(agentDir(home), `credentials-${id}.json`)}.lock`
  // Launches in a row with no channel heartbeat, relaunched further and further apart and never given
  // up on (lib/deaf-relaunch.mjs): how many relaunches counted, and how many were free because the
  // launch before them never tried the plugin. A launch that does send a heartbeat clears both.
  let deafTries = 0
  let deafFree = 0
  const heartbeatWait = heartbeatWaitMs(env)
  // Claude Code's memory of a failed connect of the plugin, in the store THIS launch reads
  // (lib/claude-preseed.mjs). The real file only over the real files, as with idleRollback.
  const connectCacheFs = opts.connectCacheFs !== undefined ? opts.connectCacheFs : readFile === defaultReadText ? undefined : null
  const connectCache = () => ({ configDir: claudeConfigDir({ env, home }), now: now(), fs: connectCacheFs })
  const rememberedFailure = () => (connectCacheFs === null ? null : readConnectFailure(connectCache()))
  const clearRememberedFailure = () => (connectCacheFs === null ? { state: 'none' } : clearConnectFailure(connectCache()))
  const skippedUntil = (failure) =>
    `Claude Code is skipping the HOAI plugin until ${new Date(failure.untilMs).toISOString()}, because it was too slow to ` +
    `start at ${new Date(failure.atMs).toISOString()}, and hoai could not take that note away (${failure.why})`
  // Supervised on posix, the startup gates are answered under expect or not at
  // all. Without it claude would sit on the dev-channels warning (shown on
  // every launch) with nobody there: alive to the service, deaf to the owner.
  if (supervised && platform !== 'win32' && !hasExpect) {
    noteStatus('expect-missing')
    print(
      '[hoai] STOPPING (expect-missing): this agent runs unattended and Claude Code shows a startup ' +
        'screen on every launch; hoai answers it under expect, and no expect was found. Install it ' +
        '(macOS ships it; on Linux: apt install expect), and the agent starts on its next lap.',
    )
    return EXIT_SUPERVISED_NO_EXPECT
  }
  // A relaunch whose channel no longer resolves stops loudly (see
  // unresolvedChannelMessage); unattended, the reason also goes to launch-status.
  const stopUnresolved = () => {
    const resolution = resolveChannelSpec({ cwd, env, home, readFile, scriptDir })
    noteStatus('channel-unresolved', { detail: String(resolution.reason ?? '').trim() || 'undetermined' })
    print(unresolvedChannelMessage(resolution))
    return EXIT_CHANNEL_UNRESOLVED
  }
  // Incumbent wait: never start a second session beside a claude that already
  // owns this folder, supervised or not (a hand-started one is invisible to the
  // supervisor.json guard below). See findIncumbentClaude for the rules.
  //
  // --force skips the check ENTIRELY rather than waiting zero milliseconds: the
  // user typed it to launch now, so there is no notice to print and no process
  // list to consult. It is the answer to a wait that cannot be right in every
  // case, because ps and lsof are all it has to go on.
  if (force) {
    print(
      '[hoai] --force: launching without waiting for any other claude in this folder, as asked. ' +
        'If another session is live here, both are now resuming the same pinned id.',
    )
  } else {
    // Our own claude PARENT is not a rival for the pin, it is the terminal the
    // operator typed `hoai` into. Excluding only process.pid left the launcher
    // waiting the full ninety seconds on that session and then exiting
    // EXIT_INCUMBENT_TIMEOUT with its pid in the message, telling the user to
    // kill the window they were sitting in (measured live 2026-09-21, pid
    // 77299 in its own cwd). The ancestry is read once: it cannot change under
    // us in a way that matters, since an ancestor that exits is gone anyway.
    const ignorePids = selfAndAncestorPids({ processes: listProcesses(), pid: process.pid })
    const incumbent = await waitForIncumbent({
      cwd,
      uid: typeof process.getuid === 'function' ? process.getuid() : null,
      ownPid: process.pid,
      listProcesses,
      sleep,
      print,
      pollMs: Math.max(pollMs, 250),
      now,
      timeoutMs: incumbentTimeoutMs,
      ignorePids,
      stopped: () => stopSignal?.aborted === true,
    })
    // Giving up is an outcome, not a hang: say which pid, how to look at it and
    // how to launch anyway, then hand back a code a wrapper can act on.
    if (incumbent.timedOut) {
      noteStatus('incumbent-timeout', { pid: incumbent.lastPid ?? 'unknown' })
      print(incumbentTimeoutMessage({ pid: incumbent.lastPid, cwd, waitedMs: incumbentTimeoutMs }))
      return EXIT_INCUMBENT_TIMEOUT
    }
    // A wait ended by a stop request took nothing over: the incumbent may well still be there.
    if (incumbent.waited && !incumbent.stopped) {
      print(`[hoai] the incumbent claude (pid ${incumbent.lastPid}) has exited; taking over assistant ${id}`)
    }
  }
  // A stop that came before anything was armed (main wires SIGTERM and SIGHUP
  // to it for an unattended launch): nothing to clean up, nothing to start.
  if (stopSignal?.aborted) return exitCodeForChild(null, 'SIGTERM')
  // -- Claiming the agent: supervisor.json (board row fabeef45) ---------------
  // 'armed', 'unarmed' (nowhere to write it), or the exit code of a refusal.
  // A claim that is absent is created exclusively. One that is there (stale,
  // or naming a holder that supervises nothing) is replaced under the takeover
  // lock, judged again under it, so of two launchers only one ever arms.
  const takeoverLockPath = `${supervisorPath}${TAKEOVER_LOCK_SUFFIX}`
  const armBody = () => supervisorFileBody(process.pid, new Date(now()).toISOString(), bootClock())
  // The claim as the last judgement read it: it is replaced only while it still says that.
  let judgedRaw = null
  const decideArmingNow = () => {
    judgedRaw = readFile(supervisorPath)
    return decideSupervisorArming({ existingRaw: judgedRaw, ownPid: process.pid, pidAlive, pidProcess, holderChildren, holderInFolder, now: now() })
  }
  const refuseOwned = (ownerPid) => {
    noteStatus('already-supervised', { owner: ownerPid })
    print(
      `[hoai] assistant ${id} is already supervised by a live launcher (pid ${ownerPid}). ` +
        'Not starting a second session. If that launcher is actually stale, remove ' +
        `${supervisorPath} and re-run hoai; only stop pid ${ownerPid} after confirming ` +
        'it really is this agent (a reused pid could be an unrelated process).',
    )
    return EXIT_ALREADY_SUPERVISED
  }
  const ownerNow = () => parseSupervisorRecord(readFile(supervisorPath))?.pid ?? 'unknown'
  const standDown = (ownerPid) => {
    noteStatus('takeover-in-progress', { owner: ownerPid ?? 'none' })
    print(`[hoai] another launcher is taking assistant ${id} over right now (${takeoverLockPath}); not starting a second session`)
    return EXIT_ALREADY_SUPERVISED
  }
  // The takeover lock: {pid, startedAt}. One left empty, unreadable, by a
  // launcher that is gone, or older than any takeover takes, is stale.
  const takeoverLockIsStale = (raw) => {
    let lock
    try {
      lock = JSON.parse(String(raw ?? ''))
    } catch {
      return true
    }
    const at = typeof lock?.startedAt === 'string' ? Date.parse(lock.startedAt) : Number.NaN
    if (!Number.isInteger(lock?.pid) || lock.pid <= 0 || lock.pid === process.pid || !Number.isFinite(at)) return true
    return !pidAlive(lock.pid) || Math.abs(now() - at) > TAKEOVER_LOCK_STALE_MS
  }
  const lockIsOurs = () => {
    try {
      return JSON.parse(String(readFile(takeoverLockPath) ?? ''))?.pid === process.pid
    } catch {
      return false
    }
  }
  // 'ours', 'held' (another launcher's), or 'failed' (it cannot be made here:
  // no folder, a read-only or full disk).
  const takeTakeoverLock = () => {
    const body = JSON.stringify({ pid: process.pid, startedAt: new Date(now()).toISOString() })
    for (let attempt = 0; attempt < 2; attempt++) {
      const made = createExclusive(takeoverLockPath, body)
      if (made === 'failed') return 'failed'
      // Two launchers that both removed a stale lock: only the one named in it
      // goes on (the lib/restart-handoff.mjs pattern).
      if (made === 'created') return lockIsOurs() ? 'ours' : 'held'
      if (!takeoverLockIsStale(readFile(takeoverLockPath))) return 'held'
      removeFile(takeoverLockPath)
    }
    return 'held'
  }
  // true: gone, or no longer that launcher (a zombie's command line is not
  // hoai's), or the claim released. false: still there after `ms`. null: this
  // launcher was told to stop meanwhile.
  const waitReleased = async (owner, ms) => {
    const until = now() + ms
    while (true) {
      if (stopSignal?.aborted) return null
      if (!pidAlive(owner) || decideArmingNow().arm) return true
      if (now() >= until) return false
      await sleep(Math.min(250, ms))
    }
  }
  // End a holder proven to supervise nothing: SIGTERM, then SIGKILL when it
  // is still that idle launcher after the TERM wait (agent 867's ignored TERM).
  // An expect still holding the dead claude (decideSupervisorArming staleExpects)
  // outlives its launcher, so it is ended with SIGKILL once the launcher is gone.
  // The pid was read up to the TERM and KILL waits earlier, so it is read again
  // right before the SIGKILL: still alive, still an expect, and still with no
  // live child. A reused pid, or an expect that has a live child again, or one
  // that cannot be read, is left alone.
  const endStaleExpects = (staleExpects) => {
    for (const pid of staleExpects) {
      if (!pidAlive(pid)) continue
      const proc = pidProcess(pid)
      const name = typeof proc?.command === 'string' ? (proc.command.trim().split(/\s+/)[0] ?? '').split('/').at(-1) : ''
      if (name !== 'expect') continue
      const kids = holderChildren(pid)
      if (!Array.isArray(kids) || kids.some((child) => child && child.zombie !== true)) continue
      print(`[hoai] ending expect pid ${pid}, which still held the dead claude of assistant ${id}`)
      signalPid(pid, 'SIGKILL')
    }
  }
  const endIdleHolder = async (owner, reason, staleExpects = []) => {
    const why = reason === 'claude-zombie' ? 'its claude has exited and was never reaped' : 'it has no claude'
    print(`[hoai] launcher pid ${owner} holds assistant ${id} but supervises nothing (${why}); ending it with SIGTERM`)
    signalPid(owner, 'SIGTERM')
    const afterTerm = await waitReleased(owner, takeoverTermWaitMs)
    if (afterTerm === true) endStaleExpects(staleExpects)
    if (afterTerm !== false) return afterTerm ? 'SIGTERM' : 'stopped'
    const still = decideArmingNow()
    if (!(still.takeover && still.ownerPid === owner)) return still.arm ? 'SIGTERM' : 'refused'
    print(`[hoai] launcher pid ${owner} ignored SIGTERM; ending it with SIGKILL`)
    signalPid(owner, 'SIGKILL')
    const afterKill = await waitReleased(owner, takeoverKillWaitMs)
    if (afterKill === true) endStaleExpects(staleExpects)
    if (afterKill !== false) return afterKill ? 'SIGKILL' : 'stopped'
    return 'unkillable'
  }
  const claimSupervision = async () => {
    const verdict = decideArmingNow()
    if (verdict.arm) {
      const made = createExclusive(supervisorPath, armBody())
      if (made !== 'exists') return made === 'created' ? 'armed' : 'unarmed'
    } else if (!verdict.takeover) {
      return refuseOwned(verdict.ownerPid)
    }
    const lock = takeTakeoverLock()
    if (lock === 'failed') {
      // No lock can be made here: no live holder is ended without one, and a
      // stale claim is replaced as it always was, while it still says what was
      // judged (one another launcher armed meanwhile is theirs).
      if (!verdict.arm) return refuseOwned(verdict.ownerPid)
      if (judgedRaw === null || readFile(supervisorPath) !== judgedRaw) return refuseOwned(ownerNow())
      return writeFile(supervisorPath, armBody()) ? 'armed' : 'unarmed'
    }
    if (lock === 'held') return standDown(verdict.ownerPid)
    try {
      let again = decideArmingNow()
      if (again.takeover) {
        // Idle for the whole window, read every poll: a launcher between two
        // children has one again within a second, and is never signalled.
        const owner = again.ownerPid
        const until = now() + takeoverConfirmMs
        while (again.takeover && again.ownerPid === owner && now() < until) {
          await sleep(takeoverPollMs)
          if (stopSignal?.aborted) return exitCodeForChild(null, 'SIGTERM')
          again = decideArmingNow()
        }
        if (again.takeover && again.ownerPid === owner) {
          const ended = await endIdleHolder(owner, again.reason, again.staleExpects ?? [])
          if (ended === 'stopped') return exitCodeForChild(null, 'SIGTERM')
          if (ended === 'unkillable') {
            noteStatus('stale-launcher-unkillable', { owner })
            print(
              `[hoai] launcher pid ${owner} supervises nothing and is still there after SIGKILL; not starting a second ` +
                `session beside it. Its owner (or a reboot) has to end it, then the agent starts on its next launch.`,
            )
            return EXIT_ALREADY_SUPERVISED
          }
          if (ended !== 'refused') {
            noteStatus('took-over', { owner, reason: again.reason, signal: ended })
            print(`[hoai] took over assistant ${id} from launcher pid ${owner} (${ended})`)
          }
          again = decideArmingNow()
        }
      }
      if (!again.arm) return refuseOwned(again.ownerPid)
      // Released meanwhile: created exclusively, as for no claim at all.
      if (judgedRaw === null) {
        const made = createExclusive(supervisorPath, armBody())
        if (made === 'exists') return refuseOwned(ownerNow())
        return made === 'created' ? 'armed' : 'unarmed'
      }
      // Replaced only while the lock is still ours and the claim still says
      // what was judged stale: a launcher that armed meanwhile keeps its claim.
      if (!lockIsOurs()) return standDown(again.ownerPid)
      if (readFile(supervisorPath) !== judgedRaw) return refuseOwned(ownerNow())
      return writeFile(supervisorPath, armBody()) ? 'armed' : 'unarmed'
    } finally {
      if (lockIsOurs()) removeFile(takeoverLockPath)
    }
  }
  // Singleton guard: never start a second session behind a live supervisor,
  // and never stay down behind one that supervises nothing (agent 867).
  const claimed = await claimSupervision()
  // No state dir to arm in: launch exactly as before, unsupervised.
  if (claimed === 'unarmed') return spawnSupervised(args)
  if (claimed !== 'armed') return claimed
  // A marker left behind by a dead launcher is moot: this launch already
  // starts the newest installed code.
  if (exists(markerPath)) {
    const markerAtMs = mtimeMs(markerPath)
    removeFile(markerPath)
    dropNotice(markerAtMs)
  }
  print(`[hoai] restart supervisor armed for assistant ${id}`)
  // If this launcher's own loop ever stops while it holds the claim and its
  // claude is gone, the watchdog releases the claim and ends it (agent 867).
  const watchdog = startWatchdog({
    claimPath: supervisorPath,
    pid: process.pid,
    platform,
    statusPath: unattended ? joinDir(stateDir, LAUNCH_STATUS_FILE_NAME) : null,
  })

  // Launch recipe (design 1.7): what a per-machine watcher needs to relaunch
  // THIS agent as itself in this folder when no supervisor is alive any more
  // (lib/agent-inventory.mjs readLaunchRecipe). Written at arm time and on
  // every relaunch; existence-only for others (contents are re-validated on
  // read). It never carries a session id (buildLaunchRecipe strips the
  // session args; hoai resumes its own pin itself) nor a token. Best effort:
  // a failed write changes nothing about this launch.
  // Who this agent is (lib/agent-identity.mjs): the identity file pairing and
  // the daemon write in the state folder rides every launch and relaunch as
  // --append-system-prompt-file, so the owner's global CLAUDE.md cannot make
  // it somebody else. Only when the file has text and this claude knows the
  // flag; a person's own flag wins. Each note is printed once, so a relaunch
  // loop does not repeat it. The answer is kept until a launch that carried
  // the flag dies at once (see the exit below), or a restart someone asked
  // for after a CLI that did not know it, and 'unknown' is never kept.
  const identityPath = identityFilePath(stateDir)
  // The person's own flag as they gave it, the pair or the one `=` token.
  // Every relaunch rebuilds its arguments from the channel and so drops the
  // person's; theirs is carried over there (relaunchIdentityArgs below), or
  // the agent would run with no identity at all after its first relaunch.
  const personIdentity = (() => {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === IDENTITY_FLAG) return args.slice(i, i + 2)
      if (String(args[i]).startsWith(`${IDENTITY_FLAG}=`)) return [args[i]]
    }
    return null
  })()
  const personChoseIdentity = personIdentity !== null
  let identityAnswer = null
  let identityNote = null
  // Launches with the flag that died inside the health window, and whether
  // this launcher has dropped the flag for the rest of its life.
  let identityFastDeaths = 0
  let identityOff = false
  const identityArgsNow = () => {
    if (personChoseIdentity || identityOff) return []
    const out = identityLaunchArgs({
      path: identityPath,
      exists: (path) => String(readFile(path) ?? '').trim() !== '',
      probe: () => {
        if (identityAnswer) return identityAnswer
        const answer = probeIdentityFlag()
        if (answer === 'supported' || answer === 'unsupported') identityAnswer = answer
        return answer
      },
      platform,
    })
    if (out.note && out.note !== identityNote) print(out.note)
    identityNote = out.note
    return out.args
  }
  const relaunchIdentityArgs = () => personIdentity ?? identityArgsNow()
  // Before every launch and relaunch, the identity file is read again from
  // integrations/me (Data's review of #281, the Medium): a rename in the app
  // otherwise reached only the daemon's boot refresh, after claude had read
  // the old name. With this agent's own pairing and a short timeout; any
  // failure launches on the file as it is. A change also leaves the daemon a
  // notice (lib/agent-identity.mjs takeIdentityNotice), so a resumed
  // conversation, whose recorded system prompt has the old name, is told;
  // only a change of a name does, never the same names in a new form. The
  // pairing is the daemon's: BGOS_CREDENTIALS_PATH outright when set, else
  // this agent's own file, else the legacy one when it is this agent's. The
  // token goes in the one request header, never into a print. It never
  // stands in the way of a launch: a throw launches on the file as it is.
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const identityRefreshTimeoutMs = opts.identityRefreshTimeoutMs ?? IDENTITY_REFRESH_TIMEOUT_MS
  const writePrivate = opts.writeFile ? writeFile : (path, content) => writePrivateText(path, content)
  const refreshIdentityFile = async () => {
    if (personChoseIdentity || identityOff) return
    try {
      const credentialsPath = String(env.BGOS_CREDENTIALS_PATH ?? '').trim()
      const pairing = credentialsPath
        ? pairingFromCredentials(readFile(credentialsPath), id, env)
        : (pairingFromCredentials(readFile(joinDir(agentDir(home), `credentials-${id}.json`)), id, env) ??
          pairingFromCredentials(readFile(joinDir(agentDir(home), 'credentials.json')), id, env))
      if (!pairing) return
      const me = await fetchAgentIdentity({ ...pairing, assistantId: id, fetchImpl, timeoutMs: identityRefreshTimeoutMs })
      const text = me ? agentIdentityText(me) : null
      const before = String(readFile(identityPath) ?? '')
      if (!me || !text || before === `${text}\n`) return
      if (!writePrivate(identityPath, `${text}\n`)) return
      const was = identityNamesOfText(before)
      const who = cleanIdentityName(me.name)
      const owner = cleanIdentityName(me.ownerFirstName)
      if (was.name === who && was.ownerFirstName === owner) return
      writePrivate(
        identityNoticePath(stateDir),
        `${JSON.stringify({ name: me.name, ownerFirstName: me.ownerFirstName, at: new Date(now()).toISOString() })}\n`,
      )
      print(
        was.name === who
          ? `[hoai] identity: the owner's first name is now ${JSON.stringify(owner)}`
          : `[hoai] identity: this agent's name is now ${JSON.stringify(who)}`,
      )
    } catch (err) {
      print(`[hoai] identity: could not refresh the identity file (${err?.message ?? err}); launching on it as it is`)
    }
  }
  // The recipe never carries the launcher's own identity args: a watcher
  // relaunch goes through hoai, which adds them again from the file.
  const withoutOwnIdentity = (launchArgs) => {
    const out = []
    for (let i = 0; i < launchArgs.length; i++) {
      if (!personChoseIdentity && launchArgs[i] === IDENTITY_FLAG && launchArgs[i + 1] === identityPath) {
        i += 1
        continue
      }
      out.push(launchArgs[i])
    }
    return out
  }
  let recipeWritten
  const recordRecipe = (launchArgs) => {
    const pairingFile = String(env.BGOS_CREDENTIALS_PATH ?? '').trim()
    const detection = detectInstallMethod({
      scriptPath: joinDir(scriptDir, 'bgos-install-method.mjs'),
      env,
      home,
    })
    recipeWritten = writeLaunchRecipe({
      home,
      assistantId: id,
      writeFile,
      recipe: buildLaunchRecipe({
        assistantId: id,
        cwd,
        argv: withoutOwnIdentity(launchArgs),
        installMethod: detection.method,
        pluginRoot: detection.pluginRoot,
        node: process.execPath,
        claudeConfigDir: String(env.CLAUDE_CONFIG_DIR ?? '').trim() || null,
        startedAt: new Date(now()).toISOString(),
        pid: process.pid,
        credentialsPath: pairingFile ? resolvePath(cwd, pairingFile) : null,
      }),
    })
  }
  // Every launch authority ultimately hands the child to this supervisor.
  // Read the owner's selection at a new start and after a marker handoff,
  // when the preceding child has exited and its transcript is complete.
  let helperSelected = false
  // The login and provider settings this supervisor was launched with. A saved login
  // replaces them only while it is assigned; every other start gets them back.
  const launchEnv = profileEnvOf(env)
  let helperApplied = false
  const readSelection = (sessionId, previousConfigDir) => {
    // Finding F6: only applyHelperAccount sets this, for the one child of an open move. An inherited
    // value (hoai run from the agent's own Bash tool) never rides past an early return below.
    delete env.HOAI_HELPER_ACCOUNT_RESTART
    savedAccountChosen = false
    if (env.HOAI_HELPER_ACCOUNTS === 'false') return
    const registry = joinDir(joinDir(agentDir(home), 'helper-accounts'), 'registry.json')
    if (!helperApplied && !exists(registry) && !isManagedProfile(home, env.CLAUDE_CONFIG_DIR)) return
    const before = env.CLAUDE_CONFIG_DIR
    helperSelected = applyHelperAccount({
      home, cwd, env, assistantId: id, sessionId, sessionTranscriptPath, previousConfigDir, scriptDir, launchEnv,
    })
    helperApplied = true
    // It also answers for an agent HOAI put back on its own login (a move that did not work): that folder
    // is no saved account's.
    savedAccountChosen = Boolean(helperSelected) && isManagedProfile(home, env.CLAUDE_CONFIG_DIR)
    if (env.CLAUDE_CONFIG_DIR !== before) {
      loginStore.configDir = claudeConfigDir({ env, home })
      signedInSince = createLoginCheck()
      loginFailure = null
      preseedClaudeTrust({ configDir: loginStore.configDir, cwd, env, home })
    }
  }
  // This agent's brain (lib/claude-code-brain.mjs, BGOS mission 562): its
  // Claude account, or a provider with a key from the person's vault and a
  // model. Read before every start with THIS agent's own pairing, after the
  // Helper's account above, and set on the environment of the one claude this
  // launcher starts: never a file, never ~/.claude, never another agent. Every
  // provider gets a bridge in this process, on this computer only, that
  // answers only this agent's claude: a translator for the OpenAI format, a
  // relay for Claude's own (OpenRouter). claude holds a loopback address and
  // a local token, never the key (review rvprovider1 S1). The one thing kept
  // on disk is the brain's fingerprint (no key, no address): a start on a
  // different brain than the last one starts a fresh Claude Code session in
  // the same chat (`fresh`). A temporary outage can keep a live provider bridge.
  // Losing the pairing or vault key stops the bridge and prevents relaunch.
  // A failed lookup keeps the last service. Only a saved or running provider
  // prevents an account launch when the server cannot be reached.
  const brainRecordPath = joinDir(stateDir, BRAIN_RECORD_FILE_NAME)
  const startTranslator = opts.startBrainTranslator ?? startBrainTranslator
  const startRelay = opts.startBrainRelay ?? startBrainRelay
  let brainLeft = {}
  let brainNow = null
  let translator = null
  const ownPairing = () => {
    const credentialsPath = String(env.BGOS_CREDENTIALS_PATH ?? '').trim()
    return credentialsPath
      ? pairingFromCredentials(readFile(credentialsPath), id, env)
      : (pairingFromCredentials(readFile(joinDir(agentDir(home), `credentials-${id}.json`)), id, env) ??
          pairingFromCredentials(readFile(joinDir(agentDir(home), 'credentials.json')), id, env))
  }
  // Only a missing file means this agent has no saved choice. The shared
  // text reader also returns null for permission and other read errors.
  const lastBrain = () => {
    try {
      if (readFile === defaultReadText) return readBrainRecord(readFileSync(brainRecordPath, 'utf8'))
      const text = readFile(brainRecordPath)
      if (text == null && exists(brainRecordPath)) return null
      return readBrainRecord(text)
    } catch (error) {
      return error?.code === 'ENOENT' ? readBrainRecord(null) : null
    }
  }
  const applyBrain = async () => {
    const before = lastBrain()
    if (!before) {
      print('[hoai] I could not read the saved service for this agent. Check the file and try again.')
      return { ok: false, fresh: false }
    }
    let pairing = null
    try {
      pairing = ownPairing()
    } catch {
      pairing = null
    }
    const wasProvider = brainNow?.source === 'provider' || before.source === 'provider'
    const readOnce = () =>
      pairing ? fetchClaudeCodeBrain({ ...pairing, assistantId: id, fetchImpl }) : Promise.resolve({ ok: false, reason: 'no-pairing', denied: true })
    const needsAnswer = pairing || wasProvider || before.version != null
    let read = needsAnswer ? await readOnce() : { ok: true, brain: { source: 'account' } }
    // Give an account a short chance to pick up a newly saved choice.
    // A disabled account reply already confirms the choice. A provider
    // keeps the longer cold start retry and never retries a denial.
    const retryMs = opts.brainRetryMs ?? (wasProvider ? 5_000 : 250)
    for (let attempt = 1; !read.ok && pairing && attempt < 3 && !stopSignal?.aborted; attempt += 1) {
      if (read.disabled || (wasProvider && (read.denied || brainNow))) break
      await sleep(retryMs)
      read = await readOnce()
    }
    if (!read.ok && !wasProvider) {
      read = { ok: true, brain: { source: 'account', version: before.version } }
    }
    if (!read.ok) {
      if (read.denied && wasProvider) {
        // Keep the provider fingerprint so a subsequent offline start cannot fall back to the account.
        brainNow = null
        brainLeft = applyBrainEnv(env, { source: 'account' }, { launchEnv, previous: brainLeft })
        await translator?.close()
        translator = null
        print(`[hoai] brain: provider access lost (${read.reason}). Check the pairing and vault key before restarting.`)
        return { ok: false, fresh: false }
      }
      if (brainNow?.source === 'provider') {
        print(`[hoai] brain: could not read it again (${read.reason}); staying on ${brainLogLine(brainNow)}`)
        return { ok: true, fresh: false }
      }
      print('[hoai] I could not confirm which service this agent uses. Please try again before starting it.')
      return { ok: false, fresh: false }
    }
    const brain = read.brain
    const fingerprint = brainFingerprint(brain)
    let local = null
    if (brain.source === 'provider') {
      // Every provider runs through a bridge in THIS process (review
      // rvprovider1 S1): the translator for the OpenAI format, the relay for
      // Claude's own format (OpenRouter). claude gets a loopback address and a
      // local token; the key stays here, never in claude's environment.
      if (!translator || translator.fingerprint !== fingerprint || translator.key !== brain.key) {
        await translator?.close()
        translator = null
        const start = brain.format === 'openai' ? startTranslator : startRelay
        try {
          const started = await start({ upstreamBase: brain.baseUrl, upstreamKey: brain.key, log: print })
          translator = { ...started, fingerprint, key: brain.key }
        } catch (err) {
          print(`[hoai] brain: the local ${brain.format === 'openai' ? 'translator' : 'relay'} did not start (${err?.message ?? err}); not starting claude`)
          return { ok: false, fresh: false }
        }
      }
      local = { baseUrl: translator.url, authToken: translator.localToken }
    } else if (translator) {
      await translator.close()
      translator = null
    }
    brainLeft = applyBrainEnv(env, brain, { launchEnv, local, previous: brainLeft })
    brainNow = brain
    writeFile(brainRecordPath, brainRecordBody(brain, new Date(now()).toISOString()))
    const fresh = before.fingerprint !== fingerprint
    print(`[hoai] brain: ${brainLogLine(brain)}${fresh ? ', a fresh session (the brain changed)' : ''}`)
    return { ok: true, fresh }
  }

  let previousDir
  try {
    const prior = JSON.parse(readFile(joinDir(stateDir, 'launch.json')) || 'null')
    if (prior?.cwd === cwd && String(prior.assistantId) === id) previousDir = prior.claudeConfigDir ?? null
  } catch { /* No previous validated identity for this folder. */ }
  const incomingPin = String(readFile(joinDir(stateDir, SESSION_ID_FILE_NAME)) ?? '').trim()
  readSelection(freshSession || !isSessionIdLike(incomingPin) ? null : incomingPin, previousDir)
  const brainStart = await applyBrain()
  if (!brainStart.ok) {
    noteStatus('brain-unreadable')
    watchdog?.stop()
    releaseOwnClaim()
    return EXIT_BRAIN_UNREADABLE
  }
  // A new brain is a new conversation: no session is carried between models.
  const startFresh = freshSession || brainStart.fresh
  recordRecipe(args)

  // GAP 1: pin a per-agent session id and resume THIS agent's OWN session on
  // every (re)launch, never --continue (newest-in-shared-cwd = identity bleed).
  // `hoai --new` repins to a BRAND NEW id first, so this launch creates a
  // clean session and later bare `hoai` runs resume that one.
  const sessionIdPath = joinDir(stateDir, SESSION_ID_FILE_NAME)
  let pinnedId = startFresh
    ? freshPinnedSessionId({ path: sessionIdPath, writeFile, generateId })
    : ensurePinnedSessionId({ path: sessionIdPath, readFile, writeFile, generateId })
  // A fresh session an earlier launcher started and never got to pin (it died,
  // or its loop stopped, inside the health window, while the session lived
  // on): pinned now when its transcript proves it, or dropped (decidePendingPin).
  // `--new` asked for a new conversation, so whatever was pending goes.
  const pendingPinPath = joinDir(stateDir, PENDING_PIN_FILE_NAME)
  const pending = startFresh
    ? { action: 'drop' }
    : decidePendingPin({
        pendingRaw: readFile(pendingPinPath),
        pinnedId,
        healthyMs,
        transcriptMtimeMs: (sessionId) => mtimeMs(sessionTranscriptPath(home, cwd, sessionId, env.CLAUDE_CONFIG_DIR)),
      })
  if (pending.action === 'promote' && writeFile(sessionIdPath, pending.sessionId)) {
    print(`[hoai] the fresh session ${pending.sessionId} an earlier launch started outlived its health window; it is now this agent's pinned session`)
    pinnedId = pending.sessionId
    removeFile(pendingPinPath)
  } else if (pending.action === 'drop' && exists(pendingPinPath)) {
    removeFile(pendingPinPath)
  }
  // Whether the pinned session can be RESUMED is answered by its transcript
  // on disk, every time, including a marker relaunch. "We launched it, so
  // it exists" is not true for a channel-only session: Claude Code writes
  // no transcript for one, so --resume is rejected on the spot, the fresh
  // fallback mints a NEW id, and every restart cost a doomed launch and the
  // agent's pinned identity. No transcript means create it again with the
  // SAME id (never --continue); the fresh fallback below still covers a
  // rejected resume.
  const sessionExistsNow = () =>
    pinnedId ? exists(sessionTranscriptPath(home, cwd, pinnedId, env.CLAUDE_CONFIG_DIR)) : false
  // The pin on disk can change under a live launcher: the daemon rewrites it
  // when the live session is a different resumable one (design 13, 'Plugin:
  // daemon'). Every relaunch reads it again, or the id read at launch would
  // undo that rewrite at the next marker or --keep-alive relaunch (review
  // daemon F6: A, then B, then A again). Junk on disk is no pin, so the last
  // good id stands. A `--new` whose repin could not be written left the
  // abandoned pin on disk: that one id is never taken back, because resuming
  // it is the one thing --new must not do. The deferred fresh-retry pin is
  // untouched: until it commits, the file still names the previous session.
  const abandonedPin = startFresh && !pinnedId ? String(readFile(sessionIdPath) ?? '').trim() : ''
  const rereadPin = () => {
    const onDisk = String(readFile(sessionIdPath) ?? '').trim()
    if (isSessionIdLike(onDisk) && onDisk !== abandonedPin) pinnedId = onDisk
  }

  let relaunchesAt = []
  let healthRelaunchesAt = []
  let exhausted = false
  await refreshIdentityFile()
  let currentArgs = [...args, ...identityArgsNow(), ...sessionArgsFor(pinnedId, sessionExistsNow())]
  // The never-leave-dead fresh fallback is one-shot per relaunch cycle; a
  // marker relaunch (a genuine update) resets it below. Recovery keys on whether
  // the exited child was RESUMING a session (--resume present), which covers a
  // marker relaunch AND a fresh hoai process whose pinned session already exists
  // (the external keepalive restarted it); a fresh --session-id CREATE that dies
  // fast is never looped on.
  let freshTried = false
  // A marker relaunch that dies fast gets the same one-shot fresh retry a
  // rejected --resume gets: since 604e914 a transcript-less relaunch is
  // --session-id <pinned>, and keying recovery on '--resume' alone left
  // that (the normal) shape with no retry at all.
  let lastLaunchWasRelaunch = false
  // A fresh-retry id waiting to be pinned: committed to the session-id file
  // only once that session has outlived the health window (see retry-fresh).
  let pendingPin = null
  // --keep-alive: the current run of quick exits, and the recent exit times the
  // crash loop is judged on.
  let keepAliveStreak = 0
  let exitTimes = []
  try {
    while (true) {
      // A stop that came while this launch was prepared (the identity read
      // waits up to 3 s): nothing to start, and the finally lets go of the claim.
      if (stopSignal?.aborted) return exitCodeForChild(null, 'SIGTERM')
      // A stale launch time can make an older channel acknowledgement look current.
      if (helperSelected === 'switching' && !recipeWritten) {
        print('[hoai] Cannot record the launch for this account switch. Claude was not started.')
        return 1
      }
      // A failed connect Claude Code still remembers, this agent's or any other's on the computer, would
      // keep this claude from trying the plugin at all. Taken away right before every start.
      const remembered = clearRememberedFailure()
      if (remembered.state === 'cleared') {
        print('[hoai] Claude Code was skipping the HOAI plugin after a slow start; cleared, so this start tries it again')
      } else if (remembered.state === 'blocked') {
        const next = unattended ? 'hoai starts it again after that' : 'close it and type hoai again after that'
        print(`[hoai] ${skippedUntil(remembered)}. This start comes up without its channel; ${next}.`)
      }
      /** @type {import('node:child_process').ChildProcess | null} */
      let childRef = null
      let restartRequested = false
      // Set only by the restart marker (the app, a plugin update): hoai's own
      // health relaunch is no sign that the CLI underneath changed.
      let markerRestart = false
      // False once this launch's claude has exited: a late helper exit or check is not about it.
      let live = true
      const startedAt = now()
      // Relaunch THIS claude because it is not proven healthy: the same relaunch a restart marker
      // gets (its own pinned session, a fresh fallback cycle), on a budget of its own so it can
      // never loop. Past the budget it is reported and claude is left as it is.
      // `free`: the launch it ends never tried the plugin, so it says nothing and spends nothing.
      const healthRelaunch = (reason, why, { free = false } = {}) => {
        // A launcher asked to stop is ending this claude anyway; nothing to relaunch or record.
        if (!live || restartRequested || !childRef || stopSignal?.aborted) return
        const decision = decideMarkerRelaunch(healthRelaunchesAt, now(), MAX_HEALTH_RELAUNCHES_PER_WINDOW)
        healthRelaunchesAt = decision.recent
        if (!decision.allow && !free) {
          noteStatus('health-relaunch-refused', { reason })
          print(
            `[hoai] ${why}. NOT relaunching: ${MAX_HEALTH_RELAUNCHES_PER_WINDOW} health relaunches in the last hour ` +
              'already, so claude is left as it is. Run hoai doctor in this folder.',
          )
          return
        }
        if (!free) healthRelaunchesAt.push(now())
        restartRequested = true
        // Until its first look at the claude it starts, that look is its next try (the Helper goes by it).
        noteStatus('health-relaunch', { reason, next: new Date(now() + heartbeatWait).toISOString() })
        print(`[hoai] ${why}. Relaunching claude on this agent's own session...`)
        try {
          endClaude(childRef)
        } catch {
          // Already gone; its exit resolves the loop below.
        }
      }
      // Read before the spawn: whatever daemon the beacon names now is not this launch's.
      const staleBeaconPid = unattended ? (parseChannelBeacon(readFile(beaconPath))?.pid ?? null) : null
      noticeBeforeLaunch(currentArgs)
      // Every candidate claude reaches the account watch below, which is set up once this call has returned.
      let onChild = null
      const exited = spawnSupervised(
        currentArgs,
        (child) => {
          childRef = child
          onChild?.(child)
        },
        (code) => {
          if (!unattended || code !== WIN32_GATE_EXIT_UNPROVEN) return
          healthRelaunch(
            'gate-accept-unproven',
            `the dev-channels gate helper wrote the Enter but could not record "attached" and "accepted" in its log ` +
              `(exit ${code}), so nothing proves the gate was answered`,
          )
        },
      )
      // The account question was left to a person, named in launch-status.
      let accountHeld = false
      let upSince = null
      /** @type {{ done: Promise<any>, stop: () => void } | null} */
      let accountWatch = null
      /** This launch's own claude, kept once it is found: a process list that fails later must not read as nobody typing. */
      let claudePids = null
      // Keys for this launch's claude only: none once it ended, or once hoai was asked to start it again.
      const current = (child) => live && !restartRequested && childRef === child && child.exitCode == null && child.signalCode == null
      const watchAccount = (child, claudePid) => {
        accountWatch = watchAccountScreen({
          consolePid: process.pid,
          login: () => agentLoginEmail({ env: childEnvWithoutSupervision(env, platform), home, read: readFile }),
          claude: () => (current(child) ? claudePid : null),
          // The Helper may be walking this console too (lib/watcher-account.mjs): one walk at a time.
          claim: consoleLease({
            dir: joinDir(stateDir, ACCOUNT_CONSOLE_DIR),
            now,
            pidAlive,
            fs: {
              mkdir: () => {},
              write: (path, text) => {
                if (!writeFile(path, text)) throw new Error('not written')
              },
              read: readFile,
              list: listDir,
              rm: removeFile,
            },
          }).take,
          enough: () => {
            const up = channelHeartbeatSince({ beacon: parseChannelBeacon(readFile(beaconPath)), startedAt, stalePid: staleBeaconPid })
            upSince = up ? (upSince ?? now()) : null
            return upSince !== null && now() - upSince >= ACCOUNT_WATCH_AFTER_UP_MS
          },
        })
        accountWatch.done.then((came) => {
          if (!live || restartRequested) return
          const status = accountLaunchStatus(came)
          if (!status) {
            if (came.outcome === 'ended') print(`[hoai] could not watch this console for Claude Code's account question (${came.why})`)
            return
          }
          accountHeld = status.outcome !== 'live'
          noteStatus(status.outcome, status.fields)
          // Only an unattended launch writes launch-status: a person's hoai records a copied chat beside it.
          if (!unattended && !accountHeld) writeFile(joinDir(stateDir, ACCOUNT_LAUNCH_FILE_NAME), `${launchStatusLine({ ...status, at: new Date(now()) })}\n`)
          print(
            accountHeld
              ? `[hoai] Claude Code asks which login to go on with, and hoai leaves that to you (${status.outcome}, ${status.fields.why})`
              : '[hoai] Claude Code asked which login to go on with; hoai chose the one this computer uses now, and the chat was copied to it',
          )
        })
      }
      // The watch is for the first candidate that RUNS. On an npm install (claude.cmd only) the bare `claude` is not
      // there: Node hands over a child with no pid and says so a moment later, and spawnClaude then starts
      // `cmd.exe /c claude.cmd`. That shim runs claude under it (node with cli.js up to Claude Code 2.1.112,
      // bin\claude.exe from 2.1.113 on), and the watch guards that process, found once it runs: cmd.exe outlives a
      // killed claude for a moment, and a key checked against cmd.exe would reach the next one. One watch per launch.
      let watchAsked = false
      onChild = (child) => {
        if (watchAsked || !watchesAccount() || !Number.isInteger(child?.pid) || !current(child)) return
        watchAsked = true
        if (child.spawnfile !== shimFile) return watchAccount(child, child.pid)
        shimClaude(child.pid, () => current(child)).then(
          (pid) => {
            if (!current(child)) return
            if (Number.isInteger(pid) && pid > 0) {
              claudePids = [pid]
              return watchAccount(child, pid)
            }
            print("[hoai] could not watch this console for Claude Code's account question (no_claude)")
          },
          () => {},
        )
      }
      onChild(childRef)
      let heartbeatTimer = null
      // Alerted once per launch: the check keeps coming back while the login stays failed, quietly.
      let loginAlerted = false
      // This launch's first deaf look; its update's way back asked; its trouble told on screen.
      let deafAt = null
      let wayBackAsked = false
      let deafTold = false
      let inUseTold = false
      let missingTold = false
      const armHeartbeatCheck = (wait = heartbeatWait, look = checkHeartbeat) => {
        heartbeatTimer = setTimer(() => {
          heartbeatTimer = null
          look()
        }, wait)
        // Never what keeps this process alive; claude's own handle does that.
        if (heartbeatTimer && typeof heartbeatTimer === 'object' && typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref()
      }
      // The channel spoke since this launch: nothing here touches this claude again.
      const heard = () => {
        if (!channelHeartbeatSince({ beacon: parseChannelBeacon(readFile(beaconPath)), startedAt, stalePid: staleBeaconPid })) return false
        deafTries = 0
        deafFree = 0
        return true
      }
      // Names in launch-status when hoai itself comes back to this claude, once for each time. The Helper leaves the
      // agent to hoai until then, so a name that could not be written is written at the next look.
      const nameNext = (atMs, fields = {}) => {
        if (atMs === namedAtMs) return
        const waited = `${Math.round((now() - startedAt) / 1000)}s`
        if (noteStatus('no-channel-heartbeat', { waited, next: new Date(atMs).toISOString(), beacon: beaconPath, ...fields })) namedAtMs = atMs
      }
      const checkHeartbeat = () => {
        if (!live || restartRequested) return
        if (heard()) return
        // Claude waits on the account question, already named: a relaunched one would ask it again.
        if (accountHeld) {
          armHeartbeatCheck()
          return
        }
        const waited = `${Math.round((now() - startedAt) / 1000)}s`
        // The Claude login every agent here shares has failed: this session cannot sign in, and a
        // relaunched one meets the same wall. Alert instead, spend nothing, and look again later. The
        // failure stands until the login comes back after it, a sign-in or an answer (not merely once
        // it is too old to read as fresh); then a launch still without a heartbeat has another cause
        // and is relaunched.
        if (loginFailure && claudeLoginBackSince(loginFailure.at)) loginFailure = null
        else loginFailure ??= claudeLoginFailure()
        const login = loginFailure
        if (login) {
          if (!loginAlerted) {
            loginAlerted = true
            const failedAt = new Date(login.at).toISOString()
            noteStatus('claude-login-expired', { waited, failedAt, cli: login.text })
            print(
              `[hoai] ALERT (claude-login-expired): claude has run ${waited} and its channel has sent no heartbeat, ` +
                `and the Claude login the agents on this computer share has failed (first seen failing at ${failedAt}` +
                `${login.text ? `; the CLI says: "${login.text}"` : ''}). A relaunch cannot fix that, so hoai does not ` +
                `relaunch. Sign in again: run /login in a claude session on this computer. hoai looks again every ${Math.round(heartbeatWait / 60_000)} ` +
                'minutes and relaunches claude once the login is back.',
            )
          }
          armHeartbeatCheck()
          return
        }
        // Its plugin did connect and is still coming up: ending this claude would only start that over.
        const lock = parsePairingLock(readFile(lockPath))
        if (pluginStillStarting({ lock, startedAt, now: now() })) {
          armHeartbeatCheck()
          return
        }
        const afterWayBack = () => {
          // Asked again after the wait for the way back: a channel that spoke meanwhile keeps its claude.
          if (!live || restartRequested || heard()) return
          deafAt ??= now()
          const why = `claude has run ${waited} and its channel has sent no heartbeat (${beaconPath})`
          const budget = decideMarkerRelaunch(healthRelaunchesAt, now(), MAX_HEALTH_RELAUNCHES_PER_WINDOW)
          // Past its first relaunches somebody may be typing in this session by hand: when it was last written to.
          const claudeDir = claudeConfigDir({ env, home })
          const sessionsDir = joinDir(claudeDir, 'sessions')
          const projectsDir = joinDir(claudeDir, 'projects')
          claudePids ??= launchedClaudePids({
            pid: childRef?.pid,
            // On Windows that takes a PowerShell: there the one under the npm shim is known from its start.
            childrenOf: platform === 'win32' ? () => null : holderChildren,
            isNamed: (pid) => namedSession({ pid, startedAt, sessionsDir, readFile }) !== null,
          })
          const activityMs = sessionActivityMs({
            cwd,
            pinnedId,
            startedAt,
            pids: claudePids,
            sessionsDir,
            transcriptsDir: joinDir(projectsDir, mungeSessionCwd(cwd)),
            projectsDir,
            transcriptPath: (sessionId, folder) => sessionTranscriptPath(home, folder, sessionId, env.CLAUDE_CONFIG_DIR),
            listDir,
            readFile,
            mtimeMs,
          })
          // Plugin files gone from where claude loads them: past its first tries, no relaunch brings them back.
          const gone = missingPluginFiles({ scriptDir: channelBinDir({ cwd, env, home, scriptDir, readFile }), exists: opts.exists ?? fileThere, readFile })
          const next = decideDeafRelaunch({
            now: now(),
            deafAtMs: deafAt,
            tries: deafTries,
            free: deafFree,
            skipped: launchSkippedConnect({ startedAtMs: startedAt, failure: rememberedFailure() }),
            budgetFreeAtMs: budget.allow ? null : Math.min(...budget.recent) + RELAUNCH_WINDOW_MS,
            activityMs,
            missing: gone,
          })
          if (next.stopped) {
            // The count stays in one hand: hoai says at every look when it looks again, and the Helper, which would start
            // a count of its own (and on a service replace this launcher, and so start this one over), leaves it to that.
            nameNext(now() + heartbeatWait, { held: 'plugin-files-missing', missing: gone })
            if (!missingTold) {
              missingTold = true
              print(
                `[hoai] ALERT (no-channel-heartbeat): ${why}, and plugin files it needs are missing: ${gone.join(', ')}. ` +
                  'Starting it again cannot bring them back, so hoai does not until they are there; it looks again by itself. Reinstall the HOAI plugin, or run hoai doctor in this folder.',
              )
            }
            armHeartbeatCheck()
            return
          }
          missingTold = false
          // A relaunch that would meet the remembered failure again is not made: it waits until that ends.
          const failure = next.act ? clearRememberedFailure() : null
          if (next.act && failure.state !== 'blocked') {
            if (next.free) deafFree += 1
            else deafTries += 1
            healthRelaunch('no-channel-heartbeat', why, { free: next.free })
            return
          }
          const atMs = failure ? failure.untilMs : next.atMs
          nameNext(atMs, next.inUse ? { held: 'session-in-use' } : {})
          if (!deafTold) {
            deafTold = true
            print(
              `[hoai] ALERT (no-channel-heartbeat): ${why}. ${failure ? `${skippedUntil(failure)}. ` : ''}` +
                `hoai starts it again at ${new Date(atMs).toISOString()} unless the channel comes up first. Run hoai doctor in this folder.`,
            )
          }
          if (next.inUse && !inUseTold) {
            inUseTold = true
            const quiet = `${Math.round(QUIET_MS / 60_000)} minutes`
            print(`[hoai] ${why}, but this session was written to during the last ${quiet} (somebody may be typing in it), so hoai does not end it now. It starts it again once it has been quiet for ${quiet}.`)
          }
          armHeartbeatCheck(Math.min(heartbeatWait, Math.max(1_000, atMs - now())))
        }
        // A launch onto a staged build that never reported in: the install goes back to the last good build first,
        // so the relaunch below boots that one (idleRollbackNeverArrived). Nothing else changes.
        if (!idleRollback || wayBackAsked) return afterWayBack()
        wayBackAsked = true
        Promise.resolve()
          .then(() => idleRollback({ assistantId: id, stateDir, home, env, cwd, launchedAtMs: startedAt, now: now() }))
          .then(noteIdleWayBack, () => null)
          .then(afterWayBack)
      }
      // One look before the full wait is over: a connect that ran out of time is not waited out. With
      // no store to read (files faked) there is nothing it could see.
      const lookEarly = () => {
        if (connectRanOut({ failure: rememberedFailure(), startedAt, waitMs: heartbeatWait })) checkHeartbeat()
        else armHeartbeatCheck(EARLY_LOOK_MS)
      }
      const armFirstLook = (waitedMs = 0) => {
        if (connectCacheFs === null) armHeartbeatCheck(heartbeatWait - waitedMs)
        else armHeartbeatCheck(heartbeatWait - EARLY_LOOK_MS - waitedMs, lookEarly)
      }
      if (unattended && heartbeatWait - EARLY_LOOK_MS > HEARTBEAT_WAIT_MS) {
        // The owner's own longer MCP_TIMEOUT. The Helper knows only hoai's usual wait, and would end this claude while its
        // plugin may still connect: it is told when hoai looks.
        armHeartbeatCheck(HEARTBEAT_WAIT_MS, () => {
          if (!live || restartRequested) return
          if (!accountHeld && !heard()) nameNext(startedAt + heartbeatWait)
          armFirstLook(HEARTBEAT_WAIT_MS)
        })
      } else if (unattended) armFirstLook()
      // A stop request ends the live claude; the exit below then returns
      // instead of relaunching. Checked once more after registering, because an
      // abort that already happened fires no event.
      const onStop = () => {
        try {
          if (childRef) endClaude(childRef)
        } catch {
          // Already gone; its exit resolves the loop.
        }
      }
      stopSignal?.addEventListener?.('abort', onStop, { once: true })
      if (stopSignal?.aborted) onStop()
      // Deferred pin commit. A fresh session that dies inside the health
      // window (like the resume before it) is an environment fault, not a
      // rejected resume; the pin must still name the previous session so the
      // next hoai resumes the agent's real context (zaid, 2026-09-02: a
      // redirected console put claude in print mode and the old rule burned
      // the pin on the retry). Committed only if the child is still up.
      let pinTimer = null
      // The fresh session this launch runs while its window is open: a relaunch hoai itself asks for
      // in that window carries it on (below), because the session is not what was judged.
      let windowPin = null
      if (pendingPin) {
        const candidate = pendingPin
        pendingPin = null
        windowPin = candidate
        // On disk from now on, so a launcher that dies or stops ticking inside
        // the window does not take the fresh session with it (agent 867).
        writeFile(pendingPinPath, JSON.stringify({ sessionId: candidate, startedAt: new Date(startedAt).toISOString(), pinAtWrite: pinnedId }))
        pinTimer = setTimer(() => {
          pinTimer = null
          windowPin = null
          if (writeFile(sessionIdPath, candidate)) {
            pinnedId = candidate
            removeFile(pendingPinPath)
            print('[hoai] the fresh session stayed up; it is now this agent\'s pinned session')
          } else {
            print(
              '[hoai] warning: the fresh session stayed up but its pin could not be written; the previous pin stands, ' +
                `and the next launch pins it from ${pendingPinPath}`,
            )
          }
        }, healthyMs)
        // Never let the pending pin hold the process open past the child.
        if (pinTimer && typeof pinTimer === 'object' && typeof pinTimer.unref === 'function') pinTimer.unref()
      }
      // A restart asked for while Claude Code leaves the plugin out, a note hoai cannot take away, would only
      // come up without its channel: it waits until the note runs out or is gone, spending nothing meanwhile. The
      // marker stays on disk, and on Windows the daemon's takeover waits by the same look (lib/marker-takeover.mjs).
      let markerHeldUntil = 0
      let markerHeldBy = null
      const poller = setInterval(() => {
        if (restartRequested || !childRef) return
        if (!exists(markerPath)) return
        if (now() < markerHeldUntil) {
          markerHeldBy = connectFailureStanding(markerHeldBy, connectCache())
          if (markerHeldBy) return
        }
        // A person pressed Save on a new brain: never counted against the cap,
        // and never held back by it (review rvproviderfix3 F1).
        const brainSaved = isBrainRestartMarker(readFile(markerPath))
        if (exhausted && !brainSaved) {
          // The cap is per rolling hour: the marker waits until the hour frees.
          if (!decideMarkerRelaunch(relaunchesAt, now()).allow) return
          exhausted = false
        }
        const remembered = clearRememberedFailure()
        if (remembered.state === 'blocked') {
          markerHeldUntil = remembered.untilMs
          markerHeldBy = { atMs: remembered.atMs, untilMs: remembered.untilMs, fresh: true }
          print(`[hoai] restart requested by the daemon, but ${skippedUntil(remembered)}. A restart now would come up without its channel, so the restart waits until then.`)
          return
        }
        const markerAtMs = mtimeMs(markerPath)
        removeFile(markerPath)
        if (!brainSaved) {
          const decision = decideMarkerRelaunch(relaunchesAt, now())
          relaunchesAt = decision.recent
          if (!decision.allow) {
            exhausted = true
            // That restart is not made, so a later start may not speak its notice. On Windows the daemon takes the
            // restart over, and its notice with it; a claude that starts before it does is not that restart's.
            if (daemonTakesOver) refusedMarkerAtMs = markerAtMs ?? now()
            else removeFile(noticePath)
            print(
              `[hoai] restart marker ignored: ${MAX_RELAUNCHES_PER_WINDOW} relaunches in the ` +
                'last hour. Not relaunching again within the hour; exit and run hoai to pick up the update sooner.',
            )
            return
          }
          relaunchesAt.push(now())
        }
        restartRequested = true
        markerRestart = true
        noticeRestartMade(brainSaved, markerAtMs)
        print(
          brainSaved
            ? '[hoai] restart requested by the daemon; restarting claude on the brain that was just saved...'
            : '[hoai] restart requested by the daemon; restarting claude to pick up the update...',
        )
        try {
          endClaude(childRef)
        } catch {
          // The child already died; its exit resolves the loop below.
        }
      }, pollMs)
      // Never what keeps this process alive: while claude runs, its own child
      // handle does, and nothing here waits on an exit without one. A ref'd
      // poller kept a loop that outlived its caller (a test left with a fake
      // child nobody exits) ticking every few ms, and held `tsx --test` open,
      // idle, for hours.
      poller.unref?.()
      const code = await exited
      live = false
      accountWatch?.stop()
      if (heartbeatTimer) {
        clearTimer(heartbeatTimer)
        heartbeatTimer = null
      }
      clearInterval(poller)
      stopSignal?.removeEventListener?.('abort', onStop)
      if (pinTimer) {
        clearTimer(pinTimer)
        pinTimer = null
        // Died inside its window: never the pin (a relaunch that carries it writes it again).
        removeFile(pendingPinPath)
      }
      // Asked to stop: whatever the exit, nothing is relaunched.
      if (stopSignal?.aborted) return code
      const elapsedMs = now() - startedAt
      // A launch that outlived the health window clears the identity flag's
      // fast deaths, however it ended: most runs of an always on agent end
      // by a marker relaunch, and two deaths days apart say nothing about
      // the flag (plugin review 2).
      if (elapsedMs >= healthyMs) identityFastDeaths = 0
      if (restartRequested) {
        // A restart asked for while hoai was already ending this claude for its health is this same
        // relaunch: left for the next claude, the marker would end that one seconds into its start. A
        // saved brain keeps its own restart.
        if (!markerRestart && exists(markerPath) && !isBrainRestartMarker(readFile(markerPath))) {
          const markerAtMs = mtimeMs(markerPath)
          removeFile(markerPath)
          markerRestart = true
          noticeRestartMade(false, markerAtMs)
        }
        // A restart someone asked for (the app, a plugin update) gives back
        // an identity this launcher dropped, and asks again a CLI that did
        // not know the flag: either may have been updated since. Only the
        // marker: a health relaunch hoai makes itself keeps both as they are.
        const identityWasOff = markerRestart && identityOff
        if (markerRestart) {
          helperStarted = true
          if (identityOff) {
            identityOff = false
            identityFastDeaths = 0
          }
          if (identityAnswer === 'unsupported') identityAnswer = null
        }
        // A daemon-driven update restart: relaunch THIS agent's OWN session
        // (resume it when its transcript exists, else create it again by
        // id; never --continue), and give this cycle a fresh fallback.
        const pinBefore = pinnedId
        rereadPin()
        // Inside a fresh session's window the pin still names the session whose resume was just
        // rejected. An update, an unproven gate or a missing heartbeat is no verdict on the fresh
        // session, so it is the one relaunched, and its window starts again (board row 978da5db).
        // A pin the daemon rewrote meanwhile names the live session and wins, as everywhere.
        let carried = windowPin && pinnedId === pinBefore ? windowPin : null
        readSelection(carried || pinnedId, env.CLAUDE_CONFIG_DIR || null)
        // The app's "Runs on" change arrives as this restart: a new brain is a new conversation.
        const brainAgain = await applyBrain()
        if (!brainAgain.ok) return EXIT_BRAIN_UNREADABLE
        if (brainAgain.fresh) {
          pinnedId = freshPinnedSessionId({ path: sessionIdPath, writeFile, generateId }) || pinnedId
          carried = null
          pendingPin = null
        }
        const sessionArgs = carried
          ? sessionArgsFor(carried, exists(sessionTranscriptPath(home, cwd, carried, env.CLAUDE_CONFIG_DIR)))
          : sessionArgsFor(pinnedId, sessionExistsNow())
        await refreshIdentityFile()
        if (stopSignal?.aborted) return code
        const identityArgs = relaunchIdentityArgs()
        const relaunchArgs = relaunchClaudeArgs({ scriptDir, env, home, cwd, readFile, sessionArgs, extraArgs: identityArgs })
        if (!relaunchArgs) return stopUnresolved()
        if (identityWasOff && identityArgs.includes(IDENTITY_FLAG)) {
          noteStatus('identity-flag-restored')
          print(`[hoai] this agent's identity is back: the relaunch passes ${IDENTITY_FLAG} ${identityPath} again`)
        }
        if (carried) pendingPin = carried
        currentArgs = relaunchArgs
        freshTried = false
        lastLaunchWasRelaunch = true
        recordRecipe(currentArgs)
        print(`[hoai] relaunching: claude ${currentArgs.join(' ')}`)
        continue
      }
      // A self-initiated exit. If a RESUME died non-zero inside the health
      // window we already killed the old session (or the external keepalive
      // would loop on the same rejection), so never leave the agent dead: retry
      // once as a brand-new OWN session (a fresh pinned id).
      // A screen nobody may answer, or a signed-out account, is not a rejected
      // resume: a fresh session meets the same wall, and the retry would spend
      // the one-shot fallback (and overwrite launch-status) for nothing.
      const namedSupervisedExit = supervised && SUPERVISED_NO_FRESH_RETRY.has(code)
      const recovery = namedSupervisedExit
        ? { action: 'return' }
        : decideRelaunchRecovery({
            isResumeAttempt: currentArgs.includes('--resume') || lastLaunchWasRelaunch,
            exitCode: code,
            elapsedMs,
            freshTried: freshTried || helperSelected === 'switching',
            healthyMs,
          })
      // A launch that carried the identity flag and died at once may have
      // died OF it: the CLI under a long lived launcher can change (a
      // reinstall, an old binary back on PATH), and one can parse the flag and
      // still refuse the session. So the answer is asked again before the next
      // launch, and when a second launch with it dies at once, or this one
      // would otherwise end the launcher, this agent's own session comes back
      // once without it (plugin review I1). Without the flag the agent is
      // only missing its name; with it, it would not start at all.
      // Under --keep-alive an exit 0 is relaunched like any other, so it counts
      // too; supervised, the service restarts any exit (plugin review 4).
      const identityDeath = code !== 0 || keepAlive || supervised
      if (!personChoseIdentity && currentArgs.includes(IDENTITY_FLAG) && identityDeath && !namedSupervisedExit && elapsedMs < healthyMs) {
        identityAnswer = null
        identityFastDeaths += 1
        const lastChance = recovery.action !== 'retry-fresh' && !keepAlive
        if (!identityOff && (identityFastDeaths >= 2 || lastChance)) {
          identityOff = true
          noteStatus('identity-flag-dropped', { exit: code })
          print(
            `[hoai] claude exited at once (code ${code}) with ${IDENTITY_FLAG}, which may be the cause; ` +
              `relaunching this agent's own session without it, so it runs without its identity (${identityPath}) ` +
              'until the agent is restarted (from the app, by a plugin update, or hoai starting again). ' +
              'Update Claude Code, then restart the agent, to give it back.',
          )
          rereadPin()
          const plainArgs = relaunchClaudeArgs({
            scriptDir,
            env,
            home,
            cwd,
            readFile,
            sessionArgs: sessionArgsFor(pinnedId, sessionExistsNow()),
            extraArgs: [],
          })
          if (!plainArgs) return stopUnresolved()
          // A new cycle without the flag, with its own one fresh retry: the
          // launch that died may have been the fresh retry already, and the
          // resume it fled may be rejected again (plugin review 2). If this
          // cycle dies at once too, the flag was not the cause. A fresh retry
          // only ever follows a resume or a relaunch, so after one this launch
          // of the pin counts as a relaunch: with no transcript it is
          // --session-id <pin>, which is not a --resume (plugin review 3).
          currentArgs = plainArgs
          if (freshTried) lastLaunchWasRelaunch = true
          freshTried = false
          recordRecipe(currentArgs)
          continue
        }
      }
      if (recovery.action === 'retry-fresh') {
        freshTried = true
        lastLaunchWasRelaunch = false
        const freshId = String(generateId()).trim()
        // Mint a NEW id for the retry, but do NOT pin it yet: the pin is
        // committed at the spawn site only once the fresh session has outlived
        // the health window. Never --resume the session we just fled, and never
        // --session-id an id that already exists (it errors).
        let freshSessionArgs
        if (freshId && isSessionIdLike(freshId)) {
          pendingPin = freshId
          freshSessionArgs = sessionArgsFor(freshId, false)
        } else {
          freshSessionArgs = []
        }
        await refreshIdentityFile()
        if (stopSignal?.aborted) return code
        const freshArgs = relaunchClaudeArgs({
          scriptDir,
          env,
          home,
          cwd,
          readFile,
          sessionArgs: freshSessionArgs,
          extraArgs: relaunchIdentityArgs(),
        })
        if (!freshArgs) return stopUnresolved()
        currentArgs = freshArgs
        recordRecipe(currentArgs)
        print(
          '[hoai] the resumed session exited immediately (a rejected resume or a fast ' +
            'fault); relaunching a FRESH own session so the agent is not left down...',
        )
        continue
      }
      if (!keepAlive) return code

      // --keep-alive: claude exited on its own and the fresh fallback has had
      // its chance. Wait, then bring the SAME agent back on its pinned session.
      exitTimes.push(now())
      const loop = decideCrashLoop({ exitsAt: exitTimes, now: now() })
      exitTimes = loop.recent
      const backoff = decideKeepAliveBackoff({ streak: keepAliveStreak, ranMs: elapsedMs })
      keepAliveStreak = backoff.streak
      // A session that outlived the health window has earned the fresh fallback
      // again: a resume rejected days later deserves its one retry too.
      if (elapsedMs >= healthyMs) freshTried = false
      const ranS = Math.round(elapsedMs / 1000)
      const delayS = Math.round(backoff.delayMs / 1000)
      if (loop.crashLoop) {
        noteStatus('crash-loop', {
          exits: loop.recent.length,
          window: `${Math.round(CRASH_LOOP_WINDOW_MS / 1000)}s`,
          exit: code,
          delay: `${delayS}s`,
        })
        print(
          `[hoai] CRASH LOOP: claude exited ${loop.recent.length} times in the last ` +
            `${Math.round(CRASH_LOOP_WINDOW_MS / 60_000)} minutes (last exit ${code}). Relaunching in ${delayS}s; ` +
            'run hoai doctor in this folder to see why it does not stay up.',
        )
      } else {
        noteStatus('keep-alive-relaunch', { exit: code, ran: `${ranS}s`, delay: `${delayS}s` })
        print(
          `[hoai] claude exited (code ${code}) after ${ranS}s; --keep-alive relaunches it in ${delayS}s, ` +
            "resuming this agent's own session",
        )
      }
      // No child until that relaunch: the claim says by when, so a launcher
      // reading it meanwhile sees a holder between children, not an idle one.
      writeFile(
        supervisorPath,
        supervisorFileBody(process.pid, new Date(now()).toISOString(), bootClock(), {
          relaunchBy: new Date(now() + backoff.delayMs).toISOString(),
        }),
      )
      await sleep(backoff.delayMs)
      if (stopSignal?.aborted) return code
      // The channel is re-resolved, and the session args are the identity-safe
      // pair: --resume <pin> when its transcript exists, else --session-id <pin>.
      rereadPin()
      readSelection(pinnedId, env.CLAUDE_CONFIG_DIR || null)
      const brainKeep = await applyBrain()
      if (!brainKeep.ok) return EXIT_BRAIN_UNREADABLE
      if (brainKeep.fresh) pinnedId = freshPinnedSessionId({ path: sessionIdPath, writeFile, generateId }) || pinnedId
      await refreshIdentityFile()
      if (stopSignal?.aborted) return code
      const keepArgs = relaunchClaudeArgs({
        scriptDir,
        env,
        home,
        cwd,
        readFile,
        sessionArgs: sessionArgsFor(pinnedId, sessionExistsNow()),
        extraArgs: relaunchIdentityArgs(),
      })
      if (!keepArgs) return stopUnresolved()
      currentArgs = keepArgs
      // Counted as a relaunch, so a fast death of it gets the fresh fallback the
      // same way a marker relaunch does.
      lastLaunchWasRelaunch = true
      // The daemon trusts a restart authority only while supervisor.json names
      // a live launcher with the relaunch capability. Re-written, not assumed:
      // something may have removed it while claude ran.
      writeFile(supervisorPath, supervisorFileBody(process.pid, new Date(now()).toISOString(), bootClock()))
      recordRecipe(currentArgs)
      continue
    }
  } finally {
    watchdog?.stop()
    releaseOwnClaim()
    // The translator lives only as long as its agent's launcher.
    void translator?.close()
  }
}

// -- Logs ---------------------------------------------------------------------

/**
 * Mirror of lib/log-path.ts resolveLogPath, kept in plain JS because hoai runs
 * under bare node and must not import TS sources (a test in log-path.test.ts
 * pins the TS rule; this one restates it): a non-empty (trimmed) BGOS_LOG_FILE
 * wins, else <home>/.bgos-agent/logs/bgos-plugin-<id>.log ('unknown' when the
 * id is missing or blank).
 * @param {{ env?: Record<string, string | undefined>, home?: string, assistantId?: string | number | null }} [opts]
 */
export function hoaiLogPath({ env = {}, home = homedir(), assistantId } = {}) {
  const override = String(env.BGOS_LOG_FILE ?? '').trim()
  if (override) return override
  const id = String(assistantId ?? '').trim() || 'unknown'
  return joinDir(joinDir(agentDir(home), 'logs'), `bgos-plugin-${id}.log`)
}

/**
 * The id the log file is keyed by: folder pin, else env pin, else 'unknown'.
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, readFile?: (path: string) => string | null }} [opts]
 */
export function logsAssistantId({ cwd, env = {}, readFile = defaultReadText } = {}) {
  return readFolderDeclaredId(cwd, readFile) || configuredAssistantId(env) || 'unknown'
}

/** The last `count` non-trailing-blank lines of a text blob. */
export function lastLines(text, count = 60) {
  const lines = String(text ?? '').split(/\r?\n/)
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines.slice(-count)
}

// -- Spawning claude ----------------------------------------------------------

/**
 * The spawn attempts for launching claude, in order, all with shell:false.
 *
 * win32 needs a chain: a bare 'claude' resolves a native claude.exe via the
 * spawn PATH search, but the npm-shim install ships only claude.cmd, which
 * node refuses to spawn without a shell (the EINVAL .cmd injection guard). So
 * the claude.cmd attempt goes through ComSpec (/c) explicitly; the args are
 * fixed constants with no user input, so the cmd.exe hop has no injection
 * surface. The one exception is the identity file path, which comes from the
 * home folder: identityLaunchArgs never passes one holding a character cmd.exe
 * re-reads. cmd.exe exits 9009 when claude.cmd does not exist, which the
 * runner treats as "not found, try the next candidate".
 * @param {readonly string[]} args
 * @param {string} platform
 * @param {Record<string, string | undefined>} [env]
 * @returns {Array<{ file: string, args: string[], notFoundExitCodes: number[] }>}
 */
export function claudeSpawnCandidates(args, platform, env = {}) {
  if (platform !== 'win32') return [{ file: 'claude', args: [...args], notFoundExitCodes: [] }]
  const comspec = String(env.ComSpec ?? env.COMSPEC ?? '').trim() || 'cmd.exe'
  return [
    { file: 'claude', args: [...args], notFoundExitCodes: [] },
    { file: comspec, args: ['/c', 'claude.cmd', ...args], notFoundExitCodes: [9009] },
    { file: 'claude.exe', args: [...args], notFoundExitCodes: [] },
  ]
}

/**
 * Whether the claude this launcher starts knows --append-system-prompt-file. A
 * bare use answers "argument missing" when it does and "unknown option" when
 * it does not (classifyFlagProbe, the same reading as the channels flag). The
 * same candidates as the launch, in the same order, hidden and killed after
 * PROBE_TIMEOUT_MS; 'unknown' when none of them ran.
 * @param {{ platform?: string, env?: Record<string, string | undefined>, run?: typeof spawnSync }} [opts]
 * @returns {'supported' | 'unsupported' | 'unknown'}
 */
export function defaultProbeIdentityFlag({ platform = process.platform, env = process.env, run = spawnSync } = {}) {
  for (const candidate of claudeSpawnCandidates([IDENTITY_FLAG], platform, env)) {
    let out
    try {
      out = run(candidate.file, candidate.args, {
        encoding: 'utf8',
        timeout: PROBE_TIMEOUT_MS,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      if (spawnErrorMeansNotFound(error)) continue
      return 'unknown'
    }
    if (spawnErrorMeansNotFound(out?.error)) continue
    if (candidate.notFoundExitCodes.includes(out?.status)) continue
    return classifyFlagProbe(out)
  }
  return 'unknown'
}

/** Map a child's (code, signal) exit to this process's exit code. */
export function exitCodeForChild(code, signal) {
  if (signal === 'SIGINT') return 130
  if (signal === 'SIGTERM') return 143
  if (signal) return 1
  return code ?? 1
}

/** A spawn failure that means "this candidate does not exist here": ENOENT
 *  (nothing by that name) or EINVAL (node's .cmd-without-shell guard). */
function spawnErrorMeansNotFound(err) {
  return err?.code === 'ENOENT' || err?.code === 'EINVAL'
}

/**
 * Try the candidates in order; resolve with the exit code of the first one
 * that actually runs, or EXIT_NOT_FOUND after printing an install hint when
 * none of them exists. `onSpawn` (optional) receives every spawned candidate
 * child, so the supervise loop can SIGTERM the live one; a fallback attempt
 * calls it again with the replacement child.
 */
export function spawnClaude(args, { platform = process.platform, env = process.env, spawnImpl = spawn, writeErr = (text) => process.stderr.write(text), onSpawn, childEnv } = {}) {
  const candidates = claudeSpawnCandidates(args, platform, env)
  // `childEnv` (the supervise loop's childEnvWithoutSupervision) is the env the
  // child gets; without it the child inherits this process's, as before.
  const spawnOpts = childEnv ? { stdio: 'inherit', shell: false, env: childEnv } : { stdio: 'inherit', shell: false }
  return new Promise((resolve) => {
    const tryNext = (index) => {
      if (index >= candidates.length) {
        writeErr(
          '[hoai] claude was not found on this machine. Install Claude Code (claude.ai/code) ' +
            'and make sure the claude command is on PATH, then run hoai again.\n',
        )
        resolve(EXIT_NOT_FOUND)
        return
      }
      const candidate = candidates[index]
      let child
      try {
        child = spawnImpl(candidate.file, candidate.args, spawnOpts)
      } catch (err) {
        if (spawnErrorMeansNotFound(err)) return tryNext(index + 1)
        writeErr(`[hoai] could not start ${candidate.file}: ${err?.message ?? err}\n`)
        resolve(1)
        return
      }
      onSpawn?.(child)
      child.on('error', (err) => {
        if (spawnErrorMeansNotFound(err)) return tryNext(index + 1)
        writeErr(`[hoai] could not start ${candidate.file}: ${err?.message ?? err}\n`)
        resolve(1)
      })
      child.on('exit', (code, signal) => {
        if (!signal && candidate.notFoundExitCodes.includes(code ?? -1)) return tryNext(index + 1)
        resolve(exitCodeForChild(code, signal))
      })
    }
    tryNext(0)
  })
}

// -- setup: marketplace + install + pair, in one shell-neutral command --------

/** The marketplace the HOAI plugin is published from. */
export const HOAI_MARKETPLACE = 'BrandGrowthOS/hoai-marketplace'

/** The plugin ref inside that marketplace. */
export const HOAI_PLUGIN_REF = 'hoai@hoai'

/** `hoai setup` ran with no pair code (nothing to pair, nothing to do). */
export const EXIT_SETUP_NO_CODE = 2

/** `hoai setup` could not give the agent a folder of its own (every name taken,
 *  the folder could not be made, or an id that cannot name one). Nothing ran
 *  and the code is unspent. Its own number: 4 is EXIT_CHANNEL_UNRESOLVED here. */
export const EXIT_SETUP_FOLDER = 12

/** The setup flag that names the agent's folder. Setup's own: pairing does not
 *  accept it, so it is taken out of the argv before pairing runs. */
export const SETUP_AGENT_NAME_FLAG = '--agent-name'

/** Folder names tried per agent: <base>, then <base>-2 up to <base>-99. The
 *  served installers' FOLDER_SUFFIX_LIMIT. */
export const SETUP_FOLDER_SUFFIX_LIMIT = 99

/** Mirror of bin/bgos-pair.mjs AGENT_FOLDERS_DIR, which is lazily imported
 *  only by setup (see loadPairGuards), so the help text can name it. */
const SETUP_AGENT_FOLDERS_DIR = 'hoai-agents'

/**
 * Split `setup <CODE> [...]` into the pair code and the argv that goes on to
 * bgos-pair.
 *
 * Everything after the code is passed through UNTOUCHED and in order, so
 * `--assistant-id <id>` (and any other pair flag, e.g. --backend) reaches the
 * pair CLI exactly as the caller wrote it. Nothing is re-quoted or re-parsed
 * on the way: these become argv entries of a shell:false spawn, which is what
 * lets a value containing a space or a shell metacharacter survive verbatim on
 * macOS, Linux and Windows alike.
 *
 * The one exception is `--agent-name <name>` (or `--agent-name=<name>`), which
 * is setup's own: it names the folder setup makes when it was started from the
 * home folder (see runSetup), and pairing would refuse it as an unknown flag.
 * It is taken out wherever it stands after the code and returned as
 * `agentName`. A missing name, or a name that is the next `--` flag, is
 * refused, as the served installer refuses it.
 *
 * @param {readonly string[]} rest argv after the `setup` token
 * @returns {{ ok: true, code: string, pairArgs: string[], agentName?: string }
 *          | { ok: false, reason: string }}
 */
export function parseSetupArgs(rest) {
  const args = Array.isArray(rest) ? rest.map((value) => String(value ?? '')) : []
  const code = args[0] ?? ''
  if (code === '' || code.startsWith('-')) {
    return {
      ok: false,
      reason:
        'hoai setup needs the one time pair code from the app, e.g. hoai setup BGOS-7F3A-2K',
    }
  }
  const pairArgs = [code]
  /** @type {string | undefined} */
  let agentName
  const needsName = `${SETUP_AGENT_NAME_FLAG} needs the agent's name after it`
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]
    if (arg === SETUP_AGENT_NAME_FLAG) {
      const value = args[i + 1]
      if (value === undefined || value === '' || value.startsWith('--')) {
        return { ok: false, reason: value ? `${needsName} (got '${value}')` : needsName }
      }
      agentName = value
      i++
    } else if (arg.startsWith(`${SETUP_AGENT_NAME_FLAG}=`)) {
      const value = arg.slice(SETUP_AGENT_NAME_FLAG.length + 1)
      if (value === '') return { ok: false, reason: needsName }
      agentName = value
    } else {
      pairArgs.push(arg)
    }
  }
  return agentName === undefined ? { ok: true, code, pairArgs } : { ok: true, code, pairArgs, agentName }
}

/**
 * "Mini B" -> mini-b: the served installer's folder_slug, byte for byte.
 * Lowercase ASCII letters and digits, one hyphen for each run of anything
 * else, the leading hyphen dropped before the cut to 64, the trailing one
 * after it. ASCII only on purpose: the script lowers with `LC_ALL=C tr`, so a
 * letter outside ASCII (the Kelvin sign, which JavaScript lowers to k) is a
 * hyphen there and must be one here. Empty when nothing is left.
 * @param {string} name
 */
export function setupFolderSlug(name) {
  return String(name ?? '')
    .replace(/[A-Z]/g, (letter) => letter.toLowerCase())
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-/, '')
    .slice(0, 64)
    .replace(/-$/, '')
}

/**
 * Where a `hoai setup` started from the home folder pairs: the served
 * installers' ensure_agent_dir, rule for rule.
 *   base: the slug of the agent name, else agent-<id>, else my-agent.
 *   then the first of <base>, <base>-2 ... <base>-99 whose .bgos-agent-id is
 *   absent or empty, or holds exactly this agent's id. Any other text in a pin
 *   (a number or not) is another agent's folder and is left alone; with no id
 *   every pinned folder is. A folder that holds other files but no pin is
 *   taken, as the installers take it. Reads pins only; creates nothing.
 * @param {{ home: string, agentName?: string, assistantId?: string,
 *           readFile?: (path: string) => string | null }} opts
 * @returns {{ ok: true, dir: string, name: string, base: string }
 *          | { ok: false, base: string }}
 */
export function resolveSetupAgentFolder({ home, agentName = '', assistantId = '', readFile = defaultReadText }) {
  const id = String(assistantId ?? '').trim()
  const base = setupFolderSlug(agentName) || (id ? `agent-${id}` : 'my-agent')
  const parent = joinDir(home, SETUP_AGENT_FOLDERS_DIR)
  for (let n = 1; n <= SETUP_FOLDER_SUFFIX_LIMIT; n++) {
    const name = n === 1 ? base : `${base}-${n}`
    const dir = joinDir(parent, name)
    const raw = readFile(joinDir(dir, FOLDER_PIN_FILE))
    const pin = raw == null ? '' : String(raw).replace(/\s+/g, '')
    if (!pin || (id && pin === id)) return { ok: true, dir, name, base }
  }
  return { ok: false, base }
}

/**
 * The lines that start the agent from a fresh terminal, which opens in the
 * home folder: `cd ~/hoai-agents/<name> && hoai` on macOS and Linux; on
 * Windows two lines for PowerShell, `cd ~\hoai-agents\<name>` then `hoai.cmd`
 * (PowerShell 5.1 has no &&, and a bare hoai there is hoai.ps1, which the
 * default policy refuses). The same lines the app shows (claudeStartCommand).
 * @param {string} name the folder name under hoai-agents
 * @param {string} platform
 * @returns {string[]}
 */
export function setupStartLines(name, platform) {
  if (platform === 'win32') return [`cd ~\\${SETUP_AGENT_FOLDERS_DIR}\\${name}`, 'hoai.cmd']
  return [`cd ~/${SETUP_AGENT_FOLDERS_DIR}/${name} && hoai`]
}

/** bgos-pair's own folder guard and argument parser, loaded only when setup
 *  needs them. Lazily, because bgos-pair imports this file: a static import
 *  either way round is a cycle, and it would load pairing's whole module
 *  graph on every `hoai` launch. */
async function loadPairGuards() {
  const pair = await import('./bgos-pair.mjs')
  return { classifyPairCwd: pair.classifyPairCwd, parsePairArgs: pair.parsePairArgs }
}

/**
 * Decide where the pair step of `hoai setup` runs, before anything else runs.
 *
 * Pairing refuses the home folder on purpose (bgos-pair classifyPairCwd), and
 * a terminal opens there, so the app's `hoai setup` line pasted into a fresh
 * terminal used to end in that refusal. From the home folder setup now does
 * what the served installers do: it gives the agent ~/hoai-agents/<name>
 * (resolveSetupAgentFolder) and pairs inside it. The home test is pairing's
 * own classifyPairCwd, not a second one.
 *
 * Everything else is exactly as before ({ kind: 'here' }, the pair step runs
 * where setup was started): any other folder, a filesystem root (pairing
 * refuses it itself, as today), --allow-home (the owner said they mean it),
 * --help, and an argv pairing will reject anyway (it says why, unspent).
 * @returns {Promise<{ kind: 'here' }
 *   | { kind: 'agent-folder', dir: string, name: string }
 *   | { kind: 'refuse', lines: string[] }>}
 */
export async function planSetupFolder({ pairArgs, agentName = '', cwd, home, platform, readFile = defaultReadText }) {
  const { classifyPairCwd, parsePairArgs } = await loadPairGuards()
  const verdict = classifyPairCwd({ cwd, home, platform })
  if (verdict.case !== 'home') return { kind: 'here' }
  const { args, errors } = parsePairArgs(pairArgs)
  if (errors.length > 0 || args.help || args.allowHome) return { kind: 'here' }
  const unspent = 'Nothing was installed and your pair code was NOT spent: it is still good for 10 minutes.'
  const id = String(args.assistantId ?? '').trim()
  if (id && !/^\d+$/.test(id)) {
    // The installers refuse it too. Never build a path from it: ../x would leave hoai-agents.
    return {
      kind: 'refuse',
      lines: [`--assistant-id must be a number (got '${id}'). Copy the line from the app as it is.`, unspent],
    }
  }
  const folder = resolveSetupAgentFolder({ home, agentName, assistantId: id, readFile })
  if (!folder.ok) {
    const sep = platform === 'win32' ? '\\' : '/'
    return {
      kind: 'refuse',
      lines: [
        `every folder from ${folder.base} to ${folder.base}-${SETUP_FOLDER_SUFFIX_LIMIT} under ~${sep}${SETUP_AGENT_FOLDERS_DIR} ` +
          `is pinned to another agent. Remove one you no longer use, or pass a different ${SETUP_AGENT_NAME_FLAG}.`,
        unspent,
      ],
    }
  }
  return { kind: 'agent-folder', dir: folder.dir, name: folder.name }
}

/**
 * Run the four first-run steps in order, each as its own child process with
 * no shell involved:
 *   1. claude plugin marketplace add BrandGrowthOS/hoai-marketplace
 *   2. claude plugin install hoai@hoai
 *   3. put the `hoai` command itself on this machine's PATH
 *   4. bgos-pair <CODE> [...]
 *
 * Step 1 is deliberately NON fatal on a plain failure. The old `&&` chain
 * aborted the whole line when the marketplace was already added, which is the
 * normal state of any machine connecting a SECOND agent, so a re-run could
 * never reach the pair step. `claude` being missing entirely is a different
 * thing and does stop the run: spawnClaude has already printed the install
 * hint, and the later steps could only repeat it.
 *
 * Step 3 is also non fatal: a shim that could not be written is worth saying
 * out loud, but it is not worth abandoning a machine one step from paired. It
 * runs BEFORE pairing so that the pairing step's own closing instruction ("run
 * hoai from this folder") is true by the time the user reads it.
 *
 * Started from the home folder (planSetupFolder), setup first makes the agent
 * ~/hoai-agents/<name>, before step 1, and step 4 runs pairing inside it. So a
 * folder that cannot be made, or names all taken, stop setup with nothing
 * installed and the code unspent. Pairing's closing "run hoai from this same
 * folder" then means the agent's folder while the terminal is still in home,
 * so after a pairing that succeeded setup repeats the start line as its last
 * words. From any other folder nothing here changes.
 *
 * @param {readonly string[]} pairArgs argv for bgos-pair (code first, without --agent-name)
 * @returns {Promise<number>} exit code (0 only when the fatal steps passed)
 */
export async function runSetup(
  pairArgs,
  {
    platform = process.platform,
    env = process.env,
    home = homedir(),
    cwd = process.cwd(),
    agentName = '',
    scriptDir = defaultScriptDir(),
    spawnImpl = spawn,
    spawnClaudeImpl = spawnClaude,
    installCliImpl = installHoaiCli,
    ensureAutoUpdateImpl = ensureMarketplaceAutoUpdate,
    readFile = defaultReadText,
    mkdirImpl = (path) => mkdirSync(path, { recursive: true }),
    print = (text) => console.log(text),
    writeErr = (text) => process.stderr.write(text),
  } = {},
) {
  const claudeOpts = { platform, env, spawnImpl, writeErr }

  // Where pairing runs, decided before anything is installed (see planSetupFolder).
  const place = await planSetupFolder({ pairArgs, agentName, cwd, home, platform, readFile })
  if (place.kind === 'refuse') {
    for (const line of place.lines) writeErr(`[hoai] ${line}\n`)
    return EXIT_SETUP_FOLDER
  }
  /** @type {string[]} */
  let startLines = []
  let agentFolder = ''
  if (place.kind === 'agent-folder') {
    agentFolder = place.dir
    let made
    try {
      made = mkdirImpl(place.dir)
    } catch (err) {
      writeErr(
        `[hoai] could not create the agent's folder ${place.dir} (${err?.message ?? err}).\n` +
          '[hoai] Nothing was installed and your pair code was NOT spent: it is still good for 10 minutes.\n' +
          "[hoai] Make a folder for the agent yourself, go into it, and run this command again there.\n",
      )
      return EXIT_SETUP_FOLDER
    }
    startLines = setupStartLines(place.name, platform)
    print(
      made === undefined
        ? `[hoai] this terminal is in your home folder, so setup pairs in the agent's own folder, already there: ${place.dir}`
        : `[hoai] this terminal is in your home folder, so setup made the agent a folder of its own: ${place.dir}`,
    )
    print('[hoai] pairing runs inside it, never in your home folder. When setup is done, start the agent with')
    print(platform === 'win32' ? '[hoai] these two lines in PowerShell:' : '[hoai] this line:')
    for (const line of startLines) print(`[hoai]   ${line}`)
  }

  print(`[hoai] 1/4 adding the HOAI marketplace (${HOAI_MARKETPLACE})`)
  const added = await spawnClaudeImpl(
    ['plugin', 'marketplace', 'add', HOAI_MARKETPLACE],
    claudeOpts,
  )
  if (added === EXIT_NOT_FOUND) return EXIT_NOT_FOUND
  if (added !== 0) {
    print(
      '[hoai] the marketplace was not added just now (most often it is already there). Continuing.',
    )
  }

  // Enrol this machine in Claude Code's own plugin auto-update, so a published release reaches it
  // without anybody typing anything. Claude Code defaults that ON only for Anthropic's own
  // marketplace names, so without this key the machine stays on today's version forever while every
  // check reports success.
  //
  // AFTER the add, never before: `plugin marketplace add` rewrites the entry to just its source, on
  // both the "added" and the "already on disk" branches, so an earlier write would be undone here.
  try {
    const enrolled = ensureAutoUpdateImpl({
      configDir: claudeConfigDir({ env, home }),
      marketplace: HOAI_MARKETPLACE_NAME,
    })
    if (enrolled.changed) {
      print('[hoai] this machine will now update the HOAI plugin automatically')
    }
  } catch (err) {
    // Never fail setup over a settings write. The agent still works; it just will not self-update.
    print(`[hoai] could not enable automatic updates (${err}). Setup continues.`)
  }

  print(`[hoai] 2/4 installing the HOAI plugin (${HOAI_PLUGIN_REF})`)
  const installed = await spawnClaudeImpl(
    ['plugin', 'install', HOAI_PLUGIN_REF],
    claudeOpts,
  )
  if (installed !== 0) {
    writeErr(
      `[hoai] could not install ${HOAI_PLUGIN_REF}. Fix the error above, then run this command again.\n`,
    )
    return installed
  }

  print('[hoai] 3/4 putting the hoai command on your PATH')
  await installCliImpl({ platform, env, home, scriptDir, print })

  print('[hoai] 4/4 pairing this machine with the code from the app')
  const paired = await runSiblingScript(
    joinDir(scriptDir, 'bgos-pair.mjs'),
    pairArgs,
    spawnImpl,
    agentFolder ? { cwd: agentFolder } : {},
  )
  if (paired === 0 && startLines.length > 0) {
    print(`[hoai] your agent's folder is ${agentFolder}. This terminal is still in your home folder, so start the agent with`)
    print(platform === 'win32' ? '[hoai] these two lines in PowerShell:' : '[hoai] this line:')
    for (const line of startLines) print(`[hoai]   ${line}`)
  }
  return paired
}

// NOTE (2026-08-30): a watcher install ran here briefly and was removed before it shipped.
// `hoai-watcher install` stages the bundle and registers the OS service but does NOT enrol
// credentials: its own output says "no credentials yet: the daemon enrolls this machine". So
// installing from setup, before any daemon has run, produced a service that starts, finds no
// credentials, and retries every 30 seconds forever. It also resolved its script path from this
// script's own directory, which under the `npx --package github:... hoai setup` line the app hands
// out is a temp directory npm deletes on exit.
//
// The goal is still right and is recorded rather than dropped: a machine whose agent is broken
// cannot receive a watcher today, because watcher_install_rpc is addressed to a live agent. Closing
// that needs enrolment to be part of whatever installs it, which is a larger change than a setup
// step and wants its own design.

// -- Putting `hoai` itself on PATH -------------------------------------------

/**
 * WHICH plugin root the `hoai` shim should point at.
 *
 * The marketplace install path wins whenever one is recorded, because that is
 * the directory a one-click update re-points the shim to
 * (lib/update-executor.mjs refreshAlias) and it outlives this process. The
 * running script's own root is the fallback, which is right for a clone
 * install. It matters most in the case this exists for: `npx --yes --package
 * github:BrandGrowthOS/bgos-claude-plugin hoai setup <CODE>` runs from a temp
 * npx directory that is deleted the moment setup returns, so a shim pointed
 * there would be dead on arrival.
 *
 * Which is why the fallback now REFUSES an ephemeral execution root outright
 * rather than returning it. It used to hand back the npx directory whenever
 * the marketplace observation came up empty, and installHoaiCli would write a
 * `hoai` shim aimed at a directory npm was about to delete: a command on PATH
 * that fails with "hoai-core.mjs not found" the next day. '' makes
 * installHoaiCli say it could not work out where the plugin lives, which is
 * both true and fixable.
 * @returns {Promise<string>} '' when neither source yields a persistent root
 */
export async function resolveWrapperPluginRoot({
  env = process.env,
  home = homedir(),
  scriptDir = '',
  exists = existsSync,
  observe = observeMarketplaceInstall,
} = {}) {
  try {
    const observation = await observe({ configDir: claudeConfigDir({ env, home }) })
    const installPath = String(observation?.installed?.installPath ?? '').trim()
    if (installPath && exists(installPath)) return installPath
  } catch {
    // No readable config dir: fall through to this script's own root.
  }
  const detection = detectInstallMethod({
    scriptPath: joinDir(scriptDir, 'bgos-install-method.mjs'),
    env,
    home,
  })
  if (detection?.ephemeralExecution) return ''
  return String(detection?.pluginRoot ?? '').trim() || String(detection?.executionRoot ?? '').trim()
}

/**
 * Put the `hoai` command on this machine's PATH (or repair a shim that points
 * somewhere stale). Best effort by design: onboarding must not fail because a
 * shim could not be written, so this always resolves and only ever prints.
 *
 * The Windows User-PATH write goes through bin/hoai-add-to-path.ps1, the same
 * registry mechanism bin/hoai-bootstrap.ps1 uses. No shell alias is ever
 * written, on any platform: an alias would have to freeze a channel spec, and
 * the correct spec is only knowable at run time.
 *
 * `force` re-points a shim that belongs to another install; without it such a
 * shim is left alone and reported. `kept` lists every shim we declined, and it
 * is ALWAYS an array, including on the early exit below: a caller that reads
 * `.kept.length` must not have to know which path was taken.
 * @returns {Promise<{ ok: boolean, binDir: string,
 *                     kept: Array<{ path: string, pointsAt: string,
 *                                   wanted: string, reason: string }> }>}
 */
export async function installHoaiCli({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  scriptDir = '',
  spawnSyncImpl = spawnSync,
  print = (line) => console.log(line),
  installImpl = installWrapper,
  resolveRoot = resolveWrapperPluginRoot,
  force = false,
} = {}) {
  const pluginRoot = await resolveRoot({ env, home, scriptDir })
  if (!pluginRoot) {
    print('[hoai] could not work out where the plugin lives, so the hoai command was not installed.')
    // kept:[] rather than omitted, so every caller can read .kept.length
    // without first working out which return it got.
    return { ok: false, binDir: '', kept: [] }
  }
  const result = installImpl({
    pluginRoot,
    platform,
    env,
    home,
    force,
    runPathHelper: (binDir) => runWinPathHelper(binDir, { scriptDir, spawnSyncImpl }),
  })
  if (result.wrote.length > 0) {
    print(`[hoai] the hoai command is installed in ${result.binDir} (pointing at ${pluginRoot})`)
  }
  for (const profile of result.profiles) {
    print(`[hoai] added ${result.binDir} to your PATH in ${profile}`)
  }
  for (const note of result.notes) print(`[hoai] ${note}`)
  if (result.wrote.length > 0 && !result.onPath && result.profiles.length === 0) {
    print(`[hoai] open a new terminal (or add ${result.binDir} to your PATH) before typing hoai.`)
  }
  // ANNOUNCE WHAT WAS LEFT ALONE (KC's ruling, 2026-09-21: ask or announce,
  // never silently replace). installWrapper declines to re-point a shim that
  // belongs to another install, or a file the owner wrote themselves. Saying
  // nothing here would be the worst of both worlds: the command reports
  // success, writes nothing, and the owner still has no idea WHICH install
  // their `hoai` runs. So name what is there, name what this install would
  // have pointed it at, say plainly which one wins when they type the word,
  // and give the one command that changes it on purpose.
  for (const kept of result.kept ?? []) {
    if (kept.reason === 'foreign-file') {
      print(`[hoai] ${kept.path} already exists and is not a link this install made, so it was left alone.`)
    } else {
      print(`[hoai] ${kept.path} already points at ${kept.pointsAt}, so it was left alone.`)
    }
    print(`[hoai] this install is at ${kept.wanted}, and typing hoai will NOT run it.`)
    print('[hoai] that is deliberate: replacing a command you already have is not something to do quietly.')
    print('[hoai] to point it at this install instead, run: hoai install-cli --force')
  }
  return { ok: result.ok, binDir: result.binDir, kept: result.kept ?? [] }
}

/** The argv for bin/hoai-add-to-path.ps1. Pure so the spawn is unit-testable
 *  (the same shape as win32GateHelperArgs). */
export function winPathHelperArgs({ scriptDir = '', binDir = '' }) {
  return [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    joinDir(scriptDir, WIN_PATH_HELPER_FILE),
    '-Dir',
    binDir,
  ]
}

/** Add a directory to the Windows User PATH through the PowerShell helper.
 *  Synchronous on purpose: it is one short registry write and the caller has
 *  nothing useful to do while it runs. Returns false on any failure. */
function runWinPathHelper(binDir, { scriptDir = '', spawnSyncImpl = spawnSync } = {}) {
  try {
    const result = spawnSyncImpl('powershell', winPathHelperArgs({ scriptDir, binDir }), {
      stdio: 'inherit',
      shell: false,
    })
    return result?.status === 0
  } catch {
    return false
  }
}

/**
 * Spawn `expect -c <script>` and resolve with its exit code. Used by the
 * supervised launch to auto-accept the dev-channels startup gate (GAP 2). The
 * script (from buildGateAutoAcceptExpect) is fixed structure with the claude
 * args interpolated; expect owns the PTY and hands off with interact, so a
 * human at the terminal is still relayed and the supervisor's kill still ends
 * the session. `onSpawn` receives the expect child so the loop can SIGTERM it.
 */
export function spawnExpectScript(
  script,
  { spawnImpl = spawn, writeErr = (text) => process.stderr.write(text), onSpawn, childEnv } = {},
) {
  return new Promise((resolve) => {
    let child
    try {
      // claude inherits expect's env, so `childEnv` is claude's too (see spawnClaude).
      child = spawnImpl('expect', ['-c', script], childEnv ? { stdio: 'inherit', shell: false, env: childEnv } : { stdio: 'inherit', shell: false })
    } catch (err) {
      writeErr(`[hoai] could not start expect: ${err?.message ?? err}\n`)
      resolve(1)
      return
    }
    onSpawn?.(child)
    child.on('error', (err) => {
      writeErr(`[hoai] expect error: ${err?.message ?? err}\n`)
      resolve(1)
    })
    child.on('exit', (code, signal) => resolve(exitCodeForChild(code, signal)))
  })
}

/** Run a sibling bin/ script under this same node, forwarding the exit code.
 *  `cwd` is set only when given (hoai setup's agent folder); otherwise the
 *  child inherits this process's folder, exactly as before. */
function runSiblingScript(scriptPath, args, spawnImpl = spawn, { cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawnImpl(process.execPath, [scriptPath, ...args], {
      stdio: 'inherit',
      shell: false,
      ...(cwd ? { cwd } : {}),
    })
    child.on('error', (err) => {
      console.error(`[hoai] could not start ${scriptPath}: ${err?.message ?? err}`)
      resolve(1)
    })
    child.on('exit', (code, signal) => resolve(exitCodeForChild(code, signal)))
  })
}

// -- Usage --------------------------------------------------------------------

export const USAGE = `hoai: the one command for a HOAI Claude Code agent folder

Usage:
  hoai                 start this folder's agent with the correct channel flag.
                       On a first run it starts a new conversation; after that
                       it brings the agent back with its own history.
  hoai -c              exactly the same as a bare hoai. So are --continue and
                       --resume: they are spellings people type, not different
                       modes, and none of them is passed on to claude.
  hoai --new           start a brand new conversation for this agent instead of
                       carrying on the old one. Nothing is deleted.
  hoai --force         launch straight away, without waiting for another claude
                       that looks like it is already running in this folder.
                       Use it when you know that other process is not this
                       agent. Can be combined: hoai --new --force.
  hoai --keep-alive    keep this agent running: when claude exits, start it
                       again on the same conversation, waiting 5 s at first
                       and up to 60 s when it keeps exiting (the Windows
                       logon task runs this).
  hoai doctor [...]    diagnose this host's HOAI agent setup
  hoai setup <CODE>    first run: add the marketplace, install HOAI, put the
                       hoai command on your PATH, then pair (this is the line
                       the app hands you; it works the same in bash, zsh and
                       Windows PowerShell). Started from your home folder,
                       where a new terminal opens, it first makes the agent a
                       folder of its own, ~/hoai-agents/<name>, pairs inside
                       it and prints the line that starts the agent there.
                       <name> is --agent-name <name> as a folder name, else
                       agent-<id> from --assistant-id, else my-agent; a folder
                       pinned to another agent is left alone (-2, -3, ...)
  hoai pair <CODE>     pair this folder with a one time code from the HOAI app
  hoai <CODE>          shorthand for hoai pair <CODE> (BGOS-... / OC-... codes)
  hoai install-cli     put the hoai command on your PATH (or repair it)
  hoai logs            show the last 60 lines of this agent's daemon log
  hoai vault-host      set this machine up as the agent's vault host: register
                       its host key and show the fingerprint here, in this
                       terminal only, for the owner to compare and pin in HOAI
  hoai help            show this help

To restart the agent by hand: type /exit, then run hoai from the same folder.
There is no long claude command line to remember, and no channel flag to get
wrong: hoai works out the right one for this FOLDER every time it starts. If
the folder has an .mcp.json declaring a HOAI server, that is the channel it
launches; otherwise it goes by how the plugin itself was installed.

Run hoai from the agent's own folder: pairing bakes a ${FOLDER_PIN_FILE} pin
there, and a bare hoai launch self-resolves that identity with no env vars.
`

// -- main ---------------------------------------------------------------------

/** The real directory this script lives in (symlink shims resolved). */
function defaultScriptDir() {
  const self = fileURLToPath(import.meta.url)
  let resolved = self
  try {
    resolved = realpathSync(self)
  } catch {
    resolved = self
  }
  return dirname(resolved)
}

/**
 * @param {string[]} [argv]
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   cwd?: string,
 *   platform?: string,
 *   scriptDir?: string,
 *   readFile?: (path: string) => string | null,
 *   listDir?: (path: string) => string[],
 *   spawnImpl?: typeof spawn,
 *   runSetupImpl?: typeof runSetup,
 *   print?: (line: string) => void,
 *   pollMs?: number,
 *   listProcesses?: () => Array<{ pid: number, uid?: number | null, comm: string, cwd: string | null }>,
 *   sleep?: (ms: number) => Promise<void>,
 *   incumbentTimeoutMs?: number,
 *   now?: () => number,
 *   healthyMs?: number,
 *   setTimer?: (fn: () => void, ms: number) => unknown,
 *   clearTimer?: (handle: unknown) => void,
 *   pidAlive?: (pid: number) => boolean,
 *   pidProcess?: (pid: number) => { command: string | null, startedAtMs: number | null } | null,
 *   signals?: { once: (name: string, fn: () => void) => unknown, removeListener: (name: string, fn: () => void) => unknown },
 * }} [opts]
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2), opts = {}) {
  const env = opts.env ?? process.env
  const home = opts.home ?? homedir()
  const platform = opts.platform ?? process.platform
  const cwd = opts.cwd ?? process.cwd()
  const scriptDir = opts.scriptDir ?? defaultScriptDir()
  const readFile = opts.readFile ?? defaultReadText
  const listDir = opts.listDir ?? defaultListDir
  const spawnImpl = opts.spawnImpl ?? spawn

  const { action, rest, fresh, force, keepAlive = false } = resolveHoaiAction(argv)

  if (action === 'help') {
    if (rest.length > 0 && !/^(help|-h|--help)$/i.test(rest[0] ?? '')) {
      console.error(`[hoai] unknown command: ${rest[0]}`)
    }
    process.stdout.write(USAGE)
    return 0
  }

  if (action === 'doctor') {
    // The doctor is a sibling bin/ tool; when this checkout predates it, node
    // reports the missing file on its own, which is the honest answer.
    return runSiblingScript(joinDir(scriptDir, 'bgos-doctor.mjs'), rest, spawnImpl)
  }

  if (action === 'pair') {
    return runSiblingScript(joinDir(scriptDir, 'bgos-pair.mjs'), rest, spawnImpl)
  }

  if (action === 'vault-host') {
    // Inherits this terminal: the host fingerprint is shown only on a TTY.
    return runSiblingScript(joinDir(scriptDir, 'hoai-vault-host.mjs'), rest, spawnImpl)
  }

  if (action === 'setup') {
    const parsed = parseSetupArgs(rest)
    if (!parsed.ok) {
      console.error(`[hoai] ${parsed.reason}`)
      return EXIT_SETUP_NO_CODE
    }
    // Injectable so a test can check what setup is handed without running it.
    const setup = opts.runSetupImpl ?? runSetup
    return setup(parsed.pairArgs, { platform, env, home, cwd, agentName: parsed.agentName, scriptDir, spawnImpl })
  }

  if (action === 'install-cli') {
    // --force is the deliberate ask. Without it this command never replaces a
    // shim another install owns; with it, the owner has said so out loud.
    const force = rest.some((token) => String(token ?? '').trim().toLowerCase() === '--force')
    // Injected like every other effect in this file, so the --force wiring is
    // testable without writing to a real home.
    const installCli = opts.installCliImpl ?? installHoaiCli
    const outcome = await installCli({ platform, env, home, scriptDir, force })
    return outcome.ok ? 0 : 1
  }

  if (action === 'logs') {
    const id = logsAssistantId({ cwd, env, readFile })
    const path = hoaiLogPath({ env, home, assistantId: id })
    const text = readFile(path)
    if (text == null) {
      console.log(`[hoai] no log file yet. It would be at: ${path}`)
      console.log('[hoai] (a non-empty BGOS_LOG_FILE overrides that location)')
      return 0
    }
    const lines = lastLines(text, 60)
    console.log(`[hoai] last ${lines.length} line(s) of ${path}:`)
    for (const line of lines) console.log(line)
    return 0
  }

  // run
  const plan = buildRunPlan({ cwd, env, home, readFile, listDir, scriptDir })
  if (!plan.ok) {
    console.error(`[hoai] ${plan.reason}`)
    // Unattended, a refusal is an OUTCOME a supervisor must be able to count
    // and an owner to read later: no channel (named code 4), or a folder that
    // needs a person to say which agent it is (6). The line goes to the
    // service agent's launch-status, the one `hoai-agent status` shows.
    if (isSupervisedLaunch(env) || keepAlive) {
      const statusId = supervisedServiceId(env) || superviseAssistantId({ cwd, env, home, readFile, listDir })
      if (statusId) {
        ;(opts.writeFile ?? defaultWriteFile)(
          joinDir(joinDir(agentDir(home), statusId), LAUNCH_STATUS_FILE_NAME),
          `${launchStatusLine({ outcome: plan.code, fields: { detail: plan.reason } })}\n`,
        )
      }
      return plan.code === 'channel-unresolved' ? EXIT_CHANNEL_UNRESOLVED : EXIT_UNATTENDED_NEEDS_PERSON
    }
    return 1
  }
  console.log(plan.note)
  // The plan's environment and its hook entries are part of the launch, not
  // decoration: applied here, before claude is spawned, so the child inherits
  // the task tools flag and the session finds its forwarder registered.
  const applyEnv = { ...(plan.env ?? {}) }
  for (const [key, value] of Object.entries(applyEnv)) {
    if (!env[key]) env[key] = value
  }
  // The attach scope is the one entry an inherited value must NOT win: it says
  // which agent THIS launch is for (lib/attach-scope.mjs).
  applyAttachScope(env, plan.attachScope, plan.attachScopeDir)
  // Recheck the selected profile just before every child reads its settings.
  // Marketplace launches may retire stale clone entries but never add any.
  const prepareHooks = (method, relaunch) => {
    try {
      const configDir = claudeConfigDir({ env, home })
      if (method === 'marketplace') {
        retireCloneHooks({ settingsPath: joinDir(joinDir(cwd, '.claude'), 'settings.local.json'), configDir })
        return
      }
      const hooks = relaunch ? hookRegistrationFor({
        cwd, method,
        scriptDir: hookScriptDirFor({
          cwd, scriptDir, readFile, exists: existsSync,
          serverName: resolveChannelSpec({ cwd, env, home, readFile, scriptDir }).serverName,
        }),
      }) : plan.hooks
      const register = opts.registerHooks ?? ensureHookEntries
      if (hooks) register({ ...hooks, configDir })
    } catch (err) {
      console.error(`[hoai] could not register the activity hooks: ${err?.message ?? err}`)
    }
  }
  // Pre-seed Claude Code's one-time prompts for THIS launch folder, on EVERY
  // launch, immediately before claude is spawned.
  //
  // WHY HERE and not only where an agent is created. preseedClaudeTrust had
  // exactly one production caller, the watcher's create-agent job
  // (lib/watcher-core.mjs). A hand-typed `hoai` seeded nothing, and a
  // hand-typed `hoai` is the line bgos-pair tells every user to run, so the
  // ordinary first install reached the trust dialog with nothing seeded and
  // stopped there with no error anywhere. Doing it on every launch rather than
  // once also REPAIRS agents paired by older versions, which is the half that
  // reaches machines already out there.
  //
  // Best effort by design: the seed is an unattended-launch convenience, and a
  // settings file we could not write must never be the reason a launch the user
  // asked for does not happen. The worst case without it is the prompt the user
  // is sitting in front of anyway.
  const preseed = opts.preseedTrust ?? preseedClaudeTrust
  try {
    preseed({ configDir: claudeConfigDir({ env, home }), cwd, env, home })
  } catch (err) {
    console.error(`[hoai] could not pre-seed the one-time prompts: ${err?.message ?? err}`)
  }
  if (fresh) {
    console.log(
      '[hoai] --new: starting a brand new conversation for this agent. The previous ' +
        'one stays on disk; it is simply not the one being resumed from now on.',
    )
  }
  // --keep-alive is stopped from outside (the logon task ending, the console
  // closing) by a signal. Turned into the loop's stop request, so the live
  // claude is ended and NOT relaunched; without it the loop would read the
  // signal-killed claude as one more exit to recover from.
  //
  // A supervised launch (run.sh) is stopped by a signal on EVERY stop too:
  // run.sh's on_stop kills the agent's tmux server, which hangs hoai up
  // (SIGHUP); without tmux it TERMs hoai's process group; systemd and launchd
  // TERM it at shutdown. Dying on the default action skipped superviseClaude's
  // finally, so supervisor.json outlived every stop, and after a reboot its
  // pid could be any live process: the agent refused to start behind it.
  // Handled here, the loop ends the session and the finally removes the file.
  // The handlers go with the launch (an injected emitter stands in for
  // `process` in tests).
  let signal = opts.signal ?? null
  let unwireStop = () => {}
  if ((keepAlive || isSupervisedLaunch(env)) && !signal) {
    const signals = opts.signals ?? process
    const controller = new AbortController()
    const stop = () => controller.abort()
    signals.once('SIGTERM', stop)
    signals.once('SIGHUP', stop)
    unwireStop = () => {
      signals.removeListener('SIGTERM', stop)
      signals.removeListener('SIGHUP', stop)
    }
    signal = controller.signal
  }
  try {
    return await superviseClaude(plan.args, {
      prepareHooks,
      platform,
      env,
      home,
      cwd,
      scriptDir,
      readFile,
      listDir,
      spawnImpl,
      freshSession: fresh,
      force,
      keepAlive,
      signal,
      stdinIsTTY: opts.stdinIsTTY,
      print: opts.print,
      pollMs: opts.pollMs,
      pidAlive: opts.pidAlive,
      pidProcess: opts.pidProcess,
      listProcesses: opts.listProcesses,
      sleep: opts.sleep,
      incumbentTimeoutMs: opts.incumbentTimeoutMs,
      now: opts.now,
      healthyMs: opts.healthyMs,
      setTimer: opts.setTimer,
      clearTimer: opts.clearTimer,
      hasExpect: opts.hasExpect,
      expectExists: opts.expectExists,
      idleRollback: opts.idleRollback,
      connectCacheFs: opts.connectCacheFs,
    })
  } finally {
    unwireStop()
  }
}

/**
 * True when this file is the process entry point. Compares REAL paths on both
 * sides so a symlinked bin (npm/npx puts a shim in node_modules/.bin, and paths
 * under /tmp resolve through /private/tmp on macOS) still runs main(); a plain
 * href compare would fail those and silently do nothing.
 */
export function isRunAsMain(argv1 = process.argv[1], moduleUrl = import.meta.url) {
  if (typeof argv1 !== 'string') return false
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(argv1)
  } catch {
    return moduleUrl === pathToFileURL(argv1).href
  }
}

if (isRunAsMain()) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((err) => {
      console.error(`[hoai] fatal: ${err?.message ?? err}`)
      process.exitCode = 1
    })
}
