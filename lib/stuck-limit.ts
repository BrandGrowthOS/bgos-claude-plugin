/**
 * A usage limit this session is STILL ON, read from its own transcript
 * (BGOS mission 559, lane stucklimit1).
 *
 * WHY. lib/resting.ts reads a cap record only while it is fresh
 * (RESTING_STALE_MS, ten minutes), which is right for the folder wide scan:
 * a resumed session replays old records with their old times. But Claude
 * Code's limit picker ("What do you want to do?") writes NOTHING more while
 * it waits for a key, so a daemon that starts after those ten minutes (a
 * plugin update, a connector restart by the watcher, a crash) never learns
 * that its own session is stopped on the picker, and nothing reports the
 * limit again until it resets. On 6 Dec 2026 the picker held an agent for a
 * day and a half; the transcript after the limit was queued messages only.
 *
 * WHAT. The BOUND session's own tail (lib/session-binding.ts readBoundTail):
 * its newest genuine cap record (isUsageCapText, the same rule as the
 * resting scan) with no real turn of the main loop after it, and a reset
 * still ahead. The reset is the CLI's structured one first
 * (`apiErrorParams.rate_limit_info.resetsAt`, else `quotaLimits.resetsAt`,
 * Unix seconds, as lib/watcher-checkup.mjs reads it), else the text's own
 * time (parseResetText). A cap with no reset time is not "standing": the
 * resting scan's 30 minute rest already covers credits out.
 *
 * ONE GUARD. A claude that started AFTER the record cannot be on that
 * record's picker (a restart: the fresh session has no picker until a turn
 * is refused again, and that writes a new record). So the age of this
 * daemon's own claude (`ps -o etime=`, no locale trap, unlike lstart) is
 * compared with the record; an age that could not be read is believed
 * (a limit with a future reset is the safer report). Pure apart from the
 * injected exec.
 */

import { isUsageCapText, parseResetText, type RestingSignal } from './resting.ts'

export interface StandingLimit {
  /** UTC ISO instant the limit resets. */
  resetAt: string
  /** The cap record's own time. */
  atMs: number
  /** The CLI's words, one bounded line. */
  text: string
}

/** A claude started this long after a record still counts as older (clock rounding of etime). */
export const CLAUDE_START_SKEW_MS = 2_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textOf(message: Record<string, unknown>): string {
  const content = message.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is { type: string; text: string } => isRecord(b) && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join(' ')
}

/** The structured reset the CLI records with the limit, in ms, or null. */
function structuredResetMs(entry: Record<string, unknown>): number | null {
  const params = isRecord(entry.apiErrorParams) ? entry.apiErrorParams : null
  const info = params && isRecord(params.rate_limit_info) ? params.rate_limit_info.resetsAt : undefined
  const quota = isRecord(entry.quotaLimits) ? entry.quotaLimits.resetsAt : undefined
  const seconds = info !== undefined ? info : quota
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0 || seconds >= 1e11) return null
  return Math.round(seconds * 1000)
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/g

/**
 * The limit the bound session is still on, or null. No age gate: the tail is
 * this session's own, and the picker writes nothing while it waits.
 */
export function standingLimitFromTail(chunk: string, nowMs: number, timeZone?: string): StandingLimit | null {
  let standing: StandingLimit | null = null
  for (const line of String(chunk ?? '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let entry: unknown
    try {
      entry = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!isRecord(entry) || entry.type !== 'assistant') continue
    const message = isRecord(entry.message) ? entry.message : null
    if (!message) continue
    const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN
    if (!Number.isFinite(at)) continue
    if (entry.isApiErrorMessage === true) {
      if (entry.error !== 'rate_limit') continue
      const text = textOf(message)
      if (!isUsageCapText(text)) continue
      const structured = structuredResetMs(entry)
      const parsed = structured === null ? parseResetText(text, at, timeZone) : null
      const resetMs = structured ?? (parsed === null ? null : Date.parse(parsed))
      standing =
        resetMs === null || !Number.isFinite(resetMs)
          ? null
          : { resetAt: new Date(resetMs).toISOString(), atMs: at, text: text.replace(CONTROL, ' ').trim().slice(0, 160) }
      continue
    }
    // A real turn of the main loop: the session got past the limit. A subagent's turn says nothing
    // about the main loop's picker, and a synthetic record is not the model speaking.
    if (entry.isSidechain === true || message.model === '<synthetic>') continue
    standing = null
  }
  if (standing && Date.parse(standing.resetAt) <= nowMs) return null
  return standing
}

/**
 * `ps -o etime=` ("[[dd-]hh:]mm:ss") as ms, or null. Locale free, unlike
 * lstart, so no LC_ALL is needed on the exec.
 */
export function parseEtimeMs(text: string): number | null {
  const m = /^\s*(?:(\d+)-)?(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\s*$/.exec(String(text ?? ''))
  if (!m) return null
  const days = m[1] === undefined ? 0 : Number(m[1])
  const hours = m[2] === undefined ? 0 : Number(m[2])
  const minutes = Number(m[3])
  const seconds = Number(m[4])
  if (hours > 23 || minutes > 59 || seconds > 59) return null
  if (m[1] !== undefined && m[2] === undefined) return null
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000
}

/** Could this claude be on that limit's picker? Not if it started after the record. */
export function limitScreenMayBeOpen(limit: StandingLimit, claudeStartedAtMs: number | null): boolean {
  if (claudeStartedAtMs === null || !Number.isFinite(claudeStartedAtMs)) return true
  return claudeStartedAtMs <= limit.atMs + CLAUDE_START_SKEW_MS
}

/**
 * The resting scan's own signal shape for a standing limit, so the one
 * episode, emit and heartbeat path (resolveRestingTick, heartbeatClaudeAccountError)
 * carries it, or null.
 */
export function standingLimitSignal(standing: StandingLimit | null, claudeStartedAtMs: number | null): RestingSignal | null {
  if (!standing || !limitScreenMayBeOpen(standing, claudeStartedAtMs)) return null
  return { type: 'limit', resetAt: standing.resetAt, at: standing.atMs, afterActivity: false }
}

/** Exec seam: lib/service-supervision.mjs defaultExecSync's shape. */
export type EtimeExec = (file: string, args: string[], opts?: { timeoutMs?: number }) => { code: number; stdout: string }

/**
 * When the claude with this pid started, from its age, or null (Windows, no
 * pid, a failed read). Never throws.
 */
export function readClaudeStartedAtMs(input: { pid: number | null; platform: string; now: number; exec: EtimeExec }): number | null {
  if (input.platform === 'win32' || !Number.isInteger(input.pid) || (input.pid as number) <= 0) return null
  try {
    const out = input.exec('ps', ['-o', 'etime=', '-p', String(input.pid)], { timeoutMs: 5_000 })
    if (out.code !== 0) return null
    const age = parseEtimeMs(out.stdout)
    return age === null ? null : input.now - age
  } catch {
    return null
  }
}
