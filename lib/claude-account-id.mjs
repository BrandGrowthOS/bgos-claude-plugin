/**
 * claude-account-id: WHICH Claude account is signed in, the only proof that usage came back on a
 * login change. A credential file that moved (a token refresh, a touched file) or a second saved
 * login on the same account is not a new account, so it is never proof.
 *
 *   accountTokenFrom(stdout)   the account a `claude auth status --json` answer names, as a one way
 *                              token. The CLI (2.1.330) prints no account id for a claude.ai login,
 *                              only the organization (orgId) and the seat's email, so the account
 *                              is the seat: "seat:<hash of orgId and email>", and two seats of one
 *                              Team organization are two accounts. A missing or empty email or
 *                              orgId is unknown (null), like a failed read. If a CLI prints an
 *                              accountUuid, "account:<hash>" is used instead; the two kinds are
 *                              never compared. Neither the ids nor the email leave this function.
 *   accountChanged(a, b)       true only when both tokens are known, of the same kind, and differ.
 *   loginAfterLimit(input)     was a limit on the login from before it, and is the login now from after it,
 *                              by two records of Claude Code's own: the account the refused request ran on,
 *                              and the sign in time. noteAccountFile learns the ids it compares with.
 *   agentAccountDir(dir, env)  the config folder the limit watch reads an agent's transcript from,
 *                              so its login from the same: its recipe's folder, else the
 *                              CLAUDE_CONFIG_DIR the watcher runs under, else none (the default).
 *   accountEnv(input)          the environment the agent launched with, for a status read.
 *   statusInput(input)         one status read's folder key, environment and working folder.
 *   boundedExec(file, args)    one CLI run under a timeout; on Windows a timeout also ends what a
 *                              `cmd /c claude.cmd` shim started (its node child runs on otherwise).
 *   endStartedTree(pid)        that walk: only children born after the shim (lib/process-tree.mjs
 *                              win32ShimTargets). Never `taskkill /T`, which follows stale parent ids.
 *   createStatusReader(input)  ONE status read per config folder a minute inside the watcher (the
 *                              switcher's snapshot, its limit look, the limit watch), failures
 *                              included, never two at once. `read` waits for it; `peek` never
 *                              blocks: it answers from a read of the last minute, else the last one
 *                              to answer while it is under two minutes old, and starts one when due.
 *                              An owner's Switch press asks for a read started since the press.
 *                              A usage probe requests a new read after it finishes.
 *                              Every answer goes to ONE read log (`log`), with when it started and
 *                              when it answered: the switcher and the limit watch both ask it who
 *                              was signed in before a limit and who first after it.
 *   peekAccount(reader)        the limit watch's view of `peek`: { ok: true, token, readAt } or
 *                              { ok: false, why }. A read counts at a limit only if it began after it.
 *
 * It only ever runs `claude --version` and `claude auth status --json`. Never a sign in or a sign
 * out, never a credential file or Keychain item opened here. Only stable CLI releases >= 2.1.317 run
 * auth status (lib/claude-subscription-status.mjs says why). The token is never logged; it lives
 * only in this computer's watch record and account registry. Plain JavaScript, node >= 18.
 */

import { createHash } from 'node:crypto'
import { delimiter, join, resolve, win32 } from 'node:path'
import { LOGIN_AFTER_LIMIT_MS, RESET_GRACE_MS, accountChanged, createReadLog } from './limit-screen.mjs'
import { spawnCollect } from './plugin-cli.mjs'
import { WIN32_PROCESS_ROWS_SCRIPT, parseWin32ProcessRows, win32ShimTargets } from './process-tree.mjs'

export const ACCOUNT_READ_TIMEOUT_MS = 5_000
export const ACCOUNT_READ_EVERY_MS = 60_000
/** An agent with no limit keeps a read of its login this fresh, for the next limit to compare with. */
export const ACCOUNT_KEEP_EVERY_MS = 5 * 60_000
/** Those background reads run this many at a time, whatever the number of folders. */
export const ACCOUNT_KEEP_AT_ONCE = 2
/** While a newer read runs, `peek` answers from the last one to answer for this long (two heartbeats):
 *  the watcher's looks come 60 s plus a heartbeat apart, so a read started on one look has to be
 *  collected on the next. */
export const ACCOUNT_LAST_READ_KEEPS_MS = 2 * 60_000

/** Login and provider settings that would make a status read answer for something else. */
const LOGIN_ENV_KEYS = new Set([
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_GATEWAY_TOKEN', 'ANTHROPIC_IDENTITY_TOKEN',
])

const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null)
const token = (kind, id) => `${kind}:${createHash('sha256').update(`${kind}:${id}`).digest('hex').slice(0, 32)}`

/**
 * @param {unknown} stdout
 * @returns {string | null}
 */
export function accountTokenFrom(stdout) {
  return accountTokensFrom(stdout).account
}

// Keep both one-way names from the same answer for usage link checks.
export function accountTokensFrom(stdout) {
  const raw = String(stdout ?? '')
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return { account: null }
  let status
  try {
    status = JSON.parse(raw.slice(start, end + 1))
  } catch {
    return { account: null }
  }
  if (!status || typeof status !== 'object' || Array.isArray(status) || status.loggedIn !== true) return { account: null }
  const account = text(status.accountUuid) ?? text(status.account?.uuid) ?? text(status.oauthAccount?.accountUuid)
  // The seat: its organization and its email, both required. One without the other is unknown.
  const org = text(status.orgId) ?? text(status.organizationUuid) ?? text(status.organization?.uuid) ?? text(status.oauthAccount?.organizationUuid)
  const email = text(status.email) ?? text(status.oauthAccount?.emailAddress)
  const seat = org && email ? token('seat', `${org}\n${email.toLowerCase()}`) : null
  return account ? { account: token('account', account), ...(seat && { seat }) } : { account: seat }
}

/** Did the signed in account change? The rule lives with the other limit rules. */
export { accountChanged }

/** Who an account file (`.claude.json`) names: the account's id, its tokens, and when its profile was last
 *  fetched. Null: nobody, or no file. Throws on a half written file. */
function loginInFile(accountFile) {
  const login = accountFile === null ? null : JSON.parse(accountFile)?.oauthAccount
  const id = text(login?.accountUuid)
  if (!id) return null
  const { account, seat } = accountTokensFrom(JSON.stringify({ loggedIn: true, oauthAccount: login }))
  return { id, tokens: [account, seat], fetchedAtMs: login.profileFetchedAt }
}

/** Learn the id behind the login an account file names now, so a later limit can be matched with it.
 *  @param {Map<string, string>} ids token to account id (a status reader's own) @param {string | null} accountFile */
export function noteAccountFile(ids, accountFile) {
  const login = loginInFile(accountFile)
  for (const name of login?.tokens ?? []) if (name) ids.set(name, login.id)
}

/** A refusal comes right after its request (about a second on 2.1.35x, 2.2 s at most over 398 limits since
 *  2.1.325): one sent longer before the limit than this is not the request it refused. */
const REFUSED_REQUEST_MS = 10_000

/** The request the limit at `limitAtMs` refused: the last one Claude Code wrote down before the limit's own
 *  line, when it names its session and account. Else null. */
function refusedRequest(transcript, limitAtMs) {
  return refusalsIn(transcript).findLast((one) => one.atMs === limitAtMs)?.request ?? null
}

/** Every refusal at a usage limit in this transcript, with its reset where Claude Code wrote one, and the request it answered
 *  (null: not there, or too far from it). */
function refusalsIn(transcript) {
  let last = null
  const found = []
  for (const line of String(transcript ?? '').split('\n')) {
    if (!line.includes('"api-request"') && !line.includes('"rate_limit"')) continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (entry?.type === 'api-request') last = entry
    else if (entry?.error === 'rate_limit') {
      const atMs = Date.parse(entry.timestamp)
      const beforeMs = atMs - Date.parse(last?.timestamp)
      const resetsAt = entry.apiErrorParams?.rate_limit_info?.resetsAt ?? entry.quotaLimits?.resetsAt
      found.push({ atMs, resetsAtMs: Number.isFinite(resetsAt) ? resetsAt * 1000 : null, request: beforeMs >= 0 && beforeMs <= REFUSED_REQUEST_MS && text(last.sessionId) ? last : null })
    }
  }
  return found
}

/** Did this request run on the account with this id? Claude Code writes sha256("<session id>:<account id>"). */
const ranOn = (request, id) => request.account === createHash('sha256').update(`${request.sessionId}:${id}`).digest('hex')
/** Does this request carry an account stamp of that kind? */
const stamped = (request) => typeof request?.account === 'string' && /^[0-9a-f]{64}$/.test(request.account)

/**
 * Was this limit on the login from before it (`beforeId`, its account id), and is the one signed in now
 * (`account`, the token of a status read) from after it? Two records of Claude Code's own say so, the same on Windows, macOS and Linux, and both must agree:
 *   - the refused request ran on the login from before. The transcript's `api-request` line names the account as
 *     sha256("<session id>:<account id>"), so this holds whatever any clock says. It must match: a request of a
 *     third login, or one stamped in a way not known here, is no proof;
 *   - the login now is from LOGIN_AFTER_LIMIT_MS or more after the limit: `oauthAccount.profileFetchedAt` in the
 *     account file. Written at a sign in and fetched again later, so it can be later than the sign in, never
 *     earlier: too early is a switch before the limit, and late alone proves nothing, which is what the request
 *     is for.
 * The credential file's time is no use here: a token refresh moves it too, and a Mac has no such file. `why` is
 * for the log and names no account; `unreadable`: the file was caught half written, so ask again.
 * @param {{ accountFile: string | null, transcript: string | null, limitAtMs: number, now: number, beforeId: string | null, account: string }} input
 * @returns {{ after: boolean, why: string, signedInAtMs?: number }}
 */
export function loginAfterLimit({ accountFile, transcript, limitAtMs, now, beforeId, account }) {
  const no = (why) => ({ after: false, why })
  let login
  try {
    login = loginInFile(accountFile)
  } catch {
    return no('unreadable')
  }
  if (!login?.tokens.includes(account)) return no('the account file does not name the login read since')
  if (!Number.isFinite(login.fetchedAtMs) || login.fetchedAtMs > now) return no('no sign in time')
  if (login.fetchedAtMs - limitAtMs < LOGIN_AFTER_LIMIT_MS) return no('it signed in before the limit or right at it')
  if (!beforeId) return no('the login from before was never seen in the account file')
  if (beforeId === login.id) return no('the same person signed in to another organization')
  const request = refusedRequest(transcript, limitAtMs)
  if (!request) return no('the refused request was not found')
  if (!ranOn(request, beforeId)) return no('the refused request does not name the login from before')
  return { after: true, why: 'after the limit', signedInAtMs: login.fetchedAtMs }
}

/**
 * Was this limit on the login in use now (`account`, the token of a status read)? The refused request must name it, and
 * so must the one refused at the stop (`stopAtMs`) when that is an earlier refusal, kept with a failed restart. A
 * request names the person, not the organization, so more must hold:
 *   - it was signed in before the agent stopped (`stopAtMs`; `profileFetchedAt` is never earlier than the sign in),
 *     so it is no switch made since;
 *   - no other organization of that person is known here (`ids`), and another login read before the limit (`before`)
 *     is known by its id too.
 * Null: the account file was caught half written.
 * @param {{ accountFile: string | null, transcript: string | null, limitAtMs: number, stopAtMs: number | null, account: string, before: string | null, ids: Map<string, string> | null }} input
 * @returns {boolean | null}
 */
export function limitOnLoginNow({ accountFile, transcript, limitAtMs, stopAtMs, account, before, ids }) {
  let login
  try {
    login = loginInFile(accountFile)
  } catch {
    return null
  }
  if (!login?.tokens.includes(account)) return false
  if (!Number.isFinite(login.fetchedAtMs) || stopAtMs === null || login.fetchedAtMs >= stopAtMs) return false
  if (before !== null && before !== account && !ids?.get(before)) return false
  for (const [name, id] of ids ?? []) if (id === login.id && !login.tokens.includes(name)) return false
  return [limitAtMs, stopAtMs].every((atMs) => {
    const request = refusedRequest(transcript, atMs)
    return request !== null && ranOn(request, login.id)
  })
}

/** A running session may send its next request on the login from before a sign in, for this long after it. */
const REQUEST_ON_OLD_LOGIN_MS = 1_000

/**
 * May the request refused at the stop have gone out on the login before the one the account file names? Only when the two
 * came together: a request sent longer after that login was dated ran on it. True also when no such request is found.
 * @param {{ accountFile: string | null, transcript: string | null, stopAtMs: number }} input
 */
export function refusedAroundSignIn({ accountFile, transcript, stopAtMs }) {
  return !(Date.parse(refusedRequest(transcript, stopAtMs)?.timestamp) - loginInFile(accountFile)?.fetchedAtMs >= REQUEST_ON_OLD_LOGIN_MS)
}

/** The agent's daemon reads the login every 30 s: a request sent this long before a stop is from before any sign in it
 *  had not seen at the stop yet. */
const BEFORE_UNSEEN_SIGN_IN_MS = 60_000

/**
 * Does the request refused at `limitAtMs` name the person signed in now? It may have been refused on another
 * organization of that person, which no request names. `earlierToo`: the session ran on that person already a minute
 * before the agent stopped (`stopAtMs`: an earlier refusal, when the stop is kept with a failed restart), and on nobody
 * else until then. Null: another person, nobody, or no such request.
 * @param {{ accountFile: string | null, transcript: string | null, limitAtMs: number, stopAtMs: number }} input
 * @returns {{ earlierToo: boolean } | null}
 */
export function personNowAtLimit({ accountFile, transcript, limitAtMs, stopAtMs }) {
  const login = loginInFile(accountFile)
  const request = login && refusedRequest(transcript, limitAtMs)
  if (!request || !ranOn(request, login.id)) return null
  let earlierToo = false
  for (const line of String(transcript).split('\n')) {
    if (!line.includes('"api-request"')) continue
    try {
      const entry = JSON.parse(line)
      const sentAtMs = Date.parse(entry?.timestamp)
      if (entry?.type !== 'api-request' || !(sentAtMs <= stopAtMs)) continue
      earlierToo = ranOn(entry, login.id) && (earlierToo || sentAtMs <= stopAtMs - BEFORE_UNSEEN_SIGN_IN_MS)
    } catch {
      // a line cut in half
    }
  }
  return { earlierToo }
}

/**
 * Does the account file name the login a status read gave `token` for, by either of its one way names? Null: the
 * file names nobody. Throws on a half written file.
 * @param {string | null} accountFile @param {string} token
 * @returns {boolean | null}
 */
export function accountFileNames(accountFile, token) {
  const login = loginInFile(accountFile)
  return login ? login.tokens.includes(token) : null
}

/**
 * Was the request refused at `limitAtMs` sent on another person's login than the one the account file names now?
 * True only when that request is found and carries an account stamp as Claude Code writes it (sha256 hex) that is not
 * this login's. False: it names this person (it cannot say which organization), or nothing says: nobody in the file,
 * no such request, no stamp, or one of a kind not known here. Throws on a half written file.
 * @param {{ accountFile: string | null, transcript: string | null, limitAtMs: number }} input
 */
export function refusedOnAnotherLogin({ accountFile, transcript, limitAtMs }) {
  const login = loginInFile(accountFile)
  const request = login && refusedRequest(transcript, limitAtMs)
  return stamped(request) && !ranOn(request, login.id)
}

/**
 * Did the limit at `limitAtMs` refuse another person than the stop before it, at `stopAtMs`? Two logins may well have a
 * limit of their own with the same reset, so the times alone cannot say that a limit is still that stop. The two refused
 * requests can: in one session a person has one stamp. Where the stop's own request is not there (another session since), its
 * person is the one of the login known for the stop: `account`, by its token. The other record of the stop (`stopIsNow`: does it
 * name the login signed in now? null: no such record) has a say only where no login is known: a daemon's may be from before a
 * sign in. And where that person is not known either, a request that names the login signed in now, which is not the
 * one of the stop, is that login's own limit.
 * False: the same person, or nothing says. An account file caught half written names nobody.
 * @param {{ transcript: string | null, limitAtMs: number, stopAtMs: number, accountFile: string | null,
 *   account: string | null, stopIsNow: boolean | null, ids: Map<string, string> | null }} input
 */
export function refusedAnotherPerson({ transcript, limitAtMs, stopAtMs, accountFile, account, stopIsNow, ids }) {
  const request = refusedRequest(transcript, limitAtMs)
  if (!stamped(request)) return false
  const atStop = refusedRequest(transcript, stopAtMs)
  if (stamped(atStop) && atStop.sessionId === request.sessionId) return atStop.account !== request.account
  let login = null
  try {
    login = loginInFile(accountFile)
  } catch {
    // Nobody, at this moment.
  }
  const signedInAtStop = account === null ? stopIsNow === true : login?.tokens.includes(account) === true
  const person = signedInAtStop ? login?.id : ids?.get(account ?? '')
  if (person) return !ranOn(request, person)
  return login !== null && (account !== null || stopIsNow === false) && ranOn(request, login.id)
}

/**
 * Did Claude refuse the login signed in now too, at any time since the stop at `stopAtMs`? Each of those refusals whose request
 * names that person, and not the person of the stop (refusedAnotherPerson), is a limit of that login's own, and stands until its
 * reset and the minute after it. `left`: is that refusal known to have been on another login than the one signed in now, so
 * on another organization of that person? The stop itself is stopOnLoginNow's. Throws on a half written file.
 * @param {{ transcript: string | null, stopAtMs: number, now: number, accountFile: string | null, account: string | null,
 *   stopIsNow: boolean | null, left: (atMs: number) => boolean, ids: Map<string, string> | null }} input
 */
export function refusedSinceStop({ transcript, stopAtMs, now, left, ...stop }) {
  const login = loginInFile(stop.accountFile)
  if (login === null) return false
  return refusalsIn(transcript).some(
    ({ atMs, resetsAtMs, request }) =>
      atMs > stopAtMs && !(resetsAtMs !== null && now - resetsAtMs >= RESET_GRACE_MS) && request !== null && ranOn(request, login.id) && !left(atMs) && refusedAnotherPerson({ ...stop, transcript, limitAtMs: atMs, stopAtMs }),
  )
}

/** Did the request refused at `limitAtMs` run on the person with this account id? False too where it is gone or names nobody. */
export function refusedOnPerson({ transcript, limitAtMs, id }) {
  const request = refusedRequest(transcript, limitAtMs)
  return request !== null && ranOn(request, id)
}

/** When the login this account file names was dated (its profile's last fetch), or null. Throws on a half written file. */
export function loginDatedAt(accountFile) {
  const atMs = loginInFile(accountFile)?.fetchedAtMs
  return Number.isFinite(atMs) ? atMs : null
}

/**
 * Was the request refused at `limitAtMs` sent on the login this account file names now, by the file alone? The request names
 * that person, and the login is dated before it: `profileFetchedAt` is never earlier than the sign in, so it was signed in by
 * then. False also where the file is dated later, which says nothing: Claude Code fetches the profile again later too.
 * All of that within one login folder: an agent moved to another folder since keeps its transcript, and the login there may
 * be dated long before. That matters only where both folders have a login of the same person.
 * Throws on a half written file.
 * @param {{ accountFile: string | null, transcript: string | null, limitAtMs: number }} input
 */
export function refusedOnLoginNow({ accountFile, transcript, limitAtMs }) {
  const login = loginInFile(accountFile)
  return login !== null && refusedOnPerson({ transcript, limitAtMs, id: login.id }) && !refusedAroundSignIn({ accountFile, transcript, stopAtMs: limitAtMs })
}

/**
 * Was the stop at `stopAtMs` on the very login signed in now, whatever was written down for it?
 * What the account file proved settles it: at an earlier look (`refusedIsNow`: is the login noted then the one signed in now?
 * null: none was noted), or now (refusedOnLoginNow). Else the refused request must name the person signed in now, and since a
 * request names no organization, one thing more must say that it was this one:
 *   - the login written down for the stop (`account`, its token) is known to be another person's: that note is wrong. The
 *     owner was on this login for only a moment, and the reads before and after it both named the other one;
 *   - or the daemon's record of the stop names this very login (`stopIsNow`). The reads around a moment on it may have named
 *     another organization of that person.
 * A daemon's record that names another login is no such proof: it may be from before a sign in, or name this person's other
 * organization, which is at its limit while this one is free. Throws on a half written file.
 * @param {{ accountFile: string | null, transcript: string | null, stopAtMs: number, account: string | null, stopIsNow: boolean | null,
 *   refusedIsNow: boolean | null, ids: Map<string, string> | null }} input
 */
export function stopOnLoginNow({ accountFile, transcript, stopAtMs, account, stopIsNow, refusedIsNow, ids }) {
  if (refusedIsNow !== null) return refusedIsNow
  const login = loginInFile(accountFile)
  if (!login || !refusedOnPerson({ transcript, limitAtMs: stopAtMs, id: login.id })) return false
  if (stopIsNow === true || refusedOnLoginNow({ accountFile, transcript, limitAtMs: stopAtMs })) return true
  const id = ids?.get(account ?? '')
  return id !== undefined && id !== login.id
}

/** The folder the limit watch reads an agent's transcript from, so its login from the same: the
 *  recipe's CLAUDE_CONFIG_DIR, else the one the watcher (and so the agent) runs under, else null. */
export function agentAccountDir(recipeDir, env = {}) {
  return text(recipeDir == null ? null : String(recipeDir)) ?? text(env?.CLAUDE_CONFIG_DIR == null ? null : String(env.CLAUDE_CONFIG_DIR))
}

/** The agent's login as it launched: CLAUDE_CONFIG_DIR exactly as its recipe recorded it (none when
 *  it had none: on macOS the folder picks the Keychain item), and no key or token from this process.
 *  @param {{ env?: Record<string, string | undefined>, configDir?: string | null }} input
 *  @returns {Record<string, string>} */
export function accountEnv({ env = {}, configDir = null }) {
  /** @type {Record<string, string>} */
  const out = {}
  for (const [key, value] of Object.entries(env ?? {})) {
    if (!LOGIN_ENV_KEYS.has(key.toUpperCase()) && typeof value === 'string') out[key] = value
  }
  const dir = text(configDir)
  if (dir) out.CLAUDE_CONFIG_DIR = dir
  return out
}

/**
 * One status read of a config folder: its key (the resolved folder, '' for the default one; case
 * folded on Windows), the environment it launched with plus the usual `claude` install folders on
 * PATH, and home as its working folder (never inside a saved login: Windows looks for `claude` in
 * the working folder first).
 * @param {{ env?: Record<string, string | undefined>, home: string, configDir?: string | null, platform?: string }} input
 */
export function statusInput({ env = {}, home, configDir = null, platform = process.platform }) {
  const dir = text(configDir)
  const resolved = dir ? resolve(dir) : ''
  const cliEnv = accountEnv({ env, configDir: dir })
  // Windows spells the key `Path` and treats every spelling as one: keep the one a child would see.
  const pathKeys = platform === 'win32' ? Object.keys(cliEnv).filter((key) => key.toUpperCase() === 'PATH') : []
  const machinePath = platform === 'win32' ? cliEnv[pathKeys.includes('PATH') ? 'PATH' : pathKeys[0]] : cliEnv.PATH
  for (const key of pathKeys) delete cliEnv[key]
  cliEnv.PATH = [join(home, '.local', 'bin'), join(home, '.bun', 'bin'), machinePath].filter(Boolean).join(delimiter)
  return { key: platform === 'win32' ? resolved.toLowerCase() : resolved, env: cliEnv, cwd: home }
}

/** Every Windows process through the System32 powershell by its full path, or null. */
async function listWin32Rows(env, run) {
  const root = text(env?.SystemRoot ?? env?.SYSTEMROOT)
  if (!root) return null
  const powershell = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const listing = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', WIN32_PROCESS_ROWS_SCRIPT], { env, timeoutMs: 5_000 })
  return listing.spawnError || listing.timedOut || listing.code !== 0 ? null : parseWin32ProcessRows(listing.stdout)
}

/**
 * End what the shim `pid` started (Windows), never the shim itself: the caller ends that through its
 * own process handle. Not `taskkill /T`: a process still names a parent that died, and Windows reuses
 * ids, so /T can follow a stale id to a process this call did not start. win32ShimTargets takes only
 * children born after their parent, through cmd.exe layers. Nothing is ended when the listing fails
 * or the root has exited since. Never throws.
 * @param {number} pid
 * @param {{ alive?: () => boolean, env?: Record<string, string | undefined>, run?: typeof spawnCollect,
 *   list?: () => Promise<any>, kill?: (target: number) => unknown }} [opts]
 * @returns {Promise<boolean>} true when the listing named the root and its children were ended
 */
export async function endStartedTree(pid, { alive = () => true, env = process.env, run = spawnCollect, list, kill = (target) => process.kill(target) } = {}) {
  let processes
  try {
    processes = await (list ? list() : listWin32Rows(env, run))
  } catch {
    return false
  }
  if (!Array.isArray(processes) || !processes.some((p) => p.pid === pid) || !alive()) return false
  for (const target of win32ShimTargets(processes, pid)) {
    try {
      kill(target)
    } catch {
      // Already gone.
    }
  }
  return true
}

/**
 * One CLI run with execFile's answers (a non zero exit or a timeout rejects with `code`, `stdout`),
 * through the repo's collector. On a timeout on Windows what its shim started is ended too.
 * @param {string} file
 * @param {string[]} args
 * @param {{ env?: Record<string, string | undefined>, cwd?: string, timeout?: number, maxBuffer?: number,
 *   platform?: string, spawnImpl?: any, killTree?: (pid: number, state: { alive: () => boolean }) => Promise<unknown> }} [opts]
 */
export async function boundedExec(file, args, { env, cwd, timeout = ACCOUNT_READ_TIMEOUT_MS, maxBuffer = 16 * 1024, platform = process.platform, spawnImpl, killTree = (pid, state) => endStartedTree(pid, { ...state, env }) } = {}) {
  const run = await spawnCollect(file, args, {
    env, cwd, timeoutMs: timeout, ...(spawnImpl ? { spawnImpl } : {}),
    ...(platform === 'win32' ? { killTree } : {}),
  })
  if (run.spawnError) throw run.spawnError
  if (run.timedOut) throw Object.assign(new Error(`${file} timed out`), { code: 'ETIMEDOUT', killed: true, stdout: run.stdout })
  if (run.stdout.length > maxBuffer) throw Object.assign(new Error(`${file} said too much`), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', stdout: '' })
  if (run.code !== 0) throw Object.assign(new Error(`${file} exited ${run.code}`), { code: run.code, signal: run.signal, stdout: run.stdout })
  return { stdout: run.stdout, stderr: run.stderr }
}

/**
 * One status read per config folder a minute, whatever path asks, failures included; never two at
 * once for one folder. `read(input)` answers a { read, signedIn, account } value (a failed read is
 * { read: false }); every answer carries `readAt`, when its read started. `read(input, { after })`
 * answers only from a read started at or after that time: it joins one, waits out an older one still
 * running and then starts one, so a folder never has two at once.
 * @param {{ read: (input: { key: string, env: Record<string, string>, cwd: string }) => Promise<any>,
 *   now?: () => number, everyMs?: number }} input
 */
export function createStatusReader({ read, now = Date.now, everyMs = ACCOUNT_READ_EVERY_MS }) {
  const kept = new Map()
  const lastAnswer = new Map()
  const answered = createReadLog()
  const start = (input) => {
    const at = now()
    const entry = { at, done: false, value: null, promise: null }
    // Started now (not on a later tick), so two looks in one sweep can never start two reads.
    let running
    try {
      running = Promise.resolve(read(input))
    } catch (error) {
      running = Promise.reject(error)
    }
    entry.promise = running
      .then(
        (v) => (v && typeof v === 'object' && v.read === true
          ? { read: true, signedIn: v.signedIn === true, account: typeof v.account === 'string' ? v.account : null,
              ...(typeof v.seat === 'string' && { seat: v.seat }), readAt: at }
          : { read: false, signedIn: false, account: null, readAt: at }),
        () => ({ read: false, signedIn: false, account: null, readAt: at }),
      )
      .then((value) => {
        entry.done = true
        entry.value = value
        lastAnswer.set(input.key, value)
        if (value.read) answered.note(input.key, value.readAt, value.signedIn ? value.account : null, now())
        return value
      })
    kept.set(input.key, entry)
    return entry
  }
  // A read still running is never doubled, however old; a finished one stands for its minute.
  const current = (input) => {
    const entry = kept.get(input.key)
    if (entry && (!entry.done || (now() - entry.at >= 0 && now() - entry.at < everyMs))) return entry
    return null
  }
  const readSince = async (input, after, exclude = undefined) => {
    for (;;) {
      const entry = kept.get(input.key)
      if (entry && !entry.done) {
        if (entry !== exclude && entry.at >= after && now() - entry.at >= 0) return entry.promise
        await entry.promise
        continue
      }
      const standing = current(input)
      if (standing && standing !== exclude && standing.at >= after) return standing.value
      return start(input).promise
    }
  }
  // The background reads (keepFresh) wait their turn in one lane, ACCOUNT_KEEP_AT_ONCE wide.
  const keepQueue = new Map()
  let keeping = 0
  const keepDue = (key) => {
    const last = kept.get(key)
    return !(last && (!last.done || (now() - last.at >= 0 && now() - last.at < ACCOUNT_KEEP_EVERY_MS)))
  }
  const pumpKeep = () => {
    for (const [key, input] of keepQueue) {
      if (keeping >= ACCOUNT_KEEP_AT_ONCE) return
      keepQueue.delete(key)
      if (!keepDue(key)) continue
      keeping++
      start(input).promise.then(() => {
        keeping--
        pumpKeep()
      })
    }
  }
  return {
    // A probe can finish in the same clock tick as the cached sign-in check.
    read: (input, { after = NaN, fresh = false } = {}) => (Number.isFinite(after)
      ? readSince(input, after, fresh ? kept.get(input.key) : undefined)
      : (current(input) ?? start(input)).promise),
    /** Never blocks: the answer of a read started in the last minute; while a newer one runs, the last
     *  one to answer if it is under ACCOUNT_LAST_READ_KEEPS_MS old; else null. */
    peek: (input) => {
      const entry = current(input) ?? start(input)
      if (entry.done) return entry.value
      const last = lastAnswer.get(input.key)
      return last && now() - last.readAt >= 0 && now() - last.readAt < ACCOUNT_LAST_READ_KEEPS_MS ? last : null
    },
    /** Is a read running now whose last answer is too old for `peek` to give? Then the looks are further apart than
     *  that answer is kept, and one that only peeks never sees an answer (lib/watcher-limit.mjs freeLimitFor). */
    expired: (input) => {
      const entry = kept.get(input.key)
      const last = lastAnswer.get(input.key)
      return Boolean(entry && !entry.done && last) && !(now() - last.readAt >= 0 && now() - last.readAt < ACCOUNT_LAST_READ_KEEPS_MS)
    },
    /** The last read that answered before `atMs`, at most ten minutes before it, or null. */
    before: (input, atMs) => answered.before(input.key, atMs),
    /** The first answered read started since `atMs`, within five minutes of it, or null. */
    after: (input, atMs) => answered.after(input.key, atMs),
    /** The read log itself, for the switcher (lib/helper-accounts.mjs), keyed by statusInput's key. */
    log: answered,
    /** The account id each token stands for, as an account file named both (noteAccountFile). In memory only:
     *  never logged, never written. */
    ids: new Map(),
    /** Never waits: queues a read only when the last one is ACCOUNT_KEEP_EVERY_MS old, so the next limit
     *  has a read from before it to compare with. */
    keepFresh: (input) => {
      if (!keepDue(input.key)) return
      keepQueue.set(input.key, input)
      pumpKeep()
    },
  }
}

/** The limit watch's view of a reader. Called, it answers at once and never throws; `fresh` alone waits for a read. */
/** @param {{ peek: (input: any) => any, read?: (input: any, opts?: { after?: number }) => Promise<any>, before?: (input: any, atMs: number) => any, after?: (input: any, atMs: number) => any, keepFresh?: (input: any) => void, expired?: (input: any) => boolean, ids?: Map<string, string> }} reader */
export function peekAccount(reader) {
  /** @param {{ env?: Record<string, string | undefined>, home: string, configDir?: string | null, platform?: string }} input
   *  @returns {{ ok: true, token: string, readAt: number } | { ok: false, why: string }} */
  const inputOf = ({ env = {}, home, configDir = null, platform = process.platform }) => statusInput({ env, home, configDir, platform })
  const answerOf = (/** @type {any} */ value) => {
    if (!value) return { ok: false, why: 'pending' }
    if (!value.read) return { ok: false, why: 'failed' }
    if (!value.signedIn) return { ok: false, why: 'signed_out' }
    return value.account ? { ok: true, token: value.account, readAt: value.readAt } : { ok: false, why: 'no_account' }
  }
  const peek = (/** @type {any} */ asked) => {
    try {
      return answerOf(reader.peek(inputOf(asked)))
    } catch {
      return { ok: false, why: 'failed' }
    }
  }
  return Object.assign(peek, typeof reader.read === 'function' ? {
    /**
     * The answer of a read begun at or after `atMs`, awaited: the one a look just started, else a new one. `peek`
     * gives a look the last read that answered while a newer one runs, which may be a minute and more old.
     * Never throws. @param {any} asked @param {number} atMs
     */
    fresh: async (asked, atMs) => {
      try {
        return answerOf(await reader.read?.(inputOf(asked), { after: atMs }))
      } catch {
        return { ok: false, why: 'failed' }
      }
    },
  } : {}, {
    /** @param {any} asked @param {number} atMs */
    before: (asked, atMs) => reader.before?.(inputOf(asked), atMs) ?? null,
    /** @param {any} asked */
    expired: (asked) => reader.expired?.(inputOf(asked)) === true,
    /** @param {any} asked */
    keepFresh: (asked) => reader.keepFresh?.(inputOf(asked)),
    ids: reader.ids ?? null,
  }, typeof reader.after === 'function' ? {
    /** The first read since a limit, from the reader's log. @param {any} asked @param {number} atMs */
    after: (asked, atMs) => reader.after?.(inputOf(asked), atMs) ?? null,
  } : {})
}
