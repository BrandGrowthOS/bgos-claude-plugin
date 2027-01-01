/**
 * restart-notice: after a restart somebody asked for, the agent knows it was restarted.
 *
 * WHY. The owner pressed Restart on an agent in the Helper. The restart was real (the old claude and
 * daemon gone, a new claude resumed the same session), but asked whether it had been restarted the agent
 * said no. A resumed session carries no line saying it was restarted, so it answered from its
 * transcript, which reads as one unbroken conversation.
 *
 * HOW. Whoever restarts the agent on purpose writes ~/.bgos-agent/<id>/restart-notice.json BEFORE it
 * hands the restart over, and withdraws it again when it could not be:
 *   owner     the owner's Restart in the app (lib/watcher-core.mjs runOwnerRestartJob)
 *   helper    the Helper's check up (lib/watcher-core.mjs runCheckupJob), its restart on a new Claude login
 *             after a usage limit (lib/agent-relaunch.mjs relaunchOnNewLogin) and an account move
 *             (lib/helper-account-watcher.mjs)
 *   watcher   the watcher's own keep-alive sweep (an update, an upgrade or a deaf channel's restart,
 *             lib/watcher-keepalive.mjs) or an update job (the update executor's restart in
 *             lib/watcher-core.mjs)
 *   hoai      the daemon's own update restarts, the way back from a bad build included (lib/update-rpc.ts)
 * The daemon the restart brings up takes it ONCE, on its first arm as the pairing lock holder (server.ts),
 * and the first channel card it sends after that, over any transport, carries one line in front of its text:
 *   [hoai] You were restarted by the owner at 14:02 UTC; your conversation continued.
 * The words about the conversation are there only when the hoai launcher said that it started this claude with --resume
 * (launchedRestartNotice): a chat that starts empty, or one nobody vouches for, is told who and when, and no history.
 * Nothing is posted to chat: the line is part of the card the session reads, never a message.
 *
 * A start nobody asked for adds nothing: a first start, a crash relaunch by the hoai launcher or the
 * service, the watcher's start of a Windows task whose launcher died (that platform's crash relaunch), a
 * hook registration's restart (it only hands on a notice no card has told yet, with the time of the restart that one
 * tells of). Nor does a saved brain,
 * which starts a fresh chat: there the conversation did not continue.
 *
 * Which session a notice belongs to: the one the restart starts. So its daemon booted AFTER it was
 * written, and so did its claude: a daemon that merely reconnects under the same claude leaves it alone, and so
 * does one that cannot read when its claude started (it looks again until its first card has gone out), and one
 * whose restart was not made yet: its marker still waits beside it. A
 * notice older than RESTART_NOTICE_MAX_AGE_MS at boot is a restart that never happened (it is removed, and
 * says nothing). A restart marker can wait longer than that (the launcher's cap is per hour), so the
 * launcher puts the time it really restarts into the notice written just before that marker. It removes any
 * other one (nobody knows who wrote a marker that came alone), and the notice of a restart it does
 * not make (bin/hoai-core.mjs; on Windows lib/marker-takeover.mjs and lib/restart-handoff.mjs). The remove is the claim, so of two
 * daemons racing only one tells its session.
 *
 * In the watcher's bundle (lib/watcher-bundle.mjs WATCHER_BUNDLE_FILES): plain JavaScript, node
 * builtins only, import-safe; every effect injectable.
 */

import { existsSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'

export const RESTART_NOTICE_FILE_NAME = 'restart-notice.json'
/** Mirror of bin/hoai-core.mjs RESTART_MARKER_FILE_NAME, which imports this file. */
const MARKER_FILE_NAME = 'restart-requested.json'
/** Who may leave a notice, and the words the line uses for each. */
export const RESTART_NOTICE_BY = Object.freeze({ owner: 'the owner', helper: 'the Helper', watcher: 'the watcher', hoai: 'HOAI' })
/** Why, when the restarter knows something the agent should: what the line adds after the time. */
export const RESTART_NOTICE_WHY = Object.freeze({
  stopped: ' after your session stopped',
  update: ' to load an update',
  rollback: ' to undo an update',
  login: ' to use another Claude login',
})
/**
 * A notice older than this when the daemon boots is a restart that never came (the restart failed and
 * the watcher died before it withdrew it). Past the longest restart the watcher waits on: the owner's
 * Restart ends within 170 s, and a sweep's task start may take five bounded commands of 2 min each.
 */
export const RESTART_NOTICE_MAX_AGE_MS = 15 * 60_000
/** The longest a restarter takes from its notice to its marker: one process listing (30 s at most, lib/process-tree.mjs
 *  PROCESS_LIST_TIMEOUT_MS), and some for a busy machine. */
export const NOTICE_TO_MARKER_MS = 45_000
/** How far a file's time may lie behind the clock a notice is dated by, when both are written at the same moment: Linux
 *  and Windows stamp files from a clock that ticks every 4 to 16 ms. */
const FILE_CLOCK_LAG_MS = 50
/** How far before its notice the claude a restart started may read as started: its start is the clock less an age in
 *  whole seconds, and a busy machine takes up to 5 s to answer that age (lib/stuck-limit.ts readClaudeStartedAtMs). */
const START_READ_SLACK_MS = 10_000

/** <stateDir>/<name>, in the state dir's own separator style (the mirror of agent-inventory joinDir). */
function noticePath(stateDir, name = RESTART_NOTICE_FILE_NAME) {
  const base = String(stateDir ?? '').replace(/[\\/]+$/, '')
  if (!base) return ''
  const sep = base.includes('\\') || /^[A-Za-z]:$/.test(base) ? '\\' : '/'
  return `${base}${sep}${name}`
}

const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

/**
 * @typedef {{ by: string, atMs: number, why?: string, restartedAtMs?: number, resumed?: boolean }} RestartNotice
 *   `atMs`: when it was left, and every rule here goes by it. `restartedAtMs`: the restart it tells of, when that is an
 *   earlier one (a hook registration's restart hands it on); only the line reads it. `resumed`: whether the launcher
 *   started the claude after it with --resume; absent when no launcher said
 */

/**
 * The file's text: who, when (ISO), and why only when it is one the line knows. Null when the
 * restarter or the time is not one.
 * @param {RestartNotice} notice
 * @returns {string | null}
 */
export function restartNoticeBody({ by, atMs, why, restartedAtMs, resumed } = /** @type {any} */ ({})) {
  if (typeof by !== 'string' || !has(RESTART_NOTICE_BY, by)) return null
  if (!Number.isFinite(atMs)) return null
  const body = {
    by,
    at: new Date(atMs).toISOString(),
    ...(typeof why === 'string' && has(RESTART_NOTICE_WHY, why) ? { why } : {}),
    ...(Number.isFinite(restartedAtMs) ? { restartedAt: new Date(restartedAtMs).toISOString() } : {}),
    ...(typeof resumed === 'boolean' ? { resumed } : {}),
  }
  return `${JSON.stringify(body)}\n`
}

/**
 * A notice from the file's text, or null for anything that is not one.
 * @param {unknown} text
 * @returns {RestartNotice | null}
 */
export function parseRestartNotice(text) {
  if (typeof text !== 'string' || !text.trim()) return null
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (typeof raw.by !== 'string' || !has(RESTART_NOTICE_BY, raw.by)) return null
  const atMs = typeof raw.at === 'string' ? Date.parse(raw.at) : Number.NaN
  if (!Number.isFinite(atMs)) return null
  const why = typeof raw.why === 'string' && has(RESTART_NOTICE_WHY, raw.why) ? raw.why : null
  // A carried time that is none would leave the hand on's own, which is not when that restart was.
  const restartedAtMs = raw.restartedAt === undefined ? null : Date.parse(String(raw.restartedAt))
  if (restartedAtMs !== null && !(restartedAtMs <= atMs)) return null
  return {
    by: raw.by,
    atMs,
    ...(why ? { why } : {}),
    ...(restartedAtMs === null ? {} : { restartedAtMs }),
    ...(typeof raw.resumed === 'boolean' ? { resumed: raw.resumed } : {}),
  }
}

/**
 * The one line the session reads, or '' when there is no notice. Hours and minutes in UTC: the daemon,
 * the watcher and the owner may each be in another time zone, and UTC is the one they all can read.
 * @param {RestartNotice | null | undefined} notice
 * @returns {string}
 */
export function restartLine(notice) {
  if (!notice || typeof notice.by !== 'string' || !has(RESTART_NOTICE_BY, notice.by)) return ''
  if (!Number.isFinite(notice.atMs)) return ''
  const hhmm = new Date(notice.restartedAtMs ?? notice.atMs).toISOString().slice(11, 16)
  const why = typeof notice.why === 'string' && has(RESTART_NOTICE_WHY, notice.why) ? RESTART_NOTICE_WHY[notice.why] : ''
  return `[hoai] You were restarted by ${RESTART_NOTICE_BY[notice.by]} at ${hhmm} UTC${why}${notice.resumed === true ? '; your conversation continued' : ''}.`
}

/** The watcher's fs surface (lib/watcher-bundle.mjs nodeFs), what writing and withdrawing need of it. */
function defaultWriterFs() {
  return {
    readFile: (path) => {
      try {
        return readFileSync(path, 'utf8')
      } catch {
        return null
      }
    },
    writeFile: (path, text) => writeFileSync(path, text),
    rename: (from, to) => renameSync(from, to),
    rm: (path) => rmSync(path, { force: true }),
    exists: (path) => existsSync(path),
  }
}

/**
 * The restarter's half: leave the notice for the session the restart brings up. Written then renamed,
 * so the daemon never reads half of one. Best effort: false when it could not be written, never a
 * throw (a restart is never held for its notice).
 * @param {{ fs?: any, stateDir: string, by: string, atMs: number, why?: string, restartedAtMs?: number }} input
 * @returns {boolean}
 */
export function writeRestartNotice({ fs = defaultWriterFs(), stateDir, by, atMs, why, restartedAtMs }) {
  const path = noticePath(stateDir)
  const body = restartNoticeBody({ by, atMs, why, restartedAtMs })
  if (!path || !body) return false
  const tmp = `${path}.${process.pid}.tmp`
  try {
    fs.writeFile(tmp, body)
    fs.rename(tmp, path)
    return true
  } catch {
    try {
      fs.rm(tmp)
    } catch {
      // nothing to clean
    }
    return false
  }
}

/**
 * The restarter's undo, when the restart was not handed over: remove the notice, but only the one this
 * restart wrote (its time), never a later restart's. True when it removed it.
 * @param {{ fs?: any, stateDir: string, atMs: number }} input
 * @returns {boolean}
 */
export function withdrawRestartNotice({ fs = defaultWriterFs(), stateDir, atMs }) {
  const path = noticePath(stateDir)
  if (!path) return false
  try {
    const notice = parseRestartNotice(fs.readFile(path))
    if (!notice || notice.atMs !== atMs) return false
    fs.rm(path)
    return true
  } catch {
    return false
  }
}

/** Was the notice left with the marker written at `markerAtMs`? Just before it, and never after. */
function leftWithMarker(notice, markerAtMs) {
  const beforeMarkerMs = Math.floor(markerAtMs ?? Number.NaN) - notice.atMs
  return beforeMarkerMs >= -FILE_CLOCK_LAG_MS && beforeMarkerMs <= NOTICE_TO_MARKER_MS
}

/**
 * Nobody makes the restart that marker asked for any more (refused, given up on, or taken back): its notice goes, or a
 * crash within RESTART_NOTICE_MAX_AGE_MS would be told as that restart. One left after the marker stays: it is a later
 * restart's, or this one's after all, dated by whoever made it. True when it removed it.
 * @param {{ fs?: { readFile: (path: string) => string | null, rm: (path: string) => unknown }, stateDir: string, markerAtMs: number | null | undefined }} input
 *   `markerAtMs`: when the marker was written; with no such time any notice goes
 * @returns {boolean}
 */
export function dropUnmadeRestartNotice({ fs = defaultWriterFs(), stateDir, markerAtMs }) {
  const path = noticePath(stateDir)
  if (!path) return false
  try {
    const text = fs.readFile(path)
    if (text == null) return false
    const notice = parseRestartNotice(text)
    if (notice && notice.atMs > Math.floor(markerAtMs ?? Number.NaN) + FILE_CLOCK_LAG_MS) return false
    fs.rm(path)
    return true
  } catch {
    return false
  }
}

/**
 * What the launcher knows right before it starts a claude: the notice with whether that claude resumes its conversation.
 * Once a session after this restart started empty it stays that way: a later resume brings back a chat that began
 * after the restart. Null when there is nothing to write.
 * @param {string | null | undefined} text
 * @param {{ resumed: boolean }} launch
 * @returns {string | null}
 */
export function launchedRestartNotice(text, { resumed }) {
  const notice = parseRestartNotice(text)
  if (!notice || notice.resumed === false || notice.resumed === resumed) return null
  return restartNoticeBody({ ...notice, resumed })
}

/**
 * The notice of a restart that is made only now (its marker waited for the launcher), with the time it is
 * made. Null when nobody knows who asked for it, and then the caller removes the file: the text is no notice, or it
 * was not written just before this marker, so it is an earlier restart's (one whose outcome was unsure is kept while the
 * old daemon lives on) or a later one's. A marker whose time cannot be read or lies in the future says nothing either,
 * nor does a notice from the future: it is never just before a marker that is not. A time it carries from an earlier
 * restart stays as it is; whether the conversation continues is for the launch to say.
 * @param {string | null | undefined} text
 * @param {{ markerAtMs: number | null | undefined, atMs: number }} made `markerAtMs`: when the marker was written (its mtime)
 * @returns {string | null}
 */
export function restampedRestartNotice(text, { markerAtMs, atMs }) {
  const notice = parseRestartNotice(text)
  const markerMs = Math.floor(markerAtMs ?? Number.NaN)
  if (!notice || !(markerMs <= atMs) || !leftWithMarker(notice, markerMs)) return null
  return restartNoticeBody({ ...notice, atMs, resumed: undefined })
}

/**
 * The daemon's own restart (lib/update-rpc.ts): leave the notice, and get back how to undo it when the
 * restart did not come. Not undone while the restart marker still lies there: the launcher makes that
 * restart later, and tells by the notice who asked. A null notice leaves none.
 * @param {{ fs?: any, stateDir: string, notice: { by: string, why?: string, restartedAtMs?: number } | null, atMs: number, markerPath: string }} input
 * @returns {() => void}
 */
export function leaveRestartNotice({ fs = defaultWriterFs(), stateDir, notice, atMs, markerPath }) {
  if (!notice || !writeRestartNotice({ fs, stateDir, ...notice, atMs })) return () => {}
  return () => {
    if (!fs.exists(markerPath)) withdrawRestartNotice({ fs, stateDir, atMs })
  }
}

function defaultTakerFs() {
  return {
    readFile: (path) => {
      try {
        return readFileSync(path, 'utf8')
      } catch {
        return null
      }
    },
    unlink: (path) => unlinkSync(path),
    mtimeMs: (path) => {
      try {
        return statSync(path).mtimeMs
      } catch {
        return null
      }
    },
  }
}

/**
 * The daemon's half, on its first arm (and again only while its claude's start could not be read): the notice meant
 * for THIS session, removed so nothing reads it again; null when there is none. Left in place when it was written
 * after this daemon booted, or after its claude started (the next session's), and when that start cannot be read: this
 * may be a reconnect under the old claude, so it is told nothing rather than of a restart it did not have. Left too
 * while the marker it was left with waits: that restart was not made yet, so this session came up some other way.
 * Removed and ignored when stale, junk or dated in the future. The remove is the claim: a daemon whose remove fails
 * lost the race to another and tells nobody.
 * @param {{ stateDir: string, bootedAtMs: number, claudeStartedAtMs: () => number | null, now?: () => number,
 *   fs?: { readFile: (path: string) => string | null, unlink: (path: string) => void, mtimeMs: (path: string) => number | null } }} input
 *   `claudeStartedAtMs`: when this daemon's own claude started, null when that cannot be read; asked only for a notice
 * @returns {RestartNotice | null}
 */
export function takeRestartNotice({ stateDir, bootedAtMs, claudeStartedAtMs, now = Date.now, fs = defaultTakerFs() }) {
  const path = noticePath(stateDir)
  if (!path) return null
  let text
  try {
    text = fs.readFile(path)
  } catch {
    return null
  }
  if (text == null) return null
  const notice = parseRestartNotice(text)
  if (notice && leftWithMarker(notice, fs.mtimeMs(noticePath(stateDir, MARKER_FILE_NAME)))) return null
  const future = notice !== null && notice.atMs > now() + FILE_CLOCK_LAG_MS
  if (notice && !future && Number.isFinite(bootedAtMs) && notice.atMs > bootedAtMs) return null
  const stale = !notice || future || !Number.isFinite(bootedAtMs) || notice.atMs < bootedAtMs - RESTART_NOTICE_MAX_AGE_MS
  if (!stale && !((claudeStartedAtMs() ?? Number.NaN) >= notice.atMs - START_READ_SLACK_MS)) return null
  try {
    fs.unlink(path)
  } catch {
    return null
  }
  return stale ? null : notice
}

/**
 * Where the daemon keeps the line until a card takes it. take() hands it out once; restore() puts back a
 * line whose card did not go out, unless another card has taken one since. cardPassed() once any card has gone by.
 */
export function createRestartLineSlot() {
  let line = ''
  let passed = false
  return {
    /** @param {string} next */
    set(next) {
      line = typeof next === 'string' ? next : ''
    },
    pending() {
      return line !== ''
    },
    take() {
      const out = line
      line = ''
      return out
    },
    /** @param {string} back */
    restore(back) {
      if (line === '' && typeof back === 'string') line = back
    },
    pass() {
      passed = true
    },
    cardPassed() {
      return passed
    },
  }
}

/**
 * Put the pending line in front of a channel card's text, in place, and only the text: the meta is not
 * touched, so it stays exactly as all-string as its builder made it (the wake card contract). Null when
 * nothing was added (no line pending, or a card with no text). The step says what the text was and is
 * now (the private turn tracker rekeys the card by it), what was put in front (the tracker knows its own notices by
 * their exact text, lib/private-turn.mjs rawCard) and how to undo the take when the card fails.
 * @param {Record<string, unknown> | null | undefined} params
 * @param {ReturnType<typeof createRestartLineSlot>} slot
 * @returns {{ before: string, after: string, front: string, restore: () => void } | null}
 */
export function applyRestartLine(params, slot) {
  if (!params || typeof params !== 'object' || typeof params.content !== 'string') return null
  slot.pass()
  if (!slot.pending()) return null
  const line = slot.take()
  const before = params.content
  const front = `${line}\n\n`
  const after = `${front}${before}`
  params.content = after
  let restored = false
  return {
    before,
    after,
    front,
    restore: () => {
      if (restored) return
      restored = true
      slot.restore(line)
    },
  }
}
