import { join, resolve } from 'node:path'
import { listAgents } from './agent-inventory.mjs'
import { restartAgent } from './agent-restart.mjs'
import { verifyAgent } from './agent-verify.mjs'
import { ACCOUNT_ANSWER_FILE, backendRoot, createHelperAccounts, profileDirectory, readAccountRegistry } from './helper-accounts.mjs'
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
 *  (lib/claude-account-id.mjs boundedExec: a timeout ends the tree it started); tests pass a fake. */
export async function signedIn(env, cwd, exec = boundedExec, onVersion = (_version) => {}) {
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
  } catch {
    return { read: false }
  }
  if (!supportsSafeAuthStatus(version.stdout)) return isClaudeVersion(version.stdout) ? { read: true, signedIn: false, account: null } : { read: false }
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
        return { read: false }
      }
    }
    return { read: false }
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
  const reader = createStatusReader({ now, read: async ({ env, cwd }) => {
    if (ports.probe) return probeAnswer(await ports.probe(env, cwd))
    return probeAnswer(await signedIn(env, cwd, ports.exec, value => { version = value }))
  } })
  return { ...reader, cliVersion: () => version }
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
 *  minutes count the daemon's own polls too, every few minutes on an idle agent, so a Switch now its
 *  owner pressed could wait for good. A press therefore asks only the session's own record (its last
 *  assistant turn, owner delivery and hook event), and only from a daemon that sees its turns. A turn, a message owed,
 *  an open question and a job under claude still hold it, and an unreadable record is never quiet. */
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
  const list = ports.list ?? (() => listAgents({ ...ctx, now: now() }))
  const requestRestart = ports.requestRestart ?? restartAgent
  const verify = ports.verify ?? verifyAgent
  // ONE status read per folder a minute, failures included, shared with the limit watch (M2).
  const reader = ports.probe || ports.exec
    ? loginReader(now, ports)
    : (ports.statusReader ?? sharedStatusReader)
  function view(row, accounts, forRestart = false) {
    let pairing
    try {
      pairing = JSON.parse(fs.readFile(row.credentialsPath))
    } catch {
      return null
    }
    if (
      !backendRoot(credentials.backendUrl) ||
      backendRoot(pairing?.backendUrl) !== backendRoot(credentials.backendUrl) ||
      Number(pairing?.assistantId) !== Number(row.assistantId) ||
      !Number.isSafeInteger(pairing?.pairingId) ||
      typeof pairing?.userId !== 'string'
    )
      return null
    const state = parseAgentState(fs.readFile(join(row.pluginStateDir, AGENT_STATE_FILE_NAME)), row.assistantId)
    const configDir = row.recipe?.claudeConfigDir ?? null
    const selected = configDir && accounts.find((a) => resolve(profileDirectory(home, a.id)) === resolve(configDir))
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
      // declared, and no fresh daemon state. Anything less waits for the turn as before.
      stopped: row.launcherLive === false && row.keepaliveDeclared !== true && !fresh,
      limit: agentLimitFrom(tail, now()),
      model: agentModelFrom(tail),
      startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : null,
      assistantId: Number(row.assistantId),
      pairingId: pairing.pairingId,
      userId: pairing.userId,
      accountId: selected?.id ?? null,
      sessionId: row.sessionId,
      cwd,
      configDir,
      daemonPid: state?.pid,
      liveSessionId: fresh ? state.sessionId : null,
      holdReason: fresh && (state.pendingPermissions || state.threadWork) ? 'permission_or_work_pending' : 'turn_or_message_pending',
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
  const accounts = createHelperAccounts({
    home,
    credentials,
    now,
    uuid: ports.uuid,
    inventory,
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
      const session = await reader.read(statusInput({ env, home, configDir: profile }), opts)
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
    restart: async (requested, choice, { atLimit = false, publish, deadlineMs } = {}) => {
      // The pin keeper may still be settling a copy at its limit. Reassess that limit
      // on the next tick. Recovery must refuse a different conversation outright.
      const pinMismatch = { started: false, wait: atLimit || Boolean(publish), reason: 'session_changed' }
      const raw = list().find((r) => Number(r.assistantId) === requested.assistantId)
      if (!raw) return { started: false }
      if (raw.sessionId !== requested.sessionId) return pinMismatch
      const registry = readAccountRegistry(home)
      const fresh = view(raw, registry.accounts, true)
      if (!fresh || fresh.pairingId !== requested.pairingId || fresh.userId !== registry.ownerUserId) return { started: false }
      if (fresh.liveSessionId && fresh.liveSessionId !== requested.sessionId) return pinMismatch
      // A switch at a limit is judged on the limit seen NOW: a turn that answered since
      // ended the limit, and then the ordinary rule (finish the turn) applies.
      const limited = atLimit && fresh.limit !== null
      const check = limited ? ports.limitEligible : ports.eligible
      const install = check ? { pluginRoot: raw.recipe?.pluginRoot } : await observeInstall({ ...ctx, row: raw })
      const options = { pressed: !atLimit }
      let safe
      let reason = fresh.holdReason
      const sample = fresh.sample
      if (check) safe = await check(raw, install, options)
      else {
        const { observation, sessionStarts } = await observeAgentForCheckup({ ...ctx, row: raw, install, now: now() })
        sample.sessionStarts = sessionStarts
        sample.stopped = observation.heldAtStart || observation.claudeAlive === false
        sample.transcriptTailComplete = observation.transcriptTailComplete
        const observed = observation.stateFresh && observation.agentState?.sessionId
        if (observed && observed !== requested.sessionId) return pinMismatch
        safe = limited ? atLimitSafe(observation, now()) : switchSafe(observation, now(), options)
        if (!observation.transcriptTailComplete) reason = 'transcript_unreadable'
        else if (!observation.descendants) reason = 'process_tree_unreadable'
        else if (observation.descendants.some(isBackgroundJobCommand)) reason = 'background_job'
      }
      if (!safe) return { started: false, wait: true, reason }
      if (!fs.exists(sample.transcriptPath())) return { started: false }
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
      const ran = await requestRestart(raw, {
        ...ctx,
        pluginRoot: install.pluginRoot,
        accountRestart: { ...sample, limitAtMs: limited ? fresh.limit.atMs : null, publish: publishRestart, deadlineMs },
      })
      if (!ran.ok) return { started: false, wait: ran.wait === true, reason: ran.message }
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
