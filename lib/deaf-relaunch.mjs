/**
 * When hoai starts a claude again whose channel never came up (bin/hoai-core.mjs superviseClaude).
 *
 * A start can come up deaf for a reason that passes: right after a boot the disk is busy and the
 * plugin is slow to answer, and Claude Code gives up on it. hoai used to start such a claude again
 * once and then leave it for a person. It now goes on, further and further apart, at most an hour
 * apart, until the channel has spoken once; from then on that claude is never touched for this. A plugin
 * that connected and is still coming up is left alone too, for a while.
 *
 * Pure: a clock and counts in, a decision out. Only the launcher imports it (the Helper has its own
 * looks and its own limits, lib/keepalive-plan.mjs and lib/agent-restart.mjs decideDeafBudget).
 */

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
 * @param {{ now: number, deafAtMs: number, tries: number, free: number, skipped: boolean, budgetFreeAtMs: number | null }} input
 *   deafAtMs        the first look that found THIS launch deaf
 *   tries, free     relaunches for this since the channel last spoke: counted ones, and free ones
 *   skipped         this launch never tried the plugin (lib/claude-preseed.mjs launchSkippedConnect)
 *   budgetFreeAtMs  when the hourly budget has room again; null when it has room now
 * @returns {{ act: boolean, free: boolean, atMs: number }} `atMs`: when it is due
 */
export function decideDeafRelaunch({ now, deafAtMs, tries, free, skipped, budgetFreeAtMs }) {
  if (skipped && free < MAX_FREE_RELAUNCHES) return { act: true, free: true, atMs: now }
  const wait = DEAF_RETRY_WAITS_MS[Math.min(tries, DEAF_RETRY_WAITS_MS.length - 1)]
  const atMs = Math.max(deafAtMs + wait, budgetFreeAtMs ?? 0)
  return { act: now >= atMs, free: false, atMs }
}
