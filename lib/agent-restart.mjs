/**
 * agent-restart: restart ONE agent through the strongest restart authority
 * it has, per the ladder in design 1.5 / 7.4:
 *
 *   launcher-live   write ~/.bgos-agent/<id>/restart-requested.json ({}):
 *                   the live hoai supervisor (bin/hoai-core.mjs) sees the
 *                   marker, SIGTERMs claude and relaunches it RESUMING that
 *                   agent's own pinned session. Existence only, contents
 *                   ignored on the other side. Also taken for a SERVICE row
 *                   whose launcher is live (launcherLive) when that launcher
 *                   is a person's `hoai` the service waits behind (D4), the
 *                   Windows task's, or a non-canonical service's. The canonical
 *                   v2 service's OWN hoai restarts through the service instead
 *                   (launcherIsServiceChild), so hoai itself lands on the new code,
 *                   unless its tmux server holds anything else (a job the agent
 *                   started there with `tmux new-session -d`): run.sh's trap would
 *                   kill that whole server, so the marker again.
 *   keepalive       a bespoke keepalive script that declared itself in
 *                   ~/.bgos-agent/<id>/keepalive.json and VERIFIES (the script
 *                   alive, claudePid alive and named claude, and provably this
 *                   agent's: under the script, in the agent folder, or named by
 *                   the agent's own daemon; never a reused pid; lib/agent-inventory.mjs
 *                   verifyKeepaliveMarker): SIGTERM that claude and the script
 *                   relaunches it, exactly as the daemon's own ladder does
 *                   (lib/update-readiness.ts). Preferred over 'service': this
 *                   Mac's ai.bgos.session.<id> jobs run claude in a tmux session
 *                   that outlives a `kickstart -k` of the job, so a service
 *                   restart would kill the script, leave the old claude
 *                   running and the new job waiting behind it (design 5).
 *   task (win32)    the canonical agent task "HOAI Agent <id>"
 *                   (lib/agent-task-win32.mjs). Its launcher is hoai-core
 *                   --keep-alive: while it is live the marker above restarts
 *                   claude; when it is dead, `schtasks /Run /TN "HOAI Agent
 *                   <id>"` starts it again (design 4, Windows bullet).
 *   service         launchctl kickstart -k gui/<uid>/<label> on darwin,
 *                   systemctl --user restart <unit> on linux, where the label
 *                   or unit is the one lib/agent-inventory.mjs RESOLVED for
 *                   this agent: the always-on per-agent service from
 *                   bin/bgos-agent when that is what is installed, otherwise
 *                   whichever loaded job the platform reported as this
 *                   agent's supervisor (lib/service-supervision.mjs). Either
 *                   way the supervisor re-runs its own launch recipe.
 *   recipe          no live authority, but a validated launch recipe: start
 *                   `node <CURRENT pluginRoot>/bin/hoai-core.mjs` in the
 *                   recipe cwd. hoai-core then owns supervision (identity
 *                   from the folder pin, its own session pin, supervisor.json,
 *                   the dev-channels gate). It needs a pty or a console, and it
 *                   is ALWAYS HIDDEN (board row d133ddb2: every agent starts
 *                   hidden; a window is only a viewer beside it, opened by the
 *                   watcher's windows pass, lib/agent-windows.mjs):
 *                     posix   tmux new-session -d -s hoai-<id> -c <cwd> <node>
 *                             <core>, the launcher as words of its own (one
 *                             text would go through the person's shell and
 *                             its start files, RESTARTFIX5 finding 1), on a
 *                             server made for this one start
 *                             (newTmuxSocket), else script (-q /dev/null ...
 *                             on darwin, -qc "..." /dev/null on linux, which
 *                             only takes one text: run under SHELL=/bin/sh)
 *                             detached, also when tmux refuses the start, else
 *                             no_pty_available: never a visible Terminal or
 *                             terminal emulator
 *                     win32   wscript //B <statedir>\launch-hidden.vbs, which
 *                             runs "<node>" "<core>" in a console of window
 *                             style 0 (hidden) and does not wait, unattended as
 *                             this agent (HOAI_SUPERVISED, as the agent task's
 *                             own launcher does). Never cmd /k: that console
 *                             stayed open, empty, after the agent ended.
 *   none            manual_restart_required, named, never silent.
 *
 * The OWNER'S Restart (runOwnerRestartJob in lib/watcher-core.mjs) does not
 * rebuild a start from any of the above (RESTARTFIX5). It uses only the record
 * the agent's launcher wrote at its own boot (lib/start-record.mjs):
 * proveStartRecord checks that record against this computer now (the folder,
 * node and claude at the recorded paths, the launcher file, the account and
 * keys compared with what the Helper itself holds), startFromRecord makes
 * the start (record-tmux, record-script, record-hidden), and serviceMadeStart
 * says whether the agent's service or task is the one that made the recorded
 * start, unchanged. The recipe tier above is left to the keep-alive sweep.
 *
 * Landmine 3: NOTHING here passes --resume, --continue, --session-id or a
 * session id. The CURRENT plugin root (post-update) is used for the launch,
 * never the root recorded in the recipe (a marketplace update moves the
 * cache dir), falling back to the recipe's only when the caller has none.
 *
 * Plain JavaScript, node >= 18 builtins only, import-safe; every effect
 * (fs, exec, spawnDetached, tool presence) injected.
 */

import {
  LAUNCH_RECIPE_FILE_NAME,
  RESTART_MARKER_FILE_NAME,
  SESSION_ID_FILE_NAME,
  SUPERVISOR_FILE_NAME,
  agentServiceNamesFor,
  defaultPidAlive,
  joinDir,
  listPairedAssistantIds,
  parseLaunchRecipe,
  parseSupervisorFile,
  sameAgentHome,
  serviceLabel,
  serviceUnit,
  validAssistantId,
} from './agent-inventory.mjs'
import { readBackAgentService } from './agent-service.mjs'
import { agentTaskRegistration, runAgentTask } from './agent-task-win32.mjs'
import { pairingFromCredentials } from './agent-identity.mjs'
import { accountEnv } from './claude-account-id.mjs'
import { BRAIN_FETCH_TIMEOUT_MS, brainFingerprint, fetchClaudeCodeBrain } from './claude-code-brain.mjs'
import { checkAccountStart } from './helper-account-launch.mjs'
import {
  BRAIN_APPLIED_FILE_NAME,
  PAIRING_PATH_ENV,
  SESSION_ENV_NAMES,
  accountDifferences,
  accountIdentityOf,
  fingerprintFiles,
  providerOfBrainRecord,
  settingNamesIn,
  startEnvFromRecord,
} from './start-record.mjs'
import {
  AGENT_STATE_FILE_NAME,
  LAUNCH_STATUS_FILE_NAME,
  PAIRING_LOCK_FRESH_MS,
  SUPERVISOR_GENERATION_CURRENT,
  isAgentStateFresh,
  parseAgentState,
  parseLaunchStatusOutcome,
  parsePairingLock,
} from './keepalive-plan.mjs'
import { claudeCandidates, findClaudePidsByCwd, listProcesses, ownClaudesBelow, readFoldersTwice } from './process-tree.mjs'
import { readFolderIdentity, serviceRestartCommandForHandle } from './service-supervision.mjs'
import { joinRel, nodeExec, nodeFs, nodeSpawnDetached } from './watcher-bundle.mjs'
import { vbsString } from './win32-script-text.mjs'
import { existsSync, realpathSync } from 'node:fs'

/** @typedef {'marker' | 'keepalive' | 'service' | 'task' | 'recipe-tmux' | 'recipe-script' | 'recipe-hidden' | 'record-tmux' | 'record-script' | 'record-hidden' | 'none'} RestartHow */

/**
 * How long a service restart or task start command may run. `systemctl --user
 * restart` returns only once the unit has stopped (SIGTERM to its whole
 * cgroup, then up to TimeoutStopSec, 90 s by default, before SIGKILL) and
 * started again, and a hung user bus never returns; nodeExec's default timeout
 * is none, and the watcher's job loop and heartbeat wait on this call. Past
 * the 90 s stop, so a slow but finishing stop is not cut short.
 */
export const RESTART_EXEC_TIMEOUT_MS = 2 * 60_000

/** The only task names a win32 restart may address: built from a digits-only id
 *  by lib/agent-inventory.mjs agentServiceNames (this HOME's `home-<hid>` name,
 *  or the old one of an agent not renamed yet), re-checked here because it
 *  rides an argv into schtasks. */
const AGENT_TASK_NAME_RE = /^HOAI Agent \d+( home-[0-9a-f]{8})?$/

/**
 * The HOME an agent row belongs to: the inventory says so (listAgents rows
 * carry it); a row built elsewhere is read from its state dir
 * (<home>/.bgos-agent/<id>). Null when neither says.
 */
export function agentHomeOf(agent) {
  if (typeof agent?.home === 'string' && agent.home.trim()) return agent.home
  const m = /^(.+?)[\\/]\.bgos-agent[\\/]\d+[\\/]?$/.exec(String(agent?.stateDir ?? ''))
  return m ? m[1] : null
}

/** The tmux sockets an agent's own service server may be on: this HOME's, then the old `hoai-<id>` of a supervisor not renamed yet. */
export function agentTmuxSockets(agent, platform = process.platform) {
  const home = agentHomeOf(agent)
  const names = home ? agentServiceNamesFor(agent.assistantId, home, platform) : null
  return names ? [names.current.tmuxSocket, names.legacy.tmuxSocket] : [`hoai-${agent?.assistantId}`]
}

/** The hoai launcher inside a plugin root, in that root's separator style. */
export function hoaiCorePath(pluginRoot) {
  return joinRel(pluginRoot, 'bin/hoai-core.mjs')
}

/** POSIX single-quote shell quoting (safe for tmux / script -c / bash -c). */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`
}

/**
 * The immediate service restart command (mirror of lib/update-readiness.ts
 * serviceRestartCommand WITHOUT the self-restart delay: the watcher is not
 * the process being restarted). Null when the platform has no service, the
 * id is invalid, or darwin has no uid.
 *
 * `service` is the job lib/agent-inventory.mjs actually RESOLVED for this
 * agent (canonical or discovered); the restart is addressed to that job so it
 * goes back through the supervisor holding the agent, which then re-runs its
 * own launch recipe in its own working directory. Without one the canonical
 * bin/bgos-agent label/unit is used, which is what this did before discovery.
 */
export function serviceRestartCommand({ platform, assistantId, uid, service = null }) {
  // serviceRestartCommandForHandle owns the handle-safety rule; a second copy
  // of it here would mask the first, so neither could be proven by a test.
  if (service) return serviceRestartCommandForHandle({ kind: service.kind, handle: service.handle, uid })
  const id = validAssistantId(assistantId)
  if (!id) return null
  if (platform === 'linux') {
    return serviceRestartCommandForHandle({ kind: 'systemd', handle: serviceUnit(id), uid })
  }
  if (platform === 'darwin') {
    return serviceRestartCommandForHandle({ kind: 'launchd', handle: serviceLabel(id), uid })
  }
  return null
}

/** The win32 one shot launcher, in the agent's own state dir (~\.bgos-agent\<id>). */
export const HIDDEN_LAUNCHER_FILE_NAME = 'launch-hidden.vbs'

/** A quote cannot be embedded in the vbs launch line; WshShell.Run expands a %VAR%
 *  in it; a line break would end the vbs statement. Refused, never escaped. */
const WIN32_LAUNCH_LINE_UNSAFE_RE = /["%\r\n]/
const WIN32_FOLDER_UNSAFE_RE = /["\r\n]/

/**
 * The win32 one shot launcher: hoai-core once, in a console of window style 0
 * (hidden), and nothing waits on it. Pure ASCII whatever the paths hold
 * (vbsString). The environment is the agent task's (lib/agent-task-win32.mjs):
 * nobody can answer a prompt in a hidden console, so hoai-core runs unattended
 * as this agent and stops by name where it would otherwise wait for a person.
 * `args` follow the launcher file, each a word of its own (recipeLaunchCommand refuses one that cannot be).
 * @param {{ assistantId: string, cwd: string, nodePath: string, corePath: string, args?: readonly string[] }} params
 */
export function hiddenLauncherVbs({ assistantId, cwd, nodePath, corePath, args = [] }) {
  const line = [nodePath, corePath, ...args].map((word) => `"${word}"`).join(' ')
  return [
    `' HOAI agent ${assistantId}: start this agent's hoai launcher once, in a hidden console (no window).`,
    "' Generated by lib/agent-restart.mjs for an agent with no supervisor; wscript runs it with //B and nothing waits on it.",
    'Set shell = CreateObject("WScript.Shell")',
    "' Unattended, and for this agent only (bin/hoai-core.mjs SUPERVISED_ENV): nobody can answer a prompt in a hidden console.",
    'Set env = shell.Environment("PROCESS")',
    'env("HOAI_SUPERVISED") = "1"',
    `env("HOAI_SUPERVISED_ASSISTANT_ID") = "${assistantId}"`,
    `shell.CurrentDirectory = ${vbsString(cwd)}`,
    `shell.Run ${vbsString(line)}, 0, False`,
    '',
  ].join('\r\n')
}

/**
 * The environment the keep-alive sweep's start of a DOWN agent from its launch recipe runs with: the
 * Helper's, without anything of the Helper's own account or of a session, and with the Claude folder
 * the recipe names (none when it names none). It carries no key: the Helper has none of the agent's.
 * The owner's Restart never uses this: it starts from the agent's own start record (startFromRecord),
 * whose account is compared before anything is ended.
 * @param {Record<string, string | undefined> | undefined} env
 * @param {Record<string, any> | null | undefined} recipe
 * @returns {Record<string, string | undefined>}
 */
export function envForRecipe(env, recipe) {
  const next = accountEnv({ env: env ?? {} })
  for (const key of [...SESSION_ENV_NAMES, 'CLAUDE_CONFIG_DIR']) delete next[key]
  const dir = String(recipe?.claudeConfigDir ?? '').trim()
  if (dir) next.CLAUDE_CONFIG_DIR = dir
  return next
}

/** In the agent's state dir: the tmux server its last start from the launch record made. */
export const TMUX_SOCKET_FILE_NAME = 'tmux-socket'

/**
 * A tmux server of its own for one start, never used before: a server that already runs gives a new
 * session the environment IT was started with, so another agent's or person's Claude account and key.
 * It is not one of agentTmuxSockets: run.sh ends what it finds on those.
 */
function newTmuxSocket(agent, platform, now) {
  return `${agentTmuxSockets(agent, platform)[0]}-${Math.max(0, Math.floor(now)).toString(36)}`
}

/** The tmux server and session an agent started from its launch record runs in, or null (Show agent windows asks). */
export function recordedTmuxTarget(agent, fs) {
  const socket = String(fs.readFile(joinDir(agent.stateDir, TMUX_SOCKET_FILE_NAME)) ?? '').trim()
  return new RegExp(`^hoai-${agent.assistantId}-[a-z0-9-]+$`).test(socket) ? { socket, session: `hoai-${agent.assistantId}` } : null
}

/**
 * The pure launch command for a recipe restart, or null when no HIDDEN
 * mechanism is available on this host. `files` are written before the spawn
 * (the win32 launcher, in the agent's state dir).
 * @param {{ platform: string, assistantId: string, cwd: string, nodePath: string,
 *   pluginRoot: string, stateDir?: string | null, hasTmux?: boolean, hasScript?: boolean, tmuxSocket?: string | null,
 *   args?: readonly string[], shell?: string | null }} params
 * `tmuxSocket` is the server to make for it (newTmuxSocket), without the owner's ~/.tmux.conf, as run.sh does.
 * `args` follow the launcher file (a start record's `again`).
 *
 * NO SHELL stands between the starter and the launcher (review of round 4, finding 1): tmux given one
 * text runs it through the person's shell, and zsh then reads ~/.zshenv, where an account set for the
 * person replaced the one this start had just been handed. So tmux and the macOS `script` get the node,
 * the launcher and its arguments as separate words, which they run as they are. The Linux `script` only
 * takes a text and runs it through $SHELL: it gets /bin/sh for that one step (`env`), which reads no
 * start file for a text, and the text puts the start's own SHELL (`shell`) back before the launcher runs.
 * @returns {{ how: RestartHow, file: string, args: string[], spawnOpts: Record<string, unknown>, env?: Record<string, string>, files?: Array<{ path: string, content: string }> } | null}
 */
export function recipeLaunchCommand({ platform, assistantId, cwd, nodePath, pluginRoot, stateDir = null, hasTmux = false, hasScript = false, tmuxSocket = null, args = [], shell = null }) {
  const core = hoaiCorePath(pluginRoot)
  if (platform === 'win32') {
    if (!stateDir || !validAssistantId(assistantId)) return null
    if (WIN32_FOLDER_UNSAFE_RE.test(String(cwd)) || [nodePath, core, ...args].some((v) => WIN32_LAUNCH_LINE_UNSAFE_RE.test(String(v)))) return null
    const launcher = joinDir(stateDir, HIDDEN_LAUNCHER_FILE_NAME)
    return {
      how: 'recipe-hidden',
      file: 'wscript.exe',
      args: ['//B', launcher],
      spawnOpts: { cwd, windowsHide: true },
      files: [{ path: launcher, content: hiddenLauncherVbs({ assistantId, cwd, nodePath, corePath: core, args }) }],
    }
  }
  const words = [nodePath, core, ...args]
  const spawnOpts = { cwd, windowsHide: true }
  if (hasTmux) {
    return {
      how: 'recipe-tmux',
      file: 'tmux',
      args: [...(tmuxSocket ? ['-f', '/dev/null', '-L', tmuxSocket] : []), 'new-session', '-d', '-s', `hoai-${assistantId}`, '-c', cwd, ...words],
      spawnOpts,
    }
  }
  if (hasScript) {
    if (platform === 'darwin') return { how: 'recipe-script', file: 'script', args: ['-q', '/dev/null', ...words], spawnOpts }
    const own = String(shell ?? '').trim()
    const text = `${own ? `SHELL=${shellQuote(own)}; export SHELL` : 'unset SHELL'}; exec ${words.map(shellQuote).join(' ')}`
    return { how: 'recipe-script', file: 'script', args: ['-qc', text, '/dev/null'], spawnOpts, env: { SHELL: '/bin/sh' } }
  }
  // No visible Terminal or terminal emulator fallback any more: a window is a
  // viewer beside a running agent (lib/agent-windows.mjs), never its launch.
  return null
}

/** How long tmux may take to answer a start. It answers at once; one that hangs must not hold the restart. */
const TMUX_TIMEOUT_MS = 10_000

/**
 * The exit code of a start that returns at once (`tmux new-session -d`): null when it could not be run,
 * undefined when nothing says (no answer in time), which is no proof that it failed.
 * @param {{ exited?: Promise<number | null> } | null | undefined} spawned
 * @returns {Promise<number | null | undefined>}
 */
async function startExitCode(spawned) {
  if (!spawned?.exited) return undefined
  let timer
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(undefined), TMUX_TIMEOUT_MS)
  })
  try {
    return await Promise.race([spawned.exited, late])
  } finally {
    clearTimeout(timer)
  }
}

function firstLine(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0) ?? ''
}

/**
 * `{}` for a self update or the sweep, which stay under the launcher's cap of three an hour. The
 * owner's Restart says so (bin/hoai-core.mjs isOwnerRestartMarker) and is not held by it; that body is
 * renamed into place, because a launcher that reads it half written takes it for a self update.
 */
function writeRestartMarker(agent, fs, { requestedBy = null, now = Date.now } = {}) {
  const path = joinDir(agent.stateDir, RESTART_MARKER_FILE_NAME)
  try {
    if (requestedBy) {
      const body = JSON.stringify({ requestedBy, requestedAt: new Date(now()).toISOString() })
      if (typeof fs.rename === 'function') {
        fs.writeFile(`${path}.tmp`, body)
        fs.rename(`${path}.tmp`, path)
      } else fs.writeFile(path, body)
    } else fs.writeFile(path, '{}')
    return {
      ok: true,
      how: 'marker',
      message: 'restart marker written; the live hoai launcher relaunches the agent as itself',
      detail: { path },
    }
  } catch (err) {
    return { ok: false, how: 'marker', message: `restart marker write failed at ${path}: ${String(err?.message ?? err)}` }
  }
}

/**
 * The pid of this agent's LIVE daemon, or null: the writer of a fresh
 * agent-state.json, else the holder of its pairing lock (`<credentials>.lock`,
 * stamped every 5 s by every daemon since 0.38.6, a legacy one included). A
 * live daemon means a live claude: the daemon is claude's MCP child and ends
 * with it. Windows has no cwd lookup and hoai-core no incumbent wait there, so
 * this is what stops a `schtasks /Run` from starting a second session beside an
 * orphaned claude or a person's own (F4, decision D4).
 * @param {Record<string, any>} agent
 * @param {Parameters<typeof liveAgentDaemon>[1]} probe
 * @returns {number | null}
 */
export function liveAgentDaemonPid(agent, probe) {
  return liveAgentDaemon(agent, probe)?.pid ?? null
}

/**
 * liveAgentDaemonPid with the time its record was written (`atMs`: the state's updatedAt, or the
 * lock's heartbeat), so a caller can hold the pid to the start rule (process-tree.mjs
 * findAgentClaudePids `known`): a process that started after that time holds a reused pid, not
 * this agent's daemon (Windows hands pids out again within seconds).
 * `gone`: a session the caller has just ended (isGone); its records never name a live daemon.
 * @param {Record<string, any>} agent
 * @param {{ fs: { readFile: (path: string) => string | null }, now: number, pidAlive: (pid: number) => boolean, gone?: GoneSession | null }} probe
 * @returns {{ pid: number, atMs: number } | null}
 */
export function liveAgentDaemon(agent, { fs, now, pidAlive, gone = null }) {
  const state = agent?.pluginStateDir ? parseAgentState(fs.readFile(joinDir(agent.pluginStateDir, AGENT_STATE_FILE_NAME)), agent.assistantId) : null
  if (state && isAgentStateFresh(state, { now, pidAlive }) && !isGone(gone, state.pid, state.updatedAtMs)) return { pid: state.pid, atMs: state.updatedAtMs }
  const lock = agent?.credentialsPath ? parsePairingLock(fs.readFile(`${agent.credentialsPath}.lock`)) : null
  if (lock && Math.abs(now - lock.heartbeatAt) <= PAIRING_LOCK_FRESH_MS && pidAlive(lock.pid) && !isGone(gone, lock.pid, lock.heartbeatAt)) return { pid: lock.pid, atMs: lock.heartbeatAt }
  return null
}

/**
 * The process numbers of a session that was just ended, and when the last of them was seen dead
 * (lib/launcher-takeover.mjs endOldSession).
 * @typedef {{ pids: number[], atMs: number }} GoneSession
 */

/**
 * Does this record still name the session that was just ended? Its files outlive it, and the computer
 * may have given its number to another program by now, within seconds on Windows, so "is that number
 * alive" says nothing about it. Seen dead once, dead for good, as in lib/restart-handoff.mjs. Only a
 * record written since is a new session's, which may have been handed the old number itself.
 * @param {GoneSession | null | undefined} gone
 * @param {number | null | undefined} pid
 * @param {number | null | undefined} writtenAtMs when the record was written; unknown counts as before
 */
export function isGone(gone, pid, writtenAtMs) {
  return Boolean(gone) && gone.pids.includes(pid) && !(typeof writtenAtMs === 'number' && writtenAtMs > gone.atMs)
}

/** launch-status outcomes only a SUPERVISED hoai writes (its expect gate, at
 *  startup): a person's own hoai writes no launch-status at all, and run.sh
 *  writes `starting` before hoai runs and `waiting-for-incumbent` while it
 *  waits behind a hand-run session. */
const SUPERVISED_LAUNCH_OUTCOMES = new Set(['live', 'live-but-not-signed-in', 'no-live-marker'])

/** Is this command line the agent's own service process: its tmux server on
 *  the agent's socket (`hoai-<id>-home-<hid>`, or the old `hoai-<id>`: one
 *  socket or a list, agentTmuxSockets; as started, `tmux -L <socket> ...`, or as
 *  Linux shows it once tmux has set its title, `tmux: server (/tmp/tmux-<uid>/<socket>)`),
 *  or its `<statedir>/run.sh`? */
export function isOwnServiceProcess(command, socket, runSh) {
  if (isOwnTmuxServer(command, socket)) return true
  return String(command ?? '').trim().split(/\s+/).includes(runSh)
}

/** The tmux half of isOwnServiceProcess: the server on one of the agent's sockets. */
function isOwnTmuxServer(command, socket) {
  const sockets = (Array.isArray(socket) ? socket : [socket]).filter((s) => typeof s === 'string' && s)
  const text = String(command ?? '').trim()
  if (text.startsWith('tmux: server (') && sockets.some((s) => text.endsWith(`/${s})`))) return true
  const argv = text.split(/\s+/)
  const base = (argv[0] ?? '').slice((argv[0] ?? '').lastIndexOf('/') + 1)
  return base === 'tmux' && argv.some((arg, i) => sockets.some((s) => arg === `-L${s}` || (arg === '-L' && argv[i + 1] === s)))
}

/**
 * Does the agent's own tmux server hold anything besides the launcher's pane?
 * run.sh's trap kills that WHOLE server on a service restart, and an agent's
 * Bash tool that runs `tmux new-session -d ...` (its $TMUX names this server)
 * puts a job there, outside claude's tree where the job scan looks. Unknown
 * (no table) counts as yes; no tmux server above the launcher is no.
 */
function ownTmuxServerHoldsMore({ processes, pid, socket }) {
  if (!Array.isArray(processes)) return true
  const byPid = new Map(processes.map((p) => [p.pid, p]))
  const seen = new Set()
  for (let child = byPid.get(pid); child && !seen.has(child.pid); child = byPid.get(child.ppid)) {
    seen.add(child.pid)
    const parent = byPid.get(child.ppid)
    if (parent && isOwnTmuxServer(parent.command, socket)) return processes.some((p) => p.ppid === parent.pid && p.pid !== child.pid)
  }
  return false
}

/**
 * Is the LIVE hoai launcher (supervisor.json) this agent's own canonical
 * service's child, rather than a person's `hoai` the service waits behind,
 * so that restarting the SERVICE restarts it and nothing else of the agent's?
 * Any one of: supervisor.json says `supervised: true`; the launcher descends
 * from the agent's tmux server (socket `hoai-<id>`) or its run.sh; or
 * launch-status carries an outcome only a supervised launch writes, written
 * at or after this launcher armed. Nothing at all proves it: a person's.
 * And its tmux server holds nothing else (ownTmuxServerHoldsMore): else the
 * service restart would kill a job the marker leaves running.
 * @param {{ agent: Record<string, any>, fs: { readFile: (p: string) => string | null, stat?: (p: string) => { mtimeMs: number } | null },
 *   processes: Array<{ pid: number, ppid: number, command: string }> | null }} input
 */
export function launcherIsServiceChild({ agent, fs, processes, platform = process.platform }) {
  if (!launcherProvenServiceChild({ agent, fs, processes, platform })) return false
  const pid = parseSupervisorFile(fs.readFile(joinDir(agent.stateDir, SUPERVISOR_FILE_NAME)))?.pid
  return !ownTmuxServerHoldsMore({ processes, pid, socket: agentTmuxSockets(agent, platform) })
}

function launcherProvenServiceChild({ agent, fs, processes, platform }) {
  const supervisorPath = joinDir(agent.stateDir, SUPERVISOR_FILE_NAME)
  const raw = fs.readFile(supervisorPath)
  try {
    if (JSON.parse(raw ?? 'null')?.supervised === true) return true
  } catch {
    // junk is not a declaration
  }
  const pid = parseSupervisorFile(raw)?.pid
  if (pid && Array.isArray(processes)) {
    const byPid = new Map(processes.map((p) => [p.pid, p]))
    const socket = agentTmuxSockets(agent, platform)
    const runSh = joinDir(agent.stateDir, 'run.sh')
    const seen = new Set([pid])
    let current = byPid.get(pid)
    while (current) {
      const parent = byPid.get(current.ppid)
      if (!parent || seen.has(parent.pid)) break
      if (isOwnServiceProcess(parent.command, socket, runSh)) return true
      seen.add(parent.pid)
      current = parent
    }
  }
  const statusPath = joinDir(agent.stateDir, LAUNCH_STATUS_FILE_NAME)
  if (!SUPERVISED_LAUNCH_OUTCOMES.has(parseLaunchStatusOutcome(fs.readFile(statusPath)))) return false
  const statusAt = fs.stat?.(statusPath)?.mtimeMs
  const armedAt = fs.stat?.(supervisorPath)?.mtimeMs
  return typeof statusAt === 'number' && typeof armedAt === 'number' && statusAt >= armedAt
}

/** A canonical bin/bgos-agent service of generation 2 (run.sh starting hoai) on launchd or systemd. */
export function canonicalV2Service(agent, platform) {
  if (platform === 'win32') return false
  const service = agent.service
  if (service?.via !== 'canonical-file' || (service.kind !== 'launchd' && service.kind !== 'systemd')) return false
  return typeof agent.supervisorGeneration === 'number' && agent.supervisorGeneration >= SUPERVISOR_GENERATION_CURRENT
}

/**
 * Which tier restartAgent takes for this agent, in its own order, pure: the
 * sweep asks BEFORE it acts, because a service restart on Linux kills the
 * unit's whole cgroup and must first be judged against it (F5), while the
 * marker and keepalive tiers only ever touch claude.
 * @param {Record<string, any>} agent
 * @param {{ platform: string, launcherServiceChild?: boolean, uid?: number | null }} input
 * @returns {'marker' | 'keepalive' | 'task' | 'service' | 'recipe'}
 */
export function restartTierFor(agent, { platform, launcherServiceChild = false, uid = null }) {
  if (agent.supervisor === 'launcher-live') return 'marker'
  const keepalive = agent.keepalive
  if (keepalive && Number.isInteger(keepalive.claudePid) && keepalive.claudePid > 1) return 'keepalive'
  if (agent.supervisor === 'service' && agent.launcherLive && !(launcherServiceChild && canonicalV2Service(agent, platform))) return 'marker'
  if (agent.supervisor === 'service' && agent.service?.kind === 'schtasks') return 'task'
  // A service file with no runnable restart command (no uid on darwin): the
  // recipe, never a blind service call.
  if (agent.supervisor === 'service' && serviceRestartCommand({ platform, assistantId: agent.assistantId, uid, service: agent.service ?? null })) return 'service'
  return 'recipe'
}

/**
 * restartTierFor, with the process table it needs read when the caller has none: is the live launcher
 * its own service's child?
 * @param {Record<string, any>} agent
 * @param {Parameters<typeof restartAgent>[1]} deps
 */
export async function restartTierNow(agent, deps = {}) {
  const platform = deps.platform ?? process.platform
  const uid = deps.uid === undefined ? (typeof process.getuid === 'function' ? process.getuid() : null) : deps.uid
  let child = false
  if (agent.supervisor === 'service' && agent.launcherLive && !agent.keepalive && canonicalV2Service(agent, platform)) {
    if (typeof deps.launcherServiceChild === 'boolean') child = deps.launcherServiceChild
    else {
      let processes = Array.isArray(deps.processes) ? deps.processes : null
      if (!processes) {
        const listed = await listProcesses({ platform, exec: deps.exec ?? nodeExec(), env: deps.env ?? process.env })
        processes = listed.ok ? listed.processes : null
      }
      child = launcherIsServiceChild({ agent, fs: deps.fs ?? nodeFs(), processes, platform })
    }
  }
  return restartTierFor(agent, { platform, launcherServiceChild: child, uid })
}

const PLUGIN_GONE = 'the plugin it would start from is not on disk'

/** A pin a launcher takes for a conversation (mirror of bin/hoai-core.mjs isSessionIdLike). */
const SESSION_ID_RE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i

/** How long one version check of proveStartRecord may take: a node or a claude answers `--version` at once. */
export const PROVE_RUN_TIMEOUT_MS = 10_000

/** The plugin root a launcher file sits in (<root>/bin/hoai-core.mjs), or null. */
function pluginRootOfLauncher(file) {
  const m = /^(.+?)[\\/]bin[\\/]hoai-core\.mjs$/.exec(String(file ?? ''))
  return m ? m[1] : null
}

/** What a file answers to `--version`, or null. Run, not looked at: a file that is there can still fail to start. */
async function versionNow(file, { exec, env, platform, cwd }) {
  // An npm shim is a script for cmd.exe: it is not a program Windows can start on its own.
  const viaCmd = platform === 'win32' && /\.(cmd|bat)$/i.test(file)
  const result = await exec(viaCmd ? 'cmd.exe' : file, viaCmd ? ['/d', '/c', file, '--version'] : ['--version'], { timeoutMs: PROVE_RUN_TIMEOUT_MS, env, cwd })
  const said = String(result?.stdout ?? '')
  return result?.code === 0 && !result.timedOut && /\d+\.\d+/.test(said) ? said : null
}

const runsNow = async (file, run) => (await versionNow(file, run)) !== null

/** The oldest node the plugin runs on: package.json `engines.node` (test/record-restart.test.ts holds the two together). */
export const NODE_FLOOR = Object.freeze([22, 12, 0])

/** Is this `node --version` answer a node the plugin runs on? */
export function nodeVersionRuns(said) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(said ?? '').trim())
  if (!m) return false
  const have = m.slice(1, 4).map(Number)
  for (let i = 0; i < 3; i += 1) if (have[i] !== NODE_FLOOR[i]) return have[i] > NODE_FLOOR[i]
  return true
}

/** The `node` a PATH finds first, or null. */
function nodeOnPath(path, { platform, fs }) {
  const win = platform === 'win32'
  for (const dir of String(path ?? '').split(win ? ';' : ':')) {
    const file = dir.trim() ? (win ? `${dir.replace(/[\\/]+$/, '')}\\node.exe` : `${dir.replace(/\/+$/, '')}/node`) : ''
    if (file && fs.exists(file)) return file
  }
  return null
}

/**
 * The node a start from this record runs on NOW (RESTARTFIX6, the review's finding 4). The record names a
 * FILE, and a package manager keeps each version of node in a folder of its own
 * (/opt/homebrew/Cellar/node/26.0.0/bin/node): one upgrade and that file is gone, for every agent on the
 * computer, while a node runs on it as well as before. So a node is proven by RUNNING it, never by its
 * path: the recorded one first, then the one the agent's own PATH finds, then the Helper's own. One that
 * was not recorded passes only when it answers `--version` with a version the plugin runs on.
 * @returns {Promise<string | null>}
 */
async function nodeThatRuns(record, { run, fs, platform, nodePath }) {
  if (await runsNow(record.node, run)) return record.node
  const others = [nodeOnPath(record.path, { platform, fs }), String(nodePath ?? '').trim()].filter((file, i, all) => file && file !== record.node && all.indexOf(file) === i)
  for (const file of others) {
    if (nodeVersionRuns(await versionNow(file, run))) return file
  }
  return null
}

/** The native claude program by its name, the one thing a launcher's wait looks for (bin/hoai-core.mjs findIncumbentClaude). */
const NATIVE_CLAUDE_RE = /^(?:\S*[\\/])?claude(?:\s|$)/

/**
 * A claude that is open in the agent's folder and is not the agent's own (RESTARTFIX6, finding 5): a
 * person's, typed there to look at something. A launcher that starts in that folder waits for it to go
 * and gives up after a minute and a half (bin/hoai-core.mjs waitForIncumbent), and so does a service's
 * run.sh: with one there the agent is ended and nothing comes up. Its pid, or null.
 *   own       the agent's proven processes (`ownPids`: its launcher, its claude, its daemon) and
 *             every claude one of them started (lib/process-tree.mjs ownClaudesBelow), but not what
 *             runs under another supervisor they started: one of those in this folder is a no, as
 *             nobody here may end it;
 *   folder    read off the computer (lsof, /proc), compared as spelled and by its real path;
 *   unknown   a folder that cannot be read, asked twice, blocks nothing, as it does not block the
 *             launcher: these are the claudes of everybody on this computer, so a lookup that never
 *             works here would end the Restart button. (One of the agent's OWN whose folder nobody
 *             tells does stop a Restart: ownClaudesInFolder.) Windows has no such wait and no such lookup.
 * `spareMs`: the time the caller can give the second question, told how long the first one took
 * (RESTARTFIX10: a later look at this computer meets the same question, and may wait as long again).
 * Without it the second question takes its full limit.
 * @param {{ processes: Array<{ pid: number, ppid?: number | null, command: string, uid?: number | null }> | null | undefined,
 *   ownPids: number[], cwd: string, platform: string, exec: import('./watcher-bundle.mjs').Exec, uid?: number | null,
 *   realpath?: (path: string) => string, pidAlive?: (pid: number) => boolean, spareMs?: (firstTookMs: number) => number, now?: () => number }} p
 * @returns {Promise<number | null>}
 */
export async function otherClaudeInFolder({ processes, ownPids, cwd, platform, exec, uid = null, realpath = realpathSync, pidAlive = defaultPidAlive, spareMs, now = Date.now }) {
  if (platform === 'win32' || !Array.isArray(processes)) return null
  // The agent's own: its proven processes, and every claude one of them started, by the one rule the
  // ending of its session goes by (ownClaudesInFolder asks the same ownClaudesBelow). So a claude in
  // this folder that passes here is one that is ended with the session, and one that would not be ended
  // is a no here (RESTARTFIX7, the review's finding 4).
  const own = new Set(ownPids)
  for (const p of ownClaudesBelow(processes, processes.filter((p) => own.has(p.pid)))) own.add(p.pid)
  const isOwn = (p) => own.has(p.pid)
  const others = claudeCandidates(processes).filter((p) => NATIVE_CLAUDE_RE.test(String(p.command).trim()) && !isOwn(p) && (uid === null || p.uid == null || p.uid === uid))
  if (others.length === 0) return null
  const askedAtMs = now()
  const lookup = await readFoldersTwice({ platform, exec, pids: others.map((p) => p.pid), pidAlive, ...(spareMs ? { spareMs: () => spareMs(now() - askedAtMs) } : {}) })
  return findClaudePidsByCwd({ processes: others, cwds: lookup.cwds, cwd, realpath })[0] ?? null
}

/** How long the server may take to say which service an agent runs on: the launcher's own wait for it. */
export const CHOSEN_BRAIN_ASK_MS = BRAIN_FETCH_TIMEOUT_MS

/**
 * Which service the owner's choice gives this agent NOW (its Claude account, or a provider), asked of
 * the server the way its own launcher asks before every start (bin/hoai-core.mjs applyBrain): the same
 * question, with the agent's own pairing, read from the file its launcher reads it from. A launcher
 * whose last start ran on a provider starts nothing when it gets no answer, so the Helper asks first,
 * before it ends anything (RESTARTFIX7, the review's point 6); and the answer is what the claude that
 * comes back is held to (point 5).
 *
 * Only two things are kept of the answer: that there was one, and the provider's fingerprint
 * (lib/claude-code-brain.mjs brainFingerprint: no key and no address). The key in it is dropped here
 * and goes nowhere; the pairing rides in the one request header and is never said or written.
 * Never throws.
 * @param {{ assistantId: string | number, home: string | null, pairingPath?: string | null,
 *   fs?: { readFile: (path: string) => string | null }, fetch?: typeof fetch, env?: Record<string, string | undefined>, timeoutMs?: number }} p
 * `pairingPath`: the pairing file the agent was pointed at when it was started, when it was (its start
 * record's `logins`). `denied`: the server refused, which ends a launcher's own bridge too.
 * `timeoutMs`: how long the answer may take (CHOSEN_BRAIN_ASK_MS, the launcher's own wait, when not given).
 * @returns {Promise<{ ok: true, provider: string | null } | { ok: false, reason: string, denied: boolean }>}
 */
export async function chosenBrainNow({ assistantId, home, pairingPath = null, fs = nodeFs(), fetch: fetchImpl = globalThis.fetch, env = {}, timeoutMs = CHOSEN_BRAIN_ASK_MS }) {
  const id = String(assistantId ?? '').trim()
  const pairingAt = (path) => {
    try {
      return path ? pairingFromCredentials(fs.readFile(path), id, env) : null
    } catch {
      return null
    }
  }
  try {
    const dir = home ? joinDir(home, '.bgos-agent') : null
    const pairing = pairingPath ? pairingAt(pairingPath) : dir ? (pairingAt(joinDir(dir, `credentials-${id}.json`)) ?? pairingAt(joinDir(dir, 'credentials.json'))) : null
    if (!pairing) return { ok: false, reason: 'no-pairing', denied: true }
    const answer = await fetchClaudeCodeBrain({ ...pairing, assistantId: id, fetchImpl, timeoutMs })
    if (!answer.ok) return { ok: false, reason: String(answer.reason ?? 'no-answer'), denied: answer.denied === true }
    return { ok: true, provider: answer.brain.source === 'provider' ? brainFingerprint(answer.brain) : null }
  } catch (err) {
    return { ok: false, reason: String(err?.message ?? err).slice(0, 80), denied: false }
  }
}

/** The parts of the proof a no on which still leaves the agent's own launcher able to start its claude again. */
const LAUNCHER_STILL_CAN = new Set(['unnamed', 'other_claude', 'provider', 'account', 'window'])

/**
 * Rule 3 of lib/start-record.mjs. Before an agent is ended, its start record is proven to work NOW, and
 * what comes back on a yes is the very start that was proven (startFromRecord makes it, unchanged):
 *   folder    it is there, and still this agent's: what it names (its pin, or its .mcp.json, the two
 *             things a launcher reads) is this agent and no other;
 *   plugin    the launcher file the start runs: the plugin on this computer now (`pluginRoot`), else
 *             the one the record was started from. A marketplace update moves that folder, and landing
 *             on the plugin on disk is what a Restart is for;
 *   node      a node RUNS (`--version`): the recorded one, else another that the plugin runs on
 *             (nodeThatRuns). After a library upgrade a node file is still there and no longer starts;
 *             after a node upgrade it is gone and another runs;
 *   claude    the claude of the record runs, the same way;
 *   login     the Claude login the owner's choice gives its next start can be used. One question to the
 *             saved logins, for a launcher started as recorded (lib/helper-account-launch.mjs
 *             checkAccountStart: the launcher's own steps, with nothing written; it throws when that
 *             start would refuse). `login` is that the one chosen for the agent is gone since: that
 *             refuses EVERY start of its claude, its own live launcher's too, so it is a no on the whole
 *             Restart (RESTARTFIX7, the review's finding 3: the agent was ended and stayed down, with a
 *             healthy launcher as well). Not asked for a launcher with the saved logins switched off,
 *             which never looks at them;
 *   login_settings, login_instructions, login_files, login_conversation
 *             the same question: that login is there, and a start on it would still refuse. The launcher
 *             carries the owner's settings.json and CLAUDE.md, the plugin's registration and the
 *             conversation to it, reads its .claude.json, and stops when one of them cannot be (a
 *             CLAUDE.md that is a link, a settings.json or a .claude.json that is broken). As hard a no
 *             as a login that is gone (RESTARTFIX8, the review's finding 2; RESTARTFIX9, its finding 1);
 *   service_note the launcher's own note of which service its last start ran on can be read, when
 *             there is one: a launcher that cannot read it starts nothing, a live one included;
 *   provider  for an agent on a provider, the server says NOW which service it runs on (`chosenBrain`,
 *             from chosenBrainNow). A launcher started now that gets no answer starts nothing. Its own
 *             live launcher keeps the bridge it holds and may still be asked, unless the server
 *             REFUSED: that ends a live launcher's bridge too, and then nobody is asked;
 *   unnamed   a folder that names NO agent (its launcher was told which one in its environment, which
 *             nothing recorded) starts the right agent only where one agent is paired: a launcher
 *             counts them, and with two it cannot tell and quits (bin/hoai-core.mjs buildRunPlan). The
 *             Windows hidden start names the agent itself;
 *   other_claude  no claude that is not the agent's own is open in its folder (otherClaudeInFolder):
 *             every start would wait for that one, a service's too;
 *   account   COMPARED, not assumed: the environment this start gets is built (startEnvFromRecord) and
 *             its account read back from it, and that has to be the recorded one, folder and every key
 *             and provider setting. One the Helper does not hold cannot be handed on, and is named;
 *   window    something on this computer can start it hidden.
 * Any no: `ok: false`, with which one (`failed`) and why in plain words, and the caller ends nothing.
 * `base` says every part holds that a start by ANYBODY needs (folder, plugin, node, claude, login,
 * service_note, and a provider the server did not refuse): the agent's own launcher, which holds its
 * own account and its own name in memory, can then still be asked to start its claude again, even when
 * the Helper could not start it itself. Those parts are checked first, so a no on one of them is never
 * hidden behind a no that still lets a launcher be asked. `names`: the settings a no on the account is about.
 * Reads, a few `--version` runs and one look at where claude processes run; nothing of the agent is touched.
 * @param {Record<string, any>} agent its inventory row
 * @param {NonNullable<ReturnType<typeof import('./start-record.mjs').parseStartRecord>>} record
 * @param {Parameters<typeof restartAgent>[1] & { ownPids?: number[], realpath?: (path: string) => string, home?: string | null,
 *   checkAccountStart?: (question: Parameters<typeof checkAccountStart>[0]) => void, chosenBrain?: Awaited<ReturnType<typeof chosenBrainNow>> | null,
 *   spareMs?: (firstTookMs: number) => number }} deps
 * `processes` is the list of this computer's processes and `ownPids` the agent's own among them.
 * `chosenBrain` is the server's answer to chosenBrainNow, asked by the caller, who needs it afterwards too.
 * `spareMs`: what the caller's time allows the second question where other claudes run (otherClaudeInFolder).
 * @returns {Promise<{ ok: true, base: true, start: { cwd: string, nodePath: string, pluginRoot: string, args: string[], env: Record<string, string> } }
 *   | { ok: false, base: boolean, failed: 'folder' | 'plugin' | 'node' | 'claude' | 'login' | 'login_settings' | 'login_instructions' | 'login_files' | 'login_conversation' | 'service_note' | 'provider' | 'unnamed' | 'other_claude' | 'account' | 'window', why: string, names: string[] }>}
 */
export async function proveStartRecord(agent, record, deps = {}) {
  const platform = deps.platform ?? process.platform
  const fs = deps.fs ?? nodeFs()
  const exec = deps.exec ?? nodeExec()
  const hasCommand = deps.hasCommand ?? defaultHasCommand
  const no = (failed, why, names = [], base = LAUNCHER_STILL_CAN.has(failed)) => ({ ok: false, base, failed, why, names })

  if (!fs.exists(record.cwd)) return no('folder', `its folder ${record.cwd} is not there any more`)
  const declared = readFolderIdentity(record.cwd, fs.readFile)
  if (declared.conflict) return no('folder', `its folder ${record.cwd} names two different agents`)
  if (declared.id && declared.id !== String(agent.assistantId)) return no('folder', `its folder ${record.cwd} belongs to agent ${declared.id} now`)

  const roots = [String(deps.pluginRoot ?? '').trim(), pluginRootOfLauncher(record.argv[1])].filter(Boolean)
  const pluginRoot = roots.find((root) => fs.exists(hoaiCorePath(root)))
  if (!pluginRoot) return no('plugin', PLUGIN_GONE)

  const env = startEnvFromRecord({ record, env: deps.env ?? process.env })
  const run = { exec, env, platform, cwd: record.cwd }
  const node = await nodeThatRuns(record, { run, fs, platform, nodePath: deps.nodePath })
  if (!node) return no('node', `the node it runs on (${record.node}) does not run any more, and no other node on this computer runs in its place`)
  if (!record.claude) return no('claude', 'its start found no Claude Code, so there is none to check')
  if (!(await runsNow(record.claude, run))) return no('claude', `Claude Code (${record.claude}) does not run any more`)

  const home = deps.home ?? agentHomeOf(agent)
  // The login its next start takes, asked of the saved logins as a launcher started from this record
  // would ask: with its own Claude folder and the pairing file it is pointed at.
  if (home && record.logins && !record.logins.off) {
    const launch = {
      ...(record.own.configDir ? { CLAUDE_CONFIG_DIR: record.own.configDir } : {}),
      ...(record.logins.pairingPath ? { [PAIRING_PATH_ENV]: record.logins.pairingPath } : {}),
    }
    // One question, the launcher's own steps with nothing written: is the login there, and can a start use it?
    const inState = (name) => (agent.stateDir ? fs.readFile(joinDir(agent.stateDir, name)) : null)
    const ranLast = parseLaunchRecipe(inState(LAUNCH_RECIPE_FILE_NAME))
    const pin = String(inState(SESSION_ID_FILE_NAME) ?? '').trim()
    try {
      ;(deps.checkAccountStart ?? checkAccountStart)({
        home, cwd: record.cwd, env: launch, assistantId: agent.assistantId, launchEnv: launch, scriptDir: joinDir(pluginRoot, 'bin'),
        sessionId: SESSION_ID_RE.test(pin) ? pin : null,
        ...(ranLast?.cwd === record.cwd && ranLast.assistantId === String(agent.assistantId) ? { previousConfigDir: ranLast.claudeConfigDir } : {}),
      })
    } catch (err) {
      if (err?.part === 'login') return no('login', 'the Claude login chosen for it is not on this computer any more, so every new start of it would stop; choose a login for it in the app, then press Restart again')
      const words = err?.words ??'a file that goes with it cannot be carried over'
      return no(err?.part ?? 'login_files', `${words}, so every new start of it on the Claude login chosen for it would stop; mend that, or choose another login for it in the app, then press Restart again`)
    }
  }
  // Which service it runs on. A launcher reads its own note of the last start first, then asks the server.
  const notePath = agent.stateDir ? joinDir(agent.stateDir, BRAIN_APPLIED_FILE_NAME) : null
  const note = notePath ? fs.readFile(notePath) : null
  // A note that is there and gives no text is as unreadable as one that is no note.
  const noted = note == null && notePath && fs.exists(notePath) ? undefined : providerOfBrainRecord(note)
  if (noted === undefined) return no('service_note', `the note of which service it last ran on (${BRAIN_APPLIED_FILE_NAME} in its state folder) cannot be read, so every new start of it would stop`)
  const chosen = deps.chosenBrain ?? null
  if ((noted || record.session.provider) && chosen && !chosen.ok) {
    return chosen.denied
      ? no('provider', 'the server refuses to say which service it runs on (its pairing, or the key of its provider, is not accepted), and without that every new start of it would stop', [], false)
      : no('provider', 'the server did not say which service it runs on, and without that a new start of it would stop; press Restart again in a minute')
  }

  if (!declared.id && platform !== 'win32') {
    // What a launcher started there would do (bin/hoai-core.mjs superviseAssistantId): with nothing in
    // its folder and nothing in its environment that names it (the Helper never hands a name on), it
    // takes the ONE agent that has a pairing file of its own on this computer. Round 6 took a pairing
    // file it is pointed at (BGOS_CREDENTIALS_PATH) for a name, as the launcher's plan does; the
    // launcher that keeps the agent running does not, and since RESTARTFIX7 hands that path on from the
    // record, a start that was "proven" by it came up as nobody's agent (the pairs of conditions).
    // More than one paired, and it cannot tell and quits. None, or only another agent, and what comes
    // up there is not this agent under a launcher that knows it.
    const paired = home ? listPairedAssistantIds(home, fs.listDir) : null
    if (paired && paired.length > 1) {
      return no('unnamed', `its folder ${record.cwd} does not say which agent it is, and ${paired.length} agents are paired on this computer, so a new start there could not tell`)
    }
    if (paired && paired[0] !== String(agent.assistantId ?? '').trim()) {
      const whose = paired.length === 0 ? 'no agent has a pairing file of its own on this computer' : `the one agent paired on this computer is another one (${paired[0]})`
      return no('unnamed', `its folder ${record.cwd} does not say which agent it is, and ${whose}, so a new start there would not know it is this agent`)
    }
  }
  const other = await otherClaudeInFolder({ processes: deps.processes, ownPids: deps.ownPids ?? [], cwd: record.cwd, platform, exec, uid: deps.uid ?? null, ...(deps.realpath ? { realpath: deps.realpath } : {}), ...(deps.pidAlive ? { pidAlive: deps.pidAlive } : {}), ...(deps.now ? { now: deps.now } : {}), ...(deps.spareMs ? { spareMs: deps.spareMs } : {}) })
  if (other !== null) return no('other_claude', `another Claude Code is open in its folder, and a new start would wait for that one (process ${other}); close it and press Restart again`)

  if (record.home && home && !sameAgentHome(record.home, home, platform)) return no('account', 'it was started under another home folder than the Helper runs in')
  const differs = accountDifferences(record.own, accountIdentityOf(env), { platform })
  if (differs.length > 0) return no('account', `the Helper cannot start it as the account it runs as (${differs.join('; ')})`, settingNamesIn(differs))

  const start = { cwd: record.cwd, nodePath: node, pluginRoot, args: [...record.again], env }
  const command = recipeLaunchCommand({
    platform,
    assistantId: agent.assistantId,
    ...start,
    stateDir: agent.stateDir ?? null,
    hasTmux: deps.hasTmux ?? (platform !== 'win32' && hasCommand('tmux')),
    hasScript: deps.hasScript ?? (platform !== 'win32' && hasCommand('script')),
  })
  if (!command) return no('window', 'nothing on this computer can start it without a window')
  return { ok: true, base: true, start }
}

/**
 * Is the service or task on this agent's row the one that made the recorded start, unchanged since? Only
 * then is asking it to start the agent again the same start: what it starts from (its run.sh or task
 * script, its service file) is read again and compared with what the launcher read at that start.
 * @param {Record<string, any>} agent
 * @param {NonNullable<ReturnType<typeof import('./start-record.mjs').parseStartRecord>>} record
 * @param {{ fs?: { readFile: (path: string) => string | null } }} [deps]
 */
export function serviceMadeStart(agent, record, { fs = nodeFs() } = {}) {
  if (!agent.service || record.startedBy !== 'service') return false
  const files = record.service?.files ?? []
  if (files.length === 0) return false
  const now = fingerprintFiles(files.map((f) => f.path), fs.readFile)
  return now.length === files.length && now.every((f, i) => f.hash === files[i].hash)
}

/**
 * The node the keep-alive sweep's start from a launch recipe runs on: the Helper's own, or the one in
 * the recipe when that file is gone (a node upgrade removes the folder a running node came from).
 */
function startNode(recipe, nodePath, fs) {
  const nodes = [String(nodePath ?? '').trim(), recipe.node].filter(Boolean)
  return nodes.find((path) => !/[\\/]/.test(path) || fs.exists(path)) ?? nodes[0] ?? 'node'
}

function defaultKill(pid, signal) {
  return process.kill(pid, signal)
}

function commandDir(name) {
  return ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin'].find((dir) => existsSync(`${dir}/${name}`)) ?? null
}

function defaultHasCommand(name) {
  return commandDir(name) !== null
}

/**
 * Restart an agent (an AgentRow from lib/agent-inventory.mjs listAgents).
 * Never throws; every outcome names its mechanism.
 * @param {import('./agent-inventory.mjs').AgentRow | Record<string, any>} agent
 * @param {{ platform?: string, pluginRoot?: string | null, nodePath?: string | null,
 *   fs?: import('./watcher-bundle.mjs').WatcherFs, exec?: import('./watcher-bundle.mjs').Exec,
 *   spawnDetached?: import('./watcher-bundle.mjs').SpawnDetached, now?: () => number,
 *   env?: Record<string, string | undefined>, uid?: number | null,
 *   hasTmux?: boolean, hasScript?: boolean, hasCommand?: (name: string) => boolean,
 *   kill?: (pid: number, signal: string) => unknown, pidAlive?: (pid: number) => boolean,
 *   processes?: Array<{ pid: number, ppid: number, command: string }> | null,
 *   launcherServiceChild?: boolean, requestedBy?: 'owner' | null, gone?: GoneSession | null, execTimeoutMs?: number }} deps
 * `execTimeoutMs` bounds the service and task commands for a caller that still has something else to try.
 * `requestedBy` is 'owner' only for the owner's own Restart (lib/watcher-core.mjs runOwnerRestartJob),
 * and so is `gone`, the session that Restart ended just before: a number of it that another program
 * has by now never reads as this agent still running.
 * `plain` is a failed start command in words for a person; `message` keeps the command.
 * @returns {Promise<{ ok: boolean, how: RestartHow, message: string, plain?: string, detail?: Record<string, unknown> }>}
 */
export async function restartAgent(agent, deps = {}) {
  const platform = deps.platform ?? process.platform
  const fs = deps.fs ?? nodeFs()
  const exec = deps.exec ?? nodeExec()
  const spawnDetached = deps.spawnDetached ?? nodeSpawnDetached()
  const env = deps.env ?? process.env
  const hasCommand = deps.hasCommand ?? defaultHasCommand
  const hasTmux = deps.hasTmux ?? (platform !== 'win32' && hasCommand('tmux'))
  const hasScript = deps.hasScript ?? (platform !== 'win32' && hasCommand('script'))
  const uid = deps.uid === undefined ? (typeof process.getuid === 'function' ? process.getuid() : null) : deps.uid
  const kill = deps.kill ?? defaultKill
  const pidAlive = deps.pidAlive ?? defaultPidAlive
  const now = deps.now ?? Date.now
  const gone = deps.gone ?? null
  const timeoutMs = deps.execTimeoutMs ?? RESTART_EXEC_TIMEOUT_MS
  const id = agent.assistantId

  // A LIVE hoai launcher (its supervisor.json) is the process running claude.
  // A person's `hoai` that a canonical run.sh is WAITING behind (decision D4)
  // restarts through the marker: a kickstart -k / systemctl restart would only
  // restart the waiting run.sh (nothing restarted, verify failed, and three
  // sweeps later the agent read `failed`). So does the Windows task's hoai-core
  // --keep-alive, and any non-canonical service. But the marker leaves HOAI
  // ITSELF on the old code: when the live hoai is the canonical v2 service's
  // own child, the service restart is the right one, since run.sh resolves the
  // CURRENT plugin root and starts a new hoai from it, which resumes the pin.
  const tier = await restartTierNow(agent, { ...deps, platform, fs, exec, env, uid })
  if (tier === 'marker') return writeRestartMarker(agent, fs, { requestedBy: deps.requestedBy ?? null, now })

  // The keepalive tier: the signal goes to the claude the VERIFIED marker
  // declared, and to nothing else. A failed signal is reported, never a fall
  // through: the next tier down is the bespoke job, whose restart is exactly
  // the orphaning this tier exists to avoid.
  const keepalive = agent.keepalive
  if (tier === 'keepalive') {
    try {
      kill(keepalive.claudePid, 'SIGTERM')
      return {
        ok: true,
        how: 'keepalive',
        message: `SIGTERM sent to claude ${keepalive.claudePid}; its keepalive script (pid ${keepalive.pid}) relaunches it`,
        detail: { pid: keepalive.claudePid, keepalivePid: keepalive.pid },
      }
    } catch (err) {
      return { ok: false, how: 'keepalive', message: `SIGTERM to claude ${keepalive.claudePid} failed: ${String(err?.code ?? err?.message ?? err)}` }
    }
  }

  if (tier === 'task') {
    const name = String(agent.service.handle ?? '')
    if (!AGENT_TASK_NAME_RE.test(name)) {
      return { ok: false, how: 'task', message: `refusing to start a task whose name is not "HOAI Agent <id> home-<hid>": ${JSON.stringify(name)}` }
    }
    // The launcher is dead but the agent's claude may not be (Windows does not
    // end children with their parent, and a person may run it by hand): the
    // task's hoai-core has no incumbent wait on win32 and would resume the same
    // pin beside it. It starts once that session has ended.
    const daemon = liveAgentDaemonPid(agent, { fs, now: now(), pidAlive, gone })
    if (daemon !== null) {
      return { ok: false, how: 'task', message: `session_without_launcher: agent ${id} still runs (daemon pid ${daemon}) with no launcher; the task starts once that session ends` }
    }
    // Which task is THIS HOME's is read back first (lib/agent-task-win32.mjs
    // runAgentTask): its own, or its old one while it is not renamed yet;
    // another HOME's task, or one whose HOME cannot be read, is never started.
    const home = agentHomeOf(agent)
    let reg = null
    try {
      reg = home ? agentTaskRegistration({ assistantId: id, home }) : null
    } catch {
      reg = null
    }
    if (!reg) return { ok: false, how: 'task', message: `refused: which HOME agent ${id}'s task belongs to is unknown (no HOME on the row); nothing was started` }
    const started = await runAgentTask(reg, { exec, fs, timeoutMs })
    if (started.ok) {
      return { ok: true, how: 'task', message: started.message, detail: { command: { file: 'schtasks.exe', args: ['/Run', '/TN', started.name] }, notes: started.notes, acted: true } }
    }
    return { ok: false, how: 'task', message: started.message, ...(started.acted ? { plain: 'its own Windows task did not start it' } : {}), detail: { notes: started.notes, acted: started.acted } }
  }

  if (tier === 'service') {
    const cmd = serviceRestartCommand({ platform, assistantId: id, uid, service: agent.service ?? null })
    // A canonical agent service (this HOME's name, or its old one) is read back
    // before it is restarted: one another HOME installed is never kicked.
    if (agent.service?.via === 'canonical-file') {
      const home = agentHomeOf(agent)
      const read = home
        ? await readBackAgentService({ platform, home, assistantId: id, uid, handle: agent.service.handle }, { exec: (file, args) => exec(file, args, { timeoutMs }), fs })
        : { state: 'unknown', refusal: `refused: which HOME agent ${id}'s service belongs to is unknown (no HOME on the row); nothing was restarted` }
      if (read.state === 'foreign' || read.state === 'unknown') return { ok: false, how: 'service', message: read.refusal }
    }
    const result = await exec(cmd.file, cmd.args, { timeoutMs })
    if (result.code === 0) {
      return { ok: true, how: 'service', message: `${cmd.file} ${cmd.args.join(' ')} ok`, detail: { command: cmd } }
    }
    const reason = firstLine(result.stderr) || firstLine(result.stdout) || String(result.error ?? '') || 'no output'
    return { ok: false, how: 'service', message: `${cmd.file} ${cmd.args.join(' ')} failed (rc ${result.code}${result.timedOut ? ', timed out' : ''}): ${reason}`, plain: 'its own service did not start it' }
  }

  const recipe = agent.recipe
  const cwd = recipe?.cwd || agent.cwd
  if (!recipe || !cwd) {
    const why = (agent.notes ?? []).join(', ')
    return {
      ok: false,
      how: 'none',
      message: `manual_restart_required: no live launcher, no service, no usable launch recipe${why ? ` (${why})` : ''}`,
    }
  }
  const pluginRoot = String(deps.pluginRoot ?? '').trim() || recipe.pluginRoot
  const nodePath = startNode(recipe, deps.nodePath, fs)
  if (!pluginRoot) {
    return { ok: false, how: 'none', message: 'manual_restart_required: no plugin root known for the relaunch' }
  }
  // The AGENT's Claude folder, not the watcher's, and none of the watcher's keys.
  return launchHidden(agent, { cwd, nodePath, pluginRoot, args: [], env: envForRecipe(env, recipe) }, { ...deps, platform, fs, spawnDetached, hasTmux, hasScript, pidAlive, now, gone }, 'recipe')
}

/**
 * Rule 3's other half: make the start proveStartRecord proved, as it was proved. `start` is that proof's
 * own `start`, handed on unchanged: its folder, its node, the launcher of the plugin on disk, its
 * arguments, and the environment whose account was compared with the record. Hidden, as every start is.
 * Never throws; the outcome names its mechanism (`record-tmux`, `record-script`, `record-hidden`).
 * @param {Record<string, any>} agent
 * @param {{ cwd: string, nodePath: string, pluginRoot: string, args: string[], env: Record<string, string> }} start
 * @param {Parameters<typeof restartAgent>[1]} deps
 * @returns {ReturnType<typeof restartAgent>}
 */
export async function startFromRecord(agent, start, deps = {}) {
  const platform = deps.platform ?? process.platform
  const hasCommand = deps.hasCommand ?? defaultHasCommand
  return launchHidden(
    agent,
    start,
    {
      ...deps,
      platform,
      fs: deps.fs ?? nodeFs(),
      spawnDetached: deps.spawnDetached ?? nodeSpawnDetached(),
      hasTmux: deps.hasTmux ?? (platform !== 'win32' && hasCommand('tmux')),
      hasScript: deps.hasScript ?? (platform !== 'win32' && hasCommand('script')),
      pidAlive: deps.pidAlive ?? defaultPidAlive,
      now: deps.now ?? Date.now,
      gone: deps.gone ?? null,
    },
    'record',
  )
}

/**
 * One hidden start of an agent's launcher: `node <pluginRoot>/bin/hoai-core.mjs <args>` in `cwd` with
 * `env`, in a tmux server made for it, else under script, else (Windows) a hidden console.
 * `kind` names it in the outcome: 'recipe' (the sweep's, from a launch recipe) or 'record' (the owner's
 * Restart, from the agent's start record).
 */
async function launchHidden(agent, { cwd, nodePath, pluginRoot, args, env: startEnv }, deps, kind) {
  const { platform, fs, spawnDetached, hasTmux, hasScript, pidAlive, now, gone } = deps
  const id = agent.assistantId
  const named = (how) => how.replace(/^recipe/, kind)
  if (platform === 'win32') {
    // The task tier's guard (F4, D4), for the hidden one shot too: Windows does not end children
    // with their launcher and hoai-core has no incumbent wait there, so a session this agent still
    // runs with no launcher (an orphaned claude, a person's own) would get a second one beside it.
    const daemon = liveAgentDaemonPid(agent, { fs, now: now(), pidAlive, gone })
    if (daemon !== null) {
      return { ok: false, how: named('recipe-hidden'), message: `session_without_launcher: agent ${id} still runs (daemon pid ${daemon}) with no launcher; not starting a second session beside it` }
    }
  }
  const tmuxSocket = hasTmux ? newTmuxSocket(agent, platform, now()) : null
  const launch = { platform, assistantId: id, cwd, nodePath, pluginRoot, args, shell: startEnv.SHELL ?? null, stateDir: agent.stateDir ?? null, hasTmux, hasScript, tmuxSocket }
  let command = recipeLaunchCommand(launch)
  if (!command) {
    if (platform === 'win32') {
      return {
        ok: false,
        how: 'none',
        message: !agent.stateDir
          ? `hidden_launch_unavailable: no state folder for agent ${id} to hold its launcher; start the agent by hand: cd ${cwd} && hoai`
          : `hidden_launch_unavailable: a quote or a percent sign in the agent folder, node or plugin path cannot be launched hidden; start the agent by hand: cd ${cwd} && hoai`,
      }
    }
    return {
      ok: false,
      how: 'none',
      message: `no_pty_available: install tmux (preferred) or script, or start the agent by hand: cd ${cwd} && hoai`,
    }
  }
  try {
    for (const file of command.files ?? []) fs.writeFile(file.path, file.content)
  } catch (err) {
    return { ok: false, how: named(command.how), message: `launch file write failed: ${String(err?.message ?? err)}` }
  }
  try {
    // tmux and script are found by a full path from a few usual folders, never through the agent's own
    // PATH, which may not have them: that PATH stays exactly the one the start was given.
    const fileOf = (name) => (deps.hasTmux === undefined && deps.hasCommand === undefined ? commandDir(name) : null) ?? null
    const start = () => {
      const dir = fileOf(command.file)
      return spawnDetached(dir ? `${dir}/${command.file}` : command.file, command.args, { ...command.spawnOpts, env: { ...startEnv, ...(command.env ?? {}) } })
    }
    let spawned = start()
    let note = null
    if (command.how === 'recipe-tmux') {
      // A start tmux refuses started nothing: it says so in its exit code alone.
      const code = await startExitCode(spawned)
      if (code !== undefined && code !== 0) {
        const failed = `tmux new-session ${code === null ? 'could not be run' : `failed (exit ${code})`}`
        if (!hasScript) return { ok: false, how: named(command.how), message: failed, plain: 'tmux did not start it' }
        note = `${failed}, so script was used`
        command = recipeLaunchCommand({ ...launch, hasTmux: false })
        spawned = start()
      } else if (agent.stateDir) {
        try {
          fs.writeFile(joinDir(agent.stateDir, TMUX_SOCKET_FILE_NAME), `${tmuxSocket}\n`)
        } catch {
          // only its watch window looks for it there; the agent runs
        }
      }
    }
    return {
      ok: true,
      how: named(command.how),
      message: `launched ${command.file} in ${cwd}${note ? ` (${note})` : ''}`,
      detail: { command: { file: command.file, args: command.args }, pid: spawned?.pid ?? null },
    }
  } catch (err) {
    return { ok: false, how: named(command.how), message: `launch via ${command.file} failed: ${String(err?.message ?? err)}`, plain: 'the program that starts it could not be run' }
  }
}
