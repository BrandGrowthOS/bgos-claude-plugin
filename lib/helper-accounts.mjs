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
  'saved', 'waiting_for_turn', 'restarting', 'back_online', 'restored', 'failed', 'needs_sign_in',
  'waiting_for_limit', 'waiting_for_room',
])
/** The timings this watcher runs. The server offers Switch at limit and Auto only to a watcher that lists them. */
export const ACCOUNT_MODES = Object.freeze(['now', 'limit', 'auto'])
const RULE_MODES = new Set(['limit', 'auto'])
/** Bound safety holds in either direction. Waiting for a future usage limit has no deadline. */
const HOLD_MAX_MS = 30 * 60_000
// Only these fixed explanations can leave the computer. Never copy a file or command error to the owner.
const HOLD_REASONS = new Map([
  ['session_changed', 'another conversation is open'],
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
  const explanation = status === 'failed' && HOLD_REASONS.get(reason)
  return explanation ? { statusReason: `Switch cancelled after 30 minutes because ${explanation}.` } : {}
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

/** The watcher is the registry's only writer. All starts read the atomically
 * replaced file. The restart port calls publish synchronously after its
 * safety checks, immediately before it asks the launcher to act.
 * `readLog` (lib/limit-screen.mjs createReadLog) and `logKeys`: the process's one read log, the status
 * reader's (lib/helper-account-watcher.mjs), and its key for a saved login's folder and an agent's own,
 * so the reads the limit watch keeps count here too. Without them the switcher keeps its own.
 * `keepOwnRead(row, limitAtMs?)`: never waits; keeps a read of an agent's own login (no saved one) for
 * the account at its next limit, and asks one since a limit inside its window, so a press needs no
 * keep-alive limit watch to have them. */
export function createHelperAccounts({ home, credentials, now = Date.now, inventory, measure, restart, ownAccount = async () => ({ read: false }), uuid = randomUUID, readLog = createReadLog(), logKeys = {}, keepOwnRead = () => {} }) {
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
    if (!seen.readFailed) readLog.note(loginKey(id), seen.readAt, seen.signedIn ? seen.account : null, now())
    return seen
  }
  const readOwn = async (row, opts) => {
    const own = await Promise.resolve().then(() => ownAccount(row, opts)).catch(() => null)
    if (own?.read === true) readLog.note(ownKey(row), own.readAt, own.account, now())
    return own
  }
  const waiting = { readingFor, readOwn }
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
  /** The account at a limit from the read log alone (it never starts a read): the first answered read of
   *  the agent's saved login (or its own login) STARTED since the limit and within LIMIT_ACCOUNT_FRESH_MS
   *  of it, when it names the same account as the last read that ANSWERED before the limit (one still
   *  running at the limit may have seen a login change after it). A token, null when unknown for good
   *  (they differ, one is missing, or the window and its settle time passed with no read), or undefined
   *  while it may still be learnt. */
  function limitAccountFromLog(row, limit) {
    // A limit from before the agent's last start was hit on the login it had then, not on the one it is
    // on now (the conversation carried the old refusal over): unknown, only the reset counts.
    if (limit.atMs <= (row.startedAtMs ?? Number.NEGATIVE_INFINITY)) return null
    const key = row.accountId ? loginKey(row.accountId) : ownKey(row)
    const first = readLog.after(key, limit.atMs)
    if (!first) return now() - limit.atMs > LIMIT_ACCOUNT_FRESH_MS + LIMIT_ACCOUNT_SETTLE_MS ? null : undefined
    return accountAtLimitFrom(readLog.before(key, limit.atMs), first)
  }
  /** The Claude account the agent hit this limit on (limitAccountFromLog), kept on the target as a one
   *  way token for that limit; null is kept too, and then only the reset counts. While nothing since the
   *  limit is logged inside its window, one read since it is asked for. Null when unknown or the read
   *  failed: then nothing switches (rule C). READ_OUT while its read is still out. */
  async function accountAtLimit(state, target, row, model, limit, { readingFor, readOwn }) {
    const kept = target.limitAccount
    if (kept && kept.atMs === limit.atMs) return typeof kept.token === 'string' ? kept.token : null
    const saved = row.accountId ? state.accounts.find((a) => a.id === row.accountId) : null
    if (row.accountId && !saved) return null
    let found = limitAccountFromLog(row, limit)
    if (found === undefined && now() - limit.atMs <= LIMIT_ACCOUNT_FRESH_MS) {
      const reading = saved ? await readingFor(saved, model, { after: limit.atMs }) : await readOwn(row, { after: limit.atMs })
      if (reading === READ_OUT) return READ_OUT
      found = limitAccountFromLog(row, limit)
    }
    // Past the window a read begun inside it may still answer: wait for it. Inside it, a failed read.
    if (found === undefined) return now() - limit.atMs > LIMIT_ACCOUNT_FRESH_MS ? READ_OUT : null
    target.limitAccount = { atMs: limit.atMs, token: found }
    commit(state)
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
      if (!limit || !Number.isFinite(limit.atMs)) {
        if (!row.accountId) keepOwn(row)
        continue
      }
      const key = String(row.assistantId)
      const target = state.targets[key]
      if ((target && target.pairingId !== row.pairingId) || target?.limitAccount?.atMs === limit.atMs) continue
      if (row.accountId && !state.accounts.some((a) => a.id === row.accountId)) continue
      const found = limitAccountFromLog(row, limit)
      if (found === undefined) {
        if (!row.accountId && now() - limit.atMs <= LIMIT_ACCOUNT_FRESH_MS) keepOwn(row, limit.atMs)
        continue
      }
      ;(state.targets[key] ??= { assistantId: row.assistantId, pairingId: row.pairingId }).limitAccount = { atMs: limit.atMs, token: found }
      changed = true
    }
    if (changed) commit(state)
  }
  // Review #10: the account a status is about rides with it, so a page opened later can name it.
  const status = (state, target, value, accountId = target.rule?.accountId ?? target.choice ?? null, reason = undefined) => {
    target.status = value
    state.status = value
    state.statusReason = target.statusReason = reason
    state.statusRpcId = target.rpcId
    state.statusAssistantId = target.assistantId ?? null
    state.statusAccountId = UUID.test(accountId) ? accountId : null
    commit(state)
    lateFailure = null
  }
  function expireHold(state, target) {
    const hold = target.rule?.hold
    if (!hold || now() <= hold.deadlineMs) return false
    delete target.rule
    delete target.armed
    status(state, target, 'failed', hold.accountId, hold.reason)
    return true
  }
  function waitForTurn(state, target, accountId, reason) {
    if (expireHold(state, target)) return
    const hold = target.rule.hold
    if (!HOLD_REASONS.has(reason)) reason = 'turn_or_message_pending'
    if (target.status === 'waiting_for_turn' && hold?.reason === reason && hold.accountId === accountId) return
    target.rule.hold = { deadlineMs: hold?.deadlineMs ?? now() + HOLD_MAX_MS, accountId, reason }
    status(state, target, 'waiting_for_turn', accountId)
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
    // A held rollback reloads the transition. The completed move keeps the new pin after it clears.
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
  // Switch now and Switch at limit are spent by their switch; Auto stays on until the owner turns it off.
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
    const done = (outcome) => {
      delete target.transition
      endRule(target)
      return status(state, target, outcome, outcome === 'restored' ? previous : desired)
    }
    // The rollback restart runs at most once: 'started' is journalled before it, so a watcher
    // that dies inside it never restarts the agent again on its next look.
    if (target.transition.rollback === true || target.transition.rollback === 'started') return done('failed')
    // Review #1: recovery restarts only the conversation the switch was made for. A conversation
    // the owner opened since is never stopped by it; the previous login stays its next start's.
    if (!sameConversation) return done('failed')
    // A held rollback has a bound: past it the owner is told it failed, the previous login stays
    // the next start's, and the computer takes account changes again (independent verify, D).
    const heldSince = target.transition.heldSince
    if (typeof heldSince === 'number' && now() - heldSince > HOLD_MAX_MS) return done('failed')
    target.transition.rollback = 'started'
    commit(state)
    const ok = await restart(row, previous).catch(() => false)
    // Review #3: a safety hold (a turn, a permission question) defers the rollback, never drops it.
    if (ok?.started === false && ok.wait) {
      target.transition.rollback = 'pending'
      target.transition.heldSince = heldSince ?? now()
      return status(state, target, 'waiting_for_turn', previous)
    }
    const after = await currentRow(state, target)
    return done(returned(after, previous, ok) && followsPin(target, after, true) ? 'restored' : 'failed')
  }

  /** The last word before a restart: one read of the target started now and, at a limit, of the agent's
   *  own login. A read that says "another account" can be out of date by the time the restart fires.
   *  Null when the move still holds, else why it does not. */
  async function lastRead(state, row, accountId, { atLimit, awayFrom }) {
    const after = now()
    const model = row.limit?.agentModel ?? row.model ?? null
    const account = state.accounts.find((a) => a.id === accountId)
    const read = account && (await inLane(() => readingFor(account, model, { after })))
    if (!read || read.readFailed || !readSince(read, after)) return 'unread'
    if (!read.signedIn) return 'signed_out'
    if (!atLimit) return null
    if (!accountChanged(awayFrom, read.account)) return 'same_account'
    // One read at a time (the tick's reads never run two at once): the own login after the target.
    return accountChanged(await ownAccountSince(state, row, model, after), read.account) ? null : 'same_account'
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

  /** The last read refused the move. Auto looks again, Switch at limit keeps waiting unless the login
   *  was signed out, and a Switch now ends with what the read said. */
  function notMoved(state, target, accountId, why, atLimit) {
    const mode = target.rule?.mode
    if (mode === 'auto') {
      delete target.armed
      const waiting = atLimit ? 'waiting_for_room' : 'waiting_for_limit'
      if (target.status !== waiting) return status(state, target, waiting)
      return commit(state)
    }
    if (mode === 'limit' && why !== 'signed_out') {
      if (target.status !== 'waiting_for_room') status(state, target, 'waiting_for_room')
      return
    }
    delete target.rule
    return status(state, target, why === 'signed_out' ? 'needs_sign_in' : 'failed', accountId)
  }

  /** One switch of one agent. At a limit the agent cannot answer anyway, so the switch does not wait
   *  for its turn to end: the restart port applies the at-limit safety rule instead. */
  async function switchTo(state, target, row, accountId, { atLimit = false, awayFrom } = {}) {
    if (expireHold(state, target)) return
    const current = row.accountId
    // Review #9: a provably stopped agent has no turn to finish. Its next start, whoever starts
    // it, takes the new login in the same conversation (the launcher links the transcript then).
    if (row.stopped === true) {
      if (current === null) target.originalDir = row.configDir ?? null
      target.choice = accountId
      delete target.rule.hold
      if (target.rule.mode === 'auto') target.armed = true
      // Finding F1: a save is a choice too. An answer (or a limit line) from before it is never
      // this choice's, even when Auto saves an account the agent answered on under the same RPC.
      target.switchedAt = now()
      endRule(target)
      return status(state, target, 'saved', accountId)
    }
    if (!row.sessionId || (!atLimit && !row.ready)) {
      const conflict = row.liveSessionId && row.liveSessionId !== row.sessionId
      return waitForTurn(state, target, accountId, conflict ? 'session_changed' : row.holdReason)
    }
    const refused = await lastRead(state, row, accountId, { atLimit, awayFrom })
    if (refused) return notMoved(state, target, accountId, refused, atLimit)
    // Another launcher can read the registry during any of the restart checks.
    // Leave the choice and Auto's first selection untouched until they pass.
    let moving
    const publish = () => {
      const next = {
        ...target, rule: { ...target.rule }, choice: accountId, switchedAt: now(),
        transition: { desired: accountId, previous: current, pin: row.sessionId },
      }
      delete next.rule.hold
      if (atLimit) next.limitSeenAt = row.limit.atMs
      if (next.rule.mode === 'auto') next.armed = true
      // A rollback to an unmanaged config must override a newer computer default.
      if (current === null) next.originalDir = row.configDir ?? null
      state.targets[target.assistantId] = next
      status(state, next, 'restarting')
      moving = next
    }
    const deadlineMs = target.rule.hold?.deadlineMs
    const verified = await restart(row, accountId, { atLimit, publish, deadlineMs }).catch(error => {
      if (!moving) throw error
      return false
    })
    if (!moving || verified?.started === false) {
      // A guard refusal has changed nothing. Restore the previous selection
      // only if an approved command failed (including a retired task name).
      if (moving) {
        state.targets[target.assistantId] = target
        delete target.status
      }
      if (verified?.wait) return waitForTurn(state, target, accountId, verified.reason)
      endRule(target)
      return status(state, target, 'failed', accountId)
    }
    // The restart may have copied the conversation, or the owner may have opened another one.
    await finish(state, moving, await currentRow(state, moving), verified)
    return true
  }

  /** Auto's candidates: every saved login, signed in or not, with its week room and its limits.
   *  READ_OUT while any candidate's read is out: Auto never picks from a partial view. */
  async function pickMostRoom(state, model, current, { excludeCurrent = false, awayFrom, since } = {}, { readingFor } = waiting) {
    const accounts = []
    let out = false
    for (const account of state.accounts) {
      if (excludeCurrent && account.id === current) continue
      const reading = await readingFor(account, model, since === undefined ? undefined : { after: since })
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
      accounts.push({ id: account.id, signedIn: reading.signedIn, room: accountRoom(windows, now()), blocks: account.blocks })
    }
    return out ? READ_OUT : mostWeekRoom({ accounts, model, current, now: now() })
  }

  /** Switch at limit and Auto: armed until the agent's own limit line appears, then one switch. */
  async function watchRule(state, target, row, reads) {
    const rule = target.rule
    // An agent that is not running here now keeps its rule until it is back.
    if (!row) return
    const current = row.accountId
    const model = row.limit?.agentModel ?? row.model ?? null
    const limit = row.limit && row.limit.atMs > (target.limitSeenAt ?? 0) && row.limit.atMs > (target.switchedAt ?? 0) ? row.limit : null
    // Rule A: at a limit, a switch is only to ANOTHER Claude account than the one the agent hit it on.
    // Rule C: when that account cannot be read (a failed or timed out status read), nothing switches.
    // Nothing older than the limit or this rule's press is acted on.
    const newest = Math.max(limit?.atMs ?? -Infinity, Number.isFinite(rule.pressedAt) ? rule.pressedAt : -Infinity)
    const since = Number.isFinite(newest) ? newest : undefined
    const awayFrom = limit ? await accountAtLimit(state, target, row, model, limit, reads) : undefined
    // An agent on its own login: only this keeps a read of it for the next limit to compare with.
    if (!limit && !row.accountId) await reads.readOwn(row)
    if (awayFrom === READ_OUT) {
      // Start the reads the next look needs too, so the switch lands one heartbeat later, not two.
      for (const account of state.accounts) {
        if (account.id !== current && (rule.mode === 'auto' || account.id === rule.accountId)) await reads.readingFor(account, model, { after: since })
      }
      if (target.status !== 'waiting_for_room') status(state, target, 'waiting_for_room')
      return
    }
    if (rule.mode === 'auto' && !target.armed) {
      const pick = limit && awayFrom === null ? null : await pickMostRoom(state, model, current, { excludeCurrent: Boolean(limit), awayFrom, since }, reads)
      if (pick === READ_OUT) {
        const waitingFor = limit ? 'waiting_for_room' : 'waiting_for_limit'
        if (target.status !== waitingFor) status(state, target, waitingFor)
        return
      }
      if (pick && pick !== current) return switchTo(state, target, row, pick, { atLimit: Boolean(limit), awayFrom })
      target.armed = true
      delete rule.hold
      return status(state, target, limit ? 'waiting_for_room' : 'waiting_for_limit')
    }
    if (!limit) {
      if (rule.hold || target.status === 'waiting_for_room') {
        delete rule.hold
        status(state, target, 'waiting_for_limit')
      } else if (!target.status) status(state, target, 'waiting_for_limit')
      return
    }
    let candidate = null
    if (awayFrom === null) {
      // The limited account could not be read: wait (the next look reads again; the reset ends it).
    } else if (rule.mode === 'limit') {
      const account = state.accounts.find((a) => a.id === rule.accountId)
      const reading = account && (await reads.readingFor(account, model, { after: since }))
      if (reading === READ_OUT) {
        if (target.status !== 'waiting_for_room') status(state, target, 'waiting_for_room')
        return
      }
      // A read that failed or timed out says nothing: the rule waits for the next look (rule C).
      if (account && reading.readFailed) {
        if (target.status !== 'waiting_for_room') status(state, target, 'waiting_for_room')
        return
      }
      // A read from before the limit may be out of date (a seat signed in or out since): wait for the next.
      if (account && !readSince(reading, limit.atMs)) {
        if (target.status !== 'waiting_for_room') status(state, target, 'waiting_for_room')
        return
      }
      if (!reading?.signedIn) {
        delete target.rule
        return status(state, target, 'needs_sign_in', rule.accountId)
      }
      if (account.id !== current && !roomBlocked(account.blocks, model, now()) && accountChanged(awayFrom, reading.account)) candidate = account.id
    } else {
      candidate = await pickMostRoom(state, model, current, { excludeCurrent: true, awayFrom, since }, reads)
      if (candidate === READ_OUT) candidate = null
    }
    if (!candidate) {
      if (target.status !== 'waiting_for_room') status(state, target, 'waiting_for_room')
      return
    }
    return switchTo(state, target, row, candidate, { atLimit: true, awayFrom })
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
      if (limit.atMs <= (target?.switchedAt ?? 0) || limit.atMs <= (row.startedAtMs ?? 0)) continue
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

  // `reads`: a press waits for its read (waiting); the loop's tick never does (beside).
  async function advance(state, target, key, reads = waiting) {
    const row = key === 'computer' ? undefined : await currentRow(state, target)
    // The process died before finishing its verification. Recover once on
    // the previous profile. A stale recipe is never proof of a fresh boot.
    if (target.transition) {
      await finish(state, target, row, false)
      return true
    }
    if (!target.rule) return
    if (expireHold(state, target)) return
    if (RULE_MODES.has(target.rule.mode)) {
      if (key === 'computer') {
        delete target.rule
        return status(state, target, 'failed')
      }
      return watchRule(state, target, row, reads)
    }
    if (key !== 'computer' && !row) {
      delete target.rule
      return status(state, target, 'failed')
    }
    const current = row ? row.accountId : (target.choice ?? null)
    const rule = target.rule
    if (rule.mode !== 'now') return denied()
    const account = state.accounts.find((a) => a.id === rule.accountId)
    // A press is judged on a read started since it. The time stays on the rule, so a press waiting for
    // its turn does not start a read of its own on every look.
    if (!Number.isFinite(rule.pressedAt)) {
      rule.pressedAt = now()
      commit(state)
    }
    const selected = account && (await reads.readingFor(account, row?.model, { after: rule.pressedAt }))
    // Its read is still out: the press keeps its place and the next look has the answer.
    if (selected === READ_OUT) return
    // A failed read says nothing about the login: nothing moves, and it is never "needs sign in".
    if (account && (selected.readFailed || !readSince(selected, rule.pressedAt))) {
      delete target.rule
      return status(state, target, 'failed', rule.accountId)
    }
    if (!selected?.signedIn) {
      delete target.rule
      return status(state, target, 'needs_sign_in', rule.accountId)
    }
    if (row && selected.id !== current) return switchTo(state, target, row, selected.id)
    target.choice = selected.id
    delete target.rule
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
                targets: {},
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
        let pairing
        if (id !== undefined) {
          if (!Number.isSafeInteger(id) || id <= 0 || job.targets.length !== 1 || job.targets[0].assistantId !== id)
            return denied()
          pairing = job.targets[0].pairingId
          if (!(await rowsOf(state)).some((r) => r.assistantId === id && r.pairingId === pairing)) return denied()
        } else if (job.targets.length) return denied()
        const key = id === undefined ? 'computer' : String(id)
        if (Object.values(state.targets).some((t) => t.transition)) throw new Error('job_in_flight')
        if (action === 'clear') {
          // Turns off a Switch at limit or Auto rule, or cancels a Switch now still waiting for its turn.
          const target = state.targets[key]
          if (!target || target.pairingId !== pairing || !target.rule) return denied()
          markChanged(rpcId)
          delete target.rule
          delete target.armed
          target.rpcId = rpcId
          accept()
          return status(state, target, 'saved', null)
        }
        // Review #7: an accepted Switch now still waiting for the agent's turn is never replaced by
        // a later press (its owner would never hear what became of it). Cancel it first (clear).
        if (state.targets[key]?.rule?.mode === 'now') throw new Error('job_in_flight')
        markChanged(rpcId)
        const target = (state.targets[key] ??= {})
        delete target.armed
        delete target.limitSeenAt
        Object.assign(target, {
          rpcId,
          status: undefined,
          statusReason: undefined,
          ...(pairing ? { assistantId: id, pairingId: pairing } : {}),
          rule: { mode, ...(command.accountId ? { accountId: command.accountId } : {}), pressedAt: now() },
        })
        accept()
        commit(state)
        if (pairing) noteLimits(state, await rowsOf(state))
        // A Switch now waits for its read. A rule's press never holds the loop on every login's read:
        // what has not landed is acted on at the next look.
        await advance(state, target, key, RULE_MODES.has(mode) ? beside : waiting)
      })
    },
    async tick() {
      if (busy) return
      return single(async () => {
        const state = load()
        if (!state) return
        const rows = await rowsOf(state)
        noteLimits(state, rows)
        noteLimitAccounts(state, rows)
        for (const [key, target] of Object.entries(state.targets)) {
          if ((target.transition || target.rule) && (await advance(state, target, key, beside))) break
        }
      })
    },
    async snapshot() {
      const state = load()
      const refusedRpcIds = refused.length ? { refusedRpcIds: [...refused] } : {}
      if (!state) return { accounts: [], defaultAccountId: null, agents: [], modes: [...ACCOUNT_MODES], ...refusedRpcIds }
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
        const batch = await Promise.all(slice.map((a) => readingFor(a)))
        batch.forEach((account, i) => {
          const windows = account.signedIn && readStatusWindows(profileDirectory(home, account.id), at)
          const limits = limitsOf(slice[i])
          // The account token and the read flag stay on this computer: the heartbeat carries neither.
          const { account: token, seat, readFailed: _readFailed, readAt: _readAt, ...shown } = account
          const row = { ...shown, ...(windows ? { usageWindows: windows } : {}), ...(limits.length ? { limits } : {}) }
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
