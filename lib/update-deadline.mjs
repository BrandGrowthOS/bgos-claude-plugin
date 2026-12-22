/**
 * update-deadline: a never idle agent still loads its update.
 *
 * Both restart authorities (the watcher's keep-alive sweep, lib/watcher-keepalive.mjs, and the daemon's own
 * idle update, lib/idle-update.mjs) wait for a quiet moment before they restart a session onto a staged build:
 * no turn, nothing pending, ten quiet minutes and no background job. An agent people talk to all day is never
 * quiet for ten minutes, and one that keeps a poller running in the background (run_in_background) always has
 * a job, so such an agent waited on its staged build for good.
 *
 * The rule here: once a newer build has waited past a bound (6 h, or 2 h when the wait reaches the night hours
 * on this computer), the restart goes at the next moment BETWEEN turns: no turn in flight, nothing pending and
 * no turn for BETWEEN_TURNS_MS, even with a background job or activity inside the quiet window. Never mid turn,
 * never with an open question, a thread turn, a person at the session, or with automatic updates off. Every
 * other hold of the authority that acts (the lease, the canary, a held bad build, one restart per sweep) stays.
 *
 * A restart ends the agent's background jobs. Before it, each job (the command the agent gave it, and the
 * folder it ran in) is written to ~/.bgos-agent/<id>/stopped-jobs.json, and the new session's daemon tells its
 * agent in its first wake which jobs stopped, so it can start the ones it still needs again.
 *
 * Pure, plain JavaScript (node >= 18 and bun), import-safe.
 */

import { QUIET_WINDOW_MS } from './keepalive-plan.mjs'

const MIN = 60_000
const HOUR = 60 * MIN

/** How long a newer build may wait for a quiet moment by day. */
export const UPDATE_DEADLINE_MS = 6 * HOUR
/** How long it may wait when the wait is in the night hours on this computer (NIGHT_START_HOUR to NIGHT_END_HOUR). */
export const UPDATE_DEADLINE_NIGHT_MS = 2 * HOUR
export const NIGHT_START_HOUR = 1
export const NIGHT_END_HOUR = 6
/** Between turns: no turn for this long, so a reply that just ended is not followed at once by the person's next message. */
export const BETWEEN_TURNS_MS = 2 * MIN

export const STOPPED_JOBS_FILE_NAME = 'stopped-jobs.json'
export const STOPPED_JOBS_SCHEMA_VERSION = 1
/** A record older than this is about a session long gone: the agent has moved on. */
export const STOPPED_JOBS_MAX_AGE_MS = 24 * HOUR
export const STOPPED_JOBS_MAX = 10
export const JOB_COMMAND_MAX = 300
/** The reason both authorities give a restart the deadline let through. */
export const UPDATE_DEADLINE_REASON = 'update_deadline'

function finite(ms) {
  return typeof ms === 'number' && Number.isFinite(ms)
}

/** Is this local hour in the night window? An unknown hour is day: the longer bound is the safe error. */
export function isNightHour(localHour) {
  return Number.isInteger(localHour) && localHour >= NIGHT_START_HOUR && localHour < NIGHT_END_HOUR
}

/**
 * When the wait ends: since + 6 h, or since + 2 h when it is night on this computer now. Null with no since.
 * `scale` shrinks the bound for the idle update's rig, as it shrinks every window there.
 * @param {{ sinceMs: number | null | undefined, localHour?: number | null, scale?: number }} input
 * @returns {number | null}
 */
export function deadlineAtMs({ sinceMs, localHour = null, scale = 1 }) {
  if (!finite(sinceMs)) return null
  const bound = isNightHour(localHour) ? UPDATE_DEADLINE_NIGHT_MS : UPDATE_DEADLINE_MS
  return sinceMs + bound / (finite(scale) && scale > 0 ? scale : 1)
}

/**
 * Has the newer build waited past its bound?
 * @param {{ sinceMs: number | null | undefined, now: number, localHour?: number | null, scale?: number }} input
 */
export function isUpdateOverdue({ sinceMs, now, localHour = null, scale = 1 }) {
  const at = deadlineAtMs({ sinceMs, localHour, scale })
  return at !== null && finite(now) && now >= at
}

/**
 * The command the agent gave a background job. Claude Code runs it as
 * `<shell> -c source <snapshot> && eval '<command>' \< /dev/null && pwd -P >| <tmp>`; the part inside eval is
 * what the agent wrote, with each quote written as '\''. Anything else reads as itself. Clipped.
 * @param {string | null | undefined} command
 * @returns {string}
 */
export function jobCommandOf(command) {
  const text = String(command ?? '').trim()
  const at = text.indexOf(" eval '")
  let out = text
  if (at >= 0) {
    let i = at + " eval '".length
    let body = ''
    while (i < text.length) {
      if (text.startsWith("'\\''", i)) {
        body += "'"
        i += 4
        continue
      }
      if (text[i] === "'") break
      body += text[i]
      i += 1
    }
    if (body.trim()) out = body.trim()
  }
  return out.length > JOB_COMMAND_MAX ? `${out.slice(0, JOB_COMMAND_MAX - 3)}...` : out
}

/**
 * The record written before a deadline restart.
 * @param {{ assistantId: string, from: string | null, target: string | null, now: number,
 *   jobs: Array<{ command: string, cwd?: string | null }> }} input
 */
export function buildStoppedJobs({ assistantId, from, target, now, jobs }) {
  const seen = new Set()
  const list = []
  for (const job of Array.isArray(jobs) ? jobs : []) {
    const command = jobCommandOf(job?.command)
    if (!command) continue
    const cwd = typeof job?.cwd === 'string' && job.cwd.trim() ? job.cwd.trim() : null
    const key = `${command}\u0000${cwd ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    list.push({ command, cwd })
    if (list.length >= STOPPED_JOBS_MAX) break
  }
  return {
    schemaVersion: STOPPED_JOBS_SCHEMA_VERSION,
    assistantId: String(assistantId),
    reason: UPDATE_DEADLINE_REASON,
    from: from ?? null,
    target: target ?? null,
    stoppedAt: new Date(now).toISOString(),
    jobs: list,
  }
}

/**
 * Read the record back: only this agent's, well formed, with a job, and younger than STOPPED_JOBS_MAX_AGE_MS.
 * @param {string | null | undefined} raw
 * @param {{ assistantId: string, now: number }} me
 */
export function parseStoppedJobs(raw, { assistantId, now }) {
  if (typeof raw !== 'string' || !raw) return null
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== STOPPED_JOBS_SCHEMA_VERSION) return null
  if (String(parsed.assistantId) !== String(assistantId)) return null
  const at = Date.parse(parsed.stoppedAt)
  if (!Number.isFinite(at) || now - at > STOPPED_JOBS_MAX_AGE_MS) return null
  const jobs = (Array.isArray(parsed.jobs) ? parsed.jobs : [])
    .filter((j) => j && typeof j.command === 'string' && j.command.trim())
    .slice(0, STOPPED_JOBS_MAX)
    .map((j) => ({ command: jobCommandOf(j.command), cwd: typeof j.cwd === 'string' && j.cwd.trim() ? j.cwd.trim() : null }))
  if (jobs.length === 0) return null
  const version = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 40) : null)
  return { from: version(parsed.from), target: version(parsed.target), stoppedAt: new Date(at).toISOString(), jobs }
}

/**
 * What the agent is told in its first wake after the restart. Null with no job.
 * @param {{ from?: string | null, target?: string | null, jobs: Array<{ command: string, cwd?: string | null }> } | null | undefined} record
 * @returns {string | null}
 */
export function stoppedJobsNotice(record) {
  const jobs = Array.isArray(record?.jobs) ? record.jobs : []
  if (jobs.length === 0) return null
  const onto = record?.target ? ` onto version ${record.target}` : ''
  const lines = jobs.map((j, i) => `${i + 1}. \`${jobCommandOf(j.command)}\`${j.cwd ? ` in ${j.cwd}` : ''}`)
  return [
    `[jobs-stopped] Your session was restarted${onto} to load an update that had waited past its deadline. The restart stopped ${jobs.length === 1 ? 'this background job' : `these ${jobs.length} background jobs`}:`,
    ...lines,
    'If you still need one, start it again now with run_in_background, from the same folder. Leave the ones you no longer need.',
    'This notice comes from your own HOAI connector, not from a person.',
  ].join('\n')
}

/**
 * The watcher's deadline: may a sweep that found the agent busy only with a background job or recent activity
 * restart it now? `due: false` with a reason is a wait; `due: false` with reason null is "not overdue", and the
 * sweep keeps its own reason.
 *
 * A turn flag holds it whatever the quiet: with a job under claude the flag is a turn in flight (the safe moment
 * reads it so, and so does the idle update), since a turn running a long command looks the same.
 *
 * A daemon older than the open question count (`openAsks` null) may hold an open question card in memory, which a
 * restart loses. It is given the 10 min quiet window the watcher always asked of it (QUIET_WINDOW_MS), not 2 min:
 * past the bound, only its job no longer holds it.
 * @param {{ now: number, sinceMs: number | null, localHour?: number | null, autoUpdateEnabled: boolean | null,
 *   stateFresh: boolean, state: any, activityMs: number[], personAttached: boolean | null, markerPending: boolean,
 *   treeReadable: boolean }} input
 * @returns {{ due: boolean, reason: string | null }}
 */
export function decideDeadlineMoment(input) {
  const { now } = input
  if (!isUpdateOverdue({ sinceMs: input.sinceMs, now, localHour: input.localHour ?? null })) return { due: false, reason: null }
  if (input.autoUpdateEnabled === false) return { due: false, reason: 'updates_disabled' }
  if (!input.treeReadable) return { due: false, reason: 'process_tree_unreadable' }
  // Between turns can only be seen with the daemon's own word: a fresh state on the hook signal.
  const state = input.state
  if (!input.stateFresh || !state) return { due: false, reason: 'no_turn_signal' }
  if (state.turnInFlight) return { due: false, reason: 'turn_in_flight' }
  if (state.pendingMessages > 0 || state.activeOperations > 0) return { due: false, reason: 'pending_messages' }
  if (state.pendingPermissions > 0) return { due: false, reason: 'pending_permission' }
  if (state.openAsks > 0) return { due: false, reason: 'open_ask' }
  if (state.threadWork > 0) return { due: false, reason: 'thread_work' }
  if (state.turnSignal !== 'hooks') return { due: false, reason: 'no_turn_signal' }
  if (input.markerPending) return { due: false, reason: 'restart_already_requested' }
  if (input.personAttached !== false) return { due: false, reason: 'person_attached' }
  const stamps = (Array.isArray(input.activityMs) ? input.activityMs : []).filter(finite)
  const newest = stamps.length > 0 ? Math.max(...stamps) : null
  if (newest !== null && now - newest < BETWEEN_TURNS_MS) return { due: false, reason: 'between_turns' }
  const asksKnown = typeof state.openAsks === 'number' && Number.isFinite(state.openAsks)
  if (!asksKnown && newest !== null && now - newest < QUIET_WINDOW_MS) return { due: false, reason: 'open_ask_unknown' }
  return { due: true, reason: UPDATE_DEADLINE_REASON }
}

/**
 * Since when the agent has been behind, as the watcher sees it: the earliest of the record's own since while the
 * record still says it is behind (`prevBehind`: a newer release landing meanwhile keeps the clock, since releases
 * come more often than the bound), the moment the install landed when the target is the installed build, and now.
 * @param {{ prevBehind: boolean, prevSince: string | null | undefined, target: string | null,
 *   installedVersion: string | null, landedAtMs: number | null, now: number }} input
 */
export function pendingSinceMs({ prevBehind, prevSince, target, installedVersion, landedAtMs, now }) {
  const candidates = [now]
  if (target && prevBehind) {
    const at = typeof prevSince === 'string' ? Date.parse(prevSince) : Number.NaN
    if (Number.isFinite(at)) candidates.push(at)
  }
  if (target && installedVersion === target && finite(landedAtMs)) candidates.push(landedAtMs)
  return Math.min(...candidates)
}
