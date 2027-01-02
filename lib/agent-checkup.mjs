/**
 * agent-checkup: the PURE classifier and planner of the check up pass
 * (PLAN-doctor.md section 4.2, packet P2).
 *
 * The watcher builds ONE observation per agent from the observers the keep-alive
 * sweep already has (process tree, agent-state.json, launch-status, beacon
 * heartbeat, transcript tail, update state), then asks THIS module two things:
 *
 *   diagnoseAgent(obs)             -> findings, naming the cause C3 to C10
 *   planRepairs(findings, gates)   -> actions, the safe step for each finding
 *
 * Nothing here touches a file, a process, a clock or the network: `now` is a
 * field of the observation, so every rule is a table in test/agent-checkup.test.ts
 * and a one-line mutant of any guard turns a named row red. The executor that
 * acts on the plan is the existing one; only a `restart` or `start` step ever
 * touches a process.
 *
 * Causes (C1 and C2 are the backend's, they need no computer):
 *
 *   C3 daemon_down | beacon_stale      claude lives, the daemon is gone or its beacon is stale; never while that
 *                                      claude is inside its start grace (a slow start), and a plugin file the
 *                                      channel needs that is gone is named in the evidence; past a KNOWN
 *                                      start grace, recent session activity does not hold its restart (deafwatch)
 *   C4 not_running | launch_failed |   no claude and no daemon; a named launch failure or an agent
 *      needs_first_launch              never started is REPORTED, never retried in a loop
 *   C5 no_reply | stuck_screen         owner messages delivered and no transcript activity for the
 *                                      wedge window, or a screen nobody can answer
 *   C6 stale_plugin                    the running version is below the installed or published one
 *   C7 job_past_deadline | validation_stalled | drain_too_long | staged_not_applied
 *   C8 login_expired                   authentication_failed; REPORT ONLY
 *   C9 usage_limit                     rate_limit; REPORTED while usage is still out. Once usage is back
 *                                      (the reset passed, or the login changed after the limit) the safe
 *                                      fix is `free_limit`: ONE Enter on the limit screen the watcher
 *                                      read (Kc 2026-11-01, msg 180081, changing #273's "report only")
 *   C10 account_screen                the visible account or copy prompt needs the owner's consent.
 *                                      It supersedes transcript errors and holds every automatic restart.
 *
 * Plan rules, in the order the plan lists them:
 *
 *   report first   C8, C9 and every cause the watcher may not fix, because a restart cannot help them.
 *   free the limit C9 with usage back and a way to press here: `free_limit`, at most once an hour
 *                  (held `one_enter_per_hour` inside it). It is one key, not a restart.
 *   switched off   a check up the Helper started with nobody pressing (the job's `alone`) for an agent its
 *                  computer's keep-alive list does not name (`notKeptAlone`: Always on off, the computer's
 *                  switch off or never set, or the list unread) plans NO restart and NO start, not even
 *                  C3's: the Helper never starts it alone. Held `not_kept_running`; the owner's press
 *                  is never marked alone and is unchanged.
 *   never restart  a restart or start is NEVER planned while C8 or C9 is a finding (a restart of a
 *                  signed out session only adds a failed launch), nor after a named launch failure.
 *                  The one exception is C3 (packet P3, the brief's decision): claude runs and only its
 *                  connector is down. The connector is not the model, restarting it needs no login and
 *                  no quota, and it is what carries the login or limit report and the owner's next
 *                  message, so the pass fixes it in the same pass that reports C8 or C9. It still goes
 *                  through the safe table and the budget; a C4 start stays blocked.
 *   then update    C6 `update`, C7 `repair` (one of them, repair covers both); file level, they touch
 *                  no process, so they run even when the moment is unsafe.
 *   then restart   C3, C4 (`start`), C5, and the restart that applies an update. ONE per pass. It goes
 *                  through the keep-alive gates: decideSafeMoment (never a kill of an unsafe session,
 *                  finding 9; unknown is unsafe), then decideRestartBudget (1 per 30 min, 3 attempts
 *                  then `failed`). A held step is `skipped` with its reason and `waiting_idle`.
 *                  A WEDGE (C5) is a turn in flight by definition, and the daemon still owes the reply
 *                  it was sent: for C5 the turn, the owed messages and a delivery in flight hold the
 *                  restart only while the session is still making progress (`progressMs`, its own
 *                  newest model turn and hook event, inside the wedge window). Both must have been
 *                  read, from a fresh state with hooks: no evidence keeps the hold (REVIEW-0432 F1). Before this rule the
 *                  check up found the wedge and held its fix until the turn was 2 hours stale
 *                  (helperwedge finding 1, the production test on KC's MacBook, 2026-11-12).
 *   then verify    once, by the boot hello, only after a restart or start was planned.
 *
 * Plain JavaScript, node >= 18. The only import is the pure keep-alive plan.
 */

import {
  CHANNEL_START_GRACE_MS, CLAUDE_LOGIN_EXPIRED_OUTCOME, GATE_HELD_OUTCOME_PREFIX, MAX_ATTEMPTS_PER_TARGET, REPORT_STRING_MAX, decideDeafExplained, decideRestartBudget,
  beganAfter, decideSafeMoment, isOwnerAskedOutcome,
} from './keepalive-plan.mjs'
import { COULD_NOT_RESTART, HELD_BY_OTHER_LIMIT } from './limit-screen.mjs'

// -- Contract constants -----------------------------------------------------------------------

/** Owner messages delivered and no transcript activity for this long is a wedge (plan 7.2, proposal). */
export const WEDGE_WINDOW_MS = 10 * 60_000
/** A beacon heartbeat older than this, while claude runs, is a daemon that stopped beating. */
export const BEACON_STALE_MS = 5 * 60_000
/** validationPending older than this is an update that never validated. */
export const VALIDATION_WINDOW_MS = 10 * 60_000
/** A daemon in drain mode longer than this is stuck (plan 3, C7 "more than N minutes"). */
export const DRAIN_MAX_MS = 15 * 60_000
/** The whole pass, inside the backend's 75 s result window (plan 4.2). */
export const PASS_DEADLINE_MS = 75_000
/** The owner action text is bounded like every other string the backend takes. */
export const OWNER_TEXT_MAX = 240
/** Never more than one Enter on an agent's limit screen per hour (lib/limit-screen.mjs pins the same number). */
export const LIMIT_ENTER_MIN_INTERVAL_MS = 60 * 60_000

export const CAUSES = Object.freeze({
  C3: 'daemon_down',
  C4: 'dead_session',
  C5: 'wedged_session',
  C6: 'stale_plugin',
  C7: 'stuck_update',
  C8: 'login_expired',
  C9: 'usage_limit',
  C10: 'account_screen',
})

/** A start held on the account question, or on the confirmation after it (bin/hoai-core.mjs, with no terminal). */
const ACCOUNT_HELD_OUTCOMES = new Set([`${GATE_HELD_OUTCOME_PREFIX}account`, `${GATE_HELD_OUTCOME_PREFIX}copy`])

/** launch-status outcomes that mean a launch FAILED and said why (bin/bgos-agent). */
const NAMED_LAUNCH_FAILURES = new Set([
  'exited-during-startup',
  'plugin-root-missing',
  'node-missing',
  'hoai-exited-without-status',
  'tmux-failed',
  // run.sh keeps trying by itself; a start from here would only wait beside it.
  'folder-check-stuck',
])
const SIGNED_OUT_OUTCOME = 'live-but-not-signed-in'

const REPORT_ORDER = ['C10', 'C8', 'C9', 'C4']

// -- Small helpers ----------------------------------------------------------------------------

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)([-\w.]*)$/

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clip(value, max = REPORT_STRING_MAX) {
  const text = String(value ?? '')
  return text.length > max ? text.slice(0, max) : text
}

function msOf(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Numeric version compare: negative, 0, positive; null when either side does not parse. */
export function compareVersions(a, b) {
  const left = typeof a === 'string' ? VERSION_RE.exec(a) : null
  const right = typeof b === 'string' ? VERSION_RE.exec(b) : null
  if (!left || !right) return null
  for (let i = 1; i <= 3; i++) {
    const diff = Number(left[i]) - Number(right[i])
    if (diff !== 0) return diff
  }
  // 0.75.0-rc1 is below 0.75.0.
  if (left[4] === right[4]) return 0
  if (!left[4]) return 1
  if (!right[4]) return -1
  return left[4] < right[4] ? -1 : 1
}

function newestVersion(versions) {
  let best = null
  for (const version of versions) {
    if (typeof version !== 'string' || !VERSION_RE.test(version)) continue
    if (best === null || compareVersions(version, best) > 0) best = version
  }
  return best
}

/**
 * @typedef {{
 *   cause: string, code: string, fixable: boolean, evidence: string,
 *   from?: string | null, to?: string | null, resetAt?: string | null,
 *   outcome?: string, screen?: string, reasons?: string[],
 *   how?: string | null, keyPathReason?: string | null, lastEnterAtMs?: number | null,
 *   cannotRestart?: boolean, refusedHere?: string, pastGrace?: boolean,
 * }} Finding
 * @typedef {{ kind: string, text: string }} OwnerAction
 * @typedef {{
 *   action: 'report' | 'free_limit' | 'update' | 'repair' | 'restart' | 'start' | 'verify',
 *   causes: string[], outcome: 'planned' | 'skipped', reason: string | null,
 *   state?: string, code?: string, ownerAction?: OwnerAction, via?: string, deadlineMs?: number,
 *   retryAtMs?: number,
 * }} Action
 */

/**
 * @param {string} cause
 * @param {string} code
 * @param {boolean} fixable
 * @param {string} evidence
 * @param {Partial<Finding>} [extra]
 * @returns {Finding}
 */
function finding(cause, code, fixable, evidence, extra = {}) {
  return { cause, code, fixable, evidence: clip(evidence), ...extra }
}

// -- The classifier ---------------------------------------------------------------------------

/**
 * @typedef {{
 *   now: number,
 *   assistantId: string,
 *   claudeAlive: boolean | null,        // a live claude for this agent; null = process table unreadable
 *   daemonAlive: boolean | null,        // a live daemon pid for it; null = unknown
 *   descendants: string[] | null,       // claude's descendant command lines; null = unreadable
 *   agentState: object | null,          // parsed agent-state.json (keepalive-plan parseAgentState)
 *   stateFresh: boolean,
 *   activityMs: Array<number | null>,   // lastActivityAt, events.jsonl mtime, transcript mtime
 *   chatActivityMs?: Array<number | null>, // the chats its claudes are in now (after /clear not the pinned one); read only for a dead connector
 *   beaconHeartbeatAtMs: number | null,
 *   claudeStartedAtMs?: number | null,         // the newest start of the agent's own claude; inside the start
 *                                              // grace no connector cause is named. Absent = unknown = judged as before
 *   deafBudget?: { allowed: boolean, state: string, reason: string | null } | null, // the restart limits
 *                                              // of a dead connector (lib/agent-restart.mjs decideDeafBudget); absent = the usual ones
 *   missingPluginFiles?: string[] | null,      // files the channel starts from that are gone from the plugin root
 *   launchStatus: { outcome: string, atMs?: number | null } | null,
 *   hasSupervisor: boolean,
 *   hasLaunchRecipe: boolean,
 *   messagesDeliveredAtMs: number | null,      // newest owner message delivered: the transcript's user entry or
 *                                              // queue line, or the daemon's first owed owner message
 *   lastTranscriptActivityAtMs: number | null, // newest real model activity
 *   progressMs?: Array<number | null>,         // the SESSION's own progress: its newest model turn, its newest
 *                                              // hook event. Absent = never read = unknown (a wedge keeps its hold)
 *   stuckScreen: string | null,                // a named screen nobody can answer
 *   accountScreen?: boolean,
 *   runningVersion: string | null,
 *   installedVersion: string | null,
 *   publishedVersion: string | null,
 *   belowFloor: boolean,                       // the backend's isPairingOutdated, when it told us
 *   update: { jobDeadlineAtMs, validationPendingSinceMs, drainSinceMs, stagedNeverApplied },
 *   transcriptError: { kind: 'authentication_failed' | 'rate_limit', resetAt: string | null } | null,
 *   limitFree?: {                               // only under a rate_limit; absent = still limited
 *     usageBack: boolean, how: 'reset_passed' | 'login_changed' | null,
 *     keyPath: { ok: boolean, reason: string }, // can this computer press a key in the agent's screen?
 *     lastEnterAtMs: number | null,             // the last Enter on its limit screen (one per hour)
 *     canRestart?: boolean,                     // the login changed and this check up may restart it on the new one
 *     refusedHere?: string,                     // the reset has passed, but the login signed in now is refused until later, or cannot be read
 *   } | null,
 *   lastRestartAtMs: number | null,
 *   attempts: number,
 *   deafRestarts?: number,                      // with nobody pressing: every restart the Helper made for the dead connector, the sweep's too
 *   notKeptAlone?: boolean,                     // a check up the Helper started alone, for an agent not kept running
 * }} Observation
 */

/**
 * Name every cause the observation shows. Unknown is not a diagnosis: a process
 * table that could not be read names no process cause (C3 to C5).
 * @param {Observation} obs
 */
export function diagnoseAgent(obs) {
  /** @type {Finding[]} */
  const out = []
  const now = obs.now
  const launchOutcome = typeof obs.launchStatus?.outcome === 'string' ? obs.launchStatus.outcome : null

  // The pane is current. An older transcript error cannot authorize Enter on a consent screen.
  // A start that left the question up says so itself, for a window nobody can read now: of its own claude, not of one that began later.
  const asked = isOwnerAskedOutcome(launchOutcome) && !beganAfter(msOf(obs.claudeStartedAtMs), msOf(obs.launchStatus?.atMs))
  const account = obs.claudeAlive === true ? obs.accountScreen || asked : null
  // A start with no window to leave it in was held on it: nothing runs, and another start meets the same question.
  const accountHeld = obs.claudeAlive === false && obs.daemonAlive === false && ACCOUNT_HELD_OUTCOMES.has(/** @type {string} */ (launchOutcome))
  if (account) {
    out.push(finding('C10', 'account_screen', false, 'Claude account screen is waiting for the owner'))
  } else if (accountHeld) {
    out.push(finding('C10', 'account_screen', false, 'the last start was held on the Claude account screen, which waits for the owner', { held: true }))
  }
  const errorKind = account ? null : obs.transcriptError?.kind ?? null
  // deafwatch review F2: hoai-core's own verdict on THIS claude (a status written at or after its start):
  // its channel never beat and the shared Claude login failed, so hoai does not relaunch it, and neither may we.
  const launcherLoginFailed =
    obs.claudeAlive === true && decideDeafExplained({ outcome: launchOutcome, statusAtMs: msOf(obs.launchStatus?.atMs), claudeStartedAtMs: msOf(obs.claudeStartedAtMs) }) !== null
  const signedOut = errorKind === 'authentication_failed' || launchOutcome === SIGNED_OUT_OUTCOME || launcherLoginFailed
  const limited = errorKind === 'rate_limit'
  if (signedOut && !account) {
    const evidence = errorKind
      ? 'the transcript ends in authentication_failed'
      : launcherLoginFailed
        ? `the launcher found the shared Claude login failed (${CLAUDE_LOGIN_EXPIRED_OUTCOME})`
        : 'the last launch came up signed out'
    out.push(finding('C8', 'login_expired', false, evidence, launcherLoginFailed ? { launcherSaid: true } : {}))
  }
  if (limited) {
    // Fixable ONLY with proof that usage is back AND a way to press here; otherwise a report, as before.
    const free = isRecord(obs.limitFree) ? obs.limitFree : null
    // That reset has passed, and the agent is held by the login signed in now (lib/watcher-limit.mjs refusedPastReset): it is no answer then.
    const refusedHere = typeof free?.refusedHere === 'string' ? free.refusedHere : null
    const resetAt = refusedHere === null && typeof obs.transcriptError.resetAt === 'string' ? obs.transcriptError.resetAt : null
    const usageBack = free?.usageBack === true
    const how = usageBack && (free.how === 'reset_passed' || free.how === 'login_changed') ? free.how : null
    // On the login proof the same step can restart it on the new login, where no key can be pressed too.
    const canRestart = how === 'login_changed' && free.canRestart === true
    const canPress = how !== null && (free.keyPath?.ok === true || canRestart)
    const keyPathReason = how !== null && !canPress ? clip(free.keyPath?.reason || 'unknown', 40) : null
    const evidence = how ? `usage limit, usage is back (${how})` : refusedHere ? `usage limit, its reset has passed, held by the login signed in now (${clip(refusedHere, 40)})` : resetAt ? `usage limit, resets at ${resetAt}` : 'usage limit, reset time unknown'
    out.push(finding('C9', 'usage_limit', canPress, evidence, { resetAt, how, keyPathReason, lastEnterAtMs: canPress && !canRestart ? msOf(free.lastEnterAtMs) : null, ...(free?.cannotRestart === true ? { cannotRestart: true } : {}), ...(refusedHere ? { refusedHere } : {}) }))
  }
  const explained = account || signedOut || limited

  // C3 / C4 / C5: the process table.
  if (obs.claudeAlive === true) {
    // A claude still inside its start grace is a launch coming up: its MCP server and daemon take a
    // moment, and a check up in that moment must not call the slow start a dead connector (deafwatch).
    const started = msOf(obs.claudeStartedAtMs)
    const starting = started !== null && now - started < CHANNEL_START_GRACE_MS
    // A plugin file the channel needs that is gone is named: a restart alone cannot bring it back.
    const missing = Array.isArray(obs.missingPluginFiles) && obs.missingPluginFiles.length > 0 ? `; missing ${obs.missingPluginFiles.join(', ')}` : ''
    if (starting) {
      // no finding yet
    } else if (obs.daemonAlive === false) {
      out.push(finding('C3', 'daemon_down', true, `claude is running and no daemon is${missing}`, { pastGrace: started !== null }))
    } else {
      const beat = msOf(obs.beaconHeartbeatAtMs)
      if (beat !== null && now - beat > BEACON_STALE_MS) {
        out.push(finding('C3', 'beacon_stale', true, `the beacon last beat ${Math.round((now - beat) / 60_000)} min ago while claude runs${missing}`, { pastGrace: started !== null }))
      }
    }
    if (!explained) {
      const delivered = msOf(obs.messagesDeliveredAtMs)
      const lastActivity = msOf(obs.lastTranscriptActivityAtMs)
      if (typeof obs.stuckScreen === 'string' && obs.stuckScreen) {
        out.push(finding('C5', 'stuck_screen', true, `stuck on a screen nobody can answer: ${obs.stuckScreen}`, { screen: obs.stuckScreen }))
      } else if (delivered !== null && now - delivered >= WEDGE_WINDOW_MS && (lastActivity === null || lastActivity < delivered)) {
        out.push(finding('C5', 'no_reply', true, `no reply to a message delivered ${Math.round((now - delivered) / 60_000)} min ago`))
      }
    }
  } else if (obs.claudeAlive === false && obs.daemonAlive === false) {
    if (accountHeld) {
      // Already C10 above: only the owner can answer it.
    } else if (launchOutcome === SIGNED_OUT_OUTCOME) {
      // Already C8 above: the launch is explained, a start would only fail again.
    } else if (launchOutcome !== null && (NAMED_LAUNCH_FAILURES.has(launchOutcome) || launchOutcome.startsWith('gate-'))) {
      out.push(finding('C4', 'launch_failed', false, `the last launch failed: ${launchOutcome}`, { outcome: launchOutcome }))
    } else if (!obs.hasSupervisor && !obs.hasLaunchRecipe) {
      out.push(finding('C4', 'needs_first_launch', false, 'not running, and nothing here knows how to start it'))
    } else {
      out.push(finding('C4', 'not_running', true, 'no claude and no daemon for this agent'))
    }
  }

  // C6: running below what is installed, published, pending, or the backend's floor.
  const target = newestVersion([
    obs.installedVersion,
    obs.publishedVersion,
    obs.stateFresh ? obs.agentState?.pendingRestartVersion : null,
  ])
  const behind = target !== null && compareVersions(obs.runningVersion, target) < 0
  if (behind || obs.belowFloor === true) {
    out.push(
      finding(
        'C6',
        'stale_plugin',
        true,
        behind ? `running ${obs.runningVersion}, ${target} is available` : `running ${obs.runningVersion ?? 'an unknown version'}, below the app minimum`,
        { from: obs.runningVersion ?? null, to: behind ? target : null },
      ),
    )
  }

  // C7: an update that is past a deadline or a window.
  const update = isRecord(obs.update) ? obs.update : {}
  const stuck = []
  const deadline = msOf(update.jobDeadlineAtMs)
  if (deadline !== null && now > deadline) stuck.push('job_past_deadline')
  const validating = msOf(update.validationPendingSinceMs)
  if (validating !== null && now - validating > VALIDATION_WINDOW_MS) stuck.push('validation_stalled')
  const draining = msOf(update.drainSinceMs)
  if (draining !== null && now - draining > DRAIN_MAX_MS) stuck.push('drain_too_long')
  if (update.stagedNeverApplied === true) stuck.push('staged_not_applied')
  if (stuck.length > 0) out.push(finding('C7', stuck[0], true, `the update is stuck: ${stuck.join(', ')}`, { reasons: stuck }))

  return out.sort((a, b) => Number(a.cause.slice(1)) - Number(b.cause.slice(1)))
}

// -- The gates --------------------------------------------------------------------------------

/**
 * The keep-alive gates for this observation: the safe moment (design 6 table)
 * and the restart budget inputs. Pure; the planner reads only this.
 * @param {Observation} obs
 */
export function buildGates(obs, findings = diagnoseAgent(obs)) {
  const state = obs.stateFresh === true ? (obs.agentState ?? null) : null
  // Only a wedge lifts the turn hold, and only when the session made no progress for the wedge window.
  const wedged = findings.some((f) => f.cause === 'C5')
  // A connector down under a claude KNOWN to be past its start grace is deaf: recent session activity
  // does not hold its restart (deafwatch). An unknown start keeps the hold, and so
  // does an agent whose three restarts are used up: a person may be typing in it by hand.
  const deafChannel = findings.some((f) => f.cause === 'C3' && f.pastGrace === true) && !(Math.max(obs.attempts, obs.deafRestarts ?? 0) >= MAX_ATTEMPTS_PER_TARGET)
  const connectorDown = findings.some((f) => f.cause === 'C3')
  return {
    now: obs.now,
    lastRestartAtMs: msOf(obs.lastRestartAtMs),
    attempts: Number.isInteger(obs.attempts) ? obs.attempts : 0,
    notKeptAlone: obs.notKeptAlone === true,
    deafBudget: connectorDown ? obs.deafBudget ?? null : null,
    safeMoment: decideSafeMoment({
      running: obs.claudeAlive,
      stateFresh: obs.stateFresh === true && state !== null,
      state,
      descendants: obs.descendants,
      activityMs: connectorDown ? [...(obs.activityMs ?? []), ...(obs.chatActivityMs ?? [])] : obs.activityMs,
      now: obs.now,
      wedge: wedged ? { windowMs: WEDGE_WINDOW_MS, progressMs: Array.isArray(obs.progressMs) ? obs.progressMs : null } : null,
      deafChannel,
    }),
  }
}

// -- The planner ------------------------------------------------------------------------------

// Never put a login (including its local part) into chat or checkup evidence.
export function accountScreenText(agent) {
  return `${agent} is waiting on the account screen. Copying shares this conversation's history, including files Claude read, with the current Claude account on this computer. Check the account in the agent window before you decide.`
}

/** @param {Finding} f @returns {OwnerAction} */
function ownerActionFor(f) {
  switch (f.code) {
    case 'account_screen':
      if (f.held) return { kind: 'account_screen', text: "Claude Code asks which login to continue this agent's chat on, and only you can choose. In a terminal, open the agent's folder, run hoai and choose there whether to share the conversation history with the current Claude account. Then close it and restart the agent." }
      return { kind: 'account_screen', text: "Open the agent window and review the account screen. Choose there whether to share the conversation history with the current Claude account." }
    case 'login_expired':
      return {
        kind: 'login',
        text: 'Claude Code is signed out on this computer. Open the agent and type /login; every agent on this login comes back.',
      }
    case 'usage_limit':
      // The login changed, and every restart the Helper may make for this limit failed (lib/watcher-limit.mjs otherLoginNow).
      if (f.cannotRestart) return { kind: 'press_enter', text: `${COULD_NOT_RESTART} Tap Restart now.` }
      if (f.refusedHere) {
        return {
          // Where it is not sure the owner is offered a Restart, as above. Nobody signed in is what the account file says: a login that leaves no name there is one too.
          kind: f.refusedHere === 'maybe_its_own_limit' || f.refusedHere === 'no_login_in_account_file' ? 'press_enter' : 'wait',
          text: f.refusedHere === 'no_login_in_account_file' ? 'The usage limit that stopped this agent has reset, but the Helper sees nobody signed in to Claude here. Sign in. If you already did, or the agent stays stopped after that, tap Restart.'
            : HELD_BY_OTHER_LIMIT[f.refusedHere] ?? `The usage limit that stopped this agent has reset. The Helper could not read ${f.refusedHere === 'history_unreadable' ? "this agent's history" : 'which Claude login is signed in'} just now. Try again in a few minutes.`,
        }
      }
      if (f.how) {
        // Usage is back but nothing on this computer can press in the agent's window (keyPathReason).
        return {
          kind: 'press_enter',
          text: 'Usage is available again, but the agent is still on the usage limit screen and the watcher cannot press keys in its window here. Tap Restart now, or press Enter on Stop and wait for limit to reset in its window.',
        }
      }
      return {
        kind: 'wait',
        text: f.resetAt
          ? `The Claude usage limit was reached; it resets at ${f.resetAt}.`
          : 'The Claude usage limit was reached. The agent comes back on its own when the limit resets.',
      }
    case 'launch_failed':
      return { kind: 'fix_launch', text: `The last start did not come up (${f.outcome}). Open the agent on the computer to see why.` }
    case 'needs_first_launch':
      return { kind: 'first_launch', text: 'This agent has not been started on this computer yet. Start it once from its folder.' }
    default:
      return { kind: 'check', text: f.evidence }
  }
}

/**
 * The safe step for each finding.
 * @param {Finding[]} findings
 * @param {{
 *   now: number, lastRestartAtMs: number | null, attempts: number,
 *   safeMoment: { safe: boolean, reason: string },
 * }} gates
 * @returns {Action[]}
 */
export function planRepairs(findings, gates) {
  const has = (/** @type {string} */ cause) => findings.some((f) => f.cause === cause)
  /** @type {Action[]} */
  const actions = []

  // 1. Report the causes the watcher may not fix, first.
  const reported = findings
    .filter((f) => !f.fixable)
    .sort((a, b) => REPORT_ORDER.indexOf(a.cause) - REPORT_ORDER.indexOf(b.cause))
  for (const f of reported) {
    actions.push({ action: 'report', causes: [f.cause], outcome: 'planned', reason: null, code: f.code, ownerAction: ownerActionFor(f) })
  }

  // 1b. The usage limit with usage back: ONE Enter on the limit screen, at most once an hour; the hour
  // never holds a step that can restart the agent on a new login (its lastEnterAtMs is then null).
  const limit = findings.find((f) => f.cause === 'C9' && f.fixable)
  if (limit) {
    const last = msOf(limit.lastEnterAtMs)
    if (last !== null && gates.now - last < LIMIT_ENTER_MIN_INTERVAL_MS) {
      actions.push({ action: 'free_limit', causes: ['C9'], outcome: 'skipped', reason: 'one_enter_per_hour', state: 'waiting_idle', retryAtMs: last + LIMIT_ENTER_MIN_INTERVAL_MS })
    } else {
      actions.push({ action: 'free_limit', causes: ['C9'], outcome: 'planned', reason: null })
    }
  }

  // 2. Files: one update or repair. Repair covers a stale plugin too.
  const stuckUpdate = has('C7')
  const stale = has('C6')
  /** @type {string[]} */
  const fileCauses = []
  if (stale) fileCauses.push('C6')
  if (stuckUpdate) fileCauses.push('C7')
  if (fileCauses.length > 0) {
    actions.push({ action: stuckUpdate ? 'repair' : 'update', causes: fileCauses, outcome: 'planned', reason: null })
  }

  // 3. Process: one restart or start for every cause that wants one.
  const restartCauses = findings
    .filter((f) => (f.cause === 'C3' || f.cause === 'C4' || f.cause === 'C5') && f.fixable)
    .map((f) => f.cause)
  if (stale) restartCauses.push('C6')
  if (stuckUpdate) restartCauses.push('C7')
  if (restartCauses.length > 0) {
    /** @type {'start' | 'restart'} */
    const action = findings.some((f) => f.cause === 'C4' && f.fixable) ? 'start' : 'restart'
    const causes = [...new Set(restartCauses)].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
    const blocked = restartBlock(findings, gates)
    if (blocked) {
      actions.push({ action, causes, outcome: 'skipped', reason: blocked.reason, state: blocked.state })
    } else {
      actions.push({ action, causes, outcome: 'planned', reason: null })
      // 4. Verify once, by the boot hello, after something booted.
      actions.push({ action: 'verify', causes, outcome: 'planned', reason: null, via: 'boot_hello', deadlineMs: PASS_DEADLINE_MS })
    }
  }

  return actions
}

/**
 * Why the restart may not happen, or null when it may. The first answer wins.
 * @param {Finding[]} findings
 * @param {{ now: number, lastRestartAtMs: number | null, attempts: number, notKeptAlone?: boolean, deafBudget?: { allowed: boolean, state: string, reason: string | null } | null, safeMoment: { safe: boolean, reason: string } }} gates
 * @returns {{ reason: string, state: string } | null}
 */
function restartBlock(findings, gates) {
  // The owner switched it off: the Helper never starts or restarts it alone, whatever it found.
  if (gates.notKeptAlone === true) return { reason: NOT_KEPT_ALONE, state: 'blocked' }
  if (findings.some((f) => f.cause === 'C10')) return { reason: 'blocked_by_account_screen', state: 'blocked' }
  // A restart cannot fix a login or a usage limit, and a restart of a signed out session only adds a failed launch.
  // A dead connector under a live claude (C3) is the exception: its restart needs neither, and it carries the report.
  // Unless the launcher itself found the login failed under THIS claude and chose not to relaunch it
  // (deafwatch review F2): then the connector is down because of the login, and a restart meets the same wall.
  const connectorDown = findings.some((f) => f.cause === 'C3')
  if (findings.some((f) => f.cause === 'C8' && f.launcherSaid === true)) return { reason: 'blocked_by_login', state: 'blocked' }
  if (!connectorDown && findings.some((f) => f.cause === 'C8')) return { reason: 'blocked_by_login', state: 'blocked' }
  if (!connectorDown && findings.some((f) => f.cause === 'C9')) return { reason: 'blocked_by_usage_limit', state: 'blocked' }
  // A launch that failed and said why is reported, never retried in a loop.
  const launch = findings.find((f) => f.cause === 'C4' && !f.fixable)
  if (launch) return { reason: launch.code, state: 'blocked' }
  // Never a kill of an unsafe session; unknown is unsafe.
  if (!gates.safeMoment || gates.safeMoment.safe !== true) {
    return { reason: gates.safeMoment?.reason ?? 'process_tree_unreadable', state: 'waiting_idle' }
  }
  const budget = gates.deafBudget ?? decideRestartBudget({
    now: gates.now,
    lastRestartAtMs: gates.lastRestartAtMs,
    attempts: gates.attempts,
    pendingKind: 'waiting_idle',
  })
  if (!budget.allowed) return { reason: budget.reason, state: budget.state }
  return null
}

/** Why a check up the Helper started alone held its start or restart: the agent is not kept running. */
export const NOT_KEPT_ALONE = 'not_kept_running'

// -- The pass ---------------------------------------------------------------------------------

/**
 * Classify and plan in one call: what the watcher posts as `findings` and `actions`.
 * @param {Observation} obs
 */
export function checkupPass(obs) {
  const findings = diagnoseAgent(obs)
  return { findings, actions: planRepairs(findings, buildGates(obs, findings)) }
}
