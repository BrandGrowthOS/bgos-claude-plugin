/**
 * watcher-account: the watcher frees an agent that was RUNNING when the Claude login on its computer
 * changed.
 *
 * Nothing shows at the change itself. The next message, from the owner, from another agent or from the
 * agent's own background work, opens "This session belongs to another account" instead of a turn, and
 * the agent stands there until somebody picks a row. The message is not lost: after Copy and Continue,
 * Claude goes on with it. A start is another matter: the start up gate (lib/gate-block.tcl) and, on
 * Windows, hoai's own watch (lib/account-keys.mjs) answer the question there.
 *
 * WHEN A SCREEN IS LOOKED AT. Never just because a minute passed, and never while the session works:
 * the question stops it, so a session that wrote its transcript or a hook event in the last minute is
 * not on it (its daemon's own times say nothing here: a daemon goes on delivering to a session that
 * stands still). A few small files per agent say whether there is a reason:
 *   login_changed    the login in the agent's own .claude.json is not the one this session was first
 *                    seen on. Kept as a one way token; nothing else is opened and no token is read.
 *                    Five looks a minute apart, then one every ten minutes, for a day.
 *   message_stalled  a message has had no answer for a minute AND the session has written nothing for a
 *                    minute. This finds a session whose login changed before the watcher first saw it.
 *                    A turn that runs long writes as it goes, so it is no reason. One look, then one
 *                    every ten minutes while it stays so.
 * A session is left alone for its first START_WINDOW_MS here, longer than hoai's own watch at a start,
 * and this is asked again right before each walk.
 *
 * ONE TRY PER EVENT. An event is this session meeting this login. The try is written to
 * ~/.bgos-agent/<id>/account-answer.json and read back before the first key; a try that ended in any
 * other way than "answered" is not made again, and a look that pressed nothing is no try. The walk (which
 * rows, one key at a time, whose login, the claude it began with by its pid and its start, one walk per
 * console) is
 * lib/account-keys.mjs and lib/account-screen.mjs, the same as at a start; a console another walk holds
 * is left for this round. The agent's daemon reads "answered" there and tells the owner once
 * (lib/account-notice.ts).
 */

import { createHash } from 'node:crypto'

import { ACCOUNT_CONSOLE_DIR, consoleAccountScreen, consoleLease, processStart, tmuxAccountScreen, walkAccountScreen } from './account-keys.mjs'
import { LAUNCH_RECIPE_FILE_NAME, joinDir, listAgents, parseLaunchRecipe, pluginStateDirFor } from './agent-inventory.mjs'
import { accountEnv, agentAccountDir } from './claude-account-id.mjs'
import { agentLoginEmail } from './claude-login-email.mjs'
import { AGENT_STATE_FILE_NAME, isAgentStateFresh, parseAgentState } from './keepalive-plan.mjs'
import { limitKeyPath } from './limit-keys.mjs'
import { defaultExecSync } from './service-supervision.mjs'
import { watcherHome } from './watcher-bundle.mjs'
import { hookSpoolPathFor, transcriptPathFor } from './watcher-keepalive.mjs'
import { provenConsole, readRaw, writeWhole } from './watcher-limit.mjs'

export const ACCOUNT_WATCH_FILE_NAME = 'account-watch.json'
export const ACCOUNT_ANSWER_FILE_NAME = 'account-answer.json'
const MINUTE_MS = 60_000
/** A session belongs to its start up gate this long: longer than hoai's own watch on Windows. */
export const START_WINDOW_MS = 6 * MINUTE_MS
/** A message with no answer for this long, in a session that wrote nothing for as long, may be one that met
 *  the question. */
const WAIT_MS = MINUTE_MS
/** Looks a minute apart for a login change, before they come every FAR_LOOK_MS. */
const CLOSE_LOOKS = 5
const FAR_LOOK_MS = 10 * MINUTE_MS
const CHANGED_FOR_MS = 24 * 60 * MINUTE_MS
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
 *   lastLookMs: number | null, pendingSinceMs: number | null }} AccountWatch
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
  if (!stalled && nowMs - watch.spellSinceMs > CHANGED_FOR_MS) return { look: null, watch }
  // A login change: the first five at every round of the watcher, about a minute apart. A stalled message
  // says the question is up now, if it is up at all: one.
  if (watch.looks >= (stalled ? 1 : CLOSE_LOOKS) && nowMs - /** @type {number} */ (watch.lastLookMs) < FAR_LOOK_MS) return { look: null, watch }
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

/**
 * One look at one agent, and the answer when the question is up.
 * @returns {Promise<{ outcome: string, why?: string }>}
 */
async function answerFor(row, ctx, { event, login, claude }) {
  const { fs, home, platform, now, log } = ctx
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
  const keyPath = provenConsole(row, ctx, limitKeyPath({ platform, row, home, fs, pidAlive: ctx.pidAlive, tmuxPath: ctx.tmuxPath ?? null, helperDir: ctx.helperDir ?? null }))
  if (!keyPath.ok) return { outcome: 'no_key_path', why: keyPath.reason }
  // A person who typed hoai on Windows sits at that window and is asked themselves, as at a start.
  if (keyPath.kind === 'console' && !/\s--keep-alive(?:\s|$)/.test(keyPath.command ?? '')) return { outcome: 'no_key_path', why: 'not_unattended' }

  // The screen is for the claude that is there now, and keys go to that process only: by its pid and its
  // start, asked again right before each key (a pid alone may be another process's once its own ended).
  const claudePid = claude()
  const screen =
    keyPath.kind === 'console'
      ? consoleAccountScreen({ consolePid: keyPath.consolePid, claudePid, seconds: CONSOLE_SECONDS, helperDir: ctx.helperDir, spawnImpl: ctx.spawnImpl, exec: ctx.exec, env: ctx.env })
      : tmuxAccountScreen({
          tmux: keyPath.tmux,
          sockets: keyPath.sockets,
          exec: ctx.exec,
          sleep: ctx.sleep,
          claudePid,
          startOf: (pid) => processStart(pid, { platform, readFile: (file) => fs.readFile(file), exec: ctx.exec }),
        })
  // hoai's own walk at a start may want this console too: one walk at a time, and this one does not wait.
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
        return screen.look()
      },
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
  log?.(`account-watch ${id}: ${came.outcome} ${why}${came.outcome === 'answered' ? '' : ` ${came.words}`}`)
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
      const recipe = parseLaunchRecipe(fs.readFile(joinDir(home, `.bgos-agent/${id}/${LAUNCH_RECIPE_FILE_NAME}`)))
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
      if (decided.look && token) due.set(id, { event: `${session} ${token}`, session, token, claude, login: () => agentLoginEmail({ env: loginEnv, home, read: (p) => fs.readFile(p) }) })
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
      const out = await answerFor(row, ctx, reason)
      // On the new login from here on, so the change is no longer a reason to look.
      if (out.outcome === 'answered') watches[row.assistantId] = { ...watches[row.assistantId], login: reason.token }
      agents.push({ id: row.assistantId, ...out })
    } catch (err) {
      log?.(`account-watch ${row.assistantId}: failed: ${shortError(err)}`)
      agents.push({ id: row.assistantId, outcome: 'error' })
    }
  }
  save()
  return { agents }
}
