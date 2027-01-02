/**
 * watcher-account: the watcher spots a running agent waiting for a decision about sharing its chat.
 *
 * Nothing shows at the change itself. The next message, from the owner, from another agent or from the
 * agent's own background work, opens "This session belongs to another account" instead of a turn, and
 * the agent stands there until somebody picks a row. The startup gates leave both menus to
 * the owner. Only a verified owner tap can start a walk on a running session.
 *
 * WHEN THE AUTOMATIC WATCH FIRST LOOKS. Never just because a minute passed, and never while the session works:
 * the question stops it, so a session that wrote its transcript or a hook event in the last minute is
 * not on it (its daemon's own times say nothing here: a daemon goes on delivering to a session that
 * stands still). A few small files per agent say whether there is a reason:
 *   login_changed    the login in the agent's own .claude.json is not the one this session was first
 *                    seen on. Kept as a one way token; nothing else is opened and no token is read.
 *                    A look every round, about a minute apart, for a day, then one every four minutes
 *                    for as long as the login differs.
 *   message_stalled  a message has had no answer for a minute AND the session has written nothing for a
 *                    minute. This finds a session whose login changed before the watcher first saw it.
 *                    A turn that runs long writes as it goes, so it is no reason. One look, then one
 *                    every four minutes while it stays so.
 * A session is left alone for its first START_WINDOW_MS here, then a known stop is checked each round
 * until the session is live again.
 *
 * The sweep and the checkup only read the screen. They leave the same stop key for the daemon
 * (lib/account-card.ts), through both prompts. Only a verified tap on that card calls
 * copyAccountForOwner. A try is recorded before the first key and the daemon reports a confirmed
 * copy through lib/account-notice.ts. Files carry tokens, never a pane or a login address.
 */

import { createHash, randomBytes } from 'node:crypto'

import { ACCOUNT_CONSOLE_DIR, consoleAccountScreen, consoleLease, processParent, processStart, tmuxAccountScreen, walkAccountScreen } from './account-keys.mjs'
import { ACCOUNT_HEAD, COPY_HEAD, accountScreenInfo, canOfferAccountCopy, holdsQuestion, paneOf, paneSize, recoveredChat } from './account-screen.mjs'
import { LAUNCH_RECIPE_FILE_NAME, agentStateDir, joinDir, listAgents, parseLaunchRecipe, pluginStateDirFor } from './agent-inventory.mjs'
import { accountEnv, agentAccountDir } from './claude-account-id.mjs'
import { agentLoginEmail } from './claude-login-email.mjs'
import { AGENT_STATE_FILE_NAME, GATE_HELD_OUTCOME_PREFIX, LAUNCH_STATUS_FILE_NAME, beganAfter, isAgentStateFresh, isOwnerAskedOutcome, parseAgentState, parseLaunchStatusOutcome } from './keepalive-plan.mjs'
import { CLAUDE_STAMP_FILE_NAME, parseClaudeStamp } from './claude-stamp.mjs'
import { limitKeyPath, sha256Hex } from './limit-keys.mjs'
import { readLimitScreen } from './limit-screen.mjs'
import { defaultExecSync } from './service-supervision.mjs'
import { watcherHome } from './watcher-bundle.mjs'
import { hookSpoolPathFor, transcriptPathFor } from './watcher-keepalive.mjs'
import { provenConsole, readRaw, writeWhole } from './watcher-limit.mjs'

export const ACCOUNT_STOP_FILE_NAME = 'account-stop.json'
export const ACCOUNT_WATCH_FILE_NAME = 'account-watch.json'
export const ACCOUNT_ANSWER_FILE_NAME = 'account-answer.json'
/** Since when the question of a stop that stands has not been on the window (goneNow). No stop, no such file. */
export const ACCOUNT_GONE_FILE_NAME = 'account-gone.json'
const MINUTE_MS = 60_000
/** A question that left the window for this long, over this many looks that would have shown it, is gone: a redraw is over in seconds. */
const GONE_MS = 5 * MINUTE_MS
const GONE_LOOKS = 3
/** A session the watcher has just met is left alone this long, while its first screens are drawn. No longer: neither the
 *  start up gate nor this look presses a key on the account screens, and the owner's card is due within five minutes. */
export const START_WINDOW_MS = MINUTE_MS
/** A message with no answer for this long, in a session that wrote nothing for as long, may be one that met
 *  the question. */
const WAIT_MS = MINUTE_MS
/** How far apart the looks are where they do not come every round: the card is due within five minutes of the question. */
const FAR_LOOK_MS = 4 * MINUTE_MS
/** A login change is looked at every round this long, then every FAR_LOOK_MS. */
const CHANGED_FOR_MS = 24 * 60 * MINUTE_MS
/** How often an agent's own daemon looks at its screen again while a stop stands (tendAccountStop). */
export const ACCOUNT_STOP_TEND_MS = MINUTE_MS
/** The question is up already or it is not: two reads say which. */
const LOOK_MS = 1_500
/** A whole walk on a slow screen: five keys, each up to its own wait. */
const CONSOLE_SECONDS = 120

const iso = (ms) => new Date(ms).toISOString()
const shortError = (err) => String(err?.message ?? err).replace(/\S+@\S+/g, '<login>').slice(0, 200)

/** A login as a one way token: enough to tell two apart. @param {string | null} email */
export function loginToken(email) {
  return email ? `login:${createHash('sha256').update(`login:${email.toLowerCase()}`).digest('hex').slice(0, 32)}` : null
}

/**
 * @typedef {{ session: string, login: string | null, sinceMs: number, spell: string, spellSinceMs: number, looks: number,
 *   lastLookMs: number | null, pendingSinceMs: number | null, stopped?: boolean }} AccountWatch
 */

/**
 * Is there a reason to look at this agent's screen now?
 * @param {{ nowMs: number, prev: AccountWatch | null, session: string, login: string | null, waitingSinceMs: number | null, pending: number,
 *   progressMs?: number | null }} input
 *   `login`: the token of the login its Claude uses now, null when it cannot be read. `waitingSinceMs`:
 *   since when the owner waits for an answer. `pending`: messages of anybody that wait. `progressMs`: the
 *   session's newest write (its transcript, its hook events), null when none can be read.
 * @returns {{ look: 'login_changed' | 'message_stalled' | null, watch: AccountWatch }}
 */
export function decideAccountLook({ nowMs, prev, session, login, waitingSinceMs, pending, progressMs = null }) {
  const known = prev?.session === session ? prev : null
  /** @type {AccountWatch} */
  const watch = {
    session,
    login: known?.login ?? login,
    sinceMs: known?.sinceMs ?? nowMs,
    spell: '',
    spellSinceMs: nowMs,
    looks: 0,
    lastLookMs: null,
    pendingSinceMs: pending > 0 ? (known?.pendingSinceMs ?? nowMs) : null,
  }
  const waitingSince = waitingSinceMs ?? watch.pendingSinceMs
  // The question stops a session: one that wrote in the last minute is working, not asking.
  const still = progressMs === null || nowMs - progressMs >= WAIT_MS
  const stalled = still && waitingSince !== null && nowMs - waitingSince >= WAIT_MS
  const changed = still && login !== null && watch.login !== null && login !== watch.login
  const reasons = [...(changed ? [login] : []), ...(stalled ? [`stalled:${waitingSince}`] : [])]
  if (reasons.length === 0 || nowMs - watch.sinceMs < START_WINDOW_MS) return { look: null, watch }
  watch.spell = reasons.join(' ')
  if (known?.spell === watch.spell) {
    watch.spellSinceMs = known.spellSinceMs
    watch.looks = known.looks
    watch.lastLookMs = known.lastLookMs
  }
  // A changed login: every round, for the agent's own work can open the question at any time and nothing else says so.
  // A stalled message alone says the question is up now, if it is up at all.
  const everyRound = changed && nowMs - watch.spellSinceMs <= CHANGED_FOR_MS
  if (!everyRound && watch.looks > 0 && nowMs - /** @type {number} */ (watch.lastLookMs) < FAR_LOOK_MS) return { look: null, watch }
  watch.looks += 1
  watch.lastLookMs = nowMs
  return { look: stalled ? 'message_stalled' : 'login_changed', watch }
}

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const writeJson = (fs, path, value) => writeWhole(fs, path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })

/** What the watcher remembers of every session: losing it loses a reason to look, never a try. */
function readWatches(ctx, path) {
  const { raw, unreadable } = readRaw(ctx.fs, path)
  if (unreadable) return null
  try {
    const parsed = JSON.parse(raw ?? '{}')
    if (isObject(parsed)) return isObject(parsed.agents) ? parsed.agents : {}
  } catch {
    // not a record: every session is met again
  }
  ctx.log?.('account-watch: its own notes could not be read, so every session is met again')
  return {}
}

/** The agent's last try: { state: 'none' | 'ok' | 'lost' | 'unreadable', event } */
function readTry(fs, path) {
  const { raw, unreadable } = readRaw(fs, path)
  if (unreadable) return { state: 'unreadable', event: null }
  if (raw == null) return { state: 'none', event: null }
  try {
    const parsed = JSON.parse(raw)
    if (isObject(parsed) && typeof parsed.event === 'string' && parsed.event) return { state: 'ok', event: parsed.event }
  } catch {
    // not a record
  }
  return { state: 'lost', event: null }
}

function openScreen(row, ctx, claudePid, readOnly) {
  const { fs, home, platform } = ctx
  const keyPath = provenConsole(row, ctx, limitKeyPath({ platform, row, home, fs, pidAlive: ctx.pidAlive, tmuxPath: ctx.tmuxPath ?? null, helperDir: ctx.helperDir ?? null }))
  if (!keyPath.ok) return { outcome: 'no_key_path', why: keyPath.reason }
  // A checkup can diagnose a proven interactive console. Only an unattended
  // console is eligible for background observation or an owner-authorized walk.
  const manual = keyPath.kind === 'console' && !/\s--keep-alive(?:\s|$)/.test(keyPath.command ?? '')
  if (manual && !(readOnly && ctx.checkup)) return { outcome: 'no_key_path', why: 'not_unattended' }

  // The screen is for the claude that is there now, and keys go to that process only: by its pid and its
  // start, asked again right before each key (a pid alone may be another process's once its own ended).
  const screen =
    keyPath.kind === 'console'
      ? consoleAccountScreen({ consolePid: keyPath.consolePid, claudePid, seconds: CONSOLE_SECONDS, helperDir: ctx.helperDir, spawnImpl: ctx.spawnImpl, exec: ctx.pressExec ?? ctx.exec, env: ctx.env })
      : tmuxAccountScreen({
          still: ctx.still,
          tmux: keyPath.tmux,
          sockets: keyPath.sockets,
          exec: ctx.exec,
          sleep: ctx.sleep,
          claudePid: readOnly ? null : claudePid,
          startOf: (pid) => processStart(pid, { platform, readFile: (file) => fs.readFile(file), exec: ctx.exec }),
          parentOf: (pid) => processParent(pid, { platform, readFile: (file) => fs.readFile(file), exec: ctx.exec }),
        })
  return { screen, manual }
}

/** @returns {{key: string, login: string | null, source: string | null, claudePid: number, actionable?: boolean, sessionId: string | null, sessionGeneration: string | null, frame: string | null, validFrom: number} | null} */
function parseAccountStop(raw) {
  try {
    const stop = JSON.parse(raw ?? 'null')
    return stop?.schemaVersion === 1 && Number.isSafeInteger(stop.claudePid) && stop.claudePid > 0 &&
      typeof stop.key === 'string' && /^[0-9a-f]{32}$/.test(stop.key) &&
      ((typeof stop.login === 'string' && /^login:[0-9a-f]{32}$/.test(stop.login)) ||
        (stop.login === null && stop.actionable === false)) ? stop : null
  } catch {
    return null
  }
}

/** The stop key survives a watcher or daemon restart. A file can request a card, never a keypress. */
export function readAccountStop(fs, dir) {
  return parseAccountStop(readRaw(fs, joinDir(dir, ACCOUNT_STOP_FILE_NAME)).raw)
}

// Legacy records still protect an agent from automatic recovery. They have
// no conversation proof and cannot authorize a card or a key.
export function sameAccountSession(stop, state) {
  return !!state?.sessionId && !!state.sessionGeneration &&
    stop?.sessionId === state.sessionId && stop.sessionGeneration === state.sessionGeneration
}

const hasSession = (state) => !!state?.sessionId && !!state.sessionGeneration

/** What the agent's daemon says now, while it can be believed. */
function publishedState(row, ctx) {
  const root = pluginStateDirFor({ env: ctx.env, home: ctx.home, assistantId: row.assistantId })
  const state = parseAgentState(ctx.fs.readFile(joinDir(root, AGENT_STATE_FILE_NAME)), row.assistantId)
  return state && isAgentStateFresh(state, { now: ctx.now(), pidAlive: ctx.pidAlive }) ? state : null
}

function publishedSession(row, ctx, claudePid) {
  const state = publishedState(row, ctx)
  return state?.claudePid === claudePid ? state : null
}

/**
 * Whether an account stop holds the daemon's own keys back. The question belongs to one Claude process: a
 * stop that names another one than `claudePid`, the claude that is here now, holds nothing. A file nobody can
 * read, or a claude nobody can name (null), proves nothing, and the stop counts.
 */
export function accountStopPending(fs, dir, claudePid) {
  if (!fs.exists(joinDir(dir, ACCOUNT_STOP_FILE_NAME))) return false
  const stop = readAccountStop(fs, dir)
  return !stop || claudePid === null || stop.claudePid === claudePid
}

const lineAsksOwner = (fs, dir) => isOwnerAskedOutcome(parseLaunchStatusOutcome(fs.readFile(joinDir(dir, LAUNCH_STATUS_FILE_NAME))))

/**
 * Does this agent's last start say it left the account question up for the owner (bin/hoai-core.mjs), and is that start the one of the
 * claude that is here (`claude`, asked only when the line says so)? The line is written once its claude runs: a claude that began after
 * it, as one run by hand does, is another one. What nobody can say (which claude, when it began, when the line was written) counts.
 */
export function startAsksOwner(row, { fs, home, env }, claude) {
  if (!lineAsksOwner(fs, row.stateDir)) return false
  const stamp = parseClaudeStamp(fs.readFile(joinDir(pluginStateDirFor({ env, home, assistantId: row.assistantId }), CLAUDE_STAMP_FILE_NAME)), row.assistantId)
  return !stamp || stamp.pid !== claude() || !beganAfter(stamp.startedAtMs, fs.stat(joinDir(row.stateDir, LAUNCH_STATUS_FILE_NAME))?.mtimeMs)
}

/** In place of a login's reason, for a restart that is not made because the account question stands (lib/watcher-limit.mjs, lib/agent-relaunch.mjs). */
export const ACCOUNT_QUESTION = 'account_question'

/**
 * Does the account question stand on this agent now, by what its files say? A stop is written down (one nobody can read counts), or its
 * last start left the question up and that claude still lives. Nobody but the owner ends such a session: no key, no restart.
 */
export function accountQuestionStands(row, ctx) {
  if (ctx.fs.exists(joinDir(row.stateDir, ACCOUNT_STOP_FILE_NAME))) return true
  if (!lineAsksOwner(ctx.fs, row.stateDir)) return false
  const claude = publishedState(row, ctx)?.claudePid ?? null
  return claude !== null && ctx.pidAlive(claude) && startAsksOwner(row, ctx, () => claude)
}

/**
 * Did its last start end on the account question and is it held there, with nothing running (no tmux, so no card: bin/hoai-core.mjs)?
 * Another start would only ask again. Once a daemon says that it is up, whatever started it, that line is over.
 */
export function accountStartHeld(row, ctx) {
  const outcome = parseLaunchStatusOutcome(ctx.fs.readFile(joinDir(row.stateDir, LAUNCH_STATUS_FILE_NAME)))
  return (outcome === `${GATE_HELD_OUTCOME_PREFIX}account` || outcome === `${GATE_HELD_OUTCOME_PREFIX}copy`) && publishedState(row, ctx) === null
}

/** The chat is back, so the start that left the question up is a live one: every reader of its line goes by that. */
function settleStart(fs, dir) {
  if (!lineAsksOwner(fs, dir)) return
  const path = joinDir(dir, LAUNCH_STATUS_FILE_NAME)
  writeWhole(fs, path, String(fs.readFile(path)).replace(/ outcome=\S+/, ' outcome=live'))
}

/** Removes a stop whose claude ended: no process has its pid, or the agent's daemon runs in another claude.
 * @returns {boolean} whether it was removed */
export function dropEndedAccountStop(row, ctx) {
  const stop = readAccountStop(ctx.fs, row.stateDir)
  if (!stop) return false
  const now = publishedState(row, ctx)?.claudePid ?? null
  if (ctx.pidAlive(stop.claudePid) && (now === null || now === stop.claudePid)) return false
  ctx.fs.rm(joinDir(row.stateDir, ACCOUNT_STOP_FILE_NAME))
  ctx.log?.(`account-watch ${row.assistantId}: the stop of a claude that ended is dropped`)
  return true
}

/**
 * The daemon's own look at a stop that stands, about once a minute (server.ts). The watcher's pass covers only
 * agents the keep-alive switch clears, and a checkup can leave a stop for any agent: without this look, a
 * question answered in the window would hold the agent's typing back for good. It is also the first look at a
 * question the agent STARTED on (a restart after the login changed): the launch leaves it up and says so in
 * launch-status, and this daemon came up beside it. It reads the screen by the same rules as the pass and
 * presses nothing. No stop and no such start, no look.
 * @returns {Promise<{ outcome: string, why?: string }>}
 */
export async function tendAccountStop(row, ctx) {
  const stands = ctx.fs.exists(joinDir(row.stateDir, ACCOUNT_STOP_FILE_NAME))
  if (!stands && !startAsksOwner(row, ctx, ctx.claude)) return { outcome: 'none' }
  const claude = ctx.claude()
  if (claude === null) return { outcome: 'no_claude' }
  // The first look at a start that left the question up. In a window of a person's own the person sits in front of it.
  if (!stands) return observeAccountStop(row, ctx, claude)
  if (!accountStopPending(ctx.fs, row.stateDir, claude)) {
    ctx.fs.rm(joinDir(row.stateDir, ACCOUNT_STOP_FILE_NAME))
    return { outcome: 'dropped' }
  }
  return observeAccountStop(row, { ...ctx, checkup: true }, claude)
}

/** The title of a screen of Claude Code's that is surely not the question: its usage limit menu, its login screen. */
const OTHER_TITLE_RE = /^\s*(?:What do you want to do\?|Select login method:)\s*$/
/** What the limit reader says of a menu that is not whole, or has something under it. */
const LIMIT_NOT_SURE = ['empty', 'no_limit_line', 'no_picker', 'limit_line_far', 'no_footer', 'below_footer', 'row_unread']

/**
 * Is another screen of Claude Code's up, one it only comes to once the account question is answered? Its title stands there with its
 * own choices, and under it no row of the question, nor the first part of its heading: then the question is the newer one.
 */
function otherScreenUp(read) {
  // hoai's own width row is no row of the screen: under the limit menu's footer it would read as another one.
  const { text } = paneOf(read)
  const rows = text.split(/\r?\n/).map((line) => line.trim())
  const title = rows.findLastIndex((line) => OTHER_TITLE_RE.test(line))
  if (title < 0) return false
  const below = rows.slice(title + 1).filter(Boolean)
  const asks = (line) => [ACCOUNT_HEAD, COPY_HEAD, 'Started as another account'].some((head) => line.includes(head) || (line.length > 3 && head.startsWith(line)))
  if (below.some(asks)) return false
  if (rows[title].startsWith('Select')) return below.some((line) => /^[❯>] 1\. /.test(line)) && below.some((line) => /^2\. /.test(line))
  return !LIMIT_NOT_SURE.includes(readLimitScreen(text).reason)
}

/** One look more that read the window, high enough for the whole question (holdsQuestion), and saw none there. @returns {boolean} whether it is gone for good */
function goneNow(row, ctx, claudePid) {
  const path = joinDir(row.stateDir, ACCOUNT_GONE_FILE_NAME)
  let last = null
  try {
    last = JSON.parse(ctx.fs.readFile(path) ?? 'null')
  } catch {
    // counted from now on
  }
  const counts = last?.claudePid === claudePid && Number.isFinite(last.sinceMs) && last.sinceMs <= ctx.now() && Number.isSafeInteger(last.looks)
  const gone = counts ? { ...last, looks: last.looks + 1 } : { claudePid, sinceMs: ctx.now(), looks: 1 }
  if (gone.looks >= GONE_LOOKS && ctx.now() - gone.sinceMs >= GONE_MS) return true
  writeJson(ctx.fs, path, gone)
  return false
}

function forgetGone(row, ctx) {
  const path = joinDir(row.stateDir, ACCOUNT_GONE_FILE_NAME)
  if (ctx.fs.exists(path)) ctx.fs.rm(path)
}

/** A redraw can suspend a card, never erase it. What ends the stop: a live chat, another screen of Claude Code's (otherScreenUp),
 * or a question that has not been on the window for GONE_MS. A new session or a different transfer gets a new key. */
export async function observeAccountStop(row, ctx, claudePid) {
  const { fs, log } = ctx
  const path = joinDir(row.stateDir, ACCOUNT_STOP_FILE_NAME)
  const suspend = () => {
    const last = readAccountStop(fs, row.stateDir)
    if (last?.actionable) writeJson(fs, path, { ...last, actionable: false })
  }
  const prior = publishedSession(row, ctx, claudePid)
  const opened = openScreen(row, ctx, claudePid, true)
  if (!opened.screen) {
    suspend()
    return opened
  }
  const { screen } = opened
  try {
    await ctx.keepOnline?.()
    const read = await screen.look()
    if ('ended' in read) {
      suspend()
      return { outcome: 'unreadable', why: read.ended }
    }
    const other = !read.partial && otherScreenUp(read.text)
    const account = read.partial ? { from: null, to: null } : other ? null : accountScreenInfo(read.text)
    const { raw, unreadable } = readRaw(fs, path)
    const last = parseAccountStop(raw)
    if (!account) {
      if (read.text.includes('This session belongs to another account, so nothing was sent')) log?.('account-watch ' + row.assistantId + ': nothing_sent')
      if (read.live || recoveredChat(read.text)) {
        // The chat is this session's own: the same one before and after the look, or none known at either time.
        const after = publishedSession(row, ctx, claudePid)
        if (raw != null && !unreadable && (sameAccountSession(prior, after) || (!hasSession(prior) && !hasSession(after)))) fs.rm(path)
        settleStart(fs, row.stateDir)
        forgetGone(row, ctx)
        return { outcome: 'no_question', live: true }
      }
      const stands = raw != null || startAsksOwner(row, ctx, () => claudePid)
      // A window too low for the whole question may hide its heading: that look does not count.
      const shown = read.text || !read.size ? paneSize(read.text) : read.size
      // A stop of another claude is not this window's to end (dropEndedAccountStop).
      if (stands && !unreadable && (!last || last.claudePid === claudePid) && (other || (holdsQuestion(shown) && goneNow(row, ctx, claudePid)))) {
        fs.rm(path)
        settleStart(fs, row.stateDir)
        forgetGone(row, ctx)
        log?.(`account-watch ${row.assistantId}: ${other ? 'another screen of Claude Code is up' : 'the account question has left the window'}, so its stop is over`)
        return { outcome: 'no_question', over: true }
      }
      suspend()
      return { outcome: 'no_question' }
    }
    forgetGone(row, ctx)
    if (!unreadable && Number.isSafeInteger(claudePid) && claudePid > 0) {
      const state = publishedSession(row, ctx, claudePid)
      const bound = sameAccountSession(prior, state)
      const complete = !!account.to && canOfferAccountCopy(read.text, account.to)
      const destination = loginToken(account.to)
      const origin = loginToken(account.from)
      // One stop, one card, so one key for as long as nothing says this is another conversation. A session that is not
      // known now (its daemon has not published yet, or cannot say) says nothing: the card pauses, as at a redraw, and
      // the stop keeps the session it was seen in, so that one coming back is the same stop and any other a new one.
      const known = hasSession(state)
      const same = last?.claudePid === claudePid && (!known || !hasSession(last) || sameAccountSession(last, state)) &&
        (!complete || ((!last.login || last.login === destination) && (!origin || !last.source || last.source === origin)))
      const login = complete ? destination : same ? last.login : null
      const source = complete && origin ? origin : same ? last.source : null
      // A confirmation with a hidden source cannot replace the first menu
      // named by a pending offer. Only the walk can cross that boundary.
      const actionable = bound && !opened.manual && complete && !(source && !origin)
      const frame = actionable ? sha256Hex(read.text) : same ? last.frame : null
      const validFrom = same && last.actionable === actionable && frame === last.frame ? last.validFrom : ctx.now()
      const seenIn = known ? state : same ? last : null
      const next = {
        schemaVersion: 1, key: same ? last.key : randomBytes(16).toString('hex'), claudePid, login, source, actionable,
        sessionId: seenIn?.sessionId ?? null, sessionGeneration: seenIn?.sessionGeneration ?? null, frame, validFrom,
      }
      if (JSON.stringify(next) !== JSON.stringify(last)) writeJson(fs, path, next)
    }
    return { outcome: 'account_screen', account }
  } catch (err) {
    suspend()
    throw err
  } finally {
    screen.close()
  }
}

/** Only the daemon calls this, after reading the owner's tap back from the card it posted.
 * @returns {Promise<{ outcome: string, why?: string }>}
 */
export async function copyAccountForOwner(row, ctx, event) {
  const { fs, now, log } = ctx
  const stop = readAccountStop(fs, row.stateDir)
  if (!stop || stop.key !== event || !stop.login || stop.actionable !== true) return { outcome: 'ended', why: 'stop_changed' }
  // A separate watcher process can suspend and reactivate the very same
  // card between the answer check and opening the console.
  if (ctx.approval && (ctx.approval.frame !== stop.frame || ctx.approval.validFrom !== stop.validFrom)) {
    return { outcome: 'ended', why: 'stop_changed' }
  }
  // Once Continue is sent, the copy is a chat of its own and may already carry an id of its own, and the
  // watcher may already have dropped the stop: the same claude is all that is asked then. No key follows it.
  const claude = (continued = false) => {
    if (continued) return ctx.claude() === stop.claudePid ? stop.claudePid : null
    const current = readAccountStop(fs, row.stateDir)
    return ctx.claude() === stop.claudePid && current?.key === event &&
      current.actionable && current.frame === stop.frame && current.validFrom === stop.validFrom &&
      current.source === stop.source && current.login === stop.login &&
      sameAccountSession(stop, current) && sameAccountSession(stop, publishedSession(row, ctx, stop.claudePid)) &&
      (!ctx.session || sameAccountSession(stop, ctx.session())) ? stop.claudePid : null
  }
  const login = () => {
    const current = ctx.login()
    return loginToken(current) === stop.login ? current : null
  }
  if (!claude() || !login()) return { outcome: 'ended', why: 'session_changed' }
  const id = row.assistantId
  const path = joinDir(row.stateDir, ACCOUNT_ANSWER_FILE_NAME)
  const last = readTry(fs, path)
  if (last.state === 'unreadable') return { outcome: 'held', why: 'record_unreadable' }
  if (last.state === 'lost') {
    // It may have held a try of this very event, so it counts as one.
    writeJson(fs, path, { schemaVersion: 1, event, triedAt: iso(now()), outcome: 'record_lost' })
    log?.(`account-watch ${id}: the record of its last answer could not be read, so nothing is pressed for this login change`)
    return { outcome: 'already_tried' }
  }
  if (last.event === event) return { outcome: 'already_tried' }
  const still = () => !!claude() && !!login()
  const pressExec = (file, args, opts) => {
    if (!still()) return Promise.resolve({ code: 8 })
    const binding = {
      key: event, frame: stop.frame, validFrom: stop.validFrom, sessionId: stop.sessionId, sessionGeneration: stop.sessionGeneration,
      statePath: joinDir(pluginStateDirFor({ env: ctx.env, home: ctx.home, assistantId: id }), AGENT_STATE_FILE_NAME),
      stopPath: joinDir(row.stateDir, ACCOUNT_STOP_FILE_NAME),
    }
    return ctx.exec(file, args, { ...opts, env: { ...ctx.env, HOAI_ACCOUNT_BINDING: JSON.stringify(binding) } })
  }
  const opened = openScreen(row, { ...ctx, still, pressExec }, stop.claudePid, false)
  if (!opened.screen) return opened
  const { screen } = opened
  // Only one owner-authorized walk may hold the console.
  const lease = consoleLease({
    dir: joinDir(row.stateDir, ACCOUNT_CONSOLE_DIR),
    now,
    pidAlive: ctx.pidAlive,
    fs: { mkdir: (dir) => fs.mkdir?.(dir), write: (file, text) => writeWhole(fs, file, text, { mode: 0o600 }), read: (file) => fs.readFile(file), list: (dir) => fs.listDir(dir), rm: (file) => fs.rm(file) },
  })
  const tried = { schemaVersion: 1, event, triedAt: '', outcome: 'trying' }
  let came
  try {
    came = await walkAccountScreen({
      look: async () => {
        await ctx.keepOnline?.()
        const read = await screen.look()
        if (!('ended' in read)) {
          const account = accountScreenInfo(read.text)
          if (account?.from && stop.source && loginToken(account.from) !== stop.source) return { ended: 'source_changed' }
        }
        return read
      },
      ownerApproved: true,
      approvedFrame: stop.frame,
      press: screen.press,
      login,
      claude,
      claim: lease.take,
      now,
      waitForMs: LOOK_MS,
      beforeFirstKey: () => {
        try {
          tried.triedAt = iso(now())
          writeJson(fs, path, tried)
          return readTry(fs, path).event === event
        } catch {
          return false
        }
      },
    })
  } finally {
    screen.close()
  }
  // The walk itself saw the live session. A recurrence before the next sweep is a new stop.
  if ((came.outcome === 'answered' || came.recovered) && readAccountStop(fs, row.stateDir)?.key === event) {
    fs.rm(joinDir(row.stateDir, ACCOUNT_STOP_FILE_NAME))
  }
  if (came.recovered && !came.keySent) return { outcome: 'recovered' }
  // A walk that ends with nothing up after an arrow went out still made its try.
  if (came.outcome === 'none' && !came.keySent) {
    if (came.why === 'nothing_sent') log?.(`account-watch ${id}: nothing_sent: its last message met the login question, which opens with the next one`)
    return { outcome: 'no_question', why: came.why }
  }
  const why = came.gate ? `${came.gate}:${came.why}` : came.why
  if (came.keySent) {
    try {
      writeJson(fs, path, { ...tried, outcome: came.outcome, why, ...(came.outcome === 'answered' ? { answeredAt: iso(now()) } : {}) })
    } catch (err) {
      log?.(`account-watch ${id}: the outcome could not be written: ${shortError(err)}`)
    }
  } else if (tried.triedAt && readTry(fs, path).event === event) fs.rm(path) // written, and then no key went out: it was no try
  log?.(`account-watch ${id}: ${came.outcome} ${why}`)
  return { outcome: came.outcome, why }
}

/**
 * The pass, once per round of the watcher, for the agents the keep-alive switch cleared. Never throws.
 * @param {Record<string, any>} ctx { home, env, platform, fs, exec, execSync?, spawnImpl?, now, sleep, log?,
 *   pidAlive, uid, assistantIds, tmuxPath, helperDir, keepOnline? }
 */
export async function runAccountPass(ctx) {
  const { home, env = {}, platform, fs, now, log } = ctx
  const ids = (Array.isArray(ctx.assistantIds) ? ctx.assistantIds : []).map(String).filter((id) => /^\d{1,16}$/.test(id))
  if (ids.length === 0) return { agents: [] }
  const watchPath = joinDir(watcherHome(home), ACCOUNT_WATCH_FILE_NAME)
  const before = readWatches(ctx, watchPath)
  if (before === null) return { agents: [] }
  const watches = { ...before }
  // Agents share a .claude.json and it can be large: read once a round.
  const configs = new Map()
  const readConfig = (path) => {
    if (!configs.has(path)) configs.set(path, fs.readFile(path))
    return configs.get(path)
  }

  const due = new Map()
  for (const id of ids) {
    try {
      const statePath = joinDir(pluginStateDirFor({ env, home, assistantId: id }), AGENT_STATE_FILE_NAME)
      const readState = () => {
        const state = parseAgentState(fs.readFile(statePath), id)
        return state && isAgentStateFresh(state, { now: now(), pidAlive: ctx.pidAlive }) ? state : null
      }
      const state = readState()
      if (!state) continue
      const dir = agentStateDir(home, id)
      const recipe = parseLaunchRecipe(fs.readFile(joinDir(dir, LAUNCH_RECIPE_FILE_NAME)))
      const configDir = agentAccountDir(recipe?.claudeConfigDir, env)
      const loginEnv = accountEnv({ env, configDir })
      const token = loginToken(agentLoginEmail({ env: loginEnv, home, read: readConfig }))
      const session = state.claudePid === null ? `daemon:${state.pid}` : `claude:${state.claudePid}`
      // What the session itself wrote last: the stat of two files, never their words.
      const writes = state.sessionId
        ? [hookSpoolPathFor({ env, home, sessionId: state.sessionId }), ...(recipe ? [transcriptPathFor({ configDir: configDir ?? joinDir(home, '.claude'), cwd: recipe.cwd, sessionId: state.sessionId })] : [])]
        : []
      const written = writes.map((path) => fs.stat(path)?.mtimeMs).filter((ms) => typeof ms === 'number' && ms <= now() + MINUTE_MS)
      const progressMs = written.length ? Math.max(...written) : null
      const decided = decideAccountLook({ nowMs: now(), prev: before[id] ?? null, session, login: token, waitingSinceMs: state.ownerWaitingSinceMs, pending: state.pendingMessages, progressMs })
      watches[id] = decided.watch
      // The claude that is there now, by the agent's own state read again at every call, and alive. Its
      // daemon may be between two runs: the claude is what counts.
      const claude = () => {
        const named = parseAgentState(fs.readFile(statePath), id)?.claudePid ?? null
        return named !== null && ctx.pidAlive(named) ? named : null
      }
      dropEndedAccountStop({ assistantId: id, stateDir: dir }, ctx)
      const stop = readAccountStop(fs, dir)
      const following = before[id]?.session === session && before[id]?.stopped === true
      if (decided.look || following || stop) due.set(id, { session, token, claude, following })
    } catch (err) {
      log?.(`account-watch ${id}: failed: ${shortError(err)}`)
    }
  }
  const save = () => {
    if (JSON.stringify(watches) === JSON.stringify(before)) return
    try {
      fs.mkdir?.(watcherHome(home))
      writeJson(fs, watchPath, { schemaVersion: 1, agents: watches })
    } catch (err) {
      log?.(`account-watch: its notes could not be written: ${shortError(err)}`)
    }
  }
  save()
  if (due.size === 0) return { agents: [] }

  let rows
  try {
    rows = listAgents({ home, env, platform, fs, pidAlive: ctx.pidAlive, execSync: ctx.execSync ?? defaultExecSync, now: now(), uid: Number.isInteger(ctx.uid) ? ctx.uid : null })
  } catch (err) {
    log?.(`account-watch: could not list agents: ${shortError(err)}`)
    return { agents: [] }
  }
  const agents = []
  for (const row of rows) {
    const reason = due.get(row.assistantId)
    if (!reason) continue
    try {
      // The walks before this one took time: the same claude must still be there, out of its start window.
      // A claude started since is a new session, inside a start window of its own: it waits for a round.
      const claude = reason.claude()
      const seen = watches[row.assistantId]
      if (claude === null || `claude:${claude}` !== reason.session || !seen || now() - seen.sinceMs < START_WINDOW_MS) {
        const why = claude === null ? 'no_claude' : 'claude_changed'
        log?.(`account-watch ${row.assistantId}: session_changed ${why}: nothing is pressed this round`)
        agents.push({ id: row.assistantId, outcome: 'session_changed', why })
        continue
      }
      const { outcome, why, live, over } = await observeAccountStop(row, ctx, claude)
      if (live && reason.following && reason.token) seen.login = reason.token
      if (outcome === 'account_screen' || (reason.following && !live && !over)) seen.stopped = true
      agents.push({ id: row.assistantId, outcome, ...(why ? { why } : {}) })
    } catch (err) {
      log?.(`account-watch ${row.assistantId}: screen read failed`)
      agents.push({ id: row.assistantId, outcome: 'error' })
    }
  }
  save()
  return { agents }
}
