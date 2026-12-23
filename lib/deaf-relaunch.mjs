/**
 * When hoai starts a claude again whose channel never came up (bin/hoai-core.mjs superviseClaude).
 *
 * A start can come up deaf for a reason that passes: right after a boot the disk is busy and the
 * plugin is slow to answer, and Claude Code gives up on it. hoai used to start such a claude again
 * once and then leave it for a person. It now goes on, further and further apart, at most an hour
 * apart, until the channel has spoken once; from then on that claude is never touched for this. A plugin
 * that connected and is still coming up is left alone too, for a while, and past the first relaunches so
 * is a session somebody is typing in. Past them too a launch whose plugin files are gone is not started
 * again: no relaunch brings a file back.
 *
 * Pure: a clock and counts in, a decision out. Only the launcher imports it (the Helper has its own
 * looks and its own limits, lib/keepalive-plan.mjs and lib/agent-restart.mjs decideDeafBudget).
 */

import { LEGACY_QUIET_WINDOW_MS } from './keepalive-plan.mjs'

const MIN = 60_000

/**
 * How long Claude Code may wait for a plugin to connect, in a launch hoai makes (MCP_TIMEOUT). Its
 * own default is 30 s, and a first start after a boot took longer than that.
 */
export const CONNECT_LIMIT_MS = 2 * MIN

/**
 * How long after a launch an unattended hoai gives the channel to send its first heartbeat: the
 * connect limit, and 2 minutes for claude to come up and reach the plugin before it (50 s after a
 * boot) and for the first heartbeat after it.
 */
export const HEARTBEAT_WAIT_MS = CONNECT_LIMIT_MS + 2 * MIN

/** The longest that wait gets, whatever the owner set: a timer much longer fires at once instead. */
const MAX_HEARTBEAT_WAIT_MS = 60 * MIN

/** That wait for this environment: an owner's own longer MCP_TIMEOUT is waited out too, up to an hour. */
export function heartbeatWaitMs(env) {
  const limit = Number(env?.MCP_TIMEOUT)
  return Math.min(MAX_HEARTBEAT_WAIT_MS, Math.max(HEARTBEAT_WAIT_MS, Number.isFinite(limit) ? limit + 2 * MIN : 0))
}

/**
 * How long before the end of that wait hoai looks once already, for a start whose own connect has run out
 * of time: Claude Code notes that at once (lib/claude-preseed.mjs), and a claude that ran out never tries
 * again, so waiting the rest of the time only keeps the agent deaf longer. Every agent notes its failure
 * under the same key, so the look waits until this claude's own connect must be over too: up to a minute
 * to reach the plugin, then the limit. Before that, another agent's note could end a connect still running.
 */
export const EARLY_LOOK_MS = 60_000

/**
 * Did this start's connect run out of time? A failure Claude Code noted before this start could have
 * reached the end of its limit is another session's.
 * @param {{ failure: { atMs: number } | null, startedAt: number, waitMs: number }} input
 */
export function connectRanOut({ failure, startedAt, waitMs }) {
  return failure !== null && failure.atMs >= startedAt + waitMs - 2 * MIN
}

/** The wait before each relaunch in a row, from the look that found the launch deaf; the last one repeats for good. */
export const DEAF_RETRY_WAITS_MS = Object.freeze([0, 10 * MIN, 20 * MIN, 40 * MIN, 60 * MIN])

/**
 * How long a plugin that did connect may take to its first heartbeat before its claude counts as deaf
 * after all: it holds the agent's lock from its start, and catches up on what it missed first.
 */
export const STARTING_PLUGIN_MS = 15 * MIN

/**
 * Did this launch's plugin connect, and is it still coming up? Then the launch is left alone.
 * @param {{ lock: { pid?: number, heartbeatAt: number } | null, startedAt: number, now: number }} input
 *   `lock`: the agent's pairing lock (lib/keepalive-plan.mjs parsePairingLock)
 */
export function pluginStillStarting({ lock, startedAt, now }) {
  return lock !== null && lock.heartbeatAt >= startedAt && now - lock.heartbeatAt <= MIN && now - startedAt < STARTING_PLUGIN_MS
}

/** How many relaunches in a row may count for nothing because the launch before them never tried the plugin. */
export const MAX_FREE_RELAUNCHES = 3

/**
 * The counted relaunches made whatever the session is doing, as the Helper's three restarts: a deaf session
 * is reachable by nobody over its channel. Past them a person may be typing in it by hand (its tmux session,
 * a terminal it runs in), and it is not ended under them.
 */
export const UNGUARDED_TRIES = 3

/**
 * How long nobody may have typed in a session before a relaunch past those: the Helper's quiet window for a
 * session whose plugin says nothing about its turns, which a deaf one never can (lib/keepalive-plan.mjs).
 */
export const QUIET_MS = LEGACY_QUIET_WINDOW_MS

/** The files the HOAI channel starts from, plugin relative: the manifest, its launcher and the server. */
const CHANNEL_OWN_FILES = Object.freeze(['.claude-plugin/plugin.json', 'server.ts', 'bin/bgos-launch.mjs'])

/**
 * Those, and every file the manifest starts the channel's own server (`bgos`) with. Not the other servers'
 * (hoai-browser): without them the channel still hears. No path ever leaves the plugin folder.
 */
function channelOwnFiles(manifestText) {
  let server = null
  try {
    server = JSON.parse(manifestText ?? 'null')?.mcpServers?.bgos ?? null
  } catch {
    server = null
  }
  const out = [...CHANNEL_OWN_FILES]
  for (const arg of Array.isArray(server?.args) ? server.args : []) {
    const m = typeof arg === 'string' ? /^\$\{CLAUDE_PLUGIN_ROOT\}[\\/]+(.+)$/.exec(arg) : null
    const rel = m ? m[1].replace(/\\/g, '/') : ''
    if (!rel || rel.split('/').includes('..') || /^[A-Za-z]:|^\//.test(rel) || out.includes(rel)) continue
    out.push(rel)
  }
  return out
}

/**
 * The plugin files the channel needs that are gone (the plugin folder is the one above scriptDir, the bin folder
 * Claude Code starts the channel from), plugin relative (channelOwnFiles). An antivirus that took
 * bin/bgos-launch.mjs away leaves every start deaf. Only a file proven gone is named: one that cannot be looked
 * at is not. Null when nothing can be said: no folder, or a view of it in which even the launcher's own file is gone.
 * @param {{ scriptDir: string | null | undefined, exists: (path: string) => boolean, readFile: (path: string) => string | null }} input
 * @returns {string[] | null}
 */
export function missingPluginFiles({ scriptDir, exists, readFile }) {
  const bin = String(scriptDir ?? '').replace(/[\\/]+$/, '')
  const cut = Math.max(bin.lastIndexOf('/'), bin.lastIndexOf('\\'))
  if (cut <= 0) return null
  const at = (rel) => [bin.slice(0, cut), ...rel.split('/')].join(bin[cut])
  const present = (rel) => {
    try {
      return exists(at(rel)) === true
    } catch {
      return true
    }
  }
  if (!present('bin/hoai-core.mjs')) return null
  let manifest = null
  try {
    manifest = readFile(at('.claude-plugin/plugin.json'))
  } catch {
    manifest = null
  }
  return channelOwnFiles(manifest).filter((rel) => !present(rel))
}

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** One folder whatever its spelling: Windows minds neither the case nor the slash. */
function folderKey(path) {
  const text = String(path ?? '').replace(/[\\/]+$/, '')
  return /^(?:[A-Za-z]:|\\\\)/.test(text) ? text.replace(/\\/g, '/').toLowerCase() : text
}

/**
 * When the session of this launch's claude was last written to, as times for decideDeafRelaunch's activityMs.
 *
 * The pin alone does not answer that: `/clear` and `/resume` move a session to another transcript, only the
 * agent's daemon moves the pin after it, and a deaf session has none. Claude Code itself says which session each
 * claude at a terminal runs, in `<config>/sessions/<pid>.json` ({ sessionId, cwd, startedAt }), and rewrites the
 * id in place at once (measured: /clear with 2.1.353 and 2.1.355, /resume with 2.1.355). This launch's claude is
 * the first in the agent's folder to start after the launch began. A `claude -p` run beside it is not named there, and holds nothing.
 *
 * A Claude Code that names none is older: then every transcript of the folder counts. Another claude in the same
 * folder also holds the relaunch then, which is the safe error.
 * @param {{ cwd: string, pinnedId: string | null, startedAt: number, sessionsDir: string, transcriptsDir: string,
 *   transcriptPath: (sessionId: string) => string, listDir: (dir: string) => string[],
 *   readFile: (path: string) => string | null, mtimeMs: (path: string) => number | null }} input
 * @returns {Array<number | null>}
 */
export function sessionActivityMs({ cwd, pinnedId, startedAt, sessionsDir, transcriptsDir, transcriptPath, listDir, readFile, mtimeMs }) {
  const names = (dir) => {
    try {
      return listDir(dir) ?? []
    } catch {
      return []
    }
  }
  const sep = sessionsDir.includes('\\') ? '\\' : '/'
  let own = null
  for (const name of names(sessionsDir)) {
    if (!/^\d+\.json$/.test(name)) continue
    let one = null
    try {
      one = JSON.parse(readFile(`${sessionsDir}${sep}${name}`) ?? 'null')
    } catch {
      one = null
    }
    if (!SESSION_ID.test(String(one?.sessionId)) || typeof one.startedAt !== 'number' || one.startedAt < startedAt) continue
    if (folderKey(one.cwd) !== folderKey(cwd)) continue
    if (own === null || one.startedAt < own.startedAt) own = one
  }
  const running = own ? [own.sessionId] : names(transcriptsDir).filter((name) => name.endsWith('.jsonl')).map((name) => name.slice(0, -'.jsonl'.length))
  return [...new Set([pinnedId, ...running])].filter(Boolean).map((sessionId) => mtimeMs(transcriptPath(sessionId)))
}

/** How far ahead of this clock a write may seem and still be read as one made now: clocks are off a little. */
const CLOCK_SLACK_MS = 5 * MIN

/**
 * When the session will have been quiet for QUIET_MS, or null when it has been already. A time a little ahead
 * reads as now; one further ahead is no sign of anybody (a clock set back, a file touched): it never holds.
 */
function quietAtMs(activityMs, now) {
  const stamps = (Array.isArray(activityMs) ? activityMs : []).filter((ms) => typeof ms === 'number' && Number.isFinite(ms) && ms <= now + CLOCK_SLACK_MS)
  if (stamps.length === 0) return null
  const newest = Math.min(Math.max(...stamps), now)
  return now - newest >= QUIET_MS ? null : newest + QUIET_MS
}

/**
 * @param {{ now: number, deafAtMs: number, tries: number, free: number, skipped: boolean, budgetFreeAtMs: number | null,
 *   activityMs?: Array<number | null | undefined>, missing?: string[] | null }} input
 *   deafAtMs        the first look that found THIS launch deaf
 *   tries, free     relaunches for this since the channel last spoke: counted ones, and free ones
 *   skipped         this launch never tried the plugin (lib/claude-preseed.mjs launchSkippedConnect)
 *   budgetFreeAtMs  when the hourly budget has room again; null when it has room now
 *   activityMs      when the session was last written to (its transcript); past UNGUARDED_TRIES recent use holds it
 *   missing         the plugin files gone (missingPluginFiles); past UNGUARDED_TRIES any stops the relaunches
 * @returns {{ act: boolean, free: boolean, atMs: number | null, inUse?: true, stopped?: true }} `atMs`: when it is
 *   due; `inUse`: held for a person; `stopped`: none is due until the files are back
 */
export function decideDeafRelaunch({ now, deafAtMs, tries, free, skipped, budgetFreeAtMs, activityMs = [], missing = null }) {
  if (tries >= UNGUARDED_TRIES && Array.isArray(missing) && missing.length > 0) return { act: false, free: false, atMs: null, stopped: true }
  const quietAt = tries >= UNGUARDED_TRIES ? quietAtMs(activityMs, now) : null
  /** @returns {{ act: false, free: false, atMs: number, inUse: true }} */
  const inUse = (atMs) => ({ act: false, free: false, atMs, inUse: true })
  if (skipped && free < MAX_FREE_RELAUNCHES) return quietAt === null ? { act: true, free: true, atMs: now } : inUse(quietAt)
  const wait = DEAF_RETRY_WAITS_MS[Math.min(tries, DEAF_RETRY_WAITS_MS.length - 1)]
  const atMs = Math.max(deafAtMs + wait, budgetFreeAtMs ?? 0)
  if (now < atMs) return { act: false, free: false, atMs }
  return quietAt === null ? { act: true, free: false, atMs } : inUse(quietAt)
}
