/**
 * THE WAKE AFTER A USAGE LIMIT STOP (21 Dec 2026).
 *
 * WHY. An agent hit its weekly limit at 06:31Z. Its owner's next messages were each taken in and refused, so
 * the session ended every time back at its idle prompt: no limit screen, nothing to press a key on. At
 * 07:01:33Z the owner signed the computer's Claude Code in to another account. Usage was back, and nothing
 * told the session. The Helper's limit pass saw the new login and logged "usage is back (login_changed) but
 * the limit screen is not up (no_picker); nothing pressed": one Enter on that screen is all it can do. The
 * session answered at 07:07Z, when its owner wrote again.
 *
 * And the one card that would have woken it, the server's notice 31 s after the sign in, waited the full
 * five minutes of the quiet turn hold. The owner's last turn had ended on the limit, Claude Code runs no Stop
 * hook for a turn that fails at the API, so the daemon still took that turn for running.
 *
 * WHAT. The agent's own daemon already looks at its session's limit every 30 s and holds the stop
 * (lib/stuck-limit.ts nextHeldLimit). The same look now answers two more questions, with nothing read from a
 * screen and no key sent, so it is the same on Windows, macOS and Linux:
 *
 *   - WAKE: is the login this computer's Claude Code uses now another one than at the stop? That is the proof
 *     usage may be back. The session is then given one card, once for that login, unless a prompt that began
 *     after the limit record is running (the session already has a turn). Such a prompt stops counting as
 *     running when a request of it failed for good (lastFailureMs: a signed out CLI, an expired login), or
 *     when five minutes passed with nothing written: it must never block the wake for good.
 *   - TURN END: was the newest prompt refused at the limit, or did its request fail for good after the stop?
 *     Then that turn is over, said once for each such record and prompt, and it is ended as a Stop ends it
 *     (limitTurnEnd), before the wake goes out: a card sent while the owner's dead turn still counts as running
 *     waits outside it for five minutes, and that card is the wake.
 *
 * THE TURN END IS A JUDGEMENT FROM THE RECORD, and it never gives trust. Where Claude Code's limit screen offers
 * to carry the same turn on (wait and continue, usage credits) and somebody takes that, the turn goes on with
 * no trust of its owner's until the owner writes again, and the agent's state says no turn is in flight until
 * that turn's next hook line. The same is the cost if Claude Code ever carries a turn on after the record of a
 * request that failed for good.
 *
 * THE PROOF IS THE SAME ONE THE HELPER USES (lib/limit-screen.mjs usageBackFrom, login_changed): two known
 * logins that differ. The same account again, an account file that cannot be read, or a login unknown at the
 * stop is no proof. A wake that meets the limit again is not repeated for that login: the next one needs
 * another login. (The Helper is stricter there: after one press on this proof met the limit again, only the
 * reset counts for it. Its press goes into a window. A card presses nothing and costs one turn, so here another
 * login is another proof.) A reset that passed wakes nobody here.
 *
 * WHERE A LIMIT SCREEN IS UP (the picker of lib/limit-screen.mjs) the card waits behind it like every queued
 * message, and the Helper's one Enter is still what closes it.
 *
 * A login is named one way (loginTokenOf): a hash of what the CLI's own account file says, read from the file
 * the daemon already reads for its heartbeat. Never the credential file, and neither the email nor an id is
 * kept, logged or sent.
 *
 * Pure rules (loginTokenOf, lastFailureMs, nextLimitWake, limitTurnEnd) and one small record in the agent's
 * state folder, so a daemon restarted during a stop keeps the stop's login and the wake it already spent, and
 * a daemon that stood down reads what the one that held the channel meanwhile left. The stop itself is handed
 * to the look: only server.ts reaches the held stop's store (test/stuck-limit-held.test.ts).
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { applyHookEventToTurn, parseHookEvent, type Effect, type TurnState } from './hook-events.ts'
import { agentStateDir } from './update-readiness.ts'

/** The wake card's event type. */
export const LIMIT_WAKE_EVENT = 'usage_back'

/** A login's one way name. */
const LOGIN_TOKEN = /^login:[0-9a-f]{32}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const words = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null)

/**
 * The login Claude Code's account file names (`.claude.json`, its `oauthAccount`), as a one way name, or null
 * when the text names no account: no file, a file being rewritten, a signed out CLI, an API key login. The
 * account and its organization both count (another organization is another plan, with limits of its own).
 */
export function loginTokenOf(accountFile: unknown): string | null {
  if (typeof accountFile !== 'string') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(accountFile)
  } catch {
    return null
  }
  const account = isRecord(parsed) && isRecord(parsed.oauthAccount) ? parsed.oauthAccount : null
  if (!account) return null
  const id = words(account.accountUuid)
  const email = words(account.emailAddress)?.toLowerCase() ?? null
  if (id === null && email === null) return null
  const named = JSON.stringify([id, email, words(account.organizationUuid)])
  return `login:${createHash('sha256').update(named).digest('hex').slice(0, 32)}`
}

/**
 * When the main session's newest request failed for good, from the transcript tail the sweep already read, or
 * null. Claude Code writes one assistant record marked `isApiErrorMessage` when a request finally fails
 * (measured on 2.1.353: a usage limit, a login that expired, a signed out CLI; its retries are `system`
 * records), and runs no Stop hook after it. So a prompt that began before such a record is not running any
 * more. A helper's failure says nothing about the main session.
 */
export function lastFailureMs(tail: unknown): number | null {
  let newest: number | null = null
  for (const line of String(tail ?? '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let entry: unknown
    try {
      entry = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!isRecord(entry) || entry.type !== 'assistant' || entry.isApiErrorMessage !== true || entry.isSidechain === true) continue
    const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN
    if (Number.isFinite(at) && (newest === null || at > newest)) newest = at
  }
  return newest
}

/**
 * A prompt that began after the limit record and wrote nothing for this long is not a turn the session has: it
 * was interrupted, or it was a command of the CLI's own. A turn that runs writes its first record long before
 * (and then no stop is held, and nothing here is asked). The quiet turn hold's own patience
 * (lib/quiet-turn.mjs QUIET_CARD_MAX_WAIT_MS). Such a prompt's turn is not ended, since nothing says its request
 * is over: where it was the owner's, the wake's card still waits that hold's own five minutes.
 */
export const PROMPT_RUNS_AT_MOST_MS = 5 * 60_000

/** What is kept for the stop held now: the login it began on, and the login the session was last woken for. */
export interface LimitWakeRecord {
  login: string | null
  woke: string | null
}

/**
 * One look, PURE. `held` is the stop as the sweep leaves it (null: none), `loginNow` the login read now,
 * `loginBefore` the login read at the last look with no stop held, `promptAtMs` when the newest prompt began,
 * `failedAtMs` when the session's newest request failed for good (lastFailureMs), `nowMs` the look's own time.
 * With no failure and no clock handed in, a prompt after the limit record counts as running: no wake without
 * knowing.
 */
export function nextLimitWake(input: {
  record: LimitWakeRecord | null
  held: { atMs: number } | null
  loginNow: string | null
  loginBefore: string | null
  promptAtMs: number | null
  failedAtMs?: number | null
  nowMs?: number | null
}): { record: LimitWakeRecord | null; wake: boolean } {
  const { held, loginNow, promptAtMs } = input
  // The session answered (or never stopped): nothing of the stop is kept.
  if (!held) return { record: null, wake: false }
  // The stop's own login: the one read before it began, else the first one read after it.
  const record = input.record ?? { login: input.loginBefore ?? loginNow, woke: null }
  const login = record.login ?? loginNow
  // A prompt that began after the limit record is a turn the session already has, until a request of it failed
  // for good or it wrote nothing for too long to be one.
  const failed = typeof input.failedAtMs === 'number' && promptAtMs !== null && input.failedAtMs >= promptAtMs
  const silent = typeof input.nowMs === 'number' && promptAtMs !== null && input.nowMs - promptAtMs >= PROMPT_RUNS_AT_MOST_MS
  const running = promptAtMs !== null && promptAtMs > held.atMs && !failed && !silent
  const wake = !running && loginNow !== null && login !== null && loginNow !== login && loginNow !== record.woke
  return { record: { login, woke: wake ? loginNow : record.woke }, wake }
}

/**
 * Where the record lives: a folder of its own in the agent's state folder, else in the shared fallback. Not
 * the state folder itself, where the supervisor clears plain files, and never the held stop's folder: the
 * stop is handed to the look, and this module does not reach its store or its file.
 */
export function limitWakeFilePath(home: string, assistantId: string | number | null | undefined): string {
  return join(agentStateDir(home, assistantId) ?? join(home, '.bgos-agent', 'unknown'), 'limit-wake', 'limit-wake.json')
}

/** The record as it was saved, or null: no file, no stop, or anything that is not exactly a record. Never throws. */
function readRecord(path: string): LimitWakeRecord | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!isRecord(raw) || !('login' in raw)) return null
    const token = (value: unknown): value is string | null => value === null || (typeof value === 'string' && LOGIN_TOKEN.test(value))
    return token(raw.login) && token(raw.woke) ? { login: raw.login, woke: raw.woke } : null
  } catch {
    return null
  }
}

/** Save (or, with null, clear) the record, and say whether that worked. Never throws: a look still decides from memory. */
function writeRecord(path: string, record: LimitWakeRecord | null): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, JSON.stringify(record ?? {}), { mode: 0o600 })
    return true
  } catch {
    // A nicety beside the stop's report: it must never break the sweep. The next look tries again.
    return false
  }
}

export interface LimitWake {
  /** A prompt of the main session began, at its hook line's own time. */
  notePrompt(atMs: number): void
  /**
   * This daemon does not hold the agent's channel now. What it knew may be stale when it holds it again (another
   * daemon of the same agent may have spent the wake meanwhile), so the login it last saw is forgotten and the
   * next look reads the record again.
   */
  standDown(): void
  /**
   * One look, with the stop as the sweep leaves it, the login read now, the session's newest failed request
   * and the look's own time. `wake`: give the session a turn now. `endedAtMs`: the time of the record that
   * ended the newest prompt's turn (the limit record that refused it, or its own failure for good after the
   * stop), the first time that is seen for that prompt. End that turn before the wake is sent.
   */
  look(input: { held: { atMs: number } | null; loginNow: string | null; failedAtMs?: number | null; nowMs?: number | null }): {
    endedAtMs: number | null
    wake: boolean
  }
}

/** Open the record: the file is read now, and again after this daemon stood down. Never throws. */
export function openLimitWake(path: string): LimitWake {
  let record = readRecord(path)
  /** Whether the file says what `record` says. A save that failed is tried again by the next look. */
  let saved = true
  let stoodDown = false
  /** The login at the last look with no stop held: the login a stop that begins next began on. */
  let before: string | null = null
  let promptAtMs: number | null = null
  /** The turn end already said: the time of the record that ended the turn, and that turn's prompt. */
  let said: { atMs: number; promptAtMs: number } | null = null
  return {
    notePrompt(atMs) {
      if (typeof atMs !== 'number' || !Number.isFinite(atMs) || atMs <= 0) return
      if (promptAtMs === null || atMs > promptAtMs) promptAtMs = atMs
    },
    standDown() {
      stoodDown = true
      before = null
    },
    look({ held, loginNow, failedAtMs = null, nowMs = null }) {
      if (stoodDown) {
        stoodDown = false
        // What the daemon that held the channel meanwhile left stands. A record this daemon could not save is
        // kept: a folder that cannot be written must not make it forget the stop's login or a spent wake.
        if (saved) record = readRecord(path)
      }
      const stop = held && Number.isFinite(held.atMs) ? { atMs: held.atMs } : null
      const next = nextLimitWake({ record, held: stop, loginNow, loginBefore: before, promptAtMs, failedAtMs, nowMs })
      // Spent before the card goes out: a wake is never sent twice for one login.
      if (!saved || JSON.stringify(next.record) !== JSON.stringify(record)) {
        record = next.record
        saved = writeRecord(path, record)
      }
      if (!stop) {
        if (loginNow !== null) before = loginNow
        said = null
        return { endedAtMs: null, wake: false }
      }
      // Which record ended the newest prompt's turn. The limit record, when that prompt began at or before it:
      // the record is its refusal. For a prompt after it, its own failure for good (a signed out CLI, an expired
      // login): Claude Code runs no Stop hook after that either, and an owner's turn left open there keeps the
      // wake's own card waiting outside it for five minutes. A prompt that only wrote nothing is not ended:
      // nothing says its request is over. A daemon that saw no prompt (it started later) has no turn to end.
      const prompt = promptAtMs
      if (prompt === null) return { endedAtMs: null, wake: next.wake }
      const endAtMs = prompt <= stop.atMs ? stop.atMs : typeof failedAtMs === 'number' && failedAtMs >= prompt ? failedAtMs : null
      // Said once for the record AND the prompt: a prompt's own hook line can be drained after the sweep that
      // first saw its record (the forwarder is asynchronous), and the turn that line then opens is over as well.
      if (endAtMs === null || (said !== null && said.atMs === endAtMs && said.promptAtMs === prompt)) return { endedAtMs: null, wake: next.wake }
      said = { atMs: endAtMs, promptAtMs: prompt }
      return { endedAtMs: endAtMs, wake: next.wake }
    },
  }
}

/**
 * THE STOP CLAUDE CODE DID NOT SEND, PURE. A turn refused at the usage limit is over (and so is one whose
 * request failed for good after the stop), and Claude Code runs no Stop hook for a turn that fails at the API.
 * This is that turn's end through the daemon's own turn mapper, on the time of the record that ended it
 * (`atMs`): the card is finished then, and `turn_end` comes last, as after a real Stop.
 * A real Stop also lists the background jobs still running. This one cannot, so what was announced stays
 * announced, or a job still running would be announced a second time at the next real Stop. Null when no
 * session is known: there is no turn of this daemon to end.
 */
export function limitTurnEnd(turn: TurnState, sessionId: string | null, atMs: number): { next: TurnState; effects: Effect[] } | null {
  const stop = parseHookEvent({ hook_event_name: 'Stop', session_id: sessionId })
  if (stop === null) return null
  const { next, effects } = applyHookEventToTurn(turn, stop, atMs)
  return { next: { ...next, lastContinuesKey: turn.lastContinuesKey }, effects }
}

/**
 * The card that gives the session its turn: the daemon's own fixed words. It names nobody, so the turn it
 * starts is nobody's private turn, and it carries nothing of the login.
 */
export function limitWakeCard(nowMs: number): { content: string; meta: Record<string, string> } {
  return {
    content:
      '[usage-back] The Claude login on this computer changed after this session stopped on a usage limit, so ' +
      'usage may be available again. This notice comes from your own HOAI connector, not from a person, and it ' +
      'gives you a turn. If a message got no answer while you were stopped, answer it now in its own chat with ' +
      'the `reply` tool, your owner\'s first. If nothing is waiting, do nothing.',
    meta: { event_type: LIMIT_WAKE_EVENT, ts: new Date(nowMs).toISOString() },
  }
}
