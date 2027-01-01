/**
 * watcher-checkup: what the watcher's `checkup` job reads for ONE agent, and how its answer travels
 * (check up plan 4.2, packet P3). The job itself (observe, plan, execute, verify, progress) is
 * runCheckupJob in lib/watcher-core.mjs, beside the reconcile and create_agent jobs; the decisions
 * are the PURE lib/agent-checkup.mjs (checkupPass). This module turns what the computer shows into
 * that module's observation, and its findings and actions into the backend's progress DTO.
 *
 * The facts, each from the place the keep-alive sweep already reads (lib/watcher-keepalive.mjs):
 *
 *   processes   one listing (lib/process-tree.mjs): the agent's claude by its pin or folder on the
 *               command line, its state's claudePid, the claude above its live daemon, its keepalive's
 *               claude; a cwd lookup only when none is found. Unreadable, or a live daemon with no
 *               claude visible above it, is UNKNOWN (null), which names no process cause.
 *   daemon      liveAgentDaemon: the writer of a fresh agent-state.json, else the live holder of
 *               the pairing lock, with the time of that record. The state's claudePid and this pid
 *               prove a claude only under the start rule (a process started after its record holds a
 *               reused pid), and a start that cannot be read proves nothing.
 *   beacon      the mtime of <plugin state>/channel-beacon.json, stamped on every successful beacon.
 *   started     the newest start time of a claude tied to the agent (a cwd lookup's too: reading a
 *               start signals nothing): inside the start grace no connector cause is named (a slow
 *               start is not a dead connector), past it a dead connector's restart is not held by
 *               recent session activity (deafwatch).
 *   files       the plugin files the channel starts from that are gone from the install root
 *               (watcher-keepalive missingChannelFiles), named in a connector finding.
 *   launch      <statedir>/launch-status (its outcome word) and a supervisor or a launch recipe.
 *   transcript  the tail of the pinned session's transcript: the newest real assistant turn, the
 *               newest OWNER channel message (the CLI records it as a user entry whose text opens
 *               with <channel ...>, and about 100 ms before that as a `queue-operation` enqueue
 *               line carrying the same text: a session that hangs between the two only ever wrote
 *               the queue line), and the CLI's own error envelope (authentication_failed,
 *               rate_limit). The chat cursor file is NOT the delivery evidence: it advances on the
 *               agent's own replies too, so it would call every quiet agent wedged.
 *   owed        the daemon's agent-state ownerWaitingSince: when the first owner message it still
 *               owes a reply to reached it. A claude frozen before that message arrived writes
 *               neither line, and this is then the only delivery evidence (helperwedge finding 3).
 *   progress    what the SESSION itself did last: its newest model turn and its hook spool's
 *               mtime. Not the daemon's lastActivityAt nor the transcript mtime, which also move
 *               when the owner writes again. A wedge holds its restart only while this is recent.
 *   versions    the fresh state's runningVersion, the installed plugin (installed_plugins.json, or a
 *               clone's package.json) and the marketplace's latest (local files, no network).
 *   update      auto-update.json validationPending, a keep-alive act left in flight (a watcher
 *               killed mid install or restart), and a restart that did not pick up the install.
 *   budget      the agent's keep-alive record (lastRestartAt, attempts), which the sweep shares, so
 *               a check up can never get round one restart per 30 min and three attempts.
 *
 * Plain JavaScript, node >= 18, every effect injected.
 */

import { realpathSync } from 'node:fs'

import { claudeConfigDir, installedPluginsPath, isUnderPluginsDir } from '../bin/bgos-install-method.mjs'
import { LAUNCH_RECIPE_FILE_NAME, joinDir, parseLaunchRecipe, validAssistantId } from './agent-inventory.mjs'
import { CAUSES, compareVersions } from './agent-checkup.mjs'
import { agentConnectFailure, decideDeafBudget, launcherDueFor, launcherStoppedFor, liveAgentDaemon } from './agent-restart.mjs'
import { readClaudeStartMs } from './claude-stamp.mjs'
import {
  AGENT_STATE_FILE_NAME,
  GATE_HELD_OUTCOME_PREFIX,
  LAUNCH_STATUS_FILE_NAME,
  LEGACY_QUIET_WINDOW_MS,
  advanceAgentRecord,
  deafCountOf,
  deafRestartsOf,
  isAgentStateFresh,
  isOwnerAskedOutcome,
  parseAgentState,
  parseInstalledPluginRecord,
  parseLaunchStatusOutcome,
} from './keepalive-plan.mjs'
import { claudeCandidates, descendantsOf, findAgentClaudePids, findClaudePidsByCwd, listProcesses, readProcessCwds } from './process-tree.mjs'
import { joinRel, readPluginVersion } from './watcher-bundle.mjs'
import { KEEPALIVE_STATE_SCHEMA_VERSION, agentChatActivity, beaconPathFor, hookSpoolPathFor, keepAliveStatePath, missingChannelFiles, transcriptPathFor } from './watcher-keepalive.mjs'

/** The job intent (BGOS backend MACHINE_JOB_INTENTS, packet P1); `op: 'checkup'` is read the same. */
export const CHECKUP_INTENT = 'checkup'
/** The keep-alive record's `target` for a restart the check up spent (attempts count per target). */
export const CHECKUP_RESTART_TARGET = 'checkup'
/** How much of the transcript's end is read: the last turns, never the whole history. */
export const TRANSCRIPT_TAIL_BYTES = 256 * 1024
/** A session cap always resets inside its 5 hour window; older, it says nothing about now. */
export const USAGE_LIMIT_FRESH_MS = 5 * 60 * 60_000
/** A weekly or monthly cap can hold for days. */
export const LONG_USAGE_LIMIT_FRESH_MS = 7 * 24 * 60 * 60_000
/** A usage limit with a known reset time stays an error at least this long past that time (the watcher frees it then). */
export const LIMIT_HOLD_AFTER_RESET_MS = 60 * 60_000
/** A keep-alive act still marked in flight after this long is a job past its deadline (C7). */
export const ACT_IN_FLIGHT_DEADLINE_MS = 20 * 60_000
/** The backend's caps (MachineRpcProgressDto, packet P1). */
export const CHECKUP_DETAIL_MAX = 400
export const MAX_CHECKUP_FINDINGS = 24
export const MAX_CHECKUP_ACTIONS = 24

const AGENT_ID_RE = /^\d{1,16}$/

function clip(value, max = CHECKUP_DETAIL_MAX) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? text.slice(0, max) : text
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The physical path of a folder, which is how lsof and /proc report a process's cwd; as given when it cannot be resolved. */
function defaultRealpath(path) {
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}

function isoMs(value) {
  if (typeof value !== 'string' || !value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

// -- The job ----------------------------------------------------------------------------------

/** Is this job body a check up? The backend sends op `reconcile` with intent `checkup`. */
export function isCheckupJob(job, op) {
  return op === CHECKUP_INTENT || job?.op === CHECKUP_INTENT || job?.intent === CHECKUP_INTENT
}

/**
 * Did the app's Helper start this check up with nobody pressing? The backend marks only those
 * (`alone: true`, or `'step'` for a known fix's check up step); the owner's press is never marked.
 */
export function checkupAlone(job) {
  return job?.alone === true || job?.alone === 'step'
}

/**
 * The ONE agent a check up is about. Never the whole computer: no target, or several, is refused
 * by name (the same scope "Restart now" uses).
 * @returns {{ ok: true, assistantId: string } | { ok: false, message: string }}
 */
export function checkupTarget(job) {
  const ids = [...new Set((Array.isArray(job?.targets) ? job.targets : []).map((t) => validAssistantId(t?.assistantId ?? t)).filter(Boolean))]
  if (ids.length !== 1) return { ok: false, message: `checkup_needs_one_agent:${ids.length}` }
  return { ok: true, assistantId: ids[0] }
}

// -- The transcript tail ------------------------------------------------------------------------

/** The last `maxBytes` of a file, from its first whole line. fs.readTail when the fs has one. */
export function readTail(fs, path, maxBytes = TRANSCRIPT_TAIL_BYTES) {
  if (typeof fs.readTail === 'function') return fs.readTail(path, maxBytes)
  const text = fs.readFile(path)
  if (text == null || text.length <= maxBytes) return text
  const cut = text.slice(text.length - maxBytes)
  const nl = cut.indexOf('\n')
  return nl >= 0 ? cut.slice(nl + 1) : ''
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => isRecord(part) && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
}

const CHANNEL_OPEN = /^<channel((?:\s+[A-Za-z_][\w-]*="[^"]*")*)\s*>/
const CHANNEL_ATTR = /([A-Za-z_][\w-]*)="([^"]*)"/g
/** Lines lib/inbound-channel.ts puts on a message that is not the owner's (lib/session-library.ts). */
const NOT_OWNER_LINE = /^\s*\[(?:Peer message from agent|System message from BGOS|Email from outside HOAI)/

/** Is this user entry text an OWNER message the channel delivered (not an event, a peer, the system)? */
export function isOwnerChannelText(text) {
  const lead = String(text ?? '').trimStart()
  const open = CHANNEL_OPEN.exec(lead)
  if (!open) return false
  const attrs = {}
  for (const [, key, value] of open[1].matchAll(CHANNEL_ATTR)) attrs[key] = value
  if (attrs.event_type !== undefined || attrs.system === 'true') return false
  if (attrs.sender_type === 'agent' || attrs.sender_type === 'system' || attrs.sender_type === 'external_email') return false
  return !NOT_OWNER_LINE.test(lead.slice(open[0].length))
}

/**
 * What the end of a transcript says (the CLI's envelopes, measured in lib/claude-login.ts and
 * lib/resting.ts): the newest real assistant turn, the newest owner message, and the error the
 * session is in now. A real turn AFTER an error ends it (the login works, the cap lifted). A login
 * failure stays until proven otherwise; a cap older than its window says nothing about now.
 * @param {string | null} text
 * @param {number} now
 * @param {{ atMs: number, untilMs: number } | null} [held] the limit at `atMs` counts until then at least, and for the usual while
 *   after it (lib/watcher-limit.mjs limitHeldFor)
 * @returns {{ lastRecordComplete: boolean, lastActivityAtMs: number | null, ownerDeliveredAtMs: number | null,
 *   error: { kind: 'authentication_failed' | 'rate_limit', resetAt: string | null, atMs: number, resetsAtMs: number | null, untilMs?: number, windowMs?: number } | null }}
 *   only of a rate limit, `untilMs`: until when it lasts (limitUntilMs), `windowMs`: how long it may last with no reset (limitWindowMs)
 */
export function parseTranscriptTail(text, now, held = null) {
  let lastRecordComplete = false
  let lastActivityAtMs = null
  let ownerDeliveredAtMs = null
  let error = null
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    lastRecordComplete = false
    let entry
    try {
      entry = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!isRecord(entry)) continue
    lastRecordComplete = true
    const at = isoMs(entry.timestamp)
    if (at === null) continue
    const message = isRecord(entry.message) ? entry.message : {}
    if (entry.type === 'queue-operation') {
      // Claude Code took the message in; a hang before its user entry leaves only this line. Never activity.
      if (entry.operation === 'enqueue' && isOwnerChannelText(contentText(entry.content))) ownerDeliveredAtMs = Math.max(ownerDeliveredAtMs ?? at, at)
      continue
    }
    if (entry.type === 'user') {
      if (entry.isSidechain === true) continue
      if (isOwnerChannelText(contentText(message.content))) ownerDeliveredAtMs = Math.max(ownerDeliveredAtMs ?? at, at)
      continue
    }
    if (entry.type !== 'assistant') continue
    if (entry.isApiErrorMessage === true) {
      if (entry.error !== 'authentication_failed' && entry.error !== 'rate_limit') continue
      const words = contentText(message.content)
      const reset = /\bresets?\s+(?:at\s+)?(.+?)\s*$/i.exec(words.replace(/[\u0000-\u001f\u007f]/g, ' ').trim())
      error = {
        kind: entry.error,
        resetAt: reset ? clip(reset[1], 80) : null,
        atMs: at,
        resetsAtMs: entry.error === 'rate_limit' ? limitResetsAtMs(entry) : null,
        ...(entry.error === 'rate_limit' ? { untilMs: limitUntilMs(entry, at), windowMs: limitWindowMs(entry) } : {}),
      }
      continue
    }
    if (entry.isSidechain === true || message.model === '<synthetic>') continue
    lastActivityAtMs = Math.max(lastActivityAtMs ?? at, at)
    if (error && at >= error.atMs) error = null
  }
  if (error?.kind === 'rate_limit') {
    // A limit is stale after its window, but never before an hour past its own reset time: the limit
    // screen it opened is still up, and the watcher frees it only once that time has passed.
    const window = error.atMs + error.windowMs
    const heldUntilMs = held?.atMs === error.atMs ? held.untilMs + LIMIT_HOLD_AFTER_RESET_MS : 0
    const staleAt = Math.max(window, heldUntilMs, error.resetsAtMs !== null ? error.resetsAtMs + LIMIT_HOLD_AFTER_RESET_MS : 0)
    if (now > staleAt) error = null
  }
  return { lastRecordComplete, lastActivityAtMs, ownerDeliveredAtMs, error }
}

/** How long a limit may last where Claude gave no reset: seven days where its words or its kind (`rateLimitType`: seven_day,
 *  seven_day_opus, five_hour, ...) say that it is a weekly or a monthly one, else its 5 hour window. */
function limitWindowMs(entry) {
  const info = isRecord(entry.apiErrorParams) && isRecord(entry.apiErrorParams.rate_limit_info) ? entry.apiErrorParams.rate_limit_info : {}
  const words = contentText(isRecord(entry.message) ? entry.message.content : null)
  return /\b(?:weekly|monthly)\b/i.test(words) || /^(?:seven_day|weekly|monthly)/.test(String(info.rateLimitType)) ? LONG_USAGE_LIMIT_FRESH_MS : USAGE_LIMIT_FRESH_MS
}
/** Until when the usage limit of this transcript entry lasts: its own reset, else as long as such a limit may. The ONE answer to
 *  that, for the limit an agent stands on and for the list of refusals (lib/limit-refusals.mjs). */
export const limitUntilMs = (entry, atMs) => limitResetsAtMs(entry) ?? atMs + limitWindowMs(entry)

/**
 * The reset time Claude Code recorded with a usage limit, in ms: `apiErrorParams.rate_limit_info.resetsAt`,
 * else `quotaLimits.resetsAt` (both Unix seconds). Null for anything that is not a plausible time.
 */
export function limitResetsAtMs(entry) {
  const info = isRecord(entry.apiErrorParams) && isRecord(entry.apiErrorParams.rate_limit_info) ? entry.apiErrorParams.rate_limit_info.resetsAt : undefined
  const quota = isRecord(entry.quotaLimits) ? entry.quotaLimits.resetsAt : undefined
  const seconds = info !== undefined ? info : quota
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0 || seconds >= 1e11) return null
  return Math.round(seconds * 1000)
}

// -- The install ----------------------------------------------------------------------------------

/**
 * The plugin this agent runs on: its config dir, the installed version and when it landed, the
 * marketplace's latest (local files only), and the CURRENT root a restart launches from.
 */
export async function observeInstall({ row, env, home, fs, modules, manifest, pluginRootOverride = null }) {
  const watcherConfig = claudeConfigDir({ env, home })
  const configDir = String(row.recipe?.claudeConfigDir ?? '').trim() || watcherConfig
  const rootHint = String(pluginRootOverride ?? '').trim() || manifest?.pluginRoot || row.recipe?.pluginRoot || null
  const marketplace = rootHint ? isUnderPluginsDir(rootHint, { env, home }) : true
  if (!marketplace) {
    return {
      configDir,
      installMethod: 'clone',
      pluginRoot: rootHint,
      installedVersion: rootHint ? readPluginVersion(rootHint, fs) : null,
      landedAtMs: rootHint ? fs.stat(joinRel(rootHint, 'package.json'))?.mtimeMs ?? null : null,
      publishedVersion: null,
    }
  }
  const record = parseInstalledPluginRecord(fs.readFile(installedPluginsPath(configDir)))
  let publishedVersion = null
  let observedRoot = null
  let observedVersion = null
  try {
    const readFile = (path) => {
      const text = fs.readFile(path)
      if (text == null) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
      return text
    }
    const seen = await modules.observeMarketplaceInstall({ configDir, readFile, exists: fs.exists })
    publishedVersion = seen?.marketplaceLatest?.version ?? null
    observedRoot = seen?.installed?.installPath ?? null
    observedVersion = seen?.installed?.version ?? null
  } catch {
    // the marketplace files are advisory here: no published version, no C6 from them
  }
  return {
    configDir,
    installMethod: 'marketplace',
    pluginRoot: record?.installPath || observedRoot || (configDir === watcherConfig ? rootHint : null),
    installedVersion: record?.version ?? observedVersion ?? null,
    landedAtMs: record?.lastUpdatedMs ?? null,
    publishedVersion,
  }
}

// -- The keep-alive record ------------------------------------------------------------------------

function readKeepAliveFile(home, fs) {
  try {
    const parsed = JSON.parse(fs.readFile(keepAliveStatePath(home)) ?? 'null')
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** This agent's keep-alive record (the sweep's), or null. */
export function readKeepAliveRecord(home, fs, id) {
  const agents = readKeepAliveFile(home, fs).agents
  const record = isRecord(agents) ? agents[id] : null
  return isRecord(record) ? record : null
}

/**
 * Write this agent's record back, every other agent and field as it was. The watcher runs one job
 * or one sweep at a time, so nothing writes this file between the read and the write.
 */
export function writeKeepAliveRecord(home, fs, id, record, now) {
  const doc = readKeepAliveFile(home, fs)
  const agents = isRecord(doc.agents) ? doc.agents : {}
  try {
    fs.writeFile(
      keepAliveStatePath(home),
      `${JSON.stringify({ ...doc, schemaVersion: KEEPALIVE_STATE_SCHEMA_VERSION, updatedAt: new Date(now).toISOString(), enabled: doc.enabled === true, agents: { ...agents, [id]: record } }, null, 2)}\n`,
    )
  } catch {
    // advisory, like the sweep's own write
  }
}

/**
 * The record with one more checkup restart spent (before the act, so a crash still counts it). `restartNotSentAt` beside
 * its stamp: not known to have gone out, until the caller takes it off (lib/watcher-limit.mjs restartedSince).
 * `deafAlone`: for a dead connector, with nobody pressing, so it is one of the Helper's own three as well. The owner's
 * press never uses those up.
 */
export function spendCheckupRestart(prev, now, { deafAlone = false } = {}) {
  const sameTarget = prev?.target === CHECKUP_RESTART_TARGET
  const attempts = sameTarget && Number.isInteger(prev?.attempts) ? prev.attempts : 0
  return advanceAgentRecord(
    { ...(prev ?? {}), ...deafCountOf(prev, deafAlone ? 1 : 0), target: CHECKUP_RESTART_TARGET, attempts: attempts + 1, lastRestartAt: new Date(now).toISOString(), restartNotSentAt: new Date(now).toISOString() },
    { state: 'restarted', reason: 'checkup_restarting' },
    now,
  )
}

// -- The observation --------------------------------------------------------------------------------

/**
 * One observation of the agent for checkupPass, plus what the job needs to act on it.
 * @param {{ row: Record<string, any>, install: Awaited<ReturnType<typeof observeInstall>>, home: string,
 *   env: Record<string, string | undefined>, platform: string, fs: any, exec: any, now: number,
 *   pidAlive: (pid: number) => boolean, uid: number | null, realpath?: (path: string) => string }} params
 */
export async function observeAgentForCheckup({ row, install, home, env, platform, fs, exec, now, pidAlive, uid, realpath, bootedAtMs = null, alone = false, limitHeld = null }) {
  const id = row.assistantId
  const agentState = parseAgentState(fs.readFile(joinDir(row.pluginStateDir, AGENT_STATE_FILE_NAME)), id)
  const fresh = isAgentStateFresh(agentState, { now, pidAlive })
  const daemon = liveAgentDaemon(row, { fs, now, pidAlive })
  const daemonPid = daemon?.pid ?? null
  const sessionId = agentState?.sessionId || row.sessionId || null
  const transcriptPath = sessionId && row.cwd ? transcriptPathFor({ configDir: install.configDir, cwd: row.cwd, sessionId }) : null
  const hookEventAtMs = sessionId ? fs.stat(hookSpoolPathFor({ env, home, sessionId }))?.mtimeMs ?? null : null
  const activityMs = [agentState?.lastActivityAtMs ?? null, hookEventAtMs, transcriptPath ? fs.stat(transcriptPath)?.mtimeMs ?? null : null]

  // The process table: which claude is this agent's, and what runs under it.
  let claudeAlive = null
  let descendants = null
  /** @type {Array<{ pid: number, command: string, startedAtMs: number | null }>} this agent's own claude processes, proven */
  let agentClaudes = []
  // Include cwd-only matches in the restart safety sample, never in the list we may signal.
  const sessionStarts = new Map()
  /** @type {number[]} the start times of every claude tied to the agent, a cwd lookup's too: a start time signals nothing */
  let claudeStarts = []
  // No claude to be seen, and the only doubt is that the session wrote moments ago.
  let onlyRecentWrites = false
  const snap = await listProcesses({ platform, exec, env })
  if (!snap.ok) {
    claudeAlive = fresh ? true : null
  } else {
    const claudes = new Set(claudeCandidates(snap.processes).map((p) => p.pid))
    const pids = new Set()
    // The state's own claudePid and the live daemon's pid are proven only through `known` below, under
    // the start rule: a process started after its record holds a reused pid (another agent's process
    // after a reboot, or within seconds on Windows), never this agent's. Added straight here, either
    // was signalled by a check up and the owner's Restart.
    if (row.keepalive && claudes.has(row.keepalive.claudePid)) pids.add(row.keepalive.claudePid)
    const found = findAgentClaudePids({
      processes: snap.processes,
      sessionIds: [row.sessionId, agentState?.sessionId],
      cwd: row.cwd,
      // The state's claude and the live daemon (its claude is the one above it), each held to the start
      // rule: a process started after its record holds a reused pid, never this agent's.
      known: [
        { pid: agentState?.claudePid, atMs: agentState?.updatedAtMs },
        { pid: daemon?.pid, atMs: daemon?.atMs },
      ],
    })
    for (const pid of found.pids) pids.add(pid)
    let unsure = found.unsure
    // Proven by pin, folder argument, state or daemon: the only ones a restart may ever signal.
    const proven = new Set(pids)
    if (pids.size === 0 && row.cwd) {
      // A claude of ours whose folder only a cwd lookup can tell (a hand-run session).
      const mine = claudeCandidates(snap.processes).filter((p) => uid === null || p.uid == null || p.uid === uid)
      if (mine.length > 0) {
        const lookup = await readProcessCwds({ platform, exec, pids: mine.map((p) => p.pid) })
        for (const pid of findClaudePidsByCwd({ processes: mine, cwds: lookup.cwds, cwd: row.cwd, realpath: realpath ?? defaultRealpath })) pids.add(pid)
        if (pids.size === 0 && mine.some((p) => !lookup.cwds.has(p.pid) && pidAlive(p.pid))) unsure = true
      }
    }
    if (pids.size > 0) {
      claudeAlive = true
      descendants = [...pids].flatMap((pid) => descendantsOf(snap.processes, pid).map((p) => p.command))
      // Never a claude only a cwd lookup ties to the folder: that may be a person's own session there.
      agentClaudes = snap.processes.filter((p) => proven.has(p.pid)).map((p) => ({ pid: p.pid, command: p.command, startedAtMs: p.startedAtMs ?? null }))
      for (const p of snap.processes) if (pids.has(p.pid)) sessionStarts.set(p.pid, p.startedAtMs ?? null)
      claudeStarts = [...sessionStarts.values()].filter((ms) => typeof ms === 'number')
    } else if (daemonPid !== null || unsure) {
      // A live daemon proves a session even when its claude is not visible above it: unknown, never
      // "dead" (the sweep's rule), so no start beside a session this watcher cannot see.
      claudeAlive = null
    } else if (activityMs.some((ms) => typeof ms === 'number' && now - ms < LEGACY_QUIET_WINDOW_MS && ms <= now + 60_000)) {
      // No claude visible but the session wrote moments ago: not provably stopped.
      claudeAlive = null
      onlyRecentWrites = true
    } else {
      claudeAlive = false
      descendants = []
    }
  }

  const tail = parseTranscriptTail(transcriptPath ? readTail(fs, transcriptPath) : null, now, limitHeld)
  const launchStatusPath = joinDir(row.stateDir, LAUNCH_STATUS_FILE_NAME)
  const launchOutcome = parseLaunchStatusOutcome(fs.readFile(launchStatusPath))
  const launchStatusAtMs = launchOutcome ? (fs.stat(launchStatusPath)?.mtimeMs ?? null) : null
  const beaconMs = fs.stat(beaconPathFor(row))?.mtimeMs ?? null
  // deafwatch: when this agent's own claude started (inside the start grace no connector cause is named),
  // and which files its channel starts from are gone from the plugin root.
  const missingPluginFiles = missingChannelFiles({ pluginRoot: install.pluginRoot, fs })

  // C7: what an update left behind.
  let validationPendingSinceMs = null
  try {
    const autoPath = joinDir(row.pluginStateDir, 'auto-update.json')
    const auto = JSON.parse(fs.readFile(autoPath) ?? 'null')
    if (isRecord(auto) && auto.validationPending === true) {
      validationPendingSinceMs = typeof auto.validationBootStartedAt === 'number' ? auto.validationBootStartedAt : fs.stat(autoPath)?.mtimeMs ?? null
    }
  } catch {
    // unreadable: no evidence
  }
  const record = readKeepAliveRecord(home, fs, id)
  let jobDeadlineAtMs = null
  if (record?.reason === 'install_in_progress') jobDeadlineAtMs = (isoMs(record.lastInstallAt) ?? now) + ACT_IN_FLIGHT_DEADLINE_MS
  else if (record?.reason === 'restarting' || record?.reason === 'checkup_restarting') {
    // An update restart in flight carries its own stamp (lastUpdateRestartAt); a recovery's is lastRestartAt.
    const stamps = [isoMs(record.lastRestartAt), isoMs(record.lastUpdateRestartAt)].filter((ms) => typeof ms === 'number')
    jobDeadlineAtMs = (stamps.length > 0 ? Math.max(...stamps) : now) + ACT_IN_FLIGHT_DEADLINE_MS
  }
  const runningVersion = fresh ? agentState?.runningVersion ?? null : null
  const launchStartedMs = isoMs(parseLaunchRecipe(fs.readFile(joinDir(row.stateDir, LAUNCH_RECIPE_FILE_NAME)))?.startedAt)
  const stagedNeverApplied =
    runningVersion !== null &&
    install.installedVersion !== null &&
    compareVersions(runningVersion, install.installedVersion) < 0 &&
    typeof install.landedAtMs === 'number' &&
    launchStartedMs !== null &&
    launchStartedMs > install.landedAtMs

  const sameTarget = record?.target === CHECKUP_RESTART_TARGET
  // The chats its claudes are in now: with a dead connector nobody moves the pin after /clear.
  const chats = claudeAlive === true
    ? agentChatActivity(row, { env, fs, pids: [...sessionStarts.keys()], startedAtMs: claudeStarts.length ? Math.min(...claudeStarts) : null, now })
    : { activityMs: [], sure: true }
  const observation = {
    now,
    assistantId: id,
    claudeAlive,
    daemonAlive: daemonPid !== null,
    descendants,
    agentState,
    stateFresh: fresh,
    activityMs,
    chatActivityMs: chats.activityMs,
    beaconHeartbeatAtMs: beaconMs,
    claudeStartedAtMs: claudeStarts.length ? Math.max(...claudeStarts) : null,
    missingPluginFiles,
    launchStatus: launchOutcome ? { outcome: launchOutcome, atMs: launchStatusAtMs } : null,
    // The starter ended claude on a question of its start and holds it there: those writes were its own.
    heldAtStart: (onlyRecentWrites || claudeAlive === false) && launchOutcome?.startsWith(GATE_HELD_OUTCOME_PREFIX) === true && typeof launchStatusAtMs === 'number' &&
      activityMs.every((ms) => ms === null || ms <= launchStatusAtMs),
    hasSupervisor: row.supervisor !== 'none' || Boolean(row.keepalive),
    hasLaunchRecipe: Boolean(row.recipe && row.cwd),
    messagesDeliveredAtMs: newestMs([tail.ownerDeliveredAtMs, fresh ? agentState?.ownerWaitingSinceMs ?? null : null]),
    transcriptTailComplete: tail.lastRecordComplete,
    lastTranscriptActivityAtMs: tail.lastActivityAtMs,
    progressMs: [tail.lastActivityAtMs, hookEventAtMs],
    stuckScreen: claudeAlive === true && typeof launchOutcome === 'string' && launchOutcome.startsWith('gate-') && !isOwnerAskedOutcome(launchOutcome) ? launchOutcome.slice('gate-'.length) : null,
    runningVersion,
    installedVersion: install.installedVersion,
    publishedVersion: install.publishedVersion,
    // The backend's floor does not ride the job body yet (packet P4): unknown, never assumed.
    belowFloor: false,
    update: { jobDeadlineAtMs, validationPendingSinceMs, drainSinceMs: null, stagedNeverApplied },
    transcriptError: tail.error ? { kind: tail.error.kind, resetAt: tail.error.resetAt } : null,
    lastRestartAtMs: isoMs(record?.lastRestartAt),
    attempts: sameTarget && Number.isInteger(record?.attempts) ? record.attempts : 0,
    // Nobody pressed: the sweep's restarts of the deaf agent count too. The owner's press goes by the check up's own count only.
    deafRestarts: alone ? deafRestartsOf(record) : 0,
  }
  const launcher = { fs, claudeStartedAtMs: observation.claudeStartedAtMs }
  observation.deafBudget = decideDeafBudget({
    now,
    lastRestartAtMs: observation.lastRestartAtMs,
    attempts: Math.max(observation.attempts, observation.deafRestarts),
    pendingKind: 'waiting_idle',
    claudeStartedAtMs: observation.claudeStartedAtMs,
    beaconAtMs: beaconMs,
    failure: agentConnectFailure(row, { fs, now, env }),
    missing: missingPluginFiles,
    bootedAtMs,
    // Nobody pressed: like the sweep, it leaves a deaf agent to a live launcher that starts it again by itself, or
    // that stopped because plugin files are missing, and one whose chats nobody can find after its three. The owner's
    // press is never held by that.
    ...(alone ? { unseen: !chats.sure, launcherDueAtMs: launcherDueFor(row, launcher), launcherStopped: launcherStoppedFor(row, launcher) } : {}),
  })
  return { observation, daemonPid, transcriptPath, record, claudes: agentClaudes, sessionStarts, listed: snap.ok === true }
}

/** The newest real instant of a list, or null. */
function newestMs(list) {
  const stamps = list.filter((ms) => typeof ms === 'number' && Number.isFinite(ms))
  return stamps.length > 0 ? Math.max(...stamps) : null
}

// -- The answer ---------------------------------------------------------------------------------------

/** The backend's cause token for a plan cause (C3 -> daemon_down ...). */
export function causeToken(cause) {
  return CAUSES[cause] ?? 'unknown_cause'
}

/** C6 and C9 are warnings (the agent still runs or comes back by itself); the rest fail. */
const WARN_CAUSES = new Set(['C6', 'C9'])

/**
 * The terminal report's findings: one per finding, with the owner's fix for what the watcher may
 * not fix (the report actions carry its words).
 */
export function wireFindings(findings, actions, assistantId) {
  const target = AGENT_ID_RE.test(String(assistantId)) ? String(assistantId) : undefined
  return findings.slice(0, MAX_CHECKUP_FINDINGS).map((f) => {
    const report = actions.find((a) => a.action === 'report' && a.causes.includes(f.cause) && a.code === f.code)
    const fix = report?.ownerAction?.text
    return {
      cause: causeToken(f.cause),
      ...(target ? { target } : {}),
      status: WARN_CAUSES.has(f.cause) ? 'WARN' : 'FAIL',
      detail: clip(f.evidence || f.code),
      ...(fix ? { fix: clip(fix) } : {}),
    }
  })
}

const HELD_WORDS = {
  turn_in_flight: 'it is in the middle of a turn',
  pending_messages: 'messages are on their way to it',
  pending_permission: 'it is waiting for a permission answer',
  background_job: 'a background job is running under it',
  recent_activity: 'it was active in the last minutes',
  process_tree_unreadable: 'its processes could not be read',
  restart_rate_limited: 'it was restarted less than 30 minutes ago',
  plugin_skipped: 'Claude Code leaves HOAI out for a few minutes after a slow start',
  launcher_retry_due: 'hoai on this computer already starts it again by itself',
  plugin_files_missing: 'HOAI files are missing on this computer, and a restart cannot bring them back',
  attempts_exhausted: 'three restarts did not bring it back',
  blocked_by_login: 'a restart cannot sign it back in',
  blocked_by_usage_limit: 'a restart cannot lift the usage limit',
  blocked_by_account_screen: 'the owner needs to decide whether to share this chat with the new account',
  launch_failed: 'its last start failed and said why',
  needs_first_launch: 'it has never been started on this computer',
  update_not_applied: 'the update it needed did not land',
  pass_deadline: 'the check up ran out of time',
  not_kept_running: "it is not on this computer's keep-alive list, so the Helper did not start it alone",
}

/**
 * Holds the app reads as their own state, kept as a `skipped` step: the owner's open question
 * (Allow or Deny) and restarts used up (Restart once more). Every other hold of a fix the check up
 * found is reported `not_fixed` as "Not fixed yet": a skipped step that names a busy reason reads as
 * "at work", which the app showed as "<name> is running again." while the agent stayed frozen
 * (helperwedge finding 2).
 */
export const HOLDS_KEPT_SKIPPED = Object.freeze(['pending_permission', 'attempts_exhausted', 'update_not_applied'])

/** A held fix, in words: not fixed yet, why, and that nothing was interrupted. */
export function notFixedYetDetail(reason) {
  const words = HELD_WORDS[reason] ?? 'a safety rule held it'
  if (reason === 'not_kept_running') return clip(`Not started (${reason}: ${words}). Press Fix, or keep it running again.`)
  return clip(`Not fixed yet (${reason}: ${words}). Nothing was restarted; the next check up tries again.`)
}

/** Why a restart was held, in words, with the reason token kept for the app and the logs. */
export function heldDetail(reason, state) {
  const words = HELD_WORDS[reason] ?? 'a safety rule held it'
  if (state === 'waiting_idle' && reason !== 'restart_rate_limited') return clip(`It looks busy (${reason}: ${words}); I did not interrupt it.`)
  return clip(`Not restarted (${reason}: ${words}).`)
}

// -- The keep-alive a restart signals ---------------------------------------------------------------

/**
 * The keep-alive as the check up confirmed it (listAgents' verifyKeepaliveMarker): its script's pid and
 * its claude's pid, each with its start time, read with one `ps -o lstart=` per pid (the read
 * lib/claude-stamp.mjs readClaudeStartMs makes; a keep-alive runs on macOS and Linux only). A start that
 * cannot be read is null. Null without a keep-alive. Never throws.
 * @param {{ keepalive: { pid: number, claudePid: number } | null | undefined, platform: string,
 *   execSync: (file: string, args: string[]) => { code: number, stdout: string } }} input
 * @returns {{ pid: number, claudePid: number, startedAtMs: number | null, claudeStartedAtMs: number | null } | null}
 */
export function keepaliveIdentity({ keepalive, platform, execSync }) {
  if (!keepalive) return null
  const startOf = (pid) => readClaudeStartMs({ platform, pid, execSync, win32StartedAtMs: null })
  return { pid: keepalive.pid, claudePid: keepalive.claudePid, startedAtMs: startOf(keepalive.pid), claudeStartedAtMs: startOf(keepalive.claudePid) }
}

/**
 * Is the keep-alive confirmed again right before the SIGTERM the same one the check up confirmed when it
 * began? Its script and its claude, each by pid AND start time, every start read both times. The update
 * steps run in between and may take minutes: a keep-alive that relaunched its claude, a pid another
 * process took, or a start that can no longer be read is changed, and `why` says how (for the log).
 * @param {ReturnType<typeof keepaliveIdentity>} before
 * @param {ReturnType<typeof keepaliveIdentity>} now
 * @returns {{ same: true } | { same: false, why: string }}
 */
export function sameKeepalive(before, now) {
  if (!before) return { same: false, why: 'it was not confirmed when the check up began' }
  if (!now) return { same: false, why: "it is no longer verified as this agent's" }
  if (now.claudePid !== before.claudePid) return { same: false, why: `its claude is pid ${now.claudePid} now, was ${before.claudePid}` }
  if (now.pid !== before.pid) return { same: false, why: `its script is pid ${now.pid} now, was ${before.pid}` }
  const parts = [
    ['claude', now.claudePid, before.claudeStartedAtMs, now.claudeStartedAtMs],
    ['script', now.pid, before.startedAtMs, now.startedAtMs],
  ]
  for (const [what, pid, was, is] of parts) {
    if (typeof was !== 'number' || typeof is !== 'number') return { same: false, why: `the start of its ${what} (pid ${pid}) could not be read` }
    if (was !== is) return { same: false, why: `its ${what} pid ${pid} is another process now (it started at ${new Date(is).toISOString()}, not ${new Date(was).toISOString()})` }
  }
  return { same: true }
}

// -- Ending a session that will not end -----------------------------------------------------------

/** How long a restart's own authority (the launcher, the service, the keepalive script) gets to end the old claude. */
export const SESSION_END_GRACE_MS = 10_000
const SESSION_END_POLL_MS = 1_000

/**
 * Wake the agent's claude before its restart: a stopped process (SIGSTOP, a suspended terminal)
 * keeps every SIGTERM and SIGHUP pending, so the launcher's or the service's stop never lands, the
 * relaunch waits behind it, and the old daemon keeps the pairing. SIGCONT to a running process does
 * nothing. Only the processes observeAgentForCheckup proved are this agent's claude.
 * Windows has no stopped state to leave and no SIGCONT: nothing is sent there.
 * @param {{ claudes: Array<{ pid: number }>, kill: (pid: number, signal: string) => unknown, log?: (line: string) => void, id: string, platform?: string }} p
 */
export function wakeAgentClaudes({ claudes, kill, log = () => {}, id, platform = process.platform }) {
  if (platform === 'win32') return
  for (const { pid } of claudes) {
    try {
      kill(pid, 'SIGCONT')
    } catch (err) {
      log(`restart ${id}: SIGCONT to claude ${pid} failed: ${String(err?.code ?? err?.message ?? err)}`)
    }
  }
}

/**
 * After the restart was handed to the agent's own authority: give it SESSION_END_GRACE_MS to end
 * the old claude, then end what is left with SIGKILL. A survivor is killed only when a fresh
 * listing still shows the SAME process (pid, command line and a start time read both times), never a reused pid,
 * and never anything but the claude the check up proved is this agent's.
 * @param {{ claudes: Array<{ pid: number, command: string, startedAtMs: number | null }>, kill: (pid: number, signal: string) => unknown,
 *   pidAlive: (pid: number) => boolean, sleep: (ms: number) => Promise<void>, now: () => number,
 *   relist: () => Promise<Array<{ pid: number, command: string, startedAtMs?: number | null }> | null>,
 *   graceMs?: number, log?: (line: string) => void, id: string, platform?: string }} p
 * @returns {Promise<{ ended: boolean, killed: number[] }>}
 */
export async function endOldClaudes({ claudes, kill, pidAlive, sleep, now, relist, graceMs = SESSION_END_GRACE_MS, log = () => {}, id, platform = process.platform }) {
  const alive = () => claudes.filter((c) => pidAlive(c.pid))
  const until = now() + graceMs
  while (alive().length > 0 && now() < until) await sleep(SESSION_END_POLL_MS)
  const left = alive()
  if (left.length === 0) return { ended: true, killed: [] }
  const rows = (await relist()) ?? []
  const killed = []
  for (const c of left) {
    const row = rows.find((r) => r.pid === c.pid)
    // Both start times, read and equal: a command line match alone may be a relaunch on the old pid.
    const same = row && row.command === c.command && typeof c.startedAtMs === 'number' && row.startedAtMs === c.startedAtMs
    if (!same) continue
    wakeAgentClaudes({ claudes: [c], kill, log, id, platform })
    try {
      kill(c.pid, 'SIGKILL')
      killed.push(c.pid)
      log(`restart ${id}: claude ${c.pid} did not end in ${Math.round(graceMs / 1000)} s; ended it with SIGKILL`)
    } catch (err) {
      log(`restart ${id}: SIGKILL to claude ${c.pid} failed: ${String(err?.code ?? err?.message ?? err)}`)
    }
  }
  await sleep(SESSION_END_POLL_MS)
  return { ended: alive().length === 0, killed }
}

// -- The owner's Restart (helperwedge item 5, KC msg 1048 220142) --------------------------------------

/**
 * The job op and intent of the owner's Restart. Its OWN op, never a reconcile intent: a watcher older
 * than this one reads an intent it does not know as a full reconcile (update and restart every agent
 * on the computer), while an op it does not know is answered `unknown_op:restart_agent` and touches
 * nothing. The backend sends op and intent both `restart_agent`.
 */
export const OWNER_RESTART_OP = 'restart_agent'
/** Who may ask: the job body's `requestedBy`, which only the backend's owner route sets. */
export const OWNER_RESTART_BY = 'owner'

/** Is this job body the owner's Restart (by op, by the job's op, or by intent)? */
export function isOwnerRestartJob(job, op) {
  return op === OWNER_RESTART_OP || job?.op === OWNER_RESTART_OP || job?.intent === OWNER_RESTART_OP
}

/**
 * Why this Restart may not run, or null. Only the owner's press (the Helper's own loop never sends
 * one), and exactly ONE agent: never the whole computer.
 * @returns {{ ok: true, assistantId: string } | { ok: false, message: string }}
 */
export function ownerRestartTarget(job) {
  if (job?.requestedBy !== OWNER_RESTART_BY) return { ok: false, message: 'restart_needs_owner' }
  const ids = [...new Set((Array.isArray(job?.targets) ? job.targets : []).map((t) => validAssistantId(t?.assistantId ?? t)).filter(Boolean))]
  if (ids.length !== 1) return { ok: false, message: `restart_needs_one_agent:${ids.length}` }
  return { ok: true, assistantId: ids[0] }
}
