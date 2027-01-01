/**
 * watcher-limit: the watcher frees an agent stuck on Claude Code's usage limit screen, the moment
 * usage is available again, and tells the owner (Kc 2026-11-01, chat 4465 msg 180081;
 * docs/notes/feat/watcher-frees-limit-stuck.md).
 *
 * Ares, 2026-11-01: the weekly limit at 16:39:03Z opened the CLI's rate limit options picker; Kc
 * switched the Claude account at 16:53Z, but the picker held 29 queued messages until a person
 * pressed Enter at 20:02Z. This pass would have pressed it at the first sweep after 16:53Z.
 *
 * After every keep-alive sweep (the switch ON, for the agents it cleared), and from the checkup's
 * `free_limit` step, per agent:
 *   1. the transcript tail ends in a `rate_limit` record (lib/watcher-checkup.mjs parseTranscriptTail);
 *   2. usage is back, by proof (lib/limit-screen.mjs usageBackFrom): the reset time passed, or the
 *      signed in Claude ACCOUNT differs from the one at the limit. The account at the limit is read
 *      once per limit (`claude auth status --json`, lib/claude-account-id.mjs), only within 15 minutes
 *      of it (a later first read may already see another account), and kept as a one way
 *      token in the watch record (limitAccount); the account now is read only while it alone could
 *      prove usage back (no reset yet, the proof not spent). When the read before the limit and the
 *      first one after it differ, it is the one from before only if Claude Code's own records name it
 *      at the limit and date the other one after it (loginAfterLimit). Else, or with no read from before,
 *      it is the one in use now only if the refused request names that one and it was signed in before the
 *      stop (limitOnLoginNow), else it is not known.
 *      The same account again, a token refresh or a touched credential file is no proof, and a read
 *      that failed or timed out presses nothing: the reset time is then the only proof. A credential
 *      file is never opened and is no longer part of any proof (this watch does not stat one either;
 *      the switcher's folder check reads only its file type). Option A
 *      (Ares, 2026-11-02): once a press on the login proof met the limit again, only the reset time
 *      counts for that agent, until it passes or a real turn ends the episode (loginProofOff);
 *   3. no Enter on this agent in the last hour: the later of ~/.bgos-agent/watcher/limit-watch.json
 *      and the agent's own copy ~/.bgos-agent/<id>/limit-enter.json counts; a corrupt record counts as
 *      an Enter at the moment that was seen (the bad copy is kept as <file>.lost), and a record that
 *      cannot be read at all holds the key while it lasts and is left as it is;
 *   4. a key path here (lib/limit-keys.mjs: tmux, or the Windows console helper; on Windows only the
 *      console of a hoai launcher proven by the process table read now, never a daemon declared record);
 *   5. the screen, READ now, is the limit picker with its only pointer on "Stop and wait for limit
 *      to reset" (readLimitScreen);
 * then the Enter is recorded on disk in both, each written whole (temp file, then rename) and read
 * back, and only then ONE Enter is sent, on the screen read again
 * and unchanged. Verify: a real turn after the Enter (freed), a new limit record (still limited),
 * or the picker gone with nothing waiting (closed). The owner is told through the agent's daemon:
 * ~/.bgos-agent/<id>/limit-notice.json carries tokens and times only, and the daemon builds the
 * words from fixed templates (lib/limit-notice.ts).
 *
 * Never a second key, never text. A RESTART only here, and only on the login proof (restartlimit1): several
 * agents hit the weekly limit at once, the owner changed the login, and every way this pass could end
 * without its Enter ended in a notice, so each agent stayed down until a person went to the computer. A new
 * session reads the login in use now and has no picker, so with that proof the agent is restarted ONCE per
 * limit (`ctx.restart`, lib/agent-relaunch.mjs), recorded on disk before the act (limitRestart):
 *   at once           a limit screen is up and is not safe to press, or did not close on its Enter;
 *   after it refused  the same limit answered the Enter, by its reset or by whom it names, or nobody can say
 *                     (oldSessionAfterEnter): that session still speaks for the old login;
 *   after a while     no picker, or a screen nothing here can read (also after the Enter): the session may be
 *                     coming back by itself (its daemon's wake card, lib/limit-wake.ts), so it first gets
 *                     LIMIT_RESTART_GRACE_MS from the first look at the new login.
 * Where no limit screen holds it, an agent that may be at work is never restarted (maybeAtWork): its daemon
 * says a turn is in flight, or its transcript was written moments ago.
 * A restart that did not bring it back is made again LIMIT_RESTART_RETRY_MS later, LIMIT_RESTART_TRIES in
 * all. One whose new session Claude refused spends the login proof as the Enter does: the new login is at its
 * limit too, so only the reset or a real turn ends that (refusedAfterRestart). That holds for a refusal within
 * USAGE_LIMIT_FRESH_MS of the restart: a limit days later is a new case, and so is the login signed in after
 * it. A restart that failed started no session and spends no proof: the old session is tried again by the same
 * half hour and count, however often it is refused meanwhile (limitRestart.stop). Where every one of them failed, the owner is
 * told that the Helper could not restart it (couldNotRestart). On the daemon's word alone
 * LIMIT_RESTART_TRIES restarts are made in that window, whatever limits they were for (limitRestart.recent).
 * Without the login proof (the reset passed) C9 still blocks restarts (lib/agent-checkup.mjs).
 *
 * Two things are kept so that no moment lies in between, and nothing depends on when this watcher is stopped or what it can
 * read just then:
 *   the restart   ONE write has the try, the login proof it writes off, and which login it is made on (restartOnNewLogin,
 *                 proofOffOf);
 *   the refusals  ONE list has whom Claude refused, each until its own end (lib/limit-refusals.mjs, refusalsNow). No login on
 *                 it gets an Enter or a restart, also once the reset of the stop has passed, and where it cannot be told who was
 *                 refused, nothing goes out at that look.
 * Both are asked in the same step as the act itself, the key and each start of a session, and not only at the look before it.
 */

import { createHash } from 'node:crypto'

import { claudeConfigDir } from '../bin/bgos-install-method.mjs'
import { accountDatedAt, accountFileNames, accountIdIn, agentAccountDir, limitOnLoginNow, loginAfterLimit, noteAccountFile, personNowAtLimit, refusedAnotherPerson, refusedAroundSignIn, refusedOnAnotherLogin, refusedOnLoginNow, refusedOnPerson, refusedToo, refusedBy, statusInput, stopOnLoginNow } from './claude-account-id.mjs'
import { pluginSkipped } from './agent-restart.mjs'
import { parseLiveMarker } from './agent-verify.mjs'
import { SUPERVISOR_FILE_NAME, defaultPidAlive, isSupervisorWriter, joinDir, listAgents, parseSupervisorRecord, readLauncherProcesses } from './agent-inventory.mjs'
import { limitKeyPath, pressEnterOnce, readAgentScreen } from './limit-keys.mjs'
import { endOf, lastEnd, mergeRefusals, ranOn, refusalAt, refusalReader, refusalsForRecord, refusalsIn, refusalsOf, refusedLoginName, resetsSince, samePerson } from './limit-refusals.mjs'
import {
  LIMIT_ACCOUNT_FRESH_MS,
  LIMIT_ACCOUNT_SETTLE_MS,
  LIMIT_ENTER_MIN_INTERVAL_MS,
  LIMIT_NOTICE_FILE_NAME,
  NOTICE_SCHEMA_VERSION,
  RESET_GRACE_MS,
  UNSAFE_DIALOG_REASONS,
  accountAtLimitFrom,
  accountChanged,
  decideLimitFree,
  noticeWhyForScreen,
  readLimitScreen,
  usageBackFrom,
} from './limit-screen.mjs'
import { daemonStopLogin, limitWakeRecordPath, loginTokenOf, parseLimitWakeRecord } from './limit-wake-record.mjs'
import { AGENT_STATE_FILE_NAME, STALE_TURN_MS, TURN_SIGNAL_HOOKS, isAgentStateFresh, parseAgentState, parsePairingLock } from './keepalive-plan.mjs'
import { defaultExecSync } from './service-supervision.mjs'
import { accountQuestionOn } from './account-screen.mjs'
import { ACCOUNT_QUESTION, ACCOUNT_STOP_FILE_NAME, accountQuestionStands, accountStartHeld, dropEndedAccountStop } from './watcher-account.mjs'
import { watcherHome } from './watcher-bundle.mjs'
import { TRANSCRIPT_TAIL_BYTES, USAGE_LIMIT_FRESH_MS, parseTranscriptTail, readKeepAliveRecord, readTail } from './watcher-checkup.mjs'
import { transcriptPathFor } from './watcher-keepalive.mjs'

export const LIMIT_WATCH_FILE_NAME = 'limit-watch.json'
export const LIMIT_ENTER_FILE_NAME = 'limit-enter.json'
export { LIMIT_NOTICE_FILE_NAME }
/** How long a sweep watches for the agent to come back after its Enter. */
export const LIMIT_VERIFY_MS = 120_000
export const LIMIT_POLL_MS = 5_000
/** How long a session with no limit screen to press has, from the first look at the new login, to come back by itself. */
export const LIMIT_RESTART_GRACE_MS = 3 * 60_000
/** A transcript written this recently is a session at work: never restarted on a guess. */
export const LIMIT_RESTART_QUIET_MS = 2 * 60_000
/** The same where no daemon vouches that no turn runs: the time it gives a silent prompt itself
 *  (lib/limit-wake.ts PROMPT_RUNS_AT_MOST_MS). */
export const LIMIT_RESTART_UNVOUCHED_QUIET_MS = 5 * 60_000
/** A restart that did not bring the agent back is made again this long after it, this many times in all. */
export const LIMIT_RESTART_RETRY_MS = 30 * 60_000
/** An agent that went on answering for so long, with nothing refused, worked again: when it stops after that its owner hears of it once more (toldOfTries). */
const WORKED_AGAIN_MS = 10 * 60_000
export const LIMIT_RESTART_TRIES = 3
/** A sign in this close to a limit may be what the daemon read for it (recordLimitAccount). */
const DAEMON_LATE_MS = 60_000
/** A restart is not begun with less than this left of a check up: the next sweep makes it. */
export const LIMIT_RESTART_MIN_MS = 30_000
const WATCH_SCHEMA_VERSION = 1
const ENTER_SCHEMA_VERSION = 1
const NOTIFIED_KEEP = 8

const iso = (ms) => new Date(ms).toISOString()
const isoMs = (value) => {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN
  return Number.isFinite(ms) ? ms : null
}

export function limitWatchPath(home) {
  return joinDir(watcherHome(home), LIMIT_WATCH_FILE_NAME)
}

/** The agent's own copy of its last Enter, a second witness beside the notice. */
export function limitEnterPath(row) {
  return joinDir(row.stateDir, LIMIT_ENTER_FILE_NAME)
}

const latest = (...values) => {
  const known = values.filter((v) => typeof v === 'number' && Number.isFinite(v))
  return known.length ? Math.max(...known) : null
}
const isRecordObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/** Write a file whole: a temp file beside it, then a rename over it. A crash leaves the old or the new, never half. */
export function writeWhole(fs, path, text, opts) {
  const tmp = `${path}.tmp`
  fs.writeFile(tmp, text, opts)
  fs.rename(tmp, path)
}

/** The file's text, or why there is none: missing (no file) or unreadable (there, but it reads as nothing). */
export function readRaw(fs, path) {
  try {
    const raw = fs.readFile(path)
    // The real fs reads ANY error as null (lib/watcher-bundle.mjs nodeFs): a file that is there but
    // reads as null is unreadable, never "missing", or a locked record would read as "never pressed".
    if (raw == null) return { raw: null, unreadable: fs.exists?.(path) === true }
    return { raw, unreadable: false }
  } catch {
    return { raw: null, unreadable: true }
  }
}

/**
 * The watcher's record of every Enter, as it is on disk:
 *   ok          a record
 *   missing     no file: never written, or gone (the agent's copy then holds the hour)
 *   lost        a file that is not a record (torn, empty, the wrong shape): set aside, the hour held
 *   unreadable  a file that is there but cannot be read (on Windows often a short lock): the key is
 *               held while it lasts, and the file is left as it is
 */
function readWatch(home, fs) {
  const { raw, unreadable } = readRaw(fs, limitWatchPath(home))
  if (unreadable) return { state: 'unreadable', file: null }
  if (raw == null) return { state: 'missing', file: { schemaVersion: WATCH_SCHEMA_VERSION, agents: {} } }
  try {
    const parsed = JSON.parse(raw)
    if (isRecordObject(parsed) && isRecordObject(parsed.agents)) return { state: 'ok', file: parsed }
  } catch {
    // not a record
  }
  return { state: 'lost', file: null }
}

/** The agent's copy: { lastEnterAt } after an Enter, { lostAt } after an unreadable copy was set aside. */
function readEnterCopy(row, fs) {
  const { raw, unreadable } = readRaw(fs, limitEnterPath(row))
  if (unreadable) return { state: 'unreadable', heldSinceMs: null }
  if (raw == null) return { state: 'missing', heldSinceMs: null }
  try {
    const parsed = JSON.parse(raw)
    const heldSinceMs = isRecordObject(parsed) ? latest(isoMs(parsed.lastEnterAt), isoMs(parsed.lostAt)) : null
    if (heldSinceMs !== null) return { state: 'ok', heldSinceMs, lastEnterAtMs: isoMs(parsed.lastEnterAt) }
  } catch {
    // not a record
  }
  return { state: 'lost', heldSinceMs: null }
}

/** Never paper over a record that cannot be read with one agent's: only a record or no file is written. */
function writeWatchRecord(home, fs, id, record) {
  const watch = readWatch(home, fs)
  if (watch.state !== 'ok' && watch.state !== 'missing') return false
  const file = { ...watch.file, schemaVersion: WATCH_SCHEMA_VERSION, agents: { ...watch.file.agents, [id]: record } }
  fs.mkdir?.(watcherHome(home))
  // It holds the account token: this user's only.
  writeWhole(fs, limitWatchPath(home), `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })
  return true
}

/**
 * A record that cannot be read may have held an Enter from a minute ago. Keep the bad copy aside for a
 * person (<file>.lost), start the file over, and count the moment the loss was seen as an Enter: no
 * key for the next hour (on every agent, when it is the watcher's file), then the gate works again.
 */
function setLostRecordsAside(ctx, row, seen) {
  const { home, fs, now, log } = ctx
  const lostAt = iso(now())
  const aside = (path, fresh) => {
    // Copy, then write the fresh file over the bad one. A failed write leaves the bad file in place,
    // still holding the key; a failed copy loses only the copy, and the fresh file's lostAt holds it.
    let kept = true
    try {
      fs.copyFile(path, `${path}.lost`)
    } catch {
      kept = false
    }
    writeWhole(fs, path, `${JSON.stringify(fresh, null, 2)}\n`, path === limitWatchPath(home) ? { mode: 0o600 } : undefined)
    log?.(`limit-watch ${row.assistantId}: the Enter record ${path} could not be read; ${kept ? `kept as ${path}.lost` : 'no copy could be kept'}, no Enter for an hour`)
  }
  if (seen.watchState === 'lost') {
    fs.mkdir?.(watcherHome(home))
    aside(limitWatchPath(home), { schemaVersion: WATCH_SCHEMA_VERSION, lostAt, agents: {} })
  }
  if (seen.copyState === 'lost') aside(limitEnterPath(row), { schemaVersion: ENTER_SCHEMA_VERSION, lostAt })
}

/**
 * Spend the Enter on disk BEFORE the key, in both records, each written whole and read back. False
 * when either did not land as written: then no key.
 */
function spendEnter(ctx, row, record) {
  const { home, fs } = ctx
  const id = row.assistantId
  try {
    if (!writeWatchRecord(home, fs, id, record)) return false
    writeWhole(fs, limitEnterPath(row), `${JSON.stringify({ schemaVersion: ENTER_SCHEMA_VERSION, lastEnterAt: record.lastEnterAt })}\n`)
  } catch {
    return false
  }
  const watch = readWatch(home, fs)
  const copy = readEnterCopy(row, fs)
  return watch.state === 'ok' && watch.file.agents[id]?.lastEnterAt === record.lastEnterAt && copy.state === 'ok' && copy.lastEnterAtMs === isoMs(record.lastEnterAt)
}

/**
 * No key went out after all: that Enter is taken back from both records. `before`: the watch record without it, `copy`: what the
 * agent's own copy held (readRaw). False where one of the two could not be written: it then holds the key for its hour.
 */
function takeEnterBack(ctx, row, before, copy) {
  const { home, fs } = ctx
  const path = limitEnterPath(row)
  const done = [
    () => writeWatchRecord(home, fs, row.assistantId, before) === true,
    () => (copy === null ? fs.rm(path) : writeWhole(fs, path, copy)) !== false,
  ].map((write) => {
    try {
      return write()
    } catch {
      return false
    }
  })
  return done.every(Boolean)
}

/**
 * Windows: the console the helper attaches to must be the hoai launcher's, and that is PROVEN, never
 * assumed. The row's launcherLive, never a record the agent's daemon declares for itself (its pid is
 * the daemon, whose console is not the agent's), a start stamp in the record, and the process table
 * read NOW for that one pid (the row may be minutes old): an entry must be there, dated, started no
 * later than the stamp, and, when its command line is readable, running hoai-core.mjs
 * (isSupervisorWriter). An unreadable table proves nothing here, as in lib/agent-windows.mjs. Reads
 * process identity only; lib/limit-keys.mjs, which presses, is unchanged. `command`: the launcher's
 * command line from that read, null when it cannot be read.
 */
export function provenConsole(row, ctx, keyPath) {
  if (!keyPath.ok || keyPath.kind !== 'console') return keyPath
  const refuse = { ok: false, reason: 'no_console' }
  if (row.launcherLive !== true) return refuse
  const record = parseSupervisorRecord(ctx.fs.readFile(joinDir(row.stateDir, SUPERVISOR_FILE_NAME)))
  if (!record || record.declaredLauncher || record.pid !== keyPath.consolePid || record.startedAtMs === null) return refuse
  const table = readLauncherProcesses({ platform: ctx.platform, pids: [record.pid], execSync: ctx.execSync ?? defaultExecSync, now: ctx.now() })
  const proc = table.get(record.pid) ?? null
  if (!proc || proc.startedAtMs === null || !isSupervisorWriter(record, proc)) return refuse
  return { ...keyPath, command: proc.command ?? null }
}

/**
 * The agent's signed in account, read the way it launched: its recipe's CLAUDE_CONFIG_DIR exactly (none
 * when it had none), never this process's keys. `ctx.readAccount` is the test seam. Never throws.
 * @returns {{ ok: true, token: string } | { ok: false, why: string }}
 */
function readAgentAccount(row, ctx) {
  try {
    // No reader, no read: nothing is pressed on it (the reset still counts).
    if (typeof ctx.readAccount !== 'function') return { ok: false, why: 'no_reader' }
    const read = ctx.readAccount(accountInput(row, ctx))
    return read?.ok === true && typeof read.token === 'string' ? read : { ok: false, why: read?.why ?? 'failed' }
  } catch {
    return { ok: false, why: 'failed' }
  }
}

/** The same folder the transcript is read from (observeLimit): the recipe's, else the watcher's env. */
function accountInput(row, ctx) {
  return { env: ctx.env ?? {}, home: ctx.home, configDir: agentAccountDir(row.recipe?.claudeConfigDir, ctx.env), platform: ctx.platform }
}

/** For the owner's words where no other login is there: has this agent a Claude folder, so a login, of its own (freeLimitResult)? */
const ownLoginOf = (row, ctx) => {
  const folder = String(row.recipe?.claudeConfigDir ?? '').trim()
  // As the status reader tells folders apart: a slash at the end, or on Windows another case, is the same folder.
  const keyOf = (configDir) => statusInput({ home: ctx.home, configDir, platform: ctx.platform }).key
  return folder && keyOf(folder) !== keyOf(claudeConfigDir({ env: ctx.env, home: ctx.home })) ? { ownLogin: true } : {}
}

/** The last read of this login that answered before the limit (the reader's log), or null. Never throws. */
function accountBeforeLimit(row, ctx, limitAtMs) {
  try {
    const read = ctx.readAccount?.before?.(accountInput(row, ctx), limitAtMs)
    return read && Number.isFinite(read.readAt) && read.readAt < limitAtMs ? read : null
  } catch {
    return null
  }
}

/** The first answered read of this login started since the limit and inside its window, from the
 *  reader's log: a read started on one look is collected on any later one, however far apart the looks
 *  are. A reader with no log: its answer now, if that read started inside the window. Never throws. */
function firstAccountSince(row, ctx, limitAtMs, now) {
  const inWindow = (readAt) => Number.isFinite(readAt) && readAt >= limitAtMs && readAt - limitAtMs <= LIMIT_ACCOUNT_FRESH_MS
  try {
    if (typeof ctx.readAccount?.after !== 'function') return now.ok && inWindow(now.readAt) ? { readAt: now.readAt, account: now.token } : null
    const read = ctx.readAccount.after(accountInput(row, ctx), limitAtMs)
    return read && inWindow(read.readAt) ? read : null
  } catch {
    return null
  }
}

/** An agent with no limit keeps a read of its login, so its next limit has one from before it. */
function keepAccountRead(row, ctx) {
  learnLogin(row, ctx)
  try {
    ctx.readAccount?.keepFresh?.(accountInput(row, ctx))
    learnAccountId(row, ctx, accountBeforeLimit(row, ctx, ctx.now())?.account)
  } catch {
    // The next look tries again; with no read only the reset counts.
  }
}

/** The account, only from a read STARTED since this limit began. An older one (the shared reader keeps
 *  a read for a minute) may name a seat this folder has left, so it counts for nothing, either way. */
function readAccountSince(row, ctx, limitAtMs) {
  const read = readAgentAccount(row, ctx)
  return read.ok && !(Number.isFinite(read.readAt) && read.readAt >= limitAtMs) ? { ok: false, why: 'before_limit' } : read
}

/**
 * The watch record's own one way name of a login the agent's daemon named (lib/limit-wake-record.mjs): never the
 * daemon's name itself. Null for no login.
 */
const stopLoginName = (login) => (typeof login === 'string' ? `stop:${createHash('sha256').update(`limit-watch:${login}`).digest('hex').slice(0, 32)}` : null)

/** Is another login than `enterAccount` signed in, by this answer of the Helper's reader? `why`: why not. */
function loginReadSince(enterAccount, read) {
  return accountChanged(enterAccount, read.ok ? read.token : null)
    ? { changed: true }
    : { changed: false, why: !read.ok ? read.why : read.token === enterAccount ? 'the_same_login' : 'not_comparable' }
}

/**
 * What the Helper's reader says to a restart on the daemon's word, where it has a say (daemonLoginSince): only
 * against one. Signed out, no answer yet, or the very login the Helper kept for that stop. Its failed read is no
 * news: it failed at the Enter too.
 */
function readerSince(enterAccount, read) {
  if (!read.ok) return read.why === 'failed' || read.why === 'no_reader' ? { changed: true } : { changed: false, why: read.why }
  return loginReadSince(enterAccount, read)
}

/**
 * On the agent daemon's word: is another login signed in now than at that stop? The account file says so, as it
 * did when the daemon's word was taken (daemonStopLogin): a file is read as it is now, so this answer is never an
 * old one. A file that names no login (signed out) is a no, one that cannot be read now (held, half written) is a no with
 * a reason of its own, since it does not say that nobody is signed in, and so is the login the daemon named.
 * That record may be from before a sign in, so two more things hold:
 *   - the daemon's name is no veto where the request refused at that stop rules it out. That request names the
 *     person it ran on (refusedOnAnotherLogin), and a record from before a sign in names the person from before:
 *     signed in again, that login is free. A request that is gone, carries no account, or names this person (it
 *     cannot say which organization) rules nothing out. The login the account file proved to be the refused one
 *     (refusalsNow) comes in the place of the daemon's name;
 *   - where the Helper kept a login of its own for that stop too (`enterAccount`: its read was silent at that look, so
 *     the daemon's word was taken with nothing to weigh it against) and the account file names that one: a no, with no
 *     read needed. The session still stands on the login the Helper wrote down, but for a note that is wrong (noteIsWrong).
 * `ask`: then the Helper's reader has a say, only against a restart (readerSince). Where the Helper kept no login it
 * has none to hold against the daemon's word, and its reader is not asked: a Claude Code too old for a safe status
 * read answers "signed out" at every look (lib/helper-account-watcher.mjs signedIn), on a computer where the Helper
 * never knows a login and the daemon's word is all there is.
 * @returns {{ changed: boolean, why?: string, ask?: undefined } | { ask: true }}
 */
function daemonLoginSince(row, ctx, { enterLogin, enterAccount, enterLimitAtMs, ...asked }) {
  if (enterLogin === null) return { changed: false, why: 'stop_login_not_kept' }
  const file = accountFileOf(row, ctx)
  const refusals = listFor(row, ctx, asked)
  if (file.unreadable || !readsWhole(file.raw) || refusals === null) return { changed: false, why: unreadWhy(row, ctx) }
  const isNow = namesLoginNow(file.raw, loginAt(refusals, enterLimitAtMs) ?? enterLogin)
  if (isNow === null) return { changed: false, why: 'no_login_in_account_file' }
  const own = enterAccount !== null && accountFileIs(row, ctx, enterAccount) && !noteIsWrong(row, ctx, { ...asked, refusals, account: enterAccount, login: enterLogin, stopAtMs: enterLimitAtMs })
  if (own || (isNow && !(enterLimitAtMs !== null && refusedOnAnotherLogin({ accountFile: file.raw, refusals, limitAtMs: enterLimitAtMs })))) return { changed: false, why: 'the_same_login' }
  return enterAccount === null ? { changed: true } : { ask: true }
}

/** Is this account file whole? None at all is: then nobody is signed in. Claude Code writes it again in place, so a look may
 *  catch it empty or cut off. */
function readsWhole(raw) {
  if (raw === null) return true
  try {
    JSON.parse(raw)
    return true
  } catch {
    return false
  }
}

/**
 * Is the login this watcher wrote down for the stop at `stopAtMs` (`account`) the wrong one, though it is signed in now? The
 * owner was on another login for only a moment around that stop, and the reads before and after it both named this one. Two
 * things must say so: the refused request names another person, and another record of the stop another login, be it what the
 * account file proved (refusalsNow) or the daemon's word (`login`, a name of this record's own). The request alone would undo
 * every stop at once if its stamp were ever made another way, and either record alone may be from before a sign in. Never throws.
 */
function noteIsWrong(row, ctx, { account, login, stopAtMs, ...asked }) {
  if (typeof account !== 'string' || stopAtMs === null) return false
  try {
    const accountFile = accountFileOf(row, ctx).raw
    if (accountFileNames(accountFile, account) !== true) return false
    const refusals = listFor(row, ctx, asked)
    return refusals !== null && namesLoginNow(accountFile, loginAt(refusals, stopAtMs) ?? login) === false && refusedOnAnotherLogin({ accountFile, refusals, limitAtMs: stopAtMs })
  } catch {
    return false
  }
}
/** "The same login as at the stop", by a note of that stop that is wrong (noteIsWrong), is a change of login after all. */
const unlessNoteWrong = (row, ctx, said, asked) => (said?.why === 'the_same_login' && noteIsWrong(row, ctx, asked) ? { changed: true } : said)

/** Is another login than at the stop of the last Enter signed in, as a look has it at once: with the reader's last read that
 *  answered? By what that Enter was pressed on (observeLimit's enterProof, kept with it). Null: the record does not say. */
function loginSeenSince(row, ctx, { account, login, stopAtMs, ...asked }, limitAtMs) {
  const read = () => readAccountSince(row, ctx, limitAtMs)
  if (asked.record.lastEnterOwnRead === true) return account === null ? null : loginReadSince(account, read())
  if (asked.record.lastEnterOwnRead !== false) return null
  const said = daemonLoginSince(row, ctx, { ...asked, enterLogin: typeof login === 'string' ? login : null, enterAccount: account, enterLimitAtMs: stopAtMs })
  return said.ask ? readerSince(account, read()) : said
}

/** A read that has not answered yet says nothing either way (loginNow). */
const NO_ANSWER_YET = ['pending', 'before_limit']

/**
 * Asked right before a restart on the login proof is begun: is another login than at the stop signed in at this very
 * moment? What a look saw may rest on the reader's last read that answered while a newer one runs
 * (lib/claude-account-id.mjs peek): with a look a minute that is the look before's, and with looks further apart the
 * reader has none ready at all. The owner may have gone back to the limited login, or signed out, since. So a read
 * begun at `sinceMs` or later is awaited (`fresh`): at this look for a restart that was held or put off, and now for
 * the restart right after an Enter, whose answer was waited for up to two minutes, with other parts of the Helper
 * reading the login meanwhile. `proof` is what the restart rests on, observeLimit's enterProof or the same as an Enter
 * kept it:
 *   the Helper's own reads  its reader, against the login it knows for the stop;
 *   the daemon's word       the account file as it is now (daemonLoginSince), and that read where the reader has a say.
 * Whatever they say, a stop that was on the very login signed in now is a no, and so is a refusal of that login since
 * (backOnStopLogin). And "the same login" by a note that is wrong is none (noteIsWrong).
 * Null: nothing more to say than the look saw. A reader with no such call answers a look at once.
 */
async function loginNow(row, ctx, asked) {
  const said = unlessNoteWrong(row, ctx, await loginSaid(row, ctx, asked), { ...asked.proof, stopAtMs: asked.enterLimitAtMs, transcriptPath: asked.transcriptPath, record: asked.record })
  if (said?.changed === false) return said
  return limitedLogin(row, ctx, { ...asked.proof, stopAtMs: asked.enterLimitAtMs, transcriptPath: asked.transcriptPath, record: asked.record }) ?? said
}

/** What the proof itself says (loginNow). */
async function loginSaid(row, ctx, { proof, sinceMs, enterLimitAtMs, transcriptPath, record }) {
  const fresh = ctx.readAccount?.fresh
  const read = async () => {
    try {
      const answer = await fresh(accountInput(row, ctx), sinceMs)
      return answer?.ok === true && typeof answer.token === 'string' ? answer : { ok: false, why: answer?.why ?? 'failed' }
    } catch {
      return { ok: false, why: 'failed' }
    }
  }
  if (proof.ownRead === true) return typeof proof.account === 'string' && typeof fresh === 'function' ? loginReadSince(proof.account, await read()) : null
  if (proof.ownRead !== false) return null
  const enterAccount = typeof proof.account === 'string' ? proof.account : null
  const said = daemonLoginSince(row, ctx, { enterLogin: typeof proof.login === 'string' ? proof.login : null, enterAccount, enterLimitAtMs, transcriptPath, record })
  if (!said.ask) return said
  return typeof fresh === 'function' ? readerSince(enterAccount, await read()) : null
}

/**
 * Is the login signed in now at its limit? The stop at `stopAtMs` was on that very login (lib/claude-account-id.mjs
 * stopOnLoginNow), or another refusal of that login still counts (refusedToo): its owner started the agent by hand on it after a
 * restart that failed, the Enter was answered on it, or it was refused before that stop. `account` is the login
 * this watcher knows for it and `login` the daemon's, by a name of this record's own (observeLimit's enterProof, or the same as
 * an Enter kept it). `record`: the watch record, for the list of refusals (refusalsNow).
 * Only for a proof that is one of the two: a record from before these were kept says nothing.
 * Null: the account file or the transcript cannot be read just now (held, caught half written), which is no answer. Nothing
 * goes out on a change of login at that look, and the next one asks again. Never throws.
 */
function backOnStopLogin(row, ctx, { ownRead, ...asked }) {
  if (typeof ownRead !== 'boolean' || asked.stopAtMs === null) return false
  try {
    const stop = whoIsRefused(row, ctx, asked)
    if (stop === null) return null
    return stopOnLoginNow({ ...stop, refusedIsNow: namesLoginNow(stop.accountFile, loginAt(stop.refusals, stop.stopAtMs)) }) || refusedToo(stop)
  } catch {
    return null
  }
}
/**
 * The same for the login a kept Enter was pressed on (`asked`: its proof), as an answer (loginNow), or null: nothing against it.
 * A record from before 0.92.89 says that this Enter was pressed on a login change, but not which login was at its limit: the only one on it
 * is the one in use after that. So it is a yes only where the request refused at that stop names a person, and another one is signed in now.
 * Nothing else tells: the daemon's record may be of a later refusal, or of the login in use then, and the login read right after that
 * Enter may be the one its owner went back to. Nobody signed in, or nobody named: nothing is restarted, for it may be on the login at its limit.
 */
function limitedLogin(row, ctx, asked) {
  if (typeof asked.ownRead === 'boolean') return loginAnswer(row, ctx, backOnStopLogin(row, ctx, asked))
  const no = (why) => ({ changed: false, why })
  const stop = whoIsRefused(row, ctx, { ...asked, account: null, login: null })
  if (stop === null) return no(unreadWhy(row, ctx))
  if (accountIdIn(stop.accountFile) === null) return no('no_login_in_account_file')
  if (refusedToo(stop)) return no('the_same_login')
  return refusedOnAnotherLogin({ ...stop, limitAtMs: asked.stopAtMs }) ? null : no('stop_login_not_kept')
}
/** What the files say now, as lib/claude-account-id.mjs asks for it. Null: one of them cannot be read just now. */
function whoIsRefused(row, ctx, { account, login, stopAtMs, ...asked }) {
  const { raw: accountFile, unreadable } = accountFileOf(row, ctx)
  const refusals = listFor(row, ctx, asked)
  if (unreadable || !readsWhole(accountFile) || refusals === null) return null
  return { accountFile, refusals, stopAtMs, ...stopKnown(accountFile, refusals, { account, login, stopAtMs }), ids: ctx.readAccount?.ids ?? null, now: ctx.now(), loginName: refusedLoginName(loginTokenOf(accountFile)) }
}
/**
 * The reset of the stop has passed. Is the login signed in now refused all the same, by another refusal of its own? Its owner may
 * have signed in to one that is at its limit for longer. `untilMs`: until when, null while the files cannot be read, which is no
 * answer: the next look asks again. `why`: as loginNow says it. Null: it is not refused, and that reset counts. Never throws.
 * Its owner is told it as a fact, with the time (`resetsAtMs`), only where the file proved that refusal for this very login and
 * Claude gave it a reset. A request names no more than the person, and an end that was worked out may be too late.
 * Files that cannot be read for long (REFUSALS_UNREAD_MS and more than UNREAD_LOOKS looks in a row, unreadOf) do not hold the agent
 * for ever: then only what is known counts. That is the list on the record where the history cannot be read, and where nobody can say
 * who is signed in, what the last look that could says of that login (knownRefused): refused for longer, it is held until then.
 * The same where the file names nobody any more: signed out is no free login. Its Enter is one an hour, as ever.
 * @returns {{ untilMs: number | null, resetsAtMs?: number | null, why: string } | null}
 */
function refusedPastReset(row, ctx, limitAtMs, asked) {
  try {
    // It is the reset of this very refusal, and of no earlier one: after a restart that failed the stop's own may count for longer.
    const about = { ...asked, login: null, stopAtMs: limitAtMs }
    const unread = unreadOf(asked.record, limitAtMs)
    const long = unread !== null && unread.looks >= UNREAD_LOOKS && ctx.now() - unread.sinceMs >= REFUSALS_UNREAD_MS
    const knownMs = knownRefused(asked.record, ctx.now())
    const stop = whoIsRefused(row, ctx, about) ?? (long ? whoIsRefused(row, ctx, { ...about, refusals: refusalsOf(asked.record) }) : null)
    if (stop === null && long) return knownMs !== null ? { untilMs: knownMs, resetsAtMs: null, why: 'maybe_its_own_limit' } : null
    if (knownMs !== null && stop !== null && accountIdIn(stop.accountFile) === null) return { untilMs: null, why: 'no_login_in_account_file' }
    if (stop !== null) {
      const by = refusedBy(stop)
      if (by === null) return null
      const sure = by.login !== null && by.login === stop.loginName && by.resetsAtMs !== null
      return { untilMs: by.untilMs, resetsAtMs: sure ? by.resetsAtMs : null, why: sure ? 'its_own_limit' : 'maybe_its_own_limit' }
    }
  } catch {
    // Caught half written.
  }
  return { untilMs: null, why: unreadWhy(row, ctx) }
}
/** Until when the login is refused that was signed in at the last look that could say so (holdStop writes it down), or null: it is not,
 *  or that is over. */
function knownRefused(record, nowMs) {
  const untilMs = isoMs(record?.signedInRefusedUntil)
  return untilMs !== null && nowMs - untilMs < RESET_GRACE_MS ? untilMs : null
}
/** Is nobody signed in any more? That is no other login: by it nothing goes out. A file that names nobody says so only where it did name
 *  somebody: a login known to be refused, or the one it proved for a refusal. On some computers it never does. */
function signedOut(row, ctx, record, refusals) {
  if (knownRefused(record, ctx.now()) === null && !refusals?.some((one) => one.login !== null)) return false
  const { raw, unreadable } = accountFileOf(row, ctx)
  return !unreadable && readsWhole(raw) && accountIdIn(raw) === null
}
/** Until when the login signed in now is refused by another refusal than the one at `limitAtMs` (null: by any), before its reset or
 *  after it. Null: it is not. Undefined: nobody can say so now, for a file cannot be read or names nobody. Never throws. */
function refusedElseUntil(row, ctx, limitAtMs, asked) {
  try {
    const stop = whoIsRefused(row, ctx, { ...asked, login: null, stopAtMs: limitAtMs })
    return stop === null || accountIdIn(stop.accountFile) === null ? undefined : (refusedBy(stop)?.untilMs ?? null)
  } catch {
    return undefined
  }
}
/** So long nothing goes out at a reset while the account file or the history cannot be read (refusedPastReset). */
const REFUSALS_UNREAD_MS = 10 * 60_000
/** And not before this many looks could not: two that each caught the file half written, with a computer asleep in between, are no
 *  ten minutes. Looks and not the time between them: its owner's Fix may be all that looks, every ten minutes or once an hour. */
const UNREAD_LOOKS = 2
/** So long after an answer the agent counts as at work, for what is known of the login signed in (elseUntilMs). */
const JUST_WORKED_MS = 10 * 60_000
/** Since when, and at how many looks in a row, they could not be read for this stop past its reset (holdStop). Null: the last look could. */
function unreadOf(record, limitAtMs) {
  const held = heldAt(record, limitAtMs)
  const sinceMs = isoMs(held?.unread)
  return sinceMs === null ? null : { sinceMs, looks: Number.isInteger(held.unreadLooks) ? held.unreadLooks : 0 }
}
/** Which of the two cannot be read just now, the account file or this agent's history. */
const unreadWhy = (row, ctx) => (signedInNow(row, ctx).known ? 'history_unreadable' : 'account_file_unreadable')
/** That answer as one on the login (loginNow): no other login is there, or nobody can say so now. Null: nothing against it. */
const loginAnswer = (row, ctx, back) => (back === false ? null : { changed: false, why: back ? 'the_same_login' : unreadWhy(row, ctx) })

/** The stop the last Enter was pressed for. After a restart that failed that is an earlier refusal than the one on the screen then. */
const enterStopAt = (record) => record?.lastEnterStopAt ?? record?.limitAt
/** That Enter as connectorBooted asks for it: when it went out, and which Claude the agent's daemon belonged to then. */
const enterOf = (record) => ({ at: record?.lastEnterAt, claudePid: record?.lastEnterClaudePid, refused: record?.refusedClaude })
/**
 * The daemon's word for the stop may be of the login that signed in a moment after it, the other organization of the person refused
 * (`signedInCloseTo`). Then the login this Enter goes out on may be the one at its limit: kept with the Enter.
 */
function stopInDoubt(row, ctx, seen, record) {
  const close = record.signedInCloseTo
  const { raw } = accountFileOf(row, ctx)
  if (close?.at !== seen.stop.at || close.login !== seen.enterProof.login || !readsWhole(raw)) return {}
  return ranOn(refusalAt(seen.refusals, isoMs(seen.stop.at)), accountIdIn(raw)) ? { lastEnterUnsure: stopLoginName(loginTokenOf(raw)) } : {}
}
/** That Enter was refused (at `atMs`), and the request names the person of the stop: the login it went out on is the one at its limit for all that is
 *  known, and takes the place of the daemon's word. The agent waits while it is signed in, and any other login frees it. `false`: it was so. */
function withStopLogin(record, refusals, atMs) {
  const login = record?.lastEnterUnsure
  if (typeof login !== 'string' || refusals === null || !(atMs >= isoMs(record.lastEnterAt)) || samePerson(refusalAt(refusals, isoMs(enterStopAt(record))), refusalAt(refusals, atMs)) !== true) return record
  return { ...record, lastEnterLogin: login, lastEnterUnsure: false }
}
/** What the first look that saw the refusal at `atMs`, after an Enter, knew of its session: when that was, and which Claude process the agent
 *  belonged to. One that it belongs to later was not the one refused, and a connector that starts later says nothing of that refusal
 *  (startedSince). `started`: somebody had started a session since that Enter. That stays so, whatever starts once more after it. */
function refusedClaudeOf(row, ctx, record, refusals, atMs) {
  if (!record.lastEnterHow || record.refusedClaude?.limitAt === iso(atMs)) return {}
  const started = startedSince(row, ctx, enterOf(record), { refusals, limitAtMs: atMs, stopAtMs: isoMs(enterStopAt(record)) })
  return { refusedClaude: { limitAt: iso(atMs), seenAt: iso(ctx.now()), claudePid: agentStateNow(row, ctx, ctx.now())?.claudePid ?? null, ...(started ? { started } : {}) } }
}

/** A transcript that is read as a whole is held in parts of this size: it has no upper limit. */
const TRANSCRIPT_PART_BYTES = 8 * 1024 * 1024
/** Every refusal in this whole transcript (lib/limit-refusals.mjs refusalReader). Null: some of it cannot be read now. */
function refusalsInAll(fs, path) {
  const reader = refusalReader()
  return readAllOf(fs, path, reader.read) ? reader.found() : null
}
/** Hands over all lines of this transcript, one part after another, however long it is. False: some part of it cannot be read. */
function readAllOf(fs, path, read) {
  if (typeof fs.readLinesFrom !== 'function') {
    const all = readTail(fs, path, Number.POSITIVE_INFINITY)
    if (all !== null) read(all)
    return all !== null
  }
  for (let from = 0; from !== null; ) {
    const part = fs.readLinesFrom(path, from, TRANSCRIPT_PART_BYTES)
    if (part === null) return false
    read(part.text)
    from = part.next
  }
  return true
}
/** The longest time this session went on answering after `sinceMs`: from one answer to the last one before the next refusal.
 *  One answer alone is no time. Null: the transcript cannot be read as a whole. */
function longestAtWork(fs, path, sinceMs) {
  let firstMs = null
  let longest = 0
  const readLine = (line) => {
    if (!line.includes('"assistant"')) return
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      return
    }
    const atMs = isoMs(entry?.timestamp)
    if (entry?.type !== 'assistant' || atMs === null || atMs <= sinceMs) return
    if (entry.error === 'rate_limit') firstMs = null
    else if (entry.isApiErrorMessage !== true && entry.isSidechain !== true && entry.message?.model !== '<synthetic>') {
      firstMs ??= atMs
      longest = Math.max(longest, atMs - firstMs)
    }
  }
  return readAllOf(fs, path, (lines) => lines.split('\n').forEach(readLine)) ? longest : null
}
/** The refusals this record still asks about by their time: the stop of the last Enter, the refusals around it, the one a login proof is
 *  written off from, the stop of a restart that failed, the refusals that one and those for other stops were made for, those whose
 *  guess they go by, and the limit whose login was written down. */
const stopsOf = (record) =>
  [record?.lastEnterStopAt, record?.limitAt, record?.lastEnterRefusedAt, record?.loginProofOff?.since, record?.limitRestart?.stop?.at, ...triesOnRecord(record).flatMap((made) => [made.limitAt, made.first, made.guess]), record?.limitAccount?.limitAt].map(isoMs).filter((atMs) => atMs !== null)

/** The refusal the last try of a restart was made for, and until when its login was refused at that try, by that one or by a longer one. */
const triedFor = (made) => (isoMs(made?.limitAt) === null ? null : { atMs: isoMs(made.limitAt), untilMs: isoMs(made.refusedUntil) ?? 0 })

/**
 * Whom Claude refused in this agent's sessions, and until when (lib/limit-refusals.mjs): what the record holds, with what the
 * transcript shows now. EVERY question about a refused login is asked of this one list, so none of them depends on how far the
 * transcript reaches back, or on a read of it that fails. Written down at each look (noteRefusals).
 * `transcript`: its usual end. A refusal in it that is not known yet, with the last known one out of it, means that more was
 * written since the last look than that end holds (the Helper was off, or this is its first look): another login may have been
 * refused in between. So all of it is read then, once, however long it is. `calm`: no limit now. Then nothing new is learned, and only an
 * answer ends what is known.
 * While the refused login is still signed in, the account file alone may prove which login it was (refusedOnLoginNow), with
 * no status read and against a daemon's record from before the sign in. Once somebody else signs in that proof is gone from
 * the file, so it is part of the list: for the last refusal, at the first look that has it. Not where that refusal is the old
 * session's still (oldSessionStill).
 * Null: the transcript, or some part of it, cannot be read now. Nobody can say who was refused, so nothing goes out on a
 * change of login, and the next look asks again. Throws nothing.
 * @returns {import('./limit-refusals.mjs').Refusal[] | null}
 */
function refusalsNow(row, ctx, asked) {
  return refusalsAndResets(row, ctx, asked)?.refusals ?? null
}
/** The same with the resets that Claude gave since the record went by a guess (`resets`: lib/limit-refusals.mjs resetsSince), for withResets. */
function refusalsAndResets(row, ctx, { transcriptPath, record, transcript = transcriptPath ? readTail(ctx.fs, transcriptPath) : null, calm = false }) {
  if (transcript === null) return null
  const kept = refusalsOf(record)
  const isKept = (one) => kept.some(({ atMs }) => atMs === one.atMs)
  let seen = refusalsIn(transcript)
  if (calm) {
    seen = { ...seen, refusals: seen.refusals.filter(isKept) }
  } else if (seen.refusals.length > 0 && !isKept(seen.refusals.at(-1)) && !(kept.length > 0 && transcript.includes(iso(kept.at(-1).atMs)))) {
    const size = ctx.fs.size?.(transcriptPath)
    if (!(typeof size === 'number' && size <= TRANSCRIPT_TAIL_BYTES)) seen = refusalsInAll(ctx.fs, transcriptPath)
    if (seen === null) return null
  }
  const { raw: accountFile, unreadable } = accountFileOf(row, ctx)
  const id = unreadable || !readsWhole(accountFile) ? null : accountIdIn(accountFile)
  if (id !== null) learnLogin(row, ctx, accountFile)
  const login = id === null ? null : { id, name: refusedLoginName(loginTokenOf(accountFile)), sinceMs: accountDatedAt(accountFile) }
  const guesses = [...triesOnRecord(record), record?.loginProofOff].map((one) => isoMs(one?.guess)).filter((atMs) => atMs !== null)
  const resets = resetsSince(guesses, { kept, seen, login })
  const refusals = mergeRefusals({ kept, seen, now: ctx.now(), login, current: calm ? null : (seen.refusals.at(-1)?.atMs ?? null), stops: stopsOf(record), tried: triesOnRecord(withResets(record, resets)).map(triedFor).filter((one) => one !== null) })
  const last = refusals.at(-1)
  if (!calm && login !== null && last?.login === null && refusedOnLoginNow({ accountFile, refusals, limitAtMs: last.atMs }) && !oldSessionStill(row, ctx, { accountFile, id, refusals, answers: seen.answers, last, record })) last.login = login.name
  return { refusals, resets }
}
/** The record with those resets in the place of the guess, wherever it went by one: until when the tries of a restart count, and for which
 *  reset, and a login proof is written off. `guess` there: the time of the refusal that end was worked out for, by itself or by a try before it (lastEnd).
 *  Not for a restart that went out: the session it started ended that stop, and with that reset it would use up a later one's (triesFor).
 *  And a login proof is not off for longer than by the guess: a free login is not to wait for a reset that is days later than that.
 *  The very same record where there is none. */
function withResets(record, resets) {
  if (!(resets?.size > 0)) return record
  const dated = (made) => {
    const { guess, ...rest } = made
    const by = restartWasMade(made) ? undefined : resets.get(isoMs(guess))
    return by ? { ...rest, resetsAt: made.resetsAt ?? iso(by.givenMs), refusedUntil: iso(by.throughMs) } : made
  }
  const { guess, ...off } = isRecordObject(record.loginProofOff) ? record.loginProofOff : {}
  const by = resets.get(isoMs(guess))
  const last = isRecordObject(record.limitRestart) ? record.limitRestart : null
  return {
    ...record,
    ...(by ? { loginProofOff: { ...off, until: iso(Math.min(by.givenMs, isoMs(off.until) ?? by.givenMs)) } } : {}),
    ...(last !== null ? { limitRestart: { ...dated(last), ...(last.otherStops ? { otherStops: otherStopsOf(last).map(dated) } : {}) } } : {}),
  }
}
/**
 * The record with the end of a guess moved on, for tries that count for this limit still (triedRefusal): Claude refused once more before that end,
 * and nobody was answered in between (`turnAtMs`: the last answer). It is the same limit for all that is known, and each guess that ran
 * out would have three tries more. A reset that Claude gave since is in the place of the guess already (withResets). Where nothing was refused until that end, the next refusal is a limit of its own.
 */
function withLaterGuess(record, limit, refusals, turnAtMs) {
  if (limit === null || refusals === null || !isRecordObject(record?.limitRestart)) return record
  const later = (made) =>
    isoMs(made.guess) === null || limit.untilMs <= (triedFor(made)?.untilMs ?? Infinity) || (turnAtMs !== null && turnAtMs > isoMs(made.limitAt)) || triedRefusal(made, limit, refusals) === null ? made
    : { ...made, refusedUntil: iso(limit.untilMs), guess: iso(limit.atMs) }
  const [last, ...otherStops] = triesOnRecord(record).map(later)
  return { ...record, limitRestart: { ...last, ...(otherStops.length > 0 ? { otherStops } : {}) } }
}
/** The list a question is asked of: this look's, where it is given, else as it is at this moment. */
const listFor = (row, ctx, asked) => (asked.refusals !== undefined ? asked.refusals : refusalsNow(row, ctx, asked))
/** The login the account file proved for the refusal at `atMs` (refusalsNow), by the list's name of it, or null. */
const loginAt = (refusals, atMs) => (refusals === null || atMs === null ? null : (refusalAt(refusals, atMs)?.login ?? null))

/**
 * After a restart that failed, or an Enter, the old session goes on, on the login of its stop. Is that known to be another login
 * of the person signed in now? Then its next refusal, at the same reset, or after an Enter also where one of the two has none, is that
 * stop still: the request names that person on both, and the account file is dated before it, but it says nothing of the login signed
 * in now.
 * Known by what the account file proved, by this watcher's own reads, or by the daemon's name of the stop's login, kept with that
 * Enter or restart. The daemon's may be from before a sign in: it says nothing where this watcher saw that login as another
 * person's, for that session ran on the person signed in now. Where this watcher never saw it, it counts only if that session had
 * been on this person for a minute by the stop (`settled`): the daemon looks every 30 s, so it had seen that sign in.
 * Not after a restart that went out on the login signed in now, or one whose end nobody saw and after which the agent's connector
 * started before that refusal (connectorBooted): from then on it is a new session that is refused. Nor once that Enter was answered, or
 * that session after the restart that failed: it works on another login by then. An answer before a refusal that is known to be that
 * stop's still (`lastEnterRefusedAt`) says nothing.
 */
function oldSessionStill(row, ctx, { accountFile, id, refusals, answers, last, record }) {
  const made = isRecordObject(record?.limitRestart) ? record.limitRestart : null
  const madeAtMs = isoMs(made?.at) ?? Infinity
  if (last.atMs >= madeAtMs && namesLoginNow(accountFile, made.login) === true && (restartWasMade(made) || connectorBooted(row, ctx, made, last.atMs))) return false
  const answeredSince = (at) => answers.some((one) => one.session === last.session && one.who === last.who && one.atMs > (isoMs(at) ?? Infinity) && one.atMs < last.atMs)
  return [
    { stopAt: record?.lastEnterHow ? enterStopAt(record) : null, since: record?.lastEnterRefusedAt ?? record?.lastEnterAt, account: record?.lastEnterAccount, login: record?.lastEnterLogin, enter: enterOf(record) },
    { stopAt: made?.stop?.at, since: made?.at, account: made?.stop?.account, login: made?.stopOn, enter: null },
  ].some(({ stopAt, since, account, login, enter }) => {
    if (answeredSince(since)) return false
    const stop = refusalAt(refusals, isoMs(stopAt))
    if (stop === null || stop === last || samePerson(stop, last) !== true) return false
    const noReset = enter !== null && (stop.resetsAtMs === null || last.resetsAtMs === null)
    if (!sameResetAs(stop.resetsAtMs, last.resetsAtMs) && !(noReset && !startedSince(row, ctx, enter, { refusals, limitAtMs: last.atMs, stopAtMs: stop.atMs }))) return false
    if (stop.login !== null) return namesLoginNow(accountFile, stop.login) === false
    const read = typeof account === 'string' ? accountFileNames(accountFile, account) : null
    if (read !== null) return read === false && (ctx.readAccount?.ids?.get(account) ?? id) === id
    const whose = ctx.readAccount?.logins?.get(login)
    return namesLoginNow(accountFile, login) === false && (whose === undefined ? stop.settled : whose === id)
  })
}

/** The list of this look (observeLimit) on the disk, where it says more than the record does. Never throws: the next look then. */
function noteRefusals(row, ctx, seen) {
  if (seen.refusals === null || (seen.watchState !== 'ok' && seen.watchState !== 'missing')) return seen
  const { refusals: held, ...rest } = seen.record ?? {}
  const refusals = refusalsForRecord(seen.refusals)
  if (JSON.stringify(refusals) === JSON.stringify(held ?? [])) return seen
  const record = { ...rest, ...(refusals.length > 0 ? { refusals } : {}), ...(seen.limit !== null ? refusedClaudeOf(row, ctx, rest, seen.refusals, seen.limit.atMs) : {}) }
  try {
    return writeWatchRecord(ctx.home, ctx.fs, row.assistantId, record) ? { ...seen, record } : seen
  } catch {
    return seen
  }
}

/** Did the account file prove at an earlier look (refusalsNow) that the refusal at `atMs` was on another login than the one
 *  it names now? */
const refusedLoginLeft = (accountFile, refusals, atMs) => namesLoginNow(accountFile, loginAt(refusals, atMs)) === false

/**
 * What is known of the login of the stop at `stopAtMs`, as lib/claude-account-id.mjs asks for it. What the account file proved at
 * that refusal (refusalsNow) comes before the daemon's word, which may be from before a sign in, and before a note
 * (`account`) that names the login signed in now against it. That it was not this login counts only where the refused request
 * names another person too: between two organizations of one person the proof rests on the file's date alone, and a tool that
 * puts a saved login back leaves an old one there. Throws on a half written file.
 */
function stopKnown(accountFile, refusals, { account, login, stopAtMs }) {
  const proved = namesLoginNow(accountFile, loginAt(refusals, stopAtMs))
  const elsewhere = proved === false && refusedOnAnotherLogin({ accountFile, refusals, limitAtMs: stopAtMs })
  const known = typeof account === 'string' && !(elsewhere && accountFileNames(accountFile, account) === true) ? account : null
  return { account: known, stopIsNow: elsewhere ? false : proved === true || namesLoginNow(accountFile, login) }
}

/** Is this login of a stop, the daemon's (stopLoginName) or a proven one (refusedLoginName), the one this account file names?
 *  Null: one of the two is not known. */
function namesLoginNow(accountFile, login) {
  const now = loginTokenOf(accountFile)
  return typeof login !== 'string' || now === null ? null : login === stopLoginName(now) || login === refusedLoginName(now)
}

/**
 * Is the limit at `limitAtMs` another person's than the stop before it, at `stopAtMs` (lib/claude-account-id.mjs
 * refusedAnotherPerson)? Then it is a limit of its own, however close the two resets are. `account` and `login` as in
 * backOnStopLogin, `refusals`: refusalsNow. Never throws.
 */
function refusedElsewhere(row, ctx, { refusals, limitAtMs, stopAtMs, account, login = null }) {
  if (refusals === null || stopAtMs === null || stopAtMs === limitAtMs) return false
  try {
    const accountFile = accountFileOf(row, ctx).raw
    return refusedAnotherPerson({ refusals, limitAtMs, stopAtMs, accountFile, ...stopKnown(accountFile, refusals, { account, login, stopAtMs }), ids: ctx.readAccount?.ids ?? null })
  } catch {
    return false
  }
}
/**
 * Is a refusal after an Enter another person's than the stop that Enter was for, and than the refusal on the screen then
 * (`screenAtMs`)? The two differ after a restart that failed, once its owner started the agent by hand on another login: that
 * session still speaks for its own, and not for the one signed in now.
 */
function refusedOnThird(row, ctx, { screenAtMs, ...asked }) {
  return refusedElsewhere(row, ctx, asked) && (screenAtMs === null || screenAtMs === asked.stopAtMs || refusedElsewhere(row, ctx, { ...asked, stopAtMs: screenAtMs, account: null, login: null }))
}
/**
 * Is a refusal after an Enter (`limitAtMs`, with `resetsAtMs`) the old session's still, which speaks for the login of the stop (refused with
 * `stopResetsAtMs`)? Then a new session is what helps. It is, at the very same reset, or where the request names another person than the one
 * signed in now, whatever reset Claude gives or does not give. False: a limit of a login that was signed in since. Null, nobody can say: one
 * of the two came with no reset, the request names nobody, or the person signed in now, who may have another organization, and nobody is
 * known to have started a session since that Enter (`enter`). A new session on the login signed in now is what tells.
 */
function oldSessionAfterEnter(row, ctx, { resetsAtMs, stopResetsAtMs, enter, ...asked }) {
  if (refusedOnThird(row, ctx, asked)) return false
  if (sameResetAs(stopResetsAtMs, resetsAtMs)) return true
  try {
    if (asked.refusals !== null && refusedOnAnotherLogin({ accountFile: accountFileOf(row, ctx).raw, ...asked })) return true
  } catch {
    // Caught half written: the login is asked before any restart.
  }
  // Whom the request names says nothing while nobody knows who is signed in now. What this look says is kept (`known`): the next one asks again.
  if (asked.refusals === null || !signedInNow(row, ctx).known) return null
  return (stopResetsAtMs === null || resetsAtMs === null) && !startedSince(row, ctx, enter, asked) ? null : false
}
/** Did somebody start a session since that Enter, and is this refusal its own? By its name, by another Claude process that the agent belonged
 *  to when it was first seen, or by the agent's connector (connectorBooted). That one keeps only its last start, which may hide an earlier one:
 *  so any start up to the look that first saw the refusal counts, also one after it. */
function startedSince(row, ctx, enter, { refusals, limitAtMs, stopAtMs }) {
  if (enter.refused?.started === true) return true
  const [session, before] = [limitAtMs, stopAtMs].map((atMs) => (refusals === null || atMs === null ? null : (refusalAt(refusals, atMs)?.session ?? null)))
  const [claudePid, seenAtMs] = enter.refused?.limitAt === iso(limitAtMs) ? [enter.refused.claudePid, isoMs(enter.refused.seenAt) ?? ctx.now()] : [agentStateNow(row, ctx, ctx.now())?.claudePid, ctx.now()]
  const otherClaude = Number.isInteger(enter.claudePid) && Number.isInteger(claudePid) && claudePid !== enter.claudePid
  return (session !== null && before !== null && session !== before) || otherClaude || connectorBooted(row, ctx, enter, seenAtMs)
}

/**
 * Does this read name the login Claude refused last, another person than the one written down for the stop (`account`)? A
 * look is given the reader's last answer, up to a minute old, so right after a switch back it still names the login that was
 * left. An Enter pressed on that would be for the wrong login. Both persons must be known here (learned at each look while
 * they are signed in): with one account in two organizations the request names the person of both. Which of them was refused
 * the account file may have proved at that refusal (refusalsNow): the read is of the other one then, where that file names
 * the same login as the read now.
 */
function readsRefusedLogin(row, ctx, { refusals, limitAtMs, account, token }) {
  const [atStop, read] = [account, token].map((one) => {
    learnAccountId(row, ctx, one)
    return ctx.readAccount?.ids?.get(one)
  })
  if (!atStop || !read || atStop === read || refusals === null || !refusedOnPerson({ refusals, limitAtMs, id: read })) return false
  return !(accountFileIs(row, ctx, token) && refusedLoginLeft(accountFileOf(row, ctx).raw, refusals, limitAtMs))
}

/** The same question as backOnStopLogin asks it, for the restart itself (restartOnNewLogin `asked`). And
 *  loginNow for a restart of this look: on that look's own proof, by a read begun at it, or after its Enter one begun now.
 *  About the stop that proof is of: after a restart that failed that is an earlier refusal than the last one (observeLimit). */
const askedOf = (seen) => ({ ...seen.enterProof, stopOn: seen.stopOn, signedIn: seen.signedIn, stopAtMs: isoMs(seen.stop.at), transcriptPath: seen.transcriptPath, record: seen.record })
const loginOfLook = (row, ctx, seen, pressedAtMs = null) => () =>
  loginNow(row, ctx, { proof: seen.enterProof, sinceMs: pressedAtMs === null ? seen.atMs : ctx.now(), enterLimitAtMs: isoMs(seen.stop.at), transcriptPath: seen.transcriptPath, record: seen.record })

/**
 * The Claude process of a session that somebody started by hand since the last try of a restart, which did not go out, or null. The agent's daemon
 * names another one than at that try, its connector booted since, the login that try was for is the one signed in still, and nothing was
 * refused after it. That session is as good as the one a restart would bring, whatever its transcript says of the one before. A daemon
 * that says nothing at this look (its file is minutes old after the computer slept) is as at the last look, while that process and its connector live: a number is soon used again.
 */
function startedByHand(row, ctx, record, limit) {
  const made = isRecordObject(record.limitRestart) ? record.limitRestart : null
  if (!made?.login || restartWasMade(made) || !Number.isInteger(made.claudePid) || limit.atMs >= (isoMs(made.at) ?? 0)) return null
  const known = record.restartedSince?.limitAt === iso(limit.atMs) ? record.restartedSince.claudePid : null
  const alive = (pid) => Number.isInteger(pid) && (ctx.pidAlive ?? defaultPidAlive)(pid)
  const claudePid = agentStateNow(row, ctx, ctx.now())?.claudePid ?? (alive(known) && alive(pairingLockOf(row, ctx)?.pid) ? known : null)
  return Number.isInteger(claudePid) && connectorBooted(row, ctx, made, ctx.now()) && refusedLoginName(loginTokenOf(accountFileOf(row, ctx).raw)) === made.login ? claudePid : null
}
/**
 * Was the agent restarted since this refusal, and is its new session up? The refusal is then the session's before:
 * the transcript still ends in it until the new session's first turn, and a key or a restart for it would hit a
 * session that is up (its owner's Restart, an update, the Helper's own). Proof, both on disk: a restart written down
 * after the refusal (the keep-alive record), and a connector that booted at or after that restart and answered
 * since (the live marker; the old session's connector has an earlier boot time). At or after: the time of a
 * restart is taken before anything is stopped, so a connector that was up then booted earlier than that stamp.
 * lib/agent-verify.mjs asks for strictly after; the two differ only for a boot in the very millisecond of the stamp.
 * Answered: a marker written once says nobody did. A connector that finds no marker but a cursor file writes one by
 * itself as it boots (server.ts, lib/boot-hello.ts shouldBackfillLiveMarker: a pairing from before the marker, or a
 * marker that was lost), with that moment as its first and its last time. Every later write is a tool call of the
 * session and keeps the first time (nextLiveMarker), so only a last time other than the first is a reply.
 * Not a restart that is not known to have gone out (restartTimes): its time is written down before the act and stays, so
 * where the act failed, threw or was cut off the old session still stands at its limit, and another claude of that agent may
 * have answered since. The record marks each kind of restart by itself (restartNotSentAt, updateRestartNotSentAt).
 * The times must fit together, restart, start, reply, now, with a first time before the reply: a clock that ran ahead and was
 * set back leaves times that do not, and they would hold the agent down until it is caught up.
 * At the reset the screen has the word (freeLimitFor): a restart may have left the old session in its place, with another
 * claude of that agent answering, and times that ran ahead fit together again once the clock has caught up. A session that is
 * up shows no limit picker, and nothing is pressed on it. Only where no screen can be read does this rule stand after it too.
 * A refusal the new session meets has a later time than that restart, and is looked at like any other.
 */
function restartedSince(row, ctx, limit) {
  try {
    const at = ctx.now()
    const restartedAtMs = latest(...restartTimes(row, ctx, at).map(({ ms, out }) => (out === true ? ms : null)))
    if (restartedAtMs === null || restartedAtMs <= limit.atMs) return false
    const marker = row.liveMarkerPath ? parseLiveMarker(ctx.fs.readFile(row.liveMarkerPath)) : null
    const [firstLiveMs, bootedAtMs, liveAtMs] = [isoMs(marker?.firstLiveAt), isoMs(marker?.bootedAt), isoMs(marker?.lastLiveAt)]
    if (firstLiveMs === null || bootedAtMs === null || liveAtMs === null || firstLiveMs >= liveAtMs) return false
    return restartedAtMs <= bootedAtMs && bootedAtMs <= liveAtMs && restartedAtMs < liveAtMs && liveAtMs <= at
  } catch {
    return false
  }
}

/**
 * The restarts on the agent's keep-alive record, a recovery's and an update's, none later than now. `out`: did it go out?
 *   true   yes
 *   false  no, it is known to have failed: it carries its mark still, and is not being made right now
 *   null   nobody knows: its mark stands and so do the words of a restart that is being made. The Helper is at it, or was cut off
 */
function restartTimes(row, ctx, at) {
  const kept = readKeepAliveRecord(ctx.home, ctx.fs, row.assistantId)
  // From a Helper of before those marks: the record's state still names the failure of the restart stamped last.
  const failed = kept?.state === 'failed' && /^(restart|reinstall)_failed:/.test(String(kept.reason)) ? latest(isoMs(kept.lastRestartAt), isoMs(kept.lastUpdateRestartAt)) : null
  const underWay = RESTART_UNDER_WAY.includes(kept?.reason)
  return [[kept?.lastRestartAt, kept?.restartNotSentAt], [kept?.lastUpdateRestartAt, kept?.updateRestartNotSentAt]].flatMap(([stamp, notSent]) => {
    const ms = isoMs(stamp)
    if (ms === null || ms > at) return []
    return [{ ms, out: ms === failed ? false : ms !== isoMs(notSent) ? true : underWay ? null : false }]
  })
}
/** The keep-alive record's reason while a restart is being made (lib/watcher-keepalive.mjs, lib/watcher-checkup.mjs spendCheckupRestart). */
const RESTART_UNDER_WAY = ['restarting', 'checkup_restarting']

/**
 * What this agent's limit looks like now: the limit record, whether usage is back, the key path,
 * the hour gate. Reads the transcript tail, and the signed in account only while it alone could prove
 * usage back; touches nothing.
 */
export function observeLimit(row, ctx) {
  const { home, env, platform, fs, now } = ctx
  const at = now()
  const configDir = String(row.recipe?.claudeConfigDir ?? '').trim() || claudeConfigDir({ env, home })
  const agentState = row.pluginStateDir ? parseAgentState(fs.readFile(joinDir(row.pluginStateDir, AGENT_STATE_FILE_NAME)), row.assistantId) : null
  const sessionId = agentState?.sessionId || row.sessionId || null
  const transcriptPath = sessionId && row.cwd ? transcriptPathFor({ configDir, cwd: row.cwd, sessionId }) : null
  const watch = readWatch(home, fs)
  const copy = readEnterCopy(row, fs)
  const onDisk = watch.file?.agents?.[row.assistantId] ?? null
  const transcript = transcriptPath ? readTail(fs, transcriptPath) : null
  const tail = transcriptPath ? parseTranscriptTail(transcript, at, heldOf(onDisk)) : null
  const error = tail?.error?.kind === 'rate_limit' ? tail.error : null
  const limit = error ? { atMs: error.atMs, resetsAtMs: error.resetsAtMs ?? null, untilMs: error.untilMs } : null
  // Whom Claude refused, and until when: every question below asks this one list. Null: it cannot be told at this look.
  const found = limit !== null || Array.isArray(onDisk?.refusals) ? refusalsAndResets(row, ctx, { transcriptPath, record: onDisk, transcript, calm: limit === null }) : null
  const refusals = found !== null ? found.refusals : limit !== null || Array.isArray(onDisk?.refusals) ? null : []
  // What the record went by a guess for goes by the reset that Claude gave since, from this look on: noteRefusals writes it down with that refusal.
  const realTurnAtMs = typeof tail?.lastActivityAtMs === 'number' ? tail.lastActivityAtMs : null
  const record = withStopLogin(withLaterGuess(withResets(onDisk, found?.resets), limit, refusals, realTurnAtMs), refusals, limit?.atMs ?? null)
  // Option A (Ares, 2026-11-02): a press on the login proof that met the limit again spends that
  // proof for this agent, until the reset passes or a real turn after the miss ends the episode.
  const off = proofOffOf(record)
  const offUntilMs = isoMs(off?.until)
  const offSinceMs = isoMs(off?.since)
  const loginProofEnded =
    off !== null && ((offUntilMs !== null && at - offUntilMs >= RESET_GRACE_MS) || (offSinceMs !== null && realTurnAtMs !== null && realTurnAtMs > offSinceMs))
  // A miss seen after the verify: the last Enter was on the login proof, and Claude refused again with
  // no real turn in between (the press closed the picker; the next message failed). It is the same
  // limit when the refusal carries the pressed limit's own reset (a weekly limit refused the next day),
  // or when it came soon: inside the shortest usage window (a session limit) and before that reset.
  // Any other refusal is a new limit, and once the current reset passed there is nothing to wait for.
  // A turn that did get through between the two says nothing where the look of the Enter itself saw the refusal after it
  // and wrote that down (lastEnterRefusedAt, freeLimitFor). It is the same for every later refusal of that session, one
  // more message at the same limit, until a turn after the one written down. Not where it is known to be of another login
  // (oldSessionAfterEnter): then it is a new session on that one, started by hand, or that Enter was answered and the login in
  // use met a limit of its own.
  const lastEnterMs = isoMs(record?.lastEnterAt)
  const lastEnterResetsMs = isoMs(record?.lastEnterResetsAt)
  const enterRefusedMs = isoMs(record?.lastEnterRefusedAt)
  const missWindowEndMs = lastEnterMs === null ? null : Math.min(lastEnterMs + USAGE_LIMIT_FRESH_MS, lastEnterResetsMs ?? Number.POSITIVE_INFINITY)
  const resetPassed = limit !== null && limit.resetsAtMs !== null && at - limit.resetsAtMs >= RESET_GRACE_MS
  const enterAccount = typeof record?.lastEnterAccount === 'string' ? record.lastEnterAccount : null
  const enterStopMs = isoMs(enterStopAt(record))
  // The login change may be written off since the very look of that Enter: an older Helper went by the reset alone, and one that could make no
  // restart, or that found the login file cut off, had no other answer. Asked again while a restart can be made and none was since. Not where
  // that refusal is proven to be of one login, or was known to be no more of that stop (`known`): it was the one signed in then, at a limit of
  // its own (option A).
  const offAtEnter =
    off !== null && !loginProofEnded && !off.known && limit !== null && canRestartOn(ctx, 'login_changed') && refusals !== null && loginAt(refusals, offSinceMs) === null &&
    !((isoMs(record.limitRestart?.at) ?? -Infinity) >= lastEnterMs) && restartsLeft(record, limit, at, true).more
  const afterEnter = (off === null || offAtEnter) && record?.lastEnterHow === 'login_changed' && limit !== null && lastEnterMs !== null && limit.atMs >= lastEnterMs
  const oldSession = !afterEnter ? false
    : oldSessionAfterEnter(row, ctx, { refusals, limitAtMs: limit.atMs, resetsAtMs: limit.resetsAtMs, stopAtMs: enterStopMs, stopResetsAtMs: lastEnterResetsMs, screenAtMs: enterRefusedMs ?? isoMs(record.limitAt), account: enterAccount, login: record.lastEnterLogin, enter: enterOf(record) })
  const turnSinceEnter = realTurnAtMs !== null && realTurnAtMs >= lastEnterMs
  const made = isRecordObject(record?.limitRestart) ? record.limitRestart : null
  // Nor does a turn end it where a restart made after that Enter did not go out, and nobody has started a session since: one more message was
  // answered on the old login, and the next one refused. Where that refusal is proven to be the old session's (oldSession) the tries go on,
  // three in all for that Enter, while each refusal comes within five hours of the last try. Where it is not, or comes later than that, it may be of the login
  // signed in: nothing goes out, and its owner is told once (`stillRefused`), until the reset those tries were made for. Not where another
  // organization of the person refused is signed in: a request names the person only, so that login is not known to be free.
  const triedSinceEnter =
    afterEnter && made !== null && isTryOfEnter(made, record, limit) && !startedSince(row, ctx, enterOf(record), { refusals, limitAtMs: limit.atMs, stopAtMs: enterStopMs })
  const triedAfterEnter = triedSinceEnter && limit.atMs - (isoMs(made.at) ?? 0) < USAGE_LIMIT_FRESH_MS
  const loginProofMissedLater =
    afterEnter &&
    !resetPassed &&
    (off === null || oldSession !== false) &&
    (oldSession === true || limit.atMs < missWindowEndMs) &&
    (!turnSinceEnter || (triedAfterEnter && oldSession === true) || (oldSession !== false && enterRefusedMs !== null && realTurnAtMs <= enterRefusedMs && limit.atMs >= enterRefusedMs))
  // The same limit that answered that Enter (oldSessionAfterEnter), or one of which nobody can say, is that stop still, and the restart that
  // follows may be put off for many minutes. It is made only while another login than at that stop is still signed in, so
  // the login is asked again here, against what the Enter itself was pressed on, kept with it (the login recorded at this
  // refusal is the one in use, and says nothing of that stop):
  //   the Helper's own reads (lastEnterOwnRead)  its reader, against the login it read at that stop (lastEnterAccount);
  //   the agent daemon's word                    the account file, against the login the DAEMON named for that stop
  //                                              (lastEnterLogin): the Helper's own record of the stop is not the base
  //                                              there, it may name the login in use (daemonLoginSince).
  // Null, nothing to say: a record with neither, from before these were kept. A no in any case where the login signed in now
  // is at its limit (backOnStopLogin), and "the same login" only where that note is not wrong (noteIsWrong).
  const putOff = loginProofMissedLater && oldSession !== false
  const enterStop = { account: enterAccount, login: record?.lastEnterLogin, stopAtMs: enterStopMs, transcriptPath, record, refusals }
  const saidSinceEnter = !putOff ? null : unlessNoteWrong(row, ctx, loginSeenSince(row, ctx, enterStop, limit.atMs), enterStop)
  const loginSinceEnter =
    putOff && saidSinceEnter?.changed !== false ? limitedLogin(row, ctx, { ...enterStop, ownRead: record.lastEnterOwnRead }) ?? saidSinceEnter : saidSinceEnter
  // The same rule for a restart, which is made on that proof only: a session started on the new login and
  // refused, with no real turn since, says this login is at its limit too. Every refusal is a new limit time
  // and the daemon's record is written again after it, so without this each one was a new case for one more
  // restart, with no end until the reset. Only soon after the restart, as for the Enter: the tail shows a real
  // turn only while it is among the last bytes, so a limit days later with none in it says nothing about that
  // restart, and the login signed in after it must count. And only after a restart that was made, or whose end this
  // watcher did not live to see: that one may have gone out (onTheNewSession).
  const restartedAtMs = made !== null && made.failed !== true ? isoMs(made.at) : null
  const refusedAfterRestart =
    limit !== null && restartedAtMs !== null && limit.atMs >= restartedAtMs && limit.atMs < restartedAtMs + USAGE_LIMIT_FRESH_MS && !(realTurnAtMs !== null && realTurnAtMs >= restartedAtMs) &&
    (restartWasMade(made) || (made.limitAt !== iso(limit.atMs) && onTheNewSession(row, ctx, refusals, limit.atMs, made)))
  const loginProofSpent = (off !== null && !loginProofEnded) || loginProofMissedLater || refusedAfterRestart
  // A restart that failed left the old session, which speaks for the old login whatever is signed in now. Its
  // next refusal has a time of its own and the reset of the stop that restart was for, or names the person of that stop
  // (oldSessionRefused): it is that stop still, so the login of THAT stop is the one to compare with, not the one read at
  // this refusal. Until it really
  // worked: a refusal after that is a stop of its own (its owner restarted it, and went back to the first
  // login), also at the same reset, and it is kept in the place of the first one (keepStop). A turn from before the refusal
  // that the last try was made for is none since: after an Enter the stop kept is the one it was pressed for, and a waiting message
  // may still have been answered before that refusal.
  const restartFailed = made !== null && !restartWasMade(made)
  const keptStop = restartFailed && isRecordObject(made.stop) ? made.stop : null
  const workedSince = keptStop !== null && realTurnAtMs !== null && realTurnAtMs > (latest(isoMs(keptStop.at), isoMs(made.limitAt)) ?? Infinity)
  const sameLimit =
    restartFailed && limit !== null && (sameResetAs(isoMs(made.resetsAt), limit.resetsAtMs) || (!workedSince && oldSessionRefused(row, ctx, made, limit, refusals)))
  const oldStop = sameLimit && !workedSince ? keptStop : null
  const stopAtMs = isoMs(oldStop?.at) ?? limit?.atMs ?? null
  // The later of the two records counts; a record that cannot be read counts as an Enter just now.
  const lost = [watch.state, copy.state].some((state) => state === 'lost' || state === 'unreadable')
  const lastEnterAtMs = latest(isoMs(record?.lastEnterAt), isoMs(watch.file?.lostAt), copy.heldSinceMs, lost ? at : null)
  const gateOpen = lastEnterAtMs === null || at - lastEnterAtMs >= LIMIT_ENTER_MIN_INTERVAL_MS
  // The account at THIS limit, as recorded the first time it was seen (observeSettled records it).
  const kept = isRecordObject(record?.limitAccount) ? record.limitAccount : null
  // A token of null: not known. The reads before and after this limit named different accounts, or there was
  // none from before, and nothing proved which login the limit was on (recordLimitAccount).
  const accountSettled = limit !== null && kept?.limitAt === iso(limit.atMs)
  const readAtLimit = accountSettled ? kept.token : null
  // The login of a kept stop may have been read only after it was kept: at that very refusal it still counts.
  const atStop = oldStop !== null ? (oldStop.account ?? (stopAtMs === limit.atMs ? readAtLimit : null)) : readAtLimit
  const accountAtLimit = typeof atStop === 'string' ? atStop : null
  // Its person, learned while it is signed in: a Helper that was started again since knows nobody yet.
  if (accountAtLimit !== null) learnAccountId(row, ctx, accountAtLimit)
  const stop = stopAtMs === null ? null : { at: iso(stopAtMs), account: accountAtLimit }
  // The account now: read only when it alone could prove usage back (no reset yet, the proof not
  // spent). Inside the hour gate too, so a held key still reads as waiting, not limited. A failed or
  // timed out read names no account, so it presses nothing.
  const accountRead = limit !== null && accountAtLimit !== null && !resetPassed && !loginProofSpent ? readAccountSince(row, ctx, limit.atMs) : null
  // Nor does a read that names the very login Claude refused last (readsRefusedLogin).
  const changed = usageBackFrom({ now: at, limit, accountAtLimit, accountNow: accountRead?.ok ? accountRead.token : null, loginProofSpent })
  const watched = changed.how === 'login_changed' && readsRefusedLogin(row, ctx, { refusals, limitAtMs: limit.atMs, account: accountAtLimit, token: accountRead.token }) ? { back: false, how: null } : changed
  // The same proof from the agent's own daemon, which looks every 30 s: this watcher may have been down, or
  // have read two accounts around the limit, and then never knows which login the stop began on. Where it does
  // know, and reads that same account now, its own answer stands: the record may still name an earlier login.
  // And where it never knows, each new session may answer once before it is refused, which ends the rule above:
  // the daemon's word is then good for LIMIT_RESTART_TRIES restarts in that window, whatever limit they were for. Only the failed
  // ones do not count for a stop that is proven to be another one (recentRestarts).
  // A change this watcher read itself is never held back by that count.
  const organization = accountRead?.ok === true ? organizationAtStop(row, ctx, { refusals, limitAtMs: limit.atMs, stopAtMs, record }) : null
  const readsStopAccount = accountAtLimit !== null && accountRead?.ok === true && accountRead.token === accountAtLimit
  // The login of the stop by the daemon's word. That may be from before a sign in: what the account file proved at that
  // refusal (refusalsNow) is put in its place. With no word of the daemon the proof alone starts nothing. Read once: it is
  // kept with an Enter pressed on it (enterProof), and the daemon may write its record again a moment later, for the login in
  // use by then.
  const daemonLogin = limit !== null && !resetPassed && !loginProofSpent ? daemonStopLogin(row, { limitAtMs: stopAtMs, fs }) : null
  const daemonNamed = stopLoginName(daemonLogin)
  const stopNamed = daemonNamed === null ? null : (loginAt(refusals, stopAtMs) ?? daemonNamed)
  // What this watcher wrote down for the stop may be wrong (noteIsWrong).
  const noteRuledOut = limit !== null && !watched.back && !loginProofSpent && noteIsWrong(row, ctx, { account: accountAtLimit, login: stopNamed, stopAtMs, refusals })
  const sameAccountStill = readsStopAccount && organization !== 'other' && !noteRuledOut
  const anotherNow = stopNamed !== null && namesLoginNow(accountFileOf(row, ctx).raw, stopNamed) === false
  const stopFacts = { account: accountAtLimit, stopAtMs, transcriptPath, record, refusals }
  const daemonSays = anotherNow && !watched.back && !sameAccountStill && recentRestarts(made, limit, refusals, at).length < LIMIT_RESTART_TRIES ? daemonNamed : null
  // Does the daemon's word say that the stop was on another organization of the person signed in (organizationAtStop)?
  // Where this look's read answered, that was asked above. Where it was silent the daemon's word is taken with no read
  // to weigh it against, and the same question is asked here: it needs no read, only the files.
  const stopElsewhere = daemonSays !== null && (noteRuledOut || (accountRead?.ok === true ? organization : organizationAtStop(row, ctx, { refusals, limitAtMs: limit.atMs, stopAtMs, record })) === 'other')
  // One Enter went out for this very refusal on the daemon's word, and the account file still names the login this
  // watcher wrote down for the stop: the daemon's record is the stale one, and no restart would be made here
  // (daemonLoginSince). Its word is not taken again, or the same Enter would go out every hour until the reset.
  const enteredFor = record?.lastEnterHow === 'login_changed' && limit !== null && isoMs(record.limitAt) === limit.atMs
  const standsOnIt = daemonSays !== null && !stopElsewhere && enteredFor && accountAtLimit !== null && accountFileIs(row, ctx, accountAtLimit)
  const daemonStop = standsOnIt ? null : daemonSays
  const daemonSaw = daemonStop !== null
  const said = daemonSaw ? { back: true, how: 'login_changed' } : watched.how === 'login_changed' && organization === 'here' ? { back: false, how: null } : watched
  // The login this watcher knows for the stop, not where it is the wrong one (enterProof below), and the daemon's.
  const stopAccount = stopElsewhere ? null : accountAtLimit
  const stopLogin = said.how === 'login_changed' ? daemonNamed : null
  // Whichever of the two says that the login changed: no usage is back where the login signed in now is at its limit, by that
  // stop or by another refusal of its own, and where that cannot be asked at this look nothing is pressed yet. The same once
  // the reset of the stop has passed: the login signed in by then may be refused for longer.
  const refusedHere = resetPassed ? refusedPastReset(row, ctx, limit.atMs, stopFacts) : null
  const refusedNow = refusedHere !== null || (said.how === 'login_changed' && (signedOut(row, ctx, record, refusals) || backOnStopLogin(row, ctx, { ownRead: !daemonSaw, account: stopAccount, login: stopLogin, stopAtMs, refusals }) !== false))
  const usage = refusedNow ? { back: false, how: null } : said
  // Every try of a restart was made for this limit and none went out: nothing more is tried until the reset. Would its owner's
  // own Restart help, with a login signed in that nobody refused? Where this look's own reads do not say that, or are older than
  // a sign in to another login (they are kept for two minutes), it is asked of the files alone: with the login proof written off it can stand for days, and the daemon's word is not taken after that many tries.
  const triedOut =
    limit === null || resetPassed || refusedAfterRestart || !outOfTries(workedSince ? { ...record, limitRestart: { ...made, stop: null } } : record, limit, at, refusals ?? undefined) ? null
    : usage.how === 'login_changed' ? { changed: true }
    : sameAccountStill && accountInFile(row, ctx, accountAtLimit) !== false ? { changed: false, why: 'the_same_login' }
    : otherLoginNow(row, ctx, off !== null ? { ...enterStop, ownRead: true } : { ...stopFacts, login: stopNamed, ownRead: true })
  const elseUntilMs = refusedElseUntil(row, ctx, limit?.atMs ?? null, stopFacts)
  const anyKeyPath = limitKeyPath({ platform, row, home, fs, pidAlive: ctx.pidAlive, tmuxPath: ctx.tmuxPath ?? null, helperDir: ctx.helperDir ?? null })
  // The Windows proof reads the process table, so it runs only when a key could go out now: usage is
  // back and the hour gate is open (decideLimitFree checks both before any screen is read).
  const keyPath = usage.back && gateOpen ? provenConsole(row, ctx, anyKeyPath) : anyKeyPath
  const consoleProven = keyPath.ok === true && keyPath.kind === 'console' && usage.back && gateOpen
  return {
    atMs: at, transcriptPath, limit, usage, keyPath, consoleProven, record, watchState: watch.state, copyState: copy.state, lastEnterAtMs, loginProofEnded, loginProofMissedLater, refusedAfterRestart,
    // The login signed in at this look, for the question right before an Enter or a restart (loginMoved, restartOnNewLogin).
    signedIn: limit !== null ? signedInNow(row, ctx) : null,
    // The reset has passed, and the login signed in now is refused until later (refusedPastReset). `unread`: whether that is so
    // cannot be asked at this look, for the account file or the history cannot be read.
    refusedHere, unread: resetPassed && (refusals === null || !signedInNow(row, ctx).known),
    // Until when that login is refused by another refusal, also before the reset and while the agent works, for the looks that
    // cannot ask it (holdStop). Not where it just answered the agent: that may be on another login by then, and what is known of
    // the one before would hold its next stop for days.
    elseUntilMs: limit === null && refusals?.length === 0 ? null : (elseUntilMs === undefined && limit === null && realTurnAtMs !== null && at - realTurnAtMs < JUST_WORKED_MS ? null : elseUntilMs),
    // Whom Claude refused, and until when (refusalsNow), and what a restart that never went out leaves (otherLoginNow).
    refusals, triedOut,
    // For a restart put off after an Enter the same limit answered: is another login still signed in (loginSinceEnter above)?
    loginSinceEnter,
    // Is that refusal the stop the Enter was pressed for still, or can nobody say (oldSessionAfterEnter)?
    sameStopAfterEnter: putOff,
    stillRefused: triedSinceEnter,
    // What an Enter pressed at this look is pressed on, kept with it (freeLimitFor) for a restart that is put off:
    //   ownRead  the login change is this watcher's own read of two accounts, not the daemon's word;
    //   account  the login this watcher knows at the stop. Not where the stop was on another organization of the person
    //            signed in, or on another person, by the daemon's word and more (stopElsewhere): this watcher's record
    //            then names the login in use. Everywhere else it stands, also against a daemon record from before a
    //            sign in;
    //   login    the login the daemon named for the stop, by a name of this record's own. What the account file proved for it
    //            stands on the list of refusals, and comes first (loginAt). Kept too where the change is this watcher's own
    //            read: what it knows for the stop may be wrong (noteIsWrong).
    enterProof: {
      ownRead: !daemonSaw && usage.how === 'login_changed',
      account: stopAccount,
      login: stopLogin,
    },
    // The stop a restart is made for, and the account at it (null: not known): kept with the restart.
    stop,
    // The login the daemon named for it, by the list's name of a login: kept with the restart too (`stopOn`, oldSessionStill).
    stopOn: said.how === 'login_changed' ? refusedLoginName(daemonLogin) : null,
    // What the record of a restart that failed must hold now (keepStop): this stop, or none once the agent worked
    // and is not stopped at that limit. The turn that says so may have left the tail by the next look.
    stopToKeep: sameLimit
      ? keptStop?.at !== stop.at || (keptStop.account ?? null) !== stop.account ? { stop, workedSince } : null
      : keptStop !== null && workedSince ? { stop: null, workedSince } : null,
    // Only a read soon after the limit says which account hit it (LIMIT_ACCOUNT_FRESH_MS); a read begun
    // inside that window is still collected for a little while after it (LIMIT_ACCOUNT_SETTLE_MS).
    needsLimitAccount: limit !== null && !accountSettled && !resetPassed && at - limit.atMs <= LIMIT_ACCOUNT_FRESH_MS + LIMIT_ACCOUNT_SETTLE_MS,
    accountRead: accountRead === null ? null : accountRead.ok ? 'ok' : accountRead.why,
  }
}

/** The account file the agent's Claude Code keeps, which its daemon reads too. Never the credential file. */
function accountFileOf(row, ctx) {
  return readRaw(ctx.fs, joinDir(agentAccountDir(row.recipe?.claudeConfigDir, ctx.env) ?? ctx.home, '.claude.json'))
}

/** Does that file name the login with this token of a status read? Never throws: caught half written it does not. */
const accountFileIs = (row, ctx, token) => accountInFile(row, ctx, token) === true
/** The same with null where it names nobody, or cannot be read. */
function accountInFile(row, ctx, token) {
  try {
    return accountFileNames(accountFileOf(row, ctx).raw, token)
  } catch {
    return null
  }
}

/** A status read names a login by organization and email, a request by the account's id. Learn which id this token
 *  stands for while it is signed in: asked on each look until the file names that login, then kept, in memory only.
 *  Never throws. */
function learnAccountId(row, ctx, token) {
  const ids = ctx.readAccount?.ids
  if (!ids || typeof token !== 'string' || ids.has(token)) return
  try {
    noteAccountFile(ids, accountFileOf(row, ctx).raw)
  } catch {
    // Caught half written: the next look.
  }
}

/**
 * A login written down on the word of the refused request (limitLoginByRequest) is certain by its person only: a request
 * names no organization. The daemon's record of the stop does. So while the person it names is signed in, that record says
 * which organization is at the limit:
 *   'here'   the one in use now, though another one was written down: no usage is back
 *   'other'  not the one in use now, though that was written down (`in_use`). Only when the session ran on that person, and
 *            on nobody else, from a minute before the stop: else the record may name another person
 *   null     neither: what was written down stands
 * `in_use` is noted only when the sign in and the refused request came together (refusedAroundSignIn): else that request ran
 * on the login in use, and a record of another one is from before the switch, since the daemon looks every 30 s. And only
 * when no login was read here before the limit (a watcher that just started): one that was read is another person's.
 * A file about that person that is there and cannot be read now decides nothing at this look, so no key goes out ('here').
 * Never throws.
 */
function organizationAtStop(row, ctx, { refusals, limitAtMs, stopAtMs, record }) {
  const by = isRecordObject(record?.limitLoginByRequest) && record.limitLoginByRequest.at === iso(stopAtMs) ? record.limitLoginByRequest.login : null
  if (by === null) return null
  try {
    const file = accountFileOf(row, ctx)
    const wakePath = limitWakeRecordPath(row)
    const wake = readRaw(ctx.fs, wakePath)
    if (file.unreadable || refusals === null) return 'here'
    const person = personNowAtLimit({ accountFile: file.raw, refusals, limitAtMs, stopAtMs })
    if (person === null) return null
    if (wake.unreadable) return 'here'
    if (wake.raw === null) return null
    JSON.parse(wake.raw) // caught half written: throws
    const atStop = parseLimitWakeRecord(wake.raw)?.login ?? null
    // Written before this stop: another stop's.
    if (atStop === null || !(ctx.fs.stat(wakePath)?.mtimeMs >= stopAtMs)) return null
    if (loginTokenOf(file.raw) === atStop) return 'here'
    return by === 'in_use' && person.earlierToo ? 'other' : null
  } catch {
    return 'here'
  }
}

/** Was this limit on the login read before it, with the first one read since from after it? Never throws. */
function changedAfterLimit(row, ctx, seen, before, first) {
  try {
    const file = accountFileOf(row, ctx)
    if (file.unreadable) return { after: false, why: 'unreadable' }
    if (seen.refusals === null) return { after: false, why: 'unreadable', what: 'the transcript' }
    return loginAfterLimit({ accountFile: file.raw, refusals: seen.refusals, limitAtMs: seen.limit.atMs, now: ctx.now(), beforeId: ctx.readAccount?.ids?.get(before.account) ?? null, account: first.account })
  } catch {
    return { after: false, why: 'unreadable' }
  }
}

/** Does the refused request name the first login read since the limit? `around`: it may still have run on another
 *  organization of that person. Null: ask again on the next look. Never throws. */
function refusedOnFirst(row, ctx, seen, before, first) {
  try {
    const file = accountFileOf(row, ctx)
    if (file.unreadable || seen.refusals === null) return null
    const asked = { accountFile: file.raw, refusals: seen.refusals, limitAtMs: seen.limit.atMs, stopAtMs: isoMs(seen.stop.at) }
    const named = limitOnLoginNow({ ...asked, account: first.account, before: before?.account ?? null, ids: ctx.readAccount?.ids ?? null })
    return named === null ? null : { named, around: named && refusedAroundSignIn(asked) }
  } catch {
    return null
  }
}

/**
 * A look at a limit records which account was signed in at it, as a one way token, so a later look can
 * tell another account from the same one: the first answered read started since the limit (inside its
 * window), when it names the account of the last read that answered before the limit. If they differ, it is
 * the one from before when the limit is proven to be that login's and the other one from after it
 * (changedAfterLimit: the owner answered the limit with a switch, 23 Dec 2026). Else, or with no read from
 * before, it is the one in use now when the refused request names it and it was signed in before the stop
 * (refusedOnFirst: the switch came right before the limit). With no such proof the account at it is unknown,
 * and that is recorded so only the reset counts. A read that fails records nothing (tried again on the next
 * look), and so does an account file caught half written, or a transcript that cannot be read; until then only
 * the reset time counts.
 * A stop kept with a failed restart (keepStop) whose login was not read before the next refusal at its reset gets
 * it here, only when the requests refused at both name it: the reads alone may name a login that session does not
 * speak for.
 * Returns the look to use.
 */
function recordLimitAccount(row, ctx, seen) {
  if (!seen.needsLimitAccount || (seen.watchState !== 'ok' && seen.watchState !== 'missing')) return seen
  // Starts a read when one is due (never blocks): its answer, or the last young one, since the limit.
  const read = readAccountSince(row, ctx, seen.limit.atMs)
  const first = firstAccountSince(row, ctx, seen.limit.atMs, read)
  if (!first) {
    // A read still running (the shared reader never blocks the sweep), or one from before the limit,
    // is no news: the next look.
    if (!read.ok && read.why !== 'pending' && read.why !== 'before_limit') ctx.log?.(`limit-watch ${row.assistantId}: the signed in account could not be read (${read.why}); only the reset time counts until it can`)
    return seen
  }
  learnAccountId(row, ctx, first.account)
  const before = accountBeforeLimit(row, ctx, seen.limit.atMs)
  let token = accountAtLimitFrom(before, first)
  let change = null
  if (token === null && accountChanged(before?.account, first.account)) {
    change = changedAfterLimit(row, ctx, seen, before, first)
    if (change.why === 'unreadable') {
      ctx.log?.(`limit-watch ${row.assistantId}: the login changed around the limit and ${change.what ?? 'the account file'} could not be read; only the reset time counts until it can`)
      return seen
    }
    token = accountAtLimitFrom(before, first, change.after)
  }
  const stopNotKnown = seen.stop.account === null && seen.stop.at !== iso(seen.limit.atMs)
  let named = false
  let around = false
  if ((token === null || stopNotKnown) && typeof first.account === 'string') {
    const refused = refusedOnFirst(row, ctx, seen, before, first)
    if (refused === null) {
      ctx.log?.(`limit-watch ${row.assistantId}: the account file or the transcript could not be read to tell whose limit this is; only the reset time counts until it can`)
      return seen
    }
    ;({ named, around } = refused)
    if (named) token = first.account
  }
  const record = { ...(seen.record ?? {}), limitAccount: { limitAt: iso(seen.limit.atMs), token } }
  // The daemon reads the login every 30 s: its word for the stop may be of a login that signed in this close to it (stopInDoubt).
  const { raw } = accountFileOf(row, ctx)
  if (readsWhole(raw) && Math.abs((accountDatedAt(raw) ?? 0) - seen.limit.atMs) < DAEMON_LATE_MS) record.signedInCloseTo = { at: iso(seen.limit.atMs), login: stopLoginName(loginTokenOf(raw)) }
  // Known by the request alone: which organization of that person is the daemon's to say (organizationAtStop).
  if (around && typeof before?.account !== 'string' && (stopNotKnown || seen.stop.at === iso(seen.limit.atMs))) record.limitLoginByRequest = { at: seen.stop.at, login: 'in_use' }
  else if (change?.after && seen.stop.at === iso(seen.limit.atMs)) record.limitLoginByRequest = { at: seen.stop.at, login: 'before' }
  if (named && stopNotKnown) record.limitRestart = { ...record.limitRestart, stop: { ...seen.stop, account: token } }
  try {
    if (!writeWatchRecord(ctx.home, ctx.fs, row.assistantId, record)) return seen
  } catch {
    return seen
  }
  if (token === null) {
    ctx.log?.(`limit-watch ${row.assistantId}: the login changed around the limit, so the account at it is not known${change ? ` (${change.why})` : ''}; only the reset time counts`)
    return observeLimit(row, ctx)
  }
  if (named) ctx.log?.(`limit-watch ${row.assistantId}: the limit was on the login in use now (the refused request names that person); another login counts as usage back`)
  else if (change) ctx.log?.(`limit-watch ${row.assistantId}: the limit was on the login from before it (the refused request names that person); the account file dates the one in use now ${iso(change.signedInAtMs)}, after it`)
  // The account now IS the one just read: the same look, never a second CLI run.
  return observeLimit(row, read.ok ? { ...ctx, readAccount: Object.assign(() => read, { ids: ctx.readAccount?.ids ?? null, logins: ctx.readAccount?.logins ?? null }) } : ctx)
}

/**
 * After a restart that failed the agent worked again: the stop that restart was for is over, and one at the same
 * reset takes its place, on disk. Else its next refusal, with the new login signed in by then, would read as
 * that login's own limit, and be one more stop to tell the owner of. The tries stay as they are: they are
 * counted for the limit. When the write fails, this look goes on with the stop it saw.
 */
function keepStop(row, ctx, seen) {
  if (seen.stopToKeep === null || seen.watchState !== 'ok') return seen
  const { stop, workedSince } = seen.stopToKeep
  // What its owner was told of a stop is for that one: the next stop after it worked is told again (toldStopAt).
  const untold = ({ first: _told, ...one }) => one
  const tries = seen.record.limitRestart
  // And the tries for other stops are over with it, but where a limit has the same reset (triesFor), as those of the last one are.
  const { stopOn: before, ...made } = !workedSince ? tries : { ...untold(tries), ...(tries.otherStops ? { otherStops: otherStopsOf(tries).map((one) => ({ ...untold(one), stop: null })) } : {}) }
  // The daemon's name of the login goes with the stop it is of.
  const stopOn = stop === null ? null : stop.at === made.stop?.at ? before : seen.stopOn
  const record = { ...seen.record, limitRestart: { ...made, stop, ...(stopOn ? { stopOn } : {}) } }
  try {
    return writeWatchRecord(ctx.home, ctx.fs, row.assistantId, record) ? { ...seen, record } : seen
  } catch {
    return seen
  }
}

/**
 * observeLimit, after setting aside a record that cannot be read, so its hour starts once, now, on
 * either path (the checkup's planner holds the key on a lost record and never reaches freeLimitFor).
 * If even that write fails, the lost reading stands: it holds the key.
 */
function observeSettled(row, ctx) {
  const seen = observeLimit(row, ctx)
  if (seen.watchState !== 'lost' && seen.copyState !== 'lost') return holdStop(row, ctx, keepStop(row, ctx, recordLimitAccount(row, ctx, noteRefusals(row, ctx, seen))))
  try {
    setLostRecordsAside(ctx, row, seen)
  } catch (err) {
    ctx.log?.(`limit-watch ${row.assistantId}: could not set the unreadable Enter record aside: ${String(err?.message ?? err).slice(0, 200)}`)
    return seen
  }
  return recordLimitAccount(row, ctx, noteRefusals(row, ctx, observeLimit(row, ctx)))
}

/** What this record says of the stop at `limitAtMs` past its reset (holdStop), or null. */
const heldAt = (record, limitAtMs) => (isRecordObject(record?.limitHeld) && isoMs(record.limitHeld.limitAt) === limitAtMs ? record.limitHeld : null)
/** The stop this record holds past its reset (holdStop), as parseTranscriptTail takes it, or null. */
function heldOf(record) {
  const [atMs, untilMs] = [isoMs(record?.limitHeld?.limitAt), isoMs(record?.limitHeld?.until)]
  return atMs !== null && untilMs !== null ? { atMs, untilMs } : null
}
/** The same for a look that does not come through here (lib/watcher-core.mjs). @returns {{ atMs: number, untilMs: number } | null} */
export const limitHeldFor = ({ home, fs, assistantId }) => heldOf(readWatch(home, fs).file?.agents?.[assistantId])
/**
 * A session limit is forgotten an hour after its reset (parseTranscriptTail): by then usage was back and its Enter was made. Not where the
 * login signed in at that reset is refused until later (refusedPastReset): the agent stands on its limit screen all that time. So
 * the record says until when that stop counts: as long as that refusal does, and, from the first look at which it holds the
 * agent no more, that look; an hour more in both cases. `unread` and `unreadLooks`: since when nobody can say, for the files cannot be
 * read, and at how many looks in a row, up to UNREAD_LOOKS (unreadOf).
 * And until when the login is refused that is signed in (`signedInRefusedUntil`, refusedElseUntil), at every look that can say so, whatever
 * the agent stands on, or works on: the looks at a stop that cannot say so go by it (knownRefused). When the write fails the next look makes it.
 */
function holdStop(row, ctx, seen) {
  if (seen.watchState !== 'ok' && seen.watchState !== 'missing') return seen
  const { limitHeld: before = null, signedInRefusedUntil: knownBefore = null, ...rest } = seen.record ?? {}
  const known = seen.elseUntilMs === undefined ? knownBefore : seen.elseUntilMs !== null ? iso(seen.elseUntilMs) : null
  const limitHeld = seen.limit === null ? before : stopHeld(seen, isoMs(known))
  if (known === knownBefore && JSON.stringify(limitHeld) === JSON.stringify(before)) return seen
  const record = { ...rest, ...(limitHeld !== null ? { limitHeld } : {}), ...(known !== null ? { signedInRefusedUntil: known } : {}) }
  try {
    return writeWatchRecord(ctx.home, ctx.fs, row.assistantId, record) ? { ...seen, record } : seen
  } catch {
    return seen
  }
}
/** What the record says of the stop of this look (holdStop), or null. */
function stopHeld(seen, knownMs) {
  const held = heldAt(seen.record, seen.limit.atMs)
  const nowMs = isoMs(held?.until)
  const untilMs = seen.refusedHere !== null ? (seen.refusedHere.untilMs ?? Math.max(nowMs ?? 0, knownMs ?? 0, seen.atMs)) : nowMs !== null ? Math.min(nowMs, seen.atMs) : null
  const was = unreadOf(seen.record, seen.limit.atMs)
  // Kept once the wait is over: else the next look would wait again.
  const unread = seen.refusedHere?.untilMs === null || (was !== null && seen.unread) ? { sinceMs: was?.sinceMs ?? seen.atMs, looks: Math.min((was?.looks ?? 0) + 1, UNREAD_LOOKS) } : null
  const limitHeld = { limitAt: iso(seen.limit.atMs), ...(untilMs !== null ? { until: iso(untilMs) } : {}), ...(unread !== null ? { unread: iso(unread.sinceMs), unreadLooks: unread.looks } : {}) }
  // Nothing to say of it: what an earlier stop left stays as it is.
  return Object.keys(limitHeld).length > 1 ? limitHeld : held === null ? (seen.record?.limitHeld ?? null) : null
}

/** The checkup observation's `limitFree` (lib/agent-checkup.mjs), or null when there is no limit. */
export function limitFreeObservation(row, ctx) {
  const seen = observeSettled(row, ctx)
  if (!seen.limit) return null
  // A checkup is asked for once, so it proves the console even inside the hour (the sweep does not):
  // the owner must read Restart now for a console that is not the agent's, not "held".
  const keyPath = seen.usage.back && !seen.consoleProven ? provenConsole(row, ctx, seen.keyPath) : seen.keyPath
  return {
    usageBack: seen.usage.back,
    how: seen.usage.how,
    keyPath: keyPath.ok ? { ok: true, reason: keyPath.kind } : { ok: false, reason: keyPath.reason },
    lastEnterAtMs: seen.lastEnterAtMs,
    // On the login proof a restart frees it where no key can (restartlimit1).
    canRestart: canRestartOn(ctx, seen.usage.how),
    // Every restart that was tried failed, and its owner's own would help.
    ...(seen.triedOut?.changed === true ? { cannotRestart: true } : {}),
    // The reset has passed, and the login signed in now is refused until later, or cannot be read just now.
    ...(seen.refusedHere !== null ? { refusedHere: seen.refusedHere.why } : {}),
  }
}

const canRestartOn = (ctx, how) => how === 'login_changed' && typeof ctx.restart === 'function'
/** The same limit by its reset time: Claude gives another account another one. */
const sameResetAs = (aMs, bMs) => aMs !== null && bMs !== null && Math.abs(aMs - bMs) < RESET_GRACE_MS

/** Did the restart of this record (limitRestart) go out? `back` is written only then: one that failed (`failed`), or that
 *  the watcher did not live to see the end of (neither), is not known to have started a session. */
const restartWasMade = (made) => typeof made?.back === 'boolean'

/**
 * The login proof that is written off (option A), or null. With the restart that follows a refused Enter it is written in ONE
 * go: the try, the proof, and which login it is made on. Whatever moment the watcher is stopped at, the disk so says all of it
 * or nothing. The proof is off only once that restart is known to have gone out, or no try is left (`afterTry`: that try).
 */
function proofOffOf(record) {
  const off = isRecordObject(record?.loginProofOff) ? record.loginProofOff : null
  const made = isRecordObject(record?.limitRestart) ? record.limitRestart : null
  return off !== null && made !== null && off.afterTry === made.at && !restartWasMade(made) && made.tries < LIMIT_RESTART_TRIES ? null : off
}
/** The record with the login proof written off from the refusal at `limit` on, until that refusal's own end. `guess`: Claude gave no reset
 *  with it, so the one it gives later counts (withResets). `known`: it was known then to be no more of the stop that the Enter before it was
 *  pressed for, and no later look asks that again (offAtEnter). */
const writtenOff = (record, limit, afterTry = null, known = false) => ({
  ...record,
  loginProofOff: { since: iso(limit.atMs), until: iso(limit.untilMs), ...(limit.resetsAtMs === null ? { guess: iso(limit.atMs) } : {}), ...(afterTry !== null ? { afterTry } : {}), ...(known ? { known } : {}) },
})

/**
 * A restart whose end this watcher did not live to see may have gone out: is this refusal after it the new session's own? It
 * is, but where it is known to be somebody else's than the login that restart was made on: the person of the stop, or of the later
 * refusal that try was made for, so the old session still stands, or a login the account file proved. Two organizations of one person
 * have that person in common, and a refusal that names nobody (an older Claude Code) says neither: then it is the new session's only
 * where one was started, so where the agent's connector booted between the two (connectorBooted), and with a person only while the login
 * that restart was made on is signed in and is that person's. A connector that booted later proves nothing of who was refused before it.
 */
function onTheNewSession(row, ctx, refusals, limitAtMs, made) {
  if (refusals === null) return false
  const one = refusalAt(refusals, limitAtMs)
  if (one?.login && typeof made.login === 'string') return one.login === made.login
  const started = limitAtMs <= ctx.now() && connectorBooted(row, ctx, made, limitAtMs)
  if (!one?.who) return started
  const { raw, unreadable } = accountFileOf(row, ctx)
  if (started && !unreadable && readsWhole(raw) && namesLoginNow(raw, made.login) === true && ranOn(one, accountIdIn(raw))) return true
  return ![made.stop?.at, made.limitAt].some((at) => samePerson(one, refusalAt(refusals, isoMs(at))) === true)
}
/** The lock that the agent's connector holds while it runs, or null. */
const pairingLockOf = (row, ctx) => (row.credentialsPath ? parsePairingLock(ctx.fs.readFile(`${row.credentialsPath}.lock`)) : null)
/** Did the agent's connector boot after this try of a restart (`made`), and by then? By the lock it holds while it runs, or its live marker.
 *  Not where it only came back inside the old session: its daemon names the Claude process it belongs to, and that is the one from
 *  before the try still. Where nobody can say so the boot counts. Never throws. */
function connectorBooted(row, ctx, made, byMs) {
  try {
    if (Number.isInteger(made.claudePid) && agentStateNow(row, ctx, ctx.now())?.claudePid === made.claudePid) return false
    const sinceMs = isoMs(made.at)
    const lock = pairingLockOf(row, ctx)
    const marker = row.liveMarkerPath ? parseLiveMarker(ctx.fs.readFile(row.liveMarkerPath)) : null
    return [lock?.bootedAt, isoMs(marker?.bootedAt)].some((ms) => typeof ms === 'number' && ms >= sinceMs && ms <= byMs)
  } catch {
    return false
  }
}

/**
 * Is this refusal proven to be of another stop than the one these tries were made for? Another person was refused, or another login
 * of theirs in a session that somebody started since: the old one can still run on the login it began with, whatever is signed in by
 * then. Asked before the reset, which two logins may well have in common. False too where nobody can say.
 */
function anotherStop(made, limit, refusals) {
  if (refusals === null) return false
  const [tried, one] = [isoMs(made.limitAt), limit.atMs].map((atMs) => refusalAt(refusals, atMs))
  return samePerson(tried, one) === false || Boolean(tried?.login && one?.login && tried.login !== one.login && tried.session && one.session && tried.session !== one.session)
}
/**
 * The refusal the last try on the record was made for, and until when the tries count (`untilMs`: as long as its login was refused at
 * that try), where this later one is of the same stop still; else null. Then no restart went out, the agent has not worked since
 * (keepStop takes the stop off), this one came before that end, and it did not refuse another person. Another login of theirs, or
 * where nobody can say whose it was, is a stop of its own only in a session that somebody started since: the old one can still run
 * on the login it began with, whatever is signed in by then. The reset need not be the same: Claude may give none, or another one
 * each time.
 */
function triedRefusal(made, limit, refusals) {
  if (restartWasMade(made) || !isRecordObject(made.stop)) return null
  const [tried, one] = [isoMs(made.limitAt), limit.atMs].map((atMs) => refusalAt(refusals, atMs))
  if (tried === null || tried.answered || samePerson(tried, one) === false) return null
  const untilMs = Math.max(tried.untilMs, triedFor(made).untilMs)
  if (limit.atMs - untilMs >= RESET_GRACE_MS) return null
  const sameLogin = samePerson(tried, one) === true && !(tried.login && one?.login && tried.login !== one.login)
  return sameLogin || !(tried.session && one?.session && tried.session !== one.session) ? { ...tried, untilMs, guess: isoMs(made.guess) !== null } : null
}
/**
 * Is this refusal the old session's that a restart that never went out left standing, by the person both requests name? Not where
 * that person is signed in now, but on another login than the one known for the stop: a request names no organization, and it may
 * be that login's own.
 */
function oldSessionRefused(row, ctx, made, limit, refusals) {
  const tried = refusals === null ? null : triedRefusal(made, limit, refusals)
  if (tried === null || samePerson(tried, refusalAt(refusals, limit.atMs)) !== true) return false
  if (typeof made.stop.account === 'string' && accountFileIs(row, ctx, made.stop.account)) return true
  try {
    return refusedOnAnotherLogin({ accountFile: accountFileOf(row, ctx).raw, refusals, limitAtMs: limit.atMs })
  } catch {
    return false
  }
}
/**
 * The restarts already tried that count for this limit, as the record has them (limitRestart), or null: a stop gets
 * LIMIT_RESTART_TRIES of them, however often it is refused meanwhile. Made for this very refusal; or for one at the same reset,
 * where none went out or after an Enter (`byReset`), which are refused again in a new record; or for the refusal that Enter was
 * pressed on, which may have no reset; or after that Enter, however often the old session answered in between (isTryOfEnter); or for an earlier refusal of this stop (triedRefusal), until the reset Claude gave for that one
 * has passed, and no longer one of that login holds it: what holds the agent then is another limit. Those of other stops count for them
 * in the same way (`otherStops`, triesOfOtherStops): logins that are refused in turn have three each, not three at every turn.
 */
function triesFor(record, limit, at, byReset, refusals = refusalsOf(record)) {
  const last = isRecordObject(record?.limitRestart) ? record.limitRestart : null
  const isOf = (made) => {
    if (made.limitAt === iso(limit.atMs)) return true
    if (anotherStop(made, limit, refusals)) return false
    if ((byReset || !restartWasMade(made)) && sameResetAs(isoMs(made.resetsAt), limit.resetsAtMs)) return true
    if (byReset && (made.limitAt === record.limitAt || isTryOfEnter(made, record, limit))) return true
    const tried = triedRefusal(made, limit, refusals)
    return tried !== null && !(!tried.guess && at - tried.untilMs >= RESET_GRACE_MS)
  }
  return triesOnRecord(record).find(isOf) ?? null
}
/** The tries for other stops than the one the last restart was made for (triesOfOtherStops), as its record has them. */
const otherStopsOf = (made) => (Array.isArray(made?.otherStops) ? made.otherStops.filter(isRecordObject) : [])
/** All tries on the record, one entry for each stop, the last one first. */
const triesOnRecord = (record) => (isRecordObject(record?.limitRestart) ? [record.limitRestart, ...otherStopsOf(record.limitRestart)] : [])
/**
 * What the next try's record keeps of the tries that were made for other stops than its own (`own`): when, for which refusal, how
 * many, and until when they count. No login is in it. EVERY one of them stays until that end, however many logins are refused in turn:
 * one that is dropped sooner is a login with three tries more. Only while no restart went out: a session that was started ends them all.
 */
function triesOfOtherStops(record, own, at) {
  const last = isRecordObject(record.limitRestart) ? record.limitRestart : null
  if (last === null || restartWasMade(last)) return []
  return triesOnRecord(record)
    .filter((made) => made !== own && at - (triedFor(made)?.untilMs ?? 0) < RESET_GRACE_MS)
    .map(({ limitAt, resetsAt, refusedUntil, guess, at: madeAt, tries, first, told, stop }) => ({ limitAt, resetsAt, refusedUntil, ...(guess ? { guess } : {}), at: madeAt, tries, first, ...(told ? { told } : {}), stop: isRecordObject(stop) ? { at: stop.at } : null }))
}

/** Is this a try of a restart that was made for the last Enter (`enterAt`), and is that still about this limit? Not after the end it was made for. */
const isTryOfEnter = (made, record, limit) => made.enterAt === record.lastEnterAt && limit.atMs < (triedFor(made)?.untilMs ?? 0)
/** Was every try of a restart made for this limit, and is none known to have gone out? */
function outOfTries(record, limit, at, refusals) {
  const made = triesFor(record, limit, at, false, refusals)
  return made !== null && !restartWasMade(made) && made.tries >= LIMIT_RESTART_TRIES
}
/** By the files alone, is another login signed in than the one at the stop, and one that nobody refused? As loginNow says it.
 *  Null: nothing says yet whose stop it is, as at the first look at it (recordLimitAccount writes it down after that). */
function otherLoginNow(row, ctx, asked) {
  const back = backOnStopLogin(row, ctx, asked)
  if (back !== false) return loginAnswer(row, ctx, back)
  if (typeof asked.account !== 'string' && typeof asked.login !== 'string' && !refusalAt(asked.refusals, asked.stopAtMs)?.who) return null
  // Only the daemon knows the login of that stop.
  if (typeof asked.account !== 'string' && typeof asked.login === 'string') return daemonLoginSince(row, ctx, { ...asked, enterLogin: asked.login, enterAccount: null, enterLimitAtMs: asked.stopAtMs })
  const { raw } = accountFileOf(row, ctx)
  if (raw !== null && loginTokenOf(raw) === null) return { changed: false, why: 'no_login_in_account_file' }
  if (typeof asked.account === 'string' && accountFileIs(row, ctx, asked.account) && !noteIsWrong(row, ctx, asked)) return { changed: false, why: 'the_same_login' }
  return { changed: true }
}

/** The restarts tried in the last USAGE_LIMIT_FRESH_MS, as they are on disk, the failed ones too. Those (`recentFailed`) do not count
 *  for a stop that is proven to be another one: it has its own (triesFor). One that went out counts for every stop, else a session
 *  that is refused on two logins in turn is restarted without end. */
function recentRestarts(made, limit, refusals, at) {
  const [tried, failed] = [made?.recent, made?.recentFailed].map((list) => (Array.isArray(list) ? list : []))
  const over = failed.length > 0 && anotherStop(made, limit, refusals) ? failed : []
  return tried.filter((value) => isoMs(value) !== null && at - isoMs(value) < USAGE_LIMIT_FRESH_MS && !over.includes(value))
}

/**
 * May this agent be restarted for this limit now (`due`)? Once per limit (triesFor), and again only when that restart did not
 * bring it back, LIMIT_RESTART_RETRY_MS later, LIMIT_RESTART_TRIES in all. `more`: is a try left, due or not? `made`: the last of them.
 */
function restartsLeft(record, limit, at, byReset) {
  const made = triesFor(record, limit, at, byReset)
  if (made === null) return { due: true, more: true, tries: 0, made }
  const tries = Number.isInteger(made.tries) ? made.tries : LIMIT_RESTART_TRIES
  const madeAtMs = isoMs(made.at)
  const more = made.back !== true && tries < LIMIT_RESTART_TRIES && madeAtMs !== null
  return { due: more && at - madeAtMs >= LIMIT_RESTART_RETRY_MS, more, tries, made }
}
/** Did this limit's last restart not go out, as far as is known (restartWasMade), and is there a try left that is not due yet? */
function triesAhead(record, limit, at) {
  const { due, more } = restartsLeft(record, limit, at, true)
  return isRecordObject(record?.limitRestart) && !restartWasMade(record.limitRestart) && !due && more
}
/** The answer until that try is due. Claude Code's note first: while it stands the Restart button is refused too. */
function nextTryLater(row, ctx, why, pressedAtMs = null) {
  const held = pluginSkipped(row, { fs: ctx.fs, now: ctx.now(), env: ctx.env })
  return held ? heldOutcome(held, why, pressedAtMs) : { outcome: 'restart_due', reason: why, failed: true, ...(pressedAtMs !== null ? { pressedAtMs } : {}) }
}

/** Too little of a check up left to begin a restart (LIMIT_RESTART_MIN_MS): a later look makes it. */
const noTimeFor = (opts, at) => typeof opts.deadlineAt === 'number' && opts.deadlineAt - at < LIMIT_RESTART_MIN_MS

/** Restarted a moment ago by its owner, an update or the sweep: it is starting, and has shown no screen yet. Also where the
 *  Helper was cut off in the middle of that restart: it may have gone out. Not one that is known to have failed. */
function startedJustNow(row, ctx, at) {
  return restartTimes(row, ctx, at).some(({ ms, out }) => out !== false && at - ms < LIMIT_RESTART_GRACE_MS)
}

/**
 * The answer for a restart that waits for Claude Code: one that is due, with the owner's words for the wait
 * (freeLimitResult). They end on the Restart button and not on trying Fix again: after an Enter the same limit
 * answered a check up plans no limit step (that refusal holds the login proof), so only the sweep's own look, or
 * Restart, reaches the restart. `pressedAtMs`: only an Enter of this same look.
 * @param {{ why: string, untilMs: number }} held lib/agent-restart.mjs pluginSkipped
 */
function heldOutcome(held, why, pressedAtMs) {
  const words = `${held.why.replace(/ Please try again after that\.$/, '')} If it is still stopped after that, tap Restart.`
  return { outcome: 'restart_due', reason: why, held: words, ...(pressedAtMs !== null ? { pressedAtMs } : {}) }
}

/**
 * A restart on the new login that is due now and held: Claude Code leaves HOAI out for some minutes after a slow
 * start, so a session started now would hear nobody (lib/agent-restart.mjs pluginSkipped, which first takes that
 * note away where it can). The restart authority refuses such a restart, and asked only there the refusal cost
 * one of the three tries, the half hour to the next and, after an Enter the same limit answered, the login proof.
 * So it is asked before anything is spent, as the check up does before it spends a restart. The answer is a
 * restart that is due (heldOutcome): the caller writes nothing and tells the owner nothing, and the next look asks
 * again.
 * Null: no restart is due here, or nothing holds it.
 */
function restartHeld(row, ctx, { record, limit, why, byReset = false, pressedAtMs = null }) {
  const at = ctx.now()
  if (!restartsLeft(record, limit, at, byReset).due) return null
  const held = pluginSkipped(row, { fs: ctx.fs, now: at, env: ctx.env })
  if (!held) return null
  ctx.log?.(`limit-watch ${row.assistantId}: the login changed and ${why}, but ${heldUntil(held)}; not restarted now, and no try is written`)
  return heldOutcome(held, why, pressedAtMs)
}

/** The log's words for Claude Code's note (pluginSkipped). */
const heldUntil = (held) => `Claude Code leaves HOAI out until ${iso(held.untilMs)} after a slow start`

/**
 * The same limit answered an Enter, and a check up has too little time left to begin the restart that follows. The
 * login proof is not written off for a restart nobody made: a later look finds that refusal again
 * (loginProofMissedLater), which holds every key meanwhile, and makes it. Null: there is time, or no restart is due.
 * `late`: the check up's words for it (freeLimitResult).
 */
function restartLate(row, ctx, opts, { record, limit, why, pressedAtMs = null }) {
  const at = ctx.now()
  if (!noTimeFor(opts, at) || !restartsLeft(record, limit, at, true).due) return null
  ctx.log?.(`limit-watch ${row.assistantId}: the login changed and ${why}, but this check up has no time left for a restart; nothing is written off, and the next look makes it`)
  return { outcome: 'restart_due', reason: why, late: true, ...(pressedAtMs !== null ? { pressedAtMs } : {}) }
}

/**
 * Restart the agent on the new login. Spent on disk before the act, like the Enter: a watcher killed after
 * this line never restarts it for that limit again at once, and a record that did not land allows nothing.
 * ONE write says all of it: the try, the login it is made on, and with `byReset` (after an Enter the same limit answered) the
 * login proof, which that try writes off only once it is known to have gone out, or as the last one (proofOffOf). So wherever
 * this watcher is stopped, the next look finds the tries that are left. A second write says how it ended.
 * Null when no restart was made (not due, no record, no time left, or refused by the agent's own restart
 * authority): the caller then says what it would have said without one. `stop`: observeLimit's.
 * `later`: a later look finds this refusal again, so what holds the restart now (Claude Code's note, pluginSkipped; the time a
 * check up has left; no other login) only puts it off, and nothing is written. Only the refusal after an Enter may be one that
 * no later look would know (freeLimitFor noteRefusal): that restart is made now or not at all, and the caller says so: null.
 * The note is asked before the time, so a check up names that wait and not its own deadline: the Restart button
 * would be refused for it too.
 * `enterLook`: false when `pressedAtMs` is the Enter of an earlier look.
 * `login` (loginNow): asked before anything is written, once the note and the time allow the restart. The look that
 * asks for this restart may have had the reader's answer of the look before, so the login is read again now. No other
 * login than at the stop: nothing is restarted and no try is written. The answer is then `limited`, which is what a
 * look says of a login at its limit, with why (`noLogin`, for a check up's words); after an Enter of this look it is
 * null, and the caller says what that Enter did. Not given: the caller asked just now.
 * That read takes seconds, so `stillDue` (the caller's own reasons to wait, as an answer, or null), the note and the
 * time are asked again after it.
 * And once more RIGHT BEFORE THE ACT, with the try on the disk: the note, the time, and by the files (`asked`: backOnStopLogin's)
 * the login. It must be the one this look decided on, and one nobody refused. Else its owner switched during that write, the
 * try is taken back, and the next look decides anew. A try that cannot be taken back stays spent.
 * The agent's own restart authority asks for the note and the login again, after its look at the agent's processes and before it
 * wakes anything, and for the login in the same step as each start (lib/agent-relaunch.mjs relaunchOnNewLogin): with the note up
 * or another login there, nothing is started, and the try is taken back too. Once a first start was handed over it counts.
 */
async function restartOnNewLogin(row, ctx, opts, { record: before, limit, stop, why, asked, byReset = false, later = true, pressedAtMs = null, enterLook = true, login = null, stillDue = null }) {
  const id = row.assistantId
  // A proof written off with an earlier try that did not go out is not in force (proofOffOf), and must not come into force
  // with this one.
  const { loginProofOff: _notInForce, ...clean } = before
  const record = proofOffOf(before) === null ? clean : before
  const left = restartsLeft(record, limit, ctx.now(), byReset)
  if (!left.due) return null
  const pressed = enterLook ? pressedAtMs : null
  const saidPressed = pressed !== null ? { pressedAtMs: pressed } : {}
  /** What holds this restart now, Claude Code's note or the time left, as `{ out, what }`: the answer for the caller. Null: nothing. */
  const notYet = () => {
    const held = pluginSkipped(row, { fs: ctx.fs, now: ctx.now(), env: ctx.env })
    if (held) return { out: later ? heldOutcome(held, why, pressed) : null, what: heldUntil(held) }
    if (!noTimeFor(opts, ctx.now())) return null
    return { out: byReset && later ? { outcome: 'restart_due', reason: why, late: true, ...saidPressed } : null, what: 'this check up has no time left for a restart' }
  }
  const putOff = (wait, spent = 'no try is written') => {
    ctx.log?.(`limit-watch ${id}: the login changed and ${why}, but ${wait.what}; ${later ? `not restarted now, and ${spent}` : 'that restart is not made: the login proof is written off, so only the reset counts'}`)
    return wait.out
  }
  /** No other login is there to restart it on, or nobody can say so: the answer for the caller. */
  const noLogin = (whyNot) => {
    if (whyNot === ACCOUNT_QUESTION) return { outcome: 'not_pressed', reason: 'account_pending' }
    if (pressed !== null) return byReset && later ? { outcome: 'restart_due', reason: why, noLogin: whyNot, ...ownLoginOf(row, ctx), ...saidPressed } : null
    return { outcome: 'limited', noLogin: whyNot, ...ownLoginOf(row, ctx) }
  }
  /** The record with no try of this restart: where no later look knows this refusal, the proof is written off with nothing made. */
  const untried = later ? record : writtenOff(record, limit)
  const putBack = () => {
    try {
      return writeWatchRecord(ctx.home, ctx.fs, id, untried) === true
    } catch {
      return false
    }
  }
  const wait = notYet()
  if (wait) return putOff(wait)
  if (login) {
    const sure = await login()
    if (sure?.changed === false) {
      // On the daemon's word this can stand at every look until the reset: said once for each refusal and reason.
      const said = isRecordObject(record.noLoginSaid) ? record.noLoginSaid : null
      if (!(said?.limitAt === iso(limit.atMs) && said.why === sure.why)) {
        ctx.log?.(`limit-watch ${id}: the login changed and ${why}, but no other login is read at this moment (${sure.why}); not restarted, and no try is written`)
        try {
          writeWatchRecord(ctx.home, ctx.fs, id, { ...record, noLoginSaid: { limitAt: iso(limit.atMs), why: sure.why } })
        } catch {
          // Said again at the next look.
        }
      }
      return noLogin(sure.why)
    }
    const moved = stillDue?.() ?? null
    if (moved) return later ? moved : null
    const again = notYet()
    if (again) return putOff(again)
  }
  const at = ctx.now()
  const on = signedInNow(row, ctx)
  if (on.known && on.login === null && asked.signedIn?.login) {
    // Its owner signed out since this look began. Where the file named nobody then either it says nothing.
    ctx.log?.(`limit-watch ${id}: the login changed and ${why}, but nobody is signed in any more; not restarted, and no try is written`)
    return noLogin('no_login_in_account_file')
  }
  // What the daemon named for that stop at the first try stands: it writes its record again at each refusal.
  const stopOn = (record.limitRestart?.stop?.at === stop.at ? record.limitRestart.stopOn : null) ?? asked.stopOn ?? null
  // The tries of one stop count for as long as the login it is of is refused, by whatever refusal of it lasts longest.
  const refusals = refusalsOf(record)
  const recent = [...recentRestarts(record.limitRestart, limit, refusals, at), iso(at)].slice(-LIMIT_RESTART_TRIES)
  const recentFailed = (Array.isArray(record.limitRestart?.recentFailed) ? record.limitRestart.recentFailed : []).filter((value) => recent.includes(value))
  const stopsAt = refusalAt(refusals, limit.atMs)
  const end = lastEnd([
    { untilMs: limit.untilMs, guessOf: limit.resetsAtMs === null ? limit.atMs : null }, ...(stopsAt !== null ? [endOf(stopsAt, refusals)] : []),
    ...(left.made !== null ? [{ untilMs: triedFor(left.made)?.untilMs ?? 0, guessOf: isoMs(left.made.guess) }] : []),
  ])
  const otherStops = triesOfOtherStops(record, left.made, at)
  const claudePid = agentStateNow(row, ctx, at)?.claudePid ?? null
  const made = { limitAt: iso(limit.atMs), resetsAt: limit.resetsAtMs !== null ? iso(limit.resetsAtMs) : null, refusedUntil: iso(end.untilMs), ...(end.guessOf !== null ? { guess: iso(end.guessOf) } : {}), at: iso(at), tries: left.tries + 1, first: left.made?.first ?? iso(limit.atMs), ...(byReset ? { enterAt: record.lastEnterAt } : {}), why, stop, recent, ...(recentFailed.length > 0 ? { recentFailed } : {}), ...(stopOn ? { stopOn } : {}), ...(on.login ? { login: on.login } : {}), ...(claudePid !== null ? { claudePid } : {}), ...(otherStops.length > 0 ? { otherStops } : {}) }
  const save = (next) => {
    try {
      return writeWatchRecord(ctx.home, ctx.fs, id, next) && readWatch(ctx.home, ctx.fs).file?.agents?.[id]?.limitRestart?.at === made.at
    } catch {
      return false
    }
  }
  if (!save({ ...(byReset ? writtenOff(record, limit, later ? made.at : null) : record), limitRestart: made })) {
    ctx.log?.(`limit-watch ${id}: the restart could not be recorded on disk; not restarted`)
    // Nothing went out, and a later look finds that refusal again. The try may be on the disk all the same, with only the read
    // back held up: it is taken back.
    putBack()
    return byReset && later ? { outcome: 'restart_due', reason: why, unsaved: true, ...saidPressed } : null
  }
  /** The try is taken back, with the login proof as it was. */
  const undo = () => {
    if (putBack()) return true
    ctx.log?.(`limit-watch ${id}: that restart did not go out, and its try could not be taken back: it counts as one`)
    return false
  }
  const stopped = notYet()
  if (stopped) return putOff(stopped, undo() ? 'its try is taken back' : 'its try counts')
  /** Why this restart is not to be made any more: the login, or the account question, which came up since (freeLimitFor). */
  const notAnyMore = () => (accountQuestionStands(row, ctx) ? ACCOUNT_QUESTION : loginMoved(row, ctx, { on, asked }))
  const movedTo = notAnyMore()
  if (movedTo !== null) {
    ctx.log?.(`limit-watch ${id}: the login changed and ${why}, but right before the restart ${movedTo === ACCOUNT_QUESTION ? 'Claude Code asks its owner which account to go on with' : `it is not the login that was asked about any more (${movedTo})`}; not restarted, and the next look asks again`)
    undo()
    return noLogin(movedTo)
  }
  ctx.log?.(`limit-watch ${id}: the login changed and ${why}; restarting it on the new login (try ${made.tries})`)
  let out
  try {
    out = await ctx.restart(row, { ...(typeof opts.deadlineAt === 'number' ? { deadlineAt: opts.deadlineAt } : {}), loginMoved: notAnyMore })
  } catch (err) {
    out = { ok: false, back: false, message: String(err?.message ?? err).slice(0, 200) }
  }
  ctx.log?.(`limit-watch ${id}: restart ${out.ok ? (out.back ? 'brought it back' : `made, not back yet (${out.message})`) : `FAILED (${out.message})`}`)
  if (out.ok !== true) {
    const note = isRecordObject(out.held) && typeof out.held.why === 'string' && Number.isFinite(out.held.untilMs) ? out.held : null
    if (note && undo()) {
      // Refused for Claude Code's note, which came up after this look asked: nothing was restarted.
      ctx.log?.(`limit-watch ${id}: that restart was refused because Claude Code leaves HOAI out until ${iso(note.untilMs)} after a slow start; its try is not counted${byReset && later ? ', and the login proof is as it was' : ''}`)
      return later ? heldOutcome(note, why, pressed) : null
    }
    if (typeof out.moved === 'string' && undo()) {
      ctx.log?.(`limit-watch ${id}: that restart was not made because ${out.moved === ACCOUNT_QUESTION ? 'Claude Code asks its owner which account to go on with' : `the login changed meanwhile (${out.moved})`}; its try is not counted`)
      return noLogin(out.moved)
    }
    // Known to have failed: no session was started on the new login, so the login proof is good for the tries that are left.
    const failed = { ...made, failed: true, recentFailed: [...recentFailed, made.at] }
    const triesLeft = later && made.tries < LIMIT_RESTART_TRIES
    if (!save({ ...(!byReset ? record : triesLeft ? clean : writtenOff(record, limit)), limitRestart: failed })) ctx.log?.(`limit-watch ${id}: that restart did not go out, but that could not be written`)
    if (byReset && triesLeft) {
      ctx.log?.(`limit-watch ${id}: no restart went out; the login change still counts, and the next try is half an hour away`)
      return nextTryLater(row, ctx, why, pressed)
    }
    // The caller goes on with its own record and writes it with its notice: the try stays spent in it.
    if (record !== before) delete before.loginProofOff
    before.limitRestart = failed
    return null
  }
  const { otherStops: _over, ...gone } = made
  const next = { ...(byReset ? writtenOff(record, limit) : record), limitRestart: { ...gone, back: out.back === true } }
  if (!save(next)) ctx.log?.(`limit-watch ${id}: the restart went out, but its result could not be written`)
  const refused = out.back !== true && out.refused ? out.refused : null
  const outcome = out.back === true ? 'restarted' : refused ? 'still_limited' : 'restart_failed'
  const told = refused ? { atMs: limit.atMs, resetsAtMs: refused.resetsAtMs ?? null } : limit
  const restartedAt = iso(out.restartedAtMs ?? at)
  // It came up on the account question: its own card in the chat says so (lib/account-card.ts), and "it is back" would not be so.
  if (out.asksOwner) return { outcome, reason: why, how: 'login_changed', asksOwner: true, restartedAtMs: out.restartedAtMs ?? at }
  try {
    notifyOnce(ctx, row, next, noticeFor(row, told, 'login_changed', outcome, { restartedAt, pressedAt: pressedAtMs !== null ? iso(pressedAtMs) : null }))
  } catch (err) {
    ctx.log?.(`limit-watch ${id}: the restart went out, but the owner notice could not be written: ${String(err?.message ?? err).slice(0, 200)}`)
  }
  return { outcome, reason: why, how: 'login_changed', restartedAtMs: out.restartedAtMs ?? at }
}

/** The person behind the names this watcher has for the login the account file names now, kept in memory only: a stop
 *  the daemon names later is then known to be this person's, or not (oldSessionStill). Never throws. */
function learnLogin(row, ctx, accountFile = accountFileOf(row, ctx).raw) {
  try {
    const [id, login] = [accountIdIn(accountFile), loginTokenOf(accountFile)]
    if (id !== null && login !== null) for (const named of [stopLoginName(login), refusedLoginName(login)]) ctx.readAccount?.logins?.set(named, id)
  } catch {
    // Caught half written: the next look.
  }
}

/** The login the account file names at this moment, by the list's name of it (null: nobody, or no file). `known`: it could be read. */
function signedInNow(row, ctx) {
  const { raw, unreadable } = accountFileOf(row, ctx)
  return { known: !unreadable && readsWhole(raw), login: refusedLoginName(loginTokenOf(raw)) }
}
/** Right before an Enter or a restart: why it must not go out on the login that is signed in now, or null. `on`: the one it was
 *  decided on. */
function loginMoved(row, ctx, { on, asked }) {
  const back = limitedLogin(row, ctx, asked)
  if (back) return back.why
  const left = leftLogin(signedInNow(row, ctx), on)
  return left === 'login_moved' && typeof asked.account === 'string' && accountFileIs(row, ctx, asked.account) ? 'the_same_login' : left
}
/** Why the login signed in now (signedInNow) is not the one of a moment ago, `on`, any more, or null. */
function leftLogin(now, on) {
  if (!now.known) return 'account_file_unreadable'
  if (now.login === on.login) return null
  return now.login === null ? 'no_login_in_account_file' : 'login_moved'
}

/**
 * The time a stop on the login proof goes by in what its owner is told, for each is told once, however often its login is refused:
 * that of an earlier stop kept with the restarts that failed, unless this one is proven to be another (anotherStop). Else the refusal
 * that goes with the tries made for this one (`first`). Until the agent works again (keepStop, or that refusal was answered) or
 * somebody starts a session: then it is told once more, also where nobody can say whose stop it is.
 */
function toldStopAt(record, limit, stop, at) {
  const own = iso(limit.atMs)
  const refusals = refusalsOf(record)
  const session = refusalAt(refusals, limit.atMs)?.session ?? null
  const over = (time) => {
    const one = refusalAt(refusals, isoMs(time))
    return one !== null && (one.answered || (one.session !== null && session !== null && one.session !== session))
  }
  const first = triesFor(record, limit, at, false)?.first
  const told = first && !over(first) ? first : null
  // The stop that an Enter was pressed for may be a later message, refused after the first of these tries.
  if (stop && stop.at !== own && !over(stop.at) && !anotherStop({ limitAt: stop.at }, limit, refusals)) return told !== null && told < stop.at ? told : stop.at
  return told ?? own
}
/** The record with that time in the tries made for this stop, and that its owner was told of them (`told`): the next refusal goes by both. */
function toldFrom(record, limit, at, stopAt, session) {
  const made = triesFor(record, limit, at, false)
  if (made === null) return record
  const [last, ...otherStops] = triesOnRecord(record).map((one) => (one === made ? { ...one, first: stopAt, told: { session, refusedAt: iso(limit.atMs) } } : one))
  return { ...record, limitRestart: { ...last, ...(otherStops.length > 0 ? { otherStops } : {}) } }
}
/** The session that was refused then: as its request names it, else as the transcript is called. */
const sessionRefused = (record, limit, transcriptPath) => refusalAt(refusalsOf(record), limit.atMs)?.session ?? String(transcriptPath).split(/[\\/]/).at(-1).replace(/\.jsonl$/, '')
/** Was its owner told already that none of these tries went out? However often a message was answered and the next one refused since, with the same
 *  tries (`told` in them: which session was refused, and when). It is news again where another session is refused now, for somebody started one, or
 *  where the agent went on answering for WORKED_AGAIN_MS since. So it is where that cannot be read: told once more is better than never. */
function toldOfTries(ctx, record, limit, session, transcriptPath) {
  const told = triesFor(record, limit, ctx.now(), false)?.told
  if (!isRecordObject(told) || told.session !== session) return false
  // Since the last refusal its owner was told of, whichever login it was of.
  const atWorkMs = longestAtWork(ctx.fs, transcriptPath, latest(...triesOnRecord(record).map((made) => isoMs(made.told?.refusedAt))))
  return atWorkMs !== null && atWorkMs < WORKED_AGAIN_MS
}

/**
 * Every try of a restart was made for this limit, and none went out. Its owner is told that, and that their own Restart helps:
 * once for the stop (toldStopAt) and for these tries (toldOfTries), and not where they were asked for that already.
 */
function couldNotRestart(row, ctx, record, { limit, stop, transcriptPath, pressedAtMs = null, enterAtMs = null }) {
  const id = row.assistantId
  const made = triesFor(record, limit, ctx.now(), false)
  if (made?.told?.refusedAt !== iso(limit.atMs)) {
    try {
      const session = sessionRefused(record, limit, transcriptPath)
      const before = toldOfTries(ctx, record, limit, session, transcriptPath)
      const stopAt = made?.told && !before ? iso(limit.atMs) : toldStopAt(record, limit, stop, ctx.now())
      const asked = (Array.isArray(record.notified) ? record.notified : []).some((key) => ['not_taken', 'cannot_press', 'not_restarted'].some((how) => `${key}:`.startsWith(`${id}:${stopAt}:${how}:`)))
      const told = toldFrom(record, limit, ctx.now(), stopAt, session)
      if (before || asked) writeWatchRecord(ctx.home, ctx.fs, id, told)
      else notifyOnce(ctx, row, told, noticeFor(row, { atMs: isoMs(stopAt), resetsAtMs: limit.resetsAtMs }, 'login_changed', 'not_restarted', { pressedAt: enterAtMs !== null ? iso(enterAtMs) : null }))
    } catch (err) {
      ctx.log?.(`limit-watch ${id}: no restart went out, and the owner notice could not be written: ${String(err?.message ?? err).slice(0, 200)}`)
    }
  }
  return { outcome: 'cannot_restart', ...(pressedAtMs !== null ? { pressedAtMs } : {}) }
}

/** The first look that saw the new login for this limit, kept: the session's own time to come back counts from it. */
function noteLoginBack(row, ctx, seen, record) {
  if (!seen.limit || !canRestartOn(ctx, seen.usage.how)) return record
  const at = ctx.now()
  const limitAt = iso(seen.limit.atMs)
  const sinceMs = record.loginBack?.limitAt === limitAt ? isoMs(record.loginBack.at) : null
  if (sinceMs !== null && sinceMs <= at) return record
  const next = { ...record, loginBack: { limitAt, at: iso(at) } }
  try {
    return writeWatchRecord(ctx.home, ctx.fs, row.assistantId, next) ? next : record
  } catch {
    return record
  }
}

/** When the session's transcript was last written, or null. */
const writtenAt = (ctx, seen) => (seen.transcriptPath ? (ctx.fs.stat(seen.transcriptPath)?.mtimeMs ?? null) : null)

/** What the agent's daemon says of its session, or null where that is old or its daemon is gone. */
function agentStateNow(row, ctx, at) {
  const state = row.pluginStateDir ? parseAgentState(ctx.fs.readFile(joinDir(row.pluginStateDir, AGENT_STATE_FILE_NAME)), row.assistantId) : null
  return isAgentStateFresh(state, { now: at, pidAlive: ctx.pidAlive ?? defaultPidAlive }) ? state : null
}

/**
 * For the seconds a read of the login takes, right before a restart that does not wait for a quiet session (its limit
 * screen was read as up, or the same limit just answered its Enter): called now, it gives the question to ask after
 * that read. Did the session begin to move since: its transcript was written, or its daemon names a turn it did not
 * name before? Somebody answered that screen by hand, or a message was taken up: no restart over that turn.
 */
function movingSince(row, ctx, seen) {
  const look = () => ({ writtenAtMs: writtenAt(ctx, seen), turn: agentStateNow(row, ctx, ctx.now())?.turnInFlight === true })
  const before = look()
  return () => {
    const now = look()
    return now.writtenAtMs !== before.writtenAtMs || (now.turn && !before.turn)
  }
}

/**
 * May this session be at work? Asked wherever no limit screen was read as up (one that is up holds the session
 * on a key). A turn can think for minutes with nothing in the transcript, so its daemon is asked first: a fresh
 * state that says a turn is in flight is a session at work. That flag is trusted because the daemon itself ends
 * a turn the limit refused (lib/limit-wake.ts), but a turn that was interrupted never gets its end: once neither
 * the transcript nor the daemon's activity moved for STALE_TURN_MS (the keep-alive sweep's own time for it) it
 * counts no more, or the agent would stay down for good. No tool of that turn can still be running then: a tool
 * call is an answer in the transcript, and an answer ends the limit this pass looks at.
 * With no turn in flight the transcript must be quiet: LIMIT_RESTART_QUIET_MS where the daemon's hooks vouch for
 * that, else LIMIT_RESTART_UNVOUCHED_QUIET_MS.
 */
function maybeAtWork(row, ctx, seen) {
  const at = ctx.now()
  const writtenAtMs = writtenAt(ctx, seen)
  const fresh = agentStateNow(row, ctx, at)
  if (fresh?.turnInFlight) {
    const movedAtMs = latest(writtenAtMs, fresh.lastActivityAtMs)
    if (movedAtMs === null || at - movedAtMs < STALE_TURN_MS) return true
  }
  const quietMs = fresh?.turnSignal === TURN_SIGNAL_HOOKS ? LIMIT_RESTART_QUIET_MS : LIMIT_RESTART_UNVOUCHED_QUIET_MS
  return typeof writtenAtMs === 'number' && at - writtenAtMs < quietMs
}

/**
 * No picker, or no way to see or press one: the session may be coming back by itself. Only once its grace
 * (noteLoginBack) is over and it is not at work (maybeAtWork) is the agent restarted.
 * `asked` (a check up) has no later look of its own, so there only the quiet counts. Null: say what is so
 * without a restart; `{ outcome: 'restart_due' }`: a later look makes it.
 */
async function restartWhenQuiet(row, ctx, opts, { seen, record, why, pressedAtMs = null }) {
  if (!canRestartOn(ctx, seen.usage.how)) return null
  const at = ctx.now()
  const limitAt = iso(seen.limit.atMs)
  // Its Enter closed the screen with nothing waiting: it is at its prompt, and answers the next message.
  if (record.limitClosedAt === limitAt) return null
  if (!restartsLeft(record, seen.limit, at, false).due) return null
  const sinceMs = record.loginBack?.limitAt === limitAt ? isoMs(record.loginBack.at) : null
  if (sinceMs === null) return null
  /** It may be coming back by itself, or be at work. Asked now, and again once the login was read (restartOnNewLogin). */
  const notQuiet = () => {
    const starting = startedJustNow(row, ctx, ctx.now())
    if (!((opts.asked !== true && ctx.now() - sinceMs < LIMIT_RESTART_GRACE_MS) || starting || maybeAtWork(row, ctx, seen))) return null
    ctx.log?.(`limit-watch ${row.assistantId}: the login changed but ${why}; it is restarted if it does not come back by itself`)
    return { outcome: 'restart_due', reason: why, ...(starting ? { starting: true } : {}), ...(pressedAtMs !== null ? { pressedAtMs } : {}) }
  }
  return notQuiet() ?? restartOnNewLogin(row, ctx, opts, { record, limit: seen.limit, stop: seen.stop, why, asked: { ...askedOf(seen), record }, pressedAtMs, login: loginOfLook(row, ctx, { ...seen, record }, pressedAtMs), stillDue: notQuiet })
}

/** Write the owner notice for the daemon, once per key (the watch record remembers the last few). */
function notifyOnce(ctx, row, record, notice) {
  const { home, fs, log } = ctx
  const notified = Array.isArray(record.notified) ? record.notified : []
  if (notified.includes(notice.key)) return record
  // Whole or nothing: the daemon drops a file it cannot parse, so it never sees half of one.
  writeWhole(fs, joinDir(row.stateDir, LIMIT_NOTICE_FILE_NAME), `${JSON.stringify({ schemaVersion: NOTICE_SCHEMA_VERSION, ...notice })}\n`)
  const next = { ...record, notified: [...notified, notice.key].slice(-NOTIFIED_KEEP) }
  const kept = writeWatchRecord(home, fs, row.assistantId, next)
  log?.(`limit-watch ${row.assistantId}: owner told (${notice.outcome}${notice.why ? `:${notice.why}` : ''})`)
  if (kept === false) log?.(`limit-watch ${row.assistantId}: the watch record could not be read; this notice may be told again`)
  return next
}

function noticeFor(row, limit, how, outcome, extra = {}) {
  const limitAt = iso(limit.atMs)
  const resetsAt = limit.resetsAtMs !== null ? iso(limit.resetsAtMs) : null
  const why = extra.why ?? null
  // Still limited is told once per reset time, not once per Enter: a token refresh that moves the
  // credential file again must not repeat it every hour.
  const key = outcome === 'still_limited' ? `${row.assistantId}:${resetsAt ?? limitAt}:still_limited` : `${row.assistantId}:${limitAt}:${outcome}${why ? `:${why}` : ''}`
  const notice = { key, outcome, how, why, limitAt, resetsAt, pressedAt: extra.pressedAt ?? null, ...(extra.restartedAt ? { restartedAt: extra.restartedAt } : {}) }
  // The agent's daemon may be older than this watcher: it stands on its limit, so nobody restarted it with the update. It drops
  // an outcome it does not know, so these two go out as one it does know, with a mark (parseLimitNotice): the first with words that
  // ask for the same tap, the second with words for the same state, that this login is refused, and until when.
  if (outcome === 'other_limit') return { ...notice, outcome: 'still_limited', otherLimit: true }
  return outcome !== 'not_restarted' ? notice : { ...notice, notRestarted: true, ...(notice.pressedAt !== null ? { outcome: 'not_taken' } : { outcome: 'cannot_press', why: 'screen_unclear' }) }
}

/**
 * Free ONE agent if, and only if, every gate says so. Returns the outcome:
 *   none | limited | waiting | cannot_press | no_picker | not_pressed | freed | closed | still_limited | not_taken
 *   restart_due | restarted | restart_failed | cannot_restart (only with ctx.restart, and only on the login proof)
 * @param {Record<string, any>} row an agent row (lib/agent-inventory.mjs listAgents)
 * @param {Record<string, any>} ctx
 * @param {{ deadlineAt?: number, asked?: boolean }} [opts] the checkup bounds the verify by its own deadline
 * @returns {Promise<{ outcome: string, reason?: string, how?: string | null, retryAtMs?: number | null, pressedAtMs?: number,
 *   answeredAtMs?: number, restartedAtMs?: number, held?: string, late?: boolean, starting?: boolean, noLogin?: string, ownLogin?: boolean,
 *   unsaved?: boolean, moved?: boolean, failed?: boolean }>} `held`: with restart_due, the restart waits for Claude Code and not for the session
 *   (restartHeld); `late`: it waits for a look with time for it (restartLate); `starting`: it waits for a session
 *   somebody restarted a moment ago (startedJustNow); `noLogin`, also with limited: no other login is signed in at this
 *   moment, with why (loginNow), and `ownLogin` where the agent has a login of its own; `unsaved`: its try could not be written down (restartOnNewLogin); `moved`: its session
 *   began to move after this look's Enter, while the login was read (movingSince); `failed`: its last try did not go out, before
 *   that Enter or after it, and the next one is due half an hour later (triesAhead)
 */
export async function freeLimitFor(row, ctx, opts = {}) {
  const { exec, now, sleep, log } = ctx
  const id = row.assistantId
  let seen = observeSettled(row, ctx)
  // Looks further apart than the reader keeps an answer (a sweep held up by other agents' restarts, say) find each
  // answer too old and start the next read: the change of login would never be seen. Only then is that read waited for.
  if (seen.accountRead === 'pending' && !seen.usage.back && ctx.readAccount?.expired?.(accountInput(row, ctx)) && typeof ctx.readAccount.fresh === 'function') {
    try {
      await ctx.readAccount.fresh(accountInput(row, ctx), seen.atMs)
      await ctx.keepOnline?.()
    } catch {
      // Seen as it is.
    }
    seen = observeSettled(row, ctx)
  }
  if (!seen.limit) keepAccountRead(row, ctx)
  if (seen.limit !== null && seen.watchState !== 'ok' && seen.watchState !== 'missing') {
    // What was pressed, tried and refused before cannot be read at this look, and whatever it wrote would take the place of
    // that. So it does nothing at all, and the next look reads again.
    log?.(`limit-watch ${id}: the watch record could not be read; nothing pressed, restarted or written at this look`)
    return { outcome: 'waiting', retryAtMs: seen.atMs + LIMIT_ENTER_MIN_INTERVAL_MS, unread: true }
  }
  let record = seen.record ?? {}
  // THE ACCOUNT QUESTION IS ITS OWNER'S (lib/watcher-account.mjs). A login change is this pass's own proof that usage is back, and it
  // is also what brings that question up: while it stands no key goes out and no session is ended, or the card in the chat would
  // ask about a session that is gone. Asked before anything here is pressed, restarted, written off or told.
  dropEndedAccountStop(row, ctx)
  const asking = () => accountQuestionStands(row, ctx)
  const leftToOwner = () => {
    log?.(`limit-watch ${id}: Claude Code asks which account to go on with; only the owner answers that, so nothing is pressed or restarted`)
    return { outcome: 'not_pressed', reason: 'account_pending' }
  }
  if (seen.limit !== null && asking()) return leftToOwner()
  if (seen.limit !== null && accountStartHeld(row, ctx)) {
    log?.(`limit-watch ${id}: its start is held on Claude Code's question which account to go on with; another start would only ask again`)
    return { outcome: 'not_pressed', reason: 'account_held' }
  }
  const restarted = seen.limit !== null && restartedSince(row, ctx, seen.limit)
  const byHand = seen.limit !== null && !restarted ? startedByHand(row, ctx, record, seen.limit) : null
  const newSession = restarted || byHand !== null
  const resetPassed = seen.limit !== null && seen.limit.resetsAtMs !== null && seen.atMs - seen.limit.resetsAtMs >= RESET_GRACE_MS
  const connectedAgain = { outcome: 'none', reason: 'restarted_since' }
  if (newSession && !resetPassed) {
    // That refusal was the session's before: nothing is pressed, restarted, written off or told for it. Said once.
    const limitAt = iso(seen.limit.atMs)
    if (record.restartedSince?.limitAt !== limitAt || (byHand !== null && record.restartedSince.claudePid !== byHand)) {
      log?.(`limit-watch ${id}: it was restarted since that refusal and its connector is live; the refusal was the old session's, so nothing is pressed or restarted for it`)
      try {
        writeWatchRecord(ctx.home, ctx.fs, id, { ...record, restartedSince: { limitAt, ...(byHand !== null ? { claudePid: byHand } : {}) } })
      } catch {
        // Said again at the next look.
      }
    }
    return connectedAgain
  }
  if (seen.loginProofEnded) {
    // The episode is over: forget the spent proof, and the proof the last Enter was on.
    const { loginProofOff: _ended, lastEnterHow: _how, lastEnterResetsAt: _resets, lastEnterAccount: _account, lastEnterOwnRead: _own, lastEnterLogin: _login, lastEnterUnsure: _unsure, lastEnterStopAt: _stop, lastEnterRefusedAt: _refusal, lastEnterClaudePid: _pid, refusedClaude: _refused, ...rest } = record
    record = rest
    writeWatchRecord(ctx.home, ctx.fs, id, record)
    log?.(`limit-watch ${id}: the reset passed or it worked again; a login change counts as proof again`)
  }
  // The stop that Enter was pressed for still, or one of which nobody can say (oldSessionAfterEnter): the old session speaks for the old
  // login. A new one does not.
  const sameLimitLater = seen.loginProofMissedLater && !seen.refusedAfterRestart && canRestartOn(ctx, 'login_changed') && seen.sameStopAfterEnter
  // A last try that did not go out (restartOnNewLogin) has its next one half an hour later.
  const triesLater = sameLimitLater && triesAhead(record, seen.limit, now())
  /** The stop a restart is made for, and its owner is told of: after that Enter still the one it was pressed for. */
  const stop = seen.sameStopAfterEnter && enterStopAt(record) ? { at: enterStopAt(record), account: record.lastEnterAccount ?? null } : seen.stop
  /** What that Enter was pressed on (observeLimit's enterProof, as it kept it). */
  const proof = { ownRead: record.lastEnterOwnRead, account: record.lastEnterAccount, login: record.lastEnterLogin }
  /**
   * Was every try of a restart made for this limit, with none that went out, and is a login signed in that nobody refused? As
   * this look saw it, or because the last try failed at this very look: that one was asked right before it.
   */
  const cannotRestart = () => seen.triedOut?.changed === true || (seen.limit !== null && outOfTries(record, seen.limit, now()) && record.limitRestart.failed === true && (isoMs(record.limitRestart.at) ?? 0) >= seen.atMs)
  /** The Enter of an earlier look is told only where it was for this limit and nothing answered it since (lastEnterHow). It was where the login
   *  change is written off: with the last try after it, which may be of an earlier look. */
  const enterSinceStop = () => (record.lastEnterHow && (record.loginProofOff || sameResetAs(isoMs(record.lastEnterResetsAt), seen.limit.resetsAtMs)) ? isoMs(record.lastEnterAt) : null)
  /** Told once for each Enter that Claude still refuses after it, whatever reset it gives each time (`lastEnterTold`). */
  const stillLimited = (kept) => kept.lastEnterTold === kept.lastEnterAt ? kept : notifyOnce(ctx, row, { ...kept, lastEnterTold: kept.lastEnterAt }, noticeFor(row, { atMs: isoMs(kept.limitAt) ?? seen.limit.atMs, resetsAtMs: seen.limit.resetsAtMs }, 'login_changed', 'still_limited', { pressedAt: kept.lastEnterAt ?? null }))
  const sayCannotRestart = (pressedAtMs = null) => couldNotRestart(row, ctx, record, { limit: seen.limit, stop, transcriptPath: seen.transcriptPath, pressedAtMs, enterAtMs: pressedAtMs ?? enterSinceStop() })
  if (triesLater || (sameLimitLater && restartsLeft(record, seen.limit, now(), true).due)) {
    // That refusal may be many minutes old, and its restart was put off on what was so then (a session at work,
    // Claude Code's note, a check up out of time). It is made only on what is so now, and nothing here is spent: the
    // next look asks again.
    const why = 'the same limit answered its Enter'
    // Back on the login at its limit, signed out, or a read with no answer: a new session would be no better off.
    // This can stand at every look until the reset, so it is said once for each reason. The note of it names the
    // Enter it is for (lastEnterNoRestart): one left from an earlier Enter says nothing of this one.
    const noOtherLogin = (whyNot) => {
      if (record.lastEnterUnsure === false) record = stillLimited(record)
      const said = isRecordObject(record.lastEnterNoRestart) ? record.lastEnterNoRestart : null
      if (!(said?.at === record.lastEnterAt && said.why === whyNot)) {
        log?.(`limit-watch ${id}: ${why}, and no other login is read now (${whyNot}); not restarted, and nothing is written off`)
        try {
          writeWatchRecord(ctx.home, ctx.fs, id, { ...record, lastEnterNoRestart: { at: record.lastEnterAt, why: whyNot } })
        } catch {
          // Said again at the next look.
        }
      }
      return { outcome: 'limited', noLogin: whyNot, ...ownLoginOf(row, ctx) }
    }
    // What this look has at once. A read that has not answered yet says nothing either way: with looks two minutes
    // and more apart the reader never has an answer ready, so that is no "no". It is awaited below.
    const awaited = typeof ctx.readAccount?.fresh === 'function'
    if (seen.loginSinceEnter?.changed === false && !(awaited && NO_ANSWER_YET.includes(seen.loginSinceEnter.why))) return noOtherLogin(seen.loginSinceEnter.why)
    if (triesLater) return nextTryLater(row, ctx, why)
    const notNow = () => {
      if (startedJustNow(row, ctx, now())) {
        log?.(`limit-watch ${id}: the login changed and ${why}, but it was restarted a moment ago; it is restarted again only if it does not come back by itself`)
        return { outcome: 'restart_due', reason: why, starting: true }
      }
      if (maybeAtWork(row, ctx, seen)) {
        // A message after that refusal may be running.
        log?.(`limit-watch ${id}: the login changed but ${why}; it may be at work now, so it is not restarted yet`)
        return { outcome: 'restart_due', reason: why }
      }
      // The same for a restart Claude Code holds up and for a check up out of time: the proof is written off only with
      // the restart it is for. The note first: while it stands the Restart button is refused too, so the words name it.
      return restartHeld(row, ctx, { record, limit: seen.limit, why, byReset: true }) ?? restartLate(row, ctx, opts, { record, limit: seen.limit, why })
    }
    const putOff = notNow()
    if (putOff) return putOff
    // All of that says restart now. The login is asked once more, by a read begun at this very look (loginNow),
    // against what that Enter was pressed on.
    const sure = await loginNow(row, ctx, { proof, sinceMs: seen.atMs, enterLimitAtMs: isoMs(enterStopAt(record)), transcriptPath: seen.transcriptPath, record })
    if (sure?.changed === false) return noOtherLogin(sure.why)
    // That read is a run of the Claude CLI and takes seconds: a message may have reached the agent in them, or
    // somebody restarted it. Asked again, on the disk as it is now, before anything is written off.
    const since = notNow()
    if (since) return since
  }
  if (seen.loginProofMissedLater) {
    if (sameLimitLater) {
      // The try and the written off proof go to the disk together (restartOnNewLogin).
      const again = await restartOnNewLogin(row, ctx, opts, { record, limit: seen.limit, stop, why: 'the same limit answered its Enter', asked: { ...proof, stopAtMs: isoMs(enterStopAt(record)), transcriptPath: seen.transcriptPath, record, signedIn: seen.signedIn }, byReset: true, pressedAtMs: isoMs(record.lastEnterAt), enterLook: false })
      if (again) return again
    }
    // Option A, the miss seen late, with no restart left for it: from this refusal on, only the reset time counts. Told once.
    record = writtenOff(record, seen.limit, null, !seen.sameStopAfterEnter)
    writeWatchRecord(ctx.home, ctx.fs, id, record)
    log?.(`limit-watch ${id}: Claude refused again after the Enter on the login change; only the reset time counts now (${record.loginProofOff.until})`)
    if (sameLimitLater && cannotRestart()) return sayCannotRestart()
    record = stillLimited(record)
  }
  record = noteLoginBack(row, ctx, seen, record)
  // Decided at the observation's own time: the Windows proof ran for exactly that gate (observeLimit).
  const gate = (screen) => decideLimitFree({ now: seen.atMs, limit: seen.limit, usage: seen.usage, lastEnterAtMs: seen.lastEnterAtMs, keyPath: seen.keyPath, screen })

  const first = gate(undefined)
  if (first.act === 'none') return { outcome: 'none' }
  if (first.act === 'report' && first.reason === 'still_limited') {
    if (cannotRestart()) return sayCannotRestart()
    if (seen.stillRefused) record = stillLimited(record)
    // Back on the login that hit the limit after that: its owner is told so, by a check up, and nothing else helps.
    // The same where the reset has passed, while the login signed in now is refused until later: that is told once by itself
    // too, for the agent was to go on by now.
    if (typeof seen.refusedHere?.untilMs === 'number') record = notifyOnce(ctx, row, record, noticeFor(row, { atMs: seen.limit.atMs, resetsAtMs: seen.refusedHere.resetsAtMs }, 'reset_passed', 'other_limit'))
    const whyNot = (seen.triedOut ?? seen.refusedHere)?.why
    return { outcome: 'limited', ...(whyNot ? { noLogin: whyNot, ...ownLoginOf(row, ctx) } : {}) }
  }
  // The hour holds the key, never the restart: an Enter that could not be sent spends it too.
  if (first.act === 'wait') {
    const restarted = await restartWhenQuiet(row, ctx, opts, { seen, record, why: 'its Enter is spent for this hour' })
    if (restarted) return restarted
    if (cannotRestart()) return sayCannotRestart()
    return { outcome: 'waiting', retryAtMs: first.retryAtMs }
  }
  const how = seen.usage.how
  // On the login proof the owner is told of the STOP, once: after a restart that failed every refusal of the old
  // session has a time of its own (observeLimit's oldStop), and each was one more notice asking for the same tap.
  // A reset that passed is news, and no restart is made on it: that one is told for the refusal it follows.
  const cannotPressAt = how === 'login_changed' ? { ...seen.limit, atMs: isoMs(toldStopAt(record, seen.limit, seen.stop, seen.atMs)) ?? seen.limit.atMs } : seen.limit
  // Nor is the tap asked for again where the owner read for this stop that no restart worked (couldNotRestart).
  const tellCannotPress = (why) => {
    if (how === 'login_changed' && Array.isArray(record.notified) && record.notified.includes(`${id}:${iso(cannotPressAt.atMs)}:not_restarted`)) return
    notifyOnce(ctx, row, record, noticeFor(row, cannotPressAt, how, 'cannot_press', { why }))
  }
  if (first.act === 'report') {
    // After the reset, with no screen to read: nothing says that the old session still stands, so its owner is not asked to
    // restart an agent that is connected.
    if (newSession) return connectedAgain
    const why = seen.keyPath.reason === 'no_tmux' || seen.keyPath.reason === 'no_console' ? seen.keyPath.reason : 'unsupported'
    const restarted = await restartWhenQuiet(row, ctx, opts, { seen, record, why: `no key can be pressed here (${why})` })
    if (restarted) return restarted
    tellCannotPress(why)
    return { outcome: 'cannot_press', reason: why }
  }

  // A console is never read unless this observation proved it (belt and braces for the gate above).
  if (seen.keyPath.kind === 'console' && !seen.consoleProven) {
    log?.(`limit-watch ${id}: the console was not proven in this look; nothing read or pressed`)
    return { outcome: 'not_pressed', reason: 'console_unproven' }
  }
  // Usage is back and nothing has been read yet: read the screen.
  const screen = await readAgentScreen(seen.keyPath, { exec })
  if (!screen.ok) {
    if (newSession) return connectedAgain
    const restarted = await restartWhenQuiet(row, ctx, opts, { seen, record, why: `its screen could not be read (${screen.why})` })
    if (restarted) return restarted
    tellCannotPress(screen.why)
    return { outcome: 'cannot_press', reason: screen.why }
  }
  const read = readLimitScreen(screen.text)
  const decided = gate(read)
  // Up, and no stop is written down yet: a restart would end the question and ask it anew.
  if (decided.act !== 'press' && accountQuestionOn(screen.text)) return leftToOwner()
  if (decided.act !== 'press') {
    if (UNSAFE_DIALOG_REASONS.includes(read.reason)) {
      // The picker is up but the pointer is not on the safe choice: no key. On the login proof a restart
      // needs no choice at all; without one the owner is told. Not on top of a restart made a moment ago by somebody
      // else: that session is starting, and it is restarted only if it is still stopped once its time is over.
      const unsafe = `its limit screen is not safe to press (${read.reason})`
      /** Asked now, and again once the login was read (restartOnNewLogin): somebody may restart it in those seconds. */
      const starting = () => {
        if (!startedJustNow(row, ctx, now())) return null
        log?.(`limit-watch ${id}: the login changed and ${unsafe}, but it was restarted a moment ago; it is restarted again only if it does not come back by itself`)
        return { outcome: 'restart_due', reason: unsafe, starting: true }
      }
      const justStarted = canRestartOn(ctx, how) && restartsLeft(record, seen.limit, now(), false).due ? starting() : null
      if (justStarted) return justStarted
      const moving = movingSince(row, ctx, seen)
      const stillDue = () => {
        const began = starting()
        if (began || !moving()) return began
        log?.(`limit-watch ${id}: the login changed and ${unsafe}, but its session began to move just now; the next look asks again`)
        return { outcome: 'restart_due', reason: unsafe }
      }
      const restarted = canRestartOn(ctx, how) ? await restartOnNewLogin(row, ctx, opts, { record, limit: seen.limit, stop: seen.stop, why: unsafe, asked: askedOf(seen), login: loginOfLook(row, ctx, seen), stillDue }) : null
      if (restarted) return restarted
      tellCannotPress(noticeWhyForScreen(read.reason))
      return { outcome: 'cannot_press', reason: read.reason }
    }
    // Not the picker (an idle prompt, the auto continue line): nothing is stuck on a key.
    if (newSession) return connectedAgain
    const restarted = await restartWhenQuiet(row, ctx, opts, { seen, record, why: `its limit screen is not up (${read.reason})` })
    if (restarted) return restarted
    if (cannotRestart()) return sayCannotRestart()
    log?.(`limit-watch ${id}: usage is back (${how}) but the limit screen is not up (${read.reason}); nothing pressed`)
    return { outcome: 'no_picker', reason: read.reason }
  }

  // The read of the screen takes seconds on Windows, and its owner may have signed in elsewhere by now: the files are asked once
  // more before anything is spent, as right before a restart, and again before the key. That may read a long transcript, so the last
  // look at the screen comes after it, and then only the account file is read again (pressEnterOnce).
  let askedOn = null
  const notOnThisLogin = () => {
    askedOn = signedInNow(row, ctx)
    const asked = { ...askedOf(seen), record }
    return how === 'login_changed' ? loginMoved(row, ctx, { on: seen.signedIn, asked }) : (refusedPastReset(row, ctx, seen.limit.atMs, asked)?.why ?? null)
  }
  const movedSince = () => {
    const since = signedInNow(row, ctx)
    // Not to be read before either, and that was no reason (refusedPastReset): it is none now.
    return !since.known && !askedOn.known ? null : leftLogin(since, askedOn)
  }
  const nothingPressed = (whyNot, spent = '') => {
    log?.(`limit-watch ${id}: usage is back (${how}), but right before the Enter the login signed in is not one it may go out on (${whyNot}); nothing pressed${spent}, and the next look asks again`)
    return { outcome: 'limited', noLogin: whyNot, ...ownLoginOf(row, ctx) }
  }
  const moved = notOnThisLogin()
  if (moved !== null) return nothingPressed(moved)

  // The Enter is spent on disk BEFORE the key: a watcher killed after this line never presses twice,
  // and a record that did not land never allows the key.
  const pressedAtMs = now()
  const lastEnterResetsAt = seen.limit.resetsAtMs !== null ? iso(seen.limit.resetsAtMs) : null
  // With it, what it is pressed on (observeLimit's enterProof): a restart put off after this Enter asks for the login
  // again, against that. Nothing of an earlier Enter stays.
  const { lastEnterLogin: _earlier, lastEnterUnsure: _unsure, lastEnterStopAt: _stop, lastEnterRefusedAt: _refusal, refusedClaude: _refused, ...kept } = record
  const enterLogin = {
    lastEnterAccount: seen.enterProof.account ?? null,
    lastEnterOwnRead: seen.enterProof.ownRead,
    lastEnterClaudePid: agentStateNow(row, ctx, pressedAtMs)?.claudePid ?? null,
    ...(seen.enterProof.login ? { lastEnterLogin: seen.enterProof.login } : {}),
    ...stopInDoubt(row, ctx, seen, record),
    ...(seen.stop.at !== iso(seen.limit.atMs) ? { lastEnterStopAt: seen.stop.at } : {}),
  }
  const unspent = { record, copy: readRaw(ctx.fs, limitEnterPath(row)).raw }
  record = { ...kept, lastEnterAt: iso(pressedAtMs), lastEnterHow: how, lastEnterResetsAt, limitAt: iso(seen.limit.atMs), ...enterLogin }
  if (!spendEnter(ctx, row, record)) {
    log?.(`limit-watch ${id}: the Enter could not be recorded on disk; no key`)
    return { outcome: 'not_pressed', reason: 'record_unsaved' }
  }
  const press = await pressEnterOnce(seen.keyPath, screen, { exec, pending: asking, stopPath: joinDir(row.stateDir, ACCOUNT_STOP_FILE_NAME), notNow: notOnThisLogin, movedSince })
  if (press.held) return nothingPressed(press.held, takeEnterBack(ctx, row, unspent.record, unspent.copy) ? ', and that Enter is taken back' : ', but that Enter could not be taken back: it holds the key for its hour')
  if (press.why === 'account_pending') {
    takeEnterBack(ctx, row, unspent.record, unspent.copy)
    return leftToOwner()
  }
  if (!press.sent) {
    // A helper cut off by its timeout may have delivered the key before it was stopped.
    const said =
      press.why === 'helper_timed_out' || press.why === 'inject_failed' ? `the Enter could not be confirmed sent (${press.why})` : `Enter NOT sent (${press.why})`
    log?.(`limit-watch ${id}: ${said}; the next try is an hour away`)
    return { outcome: 'not_pressed', reason: press.why }
  }
  log?.(`limit-watch ${id}: pressed Enter once on the limit screen (usage back: ${how})`)

  // Verify: a real turn after the Enter, or Claude refusing again.
  const until = Math.min(pressedAtMs + (ctx.verifyMs ?? LIMIT_VERIFY_MS), opts.deadlineAt ?? Number.POSITIVE_INFINITY)
  let outcome = null
  /** Why the screen could not be read after the Enter: then nothing says whether it took. */
  let unseenWhy = null
  let answeredAtMs = null
  // What the watcher waits for next is the end of that new refusal itself. The owner is told only a reset Claude gave with it.
  let refusedUntilMs = null
  let refusedOwnResetsAtMs = seen.limit.resetsAtMs
  let refusedAtMs = null
  /** Is that refusal the old session's still, and not a limit of the login in use now (oldSessionAfterEnter)? Null: nobody can say. */
  let oldSession = false
  /** A real turn between the Enter and that refusal: a later look knows the refusal only if it is written down (noteRefusal). */
  let turnSincePress = false
  while (outcome === null && now() < until) {
    await sleep(Math.max(0, Math.min(LIMIT_POLL_MS, until - now())))
    try {
      await ctx.keepOnline?.()
    } catch {
      // staying online is best effort
    }
    const transcript = seen.transcriptPath ? readTail(ctx.fs, seen.transcriptPath) : null
    const tail = seen.transcriptPath ? parseTranscriptTail(transcript, now()) : null
    if (tail?.error?.kind === 'rate_limit' && tail.error.atMs >= pressedAtMs) {
      outcome = 'still_limited'
      refusedAtMs = tail.error.atMs
      refusedUntilMs = tail.error.untilMs
      refusedOwnResetsAtMs = tail.error.resetsAtMs ?? null
      turnSincePress = typeof tail.lastActivityAtMs === 'number' && tail.lastActivityAtMs >= pressedAtMs
      const found = refusalsAndResets(row, ctx, { transcriptPath: seen.transcriptPath, record, transcript })
      const refusals = found?.refusals ?? null
      if (refusals !== null) record = { ...withResets(record, found.resets), refusals: refusalsForRecord(refusals), ...refusedClaudeOf(row, ctx, record, refusals, refusedAtMs) }
      record = withStopLogin(record, refusals, refusedAtMs)
      oldSession = oldSessionAfterEnter(row, ctx, { refusals, limitAtMs: refusedAtMs, resetsAtMs: refusedOwnResetsAtMs, stopAtMs: isoMs(seen.stop.at), stopResetsAtMs: seen.limit.resetsAtMs, screenAtMs: seen.limit.atMs, account: seen.enterProof.account, login: seen.enterProof.login, enter: enterOf(record) })
    } else if (typeof tail?.lastActivityAtMs === 'number' && tail.lastActivityAtMs >= pressedAtMs) {
      outcome = 'freed'
      answeredAtMs = tail.lastActivityAtMs
    }
  }
  if (outcome === null) {
    // No turn yet: is the picker gone (nothing was waiting) or still up (the Enter did not take)?
    const after = await readAgentScreen(seen.keyPath, { exec })
    const still = after.ok ? readLimitScreen(after.text) : null
    const pickerUp = still !== null && !['empty', 'no_limit_line', 'no_picker'].includes(still.reason)
    outcome = !after.ok ? 'not_taken' : pickerUp ? 'not_taken' : 'closed'
    if (!after.ok) unseenWhy = after.why ?? 'unknown'
  }
  log?.(`limit-watch ${id}: ${outcome}`)
  // The key went out: a write failing now must never turn that into an error (the report must say an
  // Enter was pressed), and is never silent. A lost option A write is found again on the next look
  // (loginProofMissedLater) only when no real turn came between the press and the refusal.
  const afterKey = (what, write) => {
    try {
      if (write() === false) log?.(`limit-watch ${id}: the Enter went out, but ${what} could not be written (the record could not be read)`)
    } catch (err) {
      log?.(`limit-watch ${id}: the Enter went out, but ${what} could not be written: ${String(err?.message ?? err).slice(0, 200)}`)
    }
  }
  // Whom Claude refused now is known at once, whoever signs in before the next look (refusalsNow).
  if (outcome === 'still_limited') afterKey('whom Claude refused', () => writeWatchRecord(ctx.home, ctx.fs, id, record))
  if (outcome === 'freed') {
    // It works again: the proof this Enter was on can never be blamed for a later limit.
    const { lastEnterHow: _how, lastEnterResetsAt: _resets, lastEnterAccount: _account, lastEnterOwnRead: _own, lastEnterLogin: _login, lastEnterUnsure: _unsure, lastEnterStopAt: _stop, lastEnterRefusedAt: _refusal, lastEnterClaudePid: _pid, refusedClaude: _refused, ...rest } = record
    record = rest
    afterKey('the record', () => writeWatchRecord(ctx.home, ctx.fs, id, record))
  }
  // The screen did not take the key, or the same limit answered it (oldSessionAfterEnter: that session still speaks for the
  // old login): the Enter did all it can, and a new session is what is left. Not where the refused request names another
  // person than the one at the stop: the Enter worked, and the login in use now is at a limit of its own.
  const sameLimit = outcome === 'still_limited' && (oldSession === true || (oldSession === null && !turnSincePress))
  const refused = sameLimit ? { atMs: refusedAtMs, resetsAtMs: refusedOwnResetsAtMs, untilMs: refusedUntilMs } : null
  // That restart put off, by a check up with no time left for it, by Claude Code or by the login: the proof is not
  // written off without it. The next look finds this refusal again (loginProofMissedLater), which holds every key
  // meanwhile, and asks again. After a turn that got through first it knows this refusal only from the record, so it
  // is written down there; where that does not land no later look would know it, and nothing is put off.
  const noteRefusal = () => {
    const next = { ...record, lastEnterRefusedAt: iso(refusedAtMs) }
    try {
      if (writeWatchRecord(ctx.home, ctx.fs, id, next) !== true || readWatch(ctx.home, ctx.fs).file?.agents?.[id]?.lastEnterRefusedAt !== next.lastEnterRefusedAt) return false
    } catch {
      return false
    }
    record = next
    return true
  }
  const laterToo = refused !== null && canRestartOn(ctx, how) && (!turnSincePress || noteRefusal())
  const sameWhy = 'the same limit answered its Enter'
  // The Enter went out on what this look had of the login, which may be the reader's answer of the look before, and
  // the wait for its answer took its time too: a restart after it asks again, by a read begun now.
  // Asked with this Enter on the record: it says whose stop the refusal after it is (oldSessionStill).
  const loginSinceEnter = loginOfLook(row, ctx, { ...seen, record }, pressedAtMs)
  const moving = movingSince(row, ctx, seen)
  const movedNow = (why) => {
    if (!moving()) return null
    log?.(`limit-watch ${id}: ${why}, but its session began to move just now; not restarted${sameLimit && !laterToo ? '' : ', and the next look asks again'}`)
    return { outcome: 'restart_due', reason: why, pressedAtMs, moved: true }
  }
  if (laterToo) {
    if (triesAhead(record, refused, now())) {
      // A restart failed less than half an hour ago, so the next try is not due at this look, but it is left.
      log?.(`limit-watch ${id}: ${sameWhy}, and the last restart did not work; the next try is half an hour after it, and nothing is written off`)
      return nextTryLater(row, ctx, sameWhy, pressedAtMs)
    }
    const notNow = () => restartHeld(row, ctx, { record, limit: refused, why: sameWhy, byReset: true, pressedAtMs }) ?? restartLate(row, ctx, opts, { record, limit: refused, why: sameWhy, pressedAtMs })
    const putOff = notNow()
    if (putOff) return putOff
    if (restartsLeft(record, refused, now(), true).due) {
      // Asked before the login proof is written off, as a later look asks (sameLimitLater): back on the login at its
      // limit, signed out, or no answer, and a new session would be no better off. Nothing is written off then, so the
      // next look finds this refusal again and restarts once another login is there.
      const sure = await loginSinceEnter()
      if (sure?.changed === false) {
        log?.(`limit-watch ${id}: ${sameWhy}, and no other login is read at this moment (${sure.why}); not restarted, and nothing is written off`)
        return { outcome: 'restart_due', reason: sameWhy, pressedAtMs, noLogin: sure.why, ...ownLoginOf(row, ctx) }
      }
      const since = notNow() ?? movedNow(sameWhy)
      if (since) return since
    }
  }
  if (outcome === 'closed' && canRestartOn(ctx, how)) {
    record = { ...record, limitClosedAt: iso(seen.limit.atMs) }
    afterKey('the closed screen', () => writeWatchRecord(ctx.home, ctx.fs, id, record))
  }
  if (unseenWhy !== null) {
    // It may have worked, with the queued messages running now: only a quiet session is restarted.
    const restarted = await restartWhenQuiet(row, ctx, opts, { seen, record, why: `its screen could not be read after the Enter (${unseenWhy})`, pressedAtMs })
    if (restarted) return restarted
  } else if ((outcome === 'not_taken' || sameLimit) && canRestartOn(ctx, how)) {
    // Where the login was asked above, before the write off, it is not asked a second time.
    const restarted = await restartOnNewLogin(row, ctx, opts, { record, limit: refused ?? seen.limit, stop: seen.stop, why: sameLimit ? sameWhy : 'its limit screen did not close', asked: { ...askedOf(seen), record }, byReset: sameLimit, later: !sameLimit || laterToo, pressedAtMs, ...(laterToo ? {} : { login: loginSinceEnter, stillDue: () => movedNow(sameLimit ? sameWhy : 'its limit screen did not close') }) })
    if (restarted) return restarted
  }
  if (outcome === 'still_limited' && how === 'login_changed') {
    // Option A: this login change was not proof, and no restart is left for it. Only the reset time counts now, for this agent.
    // Counted from the refusal, not the press: a turn the drained queue got just before it is not the end.
    record = writtenOff(record, { atMs: refusedAtMs, untilMs: refusedUntilMs, resetsAtMs: refusedOwnResetsAtMs }, null, !sameLimit)
    afterKey('the spent login proof', () => writeWatchRecord(ctx.home, ctx.fs, id, record))
    log?.(`limit-watch ${id}: the login change did not lift the limit; only the reset time counts now (${record.loginProofOff.until})`)
    if (sameLimit && cannotRestart()) return sayCannotRestart(pressedAtMs)
  }
  const told = outcome === 'still_limited' ? { atMs: seen.limit.atMs, resetsAtMs: refusedOwnResetsAtMs } : seen.limit
  afterKey('the owner notice', () => notifyOnce(ctx, row, record, noticeFor(row, told, how, outcome, { pressedAt: iso(pressedAtMs) })))
  return { outcome, how, pressedAtMs, ...(answeredAtMs !== null ? { answeredAtMs } : {}) }
}

/**
 * The sweep's pass: every agent the keep-alive switch cleared, in id order. Never throws.
 * @param {Record<string, any>} ctx { home, env, platform, fs, exec, execSync?, now, sleep, log?,
 *   pidAlive, uid, assistantIds, tmuxPath, helperDir, keepOnline?, verifyMs? }
 */
export async function runLimitPass(ctx) {
  const ids = new Set((Array.isArray(ctx.assistantIds) ? ctx.assistantIds : []).map((id) => String(id)))
  if (ids.size === 0) return { agents: [] }
  let rows
  try {
    rows = listAgents({
      home: ctx.home,
      env: ctx.env,
      platform: ctx.platform,
      fs: ctx.fs,
      pidAlive: ctx.pidAlive,
      execSync: ctx.execSync ?? defaultExecSync,
      now: ctx.now(),
      uid: Number.isInteger(ctx.uid) ? ctx.uid : null,
    }).filter((row) => ids.has(row.assistantId))
  } catch (err) {
    ctx.log?.(`limit-watch: could not list agents: ${String(err?.message ?? err).slice(0, 200)}`)
    return { agents: [] }
  }
  const agents = []
  for (const row of rows) {
    try {
      agents.push({ id: row.assistantId, ...(await freeLimitFor(row, ctx)) })
    } catch (err) {
      ctx.log?.(`limit-watch ${row.assistantId}: failed: ${String(err?.message ?? err).slice(0, 200)}`)
      agents.push({ id: row.assistantId, outcome: 'error' })
    }
  }
  return { agents }
}
