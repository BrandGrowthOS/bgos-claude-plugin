/**
 * watcher-keepalive: the watcher's keep-alive sweep (design section 5) implements
 * the computer's startup switch locally.
 *
 * Once a minute, right after the heartbeat. It ACTS only while the computer's
 * switch is ON, and only on the agents the backend cleared; it LOOKS at every
 * agent, switch on or off (the "every agent" paragraph below):
 *
 *   consent   GET /integrations/watchers/keep-alive (pairing auth) answers
 *             {enabled, enabledAt, assistantIds}. Cached in
 *             ~/.bgos-agent/watcher/keepalive.json; a failure (a 404 before the
 *             backend ships included) uses the cache: for 15 min it may start a
 *             stopped agent, for 1 h it may restart one that runs, and after that the
 *             sweep holds and says so once in its log. A 401 or 403 (this watcher's
 *             pairing revoked) is OFF at once, and the cache is overwritten OFF: a
 *             refusal is an answer, not an outage. Only cleared ids are touched (the G3 fix: the backend
 *             marks an agent always-on BEFORE the watcher supervises it, so its
 *             own daemon never removes the new supervisor).
 *   per agent, in ascending id order (lib/keepalive-plan.mjs decides, this runs):
 *     1 supervise  `none` + a known folder: install the product supervisor from
 *                  the CURRENT plugin root (`bash <root>/bin/bgos-agent install
 *                  --assistant <id> --dir <cwd> --always-on --no-clone`, or the
 *                  Windows agent task), only when that root carries it (a v2
 *                  bgos-agent; a hoai-core with --keep-alive on win32), else
 *                  supervisor_v2_unavailable. An agent running by hand is not touched:
 *                  run.sh's singleton wait takes over when it ends (D4). No
 *                  folder: needs_first_launch. A failed install: retried hourly.
 *     2 pending    upgrade_pending (canonical generation 1 supervisor) or
 *                  update_pending (a fresh daemon's pendingRestartVersion, the
 *                  daemon reading its own config dir; legacy: claude started
 *                  before the install landed).
 *     3 safe       the design 6 table from agent-state.json, the process tree
 *                  (lib/process-tree.mjs) and the activity mtimes. Unsafe:
 *                  waiting_idle with the reason, and NEVER a kill (finding 9).
 *                  On Linux a service restart or an upgrade's reinstall also
 *                  needs the unit's cgroup clear of anything outside the
 *                  supervisor and claude (systemd kills the whole group, F5);
 *                  the service's own live hoai then takes the marker instead.
 *                  Safe: restart through the strongest authority
 *                  (lib/agent-restart.mjs: marker, keepalive, service, recipe) or
 *                  reinstall for an upgrade, then verify with the boot hello
 *                  probe (lib/agent-verify.mjs). An update for a plain hand-run
 *                  claude the canonical supervisor waits behind (run.sh's
 *                  fresh waiting-for-incumbent) is waiting_idle manual_session,
 *                  no attempt: it lands when that session ends (D4).
 *     4 channel  nothing pending and a claude of the agent running: is its CHANNEL live too
 *                  (deafwatch, keepalive-plan decideChannelDeaf)? Past a 5 min start grace with
 *                  no fresh beacon (no live daemon, or a silent one) it is deaf: restarted
 *                  through the same gates as an update, and while it stays deaf the row is
 *                  `failed no-channel-heartbeat: ...` naming any plugin file the channel needs
 *                  that is gone (missingChannelFiles; the full list rides the record).
 *   every agent  the look of step 4 is also given to every agent the inventory lists that is NOT
 *                cleared, with the switch on or off: the same guards, and no act at
 *                all. Confirmed deaf it gets one log line and is reported `failed no-channel-heartbeat:
 *                ... (not_cleared)`, apart from the cleared entries (`watched` in the report, in the
 *                state file and in the heartbeat), so nothing that acts on the cleared list, and no
 *                screen that draws it, ever reaches it. One more guard than a cleared agent gets: a
 *                claude that only NAMES the agent's folder on its command line is not taken for the
 *                agent's. With the switch off this costs the inventory read and, while some agent has
 *                no fresh beacon, one process listing a sweep.
 *   win32     a dead launcher with a live session (a live daemon: a fresh state
 *             or a held pairing lock) is never started beside it, by an install,
 *             a task start or an update: waiting_idle session_without_launcher
 *             (F4, the Windows twin of D4; hoai-core has no incumbent wait there).
 *             A task start or an update also waits for a claude of the agent the
 *             process table lists (its pin or folder on the command line, or
 *             still under its last daemon). With none, a crashed agent's task is
 *             started in the SAME sweep (board row 69337efa): only a table that
 *             cannot be read, or a daemon of record still alive with no claude
 *             visible above it, keeps the 30 min quiet window, reported as
 *             waiting_idle quiet_window with restartAt.
 *   gates     one restart per sweep (a task start is one), one per agent per 30
 *             min, 3 attempts per target then `failed`, one install per sweep;
 *             the same limits for a Windows task start (per launcher death
 *             episode, which ends once the launcher has stayed alive 10 min). A
 *             start a gate holds is waiting_idle with its reason and restartAt.
 *   state     ~/.bgos-agent/watcher/keepalive-state.json, and the per agent
 *             entries the next heartbeat carries (env.watcherHealth.keepAlive).
 *             Checkpoint intent before an act. Charge an installer at dispatch
 *             so a watcher killed during the command keeps the attempt (F8).
 *   online    ctx.keepOnline between agents, through verify, and every 20 s of a
 *             long command: the watcher loop's heartbeat and job pickup (F8).
 *
 * Every effect is injected (fs, exec, execSync, spawnDetached, kill, clock,
 * the backend fetch). Never throws: one agent's failure is that agent's
 * `failed` row, never the sweep's. Plain JavaScript, node >= 18, import-safe.
 */

import { realpathSync } from 'node:fs'
import { KEEPALIVE_STATE_FILE_NAME, rememberSweepHealth, swapHealthField } from './watcher-health.mjs'
import { engineSwapEnabled, journalReason, lockEngineSwap, lockWait, readEngineJournal, withClaudeStart } from './engine-swap-files.mjs'
import { pathToFileURL } from 'node:url'

import { claudeConfigDir, installedPluginsPath, isUnderPluginsDir } from '../bin/bgos-install-method.mjs'
import { defaultExecSync } from './service-supervision.mjs'
import { BEACON_HEARTBEAT_FILE_NAME, LAUNCH_RECIPE_FILE_NAME, RESTART_MARKER_FILE_NAME, agentDir, agentStateDir, joinDir, listAgents, parseLaunchRecipe, pluginStateRoot, verifyKeepaliveMarker } from './agent-inventory.mjs'
import { RESTART_EXEC_TIMEOUT_MS, agentTmuxSockets, envForRecipe, isOwnServiceProcess, launcherIsServiceChild, liveAgentDaemonPid, restartAgent, restartTierFor } from './agent-restart.mjs'
import { serviceNotesFrom, serviceRefusalFrom } from './agent-service.mjs'
import { agentTaskSpec, installAgentTask } from './agent-task-win32.mjs'
import { CLAUDE_STAMP_FILE_NAME, decideClaudesAccounted, parseClaudeStamp } from './claude-stamp.mjs'
import { verifyAgent } from './agent-verify.mjs'
import {
  AGENT_STATE_FILE_NAME,
  CHANNEL_DEAF_OUTCOME,
  CHANNEL_DEAF_TARGET,
  CHANNEL_START_GRACE_MS,
  CONSENT_UNKNOWN_HOLD,
  LAUNCH_STATUS_FILE_NAME,
  LEGACY_QUIET_WINDOW_MS,
  NOT_CLEARED_HOLD,
  QUIET_WINDOW_MS,
  REPORT_STRING_MAX,
  TURN_SIGNAL_HOOKS,
  advanceAgentRecord,
  advanceLauncherEpisode,
  buildKeepAliveCache,
  cachedListHold,
  channelDeafDetail,
  channelFilesOf,
  decideChannelDeaf,
  decideDeafConfirmed,
  decideDeafExplained,
  CHANNEL_DEAF_EPISODE_CLEAR_MS,
  CHANNEL_DEAF_CONFIRM_MS,
  CLAUDE_LOGIN_EXPIRED_OUTCOME,
  decideInstallGate,
  decideKeepAliveConsent,
  decideFreshStart,
  decideHeldFailure,
  decideManualSession,
  decidePendingRestart,
  decideRestartBudget,
  decideRestartGate,
  decideSafeMoment,
  decideSupervise,
  decideTaskStart,
  decideTaskStartGate,
  decideWatchedDeaf,
  isAgentStateFresh,
  isConsentRefusal,
  keepAliveHoldLine,
  parseAgentState,
  parseInstalledPluginRecord,
  parseKeepAliveCache,
  parseKeepAliveResponse,
  parseLaunchStatusOutcome,
  parsePairingLock,
  reportEntry,
  taskStartWait,
  SUPERVISOR_GENERATION_CURRENT,
} from './keepalive-plan.mjs'
import {
  PROCESS_LIST_TIMEOUT_MS,
  claudeCandidates,
  descendantsOf,
  findAgentClaudePids,
  findClaudePidsByCwd,
  listProcesses,
  nearestClaudeAncestor,
  parseCgroupProcs,
  parseSystemctlShow,
  readProcessCwds,
  strayCgroupMembers,
} from './process-tree.mjs'
import { refreshRunSh } from './run-sh-refresh.mjs'
import { findTool } from './agent-windows.mjs'
import { MARKER_PENDING_MS, isBackgroundJobCommand } from './keepalive-plan.mjs'
import { STOPPED_JOBS_FILE_NAME, UPDATE_DEADLINE_REASON, buildStoppedJobs, deadlineAtMs, decideDeadlineMoment, pendingSinceMs } from './update-deadline.mjs'
import { IDLE_UPDATE_DIR_NAME, IDLE_UPDATE_FILE_NAME, abandonComputerRestart, claimComputerRestart, decideComputerRestart, noteComputerRestartSilent } from './idle-update.mjs'
import { joinRel, readPluginVersion, watcherHome } from './watcher-bundle.mjs'

export const KEEPALIVE_CACHE_FILE_NAME = 'keepalive.json'
export { KEEPALIVE_STATE_FILE_NAME }
export const KEEPALIVE_STATE_SCHEMA_VERSION = 1
/** bgos-agent install runs `bun install`; ten minutes is generous, not unbounded. */
export const INSTALL_TIMEOUT_MS = 10 * 60_000
/** The backend bounds the heartbeat list (design 8). */
export const REPORT_MAX_AGENTS = 64
export const KEEPALIVE_ENDPOINT = 'integrations/watchers/keep-alive'
/** While one command runs long (an install), the sweep touches the backend this
 *  often (ctx.keepOnline), well inside its 3 min online and 60 s ack windows. */
export const KEEP_ONLINE_TICK_MS = 20_000
/** How long a failed read back (or rename) of an agent's Windows task waits before it is tried again (board row d6198bb6). */
export const TASK_CHECK_RETRY_MS = 60 * 60_000

export function keepAliveCachePath(home) {
  return joinDir(watcherHome(home), KEEPALIVE_CACHE_FILE_NAME)
}

export function keepAliveStatePath(home) {
  return joinDir(watcherHome(home), KEEPALIVE_STATE_FILE_NAME)
}

// -- Small helpers ---------------------------------------------------------------------

function firstLine(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0) ?? ''
}

function msOf(value) {
  if (typeof value !== 'string' || !value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/** The newest of some ISO stamps, or null when none is one. */
function newestMs(...values) {
  const stamps = values.map(msOf).filter((ms) => ms !== null)
  return stamps.length > 0 ? Math.max(...stamps) : null
}

/** An update or an upgrade: what a deadline restart is (as against a recovery). */
function isUpdateKind(kind) {
  return kind === 'update_pending' || kind === 'upgrade_pending'
}

function iso(ms) {
  return new Date(ms).toISOString()
}

/** The record without its run of deaf looks (deafwatch review F1): kept only while every sweep sees the channel deaf. */
function withoutDeafLook(record) {
  if (!record || typeof record !== 'object') return record
  const { deafSince: _since, deafSeenAt: _seen, ...rest } = record
  return rest
}

/**
 * A record's run of deaf looks alone, or null. It is all that crosses between the cleared agents and the
 * watched ones, so an agent the owner starts or stops keeping running is not made to
 * confirm the same deaf channel twice.
 */
function deafLookOf(record) {
  if (!record || typeof record !== 'object') return null
  if (typeof record.deafSince !== 'string' || typeof record.deafSeenAt !== 'string') return null
  return { deafSince: record.deafSince, deafSeenAt: record.deafSeenAt }
}

/**
 * The one watcher.log line of a deaf agent the sweep only watches: what it saw, and why nothing was
 * restarted. With the keep-alive list unreadable (`listKnown` false) it does not claim the agent is not
 * kept running: it says the list could not be read.
 */
function watchedDeafLine(id, channel, listKnown) {
  const beacon = channel.verdict.beaconAgeMs === null ? 'never beaconed' : `last beacon ${Math.round(channel.verdict.beaconAgeMs / 60_000)} min ago`
  const files = channel.missing?.length ? `; plugin files missing at the plugin root: ${channel.missing.join(', ')}` : ''
  const why = listKnown ? 'this agent is not kept running' : 'the keep-alive list could not be read'
  return `keep-alive ${id}: claude up ${Math.round(channel.verdict.upMs / 60_000)} min with no live channel (${channel.verdict.reason}, ${beacon}); not restarted, ${why}${files}`
}

function noop() {}

/**
 * PATH with the directories of these node binaries first (absolute posix paths
 * only, each once, in order), the rest of PATH after them unchanged.
 * @param {string | undefined} pathVar
 * @param {Array<string | null | undefined>} nodes
 */
export function pathWithNodeDirs(pathVar, nodes) {
  const rest = String(pathVar ?? '').split(':').filter((d) => d.length > 0)
  const first = []
  for (const node of nodes) {
    const value = String(node ?? '').trim()
    if (!value.startsWith('/') || value.includes(':')) continue
    const dir = value.replace(/\/[^/]*$/, '') || '/'
    if (!first.includes(dir)) first.push(dir)
  }
  return [...first, ...rest.filter((d) => !first.includes(d))].join(':')
}

/** The physical path of a folder (symlinks resolved, the on-disk letter case),
 *  which is how lsof and /proc report a process's cwd. */
function defaultRealpath(path) {
  return realpathSync.native(path)
}

/** Claude Code's project dir munge (mirror of bin/hoai-core.mjs mungeSessionCwd). */
export function mungeCwd(cwd) {
  return String(cwd ?? '').replace(/[^a-zA-Z0-9]/g, '-')
}

/** Where a session's transcript lives (mirror of bin/hoai-core.mjs sessionTranscriptPath). */
export function transcriptPathFor({ configDir, cwd, sessionId }) {
  return joinDir(joinDir(joinDir(configDir, 'projects'), mungeCwd(cwd)), `${sessionId}.jsonl`)
}

/** The hook spool of a session (mirror of bin/hoai-hook.mjs spoolPath for a UUID id). */
export function hookSpoolPathFor({ env, home, sessionId }) {
  return joinDir(joinDir(joinDir(pluginStateRoot({ env, home }), 'hooks'), sessionId), 'events.jsonl')
}

/**
 * The agent's channel beacon (lib/pairing-lock.ts BEACON_HEARTBEAT_FILE): beside its live marker,
 * in the plugin state dir the daemon writes channel-live.json to. One place, so the sweep and the
 * check up read the same file.
 * @param {{ liveMarkerPath?: string | null, pluginStateDir?: string | null }} row
 */
export function beaconPathFor(row) {
  const dir = String(row?.liveMarkerPath ?? '').replace(/[\\/][^\\/]*$/, '') || String(row?.pluginStateDir ?? '')
  return joinDir(dir, BEACON_HEARTBEAT_FILE_NAME)
}

/** The pending kind of a deaf channel's restart, inside the sweep only: every record it writes is `failed` or `restarted`. */
const CHANNEL_DEAF_KIND = 'channel_deaf'

/** At most this many missing file names ride the record (the heartbeat's reason names fewer). */
export const MISSING_FILES_MAX = 16

/**
 * The files the agent's channel needs that are NOT at its plugin root, root relative (an antivirus
 * that removed bin/bgos-launch.mjs left the bgos MCP server dying with MODULE_NOT_FOUND, deafwatch).
 * The list is the plugin manifest's own MCP server entries plus the core files (keepalive-plan
 * channelFilesOf). null when the root is unknown: nothing can be said about it.
 * @param {{ pluginRoot: string | null | undefined, fs: { readFile: (p: string) => string | null, stat?: (p: string) => unknown, exists?: (p: string) => boolean } }} p
 * @returns {string[] | null}
 */
export function missingChannelFiles({ pluginRoot, fs }) {
  const root = String(pluginRoot ?? '').trim()
  if (!root) return null
  const present = (rel) => {
    const path = joinRel(root, rel)
    try {
      if (typeof fs.exists === 'function') return fs.exists(path) === true
      return fs.stat?.(path) != null
    } catch {
      // Unreadable is not missing: only a file proven absent is named.
      return true
    }
  }
  let manifest = null
  try {
    manifest = fs.readFile(joinRel(root, '.claude-plugin/plugin.json'))
  } catch {
    manifest = null
  }
  return channelFilesOf(manifest).filter((rel) => !present(rel)).slice(0, MISSING_FILES_MAX)
}

/** The text only a v2 bin/bgos-agent carries: it stamps <statedir>/supervisor-generation. */
export const SUPERVISOR_V2_MARKER = 'supervisor-generation'

/**
 * Is the bgos-agent at this plugin root the v2 product supervisor (hoai in tmux,
 * resuming the pinned session)? A v1 script installs run.expect, which starts a
 * FRESH session on every restart (finding 7) and has no tmux, so no remote
 * compact (finding 8): installing or reinstalling with it would make the very
 * restart this sweep exists for lose the conversation. The watcher bundle and
 * bgos-agent ship in one release, so this only bites a mismatched install.
 */
export function supervisorV2At(pluginRoot, fs) {
  if (!pluginRoot) return false
  return String(fs.readFile(joinRel(pluginRoot, 'bin/bgos-agent')) ?? '').includes(SUPERVISOR_V2_MARKER)
}

/** The text only a hoai-core that understands --keep-alive carries (its
 *  RUN_KEEP_ALIVE_FLAGS); an older one never mentions the flag at all. */
export const KEEP_ALIVE_LAUNCHER_MARKER = '--keep-alive'

/**
 * Is the hoai-core at this plugin root one the Windows agent task can run?
 * The task's vbs starts `hoai-core.mjs --keep-alive`; an older hoai-core has no
 * such flag, so it would launch claude once and return (no relaunch, no pinned
 * resume after a crash), and the task would read as supervision that is not
 * there. The win32 twin of supervisorV2At, checked before any task is
 * registered, started, or repointed at this root.
 */
export function keepAliveLauncherAt(pluginRoot, fs) {
  if (!pluginRoot) return false
  return String(fs.readFile(joinRel(pluginRoot, 'bin/hoai-core.mjs')) ?? '').includes(KEEP_ALIVE_LAUNCHER_MARKER)
}

/** The product supervisor this platform installs is available at this root. */
function productSupervisorAt(platform, pluginRoot, fs) {
  return platform === 'win32' ? keepAliveLauncherAt(pluginRoot, fs) : supervisorV2At(pluginRoot, fs)
}

/** The supervise / upgrade command: bin/bgos-agent from the CURRENT plugin root. */
export function supervisorInstallCommand({ pluginRoot, assistantId, cwd }) {
  return {
    file: 'bash',
    args: [joinRel(pluginRoot, 'bin/bgos-agent'), 'install', '--assistant', String(assistantId), '--dir', String(cwd), '--always-on', '--no-clone'],
  }
}

/**
 * Install this platform's product supervisor for one agent from a known plugin
 * root, shared by the sweep (a cleared agent with none) and create_agent (a new
 * agent on a computer that keeps its agents running, board row d133ddb2):
 *   win32   the agent task "HOAI Agent <id> home-<hid>" (lib/agent-task-win32.mjs), its
 *           launcher hidden; started now only when `start` (the caller knows
 *           whether the agent may already run: never a second session).
 *   posix   bash <root>/bin/bgos-agent install --always-on, which starts the
 *           service itself (hoai inside tmux on the agent's own socket).
 * `run` wraps the long posix command (the sweep keeps the watcher online
 * through it). Never throws.
 * @param {{ platform: string, assistantId: string, cwd: string, pluginRoot: string | null, home: string,
 *   env: Record<string, string | undefined>, fs: import('./watcher-bundle.mjs').WatcherFs,
 *   exec: import('./watcher-bundle.mjs').Exec, nodePath: string, recipe?: Record<string, any> | null,
 *   start?: boolean, startLease?: { dir: string } | null, dispatchInstallCommand?: (dispatch: () => Promise<any>, verify: () => void) => Promise<any>,
 *   run?: (work: Promise<any>) => Promise<any> }} params
 * @returns {Promise<{ ok: boolean, message: string }>}
 */
export async function installProductSupervisor(params) {
  return withClaudeStart(params, agentStateDir(params.home, params.assistantId), async verify => {
    // Sweeps already hold a charged intent. A provisioning job takes the
    // same allowance under this lease before it can register the new agent.
    if (params.dispatchInstallCommand) return dispatchInstall(params, verify)
    if (!params.pluginRoot) return { ok: false, message: 'plugin_root_unknown' }
    const { home, fs, assistantId: id, now = Date.now } = params
    const stateBootstrap = params.stateBootstrap ?? { pending: !fs.exists(keepAliveStatePath(home)) }
    const read = () => readKeepAliveDocument(home, fs, stateBootstrap)
    const checkpoint = record => withKeepAliveStateLock(home, fs, async () => {
      verify()
      const doc = read(), agents = { ...doc.agents }
      if (record) agents[id] = record
      else delete agents[id]
      writeKeepAliveDocument(home, fs, { ...doc, schemaVersion: KEEPALIVE_STATE_SCHEMA_VERSION, agents },
        stateBootstrap, record?.reason === 'install_in_progress')
    })
    let prev
    try {
      prev = read().agents[id]
      const attempt = await chargedInstaller({ home, fs, id, prev, now, engine: 'claude-code', checkpoint },
        dispatchInstallCommand => dispatchInstall({ ...params, dispatchInstallCommand }, verify))
      if (!attempt.result) return { ok: false, message: attempt.gate.reason }
      await checkpoint(attempt.dispatched ? advanceAgentRecord(attempt.record, {
        state: attempt.result.ok ? 'installing' : 'failed', reason: attempt.result.ok ? 'installed' : attempt.record.lastInstallError,
      }, now()) : prev)
      return attempt.result
    } catch (error) { return { ok: false, message: error.message } }
  })
}

async function dispatchInstall({ platform, assistantId, cwd, pluginRoot, home, env, fs, exec: command, nodePath, recipe = null, startLease, dispatchInstallCommand, start = false, run = (work) => work }, verify) {
  const exec = async (...args) => {
    if (startLease?.verifySelection) await startLease.verifySelection()
    verify()
    const dispatch = () => command(...args)
    if (dispatchInstallCommand && (platform !== 'win32' || ['install', 'install-disabled'].includes(args[1].at(-1))))
      return dispatchInstallCommand(dispatch, verify)
    return dispatch()
  }
  if (!pluginRoot) return { ok: false, message: 'plugin_root_unknown' }
  if (platform === 'win32') {
    let spec
    try {
      spec = agentTaskSpec({ assistantId, home, nodePath, pluginRoot, cwd })
    } catch (err) {
      return { ok: false, message: String(err?.message ?? err) }
    }
    // Bounded and kept online like the posix install: up to six commands (two read-backs, the
    // registration, the old name's retire, then a start or the rollback's unregister and read-back),
    // each one limited.
    return run(installAgentTask(spec, { exec, fs, start, timeoutMs: RESTART_EXEC_TIMEOUT_MS }))
  }
  const cmd = supervisorInstallCommand({ pluginRoot, assistantId, cwd })
  // bgos-agent bakes the node it finds on PATH into run.sh. The watcher's
  // service PATH is a fixed list on a watcher installed before it carried its
  // tool dirs, so an nvm, fnm, volta or asdf node was not found at all
  // (supervisor:node-not-found) or a distro's old /usr/bin/node was baked.
  // The node the agent itself last ran on (its launch recipe) goes first,
  // then the watcher's own node (supervisor F3).
  const baseEnv = recipe ? envForRecipe(env, recipe) : env
  const recipeNode = typeof recipe?.node === 'string' && fs.exists(recipe.node) ? recipe.node : null
  const installEnv = { ...baseEnv, PATH: pathWithNodeDirs(baseEnv.PATH, [recipeNode, nodePath]) }
  let res
  try {
    res = await run(exec(cmd.file, cmd.args, { cwd: home, env: installEnv, timeoutMs: INSTALL_TIMEOUT_MS }))
  } catch (err) {
    return { ok: false, message: `bgos-agent install failed: ${String(err?.message ?? err)}` }
  }
  // What bgos-agent left alone, renamed or removed (board row d6198bb6) rides out as notes for the
  // log, and a refusal (this HOME's service name recording another HOME) is the reason reported.
  const output = `${res?.stdout ?? ''}\n${res?.stderr ?? ''}`
  const notes = serviceNotesFrom(output)
  if (res?.code === 0) return { ok: true, message: 'installed', notes }
  const detail = serviceRefusalFrom(output) || firstLine(res?.stderr) || firstLine(res?.stdout) || String(res?.error ?? '') || 'no output'
  return { ok: false, message: `bgos-agent install rc ${res?.code ?? 'null'}${res?.timedOut ? ' (timed out)' : ''}: ${detail}`, notes }
}

// -- Persisted state ---------------------------------------------------------------------

const stateReadFailure = 'Could not read a valid keep-alive state document.'
/** The plugin folder last found without the engine move code, so the log says it once and not every minute. */
let moveCodeMissing = null
const recordMap = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * The file says how often each agent was started, never whether it may be. So a file that can be read but makes no
 * sense (empty, cut short by a power cut, another version's) counts for what is left of it, and the next write
 * replaces it. Refusing it kept every agent of the computer from being started, for good.
 */
function parseKeepAliveDocument(text) {
  let doc = null
  try { doc = JSON.parse(text) } catch { /* damaged */ }
  if (recordMap(doc?.agents) && (!('watched' in doc) || recordMap(doc.watched)) &&
      (doc.schemaVersion === undefined || doc.schemaVersion === KEEPALIVE_STATE_SCHEMA_VERSION)) return { doc, damaged: false }
  return { damaged: true, doc: { agents: recordMap(doc?.agents) ? doc.agents : {},
    ...(recordMap(doc?.watched) && { watched: doc.watched }) } }
}

/** Throws only for a file that is there and cannot be read at all: its records may be good, so nothing replaces it. */
export function readKeepAliveDocument(home, fs, stateBootstrap) {
  const path = keepAliveStatePath(home), text = fs.readFile(path)
  if (text === null) {
    if (fs.exists(path)) throw Error(stateReadFailure)
    return { agents: {} }
  }
  if (stateBootstrap) stateBootstrap.pending = false
  return parseKeepAliveDocument(text).doc
}

/**
 * A cold Helper gets one exclusive first publication, shared by jobs and sweeps. Every caller holds the state lock.
 * @returns {string | null} where the damaged file it replaced is kept, or null when there was none
 */
export function writeKeepAliveDocument(home, fs, doc, stateBootstrap, durable = false) {
  const path = keepAliveStatePath(home), before = fs.readFile(path)
  let kept = null
  if (before !== null && parseKeepAliveDocument(before).damaged) {
    kept = path + '.damaged'
    // Only for somebody who wants to look at it. A copy that fails must not keep the agents down.
    try { fs.copyFile(path, kept) } catch { /* the new file still goes in */ }
  }
  fs.writeFile(path, JSON.stringify(doc, null, 2) + '\n',
    { atomic: true, exclusive: stateBootstrap?.pending === true, durable })
  if (stateBootstrap) stateBootstrap.pending = false
  return kept
}

// The callback is synchronous. Never hold the shared lock while awaiting a service.
export async function withKeepAliveStateLock(home, fs, work, wait = true) {
  for (let i = 0; i < (wait ? 50 : 1); i++) {
    const release = await lockEngineSwap({ fs }, watcherHome(home))
    if (release) {
      try { return await work() } finally { await release() }
    }
    if (wait) await new Promise(done => setTimeout(done, 10))
  }
  throw Error('The keep-alive state writer is busy.')
}

// Enrollment and upgrades can both reach their first sweep without a document.
// Bootstrap at Helper startup. Exclusive creation cannot replace an existing file.
export async function initializeKeepAliveState(home, fs) {
  const path = keepAliveStatePath(home)
  if (!fs.exists(path)) await withKeepAliveStateLock(home, fs, () => {
    if (!fs.exists(path)) fs.writeFile(path, JSON.stringify({ schemaVersion: KEEPALIVE_STATE_SCHEMA_VERSION, agents: {} }) + '\n',
      { atomic: true, exclusive: true })
  })
}

function readStateFile(home, fs, onReadFailure = () => {}, read = () => readKeepAliveDocument(home, fs)) {
  let parsed = null
  try {
    parsed = read()
  } catch {
    onReadFailure()
  }
  // Only RECORDS ride on: a hand edited `"912": null` is valid JSON, and the
  // heartbeat read `null.state` at every watcher start, outside any try, so the
  // watcher crash looped for good (only a sweep rewrites this file, and no
  // sweep was ever reached). A junk record is dropped, the next sweep rebuilds it.
  const records = entries => Object.fromEntries(Object.entries(entries ?? {}).filter(([, record]) => recordMap(record)))
  // The agents the sweep only watches, apart from the cleared ones: `agents` is the
  // list whose ids the limit watch may press a key for. Junk is dropped the same way.
  return {
    enabled: parsed?.enabled === true,
    consentSource: typeof parsed?.consentSource === 'string' ? parsed.consentSource : null,
    agents: records(parsed?.agents),
    watched: records(parsed?.watched),
    ...swapHealthField(parsed?.engineSwaps),
  }
}

/**
 * The watched agents that have a finding, as heartbeat entries: ascending ids, at most REPORT_MAX_AGENTS.
 * A record with no state is a run of deaf looks not confirmed yet, and is not a report row.
 */
function watchedEntries(watched, now) {
  return Object.keys(watched)
    .filter((id) => /^\d+$/.test(id) && typeof watched[id]?.state === 'string')
    .sort((a, b) => Number(a) - Number(b))
    .slice(0, REPORT_MAX_AGENTS)
    .map((id) => reportEntry(id, watched[id], now))
}

/** `watched` rides a report only when there is a finding, so a report with none keeps the shape it always had. */
function watchedField(watched, now) {
  const entries = watchedEntries(watched, now)
  return entries.length > 0 ? { watched: entries } : {}
}

/**
 * The agents this sweep looked at and found not deaf (`keepAlive.looked`), ascending, at most
 * REPORT_MAX_AGENTS. A name here starts nothing alone: the Helper repairs an agent alone only when the
 * server's keep-alive list keeps it running, and a check up it starts alone holds any agent off this
 * computer's list. Never saved: only a look of this process names an agent.
 */
function lookedField(ids) {
  const sorted = [...new Set(ids)].sort((a, b) => Number(a) - Number(b)).slice(0, REPORT_MAX_AGENTS)
  return sorted.length > 0 ? { looked: sorted } : {}
}

/**
 * The heartbeat's keepAlive block from the persisted state: {enabled, agents},
 * ascending ids, at most 64 entries (design 8 bound); and `watched`, the deaf
 * agents the sweep only watches, when there are any. Read before the first sweep of a process: every
 * saved watched finding rides, whatever its age, until that sweep's report replaces it. Dropping an
 * old one would make a deaf agent nobody keeps running read as plain offline on the server for that
 * while, and an automatic check up could restart it. The price: an agent that came back meanwhile can
 * read as not kept running until the first look, and nothing is started for it.
 * @param {{ home: string, fs: import('./watcher-bundle.mjs').WatcherFs, now: number }} params
 */
export function readKeepAliveReport({ home, fs, now, stateBootstrap = undefined }) {
  let stateError
  const state = readStateFile(home, fs, () => {
    if (fs.exists(keepAliveStatePath(home))) stateError = stateReadFailure
  }, () => readKeepAliveDocument(home, fs, stateBootstrap))
  const ids = Object.keys(state.agents).filter((id) => /^\d+$/.test(id)).sort((a, b) => Number(a) - Number(b))
  return {
    enabled: state.enabled,
    ...(stateError && { stateError }),
    agents: ids.slice(0, REPORT_MAX_AGENTS).map((id) => reportEntry(id, state.agents[id], now)),
    ...watchedField(state.watched, now),
    ...(state.engineSwaps ? { engineSwaps: state.engineSwaps } : {}),
  }
}

// -- Consent -------------------------------------------------------------------------------

// All engine registrations spend the same per-engine allowance. The owner of
// the agent lease supplies its document writer, including for a cold first job.
async function chargedInstaller({ home, fs, id, prev, now, engine, installsThisSweep = 0,
  checkpoint, failedRead, onDispatch, onNonStart, hold = undefined, reason = String }, install) {
  const lastEngine = prev?.installEngine ?? 'claude-code'
  const budget = lastEngine === engine ? prev : prev?.installHistory?.[engine]
  const at = now()
  const gate = decideInstallGate({ now: at, lastInstallAtMs: msOf(budget?.lastInstallAt),
    lastInstallError: budget?.lastInstallError ?? null, installsThisSweep })
  if (!gate.allowed) return { gate }
  const held = hold?.()
  if (held) return { gate: { allowed: false, state: 'installing', reason: held } }
  const charge ={ lastInstallAt: iso(at), lastInstallError: null }
  if (engine !== 'claude-code' || prev?.installEngine) charge.installEngine = engine
  if (lastEngine !== engine && prev?.lastInstallAt) charge.installHistory = { ...prev.installHistory,
    [lastEngine]: { lastInstallAt: prev.lastInstallAt, lastInstallError: prev.lastInstallError ?? null } }
  await checkpoint(advanceAgentRecord({ ...prev, ...charge }, { state: 'installing', reason: 'install_in_progress' }, at))
  let dispatched = false
  try {
    const result = await install(async (start, verify) => {
      await withKeepAliveStateLock(home, fs, async () => {
        let doc
        try { doc = readKeepAliveDocument(home, fs) } catch (error) { failedRead?.(); throw error }
        const intent = doc.agents[id]
        if (intent?.lastInstallAt !== charge.lastInstallAt || (intent.installEngine ?? 'claude-code') !== engine)
          throw Error('The installer intent changed.')
      }, false)
      verify()
      // From this call onwards an error or Helper death can follow dispatch.
      dispatched = true
      const pending = start()
      dispatched = pending.dispatched !== false
      if (dispatched) onDispatch?.()
      return pending
    })
    if (!result.ok) charge.lastInstallError = reason('install_failed:' + result.message)
    return { result, dispatched, record: { ...prev, ...(dispatched ? charge : {}) } }
  } finally {
    if (!dispatched) onNonStart?.()
  }
}

/**
 * Ask the backend, cache a good answer, fall back to a fresh cache. `fetchedAtMs` is when the saved
 * answer was good, null when this call did not need it or there is none.
 * @returns {Promise<ReturnType<typeof decideKeepAliveConsent> & { status: number | null, fetchedAtMs: number | null }>}
 */
export async function fetchKeepAliveConsent({ fetchKeepAlive, fs, home, now }) {
  let live = null
  let status = null
  try {
    const res = await fetchKeepAlive()
    status = Number(res?.status ?? 0)
    if (res?.ok) live = parseKeepAliveResponse(res.json)
  } catch {
    live = null
  }
  // A 401 or 403 is the backend withdrawing this watcher's pairing: OFF now,
  // and the cache says OFF too, so an outage right after cannot revive the
  // old ON list from it.
  const refused = !live && isConsentRefusal(status)
  const toCache = live ?? (refused ? { enabled: false, enabledAt: null, assistantIds: [], switchState: 'off', showAgentWindows: false } : null)
  if (toCache) {
    try {
      fs.writeFile(keepAliveCachePath(home), buildKeepAliveCache(toCache, now))
    } catch {
      // A cache that cannot be written only shortens how long a later outage is bridged.
    }
  }
  const cache = live || refused ? null : parseKeepAliveCache(fs.readFile(keepAliveCachePath(home)))
  return { ...decideKeepAliveConsent({ live, cache, now, refused }), status, fetchedAtMs: cache?.fetchedAtMs ?? null }
}

// -- The sweep -------------------------------------------------------------------------------

/** Each agent's own window value, carried out of the sweep only when the answer had the map (an older server sends none). */
function agentWindowsOf(consent) {
  return consent.agentWindows && typeof consent.agentWindows === 'object' ? { agentWindows: { ...consent.agentWindows } } : {}
}

/**
 * @param {{
 *   home: string, env: Record<string, string | undefined>, platform: string,
 *   fs: import('./watcher-bundle.mjs').WatcherFs, exec: import('./watcher-bundle.mjs').Exec,
 *   execSync?: (file: string, args: string[]) => { code: number, stdout: string },
 *   spawnDetached: import('./watcher-bundle.mjs').SpawnDetached, kill?: (pid: number, signal: string) => unknown,
 *   now: () => number, sleep: (ms: number) => Promise<unknown>, log?: (line: string) => void,
 *   scrub?: (text: string) => string, pidAlive: (pid: number) => boolean, nodePath: string,
 *   uid: number | null, manifest: { pluginRoot?: string | null } | null, pluginRootOverride?: string | null,
 *   fetchKeepAlive: () => Promise<{ ok: boolean, status: number, json: any }>,
 *   hasTmux?: boolean, hasScript?: boolean, hasCommand?: (name: string) => boolean, verifyTimeoutMs?: number,
 *   keepOnline?: () => Promise<unknown>,
 * }} ctx
 * @returns {Promise<{ enabled: boolean, source: string, stateError?: string, agents: Array<Record<string, string>>, watched?: Array<Record<string, string>>, looked?: string[], engineSwaps?: Array<{id: string, reason: string}>, showAgentWindows: boolean, agentWindows?: Record<string, boolean> }>}
 *   `agents` are the cleared agents, the only ones acted on. `watched`, present only when there is one, are
 *   the deaf agents that are not cleared: looked at, reported, never touched.
 */
export async function runKeepAliveSweep(ctx) {
  const leases = new Map()
  try {
    const report = await sweepAgents(ctx, leases)
    rememberSweepHealth(ctx.home, report)
    return report
  } finally { await releaseLeases(leases) }
}

async function releaseLeases(leases) {
  for (const release of leases.values()) await release()
  leases.clear()
}

async function sweepAgents(ctx, leases) {
  const { home, env, platform, fs, exec, now, pidAlive } = ctx
  const log = ctx.log ?? (() => {})
  const scrub = ctx.scrub ?? ((text) => text)
  const execSync = ctx.execSync ?? defaultExecSync
  let stateError
  const failedRead = () => {
    if (!stateError) log(stateReadFailure)
    stateError = stateReadFailure
  }
  const readDocument = () => readKeepAliveDocument(home, fs, ctx.stateBootstrap)
  const readPrior = () => readStateFile(home, fs, failedRead, readDocument)
  let prior = readPrior()

  const consent = await fetchKeepAliveConsent({ fetchKeepAlive: ctx.fetchKeepAlive, fs, home, now: now() })
  if (consent.source !== prior.consentSource || consent.enabled !== prior.enabled) {
    log(
      consent.source === 'none'
        ? keepAliveHoldLine({ status: consent.status, fetchedAtMs: consent.fetchedAtMs, now: now() })
        : `keep-alive: ${consent.enabled ? 'ON' : 'off'} (source ${consent.source}${consent.status != null ? `, status ${consent.status}` : ''}, ${consent.assistantIds.length} cleared)`,
    )
  }
  /** Why an act must wait because the list is a saved one too old for it, else null: asked right before each act. */
  const listHold = (starting) => cachedListHold({ source: consent.source, fetchedAtMs: consent.fetchedAtMs, now: now(), starting })
  // With the switch off nothing is cleared, whatever list rode the answer (decision D2).
  const cleared = new Set(consent.enabled ? consent.assistantIds : [])

  // Every agent on the computer. Only the cleared ones are acted on (`rows`). The rest are looked at for
  // a deaf channel and reported, never touched (`watchUncleared` below).
  const inventory = listAgents({ home, env, platform, fs, pidAlive, execSync, now: now(), uid: Number.isInteger(ctx.uid) ? ctx.uid : null })
  const rootHint = String(ctx.pluginRootOverride ?? '').trim() || ctx.manifest?.pluginRoot || null
  const waits = new Map()
  /** Reasons to report that hold nobody back: the agent cannot be moved here and is kept running as usual. */
  const notes = new Map()
  const ordinaryStarts = new Map()
  const adapter = () => import(pathToFileURL(joinRel(rootHint, 'lib/watcher-engine-swap.mjs')).href)
  const discovering = engineSwapEnabled(env) && rootHint && ctx.swapClient
  if (discovering && !stateError) {
    // A plugin update replaces that folder, and an older plugin has no such file. Nobody is moved then, and
    // keep-alive goes on: an agent already on Codex has its journal, which holds it back further down.
    const swaps = await adapter().catch((error) => {
      if (moveCodeMissing !== rootHint) log('Could not load the move code from ' + rootHint + ' (' + (error?.code ?? error?.message) + '). No agent is moved until it is back.')
      moveCodeMissing = rootHint
      return null
    })
    if (swaps) {
      moveCodeMissing = null
      await swaps.runEngineSwaps(ctx, inventory, waits, ordinaryStarts, notes)
    }
  }

  // Each acquired lease covers its records through publication. Include old
  // records: pruning one is also a write to that agent.
  const dirs = new Map(inventory.map(row => [row.assistantId, row.stateDir]))
  for (const id of [...Object.keys(prior.agents), ...Object.keys(prior.watched)]) {
    if (!dirs.has(id) && /^\d+$/.test(id)) dirs.set(id, agentStateDir(home, id))
  }
  const acquire = async (id, dir) => {
    if (waits.has(id)) return
    try {
      const release = await lockEngineSwap(ctx, dir, false)
      if (release) leases.set(id, release)
      else waits.set(id, lockWait)
    } catch {
      waits.set(id, 'The engine swap lock or journal could not be read.')
    }
  }
  // Watched rows and old records are published together after the read-only
  // pass. Take a cleared agent's lease only when it is that agent's turn.
  const rows = inventory.filter(row => cleared.has(row.assistantId))
  const supervisedIds = new Set(rows.map(row => row.assistantId))
  for (const [id, dir] of dirs) if (!supervisedIds.has(id)) await acquire(id, dir)
  prior = readPrior()
  const swapping = new Set()
  for (const row of inventory) {
    if (cleared.has(row.assistantId)) continue
    try {
      if (waits.has(row.assistantId)) { swapping.add(row.assistantId); continue }
      if (!fs.exists(row.stateDir)) continue
      const journal = readEngineJournal(ctx, row.stateDir)
      const reason = journalReason(journal)
      if (reason) waits.set(row.assistantId, reason)
      if (reason || journal?.engine === 'codex') swapping.add(row.assistantId)
    } catch {
      swapping.add(row.assistantId)
      waits.set(row.assistantId, 'The engine swap lock or journal could not be read.')
    }
  }
  function finishSwapHealth() {
    const reasons = new Map([...notes, ...waits])
    const health = swapHealthField([...reasons].map(([id, reason]) => ({ id, reason: scrub(reason) })))
    for (const entry of health.engineSwaps ?? []) {
      if (!prior.engineSwaps?.some(previous => previous.id === entry.id && previous.reason === entry.reason))
        log('Engine swap for agent ' + entry.id + ': ' + entry.reason)
    }
    return health
  }
  const watcherConfigDir = claudeConfigDir({ env, home })
  // The installed plugin per Claude config dir: version, CURRENT root, when it
  // landed. Marketplace or clone is a property of the machine's install (the
  // root the watcher bundle came from), decided once; an agent with its own
  // CLAUDE_CONFIG_DIR then reads ITS installed_plugins.json, never ours.
  const machineMarketplace = rootHint ? isUnderPluginsDir(rootHint, { env, home }) : true
  const installedByConfig = new Map()
  const installedFor = (row) => {
    const configDir = String(row.recipe?.claudeConfigDir ?? '').trim() || watcherConfigDir
    if (installedByConfig.has(configDir)) return installedByConfig.get(configDir)
    let info
    if (machineMarketplace) {
      const record = parseInstalledPluginRecord(fs.readFile(installedPluginsPath(configDir)))
      info = {
        configDir,
        pluginRoot: record?.installPath || (configDir === watcherConfigDir ? rootHint : null),
        version: record?.version ?? null,
        landedAtMs: record?.lastUpdatedMs ?? null,
      }
    } else {
      info = {
        configDir,
        pluginRoot: rootHint,
        version: rootHint ? readPluginVersion(rootHint, fs) : null,
        landedAtMs: rootHint ? fs.stat(joinDir(rootHint, 'package.json'))?.mtimeMs ?? null : null,
      }
    }
    installedByConfig.set(configDir, info)
    return info
  }

  // One process listing and one cwd lookup, only when some agent needs them,
  // and only until the sweep acts: an install (up to 10 min of bun install), a
  // restart and its verify all run long enough for another agent to start a
  // background job, and a table read before them would judge that agent's safe
  // moment on processes that are no longer what runs (F3). afterEffect()
  // drops both, so the next agent reads the machine as it is now.
  let processesPromise = null
  const processes = () => (processesPromise ??= listProcesses({ platform, exec, env }))
  let cwdsPromise = null
  // A claude this user could own. Another user's claude is never this user's
  // agent, and its cwd is not ours to read (lsof prints nothing for it), so it
  // must not make every agent on a shared machine read as unknown.
  const ownUid = Number.isInteger(ctx.uid) ? ctx.uid : null
  const ownClaudes = (list) => claudeCandidates(list).filter((p) => ownUid === null || p.uid == null || p.uid === ownUid)
  const realpath = ctx.realpath ?? defaultRealpath
  const claudeCwds = async () => {
    if (!cwdsPromise) {
      cwdsPromise = (async () => {
        const snap = await processes()
        if (!snap.ok) return { ok: false, cwds: new Map(), error: snap.error }
        return readProcessCwds({ platform, exec, pids: ownClaudes(snap.processes).map((p) => p.pid) })
      })()
    }
    return cwdsPromise
  }
  const afterEffect = () => {
    processesPromise = null
    cwdsPromise = null
  }

  const activityFor = (row, agentState) => {
    const stamps = [agentState?.lastActivityAtMs ?? null]
    const sessionId = agentState?.sessionId || row.sessionId
    if (sessionId) {
      stamps.push(fs.stat(hookSpoolPathFor({ env, home, sessionId }))?.mtimeMs ?? null)
      if (row.cwd) stamps.push(fs.stat(transcriptPathFor({ configDir: installedFor(row).configDir, cwd: row.cwd, sessionId }))?.mtimeMs ?? null)
    }
    return stamps
  }
  const recentlyActive = (stamps) => stamps.some((ms) => typeof ms === 'number' && now() - ms < LEGACY_QUIET_WINDOW_MS)

  /**
   * The agent's live DAEMON, whatever its version: the writer of a fresh
   * agent-state.json, else the holder of the agent's pairing lock (every daemon
   * since 0.38.6 holds `<credentials>.lock` and stamps it every 5 s, so a daemon
   * too old to publish its state is still found). Its claude is the one above it.
   */
  const liveDaemonPid = (row) => liveAgentDaemonPid(row, { fs, now: now(), pidAlive })

  /**
   * Board row 69337efa: is a claude of this agent in the process table, found
   * without the cwd lookup win32 does not have (lib/process-tree.mjs
   * findAgentClaudePids)? Its pinned session id or its folder on the command
   * line, or still under the daemon its last state or its pairing lock names.
   * true or false from this sweep's listing; null when a session this watcher
   * cannot see is not ruled out: the listing cannot be read, or the daemon of
   * record (the lock holder) still runs with no claude visible above it. true
   * also when a process of record still runs whose start cannot be read: it may
   * be the agent's session, so the task start holds for it (never a second
   * session on the pin after the quiet window).
   */
  const sessionListed = async (row, agentState) => {
    const snap = await processes()
    if (!snap.ok) return null
    const lock = row.credentialsPath ? parsePairingLock(fs.readFile(`${row.credentialsPath}.lock`)) : null
    const known = [
      { pid: agentState?.claudePid, atMs: agentState?.updatedAtMs },
      { pid: agentState?.pid, atMs: agentState?.updatedAtMs },
      { pid: lock?.pid, atMs: lock?.heartbeatAt },
    ]
    const found = findAgentClaudePids({ processes: snap.processes, sessionIds: [row.sessionId, agentState?.sessionId], cwd: row.cwd, known })
    if (found.pids.length > 0 || found.startUnknown) return true
    return found.unsure ? null : false
  }

  /**
   * deafwatch: the agent's claude runs, but does its CHANNEL (keepalive-plan decideChannelDeaf)? Judged
   * only on a claude this listing proves is the agent's: its pinned session or folder on the command
   * line, the claudePid its state or the claude above its pairing lock's holder (lib/process-tree.mjs
   * findAgentClaudePids, which win32 can answer too), its keepalive's claude, the claude above its live
   * daemon. Never on a claude only a cwd lookup ties to the folder: a person's own session there has
   * no channel to hear. null when the listing cannot be read or proves no claude of the agent.
   * `probe` is the safe moment's view of those claudes, for the restart a deaf channel asks for.
   */
  const channelDeafness = async (row, agentState, { byFolder = true } = {}) => {
    const snap = await processes()
    if (!snap.ok) return null
    const claudes = new Set(claudeCandidates(snap.processes).map((p) => p.pid))
    const lock = row.credentialsPath ? parsePairingLock(fs.readFile(`${row.credentialsPath}.lock`)) : null
    const found = findAgentClaudePids({
      processes: snap.processes,
      sessionIds: [row.sessionId, agentState?.sessionId],
      // The folder on a command line (`--add-dir <folder>`) is a reason for a restart to WAIT. For an
      // agent that is only watched it would be the whole case for calling a stopped agent deaf, on the
      // word of somebody's own claude working elsewhere, so that look passes no folder.
      cwd: byFolder ? row.cwd : null,
      known: [
        { pid: agentState?.claudePid, atMs: agentState?.updatedAtMs },
        { pid: lock?.pid, atMs: lock?.heartbeatAt },
      ],
    })
    const pids = new Set(found.pids)
    const daemon = liveDaemonPid(row)
    const above = daemon ? nearestClaudeAncestor(snap.processes, daemon) : null
    if (above) pids.add(above)
    if (row.keepalive && claudes.has(row.keepalive.claudePid)) pids.add(row.keepalive.claudePid)
    if (pids.size === 0) return null
    const starts = snap.processes.filter((p) => pids.has(p.pid)).map((p) => p.startedAtMs).filter((ms) => typeof ms === 'number')
    const verdict = decideChannelDeaf({
      claudeRunning: true,
      // The NEWEST claude: one still inside its start grace is a launch coming up, never an alarm.
      claudeStartedAtMs: starts.length ? Math.max(...starts) : null,
      daemonLive: daemon !== null,
      beaconAtMs: fs.stat(beaconPathFor(row))?.mtimeMs ?? null,
      now: now(),
    })
    if (!verdict.deaf) return { verdict, missing: null, probe: null }
    const missing = missingChannelFiles({ pluginRoot: installedFor(row).pluginRoot || row.recipe?.pluginRoot || null, fs })
    const probe = {
      running: true,
      descendants: [...pids].flatMap((pid) => descendantsOf(snap.processes, pid).map((p) => p.command)),
      startedAtMs: starts.length ? Math.min(...starts) : null,
      newestStartedAtMs: starts.length ? Math.max(...starts) : null,
      activityMs: activityFor(row, agentState),
      claudePids: [...pids],
    }
    return { verdict, missing, probe }
  }

  /** Is the agent running, which claude is it, what runs under it. */
  const observe = async (row, agentState, fresh) => {
    const activityMs = activityFor(row, agentState)
    const snap = await processes()
    if (!snap.ok) {
      return { running: fresh ? true : null, descendants: null, startedAtMs: null, activityMs, claudePids: [], treeError: snap.error }
    }
    // Neither stopped nor running: what F1 read as "stopped" (and reinstalled over a live job).
    const unknown = (treeError) => ({ running: null, descendants: null, startedAtMs: null, activityMs, claudePids: [], treeError })
    // Only a pid that is still a claude counts: a stale state's claudePid may
    // have been reused by an unrelated process since. Nor is any claude on it
    // this agent's: after a reboot another agent's claude can hold the pid, and
    // read as "running" it cleared a failed agent to supervised. The pid counts
    // only while it is the SAME process (listed with a start no later than the
    // state was written) or a claude on this agent's own pinned session.
    const claudes = new Set(claudeCandidates(snap.processes).map((p) => p.pid))
    const pids = new Set()
    if (agentState?.claudePid && claudes.has(agentState.claudePid) && pidAlive(agentState.claudePid)) {
      const listed = snap.processes.find((p) => p.pid === agentState.claudePid)
      const sameProcess = typeof listed?.startedAtMs === 'number' && typeof agentState.updatedAtMs === 'number' && listed.startedAtMs <= agentState.updatedAtMs
      const onPin = Boolean(listed) && findAgentClaudePids({ processes: [listed], sessionIds: [row.sessionId, agentState.sessionId] }).pids.includes(agentState.claudePid)
      if (sameProcess || onPin) pids.add(agentState.claudePid)
    }
    // F2: the claude above the agent's live daemon. On win32 neither a cwd
    // lookup nor (from a daemon with no ps there) a claudePid exists, so the
    // safe moment was never reached and no Windows agent ever took an update.
    if (pids.size === 0) {
      const daemon = liveDaemonPid(row)
      const above = daemon ? nearestClaudeAncestor(snap.processes, daemon) : null
      if (above) pids.add(above)
    }
    if (row.keepalive && claudes.has(row.keepalive.claudePid)) pids.add(row.keepalive.claudePid)
    if (pids.size === 0 && row.cwd) {
      const mine = ownClaudes(snap.processes)
      if (mine.length > 0) {
        // F1: a live claude of ours whose cwd the lookup could not give (the
        // lookup failed or timed out, or skipped that pid) leaves the agent
        // UNKNOWN. It used to read as "no claude in the folder", so a generation
        // 1 supervisor was reinstalled (its claude and background job killed)
        // over a perfectly live session.
        const lookup = await claudeCwds()
        for (const pid of findClaudePidsByCwd({ processes: mine, cwds: lookup.cwds, cwd: row.cwd, realpath })) pids.add(pid)
        if (pids.size === 0 && mine.some((p) => !lookup.cwds.has(p.pid) && pidAlive(p.pid))) {
          return unknown(lookup.ok ? 'cwd_unread' : `cwd_lookup_failed:${lookup.error ?? 'unknown'}`)
        }
      }
    }
    if (pids.size === 0) {
      // A live daemon of this agent (a fresh state, or the live holder of its
      // pairing lock, which every daemon since 0.38.6 stamps) proves a session
      // runs, yet its claude is not visible: none recognisable above the
      // daemon, none in the folder. Its descendants cannot be checked, so the
      // running state is UNKNOWN and the sweep waits. A lock holder used to fall
      // through to "stopped", and an upgrade then reinstalled under that live
      // session (F4's premise: a live daemon means a live claude).
      if (fresh || liveDaemonPid(row) !== null) return unknown('claude_not_found_for_live_daemon')
      // No claude of ours anywhere it could be, and no state: stopped, unless
      // it was active recently (a session this watcher cannot see must not be
      // read as stopped while it is still talking).
      return { running: recentlyActive(activityMs) ? true : false, descendants: [], startedAtMs: null, activityMs, claudePids: [] }
    }
    const starts = snap.processes.filter((p) => pids.has(p.pid)).map((p) => p.startedAtMs).filter((ms) => typeof ms === 'number')
    const under = [...pids].flatMap((pid) => descendantsOf(snap.processes, pid))
    const descendants = under.map((p) => p.command)
    // The agent's background jobs by pid, for the update deadline's record of what its restart stops.
    const jobs = under.filter((p) => isBackgroundJobCommand(p.command)).map((p) => ({ pid: p.pid, command: p.command }))
    return { running: true, descendants, jobs, startedAtMs: starts.length ? Math.min(...starts) : null, newestStartedAtMs: starts.length ? Math.max(...starts) : null, activityMs, claudePids: [...pids] }
  }

  // -- The update deadline (lib/update-deadline.mjs) ----------------------------------------------

  /** This computer's local hour (injectable for tests). */
  const localHour = () => (typeof ctx.localHour === 'function' ? ctx.localHour() : new Date(now()).getHours())

  /**
   * Is a person attached read-write to the agent's session? Its own tmux server (any of its sockets), or a
   * keepalive's declared session on the default server. A launcher a person runs outside tmux (a terminal of
   * their own, or a console on Windows) cannot be asked, so it reads unknown: the deadline waits for it.
   * @returns {Promise<boolean | null>}
   */
  const personAttachedFor = async (row) => {
    const ownService = row.supervisor === 'service' && !row.keepalive
    if (platform === 'win32') return ownService ? false : null
    const tmuxPath = ctx.tmuxPath !== undefined ? ctx.tmuxPath : ctx.hasTmux === false ? null : findTool('tmux', { env: env ?? {}, home, ...(typeof fs.exists === 'function' ? { exists: (p) => fs.exists(p) } : {}) })
    const ask = async (args) => {
      try {
        const res = await exec(tmuxPath, args, { env, timeoutMs: PROCESS_LIST_TIMEOUT_MS })
        if (!res || res.timedOut || res.code == null) return 'unknown'
        if (res.code === 0) return String(res.stdout ?? '').split(/\r?\n/).some((line) => line.trim() === '0') ? 'rw' : 'none'
        return /no server running|error connecting to|No such file or directory/i.test(`${res.stderr ?? ''}\n${res.stdout ?? ''}`) ? 'absent' : 'unknown'
      } catch {
        return 'unknown'
      }
    }
    if (row.keepalive) {
      const session = row.keepalive.tmuxSession
      if (!tmuxPath || !session) return null
      const seen = await ask(['list-clients', '-t', `=${session}`, '-F', '#{client_readonly}'])
      return seen === 'rw' ? true : seen === 'none' ? false : null
    }
    if (!tmuxPath) return ownService ? false : null
    let server = false
    for (const socket of agentTmuxSockets(row, platform)) {
      const seen = await ask(['-L', socket, 'list-clients', '-F', '#{client_readonly}'])
      if (seen === 'rw') return true
      if (seen === 'unknown') return null
      if (seen === 'none') server = true
    }
    return server || ownService ? false : null
  }

  /** Automatic updates off for this agent: the watcher's own env, the daemon's word, or the owner's switch on disk. */
  const updatesOffFor = (row, agentState) => {
    if (String(env?.BGOS_AUTO_UPDATE ?? 'on').trim().toLowerCase() === 'off') return true
    if (agentState?.autoUpdateEnabled === false) return true
    try {
      const owner = JSON.parse(fs.readFile(joinDir(row.pluginStateDir, 'auto-update-owner.json')) ?? 'null')
      if (owner && typeof owner === 'object' && owner.enabled === false) return true
    } catch {
      // unreadable is no choice either way
    }
    return false
  }

  /**
   * May the deadline restart this agent now, between turns? Asked only when the safe moment held it for a
   * background job or recent activity alone. The cheap facts first, the tmux question last.
   */
  const deadlineFor = async (row, agentState, fresh, probe, record) => {
    const markerAt = fs.stat(joinDir(row.stateDir, RESTART_MARKER_FILE_NAME))?.mtimeMs
    const input = {
      now: now(),
      sinceMs: msOf(record.pendingSince),
      localHour: localHour(),
      autoUpdateEnabled: updatesOffFor(row, agentState) ? false : true,
      stateFresh: fresh,
      state: agentState,
      activityMs: probe.activityMs,
      markerPending: typeof markerAt === 'number' && Number.isFinite(markerAt) && now() - markerAt < MARKER_PENDING_MS,
      treeReadable: Array.isArray(probe.descendants),
    }
    const first = decideDeadlineMoment({ ...input, personAttached: false })
    if (!first.due) return first
    return decideDeadlineMoment({ ...input, personAttached: await personAttachedFor(row) })
  }

  /**
   * Each background job the deadline restart will stop (command and folder). Read here, with the sweep's awaits;
   * written (writeStoppedJobs) only once every wait is behind it, with no await between that write and the restart.
   */
  const gatherStoppedJobs = async (id, probe, strays, agentState, target) => {
    const jobs = [...(probe.jobs ?? [])]
    if (strays.length > 0) {
      const snap = await processes()
      const byPid = new Map((snap.ok ? snap.processes : []).map((p) => [p.pid, p]))
      for (const pid of strays) if (byPid.get(pid)?.command) jobs.push({ pid, command: byPid.get(pid).command })
    }
    const lookup = jobs.length > 0 ? await readProcessCwds({ platform, exec, pids: jobs.map((j) => j.pid) }) : { ok: true, cwds: new Map() }
    return buildStoppedJobs({
      assistantId: id,
      from: agentState?.runningVersion ?? null,
      target,
      now: now(),
      jobs: jobs.map((j) => ({ command: j.command, cwd: lookup.cwds.get(j.pid) ?? null })),
    })
  }
  const writeStoppedJobs = (row, record) => {
    try {
      fs.writeFile(joinDir(row.stateDir, STOPPED_JOBS_FILE_NAME), `${JSON.stringify(record, null, 2)}\n`)
      return { ok: true, count: record.jobs.length }
    } catch (err) {
      return { ok: false, count: record.jobs.length, error: String(err?.message ?? err) }
    }
  }
  const dropStoppedJobs = (row) => {
    try {
      fs.rm(joinDir(row.stateDir, STOPPED_JOBS_FILE_NAME))
    } catch {
      // never written, or gone already
    }
  }

  // -- The computer's update files (lib/idle-update.mjs) ------------------------------------------
  //
  // A deadline restart the watcher makes keeps the idle update's protocol: never onto a build held bad here, the
  // computer's one lease, the canary first and the rest after it validated, and the agent's record left `requested`
  // so the new build's daemon validates itself and rolls a broken build back (or hoai does, if it never reports in).

  /**
   * The idle update's files system over the watcher's. Its writers never throw: the protocol reads a failure. Its
   * create is look then write, not one exclusive call: on a computer whose watcher sweeps, the daemons leave updates
   * to it (watcher_owns_updates), so the sweep, one agent at a time, is the only taker of the lease and the canary.
   */
  const idleFs = {
    readFile: (path) => fs.readFile(path),
    mtimeMs: (path) => fs.stat(path)?.mtimeMs ?? null,
    createExclusive: (path, text) => {
      try {
        if (fs.exists(path)) return 'exists'
        fs.writeFile(path, text)
        return 'ok'
      } catch {
        return 'error'
      }
    },
    writeAtomic: (path, text) => {
      const temp = `${path}.${process.pid}.${now()}.tmp`
      try {
        fs.writeFile(temp, text)
        fs.rename(temp, path)
        return true
      } catch {
        try {
          fs.rm(temp)
        } catch {
          // never written
        }
        return false
      }
    },
    rename: (from, to) => {
      try {
        fs.rename(from, to)
        return true
      } catch {
        return false
      }
    },
    remove: (path) => {
      try {
        fs.rm(path)
        return true
      } catch {
        return false
      }
    },
    listDir: (path) => fs.listDir(path),
  }
  const idleMachineDir = () => joinDir(agentDir(home), IDLE_UPDATE_DIR_NAME)

  /**
   * The way back from `target` for a deadline restart: the build the agent runs now, still on disk, which a broken
   * build's rollback reinstalls (lib/idle-update-host.mjs rollbackMarketplaceInstall). Only a marketplace install has
   * one the watcher can name (a clone's way back is a commit only its daemon knows). null when there is none.
   */
  const wayBackFor = (row, agentState, installed) => {
    const from = agentState?.runningVersion
    if (typeof from !== 'string' || !/^\d+\.\d+\.\d+$/.test(from)) return null
    if (row.recipe?.installMethod !== 'marketplace') return null
    const holds = (root) => {
      if (typeof root !== 'string' || !root) return false
      try {
        return JSON.parse(fs.readFile(joinDir(joinDir(root, '.claude-plugin'), 'plugin.json')) ?? 'null')?.version === from
      } catch {
        return false
      }
    }
    const sibling = installed?.pluginRoot ? joinDir(String(installed.pluginRoot).replace(/[\\/][^\\/]+[\\/]*$/, ''), from) : null
    const fromRoot = [row.recipe?.pluginRoot, sibling].find(holds) ?? null
    return fromRoot ? { from, fromRoot, installMethod: 'marketplace' } : null
  }

  /** run.sh's singleton wait, fresh, behind a claude no launcher of ours relaunches (D4). */
  const waitingBehindManualSession = (row) => {
    const path = joinDir(row.stateDir, LAUNCH_STATUS_FILE_NAME)
    const mtimeMs = fs.stat(path)?.mtimeMs
    return decideManualSession({
      canonical: row.service?.via === 'canonical-file' && row.service?.kind !== 'schtasks',
      launcherLive: Boolean(row.launcherLive),
      keepaliveVerified: Boolean(row.keepalive),
      statusOutcome: parseLaunchStatusOutcome(fs.readFile(path)),
      statusAgeMs: typeof mtimeMs === 'number' ? now() - mtimeMs : null,
    })
  }

  let restartsThisSweep = 0
  let installsThisSweep = 0
  let taskChecksThisSweep = 0

  // F8: a sweep that installs (bun install, up to 10 min) and restarts plus
  // verifies (up to 2 min) used to send the backend nothing for all of it, past
  // its 3 min online window: the app showed the watcher offline, an owner's job
  // was not picked up within its 60 s ack window, and an agent heartbeat could
  // ask for a watcher reinstall over this live one. ctx.keepOnline (the
  // watcher loop's heartbeat and job pickup, throttled there) is called between
  // agents, through verify, and on a tick while a long command runs.
  const touch = async () => {
    if (typeof ctx.keepOnline !== 'function') return
    try {
      await ctx.keepOnline()
    } catch {
      // Staying online is best effort; the sweep's own work goes on.
    }
  }
  const whileOnline = async (work, limitMs) => {
    if (typeof ctx.keepOnline !== 'function') return work
    let settled = false
    const done = Promise.resolve(work).finally(() => {
      settled = true
    })
    // Ticks for as long as the work may take (its own time limit), then only
    // waits for it. Unbounded, a sleep that resolved without a real wait (a
    // test's fake clock) spun this loop on microtasks for ever: the work, which
    // settles on a later event loop turn like any child process, never got that
    // turn, and no timer could fire to stop it. A real 20 s tick reaches the
    // bound only after the work's own timeout has already settled it.
    const ticks = Math.ceil(limitMs / KEEP_ONLINE_TICK_MS) + 1
    for (let tick = 0; tick < ticks; tick++) {
      await Promise.race([done.then(noop, noop), ctx.sleep(KEEP_ONLINE_TICK_MS)])
      if (settled) return done
      await touch()
    }
    return done
  }
  const onlineSleep = async (ms) => {
    await ctx.sleep(ms)
    await touch()
  }

  // A killed watcher must leave the attempt on disk while the command or
  // verification runs. The record in flight is also what a throw falls back to.
  const next = {}
  const inFlight = new Map()
  // The records of the agents this sweep only watches, set once by watchUncleared before any act: every
  // write of the state file carries them, a checkpoint too.
  let watched = {}
  // The document is shared even when two Helpers own different agents. Hold
  // its lock only for the read, merge and atomic write. A checkpoint changes
  // one record. A final snapshot may replace only records this sweep owns.
  const publish = async (swapHealth = null, checkpointId = null, checkpointRecord = null) => {
    try {
      if (stateError) throw Error(stateError)
      await withKeepAliveStateLock(home, fs, async () => {
        let saved
        try { saved = readDocument() } catch (error) { failedRead(); throw error }
        const agents = { ...saved.agents }, observed = { ...saved.watched }
        if (checkpointId !== null) {
          agents[checkpointId] = checkpointRecord
        }
        swapHealth ??= swapHealthField(saved.engineSwaps)
        for (const id of leases.keys()) {
          if (checkpointId === null && consent.enabled) {
            if (next[id]) agents[id] = next[id]
            else if (!waits.has(id)) delete agents[id]
          }
          if (watched[id]) observed[id] = watched[id]
          else delete observed[id]
        }
        const { schemaVersion, updatedAt, enabled, consentSource, agents: oldAgents, watched: oldWatched, engineSwaps, ...otherFields } = saved
        const body = { schemaVersion: KEEPALIVE_STATE_SCHEMA_VERSION, updatedAt: iso(now()), enabled: consent.enabled,
          consentSource: consent.source, agents, ...swapHealth, ...(Object.keys(observed).length ? { watched: observed } : {}), ...otherFields }
        const kept = writeKeepAliveDocument(home, fs, body, ctx.stateBootstrap, checkpointRecord?.reason === 'install_in_progress')
        if (kept) log('The keep-alive state file was damaged. A new one was started, and the damaged one is kept as ' + kept)
      })
    } catch (error) {
      log('Could not publish keep-alive state: ' + reason(error.message))
      if (checkpointId !== null) throw error
    }
  }
  const checkpoint = async (id, record) => {
    await publish(null, id, record)
    inFlight.set(id, record)
  }
  const reason = (text) => scrub(String(text ?? '')).replace(/\s+/g, ' ').trim().slice(0, REPORT_STRING_MAX)

  let startLease = null
  const installSupervisor = async (row, dispatchInstallCommand = undefined) => {
    // Started now only when nothing says the agent runs: no cwd lookup on
    // win32, so a live daemon (a fresh state, or a held pairing lock, which a
    // legacy daemon under a person's plain claude has too: F4) or recent
    // activity counts as "maybe running". The task then takes over at logon.
    let start = false
    if (platform === 'win32') {
      const agentState = parseAgentState(fs.readFile(joinDir(row.pluginStateDir, AGENT_STATE_FILE_NAME)), row.assistantId)
      start = !(liveDaemonPid(row) !== null || recentlyActive(activityFor(row, agentState)))
    }
    return installProductSupervisor({
      startLease, platform, dispatchInstallCommand,
      assistantId: row.assistantId,
      cwd: row.cwd,
      pluginRoot: installedFor(row).pluginRoot,
      home,
      env,
      fs,
      exec,
      nodePath: ctx.nodePath,
      recipe: row.recipe ?? null,
      start,
      // win32: up to six task script commands of RESTART_EXEC_TIMEOUT_MS each (installProductSupervisor).
      run: (work) => whileOnline(work, platform === 'win32' ? 6 * RESTART_EXEC_TIMEOUT_MS : INSTALL_TIMEOUT_MS),
    })
  }

  /** `lastLook` is asked right before the install command, whose service restart ends a running turn. */
  async function installForRow(row, prev, repair, run = null, hold = undefined, lastLook = undefined) {
    const id = row.assistantId
    const attempt = await chargedInstaller({
      home, fs, id, prev, now, installsThisSweep, engine: repair?.installCodex ? 'codex' : 'claude-code',
      checkpoint: record => checkpoint(id, record), failedRead,
      onDispatch: () => { installsThisSweep++ }, onNonStart: () => inFlight.set(id, prev), hold, reason,
    }, async dispatch => {
      await repair?.verifyInstall?.()
      if (repair?.installCodex) {
        await dispatch(repair.installCodex, startLease.verify)
        return { ok: true }
      }
      if (run) return run(dispatch)
      return installSupervisor(row, (start, verify) => dispatch(() => {
        startLease?.recordLaunch?.()
        return start()
      }, () => {
        verify()
        const held = lastLook?.()
        if (held) throw Error(String(held.reason))
      }))
    })
    if (attempt.dispatched && !repair?.installCodex) await startLease?.afterDispatch?.()
    return attempt
  }

  /** Keep a Windows task's launcher on the CURRENT plugin root (a marketplace update moves it). */
  const refreshTaskLauncher = (row) => {
    const root = installedFor(row).pluginRoot
    if (!root || !row.cwd) return
    try {
      const spec = agentTaskSpec({ assistantId: row.assistantId, home, nodePath: ctx.nodePath, pluginRoot: root, cwd: row.cwd })
      const launcher = spec.files[0]
      if (fs.readFile(launcher.path) !== launcher.content) {
        fs.writeFile(launcher.path, launcher.content)
        log(`keep-alive ${row.assistantId}: task launcher now points at ${root}`)
      }
    } catch (err) {
      log(`keep-alive ${row.assistantId}: task launcher not refreshed: ${String(err?.message ?? err)}`)
    }
  }

  /**
   * Board row d6198bb6: an agent's Windows task is read back once and, when it
   * still has the old name "HOAI Agent <id>" and was installed from THIS HOME,
   * renamed in place to "HOAI Agent <id> home-<hid>" (installAgentTask with
   * start false and keep: the new task registered first, the old one retired
   * after; a running agent is neither stopped nor started, a Disabled task
   * stays disabled). An old task another HOME installed is left alone and
   * logged, and this HOME gets its own task beside it (as when neither name
   * holds this HOME's registration). The record carries the name (`taskName`)
   * only once a read-back proved this HOME's own task registered (`verified`),
   * so the check is not repeated every sweep; anything else (a failure, an old
   * task that could not be read) is logged and tried again after
   * TASK_CHECK_RETRY_MS. One check per sweep.
   */
  const checkTaskRegistration = async (row, prev) => {
    const root = installedFor(row).pluginRoot
    if (!root || !row.cwd) return prev
    let spec
    try {
      spec = agentTaskSpec({ assistantId: row.assistantId, home, nodePath: ctx.nodePath, pluginRoot: root, cwd: row.cwd })
    } catch {
      return prev
    }
    if (prev?.taskName === spec.taskName) return prev
    const lastCheckMs = msOf(prev?.lastTaskCheckAt)
    if (prev?.lastTaskCheckError && typeof lastCheckMs === 'number' && now() - lastCheckMs < TASK_CHECK_RETRY_MS) return prev
    if (taskChecksThisSweep >= 1) return prev
    taskChecksThisSweep += 1
    // Up to six bounded commands: probe, probe-legacy, register, retire, then the read-back of what it
    // registered, or the rollback's unregister and read-back.
    const checkCommand = async (file, args, opts) => {
      if (!['install', 'install-disabled'].includes(args.at(-1))) return exec(file, args, opts)
      let response
      const attempt = await installForRow(row, prev, null, async dispatch => {
        response = await dispatch(() => exec(file, args, opts), leases.get(row.assistantId).verify ?? noop)
        return { ok: response.code === 0, message: response.stderr || response.error || 'task registration failed' }
      })
      if (!attempt.result) return { code: 1, stdout: '', stderr: attempt.gate.reason }
      prev = attempt.record
      return response
    }
    const result = await whileOnline(installAgentTask(spec, { exec: checkCommand, fs, start: false, keep: true, timeoutMs: RESTART_EXEC_TIMEOUT_MS }), 6 * RESTART_EXEC_TIMEOUT_MS)
    afterEffect()
    for (const note of result.notes ?? []) log(`keep-alive ${row.assistantId}: ${note}`)
    // An old task whose HOME could not be read may be this HOME's: it is looked at again, after the hour.
    if (result.ok && result.legacy?.state === 'unknown') return { ...(prev ?? {}), lastTaskCheckAt: iso(now()), lastTaskCheckError: reason(`old task "${spec.legacy.label}" could not be read back`) }
    if (result.ok && result.verified === true) return { ...(prev ?? {}), taskName: spec.taskName, lastTaskCheckAt: iso(now()), lastTaskCheckError: null }
    log(`keep-alive ${row.assistantId}: task "${spec.taskName}" NOT checked: ${result.message}`)
    return { ...(prev ?? {}), lastTaskCheckAt: iso(now()), lastTaskCheckError: reason(result.message) }
  }

  /**
   * F5: what a restart of this systemd unit would kill beyond the supervisor
   * and the agent's claude. systemd ends the unit's whole cgroup
   * (KillMode=control-group), which the job scan under claude cannot see: a
   * job orphaned out of claude's tree is still in it. {ok:false} when the
   * group cannot be read, which the caller treats as unreadable (fail closed).
   */
  const unitStrays = async (row, probe) => {
    let res
    try {
      res = await exec('systemctl', ['--user', 'show', '-p', 'MainPID', '-p', 'ControlGroup', String(row.service.handle)], { env, timeoutMs: PROCESS_LIST_TIMEOUT_MS })
    } catch {
      return { ok: false, strays: [] }
    }
    if (res?.code !== 0) return { ok: false, strays: [] }
    const show = parseSystemctlShow(res.stdout)
    // No group: the unit runs nothing, so its restart kills nothing.
    if (!show.controlGroup) return { ok: true, strays: [] }
    const members = parseCgroupProcs(fs.readFile(`/sys/fs/cgroup${show.controlGroup}/cgroup.procs`) ?? fs.readFile(`/sys/fs/cgroup/systemd${show.controlGroup}/cgroup.procs`))
    if (!members) return { ok: false, strays: [] }
    const snap = await processes()
    if (!snap.ok) return { ok: false, strays: [] }
    const inGroup = new Set(members)
    const byPid = new Map(snap.processes.map((p) => [p.pid, p]))
    const socket = agentTmuxSockets(row, platform)
    const runSh = joinDir(row.stateDir, 'run.sh')
    const roots = [show.mainPid]
    for (const pid of probe?.claudePids ?? []) {
      roots.push(pid)
      // claude's ancestors inside the group: run.sh, expect, hoai, the tmux server.
      for (let up = byPid.get(byPid.get(pid)?.ppid); up && inGroup.has(up.pid) && !roots.includes(up.pid); up = byPid.get(up.ppid)) roots.push(up.pid)
    }
    for (const pid of members) if (isOwnServiceProcess(byPid.get(pid)?.command, socket, runSh)) roots.push(pid)
    return { ok: true, strays: strayCgroupMembers({ members, processes: snap.processes, roots }) }
  }

  /** restartAgent's keepalive tier is the one this row takes (only a launcher-live row outranks it there). */
  const usesKeepaliveTier = (row) => Boolean(row.keepalive) && row.supervisor !== 'launcher-live'

  const evaluate = async (row, prev, claimStart, repair) => {
    const id = row.assistantId
    const sup = decideSupervise({
      cleared: true,
      supervisor: row.supervisor,
      serviceVia: row.service?.via ?? null,
      keepaliveVerified: Boolean(row.keepalive),
      keepaliveDeclared: Boolean(row.keepaliveDeclared),
      cwd: row.cwd,
    })
    if (sup.action === 'install') {
      if (!repair?.installCodex && !productSupervisorAt(platform, installedFor(row).pluginRoot, fs)) {
        return advanceAgentRecord(prev, { state: 'failed', reason: 'supervisor_v2_unavailable' }, now())
      }
      if (!await claimStart()) return null
      // A new supervisor starts the agent, now or when the session a person runs by hand ends, on either engine.
      const attempt = await installForRow(row, prev, repair, null, () => listHold(true))
      if (!attempt.result) return advanceAgentRecord(prev, attempt.gate, now())
      const { result, record: rec } = attempt
      const lastInstallError = rec.lastInstallError ?? reason(`install_failed:${result.message}`)
      afterEffect()
      for (const note of result.notes ?? []) log(`keep-alive ${id}: ${note}`)
      log(`keep-alive ${id}: supervisor install ${result.ok ? 'ok' : `FAILED (${lastInstallError})`}`)
      // A Windows task this install registered is recorded as checked only once a read-back proved it
      // (round 2 H1): the next sweep's check does that, and looks again later at an old task it could not read.
      if (result.ok && !repair?.installCodex && platform === 'win32') {
        if (result.legacy?.state === 'unknown') Object.assign(rec, { lastTaskCheckAt: iso(now()), lastTaskCheckError: reason(`old task "${result.legacy.label}" could not be read back`) })
        else if (result.verified === true) rec.taskName = result.taskName ?? rec.taskName
      }
      return advanceAgentRecord(rec, result.ok ? { state: repair?.installCodex ? 'restarted' : 'installing', reason: 'installed' } : { state: 'failed', reason: lastInstallError }, now())
    }
    if (sup.state !== 'supervised') return advanceAgentRecord(prev, { state: sup.state, reason: sup.reason }, now())

    const agentState = parseAgentState(fs.readFile(joinDir(row.pluginStateDir, AGENT_STATE_FILE_NAME)), id)
    const fresh = isAgentStateFresh(agentState, { now: now(), pidAlive })
    // The daemon this sweep judges the agent on; a restart is only ever
    // written onto ITS session (decideFreshStart, before the act).
    const judgedDaemonPid = fresh ? agentState.pid : liveDaemonPid(row)
    const installed = installedFor(row)
    const windowsTask = platform === 'win32' && row.service?.kind === 'schtasks'
    let probe = null
    // Why a dead launcher's task is not started this sweep (taskStartWait): the
    // row's state when no update decides it, and never `supervised`.
    let taskWait = null
    // deafwatch: set once the agent's claude is found running with no live channel. From then on
    // every outcome but a verified restart is `failed no-channel-heartbeat: ...` with what held it,
    // naming any plugin file the channel needs that is missing: the finding the Helper reads.
    /** @type {{ verdict: any, missing: string[] | null } | null} */
    let deaf = null
    /** The deaf finding in full, once per episode; the record (and the loop's change line) carries it after. */
    const logDeaf = (channel, before) => {
      if (String(before?.reason ?? '').startsWith(CHANNEL_DEAF_OUTCOME) && before?.state === 'failed') return
      const beacon = channel.verdict.beaconAgeMs === null ? 'never beaconed' : `last beacon ${Math.round(channel.verdict.beaconAgeMs / 60_000)} min ago`
      const files = channel.missing?.length ? `; plugin files missing at the plugin root: ${channel.missing.join(', ')}` : ''
      log(`keep-alive ${id}: claude up ${Math.round(channel.verdict.upMs / 60_000)} min with no live channel (${channel.verdict.reason}, ${beacon})${files}`)
    }
    const advance = (record, next) => {
      if (!deaf || next.state === 'restarted') {
        // Only a deaf failure carries the missing files: any other row is not about them.
        const out = advanceAgentRecord(record, next, now())
        delete out.missingFiles
        return out
      }
      const hold = next.reason ?? next.state
      const out = advanceAgentRecord(record, { state: 'failed', reason: channelDeafDetail(deaf.verdict, deaf.missing, hold) }, now())
      if (deaf.missing?.length) out.missingFiles = deaf.missing
      else delete out.missingFiles
      return out
    }

    if (windowsTask) {
      // Which launcher death episode this is, carried on the record: the task
      // starts below are limited per episode, like restarts per target.
      prev = { ...(prev ?? {}), ...advanceLauncherEpisode(prev, { launcherLive: Boolean(row.launcherLive), now: now() }) }
      // The task runs `hoai-core --keep-alive` from the CURRENT root; a root
      // whose hoai-core lacks the flag is never pointed at, and a dead launcher
      // is never started onto it (here or by an update's schtasks /Run below).
      const launcherOk = keepAliveLauncherAt(installed.pluginRoot, fs)
      if (launcherOk) {
        refreshTaskLauncher(row)
        // The check registers a task that is gone, which would start the agent at the next logon.
        if (!listHold(true)) prev = await checkTaskRegistration(row, prev)
      } else if (!row.launcherLive) {
        // An antivirus that removed the launcher's hoai-core.mjs removed the MCP launcher with it (Ares,
        // 2026-11-13): a claude still up there is deaf, and that, with the files, is what is reported.
        const channel = await channelDeafness(row, agentState)
        if (channel?.verdict.deaf) {
          deaf = channel
          logDeaf(channel, prev)
        }
        return advance(prev, { state: 'failed', reason: 'supervisor_v2_unavailable' })
      }
      if (!row.launcherLive) {
        const activity = activityFor(row, agentState)
        // F4: a live daemon (fresh state or pairing lock) is a running agent.
        const running = fresh || liveDaemonPid(row) !== null
        // With none, the table answers (board row 69337efa): a crash leaves the
        // dead session's own writes as "recent activity", which alone held the
        // start for 30 min.
        const sessionSeen = running ? null : await sessionListed(row, agentState)
        const start = decideTaskStart({
          platform,
          canonicalTask: true,
          launcherLive: Boolean(row.launcherLive),
          running,
          recentActivity: recentlyActive(activity),
          sessionSeen,
        })
        if (start) {
          // A start IS this platform's restart, so it gets the restart limits:
          // without them a launcher that cannot stay up was started every sweep.
          const gate = decideTaskStartGate({ now: now(), lastTaskStartAtMs: msOf(prev.lastTaskStartAt), taskStarts: prev.taskStarts, restartsThisSweep })
          if (!gate.allowed) return advanceAgentRecord(prev, gate, now())
          const tooOld = listHold(true)
          if (tooOld) return advanceAgentRecord(prev, { state: 'waiting_idle', reason: tooOld }, now())
          // Counted before the start, so a throw still counts: the attempt, and this sweep's one restart.
          if (!await claimStart()) return null
          restartsThisSweep += 1
          const acted = { ...prev, taskStarts: prev.taskStarts + 1, lastTaskStartAt: iso(now()) }
          await checkpoint(id, advanceAgentRecord(acted, { state: 'supervised', reason: 'task_starting' }, now()))
          // The restart ladder's task tier: schtasks /Run /TN "HOAI Agent <id> home-<hid>"
          // (or the old name while the agent is not renamed yet), read back first,
          // kept online like every command that can run long (F8).
          // Up to five bounded commands: the two read-backs, /Run, and when the sweep's rename retired
          // the old task in between, the new name's read-back and its /Run (runAgentTask, round 2 L12).
          const ran = await whileOnline(restartAgent(row, { startLease, platform, fs, exec, spawnDetached: ctx.spawnDetached, now, env, uid: ctx.uid, pidAlive }), 5 * RESTART_EXEC_TIMEOUT_MS)
          afterEffect()
          for (const note of ran.detail?.notes ?? []) log(`keep-alive ${id}: ${note}`)
          log(`keep-alive ${id}: launcher dead, task start ${acted.taskStarts} ${ran.ok ? 'ok' : `FAILED (${ran.message})`}`)
          // A start refused before /Run (the read-back found no task of this HOME to start) is no
          // start: it keeps its pace (lastTaskStartAt) but spends none of the episode's starts.
          const record = !ran.ok && ran.detail?.acted === false ? { ...acted, taskStarts: prev.taskStarts } : acted
          return advanceAgentRecord(record, ran.ok ? { state: 'supervised', reason: 'task_started' } : { state: 'failed', reason: reason(`task_start_failed:${ran.message}`) }, now())
        }
        taskWait = taskStartWait({ running, sessionSeen, activityMs: activity, now: now() })
      }
    }

    // The posix twin of refreshTaskLauncher above: the installed start script follows the plugin. Before
    // any restart below, so that one already reads the new file. A generation 1 is reinstalled whole.
    if (platform !== 'win32' && row.service?.via === 'canonical-file' && (row.supervisorGeneration ?? 0) >= SUPERVISOR_GENERATION_CURRENT) {
      refreshRunSh({ path: joinDir(row.stateDir, 'run.sh'), pluginRoot: installed.pluginRoot, assistantId: id, fs, log: (line) => log(`keep-alive ${id}: ${line}`) })
    }

    // A daemon that publishes no state is judged by its claude's start time.
    if (!fresh) probe = await observe(row, agentState, fresh)
    let pending = decidePendingRestart({
      canonical: row.service?.via === 'canonical-file' && row.service?.kind !== 'schtasks',
      generation: row.supervisorGeneration ?? null,
      stateFresh: fresh,
      runningVersion: agentState?.runningVersion ?? null,
      pendingRestartVersion: agentState?.pendingRestartVersion ?? null,
      installedVersion: installed.version,
      claudeStartedAtMs: probe?.startedAtMs ?? null,
      installLandedAtMs: installed.landedAtMs,
    })
    if (!pending) {
      // A failure is not undone by a quiet sweep (board row 84296679, fix 4). On kc-server a
      // verify FAILED (agent_deaf_after_restart) at 10:42:33 and the next sweep, 26 s later,
      // classified the same agent by its unit file alone and wrote `supervised canonical`
      // while claude crash looped. The record stays failed until something proves the agent
      // up (a fresh state, or its claude running), and a launch that is itself failing says
      // so even with no earlier record.
      const statusPath = joinDir(row.stateDir, LAUNCH_STATUS_FILE_NAME)
      const statusMtimeMs = fs.stat(statusPath)?.mtimeMs
      const failCount = Number.parseInt(String(fs.readFile(joinDir(row.stateDir, 'failcount')) ?? '').trim(), 10)
      const launchOutcome = parseLaunchStatusOutcome(fs.readFile(statusPath))
      const held = decideHeldFailure({
        prevState: prev?.state ?? null,
        prevReason: prev?.reason ?? null,
        fresh,
        claudeRunning: probe == null ? null : probe.running === true ? true : probe.running === false ? false : null,
        launchOutcome,
        failCount: Number.isFinite(failCount) ? failCount : null,
        statusAgeMs: typeof statusMtimeMs === 'number' ? now() - statusMtimeMs : null,
      })
      if (held) return advanceAgentRecord(prev, held, now())
      // deafwatch: a claude that runs is not yet an agent that hears. Its channel must be live too.
      const channel = await channelDeafness(row, agentState)
      if (!channel?.verdict.deaf) {
        // Any run of deaf looks ends with a sweep that does not see it deaf (review F1).
        let settled = withoutDeafLook(prev)
        if (prev?.target === CHANNEL_DEAF_TARGET) {
          // Only a channel seen LIVE ends a deaf episode. A relaunched claude still in its start
          // grace, or one this sweep cannot see, has proven nothing: a deaf failure stands, as any
          // failure does until the agent is proven up.
          if (channel?.verdict.reason === 'live') {
            const { missingFiles: _gone, ...rest } = settled
            // A channel that comes back and dies again is one episode until it has stayed live for
            // CHANNEL_DEAF_EPISODE_CLEAR_MS (review F5): its attempts are not given back by a short
            // live spell, so a flapping channel ends in attempts_exhausted, not a restart every 30 min.
            const liveSince = msOf(prev.deafLiveSince) ?? now()
            settled = now() - liveSince >= CHANNEL_DEAF_EPISODE_CLEAR_MS
              ? (({ deafLiveSince: _l, ...cleared }) => ({ ...cleared, target: null, attempts: 0 }))(rest)
              : { ...rest, deafLiveSince: iso(liveSince) }
          }
          else if (prev.state === 'failed') return advanceAgentRecord(settled, { state: 'failed', reason: prev.reason }, now())
        }
        return advanceAgentRecord(settled, taskWait ?? { state: 'supervised', reason: sup.reason }, now())
      }
      // The launcher may already know why, and know that a restart cannot fix it (review F2): hoai
      // writes claude-login-expired when the shared Claude login failed and does NOT relaunch. That is
      // reported as the login it is (the Helper reads Signed out), never restarted, never "never connected".
      const explained = decideDeafExplained({
        outcome: launchOutcome,
        statusAtMs: typeof statusMtimeMs === 'number' ? statusMtimeMs : null,
        claudeStartedAtMs: channel.probe?.newestStartedAtMs ?? null,
      })
      if (explained) {
        if (!(prev?.state === 'failed' && String(prev?.reason ?? '').startsWith(CLAUDE_LOGIN_EXPIRED_OUTCOME))) {
          log(`keep-alive ${id}: no live channel, and its launcher says the Claude login failed (${CLAUDE_LOGIN_EXPIRED_OUTCOME}); not restarted, sign in with /login`)
        }
        const { missingFiles: _m, ...rest } = withoutDeafLook(prev) ?? {}
        return advanceAgentRecord(rest, explained, now())
      }
      // Seen deaf once is not enough to act on (review F1, a laptop waking from sleep): the verdict
      // must still hold on a sweep CHANNEL_DEAF_CONFIRM_MS later, with no gap between the looks.
      const look = decideDeafConfirmed({ sinceMs: prev?.deafSince ?? null, seenAtMs: prev?.deafSeenAt ?? null, now: now() })
      const { deafLiveSince: _was, ...looked } = prev ?? {}
      const stamped = { ...looked, deafSince: iso(look.sinceMs), deafSeenAt: iso(look.seenAtMs) }
      if (!look.confirmed) {
        if (look.sinceMs === look.seenAtMs) {
          log(`keep-alive ${id}: no live channel seen (${channel.verdict.reason}); acting only if a sweep ${Math.round(CHANNEL_DEAF_CONFIRM_MS / 60_000)} min from now still sees it`)
        }
        if (prev?.target === CHANNEL_DEAF_TARGET && prev.state === 'failed') return advanceAgentRecord(stamped, { state: 'failed', reason: prev.reason }, now())
        return advanceAgentRecord(stamped, taskWait ?? { state: 'supervised', reason: sup.reason }, now())
      }
      prev = stamped
      deaf = channel
      probe = channel.probe
      pending = { kind: CHANNEL_DEAF_KIND, target: CHANNEL_DEAF_TARGET, reason: CHANNEL_DEAF_OUTCOME }
      logDeaf(channel, prev)
    }

    if (pending.kind === 'upgrade_pending' && !supervisorV2At(installed.pluginRoot, fs)) {
      return advance(prev, { state: 'upgrade_pending', reason: 'supervisor_v2_unavailable' })
    }
    // An upgrade is a reinstall, which needs the folder; without one it is
    // reported, and spends neither an attempt nor this sweep's one restart.
    if (pending.kind === 'upgrade_pending' && !row.cwd) {
      return advance(prev, { state: 'upgrade_pending', reason: 'no_known_folder' })
    }
    const sameTarget = prev?.target === pending.target
    const attempts = sameTarget && Number.isInteger(prev?.attempts) ? prev.attempts : 0
    const base = { ...(prev ?? {}), target: pending.target, attempts }
    // The update deadline: since when this build has waited (the record's own since for this target, or when it
    // landed), and when the wait ends. Carried on the record and in the heartbeat while it waits.
    if (pending.kind === 'update_pending') {
      // Still behind on the last sweep (a settled or just restarted agent is not): a newer release keeps the clock.
      const prevBehind = Boolean(prev?.target) && prev.target !== CHANNEL_DEAF_TARGET && !['supervised', 'restarted'].includes(prev?.state)
      const sinceMs = pendingSinceMs({
        prevBehind: prevBehind && (typeof prev?.pendingSince === 'string' || sameTarget),
        prevSince: prev?.pendingSince ?? (sameTarget ? prev?.since : null),
        target: pending.target,
        installedVersion: installed.version,
        landedAtMs: installed.landedAtMs,
        now: now(),
      })
      base.pendingSince = iso(sinceMs)
      base.deadlineAt = iso(deadlineAtMs({ sinceMs, localHour: localHour() }))
    }
    /** Set when the deadline let this restart through: the jobs it ends are recorded before it runs. */
    let deadline = null
    // D4: a person's own claude that the canonical supervisor waits behind has
    // no launcher of ours to restart it, so the update waits for that session
    // to end (run.sh then takes over on the installed version) and spends no
    // attempt. An UPGRADE still goes ahead at a safe moment: reinstalling the
    // waiting supervisor never touches the person's session, and it makes the
    // takeover a generation 2 one (resuming the pin) instead of a fresh one.
    if ((pending.kind === 'update_pending' || pending.kind === CHANNEL_DEAF_KIND) && waitingBehindManualSession(row)) {
      return advance(base, { state: 'waiting_idle', reason: 'manual_session' })
    }
    // F4, the Windows twin of D4: the task's launcher is dead but the agent's
    // claude still runs (an orphan, or a person's own). `schtasks /Run` would
    // start a second session on the same pin beside it (hoai-core has no
    // incumbent wait on win32), so the update waits, spends no attempt, and
    // lands with the task start once that session ends. A claude of the agent
    // the table lists with no live daemon is the same wait (board row 69337efa).
    if (windowsTask && !row.launcherLive && (liveDaemonPid(row) !== null || taskWait?.reason === 'session_without_launcher')) {
      return advance(base, { state: 'waiting_idle', reason: 'session_without_launcher' })
    }
    // G11: a keepalive that is declared but not verified (its claude between
    // two relaunches, or its marker not yet naming the new one) still owns the
    // restart, and an unverified marker never aims a SIGTERM. Every other tier
    // would race its loop (a service kick orphans its tmux claude, a recipe
    // launch starts a second session), so the update waits for it to verify.
    if ((pending.kind === 'update_pending' || pending.kind === CHANNEL_DEAF_KIND) && row.keepaliveDeclared && !row.keepalive) {
      return advance(base, { state: pending.kind, reason: 'keepalive_unverified' })
    }
    // The agent's own limits first, whatever it is doing right now: a spent
    // target stays `failed`, it does not flip back to waiting_idle while busy.
    // An update restart (the deadline's, an idle one, a reinstall) is stamped on its own field (lastUpdateRestartAt):
    // the update restarts after it wait their 30 min, and a recovery (a deaf channel, the check up) never waits on it.
    const lastRestartMs = isUpdateKind(pending.kind) ? newestMs(prev?.lastRestartAt, prev?.lastUpdateRestartAt) : msOf(prev?.lastRestartAt)
    const budget = decideRestartBudget({ now: now(), lastRestartAtMs: lastRestartMs, attempts, pendingKind: pending.kind })
    if (!budget.allowed) return advance(base, { state: budget.state, reason: budget.reason })
    probe = probe ?? (await observe(row, agentState, fresh))
    // A deaf channel's session is reachable by nobody: its recent activity does not hold the restart (deafwatch).
    const safe = decideSafeMoment({ running: probe.running, stateFresh: fresh, state: agentState, descendants: probe.descendants, activityMs: probe.activityMs, now: now(), deafChannel: pending.kind === CHANNEL_DEAF_KIND })
    if (!safe.safe) {
      // A never idle agent (a job that never ends, people talking to it all day) still loads its update: past the
      // deadline, a job or activity inside the quiet window no longer holds it, and it goes between turns.
      const overdue = pending.kind === 'update_pending' && (safe.reason === 'background_job' || safe.reason === 'recent_activity')
        ? await deadlineFor(row, agentState, fresh, probe, base)
        : null
      if (!overdue?.due) return advance(base, { state: 'waiting_idle', reason: overdue?.reason ?? safe.reason })
      deadline = { held: safe.reason }
    }
    // An update or an upgrade must not stop a running thread turn or By the way fork. Here, not in the safe moment: a
    // recovery restart shares that, and a stuck session must not wait for a thread.
    if (fresh && agentState?.threadWork > 0) return advance(base, { state: 'waiting_idle', reason: 'thread_work' })
    const gate = decideRestartGate({ now: now(), lastRestartAtMs: lastRestartMs, attempts, restartsThisSweep, pendingKind: pending.kind })
    if (!gate.allowed) return advance(base, { state: gate.state, reason: gate.reason })
    // F6: the keepalive tier's SIGTERM is the one kill this sweep can send, and
    // the row was read when the sweep started, before any install or restart
    // ran. Its claude is verified again now; one that stopped being this
    // agent's meanwhile (exited, its pid reused) is never signalled, and the
    // update waits for the loop to verify again, spending no attempt.
    if ((pending.kind === 'update_pending' || pending.kind === CHANNEL_DEAF_KIND) && usesKeepaliveTier(row)) {
      const again = verifyKeepaliveMarker({
        platform,
        home,
        assistantId: id,
        readFile: (path) => fs.readFile(path),
        pidAlive,
        execSync,
        now: now(),
        uid: Number.isInteger(ctx.uid) ? ctx.uid : null,
        cwd: row.cwd,
        agentStatePath: joinDir(row.pluginStateDir, AGENT_STATE_FILE_NAME),
      })
      if (!again) return advance(base, { state: pending.kind, reason: 'keepalive_unverified' })
      row = { ...row, keepalive: again }
    }

    // F5: a service restart on Linux (and an upgrade, whose reinstall restarts
    // the active unit) kills the unit's whole cgroup, not only claude. A job
    // orphaned out of claude's tree is still in it, so it is judged here
    // against the group, before anything is spent.
    const table = await processes()
    let launcherServiceChild = row.supervisor === 'service' && row.launcherLive ? launcherIsServiceChild({ agent: row, fs, processes: table.ok ? table.processes : null, platform }) : false
    const tier = pending.kind === 'upgrade_pending' ? 'reinstall' : restartTierFor(row, { platform, launcherServiceChild, uid: Number.isInteger(ctx.uid) ? ctx.uid : null })
    /** Jobs in the unit's group outside claude's tree: past the deadline they end with the unit, recorded like the rest. */
    let groupStrays = []
    if (platform === 'linux' && row.service?.kind === 'systemd' && (tier === 'reinstall' || tier === 'service')) {
      const unit = await unitStrays(row, probe)
      if (!unit.ok) return advance(base, { state: 'waiting_idle', reason: 'process_tree_unreadable' })
      // A stray in the group of a unit whose OWN hoai is live (the only reason
      // this tier is 'service' and not the marker) takes the marker instead,
      // the tmux job precedent (launcherIsServiceChild): the marker SIGTERMs
      // only claude, whose tree the safe moment cleared, and the stray lives on.
      // Waiting for it was waiting for good: a gpg-agent or an ssh
      // ControlPersist master the agent's Bash tool left behind never exits,
      // so the update never landed. Only a reinstall, or a service restart
      // with no live hoai to take the marker, still waits for the group.
      if (unit.strays.length > 0 && tier === 'service' && launcherServiceChild) launcherServiceChild = false
      else if (unit.strays.length > 0 && !deadline) {
        // The safe moment saw no job in claude's tree, but the group has one. Past the deadline it ends with the
        // unit like any other job; before it, the update waits as it always did.
        const overdue = pending.kind === 'update_pending' ? await deadlineFor(row, agentState, fresh, probe, base) : null
        if (!overdue?.due) return advance(base, { state: 'waiting_idle', reason: overdue?.reason ?? 'background_job' })
        deadline = { held: 'background_job' }
        groupStrays = unit.strays
      } else if (unit.strays.length > 0) groupStrays = unit.strays
    }

    // A deadline restart keeps the computer's protocol (lib/idle-update.mjs): it needs a way back (the build the
    // agent runs, still on disk), and the computer's word that this agent may go onto the target now (not held bad,
    // the lease free, the canary first). Read only here; taken after the last await, right before the restart.
    let wayBack = null
    if (deadline) {
      wayBack = wayBackFor(row, agentState, installed)
      if (!wayBack) return advance(base, { state: 'waiting_idle', reason: 'no_way_back' })
      const computer = decideComputerRestart({ assistantId: id, target: pending.target, machineDir: idleMachineDir(), fs: idleFs, now: now() })
      if (!computer.ok) return advance(base, { state: 'waiting_idle', reason: computer.reason })
    }
    // The jobs the deadline restart ends, read now (the last of the sweep's awaits); written only once every wait
    // below is behind it.
    const stoppedJobs = deadline ? await gatherStoppedJobs(id, probe, groupStrays, agentState, pending.target) : null

    // A fresh start never requests another restart (agent 909, 2026-10-12
    // 17:17:10): the listing above can take seconds, and a person's marker may
    // have restarted the agent meanwhile. Asked after the last await, before
    // anything is spent, on everything read again now.
    const freshStartNow = () => {
      const launchStartedAt = parseLaunchRecipe(fs.readFile(joinDir(row.stateDir, LAUNCH_RECIPE_FILE_NAME)))?.startedAt
      const launchStartedMs = launchStartedAt ? Date.parse(launchStartedAt) : Number.NaN
      return decideFreshStart({
        now: now(),
        // A deaf channel was judged on a claude already past its start grace: that grace is the window.
        windowMs: pending.kind === CHANNEL_DEAF_KIND ? CHANNEL_START_GRACE_MS : fresh && agentState?.turnSignal === TURN_SIGNAL_HOOKS ? QUIET_WINDOW_MS : LEGACY_QUIET_WINDOW_MS,
        judgedDaemonPid,
        liveDaemonPid: liveDaemonPid(row),
        launchStartedAtMs: Number.isFinite(launchStartedMs) ? launchStartedMs : null,
        newestClaudeStartedAtMs: probe?.newestStartedAtMs ?? null,
        markerMtimeMs: fs.stat(joinDir(row.stateDir, RESTART_MARKER_FILE_NAME))?.mtimeMs ?? null,
        markerTier: pending.kind !== 'upgrade_pending' && restartTierFor(row, { platform, launcherServiceChild, uid: Number.isInteger(ctx.uid) ? ctx.uid : null }) === 'marker',
      })
    }
    const freshStart = freshStartNow()
    if (!freshStart.proceed) {
      log(`keep-alive ${id}: ${pending.reason} (target ${pending.target}), not restarting: ${freshStart.reason}`)
      return advance(base, { state: 'waiting_idle', reason: freshStart.reason })
    }

    // An update restart has its own stamp: the recovery stamp (lastRestartAt) stays the last recovery's, so an update
    // restart that fails never holds the recovery it may need (a deaf channel, the check up) for 30 min.
    const spend = () => isUpdateKind(pending.kind)
      ? { ...base, attempts: attempts + 1, lastUpdateRestartAt: iso(now()) }
      : { ...base, attempts: attempts + 1, lastRestartAt: iso(now()) }
    // The agent's lease and the attempt on disk come first: both can wait on another Helper. A hold below gives the
    // attempt back when the sweep publishes. An upgrade's installer writes its own checkpoint as it dispatches.
    if (!await claimStart()) return null
    if (pending.kind !== 'upgrade_pending') await checkpoint(id, advance(spend(), { state: pending.kind, reason: 'restarting' }))

    // The session as it is now: a message taken in while the sweep waited on tmux, the process table, the jobs'
    // folders, the server or the service manager started a turn, and that turn is never cut. The same rule the
    // restart was let through on, on the state, the activity and the marker read now. Null when it may go ahead.
    let stateNow = null
    const holdNow = () => {
      const started = freshStartNow()
      if (!started.proceed) return { state: 'waiting_idle', reason: started.reason }
      stateNow = parseAgentState(fs.readFile(joinDir(row.pluginStateDir, AGENT_STATE_FILE_NAME)), id)
      const freshNow = isAgentStateFresh(stateNow, { now: now(), pidAlive })
      if (deadline) {
        const markerNow = fs.stat(joinDir(row.stateDir, RESTART_MARKER_FILE_NAME))?.mtimeMs
        const again = decideDeadlineMoment({
          now: now(),
          sinceMs: msOf(base.pendingSince),
          localHour: localHour(),
          autoUpdateEnabled: updatesOffFor(row, stateNow) ? false : true,
          stateFresh: freshNow,
          state: stateNow,
          activityMs: activityFor(row, stateNow),
          markerPending: typeof markerNow === 'number' && Number.isFinite(markerNow) && now() - markerNow < MARKER_PENDING_MS,
          treeReadable: true,
          // Asked of tmux above (deadlineFor): a person attached held the restart there.
          personAttached: false,
        })
        if (!again.due) return { state: 'waiting_idle', reason: again.reason ?? 'turn_in_flight' }
      } else {
        const again = decideSafeMoment({ running: probe.running, stateFresh: freshNow, state: stateNow, descendants: probe.descendants, activityMs: activityFor(row, stateNow), now: now(), deafChannel: pending.kind === CHANNEL_DEAF_KIND })
        if (!again.safe) return { state: 'waiting_idle', reason: again.reason }
      }
      if (isUpdateKind(pending.kind) && freshNow && stateNow?.threadWork > 0) return { state: 'waiting_idle', reason: 'thread_work' }
      // Restarting an agent that is not running is starting it (decideSafeMoment lets only true and false through).
      const tooOld = listHold(probe.running !== true)
      return tooOld ? { state: pending.kind, reason: tooOld } : null
    }
    const early = holdNow()
    if (early) return advance(base, early)

    // The restart asks this right before its signal, with nothing awaited in between.
    // The deadline restart ends the agent's background jobs: each is written down first, so its next session is
    // told which to start again. One that cannot be written down is not ended. Then the computer's lease and canary
    // and the agent's record (no record, no restart).
    let claim = null
    let held = null
    const lastLook = () => (held = holdNow() ?? (deadline && !claim?.ok ? takeComputer() : null))
    function takeComputer() {
      const kept = writeStoppedJobs(row, stoppedJobs)
      if (!kept.ok) {
        log(`keep-alive ${id}: update deadline reached, but the background jobs could not be recorded (${kept.error}); waiting`)
        return { state: 'waiting_idle', reason: 'jobs_unrecorded' }
      }
      claim = claimComputerRestart({
        assistantId: id,
        target: pending.target,
        from: wayBack.from,
        fromRoot: wayBack.fromRoot,
        installMethod: wayBack.installMethod,
        pin: stateNow?.sessionId ?? row.sessionId ?? null,
        nonce: `watcher-${id}-${now()}`,
        machineDir: idleMachineDir(),
        recordPath: joinDir(row.stateDir, IDLE_UPDATE_FILE_NAME),
        fs: idleFs,
        now: now(),
        log: (line) => log(`keep-alive ${id}: ${line}`),
      })
      if (!claim.ok) {
        dropStoppedJobs(row)
        return { state: 'waiting_idle', reason: claim.reason }
      }
      const waitedMin = Math.round((now() - (msOf(base.pendingSince) ?? now())) / 60_000)
      log(`keep-alive ${id}: update deadline: ${pending.target} has waited ${waitedMin} min (held by ${deadline.held}); restarting between turns, ${kept.count} background job${kept.count === 1 ? '' : 's'} recorded for its next session${claim.canaryN ? `, canary ${claim.canaryN} for this computer` : ''}`)
      return null
    }
    // Held at the last look: no session was touched, so neither the attempt nor the sweep's one restart is spent.
    const giveBack = () => {
      restartsThisSweep -= 1
      log(`keep-alive ${id}: ${pending.reason} (target ${pending.target}), not restarting: ${held.reason}`)
      return advance(base, held)
    }

    // Act: at most one per sweep, counted before the attempt so a throw still counts.
    restartsThisSweep += 1
    const restartedAtMs = now()
    let acted = spend()
    let how
    if (pending.kind === 'upgrade_pending') {
      const attempt = await installForRow(row, acted, undefined, null, undefined, lastLook)
      if (!attempt.result) return advance(base, attempt.gate)
      if (held) return giveBack()
      const { result } = attempt
      acted = attempt.record
      afterEffect()
      for (const note of result.notes ?? []) log(`keep-alive ${id}: ${note}`)
      log(`keep-alive ${id}: ${pending.reason}, reinstall ${result.ok ? 'ok' : `FAILED (${result.message})`}`)
      if (!result.ok) return advance(acted, { state: 'failed', reason: reason(`reinstall_failed:${result.message}`) })
      how = 'reinstall'
    } else {
      // The tier judged above (the service's own live hoai or a person's), on
      // the listing this safe moment was judged on: never a second ps. Kept
      // online through it (F8): a service restart waits for the unit to stop,
      // up to systemd's 90 s, past the backend's 60 s ack window, and its
      // command is bounded by the same RESTART_EXEC_TIMEOUT_MS.
      const out = await whileOnline(restartAgent(row, {
        startLease, processes: table.ok ? table.processes : null,
        launcherServiceChild,
        platform,
        pluginRoot: installed.pluginRoot,
        nodePath: ctx.nodePath,
        fs,
        exec,
        spawnDetached: ctx.spawnDetached,
        now,
        env,
        uid: ctx.uid,
        hasTmux: ctx.hasTmux,
        hasScript: ctx.hasScript,
        hasCommand: ctx.hasCommand,
        kill: ctx.kill,
        pidAlive,
        lastLook,
      // The restart's read-backs (a task's two probes, a job's or unit's one) come before the act, each
      // bounded; a task start may read the new name back and /Run it once more (round 2 L12).
      }), 5 * RESTART_EXEC_TIMEOUT_MS)
      afterEffect()
      if (held) return giveBack()
      for (const note of out.detail?.notes ?? []) log(`keep-alive ${id}: ${note}`)
      log(`keep-alive ${id}: ${pending.reason} (target ${pending.target}), restart via ${out.how} ${out.ok ? 'ok' : `FAILED (${out.message})`}`)
      if (!out.ok) {
        // No session moved: the attempt is on the record as failed, its canary voided and the lease given back.
        if (claim?.ok) abandonComputerRestart({ assistantId: id, target: pending.target, nonce: claim.nonce, machineDir: idleMachineDir(), recordPath: joinDir(row.stateDir, IDLE_UPDATE_FILE_NAME), fs: idleFs, now: now() })
        return advance(acted, { state: 'failed', reason: reason(`restart_failed:${out.message}`) })
      }
      how = out.how
    }
    const verified = await verifyAgent(row, { restartedAtMs, fs, now, sleep: onlineSleep, timeoutMs: ctx.verifyTimeoutMs, requestProbe: true, log })
    afterEffect()
    log(`keep-alive ${id}: verify ${verified.ok ? 'live' : `FAILED (${verified.message})`}`)
    // The session a deadline restart moved onto the build did not come up live: on the computer's record as this
    // attempt's silence, which holds the build here for a day and latches it bad on a second one. Never bad at once
    // on a 2 min probe. Its record stays asked for: a daemon of the build that boots after all validates itself (and
    // takes the silence back) or goes back, and hoai goes back for one that never reports in.
    if (deadline && !verified.ok && claim?.ok && noteComputerRestartSilent({ assistantId: id, target: pending.target, nonce: claim.nonce, machineDir: idleMachineDir(), fs: idleFs, now: now() })) {
      log(`keep-alive ${id}: ${pending.target} held on this computer for a day: the deadline restart onto it did not come up live`)
    }
    return advance(acted, verified.ok ? { state: 'restarted', reason: deadline ? `${UPDATE_DEADLINE_REASON}:${how}` : how } : { state: 'failed', reason: reason(verified.message) })
  }

  /**
   * deafwatch for every agent: one look at an agent that is NOT cleared. A retest
   * stopped only the channel process of an agent outside the keep-alive list and the watcher never
   * noticed, because the sweep kept only cleared ids before it looked, and looked at nobody with the
   * switch off. The look reads files and this sweep's one process listing, and nothing else: no install,
   * no launcher or task check, no restart, no probe, and it spends none of the sweep's gates. A beacon
   * that beat inside the fresh window is a live channel whatever else is seen (decideChannelDeaf's first
   * rule), so that is answered from the file alone and a healthy agent never costs a listing.
   */
  // Why a watched agent is not restarted: it is not cleared, or (no answer and no young cache) nobody here
  // knows who is, which the reason and the log line then say instead of guessing.
  const listKnown = consent.source !== 'none'
  const hold = listKnown ? NOT_CLEARED_HOLD : CONSENT_UNKNOWN_HOLD
  // `looked`: this look SAW the agent fine (its channel is live, or the listing shows for certain that no
  // claude of it runs), so the Helper may treat it as any agent it can see. Anything else settles nothing:
  // a run of deaf looks, a start still in its grace, a daemon that never beaconed, a listing that cannot be
  // read, and any claude this look could not see or prove (see surelyNoClaude).
  /**
   * No claude of this agent runs, for certain: every command line in the listing could be read (Windows
   * shows none for an elevated process, and that one may be the agent's claude), every claude this user
   * could own is proven ANOTHER agent's by that agent's stamp (lib/claude-stamp.mjs: exactly one stamp
   * matches it, pid and start time, and it names another agent; a claude not proven anyone's may still be
   * this one), and no process of record of the agent still runs without a claude visible above it
   * (sessionListed). With no claude at all no stamp is needed. Anything else (an older plugin that stamps
   * nothing, a person's own session, the desktop app) names nobody without a live channel: an agent nobody
   * keeps running then waits for the owner's Fix.
   */
  const surelyNoClaude = async (list, row, agentState) =>
    list.every((p) => p.command !== '') &&
    decideClaudesAccounted({ listing: list, claudes: ownClaudes(list), stamps: claudeStamps(), assistantId: row.assistantId }).ok &&
    (await sessionListed(row, agentState)) === false
  // Every listed agent's stamp, read once per sweep and only when a look needs it: files in the agents'
  // own state folders, never another process's command line or environment. A stamp that cannot be read
  // is no stamp (its claude then reads as nobody's), never a failed look for the other agents.
  let stampsRead = null
  const claudeStamps = () =>
    (stampsRead ??= inventory
      .map((row) => {
        try {
          return parseClaudeStamp(fs.readFile(joinDir(row.pluginStateDir, CLAUDE_STAMP_FILE_NAME)), row.assistantId)
        } catch {
          return null
        }
      })
      .filter(Boolean))
  const lookAtUncleared = async (row, prev) => {
    const byBeacon = decideChannelDeaf({ claudeRunning: true, claudeStartedAtMs: null, daemonLive: false, beaconAtMs: fs.stat(beaconPathFor(row))?.mtimeMs ?? null, now: now() })
    if (byBeacon.reason === 'live') return { ...decideWatchedDeaf({ prev, readable: true, channel: { verdict: byBeacon, missing: null }, explained: null, now: now(), hold }), channel: null, looked: true }
    const snap = await processes()
    if (!snap.ok) return { ...decideWatchedDeaf({ prev, readable: false, channel: null, explained: null, now: now(), hold }), channel: null, looked: false }
    const agentState = parseAgentState(fs.readFile(joinDir(row.pluginStateDir, AGENT_STATE_FILE_NAME)), row.assistantId)
    const channel = await channelDeafness(row, agentState, { byFolder: false })
    const looked = channel === null ? await surelyNoClaude(snap.processes, row, agentState) : channel.verdict.reason === 'live'
    let explained = null
    if (channel?.verdict.deaf) {
      // The launcher may already know why, in a way a restart cannot fix (review F2): then that is what is reported.
      const statusPath = joinDir(row.stateDir, LAUNCH_STATUS_FILE_NAME)
      const statusMtimeMs = fs.stat(statusPath)?.mtimeMs
      explained = decideDeafExplained({
        outcome: parseLaunchStatusOutcome(fs.readFile(statusPath)),
        statusAtMs: typeof statusMtimeMs === 'number' ? statusMtimeMs : null,
        claudeStartedAtMs: channel.probe?.newestStartedAtMs ?? null,
      })
    }
    return { ...decideWatchedDeaf({ prev, readable: true, channel, explained, now: now(), hold }), channel, looked }
  }
  const watchUncleared = async () => {
    const records = {}
    const lookedIds = []
    for (const row of inventory) {
      const id = row.assistantId
      if (cleared.has(id) || swapping.has(id)) continue
      // An agent the owner stopped keeping running carries its run of deaf looks over, and nothing else.
      // Only from a sweep that had the switch on: with it off the cleared records are frozen as they were,
      // and a look frozen there must not start a run again that a later look ended.
      const prev = prior.watched[id] ?? (prior.enabled ? deafLookOf(prior.agents[id]) : null)
      let out
      try {
        out = await lookAtUncleared(row, prev)
      } catch (err) {
        // One agent's look never stops the sweep, and a look that failed is not a finding: what was known
        // stands. The failure is said once, not every minute: its text rides the record (`lookError`)
        // until a look works again (decideWatchedDeaf drops it) or the text changes.
        const message = reason(String(err?.message ?? err))
        if (prev?.lookError !== message) log(`keep-alive ${id}: deaf check failed: ${message}`)
        out = { record: { ...(prev ?? {}), lookError: message }, found: null, channel: null, looked: false }
      }
      if (out.looked === true) lookedIds.push(id)
      // One plain line per episode, on the look that first reports it (decideWatchedDeaf's `found`).
      if (out.found === 'deaf' && out.channel) log(watchedDeafLine(id, out.channel, listKnown))
      if (out.found === 'login') log(`keep-alive ${id}: no live channel, and its launcher says the Claude login failed (${CLAUDE_LOGIN_EXPIRED_OUTCOME}); not restarted, sign in with /login`)
      if (out.record) records[id] = out.record
    }
    return { records, looked: lookedIds }
  }

  // Before any act, so the looks share the listing the cleared agents are judged on and never wait behind an install.
  const looks = await watchUncleared()
  watched = looks.records
  const looked = lookedField(looks.looked)
  if (!consent.enabled) {
    const swapHealth = finishSwapHealth()
    // Never act when the switch is off (decision D2): agents and their supervisors stay as they are.
    await publish(swapHealth)
    // The owner's Show agent windows setting rides out on both branches: windows are not a keep-alive act.
    return { enabled: false, source: consent.source, agents: [], ...watchedField(watched, now()), ...swapHealth, ...looked, ...(stateError && { stateError }), showAgentWindows: consent.showAgentWindows === true, ...agentWindowsOf(consent) }
  }

  for (const row of rows) {
    // Commit the preceding observations before releasing their leases. A
    // frozen installer then holds only the agent it is actually repairing.
    if (leases.size) { await publish(); await releaseLeases(leases) }
    await acquire(row.assistantId, row.stateDir)
    if (!leases.has(row.assistantId)) continue
    await touch()
    // An agent the owner just started keeping running brings the run of deaf looks it was watched with,
    // so the first sweep that may restart it does not make it wait for a second confirmation.
    // The look it was watched with is last minute's; one on its cleared record can only be older (frozen
    // there while the switch was off), so the watched one wins.
    const current = readPrior()
    const known = current.agents[row.assistantId] ?? null
    const look = deafLookOf(current.watched[row.assistantId])
    const prev = look ? { ...(known ?? {}), ...look } : known
    let record, repair, evaluating = false
    const release = leases.get(row.assistantId)
    try {
      if (waits.has(row.assistantId)) continue
      const claimStart = async () => {
        const selection = repair ?? ordinaryStarts.get(row.assistantId)
        startLease = { dir: row.stateDir, verify: release.verify, verifySelection: selection?.verifySelection, afterDispatch: selection?.afterDispatch, recordLaunch: selection?.recordLaunch }
        if (repair?.installCodex) return true
        const journal = readEngineJournal(ctx, row.stateDir)
        const reason = journalReason(journal)
        if (reason) waits.set(row.assistantId, reason)
        return !reason && journal?.engine !== 'codex'
      }
      if (fs.exists(row.stateDir)) {
        release?.verify?.()
        const journal = readEngineJournal(ctx, row.stateDir)
        if (journal) {
          const reason = journalReason(journal)
          if (reason && !journal.discovering) { waits.set(row.assistantId, reason); continue }
          if (!rootHint) { waits.set(row.assistantId, 'Waiting for the engine supervision adapter.'); continue }
          try {
            const { superviseBoundEngine } = await adapter()
            const result = await superviseBoundEngine({ ...ctx, verifyLease: release?.verify, listHold: () => listHold(true) }, row, journal)
            if (result?.reason) waits.set(row.assistantId, result.reason)
            if (result?.ordinaryStart) ordinaryStarts.set(row.assistantId, result.ordinaryStart)
            else if (result?.verifyInstall) repair = result
            else if (result) {
              if (!result.state) continue
              const previous = { ...prev, engine: result.engine }
              record = advanceAgentRecord(previous, result, now())
            }
          } catch (error) {
            waits.set(row.assistantId, 'The bound engine service could not confirm its status or start.')
            continue
          }
        }
      }
      evaluating = true
      const ordinary = repair ? { ...row, supervisor: 'none', service: null } : row
      let previous = prev
      if (repair?.installCodex) previous = { ...prev, engine: 'codex' }
      else if (prev?.engine) {
        previous = { ...prev }
        delete previous.engine
      }
      record ??= await evaluate(ordinary, previous, claimStart, repair)
      if (!record) continue
    } catch (err) {
      if (!evaluating) { waits.set(row.assistantId, 'The engine swap lock or journal could not be read.'); continue }
      // From the act in flight when there was one, so its attempt still counts.
      record = advanceAgentRecord(inFlight.get(row.assistantId) ?? prev, { state: 'failed', reason: reason(`internal_error:${String(err?.message ?? err)}`) }, now())
    } finally {
      startLease = null
    }
    if (prev?.state !== record.state || prev?.reason !== record.reason) {
      log(`keep-alive ${row.assistantId}: ${record.state}${record.reason ? ` (${record.reason})` : ''}`)
    }
    next[row.assistantId] = record
  }
  const swapHealth = finishSwapHealth()
  await publish(swapHealth)
  const at = now()
  return {
    enabled: true,
    source: consent.source,
    agents: Object.keys(next)
      .sort((a, b) => Number(a) - Number(b))
      .slice(0, REPORT_MAX_AGENTS)
      .map((id) => reportEntry(id, next[id], at)),
    ...watchedField(watched, at),
    ...swapHealth,
    ...(stateError && { stateError }),
    ...looked,
    showAgentWindows: consent.showAgentWindows === true,
    ...agentWindowsOf(consent),
  }
}
