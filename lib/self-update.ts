import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

import { readPublishedReleaseTag, releaseTagRefspec, releaseTagVersion } from './published-release.mjs'

export const AUTO_UPDATE_STATE_FILE = 'auto-update.json'
export const AUTO_UPDATE_LOCK_FILE = 'bgos-auto-update.lock'
export const AUTO_UPDATE_SAFETY_FILE = 'bgos-auto-update-disabled.json'
export const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000
export const UPDATE_JITTER_MAX_MS = 60 * 60 * 1000
export const UPDATE_HEALTHY_AFTER_MS = 60 * 1000
export const UPDATE_DRAIN_POLL_MS = 500
export const UPDATE_LOCK_STALE_MS = 10 * 60 * 1000
/** How long a TRIGGERED (one-click) update waits for intake to drain
 *  before giving up. A scheduled check keeps the unbounded wait (it has
 *  all night); a click has a person watching a progress sheet, and a
 *  daemon stuck draining behind a wedged operation is the mute outage
 *  wearing a spinner. Clone installs un-drain and fail 'drain_timeout';
 *  marketplace installs proceed (lib/update-rpc.ts), because the install
 *  lands in a different directory and the running code is in memory. */
export const UPDATE_DRAIN_TIMEOUT_MS = 45_000
/** How long a SCHEDULED update waits for a quiet moment before it gives up for
 *  now. It used to wait for ever (HOAI product board row a741d98b, Pylon 929,
 *  2026-10-11: a staged update waited on a wedged operation, with intake closed
 *  and every send refused, for as long as the daemon lived). The wait does NOT
 *  close intake or refuse a tool call: a pending update only defers the
 *  restart. Longer than a person's longest approval wait (30 min is the card
 *  expiry) would be the old outage again; 15 min covers the ordinary turn. */
export const UPDATE_SCHEDULED_QUIET_CEILING_MS = 15 * 60 * 1000
/** After a scheduled update gave up because the daemon never went quiet, the
 *  next attempt is this soon, not at the next periodic check. */
export const UPDATE_BUSY_RETRY_MS = 30 * 60 * 1000
/** An in-flight operation, or an unanswered inbound, older than this is not
 *  work a drain should wait for: it is wedged or abandoned (a queued wake
 *  delivery nobody read, a reply owed to a conversation that moved on). The
 *  longest legitimate wait is an owner's approval card, 30 min. */
export const UPDATE_STALE_WORK_MS = 30 * 60 * 1000

const SHA_RE = /^[0-9a-f]{40}$/i

export interface Semver {
  major: number
  minor: number
  patch: number
}

export type VersionDecision =
  | { kind: 'update'; running: Semver; latest: Semver }
  | { kind: 'skip'; reason: 'invalid-version' | 'not-newer' | 'major-change' }

export function parseSemver(value: string | null | undefined): Semver | null {
  if (typeof value !== 'string') return null
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value)
  if (!match) return null
  const parsed = {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  }
  return Object.values(parsed).every(Number.isSafeInteger) ? parsed : null
}

export function compareSemver(left: Semver, right: Semver): number {
  if (left.major !== right.major) return Math.sign(left.major - right.major)
  if (left.minor !== right.minor) return Math.sign(left.minor - right.minor)
  return Math.sign(left.patch - right.patch)
}

export function decideVersionUpdate(
  runningVersion: string | null,
  latestVersion: string | null,
): VersionDecision {
  const running = parseSemver(runningVersion)
  const latest = parseSemver(latestVersion)
  if (!running || !latest) return { kind: 'skip', reason: 'invalid-version' }
  if (latest.major !== running.major) return { kind: 'skip', reason: 'major-change' }
  if (compareSemver(latest, running) <= 0) {
    return { kind: 'skip', reason: 'not-newer' }
  }
  return { kind: 'update', running, latest }
}

export function isAutoUpdateEnabled(value: string | undefined): boolean {
  // Default ON (the owner, 2026-07-18): an unset or empty flag enables auto-update.
  // Any other explicit value that is not exactly 'on' disables it, so 'off'
  // stays the hard kill switch and typos fail closed to disabled.
  if (value === undefined || value === '') return true
  return value === 'on'
}

/**
 * Does this host actually have something that will restart the daemon?
 *
 * SERVER-A OUTAGE, 2026-08-06. After installing an update the daemon used
 * to log "Exiting so the supervisor can restart the daemon" and exit, with
 * no check that a supervisor existed. On a host where nothing restarts it,
 * that is not a restart, it is a death: five of seven agents on one machine
 * went silent overnight, one at a time as each reached its update. Their
 * claude processes stayed alive and their sessions looked online, so the
 * only symptom was that nobody answered.
 *
 * So exiting is now OPT IN. A host that really is supervised sets
 * BGOS_EXIT_AFTER_UPDATE and keeps the old cycle-on-update behavior.
 * Everywhere else the daemon keeps serving on the code it already has,
 * which is worse than a restart and enormously better than being gone.
 *
 * Fails closed on typos: anything not explicitly truthy means do not exit.
 */
export function shouldExitAfterUpdate(env: Record<string, string | undefined>): boolean {
  const value = (env.BGOS_EXIT_AFTER_UPDATE ?? '').trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'on' || value === 'yes'
}

/** What a SCHEDULED update does once the new code is on disk. */
export type ScheduledRestartDecision = 'exit' | 'ladder' | 'stay'

/**
 * Whether a nightly update asks to be restarted, and how (the owner, 2026-09-26:
 * "our auto update of the plugin is working but the restart is still manual").
 *
 * THE GAP THIS CLOSES. The restart ladder (lib/update-rpc.ts) already knows how
 * to replace this process safely: it signals a keepalive, restarts a service
 * that provably owns us, or writes the marker the hoai launcher is already
 * watching for, and it STAGES when it can prove none of those. But the ladder
 * was only ever reachable from a TRIGGERED update, the one a person clicks. A
 * scheduled update installed the new version and then said nothing to anybody,
 * so 20 of 59 live agents were running older code than they held.
 *
 * WHY THIS IS NOT THE 2026-08-06 OUTAGE AGAIN. That outage was a daemon exiting
 * on the ASSUMPTION a supervisor existed; five of seven agents on one machine
 * went silent overnight. 'exit' here still requires the operator's explicit
 * BGOS_EXIT_AFTER_UPDATE opt in, unchanged. 'ladder' is different in the way
 * that matters: it does not exit, it asks an authority that has to PROVE it
 * owns this process, and stages when it cannot. The proof step is the whole
 * safety, and it is the same code the click has used since.
 *
 * Order matters. The opt in wins, because an operator who set it chose the
 * old cycle-on-update behaviour deliberately and a host that sets it is by
 * definition supervised.
 */
export function decideScheduledRestart(input: {
  /** shouldExitAfterUpdate(env): the operator's explicit opt in. */
  exitOptIn: boolean
  /** Whether a restart authority is wired in at all (server.ts injects it). */
  canAskLadder: boolean
}): ScheduledRestartDecision {
  if (input.exitOptIn) return 'exit'
  return input.canAskLadder ? 'ladder' : 'stay'
}

/**
 * The line that keeps a not-exiting daemon honest.
 *
 * Not exiting trades death for staleness: the update is on disk while the
 * process keeps running the old code, potentially for days (sessions here
 * run that long). Agent 871 made the point when reviewing this fix, and it
 * is the same distinction that cost us most of the previous week: AN
 * INSTALLED VERSION IS NOT A RUNNING VERSION. So the pending restart is
 * announced on every boot beside the auto-update banner, not once at
 * install time where it scrolls past whoever was not watching.
 *
 * Returns null when there is nothing pending, so the caller logs nothing.
 */
export function describePendingRestart(params: {
  runningVersion: string | null | undefined
  installedVersion: string | null | undefined
}): string | null {
  const running = params.runningVersion?.trim()
  const installed = pendingRestartVersionFrom(
    params.runningVersion,
    params.installedVersion,
  )
  if (!running || !installed) return null
  return (
    `Pending update: running ${running}, installed ${installed}, ` +
    'takes effect when this session restarts.'
  )
}

/** The installed-but-not-running version, or null when nothing is pending.
 *  The comparison describePendingRestart narrates, extracted so the
 *  heartbeat's updateReadiness.pendingRestartVersion (wire contract v1) and
 *  the update_rpc ladder read the exact same fact. */
export function pendingRestartVersionFrom(
  runningVersion: string | null | undefined,
  installedVersion: string | null | undefined,
): string | null {
  const running = runningVersion?.trim()
  const installed = installedVersion?.trim()
  if (!running || !installed || running === installed) return null
  return installed
}

/**
 * The build a restart of a CLONE would boot, when it is held bad on this
 * computer, else null. Never throws.
 *
 * WHY (board row 10f8bc52, the reviewer decided 2026-11-16). A clone restarts onto
 * whatever its checkout holds, not onto the target its self updater staged.
 * With a second checkout under the same HOME the checkout can move to a build
 * an agent here marked bad while this daemon's staged answer still names a
 * good one, and #185's rule (the self updater's answer wins over the
 * checkout, lib/pending-restart.ts E5) then sent the agent onto the bad build.
 * For this case the bad mark wins: nothing is pending, a click is refused
 * with version_held_bad, and the idle update holds on the running build with
 * its plain line. #185's rule stands everywhere else, so this answers only
 * with a latch reader, for a checkout that differs from the running build.
 */
export function heldBadCheckoutVersion(input: {
  installMethod?: 'marketplace' | 'clone'
  runningVersion: string | null | undefined
  readCheckoutVersion: () => string | null | undefined
  heldBad?: (version: string) => boolean
}): string | null {
  if (input.installMethod === 'marketplace' || !input.heldBad) return null
  try {
    const checkout = pendingRestartVersionFrom(input.runningVersion, input.readCheckoutVersion())
    return checkout && input.heldBad(checkout) === true ? checkout : null
  } catch {
    return null
  }
}

export function updateJitterMs(randomValue: number, maxMs = UPDATE_JITTER_MAX_MS): number {
  const bounded = Number.isFinite(randomValue)
    ? Math.min(1, Math.max(0, randomValue))
    : 0
  return Math.floor(bounded * maxMs)
}

// Node turns overflowing timeouts into 1ms timers. Reject unsafe overrides
// rather than accidentally turning a slow release poll into a tight loop.
const MAX_UPDATE_TIMEOUT_MS = 2_147_483_647

function updateTimingMs(value: string | undefined, fallback: number, min: number, max: number): number {
  if (!value?.trim()) return fallback
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback
}

export function nextUpdateCheckDelayMs(
  randomValue: number,
  env: Record<string, string | undefined> = {},
): number {
  const intervalMs = updateTimingMs(
    env.BGOS_AUTO_UPDATE_INTERVAL_MS, UPDATE_CHECK_INTERVAL_MS, 1, MAX_UPDATE_TIMEOUT_MS,
  )
  const availableJitterMs = MAX_UPDATE_TIMEOUT_MS - intervalMs
  const jitterMs = updateTimingMs(
    env.BGOS_AUTO_UPDATE_JITTER_MS,
    Math.min(UPDATE_JITTER_MAX_MS, availableJitterMs),
    0,
    availableJitterMs,
  )
  return intervalMs + updateJitterMs(randomValue, jitterMs)
}

export interface DrainSnapshot {
  activeOperations: number
  pendingMessages: number
  pendingPermissions: number
}

export function decideDrain(snapshot: DrainSnapshot): 'ready' | 'wait' {
  return snapshot.activeOperations === 0 &&
    snapshot.pendingMessages === 0 &&
    snapshot.pendingPermissions === 0
    ? 'ready'
    : 'wait'
}

/**
 * May a tool call run right now? A pending update only DEFERS the restart, so
 * a call is admitted while the daemon is merely waiting for work to finish (a
 * send IS that work finishing). It is refused only once the daemon is drained
 * and the restart is committed: drain mode on and nothing left in flight.
 */
export function decideToolAdmission(input: {
  drainMode: boolean
  snapshot: DrainSnapshot
}): 'admit' | 'refuse' {
  if (!input.drainMode) return 'admit'
  return decideDrain(input.snapshot) === 'ready' ? 'refuse' : 'admit'
}

export type DrainWaitDecision = 'ready' | 'wait' | 'timeout'

/** The bounded drain decision, table-testable: ready beats everything (a
 *  drain that completed exactly at the deadline is still a drain), then
 *  the deadline, then wait. Infinity never times out (the scheduled path). */
export function decideDrainWait(input: {
  startedAt: number
  now: number
  timeoutMs: number
  snapshot: DrainSnapshot
}): DrainWaitDecision {
  if (decideDrain(input.snapshot) === 'ready') return 'ready'
  if (Number.isFinite(input.timeoutMs) && input.now - input.startedAt >= input.timeoutMs) {
    return 'timeout'
  }
  return 'wait'
}

export class MessageActivityTracker {
  private activeCount = 0
  private readonly startedAt = new Map<symbol, number>()

  get activeOperations(): number {
    return this.activeCount
  }

  /** The in-flight operations that started within `staleAfterMs` of `nowMs`.
   *  An older one is wedged or abandoned and is not work a drain waits for. */
  freshOperations(nowMs: number, staleAfterMs: number): number {
    let fresh = 0
    for (const started of this.startedAt.values()) {
      if (nowMs - started < staleAfterMs) fresh += 1
    }
    return fresh
  }

  async track<T>(operation: () => Promise<T>): Promise<T> {
    this.activeCount += 1
    const key = Symbol('operation')
    this.startedAt.set(key, Date.now())
    try {
      return await operation()
    } finally {
      this.startedAt.delete(key)
      this.activeCount -= 1
    }
  }
}

export interface AutoUpdateState {
  schemaVersion: 1
  disabled: boolean
  resetArmed: boolean
  previousCommit: string | null
  previousVersion: string | null
  targetCommit: string | null
  targetVersion: string | null
  crashCount: number
  validationPending: boolean
  validationBootStartedAt: number | null
  rollbackPending: boolean
  lastRollbackFromCommit: string | null
  lastRollbackFromVersion: string | null
}

export const EMPTY_AUTO_UPDATE_STATE: AutoUpdateState = Object.freeze({
  schemaVersion: 1,
  disabled: false,
  resetArmed: false,
  previousCommit: null,
  previousVersion: null,
  targetCommit: null,
  targetVersion: null,
  crashCount: 0,
  validationPending: false,
  validationBootStartedAt: null,
  rollbackPending: false,
  lastRollbackFromCommit: null,
  lastRollbackFromVersion: null,
})

function freshState(): AutoUpdateState {
  return { ...EMPTY_AUTO_UPDATE_STATE }
}

function failClosedState(): AutoUpdateState {
  return { ...EMPTY_AUTO_UPDATE_STATE, disabled: true }
}

function validOptionalSha(value: unknown): string | null {
  return typeof value === 'string' && SHA_RE.test(value) ? value : null
}

function validOptionalVersion(value: unknown): string | null {
  return typeof value === 'string' && parseSemver(value) ? value : null
}

export function normalizeAutoUpdateState(value: unknown): AutoUpdateState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return failClosedState()
  }
  const raw = value as Record<string, unknown>
  const validRequired =
    raw.schemaVersion === 1 &&
    typeof raw.disabled === 'boolean' &&
    typeof raw.resetArmed === 'boolean' &&
    typeof raw.crashCount === 'number' &&
    Number.isInteger(raw.crashCount) &&
    raw.crashCount >= 0 &&
    typeof raw.validationPending === 'boolean' &&
    typeof raw.rollbackPending === 'boolean'
  const validOptionalShaFields = [
    raw.previousCommit,
    raw.targetCommit,
    raw.lastRollbackFromCommit,
  ].every((entry) => entry === null || validOptionalSha(entry) !== null)
  const validOptionalVersionFields = [
    raw.previousVersion,
    raw.targetVersion,
    raw.lastRollbackFromVersion,
  ].every((entry) => entry === null || validOptionalVersion(entry) !== null)
  const validBootTime =
    raw.validationBootStartedAt === null ||
    (typeof raw.validationBootStartedAt === 'number' &&
      Number.isFinite(raw.validationBootStartedAt) &&
      raw.validationBootStartedAt >= 0)
  if (
    !validRequired ||
    !validOptionalShaFields ||
    !validOptionalVersionFields ||
    !validBootTime
  ) {
    return failClosedState()
  }
  const previousCommit = validOptionalSha(raw.previousCommit)
  const targetCommit = validOptionalSha(raw.targetCommit)
  const previousVersion = validOptionalVersion(raw.previousVersion)
  const targetVersion = validOptionalVersion(raw.targetVersion)
  const crashCount =
    typeof raw.crashCount === 'number' &&
    Number.isInteger(raw.crashCount) &&
    raw.crashCount >= 0
      ? Math.min(2, raw.crashCount)
      : 0
  const transitionTracked =
    raw.validationPending === true ||
    raw.rollbackPending === true ||
    crashCount > 0 ||
    raw.validationBootStartedAt !== null
  const completeTransition =
    previousCommit !== null &&
    targetCommit !== null &&
    previousVersion !== null &&
    targetVersion !== null
  const hasAnyTransitionVersion =
    previousCommit !== null ||
    targetCommit !== null ||
    previousVersion !== null ||
    targetVersion !== null
  const validationPending = raw.validationPending === true
  const rollbackPending = raw.rollbackPending === true
  const validationBootStartedAt =
    typeof raw.validationBootStartedAt === 'number' &&
    Number.isFinite(raw.validationBootStartedAt) &&
    raw.validationBootStartedAt >= 0
      ? raw.validationBootStartedAt
      : null
  const validActiveTransition =
    validationPending &&
    raw.disabled === false &&
    completeTransition &&
    previousCommit !== targetCommit &&
    decideVersionUpdate(previousVersion, targetVersion).kind === 'update' &&
    (rollbackPending
      ? crashCount === 2 && validationBootStartedAt === null
      : crashCount <= 1 && (crashCount === 0 || validationBootStartedAt !== null))
  const validInactiveTransition =
    !validationPending &&
    !rollbackPending &&
    !hasAnyTransitionVersion &&
    crashCount === 0 &&
    validationBootStartedAt === null
  if (
    (transitionTracked && !validActiveTransition) ||
    (!transitionTracked && !validInactiveTransition) ||
    (raw.resetArmed === true && raw.disabled !== true) ||
    (raw.disabled === true && validationPending)
  ) {
    return failClosedState()
  }
  return {
    schemaVersion: 1,
    disabled: raw.disabled === true,
    resetArmed: raw.resetArmed === true,
    previousCommit,
    previousVersion,
    targetCommit,
    targetVersion,
    crashCount,
    validationPending,
    validationBootStartedAt,
    rollbackPending,
    lastRollbackFromCommit: validOptionalSha(raw.lastRollbackFromCommit),
    lastRollbackFromVersion: validOptionalVersion(raw.lastRollbackFromVersion),
  }
}

export function resolveAutoUpdateStatePath(daemonStateFile: string): string {
  return join(dirname(daemonStateFile), AUTO_UPDATE_STATE_FILE)
}

export function loadAutoUpdateState(filePath: string): AutoUpdateState {
  if (!existsSync(filePath)) return freshState()
  try {
    return normalizeAutoUpdateState(JSON.parse(readFileSync(filePath, 'utf8')))
  } catch {
    return failClosedState()
  }
}

export function saveAutoUpdateState(
  filePath: string,
  state: AutoUpdateState,
): boolean {
  const tmp = `${filePath}.${process.pid}.tmp`
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 })
    renameSync(tmp, filePath)
    return true
  } catch {
    try {
      unlinkSync(tmp)
    } catch {}
    return false
  }
}

export interface SharedUpdateSafety {
  schemaVersion: 1
  disabled: boolean
  resetArmed: boolean
}

export const EMPTY_SHARED_UPDATE_SAFETY: SharedUpdateSafety = Object.freeze({
  schemaVersion: 1,
  disabled: false,
  resetArmed: false,
})

export function loadSharedUpdateSafety(filePath: string): SharedUpdateSafety {
  if (!existsSync(filePath)) return { ...EMPTY_SHARED_UPDATE_SAFETY }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
    if (raw.schemaVersion !== 1) throw new Error('unsupported safety state')
    if (typeof raw.disabled !== 'boolean' || typeof raw.resetArmed !== 'boolean') {
      throw new Error('malformed safety state')
    }
    return {
      schemaVersion: 1,
      disabled: raw.disabled === true,
      resetArmed: raw.resetArmed === true,
    }
  } catch {
    return { schemaVersion: 1, disabled: true, resetArmed: false }
  }
}

export function saveSharedUpdateSafety(
  filePath: string,
  state: SharedUpdateSafety,
): boolean {
  const tmp = `${filePath}.${process.pid}.tmp`
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 })
    renameSync(tmp, filePath)
    return true
  } catch {
    try {
      unlinkSync(tmp)
    } catch {}
    return false
  }
}

export function transitionSharedSafety(
  current: SharedUpdateSafety,
  flag: string | undefined,
): SharedUpdateSafety {
  if (flag === 'off' && current.disabled && !current.resetArmed) {
    return { ...current, resetArmed: true }
  }
  if (flag === 'on' && current.disabled && current.resetArmed) {
    return { ...current, disabled: false, resetArmed: false }
  }
  return current
}

/** How long a staged build that never ran holds the hourly check before the newest published one is staged again. */
export const STAGED_LATCH_MS = 6 * 60 * 60_000

/**
 * The validating latch (validationPending) holds the hourly check while new code is on disk and has not proved
 * itself. A build that BOOTED is validating its own run and keeps the latch. A build that was staged and never
 * ran (no unattended authority could restart the session, and nobody did) used to keep it for good: every check
 * logged "deferred while the new code is validating" while newer releases came out, so the restart that came at
 * last landed on a stale build. Past STAGED_LATCH_MS the latch ends for the check: 'restage'. Pure.
 */
export function decideStagedLatch(input: {
  validationPending: boolean
  targetCommit: string | null
  runningCommit: string
  validationBootStartedAt: number | null
  stagedAtMs: number | null
  now: number
}): 'hold' | 'restage' {
  if (!input.validationPending) return 'restage'
  if (!input.targetCommit || input.targetCommit === input.runningCommit) return 'hold'
  if (input.validationBootStartedAt !== null) return 'hold'
  if (typeof input.stagedAtMs !== 'number' || !Number.isFinite(input.stagedAtMs)) return 'hold'
  return input.now - input.stagedAtMs >= STAGED_LATCH_MS ? 'restage' : 'hold'
}

export type RollbackEvent =
  | {
      kind: 'update-installed'
      previousCommit: string
      previousVersion: string
      targetCommit: string
      targetVersion: string
    }
  | { kind: 'boot'; currentCommit: string; now: number }
  | { kind: 'healthy'; currentCommit: string }
  | { kind: 'graceful-stop'; currentCommit: string }
  | { kind: 'rollback-succeeded' }

export interface RollbackTransition {
  state: AutoUpdateState
  action: 'none' | 'rollback'
}

export function transitionRollbackState(
  current: AutoUpdateState,
  event: RollbackEvent,
): RollbackTransition {
  const state = { ...current }
  if (event.kind === 'update-installed') {
    return {
      action: 'none',
      state: {
        ...state,
        disabled: false,
        resetArmed: false,
        previousCommit: event.previousCommit,
        previousVersion: event.previousVersion,
        targetCommit: event.targetCommit,
        targetVersion: event.targetVersion,
        crashCount: 0,
        validationPending: true,
        validationBootStartedAt: null,
        rollbackPending: false,
      },
    }
  }
  if (event.kind === 'rollback-succeeded') {
    return {
      action: 'none',
      state: {
        ...state,
        disabled: true,
        resetArmed: false,
        previousCommit: null,
        previousVersion: null,
        targetCommit: null,
        targetVersion: null,
        crashCount: 0,
        validationPending: false,
        validationBootStartedAt: null,
        rollbackPending: false,
        lastRollbackFromCommit: state.targetCommit,
        lastRollbackFromVersion: state.targetVersion,
      },
    }
  }
  if (state.disabled) return { state, action: 'none' }
  if (event.kind === 'healthy') {
    if (
      state.validationPending &&
      state.targetCommit === event.currentCommit &&
      state.validationBootStartedAt !== null
    ) {
      return {
        action: 'none',
        state: {
          ...state,
          previousCommit: null,
          previousVersion: null,
          targetCommit: null,
          targetVersion: null,
          crashCount: 0,
          validationPending: false,
          validationBootStartedAt: null,
          rollbackPending: false,
        },
      }
    }
    return { state, action: 'none' }
  }
  if (event.kind === 'graceful-stop') {
    if (state.targetCommit === event.currentCommit) {
      state.validationBootStartedAt = null
      state.crashCount = 0
    }
    return { state, action: 'none' }
  }
  if (state.rollbackPending) return { state, action: 'rollback' }
  if (!state.validationPending || state.targetCommit !== event.currentCommit) {
    if (state.validationPending && state.targetCommit !== event.currentCommit) {
      state.previousCommit = null
      state.previousVersion = null
      state.targetCommit = null
      state.targetVersion = null
      state.crashCount = 0
      state.validationPending = false
      state.validationBootStartedAt = null
      state.rollbackPending = false
    }
    return { state, action: 'none' }
  }
  if (state.validationBootStartedAt !== null) {
    const elapsed = event.now - state.validationBootStartedAt
    if (elapsed >= UPDATE_HEALTHY_AFTER_MS) {
      return transitionRollbackState(state, {
        kind: 'healthy',
        currentCommit: event.currentCommit,
      })
    }
    state.crashCount += 1
  }
  if (state.crashCount >= 2) {
    state.crashCount = 2
    state.validationBootStartedAt = null
    state.rollbackPending = true
    return { state, action: 'rollback' }
  }
  state.validationBootStartedAt = event.now
  return { state, action: 'none' }
}

export function transitionFlagLatch(
  current: AutoUpdateState,
  flag: string | undefined,
): AutoUpdateState {
  if (flag === 'off' && current.disabled && !current.resetArmed) {
    return { ...current, resetArmed: true }
  }
  if (flag === 'on' && current.disabled && current.resetArmed) {
    return { ...current, disabled: false, resetArmed: false }
  }
  return current
}

export type CheckoutDecision =
  | { kind: 'pull' }
  | { kind: 'restart'; reason: 'lock-held' | 'already-updated' }
  | { kind: 'skip'; reason: 'dirty-tree' | 'not-fast-forward' }

export function decideCheckoutAction(input: {
  dirty: boolean
  lockHeld: boolean
  currentCommit: string
  targetCommit: string
  canFastForward: boolean
}): CheckoutDecision {
  if (input.dirty) return { kind: 'skip', reason: 'dirty-tree' }
  if (input.lockHeld) return { kind: 'restart', reason: 'lock-held' }
  if (input.currentCommit === input.targetCommit) {
    return { kind: 'restart', reason: 'already-updated' }
  }
  if (!input.canFastForward) return { kind: 'skip', reason: 'not-fast-forward' }
  return { kind: 'pull' }
}

/**
 * Does a `git status --porcelain` body describe a tree too dirty to update?
 *
 * UNTRACKED files (porcelain `??`) and IGNORED files (`!!`) do NOT count: a
 * fetch + fast-forward merge never touches them, and git itself refuses a
 * checkout only when an untracked file would actually be overwritten (which
 * the ff-only merge surfaces on its own). Refusing on any stray file -- a
 * report .md someone dropped into the clone -- made one-click updates fail
 * with 'dirty_tree' for no real reason (incident 2026-08-24). Only TRACKED
 * modifications, staged changes, deletions, renames, or merge conflicts make
 * the tree dirty. We deliberately never `git clean`: a user's untracked files
 * are theirs to keep.
 */
export function porcelainIndicatesDirtyTree(status: string): boolean {
  return status.split('\n').some((rawLine) => {
    const line = rawLine.replace(/\r$/, '')
    if (line.length === 0) return false
    // Porcelain v1 status codes live in the first two columns; '??' is
    // untracked and '!!' is ignored. Everything else is a real change.
    if (line.startsWith('??') || line.startsWith('!!')) return false
    return true
  })
}

export interface CommandResult {
  stdout: string
  stderr: string
}

export type CommandRunner = (
  file: string,
  args: readonly string[],
  opts: { cwd: string; timeoutMs: number },
) => Promise<CommandResult>

export const runCommand: CommandRunner = (file, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { cwd: opts.cwd, timeout: opts.timeoutMs, maxBuffer: 2 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(error)
          return
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) })
      },
    )
  })

async function git(
  runner: CommandRunner,
  rootDir: string,
  args: readonly string[],
  timeoutMs = 60_000,
): Promise<string> {
  const result = await runner('git', args, { cwd: rootDir, timeoutMs })
  return result.stdout.trim()
}

async function canFastForward(
  runner: CommandRunner,
  rootDir: string,
  targetCommit: string,
): Promise<boolean> {
  try {
    const head = await git(runner, rootDir, ['rev-parse', 'HEAD'])
    const base = await git(runner, rootDir, ['merge-base', 'HEAD', targetCommit])
    return SHA_RE.test(head) && base === head
  } catch {
    return false
  }
}

function packageVersion(raw: string): string | null {
  try {
    const version = (JSON.parse(raw) as { version?: unknown }).version
    return typeof version === 'string' && parseSemver(version) ? version : null
  } catch {
    return null
  }
}

export type GitUpdateInspection =
  | { kind: 'dirty-tree' }
  | {
      kind: 'checked'
      currentCommit: string
      /** The published release tag's commit, or currentCommit when no update
       *  is due (nothing is fetched then, and nothing acts on it). */
      targetCommit: string
      /** The published release tag the target commit was resolved from. */
      releaseTag: string
      latestVersion: string | null
      versionDecision: VersionDecision
      canFastForward: boolean
    }

/** Which release tag is published right now (lib/published-release.mjs). Throws when it cannot say. */
export type PublishedTagReader = () => Promise<string>

/**
 * Where a clone may update to: EXACTLY the release the marketplace publishes,
 * never the head of origin/main (board row 84c23fab). This used to fetch
 * origin main and take its head as the target the moment main's package.json
 * carried a newer version, so a clone landed on every commit merged after the
 * bump, and on versions that were tagged but never published. Now the target
 * is the commit of the published tag (lib/published-release.mjs says why the
 * marketplace ref and not the newest tag), fetched on its own, and that tag's
 * own package.json must carry the tag's version.
 *
 * Every safety downstream is unchanged: the dirty tree check comes first and
 * reads nothing over the network, the version decision still only moves
 * forward within a major, and the fast-forward check still refuses anything
 * that is not a descendant of HEAD. So a checkout already AHEAD of the release
 * (a developer's, or a clone that followed origin/main before this) is
 * left where it is: its version is not older, and nothing moves it back.
 *
 * A published release that cannot be read, or a tag whose package.json says
 * otherwise, throws: every caller already treats a failed inspection as "no
 * update this round, keep serving".
 */
export async function inspectGitUpdate(opts: {
  rootDir: string
  runningVersion: string | null
  runner?: CommandRunner
  readPublishedTag?: PublishedTagReader
}): Promise<GitUpdateInspection> {
  const runner = opts.runner ?? runCommand
  const status = await git(runner, opts.rootDir, [
    'status',
    '--porcelain',
    '--untracked-files=normal',
  ])
  if (porcelainIndicatesDirtyTree(status)) return { kind: 'dirty-tree' }
  const releaseTag = await (opts.readPublishedTag ?? (() => readPublishedReleaseTag()))()
  const releaseVersion = releaseTagVersion(releaseTag)
  if (releaseVersion === null) throw new Error(`the published release is not a release tag: ${String(releaseTag)}`)
  const currentCommit = await git(runner, opts.rootDir, ['rev-parse', 'HEAD'])
  if (!SHA_RE.test(currentCommit)) throw new Error('git returned an invalid commit id')
  const releaseDecision = decideVersionUpdate(opts.runningVersion, releaseVersion)
  if (releaseDecision.kind !== 'update') {
    // Nothing to move to, so nothing to fetch. A depth 1 clone already at or
    // past the release (the fleet, after following main) would otherwise pull
    // the tag's whole history beyond its shallow boundary for a not-newer.
    return {
      kind: 'checked',
      currentCommit,
      targetCommit: currentCommit,
      releaseTag,
      latestVersion: releaseVersion,
      versionDecision: releaseDecision,
      canFastForward: false,
    }
  }
  // Only that one tag, and no tag auto-following: a depth 1 clone that fetched
  // every tag would pull the history of all of them.
  await git(runner, opts.rootDir, ['fetch', '--quiet', '--no-tags', 'origin', releaseTagRefspec(releaseTag)])
  const targetCommit = await git(runner, opts.rootDir, ['rev-parse', `refs/tags/${releaseTag}^{commit}`])
  if (!SHA_RE.test(targetCommit)) throw new Error('git returned an invalid commit id')
  const rawPackage = await git(runner, opts.rootDir, ['show', `${targetCommit}:package.json`])
  const latestVersion = packageVersion(rawPackage)
  if (latestVersion !== releaseVersion) {
    throw new Error(
      `the published release ${releaseTag} carries package.json version ${latestVersion ?? 'none'}`,
    )
  }
  return {
    kind: 'checked',
    currentCommit,
    targetCommit,
    releaseTag,
    latestVersion,
    versionDecision: decideVersionUpdate(opts.runningVersion, latestVersion),
    canFastForward: await canFastForward(runner, opts.rootDir, targetCommit),
  }
}

export async function runSelfUpdateDryRun(opts: {
  rootDir: string
  runningVersion: string | null
  log: (message: string) => void
  runner?: CommandRunner
  readPublishedTag?: PublishedTagReader
}): Promise<GitUpdateInspection> {
  const result = await inspectGitUpdate(opts)
  if (result.kind === 'dirty-tree') {
    opts.log('Auto-update dry run: skipped because the checkout has local changes.')
    return result
  }
  if (result.versionDecision.kind === 'update') {
    const safety = result.canFastForward ? 'fast-forward available' : 'not fast-forward'
    opts.log(
      `Auto-update dry run: ${opts.runningVersion} to ${result.latestVersion}, ${safety}.`,
    )
  } else {
    opts.log(
      `Auto-update dry run: running ${opts.runningVersion ?? 'unknown'}, ` +
        `latest ${result.latestVersion ?? 'unknown'}, no update (${result.versionDecision.reason}).`,
    )
  }
  return result
}

export interface HeldUpdateLock {
  kind: 'acquired'
  release: () => void
}

export type UpdateLockResult = HeldUpdateLock | { kind: 'held' }

/**
 * Is the shared checkout's update lock held by a live update right now? The same freshness rule
 * tryAcquireUpdateLock applies (a lock older than UPDATE_LOCK_STALE_MS is stale and free). Read only,
 * never throws: a lock that cannot be read is not held, which is today's behaviour for every caller.
 */
export function isUpdateLockHeld(lockPath: string, now = Date.now()): boolean {
  try {
    return now - statSync(lockPath).mtimeMs <= UPDATE_LOCK_STALE_MS
  } catch {
    return false
  }
}

export function tryAcquireUpdateLock(
  lockPath: string,
  now = Date.now(),
): UpdateLockResult {
  const attempt = (): HeldUpdateLock | null => {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      const token = randomUUID()
      const body = JSON.stringify({ pid: process.pid, startedAt: now, token })
      writeFileSync(fd, body)
      closeSync(fd)
      let released = false
      return {
        kind: 'acquired',
        release: () => {
          if (released) return
          released = true
          try {
            if (readFileSync(lockPath, 'utf8') === body) unlinkSync(lockPath)
          } catch {}
        },
      }
    } catch {
      return null
    }
  }
  const first = attempt()
  if (first) return first
  try {
    const age = now - statSync(lockPath).mtimeMs
    if (age <= UPDATE_LOCK_STALE_MS) return { kind: 'held' }
    unlinkSync(lockPath)
  } catch {
    return { kind: 'held' }
  }
  return attempt() ?? { kind: 'held' }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/** What a triggered (update_rpc 'update_now') run produced. 'failed' with
 *  latched:true means the checkout latched itself drained (the existing
 *  worst-case posture); every other outcome leaves intake serving. */
export type UpdateNowOutcome =
  | { kind: 'busy' }
  | { kind: 'latched' }
  | {
      kind: 'no-update'
      latestVersion: string | null
      reason: 'invalid-version' | 'not-newer' | 'major-change' | 'version_held_bad'
    }
  | { kind: 'dirty-tree' }
  | { kind: 'not-fast-forward' }
  | { kind: 'installed'; targetVersion: string }
  | { kind: 'failed'; message: string; latched: boolean }

/** applyUpdate's per-mode result. 'exited' only ever surfaces in tests
 *  (the injected exit spy returns); in production opts.exit never does. */
type ApplyUpdateOutcome =
  | 'installed'
  | 'exited'
  | 'skipped-dirty'
  | 'skipped-not-ff'
  | 'skipped-target-mismatch'
  | 'skipped-busy'
  | 'skipped-held'
  | 'failed-latched'

export interface SelfUpdaterOptions {
  /** A version held bad on this computer (lib/idle-update.mjs): never pulled, by a click or the nightly check. */
  heldBad?: (version: string) => boolean
  /** The version in the package.json of the root this daemon runs from, read now: the build a restart boots. A
   *  staged target is not handed to a click's ladder while this is held bad (heldBadCheckoutVersion). Optional:
   *  absent holds nothing. */
  readCheckoutVersion?: () => string | null
  /** The owner's choice from the app's Updates card (lib/auto-update-owner.ts), read at
   *  each scheduled check: false means the check still looks but never applies. Absent
   *  means allowed. A click (update_rpc) is gated in lib/update-rpc.ts, not here. */
  ownerAllows?: () => boolean
  rootDir: string
  stateFilePath: string
  env: Record<string, string | undefined>
  runningVersion: string | null
  log: (message: string) => void
  drainSnapshot: () => DrainSnapshot
  setDrainMode: (enabled: boolean) => void
  exit: (code: number) => void
  runner?: CommandRunner
  /** Which release is published (default: the marketplace manifest over the
   *  network, lib/published-release.mjs). Injected by the tests. */
  readPublishedTag?: PublishedTagReader
  random?: () => number
  now?: () => number
  schedule?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  delay?: (ms: number) => Promise<void>
  /**
   * Ask the restart ladder to replace this process after a SCHEDULED update
   * (the owner, 2026-09-26). server.ts wires this to the same ladder the clicked
   * update uses, so a nightly update reaches the hoai launcher's marker, a
   * keepalive signal or an owning service by exactly the path a click does,
   * including its refusal to act on an authority it cannot prove owns us.
   *
   * Resolves true when the ladder took the restart on (this process is
   * expected to die), false when it staged. OPTIONAL: a host that wires
   * nothing keeps today's behaviour, which is what makes this safe to ship
   * ahead of the wiring.
   */
  requestRestart?: (targetVersion: string | null) => Promise<boolean>
  /**
   * The agent workspace folders this daemon serves (server.ts FLOOR_FOLDERS).
   * After an update lands and BEFORE any restart is requested, the hooks of a
   * clone workspace among them are registered by the NEW checkout's own script
   * (bin/hoai-register-hooks.mjs). The CLI reads hooks once, at launch, and
   * the private turn hook is what lets boards, schedule and browser tools run
   * (board bbbf3438 follow-up: the update path never wrote it, so the restart
   * after a nightly update left every private call refused). Best effort.
   */
  workspaceDirs?: readonly string[]
}

export class SelfUpdater {
  private state: AutoUpdateState
  private readonly runner: CommandRunner
  private readonly random: () => number
  private readonly now: () => number
  private readonly schedule: NonNullable<SelfUpdaterOptions['schedule']>
  private readonly delay: (ms: number) => Promise<void>
  private readonly lockPath: string
  private readonly safetyPath: string
  private runningCommit: string
  private checkRunning = false
  private exiting = false
  private started = false
  private healthyTimer: ReturnType<typeof setTimeout> | null = null
  private lastInspectedVersion: string | null = null
  /** When this daemon first saw the staged build waiting (it installed it, or found it staged at boot): the
   *  staged latch's clock (decideStagedLatch). In memory: a new daemon starts it again, the safe error. */
  private stagedAtMs: number | null = null
  /** Set by a scheduled update that gave up because the daemon never went quiet,
   *  so the next check is soon and not at the periodic interval. Cleared on use. */
  private nextCheckDelayOverrideMs: number | null = null

  constructor(
    private readonly opts: SelfUpdaterOptions,
    state: AutoUpdateState,
    runningCommit: string,
  ) {
    this.state = state
    this.runningCommit = runningCommit
    this.runner = opts.runner ?? runCommand
    this.random = opts.random ?? Math.random
    this.now = opts.now ?? Date.now
    this.schedule = opts.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs))
    this.delay = opts.delay ?? sleep
    this.lockPath = join(opts.rootDir, '.git', AUTO_UPDATE_LOCK_FILE)
    this.safetyPath = join(opts.rootDir, '.git', AUTO_UPDATE_SAFETY_FILE)
  }

  /** The published release version the last inspection found (heartbeat
   *  telemetry, wire contract v1 latestKnownVersion). Null before the first
   *  successful check; non-git installs never construct an updater at all. */
  get latestKnownVersion(): string | null {
    return this.lastInspectedVersion
  }

  /** The commit this daemon was started on: where the idle update's rollback
   *  of a clone goes back to (rollbackCheckoutTo). */
  get runningCommitId(): string {
    return this.runningCommit
  }

  /** True when either rollback latch (this daemon's state or the shared
   *  checkout safety file) is holding updates off. */
  isRollbackLatched(): boolean {
    return this.state.disabled || loadSharedUpdateSafety(this.safetyPath).disabled
  }

  /** The installed-but-not-running version, if any: live-state source of the
   *  fact describePendingRestart reads at boot. */
  pendingRestartVersion(): string | null {
    return pendingRestartVersionFrom(
      this.opts.runningVersion,
      this.state.validationPending ? this.state.targetVersion : null,
    )
  }

  armValidationTimer(): void {
    if (
      !this.state.validationPending ||
      this.state.targetCommit !== this.runningCommit ||
      this.state.validationBootStartedAt === null
    ) {
      return
    }
    this.healthyTimer = this.schedule(() => {
      const transition = transitionRollbackState(this.state, {
        kind: 'healthy',
        currentCommit: this.runningCommit,
      })
      if (!saveAutoUpdateState(this.opts.stateFilePath, transition.state)) {
        this.opts.log('Auto-update could not record healthy validation; rollback state stays armed.')
        return
      }
      this.state = transition.state
      this.opts.log('Auto-update validation passed after 60 seconds.')
      if (this.started) void this.checkNow()
    }, UPDATE_HEALTHY_AFTER_MS)
    this.healthyTimer.unref?.()
  }

  start(): void {
    if (this.started || this.exiting) return
    this.started = true
    void this.checkNow()
  }

  markGracefulStop(): void {
    if (this.exiting) return
    const transition = transitionRollbackState(this.state, {
      kind: 'graceful-stop',
      currentCommit: this.runningCommit,
    })
    this.state = transition.state
    saveAutoUpdateState(this.opts.stateFilePath, this.state)
  }

  private scheduleNext(): void {
    if (this.exiting) return
    const delayMs = this.nextCheckDelayOverrideMs ?? nextUpdateCheckDelayMs(this.random(), this.opts.env)
    this.nextCheckDelayOverrideMs = null
    const timer = this.schedule(() => void this.checkNow(), delayMs)
    timer.unref?.()
  }

  /**
   * RECORD WHAT THE LATEST VERSION IS, WITHOUT ACTING ON IT.
   *
   * A staged daemon used to go permanently blind. Both `checkNow` and
   * `updateNow` return early while `validationPending` (correctly: an update
   * is already on disk and pulling over it would rewrite the directory this
   * process runs from), and BOTH writers of `lastInspectedVersion` sat after
   * that return. So once a daemon staged an update, `latestKnownVersion`
   * froze at whatever it was at that moment, for as long as the restart never
   * happened. Only `checkNow` observes now: it runs on a timer, which is
   * enough, and `updateNow` is a one-click whose no-new-fetch property is
   * pinned by a test that is a deliberate decision record.
   *
   * MEASURED IN PRODUCTION, 2026-10-05, forty minutes after 0.61.0 was
   * published: of 59 live claude-code daemons, 20 were staged on a version
   * that had itself been superseded, and each one reported that stale version
   * AS the latest it knew. Seven were pending 0.46.0 while running 0.44.0 and
   * reporting latest 0.46.0. Nothing in the fleet view or the app's update
   * prompt could tell them apart from a daemon that was genuinely current.
   *
   * The distinction the early return was missing is between ACTING and
   * OBSERVING. Declining to install is right. Declining to look is not: the
   * newest published version is a perfectly coherent answer mid-validation,
   * and it is the one fact that makes a stuck daemon legible as stuck. This
   * does not unstick anything by itself, it makes the stuck state visible,
   * which is the precondition for anyone fixing it.
   *
   * Read only (a manifest read, a tag fetch, rev-parses), never latches, and swallows its own
   * failure: an observation that cannot be taken must not change the caller's
   * outcome, because the caller's job is the restart ladder.
   */
  private async observeLatestVersion(): Promise<void> {
    try {
      const inspection = await inspectGitUpdate({
        rootDir: this.opts.rootDir,
        runningVersion: this.opts.runningVersion,
        runner: this.runner,
        readPublishedTag: this.opts.readPublishedTag,
      })
      if (inspection.kind === 'dirty-tree') return
      this.lastInspectedVersion = inspection.latestVersion
    } catch {
      // Leave the previous reading in place. A failed observation is not a
      // reason to report null, which would read as "never checked".
    }
  }

  async checkNow(): Promise<void> {
    if (this.checkRunning || this.exiting) return
    this.checkRunning = true
    try {
      const sharedSafety = loadSharedUpdateSafety(this.safetyPath)
      if (sharedSafety.disabled) {
        this.opts.log('Auto-update check skipped because this shared checkout is rollback-disabled.')
        return
      }
      let restage = false
      if (this.state.validationPending) {
        if (this.stagedAtMs === null && this.state.targetCommit !== this.runningCommit) this.stagedAtMs = this.now()
        const latch = decideStagedLatch({
          validationPending: true,
          targetCommit: this.state.targetCommit,
          runningCommit: this.runningCommit,
          validationBootStartedAt: this.state.validationBootStartedAt,
          stagedAtMs: this.stagedAtMs,
          now: this.now(),
        })
        if (latch === 'hold') {
          // Still LOOK, so a staged daemon does not report its own stale
          // target as the latest version for as long as it waits. See
          // observeLatestVersion.
          await this.observeLatestVersion()
          this.opts.log(
            'Auto-update check deferred while the new code is validating; ' +
              `latest published is ${this.lastInspectedVersion ?? 'unknown'}.`,
          )
          return
        }
        restage = true
      }
      const inspection = await inspectGitUpdate({
        rootDir: this.opts.rootDir,
        runningVersion: this.opts.runningVersion,
        runner: this.runner,
        readPublishedTag: this.opts.readPublishedTag,
      })
      if (inspection.kind === 'dirty-tree') {
        this.opts.log('Auto-update skipped because the checkout has local changes.')
        return
      }
      this.lastInspectedVersion = inspection.latestVersion
      if (restage) {
        // The staged build never ran inside STAGED_LATCH_MS: stage the newest published one over it, only when it is
        // strictly newer than what is staged. The way back stays the build that runs (recordInstalled).
        const latest = parseSemver(inspection.latestVersion)
        const staged = parseSemver(this.state.targetVersion)
        if (!latest || !staged || compareSemver(latest, staged) <= 0) {
          this.opts.log(
            `Auto-update check: ${this.state.targetVersion ?? 'the staged build'} is staged and has not run yet; ` +
              `latest published is ${inspection.latestVersion ?? 'unknown'}, nothing newer to stage.`,
          )
          return
        }
        this.opts.log(
          `Auto-update: ${this.state.targetVersion} was staged and never ran for over ${Math.round(STAGED_LATCH_MS / 3_600_000)} h; ` +
            `staging ${inspection.latestVersion}, the newest published, in its place.`,
        )
      }
      if (inspection.versionDecision.kind !== 'update') {
        this.opts.log(
          `Auto-update check: running ${this.opts.runningVersion ?? 'unknown'}, ` +
            `latest ${inspection.latestVersion ?? 'unknown'}, no update ` +
            `(${inspection.versionDecision.reason}).`,
        )
        return
      }
      if (this.opts.heldBad?.(inspection.latestVersion as string)) {
        this.opts.log(`Auto-update skipped: ${inspection.latestVersion} is held bad on this computer.`)
        return
      }
      if (!inspection.canFastForward && inspection.currentCommit !== inspection.targetCommit) {
        this.opts.log(
          `Auto-update skipped because the checkout cannot fast-forward to the published release ${inspection.releaseTag}.`,
        )
        return
      }
      if (this.opts.ownerAllows && !this.opts.ownerAllows()) {
        this.opts.log('Auto-update skipped: the owner turned automatic updates off in the app.')
        return
      }
      const applied = await this.applyUpdate(inspection)
      if (applied === 'skipped-busy') this.nextCheckDelayOverrideMs = UPDATE_BUSY_RETRY_MS
    } catch (error) {
      this.opts.log(`Auto-update check failed and the daemon will continue: ${errorText(error)}`)
      this.opts.setDrainMode(false)
    } finally {
      this.checkRunning = false
      this.scheduleNext()
    }
  }

  /**
   * One-click update (update_rpc 'update_now'): the same inspection, drain,
   * and ff-only apply as a scheduled check, run on demand and WITHOUT any
   * exit: the caller owns the restart ladder (service restart, launcher
   * marker, or staged), because a triggered update that self-exits on an
   * unsupervised host is the server-a outage again. Reports 'draining' and
   * 'installing' through `report` (which must not throw); every other stage
   * belongs to the caller. After 'installed' the drain deliberately stays ON
   * until the caller restarts or stages; every other outcome (except a
   * latched failure, which stays drained by design) leaves intake serving.
   */
  async updateNow(
    report: (stage: 'draining' | 'installing', targetVersion: string | null) => Promise<void>,
  ): Promise<UpdateNowOutcome> {
    if (this.checkRunning || this.exiting) return { kind: 'busy' }
    this.checkRunning = true
    try {
      if (this.isRollbackLatched()) return { kind: 'latched' }
      if (this.state.validationPending) {
        // An update is already on disk awaiting a restart (or the freshly
        // restarted code is inside its 60s validation window): nothing to
        // pull. With a pending version the caller goes straight to the
        // restart ladder; mid-validation there is no coherent answer yet.
        //
        // Deliberately NOT observing here. checkNow does that, on its own
        // timer, which is enough to keep latestKnownVersion truthful. This is
        // the TRIGGERED path, a one-click a user can tap repeatedly, and
        // `a second updateNow short-circuits to the already-installed
        // version` pins that it performs no new fetch. That test is a
        // decision record, not an accident, and adding a read here breaks it
        // for no gain. See observeLatestVersion.
        const pending = this.pendingRestartVersion()
        if (pending && this.opts.heldBad?.(pending)) return { kind: 'no-update', latestVersion: pending, reason: 'version_held_bad' }
        // The restart boots the checkout, not this target: a checkout held bad wins (board row 10f8bc52).
        const onDisk = pending
          ? heldBadCheckoutVersion({
              runningVersion: this.opts.runningVersion,
              readCheckoutVersion: () => this.opts.readCheckoutVersion?.() ?? null,
              heldBad: this.opts.heldBad,
            })
          : null
        if (onDisk) return { kind: 'no-update', latestVersion: onDisk, reason: 'version_held_bad' }
        return pending ? { kind: 'installed', targetVersion: pending } : { kind: 'busy' }
      }
      const inspection = await inspectGitUpdate({
        rootDir: this.opts.rootDir,
        runningVersion: this.opts.runningVersion,
        runner: this.runner,
        readPublishedTag: this.opts.readPublishedTag,
      })
      if (inspection.kind === 'dirty-tree') return { kind: 'dirty-tree' }
      this.lastInspectedVersion = inspection.latestVersion
      if (inspection.versionDecision.kind !== 'update') {
        return {
          kind: 'no-update',
          latestVersion: inspection.latestVersion,
          reason: inspection.versionDecision.reason,
        }
      }
      if (this.opts.heldBad?.(inspection.latestVersion as string)) {
        return { kind: 'no-update', latestVersion: inspection.latestVersion, reason: 'version_held_bad' }
      }
      if (!inspection.canFastForward && inspection.currentCommit !== inspection.targetCommit) {
        return { kind: 'not-fast-forward' }
      }
      await report('draining', inspection.latestVersion)
      if ((await this.waitForDrain(UPDATE_DRAIN_TIMEOUT_MS)) === 'timeout') {
        // A clone update rewrites the directory this process runs from, so
        // it must not proceed over live work. Give intake back and say why.
        this.opts.log(
          `One-click update gave up waiting for message processing to finish after ${UPDATE_DRAIN_TIMEOUT_MS / 1000}s; intake restored.`,
        )
        this.opts.setDrainMode(false)
        return { kind: 'failed', message: 'drain_timeout', latched: false }
      }
      await report('installing', inspection.latestVersion)
      const applied = await this.applyUpdate(inspection, 'triggered')
      if (applied === 'installed' || applied === 'exited') {
        return { kind: 'installed', targetVersion: inspection.latestVersion! }
      }
      if (applied === 'skipped-dirty') return { kind: 'dirty-tree' }
      if (applied === 'skipped-not-ff') return { kind: 'not-fast-forward' }
      if (applied === 'skipped-held') return { kind: 'no-update', latestVersion: inspection.latestVersion, reason: 'version_held_bad' }
      if (applied === 'skipped-target-mismatch') {
        return {
          kind: 'failed',
          message: 'another daemon installed a different target',
          latched: false,
        }
      }
      return {
        kind: 'failed',
        message: 'update failed and this checkout latched itself drained; see the daemon log',
        latched: true,
      }
    } catch (error) {
      this.opts.setDrainMode(false)
      return { kind: 'failed', message: errorText(error), latched: false }
    } finally {
      this.checkRunning = false
    }
  }

  /** Drain intake and wait for in-flight work to settle. Unbounded by
   *  default (the scheduled path); the triggered path passes
   *  UPDATE_DRAIN_TIMEOUT_MS and handles 'timeout' itself. Drain mode is
   *  left ON on timeout: the caller decides whether to proceed or un-drain. */
  private async waitForDrain(timeoutMs = Number.POSITIVE_INFINITY): Promise<'ready' | 'timeout'> {
    this.opts.setDrainMode(true)
    const startedAt = this.now()
    let logged = false
    while (true) {
      const decision = decideDrainWait({
        startedAt,
        now: this.now(),
        timeoutMs,
        snapshot: this.opts.drainSnapshot(),
      })
      if (decision !== 'wait') return decision
      if (!logged) {
        this.opts.log('Auto-update is waiting for current message processing to finish.')
        logged = true
      }
      await this.delay(UPDATE_DRAIN_POLL_MS)
    }
  }

  /**
   * The SCHEDULED path's wait: for a moment with nothing in flight, WITHOUT
   * closing intake or refusing a send while it waits (a pending update only
   * defers the restart). Bounded by `ceilingMs`. At a quiet moment intake is
   * closed and the snapshot is read once more, with the triggered path's own
   * short bound, because a message can land in the instant between the two:
   * if it does, the update yields and intake reopens.
   * @returns 'ready' with intake closed, or 'timeout' with intake open.
   */
  private async waitForQuietMoment(ceilingMs: number): Promise<'ready' | 'timeout'> {
    const startedAt = this.now()
    let logged = false
    while (true) {
      const decision = decideDrainWait({
        startedAt,
        now: this.now(),
        timeoutMs: ceilingMs,
        snapshot: this.opts.drainSnapshot(),
      })
      if (decision === 'timeout') return 'timeout'
      if (decision === 'ready') break
      if (!logged) {
        this.opts.log('Auto-update is waiting for a quiet moment; messages and tool calls keep flowing meanwhile.')
        logged = true
      }
      await this.delay(UPDATE_DRAIN_POLL_MS)
    }
    if ((await this.waitForDrain(UPDATE_DRAIN_TIMEOUT_MS)) === 'timeout') {
      this.opts.setDrainMode(false)
      return 'timeout'
    }
    return 'ready'
  }

  private recordInstalled(targetCommit: string, targetVersion: string): void {
    const transition = transitionRollbackState(this.state, {
      kind: 'update-installed',
      previousCommit: this.runningCommit,
      previousVersion: this.opts.runningVersion!,
      targetCommit,
      targetVersion,
    })
    if (!saveAutoUpdateState(this.opts.stateFilePath, transition.state)) {
      throw new Error('could not record rollback state')
    }
    this.state = transition.state
    this.stagedAtMs = this.now()
  }

  /**
   * What a SCHEDULED update does once the new code is on disk and recorded,
   * for the daemon that installed it ('this', the lock winner) AND for the
   * lock loser that waited for another daemon to install it ('another').
   * One decision (decideScheduledRestart) and one set of branches, so the two
   * paths cannot drift apart again: #148 found the loser still carrying the
   * pre server-a unconditional exit, and #164 then taught the ladder to the
   * winner alone.
   *
   *  - 'exit' (operator opt in): release the lock, then exit for the
   *    supervisor.
   *  - 'ladder': ask the restart ladder with the lock held and the drain ON;
   *    a ladder that took it leaves the drain on (its watchdog lifts it if the
   *    relaunch never comes); a ladder that staged or threw falls through.
   *  - 'stay' (and a staged ladder): keep serving, un-drain, and say that the
   *    update is staged for the next restart.
   */
  private async finishScheduledUpdate(
    targetVersion: string | null,
    releaseLock: () => void,
    installedBy: 'this' | 'another',
  ): Promise<'installed' | 'exited'> {
    const decision = decideScheduledRestart({
      exitOptIn: shouldExitAfterUpdate(this.opts.env),
      canAskLadder: typeof this.opts.requestRestart === 'function',
    })
    if (decision === 'exit') {
      this.opts.log(
        installedBy === 'this'
          ? 'Auto-update complete. Exiting so the supervisor can restart the daemon.'
          : 'The shared checkout update is complete. Exiting so the supervisor can restart the daemon.',
      )
      this.exiting = true
      releaseLock()
      this.opts.exit(0)
      return 'exited'
    }
    if (decision === 'ladder') {
      // Drain stays ON while the ladder works: no new work between now and
      // the relaunch. The ladder's own watchdog lifts it if the restart
      // never arrives, which is the 2026-09-11 mute's guard.
      let took = false
      try {
        took = await this.opts.requestRestart!(targetVersion)
      } catch (error) {
        // Never let a restart attempt become the outage. Fall through to
        // staging, which is exactly today's behaviour.
        this.opts.log(
          `Auto-update: the restart request failed (${
            error instanceof Error ? error.message : String(error)
          }); staging instead.`,
        )
      }
      if (took) {
        this.opts.log(
          `Auto-update complete. Restart requested so this session picks up ${targetVersion ?? 'the new version'}.`,
        )
        releaseLock()
        return 'installed'
      }
      this.opts.log(
        'Auto-update: no authority could prove it owns this session, so the update is staged.',
      )
    }
    this.opts.log(
      `${installedBy === 'this' ? 'Auto-update complete.' : 'Auto-update staged by another daemon.'} ` +
        `This daemon keeps serving ${this.opts.runningVersion ?? 'its current version'}; ` +
        'the update takes effect when this session restarts.',
    )
    // Un-drain, or the daemon stays up and mute, which is the same outage
    // wearing a healthier-looking process list.
    this.opts.setDrainMode(false)
    releaseLock()
    return 'installed'
  }

  /** The wait for quiet, or for the lock, can outlast the check: a build marked meanwhile is not taken. */
  private markedWhileWaiting(version: string | null): boolean {
    if (!version || !this.opts.heldBad?.(version)) return false
    this.opts.log(`Auto-update skipped: ${version} was held bad on this computer while this daemon waited.`)
    this.opts.setDrainMode(false)
    return true
  }

  private async applyUpdate(
    inspection: Extract<GitUpdateInspection, { kind: 'checked' }>,
    mode: 'scheduled' | 'triggered' = 'scheduled',
  ): Promise<ApplyUpdateOutcome> {
    if (mode === 'scheduled') {
      // Bounded, and open while it waits: a daemon that never goes quiet keeps
      // serving and tries again soon, instead of sitting muted for good.
      if ((await this.waitForQuietMoment(UPDATE_SCHEDULED_QUIET_CEILING_MS)) === 'timeout') {
        this.opts.log(
          'Auto-update: this daemon was not quiet within ' +
            `${Math.round(UPDATE_SCHEDULED_QUIET_CEILING_MS / 60_000)} minutes; ` +
            `it keeps serving and will retry in ${Math.round(UPDATE_BUSY_RETRY_MS / 60_000)} minutes.`,
        )
        return 'skipped-busy'
      }
    } else {
      // Triggered: the caller already drained (waitForDrain with its own bound).
      await this.waitForDrain()
    }
    const lock = tryAcquireUpdateLock(this.lockPath, this.now())
    if (lock.kind === 'held') {
      this.opts.log('Auto-update is being applied by another daemon. Waiting for it to finish.')
      let completedLock: Extract<UpdateLockResult, { kind: 'acquired' }> | null = null
      while (true) {
        await this.delay(UPDATE_DRAIN_POLL_MS)
        const completed = tryAcquireUpdateLock(this.lockPath, this.now())
        if (completed.kind === 'held') continue
        completedLock = completed
        break
      }
      try {
        if (this.markedWhileWaiting(inspection.latestVersion)) return 'skipped-held'
        const installedCommit = await git(this.runner, this.opts.rootDir, ['rev-parse', 'HEAD'])
        if (installedCommit !== inspection.targetCommit) {
          this.opts.log(
            'The shared checkout update did not install the inspected target. This daemon will continue.',
          )
          this.opts.setDrainMode(false)
          return 'skipped-target-mismatch'
        }
        this.recordInstalled(inspection.targetCommit, inspection.latestVersion!)
        // The winner registered ITS workspace folders, not this daemon's: N
        // agents share one clone, and each needs its own folders written
        // before its own restart (board row f83db4b7), exactly as the winner
        // and the already-updated path do below.
        await this.registerWorkspaceHooks()
        if (mode === 'triggered') {
          // The rpc caller owns the restart ladder; report installed, never
          // exit (server-a invariant).
          this.opts.log('The shared checkout update was completed by another daemon.')
          completedLock.release()
          completedLock = null
          return 'installed'
        }
        // A DAEMON NEVER EXITS UNLESS SOMETHING WILL RESTART IT (server-a,
        // 2026-08-06). 2026-09-20 04:01 Dubai: three validating daemons
        // re-checked in lock-step at boot+60s, 963 won the lock, 947 and 960
        // landed here, took this branch's then UNCONDITIONAL exit "to
        // restart", and nothing relaunched them: Claude Code does not respawn
        // a stdio MCP server that exits mid-session. The channel was dead for
        // 3h52m (#148). The loser now takes the SAME decision as the winner,
        // through the same branches (#164's restart ladder included): exit
        // only on the opt in, else ask the ladder, else stay up and un-drain.
        // The lock stays held while the ladder is asked, as the winner holds
        // its own; release is idempotent, so the finally below stays the net.
        const heldLock = completedLock
        return await this.finishScheduledUpdate(
          inspection.latestVersion ?? null,
          () => heldLock.release(),
          'another',
        )
      } finally {
        completedLock?.release()
      }
    }
    try {
      if (this.markedWhileWaiting(inspection.latestVersion)) return 'skipped-held'
      const status = await git(this.runner, this.opts.rootDir, [
        'status',
        '--porcelain',
        '--untracked-files=normal',
      ])
      const currentCommit = await git(this.runner, this.opts.rootDir, ['rev-parse', 'HEAD'])
      const action = decideCheckoutAction({
        dirty: porcelainIndicatesDirtyTree(status),
        lockHeld: false,
        currentCommit,
        targetCommit: inspection.targetCommit,
        canFastForward: await canFastForward(
          this.runner,
          this.opts.rootDir,
          inspection.targetCommit,
        ),
      })
      if (action.kind === 'skip') {
        this.opts.log(
          action.reason === 'dirty-tree'
            ? 'Auto-update skipped because the checkout became dirty before the pull.'
            : `Auto-update skipped because the checkout cannot fast-forward to the published release ${inspection.releaseTag}.`,
        )
        this.opts.setDrainMode(false)
        return action.reason === 'dirty-tree' ? 'skipped-dirty' : 'skipped-not-ff'
      }
      const stateBeforeUpdate = this.state
      const dependencyChanges =
        action.kind === 'pull'
          ? await git(this.runner, this.opts.rootDir, [
              'diff',
              '--name-only',
              currentCommit,
              inspection.targetCommit,
              '--',
              'bun.lock',
              'package.json',
            ])
          : ''
      this.recordInstalled(inspection.targetCommit, inspection.latestVersion!)
      const pendingInstalledState = this.state
      if (action.kind === 'pull') {
        let mergeCompleted = false
        try {
          await git(
            this.runner,
            this.opts.rootDir,
            ['merge', '--ff-only', '--no-edit', inspection.targetCommit],
            120_000,
          )
          mergeCompleted = true
          if (dependencyChanges.length > 0) {
            await this.runner('bun', ['install', '--frozen-lockfile'], {
              cwd: this.opts.rootDir,
              timeoutMs: 120_000,
            })
          }
        } catch (error) {
          if (mergeCompleted) {
            let previousRecoveryError: unknown = null
            try {
              await git(
                this.runner,
                this.opts.rootDir,
                ['checkout', '--detach', currentCommit],
                120_000,
              )
              if (dependencyChanges.length > 0) {
                await this.runner('bun', ['install', '--frozen-lockfile'], {
                  cwd: this.opts.rootDir,
                  timeoutMs: 120_000,
                })
              }
              if (!saveAutoUpdateState(this.opts.stateFilePath, stateBeforeUpdate)) {
                throw new Error('could not record restored previous update state')
              }
              this.state = stateBeforeUpdate
              this.opts.log(
                'Auto-update failed after the pull. The previous checkout and dependencies were restored.',
              )
            } catch (restoreError) {
              previousRecoveryError = restoreError
            }
            if (previousRecoveryError === null) throw error

            try {
              await git(
                this.runner,
                this.opts.rootDir,
                ['checkout', '--detach', inspection.targetCommit],
                120_000,
              )
              if (dependencyChanges.length > 0) {
                await this.runner('bun', ['install', '--frozen-lockfile'], {
                  cwd: this.opts.rootDir,
                  timeoutMs: 120_000,
                })
              }
              if (!saveAutoUpdateState(this.opts.stateFilePath, pendingInstalledState)) {
                throw new Error('could not preserve target validation state')
              }
              this.state = pendingInstalledState
              if (mode === 'triggered') {
                // The target checkout is on disk; the rpc caller's restart
                // ladder (or the next restart) validates it. Never exit.
                this.opts.log(
                  'Auto-update could not restore the previous revision. The target checkout and dependencies were restored; a restart validates it.',
                )
                lock.release()
                return 'installed'
              }
              this.opts.log(
                'Auto-update could not restore the previous revision. The target checkout and dependencies were restored for supervised validation.',
              )
              this.exiting = true
              lock.release()
              this.opts.exit(0)
              return 'exited'
            } catch (targetRecoveryError) {
              this.state = pendingInstalledState
              const safetySaved = saveSharedUpdateSafety(this.safetyPath, {
                schemaVersion: 1,
                disabled: true,
                resetArmed: false,
              })
              this.exiting = true
              this.opts.log(
                `Auto-update could not restore a coherent previous or target installation. ` +
                  `Message intake remains drained and future checks are stopped. ` +
                  `Previous recovery: ${errorText(previousRecoveryError)}. ` +
                  `Target recovery: ${errorText(targetRecoveryError)}.`,
              )
              this.opts.log(
                safetySaved
                  ? 'Auto-update is disabled for this shared checkout until the flag is reset.'
                  : 'Auto-update could not persist the shared safety latch. This daemon remains drained.',
              )
              return 'failed-latched'
            }
          } else {
            if (!saveAutoUpdateState(this.opts.stateFilePath, stateBeforeUpdate)) {
              this.exiting = true
              const safetySaved = saveSharedUpdateSafety(this.safetyPath, {
                schemaVersion: 1,
                disabled: true,
                resetArmed: false,
              })
              this.opts.log(
                safetySaved
                  ? 'Auto-update failed before the pull and could not restore its state. Future checks are disabled and message intake remains drained.'
                  : 'Auto-update failed before the pull and could not restore its state or shared safety latch. This daemon remains drained.',
              )
              return 'failed-latched'
            }
            this.state = stateBeforeUpdate
          }
          throw error
        }
        this.opts.log(
          `Auto-update installed ${this.opts.runningVersion} to ${inspection.latestVersion}.`,
        )
      } else {
        this.opts.log('Auto-update was already installed by another daemon.')
      }
      await this.registerWorkspaceHooks()
      if (mode === 'triggered') {
        // The rpc caller decides between a real restart (drain stays on
        // until the process dies) and 'staged' (the caller un-drains). Never
        // exit here, whatever BGOS_EXIT_AFTER_UPDATE says: the ladder is the
        // restart authority for a triggered update.
        lock.release()
        return 'installed'
      }
      // A DAEMON NEVER EXITS UNLESS SOMETHING WILL RESTART IT (server-a,
      // 2026-08-06). Exiting is opt in; see shouldExitAfterUpdate. The ladder
      // is the third answer and the one that closes the owner's gap: it does not
      // exit, it asks an authority that must PROVE it owns this process.
      return await this.finishScheduledUpdate(
        inspection.latestVersion ?? null,
        () => lock.release(),
        'this',
      )
    } finally {
      lock.release()
    }
  }

  /**
   * Run the NEW checkout's hook registration for this daemon's workspace
   * folders. A child process on purpose: this process still holds the OLD
   * code in memory, and it is the new code that knows which hooks the new
   * version needs. Never throws and never blocks the update on a failure: a
   * folder that is not a clone workspace is left alone by the script itself.
   */
  private async registerWorkspaceHooks(): Promise<void> {
    const dirs = [...new Set((this.opts.workspaceDirs ?? []).filter(Boolean))]
    if (dirs.length === 0) return
    try {
      const script = join(this.opts.rootDir, 'bin', 'hoai-register-hooks.mjs')
      if (!existsSync(script)) return
      const args = [script, '--plugin-dir', this.opts.rootDir, ...dirs.flatMap((dir) => ['--workdir', dir])]
      await this.runner('node', args, { cwd: this.opts.rootDir, timeoutMs: 30_000 })
      this.opts.log('Auto-update registered the agent hooks for this workspace before the restart.')
    } catch (error) {
      this.opts.log(`Auto-update could not register the agent hooks: ${errorText(error)}`)
    }
  }

  async attemptRollback(): Promise<void> {
    if (!this.state.rollbackPending || !this.state.previousCommit) return
    const lock = await this.acquireRollbackLock()
    try {
      if ((await this.checkoutPreviousCommit(this.state.previousCommit, this.state.targetCommit)) === 'dirty') return
      const transition = transitionRollbackState(this.state, {
        kind: 'rollback-succeeded',
      })
      this.state = transition.state
      if (!saveAutoUpdateState(this.opts.stateFilePath, this.state)) {
        throw new Error('could not record completed rollback')
      }
      this.opts.log(
        'Auto-update rolled back to the recorded commit after two fast boot crashes.',
      )
      this.opts.log(
        'Auto-update is disabled. Boot once with BGOS_AUTO_UPDATE=off, then set it to on again.',
      )
      this.exiting = true
      lock.release()
      this.opts.exit(0)
    } catch (error) {
      this.opts.log(`Auto-update rollback failed and the daemon will continue: ${errorText(error)}`)
    } finally {
      lock.release()
    }
  }

  /**
   * The idle update's clone rollback (lib/idle-update.mjs, docs/idle-update/DESIGN.md):
   * the same steps as attemptRollback (the shared lock, the dirty tree
   * refusal, a detached checkout of a known commit, the dependency reinstall,
   * the shared safety latch that pauses this checkout's updates, the target
   * restored when a step fails) for the commit the old daemon was running,
   * and WITHOUT the exit: the caller restarts through the ladder (a daemon
   * never exits to restart itself, 2026-09-11). Never throws.
   */
  async rollbackCheckoutTo(
    previousCommit: string,
    stillWanted?: () => boolean,
  ): Promise<{ ok: true; moved?: false } | { ok: false; reason: string }> {
    if (typeof previousCommit !== 'string' || !SHA_RE.test(previousCommit)) return { ok: false, reason: 'not_a_commit' }
    const lock = await this.acquireRollbackLock()
    try {
      // Asked under the lock: an agent stepping in may have queued behind another's rollback.
      if (stillWanted && !stillWanted()) return { ok: true, moved: false }
      const targetCommit = await git(this.runner, this.opts.rootDir, ['rev-parse', 'HEAD'])
      if (!SHA_RE.test(targetCommit)) return { ok: false, reason: 'head_unreadable' }
      if ((await this.checkoutPreviousCommit(previousCommit, targetCommit)) === 'dirty') return { ok: false, reason: 'dirty_tree' }
      this.opts.log(
        `Auto-update rolled this checkout back to ${previousCommit.slice(0, 12)} for the idle update; ` +
          'updates stay paused for this checkout until BGOS_AUTO_UPDATE is set off, then on again.',
      )
      return { ok: true }
    } catch (error) {
      this.opts.log(`Idle update rollback of the checkout failed and the daemon will continue: ${errorText(error)}`)
      return { ok: false, reason: 'rollback_failed' }
    } finally {
      lock.release()
    }
  }

  /** The shared update lock for a rollback, waited for while another daemon holds it. */
  private async acquireRollbackLock() {
    let lockResult = tryAcquireUpdateLock(this.lockPath, this.now())
    if (lockResult.kind === 'held') {
      this.opts.log('Auto-update rollback is being handled by another daemon. Waiting safely.')
      while (lockResult.kind === 'held') {
        await this.delay(UPDATE_DRAIN_POLL_MS)
        lockResult = tryAcquireUpdateLock(this.lockPath, this.now())
      }
    }
    return lockResult
  }

  /**
   * Put the checkout back on `previousCommit`, under the caller's lock:
   * 'dirty' (nothing touched) when the tree has local changes, 'done' when it
   * is back. Throws when a step fails; the target is restored and the shared
   * safety latch cleared first when the checkout itself failed.
   */
  private async checkoutPreviousCommit(previousCommit: string, targetCommit: string | null): Promise<'done' | 'dirty'> {
    const status = await git(this.runner, this.opts.rootDir, [
      'status',
      '--porcelain',
      '--untracked-files=normal',
    ])
    if (porcelainIndicatesDirtyTree(status)) {
      this.opts.log('Auto-update rollback skipped because the checkout has local changes.')
      return 'dirty'
    }
    await git(this.runner, this.opts.rootDir, [
      'cat-file',
      '-e',
      `${previousCommit}^{commit}`,
    ])
    const dependencyChanges = targetCommit
      ? await git(this.runner, this.opts.rootDir, [
          'diff',
          '--name-only',
          previousCommit,
          targetCommit,
          '--',
          'bun.lock',
          'package.json',
        ])
      : ''
    if (
      !saveSharedUpdateSafety(this.safetyPath, {
        schemaVersion: 1,
        disabled: true,
        resetArmed: false,
      })
    ) {
      throw new Error('could not arm the shared rollback safety latch before checkout')
    }
    try {
      await git(
        this.runner,
        this.opts.rootDir,
        ['checkout', '--detach', previousCommit],
        120_000,
      )
      if (dependencyChanges.length > 0) {
        await this.runner('bun', ['install', '--frozen-lockfile'], {
          cwd: this.opts.rootDir,
          timeoutMs: 120_000,
        })
      }
    } catch (rollbackError) {
      try {
        await git(
          this.runner,
          this.opts.rootDir,
          ['checkout', '--detach', targetCommit!],
          120_000,
        )
        if (dependencyChanges.length > 0) {
          await this.runner('bun', ['install', '--frozen-lockfile'], {
            cwd: this.opts.rootDir,
            timeoutMs: 120_000,
          })
        }
        this.opts.log(
          'Auto-update rollback dependency restore failed. The target checkout was restored.',
        )
      } catch (restoreError) {
        throw new Error(
          `rollback failed and the target checkout could not be restored: ${errorText(restoreError)}`,
        )
      }
      if (!saveSharedUpdateSafety(this.safetyPath, EMPTY_SHARED_UPDATE_SAFETY)) {
        throw new Error(
          `rollback failed after the target checkout was restored, ` +
            `but the shared safety latch could not be cleared: ${errorText(rollbackError)}`,
        )
      }
      throw rollbackError
    }
    return 'done'
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function initializeSelfUpdater(
  opts: SelfUpdaterOptions,
): Promise<SelfUpdater | null> {
  const flag = opts.env.BGOS_AUTO_UPDATE
  const safetyPath = join(opts.rootDir, '.git', AUTO_UPDATE_SAFETY_FILE)
  if (!isAutoUpdateEnabled(flag)) {
    if (flag === 'off' && existsSync(opts.stateFilePath)) {
      const current = loadAutoUpdateState(opts.stateFilePath)
      const next = transitionFlagLatch(current, flag)
      if (next !== current) saveAutoUpdateState(opts.stateFilePath, next)
    }
    if (flag === 'off' && existsSync(safetyPath)) {
      const current = loadSharedUpdateSafety(safetyPath)
      const next = transitionSharedSafety(current, flag)
      if (next !== current) saveSharedUpdateSafety(safetyPath, next)
    }
    return null
  }
  const sharedSafety = loadSharedUpdateSafety(safetyPath)
  const nextSharedSafety = transitionSharedSafety(sharedSafety, flag)
  if (nextSharedSafety !== sharedSafety) {
    if (!saveSharedUpdateSafety(safetyPath, nextSharedSafety)) {
      opts.log('Auto-update could not clear the shared rollback safety latch.')
      return null
    }
  }
  if (nextSharedSafety.disabled) {
    opts.log(
      'Auto-update remains disabled for this shared checkout. Boot once with BGOS_AUTO_UPDATE=off before enabling it again.',
    )
    return null
  }
  let state = loadAutoUpdateState(opts.stateFilePath)
  const latchState = transitionFlagLatch(state, flag)
  if (latchState !== state) {
    state = latchState
    if (!saveAutoUpdateState(opts.stateFilePath, state)) {
      opts.log('Auto-update could not clear the daemon rollback safety latch.')
      return null
    }
  }
  if (state.disabled) {
    opts.log(
      'Auto-update remains disabled after rollback. Boot once with BGOS_AUTO_UPDATE=off before enabling it again.',
    )
    return null
  }
  try {
    const runner = opts.runner ?? runCommand
    const runningCommit = await git(runner, opts.rootDir, ['rev-parse', 'HEAD'])
    if (!SHA_RE.test(runningCommit)) throw new Error('git returned an invalid commit id')
    const boot = transitionRollbackState(state, {
      kind: 'boot',
      currentCommit: runningCommit,
      now: (opts.now ?? Date.now)(),
    })
    state = boot.state
    if (!saveAutoUpdateState(opts.stateFilePath, state)) {
      opts.log('Auto-update could not record boot safety state; updates stay inactive.')
      return null
    }
    // Announce a pending restart on EVERY boot, not only at install time.
    // A daemon that keeps serving after an update is stale until someone
    // restarts it, and a line logged once at 3 AM is not a signal anyone
    // sees. An installed version is not a running version.
    const pending = describePendingRestart({
      runningVersion: opts.runningVersion,
      installedVersion: state.targetVersion,
    })
    if (pending) opts.log(pending)
    const updater = new SelfUpdater(opts, state, runningCommit)
    if (boot.action === 'rollback') {
      await updater.attemptRollback()
    } else {
      updater.armValidationTimer()
    }
    return updater
  } catch (error) {
    opts.log(`Auto-update initialization failed and the daemon will continue: ${errorText(error)}`)
    return null
  }
}
