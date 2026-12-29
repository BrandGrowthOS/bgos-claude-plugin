/**
 * limit-wake-record: what the agent's daemon keeps for a usage limit stop, as the watcher may read it
 * (~/.bgos-agent/<id>/limit-wake/limit-wake.json, written by lib/limit-wake.ts):
 *
 *   login        the one way name of the login the stop began on
 *   woke         the login the session was last given a wake card for
 *   relaunched   the WATCHER restarted the agent's claude during this stop, so a wake the ended session was
 *                given is lost with it: the new session is owed one (nextLimitWake)
 *
 * The daemon looks at its session every 30 s and the watcher at every login every 75 s or so, and a watcher
 * that was down, or that read two different accounts around a limit, never learns the login a stop began on.
 * The daemon's record then still says it, so another login now is the same proof (usageBackFrom, login_changed).
 *
 * The account file read here (`.claude.json`) is the one the daemon reads for its heartbeat, never the
 * credential file; only its hash is compared, and nothing of it is logged or sent. The watcher keeps one way names
 * of its own of such a hash: with an Enter on a login change, for the login of that stop as the daemon named it, until that
 * episode ends (lib/watcher-limit.mjs stopLoginName); in its list of refusals, for the login the account file proved to be the
 * refused one (lib/limit-refusals.mjs); and with a restart, for the login it was made on.
 *
 * Plain JavaScript, node >= 18 builtins only; every file goes through the injected `fs`.
 */

import { createHash } from 'node:crypto'

import { joinDir } from './agent-inventory.mjs'

/** A login's one way name. */
export const LOGIN_TOKEN_RE = /^login:[0-9a-f]{32}$/

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const words = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null)

/**
 * The login Claude Code's account file names (`.claude.json`, its `oauthAccount`), as a one way name, or null
 * when the text names no account: no file, a file being rewritten, a signed out CLI, an API key login. The
 * account and its organization both count (another organization is another plan, with limits of its own).
 * @param {unknown} accountFile
 * @returns {string | null}
 */
export function loginTokenOf(accountFile) {
  if (typeof accountFile !== 'string') return null
  let parsed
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
 * The record's text as a record, or null: no stop, or anything that is not exactly one.
 * @param {unknown} raw
 * @returns {{ login: string | null, woke: string | null, relaunched?: true } | null}
 */
export function parseLimitWakeRecord(raw) {
  if (typeof raw !== 'string') return null
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(value) || !('login' in value)) return null
  const token = (v) => v === null || (typeof v === 'string' && LOGIN_TOKEN_RE.test(v))
  if (!token(value.login) || !token(value.woke)) return null
  return { login: value.login, woke: value.woke, ...(value.relaunched === true ? { relaunched: true } : {}) }
}

/** @param {{ stateDir: string }} row */
export function limitWakeRecordPath(row) {
  return joinDir(joinDir(row.stateDir, 'limit-wake'), 'limit-wake.json')
}

/**
 * The login the daemon's record names for the stop, or null: no record, one that names no login, or one written before this
 * limit (another stop's, or this stop's before a refusal on the login read now). Another login in the account file now
 * (loginTokenOf) is the daemon's proof that the login changed. Read once for a look: what a caller keeps of the stop is
 * what it decided on, and the daemon may write its record again a moment later, for the login in use by then. Never throws.
 * @param {Record<string, any>} row
 * @param {{ limitAtMs: number, fs: any }} ctx
 * @returns {string | null}
 */
export function daemonStopLogin(row, { limitAtMs, fs }) {
  try {
    const path = limitWakeRecordPath(row)
    const record = parseLimitWakeRecord(fs.readFile(path))
    const writtenAtMs = fs.stat(path)?.mtimeMs
    return record?.login && typeof writtenAtMs === 'number' && writtenAtMs >= limitAtMs ? record.login : null
  } catch {
    return null
  }
}

/**
 * Before the watcher restarts an agent that stands on a limit stop: the new session is owed the wake. Its own
 * daemon reads this at its start. Where there is no stop there is no record, and nothing is written. Never throws.
 * @param {Record<string, any>} row
 * @param {any} fs
 * @param {boolean} [owed] false: that restart is not made after all, so nothing is owed
 */
export function oweWakeAfterRelaunch(row, fs, owed = true) {
  try {
    const path = limitWakeRecordPath(row)
    const record = parseLimitWakeRecord(fs.readFile(path))
    if (!record?.login) return false
    const { relaunched: _before, ...rest } = record
    fs.writeFile(path, JSON.stringify(owed ? { ...rest, relaunched: true } : rest), { mode: 0o600 })
    return true
  } catch {
    return false
  }
}
/** Is a new session owed the wake already, by an earlier restart in this stop? Never throws. */
export function wakeIsOwed(row, fs) {
  try {
    return parseLimitWakeRecord(fs.readFile(limitWakeRecordPath(row)))?.relaunched === true
  } catch {
    return false
  }
}
