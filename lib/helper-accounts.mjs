import { randomUUID } from 'node:crypto'
import nodeFs, {
  chmodSync, constants, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { mungeCwd } from './watcher-keepalive.mjs'
import { readStatusTap } from './subscription-usage-store.mjs'
import { rememberUsageAccount } from './subscription-usage.mjs'
import { ANY_MODEL, WEEK_READING_MAX_AGE_MS, accountRoom, mostWeekRoom, roomBlocked } from './helper-account-limits.mjs'
import { LIMIT_ACCOUNT_FRESH_MS, LIMIT_ACCOUNT_SETTLE_MS, accountAtLimitFrom, accountChanged, createReadLog } from './limit-screen.mjs'
import { LIMIT_HOLD_AFTER_RESET_MS, LONG_USAGE_LIMIT_FRESH_MS } from './watcher-checkup.mjs'

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const SESSION_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const FORK_READ_BYTES = 256 * 1024
const LABEL = /^[\p{L}\p{N}][\p{L}\p{N} ._()'-]{0,47}$/u
const MAX_PROFILES = 32
const MAX_AGENT_ROWS = 64
const MAX_BLOCKS = 8
const CREDENTIAL_LABEL = /(?:\b(?:sk[-_]|pair_|gh[pousr]_|xox[baprs]-|AKIA)[\w-]{4,}|^[A-Za-z0-9_-]{30,}$)/i
const FRESH_MS = 10 * 60_000
const STATUSES = new Set([
  'saved', 'restarting', 'back_online', 'restored', 'failed', 'needs_sign_in',
  'waiting_for_limit', 'waiting_for_room',
])
/** The timings this watcher runs. The server offers Switch at limit and Auto only to a watcher that lists them. */
export const ACCOUNT_MODES = Object.freeze(['now', 'limit', 'auto'])
const RULE_MODES = new Set(['limit', 'auto'])
// Only these fixed explanations can leave the computer. Never copy a file or command error to the owner.
const REFUSAL_REASONS = new Map([
  ['unread', 'the login cannot be checked'],
  ['agent_unread', 'an agent that is running on this computer cannot be checked. Restart your agents there, then try again'],
  ['login_changed', 'the selected login changed'],
  ['same_account', 'a different account could not be confirmed'],
  ['transcript_unavailable', 'the conversation cannot be opened in the selected account'],
  ['restart_failed', 'the restart failed'],
  ['interrupted', 'the previous request was interrupted'],
  ['session_changed', 'another conversation is open'],
  ['session_unbound', 'the current conversation cannot be confirmed'],
  ['transcript_unreadable', 'the last record cannot be read'],
  ['permission_or_work_pending', 'a permission request or other work is pending'],
  ['owner_message_pending', 'a message is waiting for an answer'],
  ['background_job', 'a background job is running'],
  ['process_tree_unreadable', 'the running processes cannot be checked'],
  ['restart_state_unreadable', 'the session state cannot be read'],
  ['claude_changed', 'a new Claude session started'],
  ['daemon_changed', 'the running session changed'],
  ['hook_activity', 'the conversation is still active'],
  ['limit_changed', 'the usage limit changed'],
  ['turn_or_message_pending', 'a turn or message is still pending'],
])
function ownerReason(status, reason) {
  const explanation = status === 'failed' && REFUSAL_REASONS.get(reason)
  return explanation ? { statusReason: `Switch cancelled because ${explanation}.` } : {}
}
const MAX_REFUSED = 8
/** How many jobs past their first change are remembered (as many as the registry's receipts). */
const MAX_CHANGED = 64
/** A look of the watcher's loop whose status read has not landed yet. */
const READ_OUT = Object.freeze({ pending: true })
/** While a newer read runs, the last finished one still counts for this long (two heartbeats). */
const LAST_READ_KEEPS_MS = 2 * 60_000
const BLOCK_KEY = /^(?:\*|[a-z]{2,24})$/
const denied = () => {
  throw new Error('account_change_refused')
}
export const ACCOUNT_ANSWER_FILE = 'helper-account-answer.json'
/** The server a saved address belongs to. The Helper saves the bare address and an agent saves it with
 *  /api/v1, so the two are compared by this and never as written. null when there is no address. */
export function backendRoot(url) {
  if (typeof url !== 'string') return null
  return url.trim().replace(/\/+$/, '').replace(/\/api\/v1$/, '') || null
}
export const accountsRoot = (home) => join(home, '.bgos-agent', 'helper-accounts')
export function profileDirectory(home, id) {
  if (!UUID.test(id)) return denied()
  return join(accountsRoot(home), id)
}

/** Only complete records in this project's transcript can establish a copy. Check the
 * whole bounded prefix so a later conflicting parent cannot be hidden by an early match. */
export function forkedFromPin(accountDir, sessionId, pin, cwd, fs = nodeFs) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId) || typeof pin !== 'string' || !SESSION_ID.test(pin)) return false
  if (typeof cwd !== 'string' || !cwd) return false
  try {
    const projects = join(accountDir, 'projects')
    const project = join(projects, mungeCwd(cwd))
    const file = join(project, sessionId + '.jsonl')
    if (![accountDir, projects, project].every(dir => fs.lstatSync(dir).isDirectory()) || !fs.lstatSync(file).isFile()) return false
    const fd = fs.openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
    try {
      const stat = fs.fstatSync(fd)
      if (!stat.isFile()) return false
      const bytes = Buffer.alloc(Math.min(FORK_READ_BYTES, stat.size))
      const read = fs.readSync(fd, bytes, 0, bytes.length, 0)
      if (read !== bytes.length) return false
      // A final record without a newline counts only at EOF, never at a prefix cut.
      const end = read === stat.size ? read : bytes.lastIndexOf(10) + 1
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end))
      let found = false
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        const record = JSON.parse(line)
        if (!record || typeof record !== 'object' || Array.isArray(record)) return false
        if (Object.hasOwn(record, 'sessionId') && record.sessionId !== sessionId) return false
        if (!Object.hasOwn(record, 'forkedFrom')) continue
        if (record.forkedFrom?.sessionId !== pin) return false
        found = true
      }
      return found
    } finally {
      fs.closeSync(fd)
    }
  } catch { return false }
}

const registryPath = (home) => join(accountsRoot(home), 'registry.json')
export function readAccountRegistry(home) {
  try {
    const path = registryPath(home)
    if (
      !lstatSync(join(home, '.bgos-agent')).isDirectory() ||
      !lstatSync(accountsRoot(home)).isDirectory() ||
      !lstatSync(path).isFile()
    )
      throw new Error('accounts_unavailable')
    const value = JSON.parse(readFileSync(path, 'utf8'))
    if (
      value?.version !== 1 ||
      !Array.isArray(value.accounts) ||
      value.accounts.length > MAX_PROFILES ||
      !value.targets ||
      typeof value.targets !== 'object' ||
      Array.isArray(value.targets)
    )
      throw new Error('accounts_unavailable')
    // One entry a later, stricter rule refuses hides that account only, never every
    // other saved login and every agent start on this computer (finding F3).
    const ids = new Set()
    value.accounts = value.accounts.filter((a) => {
      const ok = UUID.test(a?.id) && !ids.has(a.id) && typeof a.label === 'string' && LABEL.test(a.label) && !CREDENTIAL_LABEL.test(a.label)
      if (ok) ids.add(a.id)
      return ok
    })
    return value
  } catch (e) {
    if (e?.code === 'ENOENT') return null
    throw new Error('accounts_unavailable')
  }
}

function save(home, registry) {
  const dir = accountsRoot(home)
  mkdirSync(dir, { mode: 0o700, recursive: true })
  if (!lstatSync(dir).isDirectory()) return denied()
  chmodSync(dir, 0o700)
  const temp = join(dir, randomUUID() + '.tmp')
  writeFileSync(temp, JSON.stringify(registry), { mode: 0o600, flag: 'wx' })
  renameSync(temp, registryPath(home))
}

function safeUsage(value, now) {
  if (!value || ![value.short, value.week, value.model].every((n) => Number.isFinite(n) && n >= 0 && n <= 100)) return null
  const at = Date.parse(value.readAt)
  const reset = Date.parse(value.resetAt)
  if (!Number.isFinite(at) || at > now || now - at > FRESH_MS || !(reset > now)) return null
  return {
    short: value.short,
    week: value.week,
    model: value.model,
    resetAt: new Date(reset).toISOString(),
    readAt: new Date(at).toISOString(),
  }
}

function statusWindow(raw, now, keepPassed = false) {
  const used = raw?.used_percentage
  const reset = raw?.resets_at
  if (!Number.isFinite(used) || used < 0 || used > 100 || !Number.isSafeInteger(reset) || reset <= 0) return
  const date = new Date(reset * 1000)
  if ((keepPassed || date.getTime() > now) && date.getUTCFullYear() <= 9999) return { used, resetAt: date.toISOString() }
}

function reportedAnswer(target, row, ids, now) {
  const receipt = row.answerReceipt
  if (!receipt || !target || target.transition || target.pairingId !== row.pairingId) return null
  if (typeof target.rpcId !== 'string' || !UUID.test(target.rpcId) || receipt.rpcId !== target.rpcId) return null
  if (!ids.has(target.choice) || receipt.accountId !== target.choice) return null
  // Auto can switch more than once under the same RPC, even back to the same account.
  if (!Number.isFinite(target.switchedAt) || receipt.switchedAt !== target.switchedAt) return null
  // Older daemons wrote a single matched time. New receipts can precede verification.
  const ended = receipt.firstBySession === undefined
    ? (typeof receipt.at === 'string' ? Date.parse(receipt.at) : NaN)
    : SESSION_ID.test(target.pin) && receipt.firstBySession?.[target.pin]
  if (!Number.isFinite(ended) || ended < target.switchedAt || ended > now) return null
  return { rpcId: target.rpcId, at: new Date(ended).toISOString(), accountId: target.choice }
}

// Capkeeper atomically replaces this per-profile file. Its mtime dates the sample,
// including when a signed-in profile has had no new turns for a while. The owner's
// view shows only a fresh sample; Auto may compare week room from a sample up to a
// day old, and a week whose reset passed since counts as a full week.
function readStatusWindows(profile, now, { maxAge = FRESH_MS, keepPassed = false } = {}) {
  const sample = readStatusTap(profile)
  if (!sample) return
  const age = now - Date.parse(sample.readAt)
  if (age < 0 || age > maxAge) return
  const windows = sample.value?.rate_limits
  const fiveHour = statusWindow(windows?.five_hour, now, keepPassed)
  const week = statusWindow(windows?.seven_day, now, keepPassed)
  if (fiveHour || week) return {
    readAt: sample.readAt,
    ...(fiveHour && { fiveHour }),
    ...(week && { week }),
  }
}

/** Later inventory can only veto a decision. A save without a restart
 * (stopped agent or unchanged login) must meet the same identity check. */
export function accountSwitchConflict(requested, fresh, atLimit) {
  if (!fresh || fresh.pairingId !== requested.pairingId || fresh.userId !== requested.userId)
    return 'restart_state_unreadable'
  if (fresh.sessionId !== requested.sessionId || (fresh.liveSessionId && fresh.liveSessionId !== requested.sessionId))
    return 'session_changed'
  if (fresh.daemonPid !== requested.daemonPid || fresh.claudePid !== requested.claudePid ||
      fresh.startedAtMs !== requested.startedAtMs || fresh.stopped !== requested.stopped ||
      fresh.configDir !== requested.configDir || fresh.cwd !== requested.cwd || fresh.accountId !== requested.accountId)
    return 'daemon_changed'
  if (fresh.liveSessionId !== requested.liveSessionId) return 'session_unbound'
  if (atLimit && (fresh.limit?.atMs !== requested.limit.atMs || fresh.limit?.eventId !== requested.limit.eventId))
    return 'limit_changed'
  return null
}

/** What a target says about an agent under this pairing. A record of an earlier pairing says nothing about
 * it, except where the agent's own login is: the launcher reads the owner's guardrails from that folder. */
function recordFor(target, pairingId) {
  if (target?.pairingId === pairingId) return target
  return target?.originalDir ? { originalDir: target.originalDir } : {}
}

/** What a computer that is connected again still knows about its agents: where their own logins are. */
const ownFolders = (registry) => Object.fromEntries(Object.entries(registry?.targets ?? {})
  .filter(([, target]) => target?.originalDir)
  .map(([key, { assistantId, originalDir }]) => [key, { assistantId, originalDir }]))

/** Does this agent have a login under this pairing already, chosen by the owner or kept? Then a changed
 * computer default never moves it. */
const settled = (target, pairingId) =>
  target?.pairingId === pairingId && (target.kept === true || Object.hasOwn(target, 'choice'))

/** An agent keeps the login it last started on: a changed computer default is for new starts only.
 * For each agent that has started and has no choice of its own under its pairing, write that login
 * down as its choice, null for the computer's own sign in. `kept` says the owner did not choose it,
 * so a start whose saved login is gone falls back instead of refusing (lib/helper-account-launch.mjs).
 * An agent that never started gets no note, and so takes the default at its first start.
 * `lastStart` (lib/helper-account-watcher.mjs lastStartOf) is null for one that never did. When its own
 * folder is `linked`, a launcher from before notes refuses to start on a null choice: that note says
 * `kept` alone, which such a launcher reads as no choice at all.
 * True when it changed `state`; the caller commits. */
export function keepWhereTheyAre(state, rows) {
  let changed = false
  for (const { assistantId, pairingId, lastStart } of rows) {
    if (!Number.isSafeInteger(assistantId) || assistantId <= 0 || !lastStart) continue
    const target = state.targets[assistantId]
    // A move still open under an earlier pairing ends first.
    if (settled(target, pairingId) || (target?.pairingId !== pairingId && target?.transition)) continue
    const { accountId, linked } = lastStart
    state.targets[assistantId] = {
      ...recordFor(target, pairingId), assistantId, pairingId, ...((accountId || !linked) && { choice: accountId }), kept: true,
    }
    changed = true
  }
  return changed
}

/** The watcher is the registry's only writer. All starts read the atomically
 * replaced file. The restart port calls publish synchronously after its
 * safety checks, immediately before it asks the launcher to act.
 * `readLog` (lib/limit-screen.mjs createReadLog) and `logKeys`: the process's one read log, the status
 * reader's (lib/helper-account-watcher.mjs), and its key for a saved login's folder and an agent's own,
 * so the reads the limit watch keeps count here too. Without them the switcher keeps its own.
 * `keepOwnRead(row, limitAtMs?)`: never waits; keeps a read of an agent's own login (no saved one) for
 * the account at its next limit, and asks one since a limit inside its window, so a press needs no
 * keep-alive limit watch to have them.
 * `unnoted()`: the ids of agents that run now but cannot be noted (keepWhereTheyAre), because what says who
 * they are or when they started cannot be read. A new default could move them later, so it is refused.
 * `signIns`: what the last answered read of each saved login said, by its id (true: signed in), as the last
 * process of this Helper left it (`previous`), and where a change is written down (`save`). */
export function createHelperAccounts({ home, credentials, now = Date.now, inventory, unnoted = () => [], measure, restart, ownAccount = async () => ({ read: false }), uuid = randomUUID, readLog = createReadLog(), logKeys = {}, keepOwnRead = () => {}, signIns = {} }) {
  const pairingId = Number(credentials.pairingId)
  const { machineId } = credentials
  // Review #4: a pairing number is local to one backend's database. The registry is bound to the
  // backend that issued it, and another deployment that hands out the same number sees nothing.
  const backendUrl = typeof credentials.backendUrl === 'string' ? credentials.backendUrl : null
  const sameBackend = (reg) => backendRoot(reg.backendUrl) === backendRoot(backendUrl)
  const load = () => {
    const reg = readAccountRegistry(home)
    if (reg && (reg.machineId !== machineId || reg.pairingId !== pairingId || !sameBackend(reg))) return null
    return reg
  }
  const commit = (state) => save(home, state)
  /** A job that threw after it changed something, reported as `failed` under its own id until the
   *  registry records a newer status (memory only: its own write may be what failed). */
  let lateFailure = null
  const rowsOf = async (state) => (await inventory()).filter((r) => r.userId === state.ownerUserId)
  // `readFailed`: the status read failed or timed out (or threw); that says nothing about the login.
  // `account`: the Claude account the read named, as a lib/claude-account-id.mjs token, or null.
  // `readAt`: when its status read started (a read stands for a minute, lib/claude-account-id.mjs).
  // `after` (a Switch press): only a read started at or after that time answers.
  // Every answered read is remembered, with when it answered, so a limit can ask who was signed in just
  // before it and who first after it (M2).
  const loginKey = logKeys.login ?? ((id) => `login:${id}`)
  const ownKey = logKeys.own ?? ((row) => `own:${row.configDir ?? ''}`)
  // Only the report (snapshot) falls back on these, so a read that failed is never sent as signed out.
  // A switch never does: it goes by a read that answered, or waits.
  const lastSignIns = new Map(Object.entries(signIns.previous ?? {}).filter(([id, on]) => UUID.test(id) && typeof on === 'boolean'))
  const keepSignIn = (id, on) => {
    if (lastSignIns.get(id) === on) return
    lastSignIns.set(id, on)
    signIns.save?.(Object.fromEntries(lastSignIns))
  }
  const readingFor = async ({ id, label }, model, opts) => {
    const reading = await measure({ id, label }, model, opts).catch(() => null)
    const seen = {
      id,
      label,
      signedIn: reading?.signedIn === true,
      usage: safeUsage(reading?.usage, now()),
      account: typeof reading?.account === 'string' ? reading.account : null,
      seat: reading?.seat,
      readFailed: reading === null || reading?.readFailed === true,
      readAt: Number.isFinite(reading?.readAt) ? reading.readAt : null,
    }
    if (!seen.readFailed) {
      readLog.note(loginKey(id), seen.readAt, seen.signedIn ? seen.account : null, now())
      keepSignIn(id, seen.signedIn)
    }
    return seen
  }
  const readOwn = async (row, opts) => {
    const own = await Promise.resolve().then(() => ownAccount(row, opts)).catch(() => null)
    if (own?.read === true) readLog.note(ownKey(row), own.readAt, own.account, now())
    return own
  }
  // The loop's looks never wait on the CLI. Their reads run beside it, one at a time; an answer already
  // in hand counts at once. Otherwise the last finished read counts while it is young (the heartbeat is
  // as long as a read's minute, so a look that only ever waited for a new read would never act), and
  // with none the look answers READ_OUT: nothing moves, and the next look has the answer.
  const sideReads = new Map()
  let sideLane = Promise.resolve()
  const young = (value) => Number.isFinite(value?.readAt) && now() - value.readAt >= 0 && now() - value.readAt < LAST_READ_KEEPS_MS
  const nextTurn = () => new Promise((done) => setImmediate(() => done(READ_OUT)))
  /** A read the loop waits for (the last word before a restart), in the same lane as the reads beside it,
   *  so the loop never has two reads out at once. */
  const inLane = (read) => {
    const run = sideLane.then(read).catch(() => null)
    sideLane = run
    return run
  }
  async function lookBeside(login, after, read) {
    // One slot per login and per `after`, so two agents waiting on one login each keep their own read.
    const key = `${login}:${after ?? 'any'}`
    let slot = sideReads.get(key)
    if (!slot) {
      for (const [other, kept] of sideReads) if (!kept.out && !young(kept.last)) sideReads.delete(other)
      sideReads.set(key, (slot = { out: null, last: null }))
    }
    const mine = slot
    mine.out ??= sideLane = sideLane
      .then(read)
      .catch(() => null)
      .then((value) => {
        mine.last = value
        mine.out = null
        return value
      })
    // A read counts while it is young and, asked for one since a time (a limit, a press), only from then on.
    const fits = (value) => young(value) && (after === undefined || value.readAt >= after)
    const landed = await Promise.race([mine.out, nextTurn()])
    // The same holds for a read that lands during this look (it may have begun before a sleep).
    if (landed !== READ_OUT && (!Number.isFinite(landed?.readAt) || fits(landed))) return landed
    return fits(mine.last) ? mine.last : READ_OUT
  }
  const beside = {
    readingFor: (account, model, opts) =>
      lookBeside(loginKey(account.id), opts?.after, () => readingFor(account, model, opts)),
    readOwn: (row, opts) => lookBeside(ownKey(row), opts?.after, () => readOwn(row, opts)),
  }
  // At a limit, a login counts only on a read taken since the limit began: one from before it may
  // name a seat it has been signed out of since (a read stands for a minute).
  const readSince = (reading, atMs) => typeof reading?.readAt === 'number' && reading.readAt >= atMs
  // Match the transcript the watcher read, even while the disk pin catches up with a live copy.
  const limitSession = row => row.liveSessionId || row.sessionId
  const limitRecord = (target, row) => target?.limitsBySession?.[limitSession(row)]

  // A saved login always has a launch recipe. Without its start, even reads on both
  // sides of the refusal may describe a different login that inherited the transcript.
  function limitOnThisLaunch(row) {
    if (row.accountId && !Number.isFinite(row.startedAtMs)) return false
    return row.limit.atMs > (row.startedAtMs ?? 0)
  }

  /** A restart can carry a refusal across launches only on the verified source login.
   *  The computer default can change without changing the agent's choice or switchedAt. */
  function limitAccountFor(target, row, limit) {
    const kept = limitRecord(target, row)
    if (!limitOnThisLaunch(row)) {
      if (!Number.isFinite(row.startedAtMs) || limit.atMs >= row.startedAtMs || !(limit.resetsAtMs > now()) ||
          kept?.atMs !== limit.atMs || kept.accountId !== row.accountId || kept.eventId !== limit.eventId) return null
    }
    if (kept?.atMs === limit.atMs) return typeof kept.token === 'string' ? kept.token : null
    // Bind a pre-map watcher's single reading once. After that the compatibility copy can describe
    // another conversation at the very same time. The final status read must still confirm the seat.
    if (!target?.limitsBySession && target?.limitAccount?.atMs === limit.atMs &&
        Number.isFinite(row.startedAtMs) && row.sessionId && limitSession(row) === row.sessionId &&
        (!target.pin || target.pin === row.sessionId) && (target.choice === undefined || target.choice === row.accountId))
      return typeof target.limitAccount.token === 'string' ? target.limitAccount.token : null
    return limitAccountFromLog(row, limit)
  }

  /** The account at a limit from the read log alone (it never starts a read): the first answered read of
   *  the agent's saved login (or its own login) STARTED since the limit and within LIMIT_ACCOUNT_FRESH_MS
   *  of it, when it names the same account as the last read that ANSWERED before the limit (one still
   *  running at the limit may have seen a login change after it). A token, null when unknown for good
   *  (they differ, one is missing, or the window and its settle time passed with no read), or undefined
   *  while it may still be learnt. */
  function limitAccountFromLog(row, limit) {
    const key = row.accountId ? loginKey(row.accountId) : ownKey(row)
    const first = readLog.after(key, limit.atMs)
    if (!first) return now() - limit.atMs > LIMIT_ACCOUNT_FRESH_MS + LIMIT_ACCOUNT_SETTLE_MS ? null : undefined
    return accountAtLimitFrom(readLog.before(key, limit.atMs), first)
  }
  // The earliest watchers used the status alone, later ones also persisted a hold on the rule.
  const deferred = target => target?.status === 'waiting_for_turn' || target?.rule?.hold

  // Both manual and Auto decisions update the timestamp read by older watchers.
  function unscopedLimitTime(target) {
    const seen = target.limitSeenAt
    if (!target.limitsBySession || !Number.isFinite(seen) || target.legacyAutoSeenAt === seen) return
    if (!Object.values(target.limitsBySession).some(record => record?.autoSeenAt === seen)) return seen
  }

  // An older writer preserves the session map, but records a terminal Auto refusal only in
  // limitSeenAt. Reconcile it before replacing the rule or recording a different conversation.
  function importAutoRefusal(target, row) {
    if (target?.rule?.mode !== 'auto' || !target.armed || target.status !== 'failed') return false
    const seen = unscopedLimitTime(target)
    if (seen === undefined) return false
    // Prefer the live conversation if two independent errors share the same timestamp.
    const current = row?.limit?.atMs === seen && limitRecord(target, row)
    if (current?.atMs === seen) {
      current.autoSeenAt = seen
      current.autoEventId = row.limit.eventId
    } else {
      const matches = Object.values(target.limitsBySession).filter(record => record?.atMs === seen)
      if (matches.length === 1) {
        matches[0].autoSeenAt = seen
        delete matches[0].autoEventId
      } else target.legacyAutoSeenAt = seen
    }
    return true
  }

  // Only the refusal follows a copied event. A new conversation must establish its own login.
  function copiedDecision(target, row) {
    const session = limitSession(row)
    if (!session || !row.limit) return false
    const { atMs, eventId } = row.limit
    return Object.entries(target.limitsBySession ?? {}).some(([pin, record]) => {
      if (record?.autoSeenAt !== atMs || pin === session) return false
      if (eventId && record.autoEventId) return eventId === record.autoEventId
      if (pin.toLowerCase() === session.toLowerCase()) return true
      // Older records have no error UUID. Equal times alone cannot connect two conversations.
      const dir = row.accountId ? profileDirectory(home, row.accountId) : row.configDir || join(home, '.claude')
      return forkedFromPin(dir, session, pin, row.cwd)
    })
  }
  function autoSpent(target, row) {
    // A pre-upgrade decision has no pin. Keep it spent even after another pin reports a limit.
    const legacy = target.limitsBySession ? target.legacyAutoSeenAt : target.limitSeenAt
    const seen = limitRecord(target, row)?.autoSeenAt
    return row.limit?.atMs <= Math.max(seen ?? 0, legacy ?? 0) || copiedDecision(target, row)
  }
  function rememberLimitAccount(target, row, token) {
    const { atMs, resetsAtMs, eventId } = row.limit
    const previous = limitRecord(target, row)
    if (previous?.atMs === atMs && previous.token === token) return false
    if (!target.limitsBySession) target.legacyAutoSeenAt = target.limitSeenAt
    const records = target.limitsBySession ??= {}
    // Keep one record per conversation until even the longest transcript limit would be stale.
    const at = now()
    for (const [pin, event] of Object.entries(records)) {
      if (!event || event.until < at) delete records[pin]
    }
    // Retain the last account and decision in the format older watchers read.
    target.limitAccount = { atMs, token }
    const copied = copiedDecision(target, row)
    records[limitSession(row)] = {
      atMs, token, accountId: row.accountId, eventId, autoSeenAt: copied ? atMs : previous?.autoSeenAt,
      autoEventId: copied ? eventId : previous?.autoEventId,
      until: Math.max(atMs + LONG_USAGE_LIMIT_FRESH_MS, resetsAtMs + LIMIT_HOLD_AFTER_RESET_MS),
    }
    return true
  }
  /** The Claude account the agent hit this limit on (limitAccountFromLog), kept on the target as a one
   *  way token for that limit; null is kept too, and then only the reset counts. While nothing since the
   *  limit is logged inside its window, one read since it is asked for. Null when unknown or the read
   *  failed: then nothing switches (rule C). READ_OUT while its read is still out. */
  async function accountAtLimit(state, target, row, model, limit, { readingFor, readOwn }) {
    const saved = row.accountId ? state.accounts.find((a) => a.id === row.accountId) : null
    if (row.accountId && !saved) return null
    let found = limitAccountFor(target, row, limit)
    if (found === undefined && now() - limit.atMs <= LIMIT_ACCOUNT_FRESH_MS) {
      const reading = saved ? await readingFor(saved, model, { after: limit.atMs }) : await readOwn(row, { after: limit.atMs })
      if (reading === READ_OUT) return READ_OUT
      found = limitAccountFor(target, row, limit)
    }
    // Past the window a read begun inside it may still answer: wait for it. Inside it, a failed read.
    if (found === undefined) return now() - limit.atMs > LIMIT_ACCOUNT_FRESH_MS ? READ_OUT : null
    if (rememberLimitAccount(target, row, found)) commit(state)
    return found
  }
  /** Every agent's account at its limit is worked out from the read log as soon as it can be, rule or
   *  not, and kept on this computer: a press made later, even after the watcher restarted, still has it.
   *  It waits for no read: an agent on its own login (saved logins are read by every heartbeat) has one
   *  kept while it has no limit, and one asked for since its limit inside the window (keepOwnRead). */
  function noteLimitAccounts(state, rows) {
    let changed = false
    for (const row of rows) {
      const limit = row.limit
      if (!Number.isSafeInteger(row.assistantId) || row.assistantId <= 0) continue
      const key = String(row.assistantId)
      const target = state.targets[key]
      if (target?.pairingId === row.pairingId && importAutoRefusal(target, row)) changed = true
      if (!limit || !Number.isFinite(limit.atMs)) {
        if (!row.accountId) keepOwn(row)
        continue
      }
      // Retire any older watcher's deferred request against its original event first.
      if (deferred(target) || (target && target.pairingId !== row.pairingId)) continue
      if (row.accountId && !state.accounts.some((a) => a.id === row.accountId)) continue
      const found = limitAccountFor(target, row, limit)
      if (found === undefined) {
        if (!row.accountId && now() - limit.atMs <= LIMIT_ACCOUNT_FRESH_MS) keepOwn(row, limit.atMs)
        continue
      }
      state.targets[key] ??= { assistantId: row.assistantId, pairingId: row.pairingId }
      if (rememberLimitAccount(state.targets[key], row, found)) changed = true
    }
    if (changed) commit(state)
  }
  // Review #10: the account a status is about rides with it, so a page opened later can name it.
  const status = (state, target, value, accountId = target.rule?.accountId ?? target.choice ?? null, reason = undefined, rpcId = target.rpcId) => {
    target.status = value
    state.status = value
    state.statusReason = target.statusReason = value === 'failed'
      ? (REFUSAL_REASONS.has(reason) ? reason : 'restart_failed') : undefined
    state.statusRpcId = rpcId
    state.statusAssistantId = target.assistantId ?? null
    state.statusAccountId = UUID.test(accountId) ? accountId : null
    commit(state)
    lateFailure = null
  }
  async function currentRow(state, target) {
    return (await rowsOf(state)).find((r) => r.assistantId === target.assistantId && r.pairingId === target.pairingId)
  }
  function followsPin(target, row, verified = false) {
    if (!row) return false
    const { pin } = target.transition
    // A new daemon can answer before its pin keeper has settled. Only that verified
    // boot may explain a lagging pin. Recovery must never stop a different live session.
    if (row.liveSessionId && row.liveSessionId !== row.sessionId && (!verified || row.sessionId !== pin)) return false
    const sessionId = row.liveSessionId || row.sessionId
    if (sessionId === pin) return true
    const dir = row.accountId ? profileDirectory(home, row.accountId) : row.configDir || join(home, '.claude')
    if (!forkedFromPin(dir, sessionId, pin, row.cwd)) return false
    // Both the recovery journal and the completed move must use the proven copy.
    target.transition.pin = sessionId
    target.pin = sessionId
    return true
  }
  function returned(row, desired, proof) {
    if (row?.accountId !== desired) return false
    if (proof === true) return true
    if (proof?.channelLive !== true || row.daemonPid == null || row.daemonPid === proof.previousPid || !row.liveSessionId) return false
    // The inventory read follows the verification await. Never transfer its
    // acknowledgement to a different daemon or a subsequent launch.
    return !proof.launch || (row.daemonPid === proof.launch.daemonPid && row.startedAtMs === proof.launch.startedAtMs)
  }
  // Only Auto continues after a decision.
  const endRule = (target) => {
    if (target.rule?.mode !== 'auto') delete target.rule
  }
  async function finish(state, target, row, proof) {
    const { desired, previous } = target.transition
    const verified = returned(row, desired, proof)
    const sameConversation = followsPin(target, row, verified)
    if (verified && sameConversation) {
      target.pin = target.transition.pin
      delete target.transition
      endRule(target)
      return status(state, target, 'back_online')
    }
    target.choice = previous
    const done = (outcome, reason) => {
      delete target.transition
      endRule(target)
      return status(state, target, outcome, outcome === 'restored' ? previous : desired, reason)
    }
    // The rollback restart runs at most once: 'started' is journalled before it, so a watcher
    // that dies inside it never restarts the agent again on its next look.
    if (target.transition.rollback) return done('failed', 'interrupted')
    // Review #1: recovery restarts only the conversation the switch was made for. A conversation
    // the owner opened since is never stopped by it; the previous login stays its next start's.
    if (!sameConversation) return done('failed', 'session_changed')
    target.transition.rollback = 'started'
    commit(state)
    const ok = await restart(row, previous).catch(() => false)
    if (ok?.started === false) return done('failed', ok.reason)
    const after = await currentRow(state, target)
    return done(returned(after, previous, ok) && followsPin(target, after, true) ? 'restored' : 'failed')
  }

  /** The last word before a restart: one read of the target started now and, at a limit, of the agent's
   *  own login. A read that says "another account" can be out of date by the time the restart fires.
   *  Null when the move still holds, else why it does not. */
  async function lastRead(state, row, selected, { atLimit, awayFrom }) {
    const after = now()
    const model = row.limit?.agentModel ?? row.model ?? null
    const account = state.accounts.find((a) => a.id === selected.id)
    const read = account && (await inLane(() => readingFor(account, model, { after })))
    if (!read || read.readFailed || !readSince(read, after)) return 'unread'
    if (!read.signedIn) return 'signed_out'
    if (read.account !== selected.account) return 'login_changed'
    if (!atLimit) return null
    if (!accountChanged(awayFrom, read.account)) return 'same_account'
    // One read at a time (the tick's reads never run two at once): the own login after the target.
    const own = await ownAccountSince(state, row, model, after)
    if (!own) return 'unread'
    if (!accountChanged(own, read.account)) return 'same_account'
    return own === awayFrom ? null : 'login_changed'
  }
  const keepOwn = (row, limitAtMs) => {
    try {
      keepOwnRead(row, limitAtMs)
    } catch {
      // The next look asks again; with no read only the reset counts.
    }
  }
  /** The account the agent's login names on a read started at or after `after`, or null. */
  async function ownAccountSince(state, row, model, after) {
    if (row.accountId) {
      const saved = state.accounts.find((a) => a.id === row.accountId)
      const reading = saved && (await inLane(() => readingFor(saved, model, { after })))
      return reading && !reading.readFailed && reading.signedIn && readSince(reading, after) ? reading.account : null
    }
    const reading = await inLane(() => readOwn(row, { after }))
    return reading?.read === true && typeof reading.account === 'string' && readSince(reading, after) ? reading.account : null
  }

  // A press lives only on this call stack. A manual refusal leaves any
  // existing rule and its RPC intact, but reports the new press by its own id.
  function refuse(state, target, accountId, reason) {
    const key = target.assistantId ?? 'computer'
    const prior = (state.targets[key] ??= target)
    return status(state, prior, reason === 'signed_out' ? 'needs_sign_in' : 'failed', accountId, reason, target.rpcId)
  }

  /** Once Auto selects a candidate, spend the decision before any more
   * awaits. A failed check, rejected command or watcher reload cannot
   * select another candidate for the same event. Only publish changes
   * the running agent's choice. */
  async function switchTo(state, target, row, selected, { atLimit = false, awayFrom } = {}) {
    // Only a refusal written by this launch can explain a held turn or pending message.
    const allowHeldTurn = atLimit && limitOnThisLaunch(row)
    const accountId = selected.id
    const current = row.accountId
    const key = target.assistantId
    const prior = state.targets[key] ?? target
    if (target.rule?.mode === 'auto') {
      target.armed = true
      if (atLimit) {
        // A manual switch neither spends nor restores Auto's decision.
        const record = limitRecord(target, row)
        record.autoSeenAt = row.limit.atMs
        record.autoEventId = row.limit.eventId
        target.limitSeenAt = row.limit.atMs
      }
      commit(state)
    }
    const reject = reason => {
      if (atLimit) target.limitSeenAt = row.limit.atMs
      endRule(target)
      return refuse(state, target, accountId, reason)
    }
    if (!row.stopped) {
      if (!row.sessionId) return reject('session_unbound')
      if (row.liveSessionId && row.liveSessionId !== row.sessionId) return reject('session_changed')
      if (!allowHeldTurn && !row.ready) return reject(row.refusalReason ?? 'turn_or_message_pending')
    }
    const refused = await lastRead(state, row, selected, { atLimit, awayFrom })
    // A standing Switch at limit still needs two readable, distinct logins
    // before it has a decision. No safety refusal can return to this state.
    if (target.rule?.mode === 'limit' && (refused === 'unread' || refused === 'same_account')) {
      if (target.status !== 'waiting_for_room') status(state, target, 'waiting_for_room')
      return
    }
    if (refused) return reject(refused)
    if (target.rule?.mode === 'limit') {
      delete target.rule
      target.limitSeenAt = row.limit.atMs
      commit(state)
    }
    if (row.stopped) {
      const conflict = accountSwitchConflict(row, await currentRow(state, target), atLimit)
      if (conflict) return reject(conflict)
      if (current === null) target.originalDir = row.configDir ?? null
      target.choice = accountId
      delete target.kept
      target.switchedAt = now()
      state.targets[key] = target
      return status(state, target, 'saved', accountId)
    }

    let moving
    const publish = () => {
      const next = {
        ...target, choice: accountId, switchedAt: now(),
        transition: { desired: accountId, previous: current, pin: row.sessionId },
      }
      delete next.kept
      // A rollback to an unmanaged config must override a newer computer default.
      if (current === null) next.originalDir = row.configDir ?? null
      state.targets[key] = next
      status(state, next, 'restarting')
      moving = next
    }
    const verified = await restart(row, accountId, { atLimit, allowHeldTurn, publish }).catch(() =>
      moving ? false : { started: false, reason: 'restart_state_unreadable' })
    if (!moving || verified?.started === false) {
      // The old choice already records the decision. A rejected command
      // can undo publication without rearming that event.
      state.targets[key] = prior
      return reject(verified?.reason)
    }
    await finish(state, moving, await currentRow(state, moving), verified)
    return true
  }

  /** Auto's candidates: every saved login, signed in or not, with its week room and its limits.
   *  READ_OUT while any candidate's read is out: Auto never picks from a partial view. */
  async function pickMostRoom(state, model, current, awayFrom, since) {
    const accounts = []
    let out = false
    for (const account of state.accounts) {
      if (awayFrom !== undefined && account.id === current) continue
      const reading = await beside.readingFor(account, model, since === undefined ? undefined : { after: since })
      // A candidate not read since the limit or the press is not read yet: Auto waits for it.
      if (reading === READ_OUT || (since !== undefined && !reading.readFailed && !readSince(reading, since))) {
        out = true
        continue
      }
      // At a limit (rule A): only a login the status read names as ANOTHER Claude account counts.
      if (awayFrom !== undefined && !accountChanged(awayFrom, reading.account)) continue
      const windows = reading.signedIn
        ? readStatusWindows(profileDirectory(home, account.id), now(), { maxAge: WEEK_READING_MAX_AGE_MS, keepPassed: true })
        : undefined
      accounts.push({ id: account.id, account: reading.account, signedIn: reading.signedIn, room: accountRoom(windows, now()), blocks: account.blocks })
    }
    if (out) return READ_OUT
    const id = mostWeekRoom({ accounts, model, current, now: now() })
    return accounts.find(account => account.id === id)
  }

  /** A rule can gather readings across ticks. Once it selects a different
   * login, no later tick gets to act on that selection. */
  async function watchRule(state, target, row) {
    if (!row) return
    const rule = target.rule
    const current = row.accountId
    const model = row.limit?.agentModel ?? row.model ?? null
    const spent = rule.mode === 'auto' && autoSpent(target, row)
    const limit = !spent && row.limit?.atMs > (target.switchedAt ?? 0) ? row.limit : null
    const firstPick = rule.mode === 'auto' && !target.armed
    if (!limit) {
      if (!current) await beside.readOwn(row)
      if (!firstPick) {
        // A refusal stays visible until a new decision or owner command.
        if (!target.status || target.status === 'waiting_for_room') status(state, target, 'waiting_for_limit')
        return
      }
    }

    const pending = limit ? 'waiting_for_room' : 'waiting_for_limit'
    const noCandidate = () => {
      if (target.status !== pending) status(state, target, pending)
    }
    const newest = Math.max(limit?.atMs ?? -Infinity, Number.isFinite(rule.pressedAt) ? rule.pressedAt : -Infinity)
    const since = Number.isFinite(newest) ? newest : undefined
    const awayFrom = limit ? await accountAtLimit(state, target, row, model, limit, beside) : undefined
    if (awayFrom === READ_OUT) {
      // Start candidate reads in the same tick as the limited login's read.
      for (const account of state.accounts) {
        if (account.id !== current && (rule.mode === 'auto' || account.id === rule.accountId))
          await beside.readingFor(account, model, { after: since })
      }
      return noCandidate()
    }

    if (rule.mode === 'auto') {
      const pick = awayFrom === null ? null : await pickMostRoom(state, model, current, awayFrom, since)
      if (pick === READ_OUT) return noCandidate()
      if (pick && pick.id !== current) return switchTo(state, target, row, pick, { atLimit: Boolean(limit), awayFrom })
      if (!firstPick) return noCandidate()
      target.armed = true
      return status(state, target, pending)
    }

    // Switch at limit needs a readable login on a different account.
    if (awayFrom === null) return noCandidate()
    const account = state.accounts.find(a => a.id === rule.accountId)
    const reading = account && (await beside.readingFor(account, model, { after: since }))
    if (reading === READ_OUT || (reading && (reading.readFailed || !readSince(reading, since)))) return noCandidate()
    if (!reading?.signedIn) {
      delete target.rule
      return status(state, target, 'needs_sign_in', rule.accountId)
    }
    if (account.id === current || roomBlocked(account.blocks, model, now()) || !accountChanged(awayFrom, reading.account))
      return noCandidate()
    return switchTo(state, target, row, reading, { atLimit: true, awayFrom })
  }

  /** An account whose agent just hit its limit has no room for that model (or, for a session or
   *  weekly limit, for any model) until the reset Claude gave. Only a refusal after the agent's last
   *  switch counts: the conversation it carried over still ends in the previous account's refusal. */
  function noteLimits(state, rows) {
    let changed = false
    const at = now()
    for (const account of state.accounts) {
      if (!account.blocks) continue
      for (const [key, until] of Object.entries(account.blocks)) {
        if (!BLOCK_KEY.test(key) || !(Date.parse(until) > at)) {
          delete account.blocks[key]
          changed = true
        }
      }
    }
    for (const row of rows) {
      const limit = row.limit
      if (!limit || !row.accountId) continue
      const target = state.targets[String(row.assistantId)]
      if (limit.atMs <= (target?.switchedAt ?? 0) || !limitOnThisLaunch(row)) continue
      const account = state.accounts.find((a) => a.id === row.accountId)
      if (!account || !(limit.resetsAtMs > at)) continue
      const key = limit.model ?? ANY_MODEL
      if (!BLOCK_KEY.test(key)) continue
      const blocks = (account.blocks ??= {})
      const until = new Date(limit.resetsAtMs).toISOString()
      if (blocks[key] && Date.parse(blocks[key]) >= limit.resetsAtMs) continue
      if (!blocks[key] && Object.keys(blocks).length >= MAX_BLOCKS) continue
      blocks[key] = until
      changed = true
    }
    if (changed) commit(state)
  }

  async function switchNow(state, target, row, accountId, rows) {
    const after = now()
    const account = state.accounts.find(a => a.id === accountId)
    const selected = await readingFor(account, row?.model, { after })
    if (selected.readFailed || !readSince(selected, after)) return refuse(state, target, accountId, 'unread')
    if (!selected.signedIn) return refuse(state, target, accountId, 'signed_out')
    if (row && selected.id !== row.accountId) return switchTo(state, target, row, selected)
    if (row) {
      const conflict = accountSwitchConflict(row, await currentRow(state, target), false)
      if (conflict) return refuse(state, target, accountId, conflict)
    } else keepWhereTheyAre(state, rows) // In the one write that saves the new default (status, below).
    target.choice = selected.id
    delete target.kept
    state.targets[target.assistantId ?? 'computer'] = target
    status(state, target, 'saved')
  }

  /** The ids of jobs this watcher refused, or that threw before they changed anything, newest last
   *  (memory only). The server reads each as the computer's word that the job never ran. */
  const refused = []
  /** The ids of jobs that reached their first change (accept, or a write before it), newest last
   *  (memory only). A throw after that is never a refusal: the agent may already run on the new login. */
  const changed = []
  const markChanged = (rpcId) => {
    if (!changed.includes(rpcId)) changed.splice(0, changed.length, ...[...changed, rpcId].slice(-MAX_CHANGED))
  }
  let busy = false
  async function single(action) {
    if (busy) throw new Error('job_in_flight')
    busy = true
    try {
      return await action()
    } finally {
      busy = false
    }
  }
  return {
    lastStatus() {
      const value = load()?.status
      return STATUSES.has(value) ? value : 'failed'
    },
    /** Review #10: a job that threw before it changed anything still reaches its owner, as failed,
     *  under its own id, on the next heartbeat. Only this pairing's registry and its own owner. */
    recordFailure(rpcId, job, error) {
      if (!UUID.test(rpcId)) return
      const command = job?.accountCommand
      const id = command?.assistantId
      const failure = {
        rpcId,
        assistantId: Number.isSafeInteger(id) && id > 0 ? id : null,
        accountId: UUID.test(command?.accountId) ? command.accountId : null,
      }
      // A job that threw after it changed something (accepted, or wrote before it) is never refused:
      // the restart may have run, so it is reported failed under its own id, held in memory until the
      // registry records a newer status, since the write that threw may be the registry's own.
      const ran = changed.includes(rpcId)
      if (ran) lateFailure = failure
      // Every refused job reaches the page by its own id, even with no registry to write to (a
      // Restore on a fresh computer) and never over a change that is still waiting (verify A, B).
      else refused.splice(0, refused.length, ...[...refused.filter((x) => x !== rpcId), rpcId].slice(-MAX_REFUSED))
      if (!ran && error?.message === 'job_in_flight') return
      try {
        const state = load()
        if (!state || state.ownerUserId !== job?.ownerUserId) return
        state.status = 'failed'
        delete state.statusReason
        state.statusRpcId = rpcId
        state.statusAssistantId = failure.assistantId
        state.statusAccountId = failure.accountId
        commit(state)
        if (lateFailure?.rpcId === rpcId) lateFailure = null
      } catch {
        // Recording an outcome never turns one failure into another.
      }
    },
    async run(rpcId, job) {
      return single(async () => {
        if (
          job?.op !== 'helper_accounts' ||
          job.requestedBy !== 'owner' ||
          job.machineId !== machineId ||
          job.watcherPairingId !== pairingId ||
          typeof job.ownerUserId !== 'string' ||
          !job.ownerUserId ||
          !Array.isArray(job.targets) ||
          !UUID.test(rpcId)
        )
          return denied()
        const existing = readAccountRegistry(home)
        if (existing && (existing.machineId !== machineId || existing.ownerUserId !== job.ownerUserId)) return denied()
        // Review #4: another backend's registry is never adopted, not even by an owner id that
        // happens to match (ids are only unique inside one deployment).
        if (existing && !sameBackend(existing)) return denied()
        // Nothing was visible to the new pairing before this authenticated
        // press. Keep the owner's saved logins and discard old queued work.
        const state =
          existing?.pairingId === pairingId
            ? existing
            : {
                version: 1,
                machineId,
                pairingId,
                backendUrl,
                ownerUserId: job.ownerUserId,
                accounts: existing?.accounts ?? [],
                targets: ownFolders(existing),
              }
        if (existing && state !== existing) {
          // A computer that is connected again lost its agents' notes with the old pairing. Write them again
          // from each agent's last start, in the write of this first job. When the agents cannot be listed,
          // a default change is refused below; any other job goes on and the next look writes them.
          try {
            keepWhereTheyAre(state, await rowsOf(state))
          } catch { /* Said above. */ }
        }
        if (state.receipts?.includes(rpcId)) return
        const accept = () => {
          markChanged(rpcId)
          state.receipts = [...(state.receipts ?? []), rpcId].slice(-64)
        }
        const command = job.accountCommand
        // Review #11: the same owner brings a re-enrolled watcher's saved logins back without
        // spending a slot (Add is refused at 32). Another owner was refused above.
        if (command?.action === 'rebind') {
          if (job.targets.length || !existing) return denied()
          accept()
          return status(state, { rpcId }, 'saved', null)
        }
        if (command?.action === 'add') {
          if (
            job.targets.length ||
            typeof command.label !== 'string' ||
            !LABEL.test(command.label) ||
            CREDENTIAL_LABEL.test(command.label) ||
            command.label.trim() !== command.label ||
            state.accounts.length >= MAX_PROFILES ||
            state.accounts.some((a) => a.label === command.label)
          )
            return denied()
          const id = uuid()
          const dir = accountsRoot(home)
          // Its first change is the folder below, before accept(): a throw from here on is no refusal.
          markChanged(rpcId)
          mkdirSync(dir, { mode: 0o700, recursive: true })
          if (!lstatSync(dir).isDirectory()) return denied()
          mkdirSync(profileDirectory(home, id), { mode: 0o700 })
          state.accounts.push({ id, label: command.label })
          accept()
          return status(state, { rpcId }, 'needs_sign_in', id)
        }
        const action = command?.action
        const mode = command?.mode
        // Switch now names a saved login for the computer or one agent. Switch at limit names
        // one for one agent; Auto names none. Clear turns an agent's rule off.
        const shapeOk =
          action === 'clear'
            ? mode === undefined && command.accountId === undefined && command.assistantId !== undefined
            : action === 'assign' &&
              ACCOUNT_MODES.includes(mode) &&
              (mode === 'auto'
                ? command.accountId === undefined
                : state.accounts.some((a) => a.id === command.accountId)) &&
              (mode === 'now' || command.assistantId !== undefined)
        if (!shapeOk) return denied()
        const id = command.assistantId
        let pairing, rows, row
        let loose = false
        if (id !== undefined) {
          if (!Number.isSafeInteger(id) || id <= 0 || job.targets.length !== 1 || job.targets[0].assistantId !== id)
            return denied()
          pairing = job.targets[0].pairingId
          rows = await rowsOf(state)
          row = rows.find(r => r.assistantId === id && r.pairingId === pairing)
          if (!row) return denied()
        } else {
          if (job.targets.length) return denied()
          // A new default must keep the agents already here where they are. Read them before the job is
          // accepted: when they cannot be listed, the change is refused and the old default stays.
          rows = await rowsOf(state)
          // One that runs now and cannot be noted could move later. One with a login of its own already cannot.
          loose = unnoted().some((agent) => !rows.some((r) => r.assistantId === agent && settled(state.targets[agent], r.pairingId)))
        }
        const key = id === undefined ? 'computer' : String(id)
        if (Object.values(state.targets).some((t) => t.transition)) throw new Error('job_in_flight')
        importAutoRefusal(state.targets[key], row)
        if (action === 'clear') {
          // Only Switch at limit and Auto persist between decisions.
          const target = state.targets[key]
          if (!target || target.pairingId !== pairing || !target.rule) return denied()
          markChanged(rpcId)
          delete target.rule
          delete target.armed
          target.rpcId = rpcId
          accept()
          return status(state, target, 'saved', null)
        }
        const target = {
          ...recordFor(state.targets[key], pairing), rpcId, status: undefined, statusReason: undefined,
          ...(pairing ? { assistantId: id, pairingId: pairing } : {}),
          rule: undefined, armed: undefined,
        }
        accept()
        if (loose) return refuse(state, target, command.accountId, 'agent_unread')
        if (mode === 'now') {
          // Record the source login's limit before the move can carry its transcript to another login.
          commit(state)
          if (row) noteLimits(state, [row])
          return switchNow(state, target, row, command.accountId, rows)
        }
        target.rule = { mode, ...(command.accountId && { accountId: command.accountId }), pressedAt: now() }
        if (mode === 'auto') {
          // Any older Auto refusal was imported above. A leftover manual timestamp must not
          // become an Auto refusal if a later Switch now fails while this rule is waiting.
          if (unscopedLimitTime(target) !== undefined) delete target.limitSeenAt
          if (autoSpent(target, row)) target.armed = true
        }
        state.targets[key] = target
        commit(state)
        noteLimits(state, rows)
        await watchRule(state, target, row)
      })
    },
    async tick() {
      if (busy) return
      return single(async () => {
        const state = load()
        if (!state) return
        const rows = await rowsOf(state)
        if (keepWhereTheyAre(state, rows)) commit(state)
        noteLimits(state, rows)
        noteLimitAccounts(state, rows)
        for (const [key, target] of Object.entries(state.targets)) {
          if (!target.transition && !target.rule) continue
          const row = rows.find(r => r.assistantId === target.assistantId && r.pairingId === target.pairingId)
          if (target.transition) {
            // A published move interrupted during verification can recover once.
            await finish(state, target, row, false)
            break
          }
          const rule = target.rule
          if (key === 'computer' || !RULE_MODES.has(rule.mode) || deferred(target)) {
            // Never execute an unfinished press left by an older watcher.
            const old = rule.hold
            if (key !== 'computer' && rule.mode === 'auto') {
              target.rule = { mode: 'auto', pressedAt: rule.pressedAt }
              target.armed = true
              target.limitSeenAt = target.limitAccount?.atMs ?? target.limitSeenAt
            } else delete target.rule
            status(state, target, 'failed', old?.accountId ?? rule.accountId, 'interrupted')
            continue
          }
          if (await watchRule(state, target, row)) break
        }
      })
    },
    /** May an `unread` report go out? Only when every saved login has a last answer: an older server drops
     *  `signInRead`, and would call a login nobody has read signed out. */
    everySignInKnown() {
      return (load()?.accounts ?? []).every((a) => lastSignIns.has(a.id))
    },
    /** The report the heartbeat carries. Each saved login says `signedIn` and how that is known,
     *  `signInRead`: `read` (a read answered now), `failed` (it did not: `signedIn` is what the last one that
     *  answered said) or `not_yet` (`unread`: nothing is read, and every login goes by its last answer). */
    async snapshot({ unread = false } = {}) {
      const state = load()
      const refusedRpcIds = refused.length ? { refusedRpcIds: [...refused] } : {}
      // keepsAgents: a default change on this computer leaves its agents on their logins (keepWhereTheyAre).
      // The app lets a person change the default only where a report says so.
      if (!state) return { accounts: [], defaultAccountId: null, agents: [], modes: [...ACCOUNT_MODES], keepsAgents: true, ...refusedRpcIds }
      const computer = state.targets.computer
      // A job that threw after it changed something reads failed under its own id until the
      // registry records a newer status (recordFailure).
      const shown = lateFailure
        ? { status: 'failed', ...lateFailure }
        : { status: state.status, rpcId: state.statusRpcId, assistantId: state.statusAssistantId, accountId: state.statusAccountId }
      const rows = (await rowsOf(state))
        .filter((r) => Number.isSafeInteger(r.assistantId) && r.assistantId > 0)
        .slice(0, MAX_AGENT_ROWS)
      const ids = new Set(state.accounts.map((a) => a.id))
      const at = now()
      // Only fixed tokens and times: the model word is one the limit line named, checked again here.
      const limitsOf = (account) =>
        Object.entries(account.blocks ?? {})
          .filter(([key, until]) => BLOCK_KEY.test(key) && Date.parse(until) > at)
          .slice(0, MAX_BLOCKS)
          .map(([key, until]) => ({ model: key === ANY_MODEL ? null : key, until: new Date(Date.parse(until)).toISOString() }))
      const accounts = []
      for (let start = 0; start < state.accounts.length; start += 2) {
        const slice = state.accounts.slice(start, start + 2)
        const batch = unread
          ? slice.map(({ id, label }) => ({ id, label, usage: null, readFailed: true }))
          : await Promise.all(slice.map((a) => readingFor(a)))
        batch.forEach((account, i) => {
          const windows = account.signedIn && readStatusWindows(profileDirectory(home, account.id), at)
          const limits = limitsOf(slice[i])
          // The account token stays on this computer: the heartbeat never carries it.
          const { account: token, seat, readFailed, readAt: _readAt, ...shown } = account
          const row = {
            ...shown,
            signedIn: readFailed ? lastSignIns.get(account.id) === true : account.signedIn,
            signInRead: unread ? 'not_yet' : readFailed ? 'failed' : 'read',
            ...(windows ? { usageWindows: windows } : {}),
            ...(limits.length ? { limits } : {}),
          }
          rememberUsageAccount(row, token, seat)
          accounts.push(row)
        })
      }
      const ruleOf = (t) =>
        t?.rule?.mode === 'auto'
          ? { mode: 'auto' }
          : t?.rule?.mode === 'limit' && ids.has(t.rule.accountId)
            ? { mode: 'limit', accountId: t.rule.accountId }
            : null
      return {
        accounts,
        defaultAccountId: ids.has(computer?.choice) ? computer.choice : null,
        modes: [...ACCOUNT_MODES],
        keepsAgents: true,
        agents: rows.map((row) => {
          const t = state.targets[row.assistantId]
          const rule = t?.pairingId === row.pairingId ? ruleOf(t) : null
          const answer = reportedAnswer(t, row, ids, at)
          return {
            assistantId: row.assistantId,
            accountId: ids.has(row.accountId) ? row.accountId : null,
            ...(answer ? { answer } : {}),
            ...(STATUSES.has(t?.status) ? { status: t.status } : {}),
            ...ownerReason(t?.status, t?.statusReason),
            ...(rule ? { rule } : {}),
          }
        }),
        ...(STATUSES.has(shown.status) ? { status: shown.status } : {}),
        ...ownerReason(shown.status, !lateFailure && state.statusReason),
        ...(UUID.test(shown.rpcId) ? { statusRpcId: shown.rpcId } : {}),
        ...(ids.has(shown.accountId) ? { statusAccountId: shown.accountId } : {}),
        ...refusedRpcIds,
        ...(rows.some((r) => r.assistantId === shown.assistantId) ? { statusAssistantId: shown.assistantId } : {}),
      }
    },
  }
}
