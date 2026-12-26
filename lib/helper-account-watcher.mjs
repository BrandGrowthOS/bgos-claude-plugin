import { join, resolve } from 'node:path'
import { listAgents, readLaunchRecipe, validAssistantId } from './agent-inventory.mjs'
import { restartAgent } from './agent-restart.mjs'
import { verifyAgent } from './agent-verify.mjs'
import { ACCOUNT_ANSWER_FILE, accountSwitchConflict, backendRoot, createHelperAccounts, profileDirectory, readAccountRegistry } from './helper-accounts.mjs'
import { isLocalProfile, prepareHelperTranscript } from './helper-account-launch.mjs'
import { isClaudeVersion, supportsSafeAuthStatus, subscriptionSignedIn } from './claude-subscription-status.mjs'
import { accountTokensFrom, boundedExec, createStatusReader, statusInput } from './claude-account-id.mjs'
import {
  AGENT_STATE_FILE_NAME, GATE_HELD_OUTCOME_PREFIX, LAUNCH_STATUS_FILE_NAME,
  decideSafeMoment, isAgentStateFresh, isBackgroundJobCommand, parseAgentState, parseLaunchStatusOutcome,
} from './keepalive-plan.mjs'
import { observeAgentForCheckup, observeInstall, parseTranscriptTail, readTail } from './watcher-checkup.mjs'
import { agentLimitFrom, agentModelFrom } from './helper-account-limits.mjs'
import { hookSpoolPathFor, transcriptPathFor } from './watcher-keepalive.mjs'
import { claudeCliCandidates } from './plugin-cli.mjs'

/** One status read: { read: false } when it failed or timed out (it says nothing about the login), else
 *  whether a subscription is signed in and which account (a one way token, lib/claude-account-id.mjs).
 *  A CLI whose version parses as too old to run auth status safely reads as signed out, as before; a
 *  version answer that does not parse is a failed read. `exec` runs one candidate
 *  (lib/claude-account-id.mjs boundedExec: a timeout ends the tree it started); tests pass a fake.
 *  `onFailed` gets one fixed word for a failed read, and nothing the CLI printed: `timeout`, `not_found`,
 *  `exit` (it ended with an error) or `unreadable` (it answered something else). */
export async function signedIn(env, cwd, exec = boundedExec, onVersion = (_version) => {}, onFailed = (_why) => {}) {
  const failed = (why) => {
    onFailed(why)
    return { read: false }
  }
  const whyOf = (error) => error?.code === 'ETIMEDOUT' ? 'timeout' : error?.message === 'claude_unavailable' ? 'not_found' : error instanceof SyntaxError ? 'unreadable' : 'exit'
  const opts = { env, cwd, encoding: 'utf8', timeout: 5_000, maxBuffer: 16 * 1024, windowsHide: true }
  const run = async (args) => {
    for (const candidate of claudeCliCandidates(args, process.platform, env)) {
      try {
        return await exec(candidate.file, candidate.args, opts)
      } catch (error) {
        if (!['ENOENT', 'EINVAL'].includes(error.code) && !candidate.notFoundExitCodes.includes(error.code))
          throw error
      }
    }
    throw new Error('claude_unavailable')
  }
  let version
  try {
    version = await run(['--version'])
  } catch (error) {
    return failed(whyOf(error))
  }
  if (!supportsSafeAuthStatus(version.stdout)) return isClaudeVersion(version.stdout) ? { read: true, signedIn: false, account: null } : failed('unreadable')
  onVersion(version.stdout.trim().split(' ')[0])
  try {
    const { stdout } = await run(['auth', 'status', '--json'])
    return { read: true, signedIn: subscriptionSignedIn(stdout), ...accountTokensFrom(stdout) }
  } catch (error) {
    // Exit 1 is the CLI's own "logged out" answer, with the same JSON; anything else is a failed read.
    if (error?.code === 1 && typeof error.stdout === 'string' && error.stdout.includes('{')) {
      try {
        return { read: true, signedIn: subscriptionSignedIn(error.stdout), account: null }
      } catch {
        return failed('unreadable')
      }
    }
    return failed(whyOf(error))
  }
}

/** A probe answer, old (a boolean) or new: { read, signedIn, account }. */
function probeAnswer(value) {
  if (typeof value === 'boolean') return { read: true, signedIn: value, account: null }
  if (!value || typeof value !== 'object' || value.read !== true) return { read: false, signedIn: false, account: null }
  return { read: true, signedIn: value.signedIn === true, account: typeof value.account === 'string' ? value.account : null,
    ...(typeof value.seat === 'string' && { seat: value.seat }) }
}

/** The one status reader of this process: the switcher and the limit watch (lib/watcher-core.mjs) both
 *  ask it. A folder is read once a minute, plus a fresh read for an owner's press or after a usage probe. */
function loginReader(now = Date.now, ports = {}) {
  // Reuse the version already checked for sign-in when choosing whether to probe.
  let version
  // Why the last read of a folder failed (signedIn's word), for the log; none while it reads.
  const failures = new Map()
  const reader = createStatusReader({ now, read: async ({ key, env, cwd }) => {
    if (ports.probe) return probeAnswer(await ports.probe(env, cwd))
    let why
    const answer = await signedIn(env, cwd, ports.exec, value => { version = value }, word => { why = word })
    if (why) failures.set(key, why)
    else failures.delete(key)
    return probeAnswer(answer)
  } })
  return { ...reader, cliVersion: () => version, whyFailed: (key) => failures.get(key) }
}

export const sharedStatusReader = loginReader()

/** May an agent at its usage limit be restarted on another login now? It cannot run a turn: the owner
 *  message it holds waits BECAUSE of the limit, and the limit picker keeps the turn flag up. What a
 *  restart would still cut is refused: a permission question, thread work, a background job, a state
 *  that is not fresh, or a process tree that cannot be read. */
export function atLimitSafe(o, now) {
  if (o?.claudeAlive === false) return true
  if (o?.claudeAlive !== true || !Array.isArray(o.descendants)) return false
  const state = o.stateFresh ? o.agentState : null
  if (!state || state.pendingPermissions > 0 || state.threadWork) return false
  return decideSafeMoment({
    running: true,
    state: { ...state, turnInFlight: false, pendingMessages: 0, activeOperations: 0 },
    stateFresh: true,
    descendants: o.descendants,
    activityMs: [],
    now,
  }).safe
}

/** How long the session itself must have been quiet before a switch its owner pressed restarts it. */
export const PRESSED_QUIET_MS = 30_000

/** May this agent restart now for an account change? The ordinary rule is the safe moment. Its ten quiet
 *  minutes count the daemon's own polls too, every few minutes on an idle agent. A press
 *  therefore checks only the session's own record (its last
 *  assistant turn, owner delivery and hook event), and only from a daemon that sees its turns. A turn, a message owed,
 *  an open question and a job under claude still block it, and an unreadable record is never quiet. */
export function switchSafe(o, at, { pressed = false } = {}) {
  // A stopped child cannot finish a turn or publish a newer pending count.
  if (o.heldAtStart === true || o.claudeAlive === false) return true
  if (o.agentState?.threadWork) return false
  // An enqueue or owner line can reach the transcript before the next pending count.
  const delivered = o.messagesDeliveredAtMs
  if (pressed && Number.isFinite(delivered) &&
      (at - delivered < PRESSED_QUIET_MS || delivered > o.agentState?.updatedAtMs)) return false
  const moment = decideSafeMoment({
    running: o.claudeAlive,
    state: o.agentState,
    stateFresh: o.stateFresh,
    descendants: o.descendants,
    activityMs: o.activityMs,
    now: at,
  })
  if (moment.safe) return true
  if (!pressed || moment.reason !== 'recent_activity' || o.stateFresh !== true || o.agentState?.turnSignal !== 'hooks') return false
  // A failed read or a torn last line can hide a new delivery behind an old hook.
  if (o.transcriptTailComplete === false) return false
  const own = (o.progressMs ?? []).filter((ms) => typeof ms === 'number' && Number.isFinite(ms))
  return own.length > 0 && at - Math.max(...own) >= PRESSED_QUIET_MS
}

/** The existing inventory and restart/verify routines are the process
 * authority. Only metadata from this account's fresh CLI status leaves here. */
export function createAccountWatcher(ctx, ports = {}) {
  const { home, fs, env, credentials, now, pidAlive } = ctx
  const listed = ports.list ?? ((more = {}) => listAgents({ ...ctx, now: now(), ...more }))
  // The pairing file from before each agent had its own.
  const sharedPairing = join(home, '.bgos-agent', 'credentials.json')
  /** The agents that were last started with a pairing file of their own choice (BGOS_CREDENTIALS_PATH), by the
   *  launch records in their state folders. */
  const startedElsewhere = () => (fs.listDir?.(join(home, '.bgos-agent')) ?? [])
    .filter((name) => /^\d+$/.test(name) && readLaunchRecipe({ home, assistantId: name, readFile: fs.readFile })?.credentialsPath)
  /** Every agent here. The inventory goes by the names of the agents' own pairing files, so it misses the one
   *  the shared file names and those started with a pairing file somewhere else, unless a service runs them.
   *  Those are asked for by their ids, apart: counted beside a sole other agent, they would cost that one the
   *  launch record of a folder that names nobody. */
  const list = () => {
    const rows = listed()
    const asked = new Set(startedElsewhere())
    try {
      asked.add(validAssistantId(JSON.parse(fs.readFile(sharedPairing))?.assistantId))
    } catch { /* No shared file, or one that names nobody. */ }
    asked.delete(null)
    for (const row of rows) asked.delete(String(row.assistantId))
    if (!asked.size) return rows
    return [...rows, ...listed({ includeIds: [...asked] }).filter((row) => asked.has(String(row.assistantId)))]
  }
  const requestRestart = ports.requestRestart ?? restartAgent
  const verify = ports.verify ?? verifyAgent
  // ONE status read per folder a minute, failures included, shared with the limit watch (M2).
  const reader = ports.probe || ports.exec
    ? loginReader(now, ports)
    : (ports.statusReader ?? sharedStatusReader)
  /** This agent's launch record, or null when it has none that is its own. The inventory drops the record of an
   *  agent whose folder has no pin file (lib/agent-inventory.mjs validateRecipeOnDisk): it may not restart from
   *  it. The agent did start, so its record is read here. */
  function recordOf(row) {
    const recipe = row.recipe ?? readLaunchRecipe({ home, assistantId: row.assistantId, readFile: fs.readFile })
    return recipe?.assistantId === String(row.assistantId) ? recipe : null
  }
  /** The pairing an agent starts with, by its launcher's own rule (lib/helper-account-launch.mjs
   *  applyHelperAccount): the file it was started with (BGOS_CREDENTIALS_PATH) and no other, else its own file,
   *  and only where that does not exist the shared one. Undefined when there is no such file, null when it
   *  cannot be read. */
  function pairingOf(row) {
    const named = recordOf(row)?.credentialsPath
    const path = (named ? [named] : [row.credentialsPath, sharedPairing]).find((file) => fs.exists(file))
    if (!path) return undefined
    try {
      return JSON.parse(fs.readFile(path))
    } catch {
      return null
    }
  }
  /** Does that pairing name this agent, on this Helper's own server? If not, its launcher never gives it the default. */
  const isPairingOf = (row, pairing) =>
    Boolean(backendRoot(credentials.backendUrl)) &&
    backendRoot(pairing?.backendUrl) === backendRoot(credentials.backendUrl) &&
    Number(pairing?.assistantId) === Number(row.assistantId) &&
    Number.isSafeInteger(pairing?.pairingId) &&
    typeof pairing?.userId === 'string'
  /** When this agent last started and the folder it got, or null when its launch record does not say. */
  function startOf(row) {
    const recipe = recordOf(row)
    const atMs = Date.parse(recipe?.startedAt ?? '')
    return Number.isFinite(atMs) ? { atMs, dir: recipe.claudeConfigDir } : null
  }
  /** See createHelperAccounts. An agent this computer's default never reaches is not one of them: another
   *  owner's, another server's, one with no pairing file here, or one a custom launcher runs (only hoai applies
   *  the default, and that agent never gets a launch record). Nor is one connected again since its start. */
  const unnoted = () => {
    const owner = readAccountRegistry(home)?.ownerUserId
    return list().filter((row) => {
      if (row.launcherLive === false || row.declaredLauncher) return false
      const pairing = pairingOf(row)
      if (!pairing) return pairing === null
      return isPairingOf(row, pairing) && pairing.userId === owner && !startOf(row)
    }).map((row) => Number(row.assistantId))
  }
  const savedLoginOf = (dir, accounts) => accounts.find((a) => resolve(profileDirectory(home, a.id)) === resolve(dir))?.id ?? null
  /** The login this agent last started on, for keepWhereTheyAre, or null when it never started under this
   *  pairing. */
  function lastStartOf(row, pairing, accounts) {
    const start = startOf(row)
    // Connected again since that start: the next one is its first under this pairing.
    if (!start || start.atMs < Date.parse(pairing.pairedAt ?? '')) return null
    const { dir } = start
    let linked = Boolean(dir)
    try {
      linked &&= !isLocalProfile(dir)
    } catch { /* A folder that cannot be read counts as linked: an older launcher refuses it too. */ }
    return { accountId: dir ? savedLoginOf(dir, accounts) : null, linked }
  }
  function view(row, accounts, forRestart = false) {
    const pairing = pairingOf(row)
    if (!isPairingOf(row, pairing)) return null
    const state = parseAgentState(fs.readFile(join(row.pluginStateDir, AGENT_STATE_FILE_NAME)), row.assistantId)
    const configDir = row.recipe?.claudeConfigDir ?? null
    // The agent's own limit line, read the way capkeeper reads it: the transcript it writes.
    const cwd = row.cwd || row.recipe?.cwd
    const fresh = isAgentStateFresh(state, { now: now(), pidAlive })
    const tailSession = (fresh && state.sessionId) || row.sessionId
    const hookPath = forRestart && row.sessionId ? hookSpoolPathFor({ env, home, sessionId: row.sessionId }) : null
    const transcriptPath = () => transcriptPathFor({ configDir: configDir || join(home, '.claude'), cwd, sessionId: tailSession })
    const transcript = () => readTail(fs, transcriptPath())
    let tail = null
    try {
      if (cwd && tailSession) tail = transcript()
    } catch {
      tail = null
    }
    const startedAtMs = Date.parse(row.recipe?.startedAt ?? '')
    let answerReceipt = null
    try {
      answerReceipt = JSON.parse(readTail(fs, join(row.pluginStateDir, ACCOUNT_ANSWER_FILE), 1024))
    } catch { /* A missing or unreadable receipt proves no turn. */ }
    return {
      answerReceipt,
      ...(forRestart && { sample: {
        sessionId: row.sessionId,
        hookPath,
        hookAtMs: hookPath ? fs.stat(hookPath)?.mtimeMs ?? null : null,
        transcriptPath,
        state: fresh ? state : null,
        ownerDeliveredAtMs: parseTranscriptTail(tail, now()).ownerDeliveredAtMs,
        readTranscript: () => parseTranscriptTail(transcript(), now()),
      } }),
      // Review #9: provably stopped, never "unknown": no live launcher, no keep-alive script
      // declared, and no fresh daemon state. Anything less requires a safe restart.
      stopped: row.launcherLive === false && row.keepaliveDeclared !== true && !fresh,
      limit: agentLimitFrom(tail, now()),
      model: agentModelFrom(tail),
      startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : null,
      lastStart: lastStartOf(row, pairing, accounts),
      assistantId: Number(row.assistantId),
      pairingId: pairing.pairingId,
      userId: pairing.userId,
      accountId: configDir ? savedLoginOf(configDir, accounts) : null,
      sessionId: row.sessionId,
      cwd,
      configDir,
      daemonPid: state?.pid,
      claudePid: state?.claudePid,
      liveSessionId: fresh ? state.sessionId : null,
      refusalReason: !fresh ? 'restart_state_unreadable' :
        state.pendingPermissions || state.threadWork ? 'permission_or_work_pending' : 'turn_or_message_pending',
      ready:
        fresh &&
        state?.sessionId === row.sessionId &&
        state?.turnSignal === 'hooks' &&
        !state.turnInFlight &&
        !state.pendingMessages &&
        !state.pendingPermissions &&
        !state.activeOperations &&
        !state.threadWork,
    }
  }
  const inventory = () => {
    const accounts = readAccountRegistry(home)?.accounts ?? []
    return list()
      .map((row) => view(row, accounts))
      .filter(Boolean)
  }
  // One line when a saved login's reads start to fail and one when they answer again: until now nothing on
  // the computer said that a read had failed, or why.
  const failing = new Set()
  const noteRead = (id, read, why) => {
    if (failing.has(id) === !read) return
    if (read) failing.delete(id)
    else failing.add(id)
    ctx.log?.(`accounts: the sign in of saved login ${id.slice(0, 8)} ${read ? 'reads again' : `could not be read (${why ?? 'unknown'}); its last answer stands`}`)
  }
  const accounts = createHelperAccounts({
    home,
    credentials,
    now,
    uuid: ports.uuid,
    signIns: ctx.signIns,
    inventory,
    unnoted,
    // ONE read log for the process, the reader's: the reads the limit watch keeps of an agent's own login
    // count at its limit here too (M-B). Its keys are the reader's: the folder each read is of.
    ...(reader.log ? {
      readLog: reader.log,
      logKeys: {
        login: (id) => statusInput({ env, home, configDir: profileDirectory(home, id) }).key,
        own: (row) => statusInput({ env, home, configDir: row.configDir || null }).key,
      },
    } : {}),
    // An agent on its own login: a read kept for its next limit (keepFresh, every 5 minutes, two folders at
    // a time) and one since its limit (peek, at most one a minute), never waited for.
    keepOwnRead: (row, limitAtMs) => {
      const input = statusInput({ env, home, configDir: row.configDir || null })
      if (limitAtMs === undefined) reader.keepFresh?.(input)
      else reader.peek?.(input)
    },
    measure: async (account, _model, opts) => {
      const profile = profileDirectory(home, account.id)
      if (!isLocalProfile(profile)) return { signedIn: false, usage: null, readAt: now() }
      // From home, never inside the saved login: Windows looks for `claude` in the working folder
      // before PATH, so a file planted there would run on every check (finding F4).
      const input = statusInput({ env, home, configDir: profile })
      const session = await reader.read(input, opts)
      noteRead(account.id, session.read, reader.whyFailed?.(input.key))
      // The status command supplies no model allowance. Do not derive one
      // from token spend or a weekly total. `readAt`: when the read started.
      return { signedIn: session.read && session.signedIn, usage: null, account: session.read ? session.account : null,
        seat: session.seat, readFailed: !session.read, readAt: session.readAt }
    },
    // The agent's own login (no saved one): the folder its limit line is read from (view: its recipe's
    // folder, else the default one), never the watcher's CLAUDE_CONFIG_DIR (m1).
    ownAccount: async (row, opts) => {
      const session = await reader.read(statusInput({ env, home, configDir: row.configDir || null }), opts)
      return session.read && session.signedIn ? { read: true, account: session.account, readAt: session.readAt } : { read: false }
    },
    restart: async (requested, choice, { atLimit = false, allowHeldTurn = false, publish } = {}) => {
      // Inventory after a login read can veto the original snapshot. It must
      // never supply a new conversation, process or limit for that decision.
      const raw = list().find((r) => Number(r.assistantId) === requested.assistantId)
      const registry = readAccountRegistry(home)
      const fresh = raw && registry?.ownerUserId === requested.userId && view(raw, registry.accounts, true)
      const conflict = accountSwitchConflict(requested, fresh, atLimit)
      if (conflict) return { started: false, reason: conflict }
      // An earlier launch's limit still needs the final transcript check. Require an
      // idle sample so the marker guard cannot excuse work begun during the login reads.
      if (atLimit && !allowHeldTurn && !fresh.ready) return { started: false, reason: fresh.refusalReason }
      const check = allowHeldTurn ? ports.limitEligible : ports.eligible
      const install = check ? { pluginRoot: raw.recipe?.pluginRoot } : await observeInstall({ ...ctx, row: raw })
      const options = { pressed: !allowHeldTurn }
      let safe
      let reason = fresh.refusalReason
      const sample = fresh.sample
      if (check) safe = await check(raw, install, options)
      else {
        const { observation, sessionStarts } = await observeAgentForCheckup({ ...ctx, row: raw, install, now: now() })
        sample.sessionStarts = sessionStarts
        sample.stopped = observation.heldAtStart || observation.claudeAlive === false
        sample.transcriptTailComplete = observation.transcriptTailComplete
        const observed = observation.stateFresh && observation.agentState?.sessionId
        if (observed && observed !== requested.sessionId) return { started: false, reason: 'session_changed' }
        if (observation.stateFresh && (observation.agentState.pid !== requested.daemonPid ||
            observation.agentState.claudePid !== requested.claudePid)) return { started: false, reason: 'daemon_changed' }
        safe = allowHeldTurn ? atLimitSafe(observation, now()) : switchSafe(observation, now(), options)
        if (!observation.transcriptTailComplete) reason = 'transcript_unreadable'
        else if (!observation.descendants) reason = 'process_tree_unreadable'
        else if (observation.descendants.some(isBackgroundJobCommand)) reason = 'background_job'
      }
      if (!safe) return { started: false, reason }
      if (!fs.exists(sample.transcriptPath())) return { started: false, reason: 'transcript_unreadable' }
      const to = choice ? profileDirectory(home, choice) : registry.targets[requested.assistantId]?.originalDir
      // Linking the conversation into the next profile is also a write.
      // Refuse a missing or conflicting file before publishing the choice.
      const publishRestart = () => {
        try {
          prepareHelperTranscript({
            home, cwd: raw.cwd || raw.recipe?.cwd, sessionId: raw.sessionId, from: fresh.configDir, to, required: true,
            sessionTranscriptPath: (home, cwd, sessionId, configDir) =>
              transcriptPathFor({ configDir: configDir || join(home, '.claude'), cwd, sessionId }),
          })
        } catch {
          return false
        }
        publish?.()
        return true
      }
      const at = now()
      // A rejected command has no new boot to verify or roll back.
      let ran
      try {
        ran = await requestRestart(raw, {
          ...ctx,
          pluginRoot: install.pluginRoot,
          accountRestart: { ...sample, limitAtMs: atLimit ? requested.limit.atMs : null, publish: publishRestart },
        })
      } catch {
        return { started: false, reason: 'restart_failed' }
      }
      if (!ran.ok) return { started: false, reason: ran.message }
      const statusPath = join(raw.stateDir, LAUNCH_STATUS_FILE_NAME)
      let launch = null
      let legacyBoot = null
      const answer = await verify(raw, {
        ...ctx,
        restartedAtMs: at,
        requestProbe: true,
        sessionReady: (marker) => {
          const state = parseAgentState(fs.readFile(join(raw.pluginStateDir, AGENT_STATE_FILE_NAME)), raw.assistantId)
          if (!isAgentStateFresh(state, { now: now(), pidAlive }) || state.pid === fresh.daemonPid) return false
          // An unbound boot may have acknowledged and exited. Its marker can
          // outlive it, even though both launches follow the same request.
          if (marker.pid === undefined && legacyBoot?.at !== marker.bootedAt) legacyBoot = { at: marker.bootedAt, pid: state.pid }
          if (!state.sessionId || (marker.pid ?? legacyBoot?.pid) !== state.pid) return false
          const current = list().find(r => Number(r.assistantId) === requested.assistantId)
          const startedAtMs = Date.parse(current?.recipe?.startedAt ?? '')
          if (!Number.isFinite(startedAtMs) || Date.parse(marker.bootedAt) < startedAtMs ||
              Date.parse(marker.lastLiveAt) < startedAtMs) return false
          launch = { daemonPid: state.pid, startedAtMs }
          return true
        },
        heldAtStart: async () => {
          // Only a new held outcome warrants a process listing. Check the profile in use now.
          if (!(fs.stat(statusPath)?.mtimeMs > at) ||
              !parseLaunchStatusOutcome(fs.readFile(statusPath))?.startsWith(GATE_HELD_OUTCOME_PREFIX)) return false
          const row = list().find(r => Number(r.assistantId) === requested.assistantId)
          if (!row) return false
          const current = await observeInstall({ ...ctx, row })
          const { observation } = await observeAgentForCheckup({ ...ctx, row, install: current, now: now() })
          return observation.heldAtStart && observation.launchStatus.atMs > at
        },
        sleep: async (ms) => {
          await ctx.sleep(ms)
          await ctx.heartbeatIfDue?.()
        },
      })
      // Completion checks the new daemon and its conversation together on one inventory row.
      return answer.ok ? { channelLive: true, previousPid: fresh.daemonPid, launch } : false
    },
  })
  return {
    ...accounts, cliVersion: reader.cliVersion,
    checkUsageAccount: input => reader.read(input, { after: now(), fresh: true }),
  }
}
