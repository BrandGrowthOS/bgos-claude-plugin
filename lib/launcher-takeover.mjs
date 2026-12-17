/**
 * launcher-takeover: the owner's Restart when the agent's own launcher did not carry it out
 * (RESTARTFIX1, agent Cho, 15 Dec 2026).
 *
 * An agent with a live hoai launcher is restarted by a marker file the launcher reads. A launcher stays
 * the version it was started as, and one that does not know the owner's marker (bin/hoai-core.mjs
 * isOwnerRestartMarker) stops reading markers after three in an hour. Cho's was a 0.91.7 launcher with a 0.91.32 daemon while 0.92.30 was on disk: each press wrote a
 * marker, nothing read it, and the Helper's own start ran only when no daemon was alive. Nothing in an
 * old launcher can be changed, so the Helper does the restart itself: restartNotCarriedOut says whether
 * the restart happened, endOldSession ends the old session, and lib/watcher-core.mjs runOwnerRestartJob
 * starts the agent again. Since RESTARTFIX5 it does that only from the agent's own start record
 * (lib/start-record.mjs), proven before anything here is ended: nothing in this file reads how the
 * agent was started, and a launcher that wrote no record (Cho's 0.91.7 one) is left as it is.
 *
 * Only a process PROVEN to be this agent's is ever signalled, each by its pid AND its start time:
 *   launcher  supervisor.json names it, it was running when that file was stamped, and it runs
 *             hoai-core.mjs (lib/agent-inventory.mjs isProvenHoaiLauncher);
 *   claude    the check up's proof (lib/watcher-checkup.mjs observeAgentForCheckup), or the first claude
 *             below that launcher, every link older than its child; and the claudes the agent itself
 *             started in its own folder, which the caller names (`ownBelow`, from lib/process-tree.mjs
 *             ownClaudesInFolder), each only when it is the same process still. Nothing else below the
 *             agent: not another person's lane, not another agent (RESTARTFIX8);
 *   daemon    its own fresh record names it, and it started before that record was written.
 * A launcher that is alive but not proven ends the whole takeover before any signal: it would bring the
 * old session back beside the new one. It stops the session the way a supervisor does (SIGTERM, the
 * launcher first so that it starts nothing again), then SIGKILL after the grace, under the same
 * identity check (endOldClaudes).
 *
 * Plain JavaScript, node >= 18, import-safe, every effect injected; it runs in the watcher's bundle.
 */

import { compareVersions } from './agent-checkup.mjs'
import {
  RESTART_MARKER_FILE_NAME,
  SUPERVISOR_FILE_NAME,
  isProvenHoaiLauncher,
  joinDir,
  parseSupervisorRecord,
  readBootClock,
  readLauncherProcesses,
} from './agent-inventory.mjs'
import { isGone, liveAgentDaemon } from './agent-restart.mjs'
import { AGENT_STATE_FILE_NAME, isAgentStateFresh, parseAgentState } from './keepalive-plan.mjs'
import { isClaudeCommand } from './process-tree.mjs'
import { endOldClaudes, wakeAgentClaudes } from './watcher-checkup.mjs'

/** Mirror of lib/marker-takeover.mjs (the same two names), which the watcher's bundle does not carry. */
export const HANDOFF_LOCK_FILE_NAME = 'restart-handoff.lock'
export const HANDOFF_LOCK_STALE_MS = 15 * 60_000

/**
 * The version this agent runs when it is not the plugin on disk, or null. Only a daemon that reports
 * now, and only against the install this agent's launcher starts from: an agent run from a clone is
 * never compared with the marketplace copy. `gone`: a session just ended, whose record says nothing now.
 * @returns {{ running: string, installed: string } | null}
 */
export function staleVersion({ row, install, fs, now, pidAlive, gone = null }) {
  const state = parseAgentState(fs.readFile(joinDir(row.pluginStateDir, AGENT_STATE_FILE_NAME)), row.assistantId)
  if (!isAgentStateFresh(state, { now, pidAlive }) || isGone(gone, state.pid, state.updatedAtMs) || !state.runningVersion || !install.installedVersion) return null
  if (row.recipe?.installMethod && row.recipe.installMethod !== install.installMethod) return null
  // 0 is the same version, null one that cannot be read: neither says the agent is on an old one.
  return compareVersions(state.runningVersion, install.installedVersion) ? { running: state.runningVersion, installed: install.installedVersion } : null
}

/**
 * After the wait: did the launcher leave the restart undone? Null, or what shows it, in plain words.
 * The marker is judged only when nothing answered (an agent that answers after its restart did
 * restart). The same daemon still running covers a launcher that deletes the marker over its cap
 * without acting on it, which is what the fourth one in an hour meets.
 * @param {{ row: Record<string, any>, install: Record<string, any>, answered: boolean, oldDaemonPid: number | null,
 *   fs: { readFile: (p: string) => string | null, stat: (p: string) => unknown }, now: number, pidAlive: (pid: number) => boolean }} p
 * @returns {string | null}
 */
export function restartNotCarriedOut({ row, install, answered, oldDaemonPid, fs, now, pidAlive }) {
  const old = staleVersion({ row, install, fs, now, pidAlive })
  if (old) return `it still runs plugin ${old.running}, not ${old.installed}`
  if (answered) return null
  if (fs.stat(joinDir(row.stateDir, RESTART_MARKER_FILE_NAME)) != null) return 'its launcher did not act on the restart'
  if (oldDaemonPid !== null && liveAgentDaemon(row, { fs, now, pidAlive })?.pid === oldDaemonPid) return 'its old session still runs'
  return null
}

/**
 * The process that supervisor.json names, when it lives: its record, and what the computer says of it.
 * `startedAtMs` is when that process started, null when the computer does not say: the start record's
 * gate (lib/start-record.mjs startRecordGate) holds a record to it.
 * @returns {{ pid: number, proven: boolean, command: string, startedAtMs: number | null } | null}
 */
export function readLauncher({ row, platform, fs, execSync, now, pidAlive }) {
  const record = parseSupervisorRecord(fs.readFile(joinDir(row.stateDir, SUPERVISOR_FILE_NAME)))
  if (!record || !pidAlive(record.pid)) return null
  const proc = readLauncherProcesses({ platform, pids: [record.pid], execSync, now, bootClock: () => readBootClock({ platform, readFile: fs.readFile }) }).get(record.pid)
  return { pid: record.pid, proven: isProvenHoaiLauncher(record, proc), command: proc?.command ?? '', startedAtMs: typeof proc?.startedAtMs === 'number' ? proc.startedAtMs : null }
}

const started =(p) => typeof p?.startedAtMs === 'number' && Number.isFinite(p.startedAtMs)

/** The first claude on every path below the launcher, each link's start read and never older than its parent's. */
function claudesBelow(processes, launcher) {
  const out = []
  const seen = new Set([launcher.pid])
  const queue = [launcher]
  while (queue.length > 0) {
    const parent = queue.shift()
    for (const child of processes) {
      if (child.ppid !== parent.pid || seen.has(child.pid) || !started(child) || child.startedAtMs < parent.startedAtMs) continue
      seen.add(child.pid)
      if (isClaudeCommand(child.command)) out.push(child)
      else queue.push(child)
    }
  }
  return out
}

/**
 * Which of the claudes the agent itself started, noted at the Restart's first look (`recorded`, each
 * with its pid, its command and its start), still run: each only when this listing shows the same
 * process still, by all three. A number that changed hands since is nobody the Helper knows. A listing
 * that could not be read names none.
 * @param {Array<{ pid: number, command: string, startedAtMs: number }> | null | undefined} recorded
 * @param {Array<{ pid: number, ppid?: number | null, command: string, startedAtMs?: number | null }> | null | undefined} processes
 * @returns {Array<{ pid: number, command: string, startedAtMs: number }>}
 */
export function ownClaudesStillThere(recorded, processes) {
  if (!Array.isArray(recorded) || !Array.isArray(processes)) return []
  const out = []
  for (const c of recorded) {
    const p = processes.find((r) => r.pid === c.pid && r.command === c.command && started(r) && r.startedAtMs === c.startedAtMs)
    if (p && p.pid > 1 && p.pid !== process.pid) out.push({ pid: p.pid, command: p.command, startedAtMs: p.startedAtMs })
  }
  return out
}

/**
 * The claudes the agent itself started that still run, of the ones noted at the first look
 * (`recorded`), asked to end: SIGTERM, each only when this moment's listing shows the same process
 * still (ownClaudesStillThere). For the Restart that leaves the ending of the session to the agent's
 * own service: the service ends what it started, and its run.sh then waits for every claude in the
 * folder to go, a second one the agent started included (RESTARTFIX7, finding 4).
 * @param {{ recorded: Array<{ pid: number, command: string, startedAtMs: number }> | null | undefined,
 *   relist: () => Promise<Array<{ pid: number, ppid?: number | null, command: string, startedAtMs?: number | null }> | null>,
 *   kill: (pid: number, signal: string) => unknown, log?: (line: string) => unknown, id: string, platform?: string }} p
 * @returns {Promise<Array<{ what: string, pid: number, command: string, startedAtMs: number }>>} the ones asked
 */
export async function askOwnClaudesToEnd({ recorded, relist, kill, log = () => {}, id, platform = process.platform }) {
  if (!Array.isArray(recorded) || recorded.length === 0) return []
  const asked = []
  for (const p of ownClaudesStillThere(recorded, await relist())) {
    const t = { what: 'claude below its own', pid: p.pid, command: p.command, startedAtMs: p.startedAtMs }
    wakeAgentClaudes({ claudes: [t], kill, log, id, platform })
    try {
      kill(t.pid, 'SIGTERM')
      log(`restart ${id}: SIGTERM to ${t.what} ${t.pid}`)
    } catch (err) {
      log(`restart ${id}: SIGTERM to ${t.what} ${t.pid} failed: ${String(err?.code ?? err?.message ?? err)}`)
    }
    asked.push(t)
  }
  return asked
}

/** Is a Windows restart helper (lib/restart-handoff.mjs) at work on this agent right now? */
function handoffRuns(row, { fs, now, pidAlive }) {
  try {
    const lock = JSON.parse(fs.readFile(joinDir(row.stateDir, HANDOFF_LOCK_FILE_NAME)) ?? 'null')
    return Number.isInteger(lock?.pid) && lock.pid > 1 && Math.abs(now - Date.parse(lock.at)) < HANDOFF_LOCK_STALE_MS && pidAlive(lock.pid)
  } catch {
    return false
  }
}

/**
 * End the agent's old session: its launcher, its claude and its daemon. `ended: false` names why in
 * plain words; unless `signalled` says otherwise nothing was touched. `gone` is what it ended, for
 * whoever asks next whether the agent runs.
 * @param {{ row: Record<string, any>, claudes: Array<{ pid: number, command: string, startedAtMs: number | null }>,
 *   ownBelow?: Array<{ pid: number, command: string, startedAtMs: number | null }>,
 *   platform: string, fs: any, execSync: (file: string, args: string[]) => { code: number, stdout: string },
 *   relist: () => Promise<Array<{ pid: number, ppid: number, command: string, startedAtMs: number | null }> | null>,
 *   kill: (pid: number, signal: string) => unknown, pidAlive: (pid: number) => boolean, now: () => number,
 *   sleep: (ms: number) => Promise<void>, graceMs?: number, log?: (line: string) => void }} p
 * @returns {Promise<{ ended: true, gone: import('./agent-restart.mjs').GoneSession } | { ended: false, signalled: boolean, why: string }>}
 */
export async function endOldSession({ row, claudes, ownBelow = [], platform, fs, execSync, relist, kill, pidAlive, now, sleep, graceMs, log = () => {} }) {
  const id = row.assistantId
  const refuse = (why) => ({ ended: false, signalled: false, why })
  if (handoffRuns(row, { fs, now: now(), pidAlive })) return refuse('another restart of it is still running')
  const processes = await relist()
  if (!processes) return refuse("the list of this computer's processes could not be read")
  const same = (p) => processes.find((r) => r.pid === p.pid && r.command === p.command && started(r) && r.startedAtMs === p.startedAtMs)

  // From here to the last SIGTERM nothing waits, so what is proven is what is signalled.
  const targets = new Map()
  const add = (what, p) => p && p.pid > 1 && p.pid !== process.pid && !targets.has(p.pid) && targets.set(p.pid, { what, pid: p.pid, command: p.command, startedAtMs: p.startedAtMs })
  const named = readLauncher({ row, platform, fs, execSync, now: now(), pidAlive })
  if (named) {
    const launcher = processes.find((p) => p.pid === named.pid)
    if (!named.proven || !started(launcher)) {
      log(`restart ${id}: process ${named.pid}, which its supervisor.json names, is not proven to be its launcher; nothing was ended`)
      return refuse('the Helper could not be sure which program is its launcher, so it ended nothing')
    }
    add('launcher', launcher)
    for (const p of claudesBelow(processes, launcher)) add('claude', p)
  }
  for (const c of claudes) add('claude', same(c))
  const daemon = liveAgentDaemon(row, { fs, now: now(), pidAlive })
  if (daemon) {
    const p = processes.find((r) => r.pid === daemon.pid)
    // The record is the daemon's own: a process that started after it was written has its number, not its name.
    if (!started(p) || p.startedAtMs > daemon.atMs) return refuse('the Helper could not be sure which program is its connector, so it ended nothing')
    add('daemon', p)
  }
  // And the claudes the agent itself started in its own folder (RESTARTFIX7, the review's finding 4): one
  // of those would hold up the start that follows. The caller names them (`ownBelow`), because where a
  // claude runs takes a question to the computer, and from this listing to the last SIGTERM nothing
  // waits. Each only when it is the same process still. What else runs below the agent is not looked at
  // here at all: another person's lane and another agent live on (RESTARTFIX8, the review's finding 1).
  // Not on Windows: no start there waits for another claude in the folder, so nothing more is ended.
  if (platform !== 'win32') for (const c of ownBelow ?? []) add('claude below its own', same(c))

  const list = [...targets.values()]
  for (const t of list) {
    wakeAgentClaudes({ claudes: [t], kill, log, id, platform })
    try {
      kill(t.pid, 'SIGTERM')
      log(`restart ${id}: SIGTERM to ${t.what} ${t.pid}`)
    } catch (err) {
      log(`restart ${id}: SIGTERM to ${t.what} ${t.pid} failed: ${String(err?.code ?? err?.message ?? err)}`)
    }
  }
  const out = await endOldClaudes({ claudes: list, kill, pidAlive, sleep, now, relist, graceMs, log, id, platform })
  if (!out.ended) {
    // A number another process holds by now, or a dead one nobody has reaped yet, is no session.
    const after = await relist()
    const left = list.filter((t) => pidAlive(t.pid) && (!after || after.some((r) => r.pid === t.pid && r.command === t.command && r.startedAtMs === t.startedAtMs)))
    if (left.length > 0) {
      log(`restart ${id}: still there after SIGKILL: ${left.map((t) => `${t.what} ${t.pid}`).join(', ')}`)
      return { ended: false, signalled: true, why: 'its old session would not end' }
    }
  }
  // The dead launcher's: the next one starts the agent anyway and must not restart it once more.
  try {
    fs.rm(joinDir(row.stateDir, RESTART_MARKER_FILE_NAME))
  } catch {
    // the next launcher clears a marker it finds at its start
  }
  return { ended: true, gone: { pids: list.map((t) => t.pid), atMs: now() } }
}

/**
 * The agent's row read after endOldSession, with the ended launcher taken for what it is: its
 * supervisor.json stays behind when it was ended by force (always on Windows), and its number alone may
 * look alive again (agent-restart.mjs isGone). Only a file stamped since is a new launcher's.
 * @param {Record<string, any>} row
 * @param {{ gone: import('./agent-restart.mjs').GoneSession, fs: { readFile: (p: string) => string | null } }} p
 */
export function rowAfterEnd(row, { gone, fs }) {
  if (!row.launcherLive) return row
  const record = parseSupervisorRecord(fs.readFile(joinDir(row.stateDir, SUPERVISOR_FILE_NAME)))
  return isGone(gone, record?.pid, record?.startedAtMs) ? { ...row, launcherLive: false, supervisor: row.service ? 'service' : 'none' } : row
}
