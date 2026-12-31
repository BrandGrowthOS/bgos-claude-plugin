/**
 * lib/keepalive-plan.mjs: the PURE decisions of the watcher's keep-alive sweep
 * (design sections 5 and 6, findings 7 to 9, gaps G1, G5, G10). Every rule is a
 * table here, so a reviewer reads the policy in one place and a mutant of any
 * guard turns a named row red:
 *
 *   parseAgentState / isAgentStateFresh   the daemon's published state (design 7), fail closed
 *   isBackgroundJobCommand                Claude Code's Bash and Monitor tool marker (finding 9)
 *   decideSafeMoment                      the design 6 table, exact reasons
 *   decidePendingRestart                  upgrade_pending / update_pending / the legacy time rule
 *   decideSupervise / decideTaskStart     who gets a supervisor, and when a Windows task is started
 *   decideRestartGate / decideInstallGate the rate limits (30 min, 3 attempts, 1 per sweep, 1 h retry)
 *   parseKeepAliveResponse / decideKeepAliveConsent   the backend list and its saved copy, the computer's
 *                                         switch and the owner's Show agent windows (fixed values)
 *   cachedListHold                        what a saved list may still do: start 15 min, restart 1 h
 *   decideCreateLaunch                    a new agent: supervised (on, never set) or a hidden one shot
 *   parseInstalledPluginRecord            the installed version and when it landed
 *   advanceAgentRecord / reportEntry      since, waitingSince after 24 h, pending (update or upgrade), the 120 char bound
 *   decideChannelDeaf / channelFilesOf / channelDeafDetail   a live claude with no live channel (deafwatch)
 *
 * Run: npx tsx --test test/keepalive-plan.test.ts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  AGENT_STATE_FRESH_MS,
  CHANNEL_BEACON_FRESH_MS,
  CHANNEL_CORE_FILES,
  CHANNEL_DEAF_CONFIRM_MS,
  CHANNEL_DEAF_SEEN_GAP_MS,
  CHANNEL_DEAF_TARGET,
  CHANNEL_START_GRACE_MS,
  channelDeafDetail,
  decideDeafConfirmed,
  decideDeafExplained,
  decideWatchedDeaf,
  NOT_CLEARED_HOLD,
  CONSENT_UNKNOWN_HOLD,
  channelFilesOf,
  decideChannelDeaf,
  CREATE_LAUNCH_REASONS,
  KEEPALIVE_SWITCH_STATES,
  KEEPALIVE_AGENT_WINDOWS_MAX,
  INSTALL_RETRY_MS,
  KEEPALIVE_CACHE_MAX_AGE_MS,
  KEEPALIVE_CACHE_START_MAX_AGE_MS,
  KEEPALIVE_CACHE_WINDOWS_MAX_AGE_MS,
  KEEPALIVE_LIST_OLD_HOLD,
  cachedListHold,
  LAUNCHER_STABLE_MS,
  LAUNCH_STATUS_FRESH_MS,
  LEGACY_QUIET_WINDOW_MS,
  PAIRING_LOCK_FRESH_MS,
  MAX_ATTEMPTS_PER_TARGET,
  MAX_TASK_STARTS_PER_EPISODE,
  QUIET_WINDOW_MS,
  RESTART_MIN_INTERVAL_MS,
  STALE_TURN_MS,
  TASK_START_MIN_INTERVAL_MS,
  UPGRADE_TARGET,
  WAITING_ASK_AFTER_MS,
  advanceAgentRecord,
  advanceLauncherEpisode,
  buildKeepAliveCache,
  decideCreateLaunch,
  decideInstallGate,
  decideKeepAliveConsent,
  decideManualSession,
  decidePendingRestart,
  decideRestartBudget,
  decideRestartGate,
  decideSafeMoment,
  decideSupervise,
  decideTaskStart,
  decideTaskStartGate,
  taskStartWait,
  isAgentStateFresh,
  isBackgroundJobCommand,
  isConsentRefusal,
  parseAgentState,
  parseInstalledPluginRecord,
  parseKeepAliveCache,
  parseKeepAliveResponse,
  parseLaunchStatusOutcome,
  parsePairingLock,
  pendingKindOf,
  reportEntry,
  decideHeldFailure,
} from '../lib/keepalive-plan.mjs'

const NOW = Date.parse('2026-10-06T19:00:00.000Z')
const MIN = 60_000

function stateBody(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    schemaVersion: 1,
    assistantId: '123',
    pid: 4242,
    claudePid: 4200,
    runningVersion: '0.62.0',
    pendingRestartVersion: null,
    turnInFlight: false,
    pendingMessages: 0,
    pendingPermissions: 0,
    activeOperations: 0,
    lastActivityAt: '2026-10-06T18:00:00.000Z',
    sessionId: '8c1f0000-0000-4000-8000-000000000001',
    updatedAt: '2026-10-06T18:59:30.000Z',
    turnSignal: 'hooks',
    ...overrides,
  })
}

// -- constants ---------------------------------------------------------------------------

test('the windows and limits are the design numbers', () => {
  assert.equal(AGENT_STATE_FRESH_MS, 120_000)
  assert.equal(QUIET_WINDOW_MS, 10 * MIN)
  assert.equal(LEGACY_QUIET_WINDOW_MS, 30 * MIN)
  assert.equal(RESTART_MIN_INTERVAL_MS, 30 * MIN)
  assert.equal(MAX_ATTEMPTS_PER_TARGET, 3)
  assert.equal(INSTALL_RETRY_MS, 60 * MIN)
  assert.equal(WAITING_ASK_AFTER_MS, 24 * 60 * MIN)
  assert.equal(KEEPALIVE_CACHE_MAX_AGE_MS, 60 * MIN)
  assert.equal(KEEPALIVE_CACHE_START_MAX_AGE_MS, 15 * MIN)
  assert.equal(KEEPALIVE_CACHE_WINDOWS_MAX_AGE_MS, 24 * 60 * MIN)
})

// -- agent-state.json ----------------------------------------------------------------------

test('parseAgentState: the design 7 body parses; times become ms', () => {
  const s = parseAgentState(stateBody(), '123')!
  assert.equal(s.assistantId, '123')
  assert.equal(s.pid, 4242)
  assert.equal(s.claudePid, 4200)
  assert.equal(s.runningVersion, '0.62.0')
  assert.equal(s.pendingRestartVersion, null)
  assert.equal(s.turnInFlight, false)
  assert.equal(s.updatedAtMs, Date.parse('2026-10-06T18:59:30.000Z'))
  assert.equal(s.lastActivityAtMs, Date.parse('2026-10-06T18:00:00.000Z'))
  assert.equal(s.sessionId, '8c1f0000-0000-4000-8000-000000000001')
  // claudePid may be null (the daemon found no claude ancestor); a numeric id is accepted.
  assert.equal(parseAgentState(stateBody({ claudePid: null, assistantId: 123 }), '123')!.claudePid, null)
})

test('parseAgentState: fail closed on every malformed shape (null reads as "no fresh state")', () => {
  const rows: Array<[string, unknown]> = [
    ['not json', '{'],
    ['array', '[]'],
    ['schema 2', stateBody({ schemaVersion: 2 })],
    ['other agent', stateBody({ assistantId: '124' })],
    ['junk id', stateBody({ assistantId: '12a' })],
    ['pid 1', stateBody({ pid: 1 })],
    ['pid string', stateBody({ pid: '4242' })],
    ['claudePid junk', stateBody({ claudePid: 'x' })],
    ['turnInFlight missing', stateBody({ turnInFlight: undefined })],
    ['turnInFlight string', stateBody({ turnInFlight: 'false' })],
    ['negative pendingMessages', stateBody({ pendingMessages: -1 })],
    ['fractional pendingPermissions', stateBody({ pendingPermissions: 0.5 })],
    ['activeOperations missing', stateBody({ activeOperations: undefined })],
    ['threadWork junk', stateBody({ threadWork: 'x' })],
    ['updatedAt junk', stateBody({ updatedAt: 'yesterday' })],
    ['lastActivityAt junk', stateBody({ lastActivityAt: 'soon' })],
  ]
  for (const [name, raw] of rows) {
    assert.equal(parseAgentState(raw as string, '123'), null, name)
  }
  assert.equal(parseAgentState(null, '123'), null)
  assert.equal(parseAgentState('', '123'), null)
})

test('isAgentStateFresh: written in the last 120 s AND the writing pid alive', () => {
  const s = parseAgentState(stateBody(), '123')!
  const alive = (pid: number) => pid === 4242
  assert.equal(isAgentStateFresh(s, { now: NOW, pidAlive: alive }), true)
  assert.equal(isAgentStateFresh(s, { now: NOW + 91_000, pidAlive: alive }), false, '121 s old')
  assert.equal(isAgentStateFresh(s, { now: NOW, pidAlive: () => false }), false, 'pid dead')
  assert.equal(isAgentStateFresh(s, { now: NOW - 300_000, pidAlive: alive }), false, 'written in the future')
  assert.equal(isAgentStateFresh(null, { now: NOW, pidAlive: alive }), false)
})

test('parsePairingLock: the daemon pairing lock record (mirror of lib/pairing-lock.ts parseLockRecord), junk is null', async () => {
  const daemon = await import('../lib/pairing-lock.ts')
  const bodies = [
    JSON.stringify({ pid: 4912, heartbeatAt: NOW, bootedAt: NOW - 1000 }),
    JSON.stringify({ pid: 4912, heartbeatAt: NOW }),
    JSON.stringify({ pid: 4912, heartbeatAt: NOW, bootedAt: 'x' }),
    JSON.stringify({ pid: 0, heartbeatAt: NOW }),
    JSON.stringify({ pid: 4912 }),
    JSON.stringify({ pid: 'x', heartbeatAt: NOW }),
    JSON.stringify({ pid: 4912, heartbeatAt: -1 }),
    '[]',
    'garbage',
  ]
  for (const body of bodies) {
    const theirs = daemon.parseLockRecord(body)
    assert.deepEqual(parsePairingLock(body), theirs, body)
  }
  assert.equal(parsePairingLock(null), null)
  assert.equal(PAIRING_LOCK_FRESH_MS, 60_000)
})

// -- the background job marker (finding 9) -----------------------------------------------------

test('isBackgroundJobCommand: shell-snapshots/snapshot- in either slash style; MCP servers and claude itself are not jobs', () => {
  const yes = [
    "/bin/zsh -c source /Users/user/.claude/shell-snapshots/snapshot-zsh-1759777000-abc.sh && eval 'tail -f log'",
    '/bin/bash -c source /home/user/.claude/shell-snapshots/snapshot-bash-1.sh && python monitor.py',
    'C:\\Program Files\\Git\\bin\\bash.exe -c source C:\\Users\\user\\.claude\\shell-snapshots\\snapshot-bash-1.sh',
  ]
  const no = [
    'node /home/user/.claude/plugins/cache/hoai/hoai/0.62.0/server.ts',
    'claude --dangerously-skip-permissions',
    'bun run server.ts',
    '/bin/zsh -c ls shell-snapshots',
    '',
  ]
  for (const cmd of yes) assert.equal(isBackgroundJobCommand(cmd), true, cmd)
  for (const cmd of no) assert.equal(isBackgroundJobCommand(cmd), false, cmd)
  assert.equal(isBackgroundJobCommand(null as any), false)
})

// -- the safe moment (design 6 table) -------------------------------------------------------------

test('decideSafeMoment: the design 6 table, exact reasons', () => {
  const fresh = parseAgentState(stateBody(), '123')!
  const base = { running: true, stateFresh: true, state: fresh, descendants: [] as string[] | null, activityMs: [NOW - 60 * MIN], now: NOW }
  const job = '/bin/zsh -c source /h/.claude/shell-snapshots/snapshot-zsh-1.sh && tail -f x'
  const rows: Array<[string, Record<string, unknown>, boolean, string]> = [
    ['not running is always safe, even mid nothing', { running: false, state: null, stateFresh: false, descendants: null }, true, 'not_running'],
    ['idle, fresh state, quiet 60 min', {}, true, 'idle'],
    ['turn in flight', { state: { ...fresh, turnInFlight: true } }, false, 'turn_in_flight'],
    ['a reply is owed', { state: { ...fresh, pendingMessages: 2 } }, false, 'pending_messages'],
    ['a permission is pending', { state: { ...fresh, pendingPermissions: 1 } }, false, 'pending_permission'],
    ['a thread turn is not a recovery restart\'s business: the sweep reads it, this does not', { state: { ...fresh, threadWork: 1 } }, true, 'idle'],
    ['a delivery is running', { state: { ...fresh, activeOperations: 1 } }, false, 'pending_messages'],
    ['a background job descendant', { descendants: ['node /x/server.ts', job] }, false, 'background_job'],
    ['the process tree could not be read', { descendants: null }, false, 'process_tree_unreadable'],
    ['running unknown', { running: null, state: null, stateFresh: false }, false, 'process_tree_unreadable'],
    ['activity 9 min ago with fresh state', { activityMs: [NOW - 9 * MIN] }, false, 'recent_activity'],
    ['activity 11 min ago with fresh state', { activityMs: [null, NOW - 11 * MIN] }, true, 'idle'],
    ['legacy daemon: 11 min is NOT quiet enough', { state: null, stateFresh: false, activityMs: [NOW - 11 * MIN] }, false, 'recent_activity'],
    ['legacy daemon: 29 min still not', { state: null, stateFresh: false, activityMs: [NOW - 29 * MIN] }, false, 'recent_activity'],
    ['legacy daemon: 31 min quiet is safe', { state: null, stateFresh: false, activityMs: [NOW - 31 * MIN] }, true, 'idle'],
    ['the newest source wins', { activityMs: [NOW - 60 * MIN, NOW - 2 * MIN, undefined] }, false, 'recent_activity'],
    ['no activity evidence at all', { activityMs: [] }, true, 'idle'],
    ['a stale state is not consulted for turn flags', { stateFresh: false, state: { ...fresh, turnInFlight: true }, activityMs: [NOW - 31 * MIN] }, true, 'idle'],
  ]
  for (const [name, patch, safe, reason] of rows) {
    const out = decideSafeMoment({ ...base, ...patch } as any)
    assert.deepEqual(out, { safe, reason }, name)
  }
})

test('decideSafeMoment: turnInFlight counts only when the daemon has the hook turn signal; without it the turn is UNKNOWN and the legacy 30 min rule applies (plugin-daemon F1 contract)', () => {
  assert.equal(parseAgentState(stateBody(), '123')!.turnSignal, 'hooks')
  assert.equal(parseAgentState(stateBody({ turnSignal: 'none' }), '123')!.turnSignal, 'none')
  assert.equal(parseAgentState(stateBody({ turnSignal: undefined }), '123')!.turnSignal, 'none', 'a daemon from before the field')
  assert.equal(parseAgentState(stateBody({ turnSignal: 'HOOKS' }), '123')!.turnSignal, 'none', 'only the exact word')
  const rows: Array<[string, Record<string, unknown>, number, boolean, string]> = [
    ['hooks: 11 min quiet is idle', {}, 11, true, 'idle'],
    ['no hook signal: 11 min is NOT quiet enough', { turnSignal: 'none' }, 11, false, 'recent_activity'],
    ['no hook signal: 29 min still not', { turnSignal: 'none' }, 29, false, 'recent_activity'],
    ['no hook signal: 31 min quiet is safe', { turnSignal: 'none' }, 31, true, 'idle'],
    ['a daemon from before the field: the legacy window', { turnSignal: undefined }, 11, false, 'recent_activity'],
  ]
  for (const [name, patch, quietMin, safe, reason] of rows) {
    const state = parseAgentState(stateBody(patch), '123')!
    const out = decideSafeMoment({ running: true, stateFresh: true, state, descendants: [], activityMs: [NOW - quietMin * MIN], now: NOW } as any)
    assert.deepEqual(out, { safe, reason }, name)
  }
  // The job scan still runs without the signal.
  const none = parseAgentState(stateBody({ turnSignal: 'none' }), '123')!
  const job = '/bin/zsh -c source /h/.claude/shell-snapshots/snapshot-zsh-1.sh && tail -f x'
  assert.deepEqual(decideSafeMoment({ running: true, stateFresh: true, state: none, descendants: [job], activityMs: [NOW - 60 * MIN], now: NOW } as any), { safe: false, reason: 'background_job' })
})

test('decideSafeMoment: a turn flag with NO activity for 2 h and no background job is stale (an interrupted turn never gets its Stop); anything less is still a turn', () => {
  assert.equal(STALE_TURN_MS, 2 * 60 * MIN)
  const turn = parseAgentState(stateBody({ turnInFlight: true }), '123')!
  const base = { running: true, stateFresh: true, state: turn, descendants: [] as string[] | null, activityMs: [NOW - 121 * MIN], now: NOW }
  const job = '/bin/zsh -c source /h/.claude/shell-snapshots/snapshot-zsh-1.sh && tail -f x'
  const rows: Array<[string, Record<string, unknown>, boolean, string]> = [
    ['quiet 121 min, no job: stale, the normal restart path', {}, true, 'stale_turn'],
    ['quiet exactly 2 h: stale', { activityMs: [NOW - 120 * MIN] }, true, 'stale_turn'],
    ['every source quiet 3 h: stale', { activityMs: [NOW - 180 * MIN, null, NOW - 200 * MIN] }, true, 'stale_turn'],
    ['activity 119 min ago: a live turn', { activityMs: [NOW - 119 * MIN] }, false, 'turn_in_flight'],
    ['one newer source vetoes it', { activityMs: [NOW - 180 * MIN, NOW - 30 * MIN] }, false, 'turn_in_flight'],
    ['a background job under claude: still the turn', { descendants: ['node /x/server.ts', job] }, false, 'turn_in_flight'],
    ['a process tree that could not be read cannot prove no job', { descendants: null }, false, 'turn_in_flight'],
    ['no activity evidence at all cannot prove quiet', { activityMs: [] }, false, 'turn_in_flight'],
    ['a stamp in the future (clock skew) is not quiet', { activityMs: [NOW + 5 * MIN] }, false, 'turn_in_flight'],
    ['a stale turn hides no owed reply', { state: { ...turn, pendingMessages: 1 } }, false, 'pending_messages'],
    ['a stale turn hides no pending permission', { state: { ...turn, pendingPermissions: 1 } }, false, 'pending_permission'],
    ['a stale turn hides no running delivery', { state: { ...turn, activeOperations: 1 } }, false, 'pending_messages'],
  ]
  for (const [name, patch, safe, reason] of rows) {
    assert.deepEqual(decideSafeMoment({ ...base, ...patch } as any), { safe, reason }, name)
  }
})

test('decideSafeMoment: the turn flags outrank the process tree (the more specific reason is reported)', () => {
  const fresh = parseAgentState(stateBody({ turnInFlight: true }), '123')!
  const out = decideSafeMoment({ running: true, stateFresh: true, state: fresh, descendants: null, activityMs: [], now: NOW } as any)
  assert.deepEqual(out, { safe: false, reason: 'turn_in_flight' })
})

// -- pending restart ---------------------------------------------------------------------------------

test('decidePendingRestart: upgrade, update, the legacy time rule, and nothing', () => {
  const base = {
    canonical: true,
    generation: 2,
    stateFresh: true,
    runningVersion: '0.62.0',
    pendingRestartVersion: null,
    installedVersion: '0.62.0',
    claudeStartedAtMs: null,
    installLandedAtMs: null,
  }
  const rows: Array<[string, Record<string, unknown>, unknown]> = [
    ['current supervisor, current version', {}, null],
    ['canonical generation 1 supervisor', { generation: 1 }, { kind: 'upgrade_pending', target: 'supervisor-generation-2', reason: 'supervisor_generation_1' }],
    ['generation 1 but NOT canonical (bespoke) is never upgraded', { canonical: false, generation: 1 }, null],
    ['the upgrade outranks a version gap', { generation: 1, runningVersion: '0.61.0' }, { kind: 'upgrade_pending', target: 'supervisor-generation-2', reason: 'supervisor_generation_1' }],
    ['the daemon says the installed version differs', { runningVersion: '0.61.4', pendingRestartVersion: '0.62.0' }, { kind: 'update_pending', target: '0.62.0', reason: 'running_differs_from_installed' }],
    ['a rollback (installed older) also differs', { runningVersion: '0.62.1', pendingRestartVersion: '0.62.0' }, { kind: 'update_pending', target: '0.62.0', reason: 'running_differs_from_installed' }],
    ['installed unknown to the watcher: the daemon\'s version is the target', { installedVersion: null, pendingRestartVersion: '0.62.1' }, { kind: 'update_pending', target: '0.62.1', reason: 'running_differs_from_installed' }],
    ['running unknown, nothing pending', { runningVersion: null }, null],
    ['running unknown, the daemon still names its pending version', { runningVersion: null, pendingRestartVersion: '0.62.1' }, { kind: 'update_pending', target: '0.62.1', reason: 'running_differs_from_installed' }],
    ['legacy: claude started before the install landed', { stateFresh: false, runningVersion: null, claudeStartedAtMs: NOW - 60 * MIN, installLandedAtMs: NOW - 30 * MIN }, { kind: 'update_pending', target: '0.62.0', reason: 'started_before_install' }],
    ['legacy: claude started after the install landed', { stateFresh: false, runningVersion: null, claudeStartedAtMs: NOW - 10 * MIN, installLandedAtMs: NOW - 30 * MIN }, null],
    ['legacy: no claude found', { stateFresh: false, claudeStartedAtMs: null, installLandedAtMs: NOW - 30 * MIN }, null],
    ['legacy: landing time unknown', { stateFresh: false, claudeStartedAtMs: NOW - 60 * MIN, installLandedAtMs: null }, null],
    ['legacy with no installed version names the landing instant', { stateFresh: false, installedVersion: null, claudeStartedAtMs: NOW - 60 * MIN, installLandedAtMs: NOW - 30 * MIN }, { kind: 'update_pending', target: `landed:${NOW - 30 * MIN}`, reason: 'started_before_install' }],
    ['a fresh state is never judged by time', { claudeStartedAtMs: NOW - 60 * MIN, installLandedAtMs: NOW - 30 * MIN }, null],
    // Stale or missing state: the daemon cannot answer, so the watcher's own installed version is the fallback.
    ['legacy: the watcher\'s installed version is the target even when a stale state named another', { stateFresh: false, runningVersion: null, pendingRestartVersion: '0.61.9', claudeStartedAtMs: NOW - 60 * MIN, installLandedAtMs: NOW - 30 * MIN }, { kind: 'update_pending', target: '0.62.0', reason: 'started_before_install' }],
  ]
  for (const [name, patch, expected] of rows) {
    assert.deepEqual(decidePendingRestart({ ...base, ...patch } as any), expected, name)
  }
})

test('decidePendingRestart (review daemon F7): with a FRESH state the daemon is the answer; the watcher\'s installed version (maybe another config dir) never overrides it', () => {
  const base = {
    canonical: true,
    generation: 2,
    stateFresh: true,
    runningVersion: '0.62.0',
    pendingRestartVersion: null,
    installedVersion: '0.62.1',
    claudeStartedAtMs: null,
    installLandedAtMs: null,
  }
  const rows: Array<[string, Record<string, unknown>, unknown]> = [
    ['the daemon says nothing is pending: believed, though the watcher reads 0.62.1 installed', {}, null],
    ['the daemon\'s pending version is the target, never the watcher\'s reading', { pendingRestartVersion: '0.62.2' }, { kind: 'update_pending', target: '0.62.2', reason: 'running_differs_from_installed' }],
    ['a pending version equal to the running one is nothing to restart onto', { runningVersion: '0.62.2', pendingRestartVersion: '0.62.2' }, null],
  ]
  for (const [name, patch, expected] of rows) {
    assert.deepEqual(decidePendingRestart({ ...base, ...patch } as any), expected, name)
  }
})

// -- a hand-run session the canonical supervisor waits behind (decision D4) -------------------------------

test('parseLaunchStatusOutcome: the outcome word of the one-line launch-status (run.sh and hoai-core spell it alike)', () => {
  const rows: Array<[string, unknown, string | null]> = [
    ['run.sh singleton wait', '2026-10-06 19:00:00 outcome=waiting-for-incumbent pids=5912 6001 \n', 'waiting-for-incumbent'],
    ['hoai-core with fields', '2026-10-06 19:00:00 outcome=starting compact=on', 'starting'],
    ['a quoted field', '2026-10-06 19:00:00 outcome=plugin-root-missing topology=marketplace root="none"', 'plugin-root-missing'],
    // gatefix1: the gate outcomes carry the gate after a colon. The old word pattern stopped at the
    // colon and read NO outcome, so a supervisor stuck on a startup screen was never reported failed.
    ['a gate outcome names its gate', '2026-12-10 19:09:08 outcome=gate-unreadable:channels why=gate-unrecognised answered=[] screen="2. Exit"', 'gate-unreadable:channels'],
    ['a held supervisor', '2026-12-10 19:12:08 outcome=gate-held:channels why=no-live-marker tries=3', 'gate-held:channels'],
    ['only the first line counts', 'junk\n2026-10-06 19:00:00 outcome=waiting-for-incumbent', null],
    ['no outcome', '2026-10-06 19:00:00 starting', null],
    ['an outcome inside another key is not one', '2026-10-06 19:00:00 lastoutcome=waiting-for-incumbent', null],
    ['empty', '', null],
    ['absent', null, null],
  ]
  for (const [name, raw, expected] of rows) {
    assert.equal(parseLaunchStatusOutcome(raw as any), expected, name)
  }
})

test('decideManualSession: a canonical supervisor FRESHLY waiting behind a claude no launcher of ours relaunches', () => {
  assert.equal(LAUNCH_STATUS_FRESH_MS, 120_000)
  const base = { canonical: true, launcherLive: false, keepaliveVerified: false, statusOutcome: 'waiting-for-incumbent', statusAgeMs: 5_000 }
  const rows: Array<[string, Record<string, unknown>, boolean]> = [
    ['run.sh waits behind a plain hand-run claude', {}, true],
    ['written 120 s ago is still the wait', { statusAgeMs: 120_000 }, true],
    ['121 s old: run.sh is not waiting any more', { statusAgeMs: 121_000 }, false],
    ['a status from the future by more than the window is not fresh', { statusAgeMs: -121_000 }, false],
    ['no status file', { statusOutcome: null, statusAgeMs: null }, false],
    ['run.sh is running the agent itself', { statusOutcome: 'starting' }, false],
    ['a live hoai launcher: its marker restarts claude in place', { launcherLive: true }, false],
    ['a verified keepalive: its loop relaunches claude', { keepaliveVerified: true }, false],
    ['not the canonical supervisor (only run.sh writes this wait)', { canonical: false }, false],
  ]
  for (const [name, patch, expected] of rows) {
    assert.equal(decideManualSession({ ...base, ...patch } as any), expected, name)
  }
})

// -- supervise ---------------------------------------------------------------------------------------

test('decideSupervise: none or a hand-run launcher + known cwd + cleared installs; no cwd needs a first launch; never over a service or a keepalive', () => {
  const base = { cleared: true, supervisor: 'none', serviceVia: null, keepaliveVerified: false, cwd: '/h/hoai-agents/agent-a' }
  const rows: Array<[string, Record<string, unknown>, unknown]> = [
    ['none + cwd + cleared', {}, { action: 'install', state: 'installing', reason: null }],
    ['none + no cwd', { cwd: null }, { action: 'none', state: 'needs_first_launch', reason: 'no_known_folder' }],
    ['not cleared by the backend (G3)', { cleared: false }, { action: 'none', state: null, reason: 'not_cleared' }],
    ['canonical service', { supervisor: 'service', serviceVia: 'canonical-file' }, { action: 'none', state: 'supervised', reason: 'canonical' }],
    ['bespoke discovered service (G11)', { supervisor: 'service', serviceVia: 'working-directory' }, { action: 'none', state: 'supervised', reason: 'bespoke' }],
    ['a verified keepalive.json with no visible job', { keepaliveVerified: true }, { action: 'none', state: 'supervised', reason: 'keepalive' }],
    ['a keepalive.json whose script is alive, its claude between two relaunches (G11)', { keepaliveDeclared: true }, { action: 'none', state: 'supervised', reason: 'keepalive' }],
    // A hoai started by hand relaunches claude on request, but nothing brings it back after a
    // reboot or a closed terminal: it is not a supervisor in the sense of design 5 step 1. Measured
    // in the M6 end to end run: the sweep said 'supervised (launcher)' and installed nothing.
    ['a live hoai launcher started by hand still gets a service (it does not survive a reboot)', { supervisor: 'launcher-live' }, { action: 'install', state: 'installing', reason: null }],
    ['a live hoai launcher with no known folder needs a first launch it has had: the folder is the anchor', { supervisor: 'launcher-live', cwd: null }, { action: 'none', state: 'needs_first_launch', reason: 'no_known_folder' }],
  ]
  for (const [name, patch, expected] of rows) {
    assert.deepEqual(decideSupervise({ ...base, ...patch } as any), expected, name)
  }
})

test('decideTaskStart: a Windows agent task is started only when its launcher is dead and the agent is surely not running', () => {
  const base = { platform: 'win32', canonicalTask: true, launcherLive: false, running: false, recentActivity: false }
  assert.equal(decideTaskStart(base), true)
  assert.equal(decideTaskStart({ ...base, platform: 'linux' }), false, 'posix supervisors restart by themselves')
  assert.equal(decideTaskStart({ ...base, canonicalTask: false }), false)
  assert.equal(decideTaskStart({ ...base, launcherLive: true }), false, 'the launcher is alive')
  assert.equal(decideTaskStart({ ...base, running: true }), false, 'running by hand: never a second session')
  assert.equal(decideTaskStart({ ...base, running: null }), false, 'unknown is not "not running"')
  assert.equal(decideTaskStart({ ...base, recentActivity: true }), false, 'recent activity may be a session we cannot see')
})

// Board row 69337efa: agent 1078 on windows-pc-b. Its claude was killed, its plain
// hoai launcher exited with it, and nothing started the task for 30 minutes:
// the agent's OWN last writes (state, transcript) were the recent activity that
// was read as "maybe a session this watcher cannot see". On win32 the process
// table can answer that (findAgentClaudePids), so only a table that cannot be
// read keeps the quiet window.
test('board row 69337efa: decideTaskStart: a table that rules out a session of the agent starts it now; one that lists it never; an unreadable one keeps the 30 min quiet window', () => {
  const crash = { platform: 'win32', canonicalTask: true, launcherLive: false, running: false, recentActivity: true }
  assert.equal(decideTaskStart({ ...crash, sessionSeen: false }), true, 'the crash: its own last writes are not a session')
  assert.equal(decideTaskStart({ ...crash, sessionSeen: true }), false, 'a claude of the agent is listed')
  assert.equal(decideTaskStart({ ...crash, sessionSeen: true, recentActivity: false }), false, 'quiet or not, never a second session on its pin')
  assert.equal(decideTaskStart({ ...crash, sessionSeen: null }), false, 'unreadable table: the quiet window holds')
  assert.equal(decideTaskStart({ ...crash, sessionSeen: null, recentActivity: false }), true, 'unreadable table, quiet 30 min: as before')
  assert.equal(decideTaskStart({ ...crash, sessionSeen: false, running: true }), false, 'a live daemon (fresh state, held lock) outranks the table')
  assert.equal(decideTaskStart({ ...crash, sessionSeen: false, running: null }), false)
  assert.equal(decideTaskStart({ ...crash, sessionSeen: false, launcherLive: true }), false)
  assert.equal(decideTaskStart({ ...crash, sessionSeen: false, canonicalTask: false }), false)
  assert.equal(decideTaskStart({ ...crash, sessionSeen: false, platform: 'linux' }), false)
})

test('board row 69337efa: taskStartWait: a start that waits says why, and when it can run (restartAtMs), never supervised', () => {
  const at = (patch: Record<string, unknown>) => taskStartWait({ running: false, sessionSeen: null, activityMs: [], now: NOW, ...patch } as any)
  const session = { state: 'waiting_idle', reason: 'session_without_launcher', restartAtMs: null }
  assert.deepEqual(at({ running: true }), session, 'a live daemon: when that session ends, a time nobody knows')
  assert.deepEqual(at({ sessionSeen: true, activityMs: [NOW - 60 * MIN] }), session, 'a listed claude of the agent')
  assert.deepEqual(at({ running: null }), session, 'unknown is not "not running"')
  assert.deepEqual(at({ activityMs: [NOW - 1 * MIN, null, NOW - 5 * MIN, Number.NaN] }), { state: 'waiting_idle', reason: 'quiet_window', restartAtMs: NOW - 1 * MIN + LEGACY_QUIET_WINDOW_MS }, 'unreadable table: 30 min after the newest stamp')
  assert.deepEqual(at({ activityMs: [NOW + 10 * MIN] }), { state: 'waiting_idle', reason: 'quiet_window', restartAtMs: NOW + 40 * MIN }, 'a stamp in the future (clock skew) still waits its window')
  assert.equal(at({ activityMs: [NOW - 30 * MIN] }), null, 'quiet 30 min: nothing to wait for')
  assert.equal(at({ activityMs: [] }), null)
  assert.equal(at({ sessionSeen: false, activityMs: [NOW - 1 * MIN] }), null, 'a table that rules the session out: no quiet window')
})

test('decideTaskStartGate: the restart limits for a dead launcher (1 start per 30 min, 3 per death episode, then failed task_start_failed)', () => {
  assert.equal(TASK_START_MIN_INTERVAL_MS, 30 * MIN)
  assert.equal(MAX_TASK_STARTS_PER_EPISODE, 3)
  const base = { now: NOW, lastTaskStartAtMs: null, taskStarts: 0 }
  const rows: Array<[string, Record<string, unknown>, unknown]> = [
    ['first start of an episode', {}, { allowed: true, state: 'supervised', reason: null }],
    ['third start still allowed', { taskStarts: 2, lastTaskStartAtMs: NOW - 31 * MIN }, { allowed: true, state: 'supervised', reason: null }],
    ['three starts spent: visible, never a fourth', { taskStarts: 3, lastTaskStartAtMs: NOW - 120 * MIN }, { allowed: false, state: 'failed', reason: 'task_start_failed' }],
    ['spent outranks the interval', { taskStarts: 3, lastTaskStartAtMs: NOW - 1 * MIN }, { allowed: false, state: 'failed', reason: 'task_start_failed' }],
    ['started 29 min ago: a wait, with when', { taskStarts: 1, lastTaskStartAtMs: NOW - 29 * MIN }, { allowed: false, state: 'waiting_idle', reason: 'task_start_rate_limited', restartAtMs: NOW + 1 * MIN }],
    ['started 31 min ago', { taskStarts: 1, lastTaskStartAtMs: NOW - 31 * MIN }, { allowed: true, state: 'supervised', reason: null }],
    ['the interval holds across an episode reset', { taskStarts: 0, lastTaskStartAtMs: NOW - 11 * MIN }, { allowed: false, state: 'waiting_idle', reason: 'task_start_rate_limited', restartAtMs: NOW + 19 * MIN }],
    // A task start IS this platform's restart, so it shares the fleet's one per sweep (design 5).
    ['another agent restarted or started this sweep', { restartsThisSweep: 1 }, { allowed: false, state: 'waiting_idle', reason: 'one_restart_per_sweep', restartAtMs: null }],
    ['its own limits first', { restartsThisSweep: 1, taskStarts: 1, lastTaskStartAtMs: NOW - 29 * MIN }, { allowed: false, state: 'waiting_idle', reason: 'task_start_rate_limited', restartAtMs: NOW + 1 * MIN }],
    ['spent outranks the sweep', { restartsThisSweep: 1, taskStarts: 3 }, { allowed: false, state: 'failed', reason: 'task_start_failed' }],
  ]
  for (const [name, patch, expected] of rows) {
    assert.deepEqual(decideTaskStartGate({ ...base, ...patch } as any), expected, name)
  }
})

test('advanceLauncherEpisode: a death episode ends only once the launcher has stayed alive 10 minutes', () => {
  assert.equal(LAUNCHER_STABLE_MS, 10 * MIN)
  const at = (ms: number) => new Date(ms).toISOString()
  const rows: Array<[string, Record<string, unknown> | null, boolean, unknown]> = [
    ['no history, launcher dead', null, false, { taskStarts: 0, launcherAliveSince: null }],
    ['dead: the count holds, the alive clock stops', { taskStarts: 2, launcherAliveSince: at(NOW - 30 * MIN) }, false, { taskStarts: 2, launcherAliveSince: null }],
    ['first seen alive: the clock starts, the count holds', { taskStarts: 2, launcherAliveSince: null }, true, { taskStarts: 2, launcherAliveSince: at(NOW) }],
    ['alive 9 min: still the same episode', { taskStarts: 3, launcherAliveSince: at(NOW - 9 * MIN) }, true, { taskStarts: 3, launcherAliveSince: at(NOW - 9 * MIN) }],
    ['alive 10 min: the episode is over', { taskStarts: 3, launcherAliveSince: at(NOW - 10 * MIN) }, true, { taskStarts: 0, launcherAliveSince: at(NOW - 10 * MIN) }],
    ['junk bookkeeping reads as none', { taskStarts: -1, launcherAliveSince: 'soon' }, true, { taskStarts: 0, launcherAliveSince: at(NOW) }],
  ]
  for (const [name, prev, launcherLive, expected] of rows) {
    assert.deepEqual(advanceLauncherEpisode(prev, { launcherLive, now: NOW }), expected, name)
  }
})

// -- rate limits ---------------------------------------------------------------------------------------

test('decideRestartGate: 3 attempts per target then failed, 1 restart per sweep, 1 per agent per 30 min', () => {
  const base = { now: NOW, lastRestartAtMs: null, attempts: 0, restartsThisSweep: 0, pendingKind: 'update_pending' }
  const rows: Array<[string, Record<string, unknown>, unknown]> = [
    ['first attempt', {}, { allowed: true, state: 'update_pending', reason: null }],
    ['third attempt still allowed', { attempts: 2 }, { allowed: true, state: 'update_pending', reason: null }],
    ['three attempts spent', { attempts: 3 }, { allowed: false, state: 'failed', reason: 'attempts_exhausted' }],
    ['another agent restarted this sweep', { restartsThisSweep: 1 }, { allowed: false, state: 'update_pending', reason: 'one_restart_per_sweep' }],
    ['restarted 29 min ago', { lastRestartAtMs: NOW - 29 * MIN }, { allowed: false, state: 'update_pending', reason: 'restart_rate_limited' }],
    ['restarted 31 min ago', { lastRestartAtMs: NOW - 31 * MIN }, { allowed: true, state: 'update_pending', reason: null }],
    ['an upgrade keeps its own state name', { pendingKind: 'upgrade_pending', restartsThisSweep: 1 }, { allowed: false, state: 'upgrade_pending', reason: 'one_restart_per_sweep' }],
  ]
  for (const [name, patch, expected] of rows) {
    assert.deepEqual(decideRestartGate({ ...base, ...patch } as any), expected, name)
  }
})

test("decideRestartBudget: the agent's OWN limits (3 attempts per target, 1 per 30 min), judged whatever the agent is doing", () => {
  const base = { now: NOW, lastRestartAtMs: null, attempts: 0, pendingKind: 'update_pending' }
  const rows: Array<[string, Record<string, unknown>, unknown]> = [
    ['first attempt', {}, { allowed: true, state: 'update_pending', reason: null }],
    ['third attempt still allowed', { attempts: 2, lastRestartAtMs: NOW - 31 * MIN }, { allowed: true, state: 'update_pending', reason: null }],
    ['three attempts spent', { attempts: 3, lastRestartAtMs: NOW - 31 * MIN }, { allowed: false, state: 'failed', reason: 'attempts_exhausted' }],
    ['spent outranks the interval', { attempts: 3, lastRestartAtMs: NOW - 1 * MIN }, { allowed: false, state: 'failed', reason: 'attempts_exhausted' }],
    ['restarted 29 min ago', { attempts: 1, lastRestartAtMs: NOW - 29 * MIN }, { allowed: false, state: 'update_pending', reason: 'restart_rate_limited' }],
    ['an upgrade keeps its own state name', { pendingKind: 'upgrade_pending', attempts: 1, lastRestartAtMs: NOW - 29 * MIN }, { allowed: false, state: 'upgrade_pending', reason: 'restart_rate_limited' }],
  ]
  for (const [name, patch, expected] of rows) {
    assert.deepEqual(decideRestartBudget({ ...base, ...patch } as any), expected, name)
  }
})

test('decideInstallGate: a failed install is retried at most once an hour, one install per sweep', () => {
  const base = { now: NOW, lastInstallAtMs: null, lastInstallError: null, installsThisSweep: 0 }
  const rows: Array<[string, Record<string, unknown>, unknown]> = [
    ['never tried', {}, { allowed: true, state: 'installing', reason: null }],
    ['failed 59 min ago', { lastInstallAtMs: NOW - 59 * MIN, lastInstallError: 'install_failed:rc 1' }, { allowed: false, state: 'failed', reason: 'install_failed:rc 1' }],
    ['failed 61 min ago', { lastInstallAtMs: NOW - 61 * MIN, lastInstallError: 'install_failed:rc 1' }, { allowed: true, state: 'installing', reason: null }],
    ['installed 5 min ago, not visible yet', { lastInstallAtMs: NOW - 5 * MIN }, { allowed: false, state: 'installing', reason: 'install_retry_wait' }],
    ['another agent installed this sweep', { installsThisSweep: 1 }, { allowed: false, state: 'installing', reason: 'one_install_per_sweep' }],
  ]
  for (const [name, patch, expected] of rows) {
    assert.deepEqual(decideInstallGate({ ...base, ...patch } as any), expected, name)
  }
})

// -- consent (design 3.4) ---------------------------------------------------------------------------------

test('parseKeepAliveResponse: {enabled, enabledAt, assistantIds:number[]}; ids become digit strings; junk is null', () => {
  assert.deepEqual(parseKeepAliveResponse({ enabled: true, enabledAt: '2026-10-06T18:00:00.000Z', assistantIds: [912, 7, '42', -1, 'x', 1.5] }), {
    enabled: true,
    enabledAt: '2026-10-06T18:00:00.000Z',
    assistantIds: ['7', '42', '912'],
    switchState: 'on',
    showAgentWindows: false,
  })
  assert.deepEqual(parseKeepAliveResponse({ enabled: false, enabledAt: null, assistantIds: [] }), { enabled: false, enabledAt: null, assistantIds: [], switchState: 'off', showAgentWindows: false })
  for (const junk of [null, [], {}, { enabled: 'yes', assistantIds: [] }, { enabled: true }, { enabled: true, assistantIds: 'all' }]) {
    assert.equal(parseKeepAliveResponse(junk), null, JSON.stringify(junk))
  }
})

test('parseKeepAliveResponse: the owner setting and the computer switch arrive as fixed values (board row d133ddb2); an older backend, or any other value, reads as today: windows off, the switch from enabled', () => {
  assert.deepEqual(KEEPALIVE_SWITCH_STATES, ['on', 'off', 'never_set'])
  const base = { enabled: false, enabledAt: null, assistantIds: [] }
  const rows: Array<[string, Record<string, unknown>, { switchState: string; showAgentWindows: boolean }]> = [
    ['older backend: no new field', {}, { switchState: 'off', showAgentWindows: false }],
    ['owner turned windows on', { showAgentWindows: true }, { switchState: 'off', showAgentWindows: true }],
    ['windows off', { showAgentWindows: false }, { switchState: 'off', showAgentWindows: false }],
    ['a string is not true', { showAgentWindows: 'true' }, { switchState: 'off', showAgentWindows: false }],
    ['1 is not true', { showAgentWindows: 1 }, { switchState: 'off', showAgentWindows: false }],
    ['a computer never set (choice 1)', { switchState: 'never_set' }, { switchState: 'never_set', showAgentWindows: false }],
    ['a computer the owner turned off', { switchState: 'off' }, { switchState: 'off', showAgentWindows: false }],
    ['free text is not a state', { switchState: 'Never Set' }, { switchState: 'off', showAgentWindows: false }],
    ['on without enabled is not on', { switchState: 'on' }, { switchState: 'off', showAgentWindows: false }],
  ]
  for (const [name, extra, expected] of rows) {
    const parsed = parseKeepAliveResponse({ ...base, ...extra })!
    assert.deepEqual({ switchState: parsed.switchState, showAgentWindows: parsed.showAgentWindows }, expected, name)
  }
  // enabled is what the sweep acts on, so it decides: enabled true is on whatever switchState says.
  assert.equal(parseKeepAliveResponse({ enabled: true, enabledAt: 'x', assistantIds: [], switchState: 'never_set' })!.switchState, 'on')
})

test('parseKeepAliveResponse: agentWindows, one On or Off per agent, is kept beside showAgentWindows (digit ids, true or false only, capped); absent or not a map is no field at all (an older server)', () => {
  const base = { enabled: false, enabledAt: null, assistantIds: [], showAgentWindows: false }
  assert.deepEqual(parseKeepAliveResponse({ ...base, agentWindows: { '7': true, '912': false } }), {
    enabled: false,
    enabledAt: null,
    assistantIds: [],
    switchState: 'off',
    showAgentWindows: false,
    agentWindows: { '7': true, '912': false },
  })
  assert.deepEqual(parseKeepAliveResponse({ ...base, agentWindows: {} })!.agentWindows, {}, 'an empty map is a map: nobody On')
  assert.deepEqual(
    parseKeepAliveResponse({ ...base, agentWindows: { '7': true, x: true, '-1': true, ' 8': true, '9': 'true', '10': 1, '11': null, '1.5': true, '12': false } })!.agentWindows,
    { '7': true, '12': false },
    'junk entries are dropped (that agent stays Off)',
  )
  for (const notAMap of [undefined, null, [], 'all', true, 7]) {
    const parsed = parseKeepAliveResponse({ ...base, agentWindows: notAMap })!
    assert.equal('agentWindows' in parsed, false, JSON.stringify(notAMap ?? 'absent'))
  }
  const many = Object.fromEntries(Array.from({ length: KEEPALIVE_AGENT_WINDOWS_MAX + 5 }, (_, i) => [String(i + 1), true]))
  assert.equal(Object.keys(parseKeepAliveResponse({ ...base, agentWindows: many })!.agentWindows!).length, KEEPALIVE_AGENT_WINDOWS_MAX)
})

test('agentWindows rides the live answer, the cache and the decision; a refusal or no answer carries none (windows off as today); a cache without it reads as an older server', () => {
  const live = { enabled: true, enabledAt: 'x', assistantIds: ['912'], switchState: 'on' as const, showAgentWindows: false, agentWindows: { '912': true } }
  const body = buildKeepAliveCache(live, NOW - 5 * MIN)
  assert.deepEqual(JSON.parse(body).agentWindows, { '912': true })
  const cache = parseKeepAliveCache(body)
  assert.deepEqual(cache!.agentWindows, { '912': true })
  assert.deepEqual(decideKeepAliveConsent({ live, cache: null, now: NOW }), { ...live, source: 'live' })
  assert.deepEqual(decideKeepAliveConsent({ live: null, cache, now: NOW }), { ...live, source: 'cache' })
  assert.equal('agentWindows' in decideKeepAliveConsent({ live: null, cache, now: NOW, refused: true }), false)
  assert.equal('agentWindows' in decideKeepAliveConsent({ live: null, cache: null, now: NOW }), false)
  const plain = { enabled: true, enabledAt: 'x', assistantIds: ['912'], switchState: 'on' as const, showAgentWindows: true }
  assert.equal(buildKeepAliveCache(plain, NOW), `${JSON.stringify({ schemaVersion: 1, enabled: true, enabledAt: 'x', assistantIds: ['912'], switchState: 'on', showAgentWindows: true, fetchedAt: new Date(NOW).toISOString() }, null, 2)}\n`, 'no field, the same bytes as before')
})

test('decideKeepAliveConsent: live answer wins; a failure falls back to a cache younger than 1 h (59 min yes, 61 min no); otherwise OFF', () => {
  const live = { enabled: true, enabledAt: 'x', assistantIds: ['912'], switchState: 'on' as const, showAgentWindows: true }
  const cache = parseKeepAliveCache(buildKeepAliveCache(live, NOW - 59 * MIN))
  // Past 1 h nobody is cleared; only the window setting, which starts nothing, is still read from it.
  const held = parseKeepAliveCache(buildKeepAliveCache(live, NOW - 61 * MIN))
  assert.deepEqual(decideKeepAliveConsent({ live: null, cache: held, now: NOW }), { enabled: false, enabledAt: null, assistantIds: [], switchState: 'off', showAgentWindows: true, source: 'none' })
  assert.deepEqual(decideKeepAliveConsent({ live, cache: null, now: NOW }), { ...live, source: 'live' })
  assert.deepEqual(decideKeepAliveConsent({ live: null, cache, now: NOW }), { ...live, source: 'cache' })
  const old = parseKeepAliveCache(buildKeepAliveCache(live, NOW - 25 * 60 * MIN))
  assert.deepEqual(decideKeepAliveConsent({ live: null, cache: old, now: NOW }), { enabled: false, enabledAt: null, assistantIds: [], switchState: 'off', showAgentWindows: false, source: 'none' })
  const future = parseKeepAliveCache(buildKeepAliveCache(live, NOW + 10 * MIN))
  assert.equal(decideKeepAliveConsent({ live: null, cache: future, now: NOW }).enabled, false, 'a cache from the future is not consent')
  assert.deepEqual(decideKeepAliveConsent({ live: null, cache: null, now: NOW }).source, 'none')
})

test('cachedListHold: a saved list may start a stopped agent for 15 min and restart a running one for 1 h; a live answer holds nothing; a list with no age, or one from the future, holds', () => {
  const at = (ageMin: number | null, starting: boolean, source = 'cache') =>
    cachedListHold({ source, fetchedAtMs: ageMin === null ? null : NOW - ageMin * MIN, now: NOW, starting })
  assert.equal(KEEPALIVE_LIST_OLD_HOLD, 'keep_alive_list_old')
  for (const [ageMin, starting, held] of [
    [0, true, false],
    [14, true, false],
    [15, true, true],
    [16, true, true],
    [16, false, false],
    [59, false, false],
    [60, false, true],
    [61, false, true],
    [-1, false, true],
    [null, false, true],
  ] as const) {
    assert.equal(at(ageMin, starting), held ? KEEPALIVE_LIST_OLD_HOLD : null, `${ageMin} min, ${starting ? 'start' : 'restart'}`)
  }
  assert.equal(at(null, true, 'live'), null)
})

test('decideKeepAliveConsent: a refusal of the watcher pairing (401, 403) is OFF even with a fresh cache; an outage, a 5xx or a 404 is not a refusal', () => {
  const live = { enabled: true, enabledAt: 'x', assistantIds: ['912'], switchState: 'on' as const, showAgentWindows: true }
  const cache = parseKeepAliveCache(buildKeepAliveCache(live, NOW - 5 * MIN))
  assert.deepEqual(decideKeepAliveConsent({ live: null, cache, now: NOW, refused: true }), { enabled: false, enabledAt: null, assistantIds: [], switchState: 'off', showAgentWindows: false, source: 'refused' })
  for (const status of [401, 403]) assert.equal(isConsentRefusal(status), true, String(status))
  for (const status of [0, null, 404, 500, 502, 503, 200]) assert.equal(isConsentRefusal(status as any), false, String(status))
})

test('buildKeepAliveCache / parseKeepAliveCache: the design 3.4 file shape round trips (with the switch and the windows setting); a cache written before them reads as today; junk is null', () => {
  const body = buildKeepAliveCache({ enabled: true, enabledAt: 'e', assistantIds: ['7'], switchState: 'on', showAgentWindows: true }, NOW)
  assert.deepEqual(JSON.parse(body), { schemaVersion: 1, enabled: true, enabledAt: 'e', assistantIds: ['7'], switchState: 'on', showAgentWindows: true, fetchedAt: new Date(NOW).toISOString() })
  assert.deepEqual(parseKeepAliveCache(body), { enabled: true, enabledAt: 'e', assistantIds: ['7'], switchState: 'on', showAgentWindows: true, fetchedAtMs: NOW })
  const older = JSON.stringify({ schemaVersion: 1, enabled: false, enabledAt: null, assistantIds: [], fetchedAt: new Date(NOW).toISOString() })
  assert.deepEqual(parseKeepAliveCache(older), { enabled: false, enabledAt: null, assistantIds: [], switchState: 'off', showAgentWindows: false, fetchedAtMs: NOW })
  const neverSet = buildKeepAliveCache({ enabled: false, enabledAt: null, assistantIds: [], switchState: 'never_set', showAgentWindows: false }, NOW)
  assert.equal(parseKeepAliveCache(neverSet)!.switchState, 'never_set')
  for (const junk of ['', '{', '[]', JSON.stringify({ schemaVersion: 2, enabled: true, assistantIds: [], fetchedAt: 'x' }), JSON.stringify({ schemaVersion: 1, enabled: true, assistantIds: [], fetchedAt: 'never' })]) {
    assert.equal(parseKeepAliveCache(junk), null, junk)
  }
})

test('decideCreateLaunch: a new agent is SUPERVISED when the computer is on, and when it was never set (choice 1: the first new agent turns it on); a computer the owner turned off, or no answer, is a hidden one shot', () => {
  assert.deepEqual(CREATE_LAUNCH_REASONS, ['switch_on', 'never_set', 'switch_off', 'no_answer'])
  const consent = (patch: Record<string, unknown>) => ({ enabled: false, enabledAt: null, assistantIds: [], switchState: 'off', showAgentWindows: false, source: 'live', ...patch })
  const rows: Array<[string, any, { mode: string; reason: string }]> = [
    ['switch on', consent({ enabled: true, switchState: 'on' }), { mode: 'supervised', reason: 'switch_on' }],
    ['switch on, from the cache', consent({ enabled: true, switchState: 'on', source: 'cache' }), { mode: 'supervised', reason: 'switch_on' }],
    ['never set (choice 1)', consent({ switchState: 'never_set' }), { mode: 'supervised', reason: 'never_set' }],
    ['owner turned it off', consent({ switchState: 'off' }), { mode: 'once', reason: 'switch_off' }],
    ['older backend, no row', consent({}), { mode: 'once', reason: 'switch_off' }],
    ['no answer and no cache', consent({ source: 'none' }), { mode: 'once', reason: 'no_answer' }],
    ['pairing refused', consent({ source: 'refused' }), { mode: 'once', reason: 'no_answer' }],
    ['nothing at all', null, { mode: 'once', reason: 'no_answer' }],
  ]
  for (const [name, input, expected] of rows) {
    const decided = decideCreateLaunch(input)
    assert.deepEqual(decided, expected, name)
    assert.ok(CREATE_LAUNCH_REASONS.includes(decided.reason), name)
  }
})

// -- installed version (design 5 step 2) ----------------------------------------------------------------------

test('parseInstalledPluginRecord: the hoai entry (scope user first), its version, path and lastUpdated', () => {
  const raw = JSON.stringify({
    version: 2,
    plugins: {
      'other@hoai': [{ scope: 'user', version: '9.9.9', installPath: '/x', lastUpdated: '2026-10-06T00:00:00.000Z' }],
      'hoai@hoai': [
        { scope: 'project', version: '0.1.0', installPath: '/p', lastUpdated: '2026-01-01T00:00:00.000Z' },
        { scope: 'user', version: '0.62.0', installPath: '/c/plugins/cache/hoai/hoai/0.62.0', installedAt: '2026-10-01T00:00:00.000Z', lastUpdated: '2026-10-06T18:30:00.000Z' },
      ],
    },
  })
  assert.deepEqual(parseInstalledPluginRecord(raw), {
    version: '0.62.0',
    installPath: '/c/plugins/cache/hoai/hoai/0.62.0',
    lastUpdatedMs: Date.parse('2026-10-06T18:30:00.000Z'),
  })
  // installedAt stands in when lastUpdated is absent.
  const noUpdated = JSON.stringify({ plugins: { 'hoai@hoai': { scope: 'user', version: '0.62.0', installPath: '/c', installedAt: '2026-10-01T00:00:00.000Z' } } })
  assert.equal(parseInstalledPluginRecord(noUpdated)!.lastUpdatedMs, Date.parse('2026-10-01T00:00:00.000Z'))
  for (const junk of [null, '', '{', JSON.stringify({ plugins: {} }), JSON.stringify({ plugins: { 'hoai@hoai': [] } })]) {
    assert.equal(parseInstalledPluginRecord(junk as any), null, String(junk))
  }
})

// -- bookkeeping and the heartbeat entry ------------------------------------------------------------------------

test('advanceAgentRecord: since is kept while the state holds and reset when it changes', () => {
  const first = advanceAgentRecord(null, { state: 'waiting_idle', reason: 'background_job' }, NOW)
  assert.deepEqual(first, { state: 'waiting_idle', reason: 'background_job', since: new Date(NOW).toISOString() })
  const later = advanceAgentRecord(first, { state: 'waiting_idle', reason: 'recent_activity' }, NOW + 60 * MIN)
  assert.equal(later.since, first.since, 'same state: since holds, the reason may change')
  assert.equal(later.reason, 'recent_activity')
  const moved = advanceAgentRecord({ ...later, attempts: 2 }, { state: 'restarted', reason: null }, NOW + 61 * MIN)
  assert.equal(moved.since, new Date(NOW + 61 * MIN).toISOString())
  assert.equal(moved.attempts, 2, 'other bookkeeping rides along')
})

test('board row 69337efa: advanceAgentRecord: restartAt belongs to the wait that set it, never to the next state', () => {
  const waiting = advanceAgentRecord({ taskStarts: 1 }, { state: 'waiting_idle', reason: 'quiet_window', restartAtMs: NOW + 29 * MIN }, NOW)
  assert.deepEqual(waiting, { taskStarts: 1, state: 'waiting_idle', reason: 'quiet_window', since: new Date(NOW).toISOString(), restartAt: new Date(NOW + 29 * MIN).toISOString() })
  const unknown = advanceAgentRecord(waiting, { state: 'waiting_idle', reason: 'session_without_launcher', restartAtMs: null }, NOW + MIN)
  assert.equal('restartAt' in unknown, false, 'a wait with no known end clears the old time')
  assert.equal(unknown.since, waiting.since)
  const started = advanceAgentRecord(waiting, { state: 'supervised', reason: 'task_started' }, NOW + 29 * MIN)
  assert.equal('restartAt' in started, false)
  assert.equal(started.taskStarts, 1)
  assert.equal('restartAt' in advanceAgentRecord(waiting, { state: 'waiting_idle', reason: 'quiet_window', restartAtMs: Number.NaN }, NOW), false)
})

test('board row 69337efa: reportEntry: a waiting entry carries restartAt (an ISO time, bounded, no path, no free text); no other state does, and a task start wait offers no Restart now', () => {
  const since = new Date(NOW).toISOString()
  const restartAt = new Date(NOW + 29 * MIN).toISOString()
  assert.deepEqual(reportEntry('1078', { state: 'waiting_idle', reason: 'quiet_window', since, restartAt, target: '0.62.1' } as any, NOW), {
    id: '1078',
    state: 'waiting_idle',
    reason: 'quiet_window',
    since,
    restartAt,
  })
  assert.match(restartAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'the backend ISO_TIME_REGEX shape')
  assert.equal('restartAt' in reportEntry('1078', { state: 'supervised', reason: 'task_started', since, restartAt } as any, NOW), false, 'a stray time on another state is not sent')
  assert.equal('restartAt' in reportEntry('1078', { state: 'waiting_idle', reason: 'quiet_window', since, restartAt: 'C:\\Users\\user soon' } as any, NOW), false, 'only a real time is sent')
  for (const reason of ['quiet_window', 'task_start_rate_limited', 'one_restart_per_sweep', 'session_without_launcher']) {
    assert.equal(pendingKindOf({ state: 'waiting_idle', reason, target: '0.62.1' }), null, reason)
  }
})

test('reportEntry: waitingSince appears only after 24 h of waiting_idle; strings are bounded to 120 characters', () => {
  const since = new Date(NOW - 25 * 60 * MIN).toISOString()
  assert.deepEqual(reportEntry('912', { state: 'waiting_idle', reason: 'background_job', since }, NOW), {
    id: '912',
    state: 'waiting_idle',
    reason: 'background_job',
    since,
    waitingSince: since,
  })
  const recent = new Date(NOW - 23 * 60 * MIN).toISOString()
  assert.deepEqual(reportEntry('912', { state: 'waiting_idle', reason: 'background_job', since: recent }, NOW), {
    id: '912',
    state: 'waiting_idle',
    reason: 'background_job',
    since: recent,
  })
  const long = reportEntry('7', { state: 'failed', reason: `install_failed:${'x'.repeat(300)}`, since: recent }, NOW)
  assert.equal(long.reason!.length, 120)
  assert.deepEqual(reportEntry('7', { state: 'supervised', reason: null, since: recent }, NOW), { id: '7', state: 'supervised', since: recent })
})

// Design 6 and 13: the app offers Restart now only for an entry that says the
// wait is for an UPDATE (machineModel.ts canRestartNow: pending === "update"),
// and the backend keeps `pending` only as `update` or `upgrade`
// (watcher-health.ts WATCHER_PENDING_KINDS). The record's target says which:
// the upgrade's is UPGRADE_TARGET, an update's is the version it restarts onto.
test('reportEntry: a waiting or pending agent says what it waits for (pending: update or upgrade, from its target); nothing else carries it', () => {
  const since = new Date(NOW - 25 * 60 * MIN).toISOString()
  const at = (state: string, target: unknown, reason = 'background_job') => reportEntry('912', { state, reason, since, target } as any, NOW)
  assert.deepEqual(at('waiting_idle', '0.62.1'), { id: '912', state: 'waiting_idle', reason: 'background_job', since, waitingSince: since, pending: 'update' })
  assert.equal(at('waiting_idle', UPGRADE_TARGET).pending, 'upgrade', 'the generation 2 upgrade is never offered a plain restart')
  assert.equal(at('update_pending', '0.62.1', 'restart_rate_limited').pending, 'update')
  assert.equal(at('upgrade_pending', UPGRADE_TARGET, 'one_restart_per_sweep').pending, 'upgrade')
  // The pending states name their own kind: the sweep writes upgrade_pending
  // supervisor_v2_unavailable and no_known_folder on the record as it was, so
  // it can still carry an earlier update's target. It is an upgrade all the same.
  assert.equal(at('upgrade_pending', '0.62.1', 'supervisor_v2_unavailable').pending, 'upgrade')
  assert.equal(at('update_pending', UPGRADE_TARGET, 'keepalive_unverified').pending, 'update')
  // A wait with no target on record says nothing (the safe side: no button).
  assert.equal('pending' in at('waiting_idle', undefined), false)
  assert.equal('pending' in at('waiting_idle', ''), false)
  // A target rides along on the record after the restart: it is history, not a wait.
  for (const state of ['supervised', 'restarted', 'failed', 'installing', 'needs_first_launch']) {
    assert.equal('pending' in at(state, '0.62.1', 'x'), false, state)
  }
})

// Review 3 F3: `pending` is what puts Restart now in the app, and Restart now is
// a plain restart. Two waits are ones a plain restart cannot end: D4's
// manual_session (a person's own claude behind the canonical supervisor) and
// its Windows twin session_without_launcher (the task's launcher is dead while
// the agent's claude still runs; the task tier refuses for as long as that
// daemon lives). Both are written on the record that carries the update's
// target, so without a reason guard they read `update` after 24 h like any
// busy agent. Every other wait keeps its kind.
test('review 3 F3: reportEntry: a wait a plain restart cannot end (manual_session, session_without_launcher) carries no pending; every other wait keeps it', () => {
  const since = new Date(NOW - 25 * 60 * MIN).toISOString()
  // Exactly the record the sweep writes (lib/watcher-keepalive.mjs: base = {...prev, target, attempts}).
  const record = { state: 'waiting_idle', reason: 'session_without_launcher', since, target: '0.62.1', attempts: 0 }
  assert.deepEqual(reportEntry('912', record, NOW), { id: '912', state: 'waiting_idle', reason: 'session_without_launcher', since, waitingSince: since })
  assert.deepEqual(reportEntry('912', { ...record, reason: 'manual_session' }, NOW), { id: '912', state: 'waiting_idle', reason: 'manual_session', since, waitingSince: since })
  assert.equal(pendingKindOf(record), null)
  for (const reason of ['background_job', 'recent_activity', 'turn_in_flight', 'pending_messages']) {
    assert.equal(reportEntry('912', { ...record, reason }, NOW).pending, 'update', reason)
  }
  assert.equal(reportEntry('912', { ...record, reason: 'background_job', target: UPGRADE_TARGET }, NOW).pending, 'upgrade')
})

// -- a failed agent stays failed until something proves it is up (board row 84296679, fix 4) --------------

test('decideHeldFailure: after a failed verify the next quiet sweep does NOT read supervised while nothing runs (server-a 10:42:33 failed, 10:42:59 supervised)', () => {
  const held = decideHeldFailure({
    prevState: 'failed',
    prevReason: 'agent_deaf_after_restart',
    fresh: false,
    claudeRunning: false,
    launchOutcome: null,
    failCount: 0,
    statusAgeMs: null,
  })
  assert.deepEqual(held, { state: 'failed', reason: 'agent_deaf_after_restart' })
})

test('decideHeldFailure: a live daemon (fresh state) or a running claude of this agent ends the hold', () => {
  const base = { prevState: 'failed', prevReason: 'agent_deaf_after_restart', launchOutcome: null, failCount: 0, statusAgeMs: null }
  assert.equal(decideHeldFailure({ ...base, fresh: true, claudeRunning: false }), null)
  assert.equal(decideHeldFailure({ ...base, fresh: false, claudeRunning: true }), null)
})

test('decideHeldFailure: a crash loop is failed even with no failed record yet, and an unknown tree is not read as a loop', () => {
  const loop = decideHeldFailure({
    prevState: 'supervised',
    prevReason: 'canonical',
    fresh: false,
    claudeRunning: false,
    launchOutcome: 'exited-during-startup',
    failCount: 12,
    statusAgeMs: 30_000,
  })
  assert.deepEqual(loop, { state: 'failed', reason: 'launch_failing:exited-during-startup' })
  const fastFails = decideHeldFailure({ prevState: null, prevReason: null, fresh: false, claudeRunning: false, launchOutcome: 'starting', failCount: 5, statusAgeMs: 10_000 })
  assert.deepEqual(fastFails, { state: 'failed', reason: 'launch_failing:fast_fails' })
  // The process table could not be read: running is null, not false. Judged by the launch evidence only.
  assert.equal(
    decideHeldFailure({ prevState: 'supervised', prevReason: 'canonical', fresh: false, claudeRunning: null, launchOutcome: 'live', failCount: 0, statusAgeMs: 1000 }),
    null,
  )
})

test('decideHeldFailure: a start that cannot find out who runs in the folder is failed while run.sh keeps saying so; one still checking is not', () => {
  const base = { prevState: 'supervised', prevReason: 'canonical', fresh: false, claudeRunning: false, failCount: 0, statusAgeMs: 60_000 }
  assert.deepEqual(decideHeldFailure({ ...base, launchOutcome: 'folder-check-stuck' }), {
    state: 'failed',
    reason: 'launch_failing:folder-check-stuck',
  })
  assert.equal(decideHeldFailure({ ...base, launchOutcome: 'checking-folder' }), null)
  assert.equal(decideHeldFailure({ ...base, launchOutcome: 'folder-check-stuck', statusAgeMs: 3 * 60 * 60_000 }), null)
  // Not a person's own session: that one is waited for, this one is a fault.
  for (const statusOutcome of ['checking-folder', 'folder-check-stuck'])
    assert.equal(decideManualSession({ canonical: true, launcherLive: false, keepaliveVerified: false, statusOutcome, statusAgeMs: 5_000 }), false)
})

test('decideHeldFailure: a supervisor that STOPPED on an unreadable startup screen (gate-held) is failed with the gate, however old its status (gatefix1)', () => {
  const base = { prevState: 'supervised', prevReason: 'canonical', fresh: false, claudeRunning: false, failCount: 0 }
  // A loop in progress is judged by a fresh status; a held supervisor writes its status once and
  // then waits for a person, so an hour later it is just as stopped.
  for (const statusAgeMs of [5_000, 3 * 60 * 60_000]) {
    assert.deepEqual(
      decideHeldFailure({ ...base, launchOutcome: 'gate-held:channels', statusAgeMs }),
      { state: 'failed', reason: 'launch_failing:gate-held:channels' },
      String(statusAgeMs),
    )
  }
  assert.deepEqual(
    decideHeldFailure({ ...base, launchOutcome: 'gate-unreadable:channels', statusAgeMs: 5_000 }),
    { state: 'failed', reason: 'launch_failing:gate-unreadable:channels' },
  )
  // A claude that runs again (the owner restarted it) ends the hold as before.
  assert.equal(decideHeldFailure({ ...base, claudeRunning: true, launchOutcome: 'gate-held:channels', statusAgeMs: 5_000 }), null)
})

test('decideHeldFailure: an old launch-status is not a loop in progress, and a healthy agent is untouched', () => {
  assert.equal(
    decideHeldFailure({ prevState: 'supervised', prevReason: 'canonical', fresh: false, claudeRunning: false, launchOutcome: 'exited-during-startup', failCount: 12, statusAgeMs: 3 * 60 * 60_000 }),
    null,
  )
  assert.equal(
    decideHeldFailure({ prevState: 'supervised', prevReason: 'canonical', fresh: true, claudeRunning: true, launchOutcome: 'live', failCount: 0, statusAgeMs: 1000 }),
    null,
  )
})

test('decideFreshStart: a restart is written only onto the session it was judged on, and never onto a fresh start', async () => {
  const plan: any = await import('../lib/keepalive-plan.mjs')
  assert.equal(typeof plan.decideFreshStart, 'function', 'keepalive-plan has no fresh-start guard: a sweep judged before a relaunch writes its marker onto the new session (2026-10-12 17:17:10)')
  const now = Date.parse('2026-10-12T13:17:10.486Z')
  const base = { now, windowMs: 30 * 60_000, judgedDaemonPid: 4912, liveDaemonPid: 4912, launchStartedAtMs: now - 3_600_000, newestClaudeStartedAtMs: now - 3_600_000, markerMtimeMs: null, markerTier: true }
  assert.deepEqual(plan.decideFreshStart(base), { proceed: true })
  assert.deepEqual(plan.decideFreshStart({ ...base, liveDaemonPid: 4913 }), { proceed: false, reason: 'fresh_start' })
  assert.deepEqual(plan.decideFreshStart({ ...base, liveDaemonPid: null }), { proceed: false, reason: 'fresh_start' }, 'the judged daemon is gone and none is up yet (a keep-alive backoff): the session changed')
  assert.deepEqual(plan.decideFreshStart({ ...base, launchStartedAtMs: now - 9_328 }), { proceed: false, reason: 'fresh_start' })
  assert.deepEqual(plan.decideFreshStart({ ...base, newestClaudeStartedAtMs: now - 15 * 60_000 }), { proceed: false, reason: 'fresh_start' }, 'inside the 30 min window')
  assert.deepEqual(plan.decideFreshStart({ ...base, windowMs: 10 * 60_000, newestClaudeStartedAtMs: now - 15 * 60_000 }), { proceed: true }, 'past the 10 min window')
  assert.deepEqual(plan.decideFreshStart({ ...base, launchStartedAtMs: now + 60_000 }), { proceed: false, reason: 'fresh_start' }, 'a stamp in the future reads as recent')
  // Unknown pids or stamps prove nothing either way.
  assert.deepEqual(plan.decideFreshStart({ ...base, judgedDaemonPid: null, liveDaemonPid: 4913, launchStartedAtMs: null, newestClaudeStartedAtMs: null }), { proceed: true })
})

test('decideFreshStart: a PENDING marker (recent, written after this session started) is never rewritten by the marker tier; a stranded one, or another tier, goes ahead', async () => {
  const plan: any = await import('../lib/keepalive-plan.mjs')
  const now = Date.parse('2026-10-12T13:17:10.486Z')
  const base = { now, windowMs: 30 * 60_000, judgedDaemonPid: 4912, liveDaemonPid: 4912, launchStartedAtMs: now - 3_600_000, newestClaudeStartedAtMs: now - 3_600_000, markerMtimeMs: now - 20_000, markerTier: true }
  assert.deepEqual(plan.decideFreshStart(base), { proceed: false, reason: 'restart_already_requested' })
  assert.deepEqual(plan.decideFreshStart({ ...base, markerMtimeMs: now + 5_000 }), { proceed: false, reason: 'restart_already_requested' }, 'a stamp in the future reads as pending')
  assert.deepEqual(plan.decideFreshStart({ ...base, markerMtimeMs: now - plan.MARKER_PENDING_MS }), { proceed: true }, 'stranded longer than anyone takes to act on it: rewrite it, so a takeover sees a fresh one')
  assert.deepEqual(plan.decideFreshStart({ ...base, markerMtimeMs: now - 2 * 3_600_000 }), { proceed: true }, 'written before this session started: stale')
  assert.deepEqual(plan.decideFreshStart({ ...base, markerTier: false }), { proceed: true }, 'a service restart does not go through the marker')
})

// helperwedge finding 1: the wedge input to the safe moment (only the check up passes it, only for C5).
test('decideSafeMoment with a wedge: no session progress for the window lifts the turn, the owed reply and a delivery in flight', () => {
  const NOW = Date.parse('2026-11-12T21:04:03Z')
  const M = 60_000
  const state = { turnInFlight: true, pendingMessages: 1, pendingPermissions: 0, activeOperations: 1, turnSignal: 'hooks' }
  const base = { running: true, stateFresh: true, state, descendants: [] as string[], activityMs: [NOW - 2 * M], now: NOW }
  const wedge = (progressMs: Array<number | null>) => ({ windowMs: 10 * M, progressMs })
  assert.deepEqual(decideSafeMoment(base as any), { safe: false, reason: 'turn_in_flight' }, 'without the wedge input: unchanged')
  assert.deepEqual(decideSafeMoment({ ...base, wedge: wedge([NOW - 16 * M, NOW - 15 * M]) } as any), { safe: true, reason: 'wedged_turn' })
  assert.deepEqual(decideSafeMoment({ ...base, wedge: wedge([null, null]) } as any), { safe: false, reason: 'turn_in_flight' }, 'no evidence is not no progress (review F1)')
  assert.deepEqual(decideSafeMoment({ ...base, wedge: wedge([NOW - 16 * M, NOW - 3 * M]) } as any), { safe: false, reason: 'turn_in_flight' }, 'still making progress')
  assert.deepEqual(decideSafeMoment({ ...base, wedge: wedge([NOW + 5 * M]) } as any), { safe: false, reason: 'turn_in_flight' }, 'a future stamp reads as recent')
  assert.deepEqual(decideSafeMoment({ ...base, wedge: { windowMs: 10 * M, progressMs: null } } as any), { safe: false, reason: 'turn_in_flight' }, 'progress never read is unknown')
  assert.deepEqual(decideSafeMoment({ ...base, state: { ...state, pendingPermissions: 1 }, wedge: wedge([NOW - 16 * M, NOW - 15 * M]) } as any), { safe: false, reason: 'pending_permission' })
  assert.deepEqual(decideSafeMoment({ ...base, descendants: null, wedge: wedge([NOW - 16 * M, NOW - 15 * M]) } as any), { safe: false, reason: 'process_tree_unreadable' })
  assert.deepEqual(
    decideSafeMoment({ ...base, descendants: ['/bin/zsh -c source /Users/x/.claude/shell-snapshots/snapshot-zsh-1.sh && make'], wedge: wedge([NOW - 16 * M, NOW - 15 * M]) } as any),
    { safe: false, reason: 'background_job' },
  )
  assert.deepEqual(decideSafeMoment({ ...base, running: false, wedge: wedge([NOW - 16 * M, NOW - 15 * M]) } as any), { safe: true, reason: 'not_running' })
})

// REVIEW-0432 F1: no progress evidence is not "no progress". The wedge lifts the hold only when every
// progress source was read (a model turn stamp AND a hook stamp, from a fresh state whose hooks reach
// the daemon) and every one is older than the window.
test('decideSafeMoment with a wedge: progress that was not read keeps the hold (review F1)', () => {
  const NOW = Date.parse('2026-11-12T21:04:03Z')
  const M = 60_000
  const state = { turnInFlight: true, pendingMessages: 1, pendingPermissions: 0, activeOperations: 0, turnSignal: 'hooks' }
  const base = { running: true, stateFresh: true, state, descendants: [] as string[], activityMs: [NOW - 2 * M], now: NOW }
  const wedge = (progressMs: Array<number | null>) => ({ windowMs: 10 * M, progressMs })
  const held = (input: any, why: string) => assert.notEqual(decideSafeMoment(input).reason, 'wedged_turn', why)
  held({ ...base, wedge: wedge([null, null]) }, 'neither transcript nor spool read (scenario A)')
  held({ ...base, wedge: wedge([NOW - 20 * M, null]) }, 'no hook stamp')
  held({ ...base, wedge: wedge([null, NOW - 20 * M]) }, 'no model turn stamp')
  held({ ...base, state: { ...state, turnSignal: 'none' }, wedge: wedge([NOW - 20 * M, NOW - 20 * M]) }, 'hooks do not reach the daemon (scenario B)')
  held({ ...base, stateFresh: false, wedge: wedge([NOW - 20 * M, NOW - 20 * M]) }, 'no fresh state to vouch for the hooks')
  assert.deepEqual(decideSafeMoment({ ...base, wedge: wedge([null, null]) } as any), { safe: false, reason: 'turn_in_flight' })
  assert.deepEqual(decideSafeMoment({ ...base, wedge: wedge([NOW - 20 * M, NOW - 20 * M]) } as any), { safe: true, reason: 'wedged_turn' }, 'every source read and old')
})

// -- deafwatch: a live claude whose channel never came up (mission 298 goal 21) -------------------

test('decideChannelDeaf: past the start grace with no fresh beacon, no live daemon is no_channel_process and a silent one channel_silent', () => {
  const now = Date.parse('2026-11-13T12:00:00Z')
  const up = (ms: number) => now - ms
  const base = { claudeRunning: true, claudeStartedAtMs: up(11 * 60 * 60_000), daemonLive: false, beaconAtMs: up(11 * 60 * 60_000), now }
  // AgentE: claude up 11 h, its MCP server never started, the beacon is the last session's.
  assert.deepEqual(decideChannelDeaf(base), { deaf: true, reason: 'no_channel_process', upMs: 11 * 60 * 60_000, beaconAgeMs: 11 * 60 * 60_000 })
  assert.deepEqual(decideChannelDeaf({ ...base, beaconAtMs: null }), { deaf: true, reason: 'no_channel_process', upMs: 11 * 60 * 60_000, beaconAgeMs: null })
  assert.deepEqual(decideChannelDeaf({ ...base, daemonLive: true }), { deaf: true, reason: 'channel_silent', upMs: 11 * 60 * 60_000, beaconAgeMs: 11 * 60 * 60_000 })
  // The grace edge: deaf from exactly CHANNEL_START_GRACE_MS on.
  assert.equal(decideChannelDeaf({ ...base, claudeStartedAtMs: up(CHANNEL_START_GRACE_MS) }).deaf, true)
  assert.equal(decideChannelDeaf({ ...base, claudeStartedAtMs: up(CHANNEL_START_GRACE_MS - 1) }).deaf, false)
})

test('decideChannelDeaf: never a false alarm. A slow start, a fresh beacon, an unknown start, a claude not proven running, a live daemon that never beaconed', () => {
  const now = Date.parse('2026-11-13T12:00:00Z')
  const base = { claudeRunning: true, claudeStartedAtMs: now - 60 * 60_000, daemonLive: false, beaconAtMs: null, now }
  const rows: Array<[string, Record<string, unknown>, string]> = [
    ['a slow start (2 min in, no daemon, no beacon yet)', { claudeStartedAtMs: now - 2 * 60_000 }, 'starting'],
    ['a fresh beacon, whatever else', { beaconAtMs: now - CHANNEL_BEACON_FRESH_MS }, 'live'],
    ['a beacon in the future (clock skew) reads as live', { beaconAtMs: now + 60_000 }, 'live'],
    ['a start the listing did not give', { claudeStartedAtMs: null }, 'unknown'],
    ['a process table that could not be read', { claudeRunning: null }, 'unknown'],
    ['no claude', { claudeRunning: false }, 'not_running'],
    ['a live daemon that has written no beacon (standing down beside another session)', { daemonLive: true }, 'no_beacon_yet'],
  ]
  for (const [name, over, reason] of rows) assert.deepEqual(decideChannelDeaf({ ...base, ...over } as any), { deaf: false, reason }, name)
  // A start in the future reads as starting.
  assert.equal(decideChannelDeaf({ ...base, claudeStartedAtMs: now + 60_000 }).reason, 'starting')
})

test('channelFilesOf: the core files plus every ${CLAUDE_PLUGIN_ROOT} file the manifest starts an MCP server with; nothing outside the root', () => {
  const manifest = JSON.stringify({
    mcpServers: {
      bgos: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/bin/bgos-launch.mjs', '${CLAUDE_PLUGIN_ROOT}/server.ts'] },
      extra: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/bin/new-host.mjs', '--flag', '${CLAUDE_PLUGIN_ROOT}/../escape.mjs', '/abs/path.mjs', '${CLAUDE_PLUGIN_ROOT}\\bin\\win.mjs'] },
    },
  })
  assert.deepEqual(channelFilesOf(manifest), [...CHANNEL_CORE_FILES, 'bin/new-host.mjs', 'bin/win.mjs'])
  for (const junk of [null, undefined, '', 'not json', '[]', '{"mcpServers":7}']) assert.deepEqual(channelFilesOf(junk as any), [...CHANNEL_CORE_FILES], String(junk))
  // The real manifest: every file it names is in the list.
  const real = JSON.parse(readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8'))
  const named = Object.values(real.mcpServers as Record<string, { args?: string[] }>).flatMap((s) => s.args ?? []).filter((a) => a.startsWith('${CLAUDE_PLUGIN_ROOT}/')).map((a) => a.slice('${CLAUDE_PLUGIN_ROOT}/'.length))
  for (const rel of named) assert.ok(channelFilesOf(JSON.stringify(real)).includes(rel), rel)
  assert.ok(named.includes('bin/bgos-launch.mjs'))
})

test('channelDeafDetail: the Helper\'s word first, missing files before the hold (the bound never cuts a file name), at most 120 characters, no clock', () => {
  assert.equal(channelDeafDetail({ reason: 'no_channel_process' }, null), 'no-channel-heartbeat: no live channel')
  assert.equal(channelDeafDetail({ reason: 'channel_silent' }, [], 'restart_rate_limited'), 'no-channel-heartbeat: channel silent (restart_rate_limited)')
  assert.equal(
    channelDeafDetail({ reason: 'no_channel_process' }, ['bin/bgos-launch.mjs', 'bin/hoai-core.mjs', 'bin/hoai-browser-launch.mjs'], 'agent_deaf_after_restart'),
    'no-channel-heartbeat: missing bin/bgos-launch.mjs, bin/hoai-core.mjs +1; no live channel (agent_deaf_after_restart)',
  )
  const long = channelDeafDetail({ reason: 'no_channel_process' }, ['.claude-plugin/plugin.json', 'bin/hoai-browser-launch.mjs', 'x', 'y'], 'restart_failed:' + 'z'.repeat(200))
  assert.ok(long.length <= 120)
  assert.ok(long.startsWith('no-channel-heartbeat: missing .claude-plugin/plugin.json, bin/hoai-browser-launch.mjs +2; '))
})

test('pendingKindOf: a deaf channel\'s restart is never an update to restart onto (no Restart now for it)', () => {
  assert.equal(pendingKindOf({ state: 'waiting_idle', reason: 'recent_activity', target: CHANNEL_DEAF_TARGET }), null)
  assert.equal(pendingKindOf({ state: 'waiting_idle', reason: 'recent_activity', target: '0.88.0' }), 'update')
})

test('decideSafeMoment (deafwatch, AgentE 17:29Z): a deaf channel past its start grace is never held by recent session activity; a job, an unreadable tree and the daemon\'s own holds still are', () => {
  const now = Date.parse('2026-11-13T17:29:00Z')
  const base = { running: true, stateFresh: false, state: null, descendants: [], activityMs: [now - 60_000], now, deafChannel: true }
  // The hold AgentE's check up logged: recent_activity. A channel nobody can reach is not "at work" for the owner.
  assert.deepEqual(decideSafeMoment(base as any), { safe: true, reason: 'deaf_channel' })
  // Without the flag the same evidence holds, as it always did.
  assert.deepEqual(decideSafeMoment({ ...base, deafChannel: false } as any), { safe: false, reason: 'recent_activity' })
  // Never a kill of a job, nor on a tree that could not be read.
  assert.deepEqual(decideSafeMoment({ ...base, descendants: ['/bin/zsh -c source /h/.claude/shell-snapshots/snapshot-zsh-1.sh && sleep 900'] } as any), { safe: false, reason: 'background_job' })
  assert.deepEqual(decideSafeMoment({ ...base, descendants: null } as any), { safe: false, reason: 'process_tree_unreadable' })
  assert.deepEqual(decideSafeMoment({ ...base, running: null } as any), { safe: false, reason: 'process_tree_unreadable' })
  // A daemon that runs and publishes a turn, an owed message or an open question still holds it (its own word).
  const fresh = { assistantId: '1', pid: 2, claudePid: 3, runningVersion: null, pendingRestartVersion: null, turnInFlight: true, pendingMessages: 0, pendingPermissions: 0, activeOperations: 0, threadWork: 0, lastActivityAtMs: now - 60_000, sessionId: null, updatedAtMs: now, turnSignal: 'hooks' }
  assert.deepEqual(decideSafeMoment({ ...base, stateFresh: true, state: fresh } as any), { safe: false, reason: 'turn_in_flight' })
  assert.deepEqual(decideSafeMoment({ ...base, stateFresh: true, state: { ...fresh, turnInFlight: false, pendingPermissions: 1 } } as any), { safe: false, reason: 'pending_permission' })
  // Quiet anyway: the usual answer.
  assert.deepEqual(decideSafeMoment({ ...base, activityMs: [now - 60 * 60_000] } as any), { safe: true, reason: 'idle' })
})

test('decideDeafConfirmed (deafwatch review F1): a deaf verdict is acted on only after a run of looks CHANNEL_DEAF_CONFIRM_MS long with no gap over CHANNEL_DEAF_SEEN_GAP_MS', () => {
  const now = Date.parse('2026-11-13T18:00:00Z')
  const MIN = 60_000
  // A first look starts a run, never confirmed.
  assert.deepEqual(decideDeafConfirmed({ sinceMs: null, seenAtMs: null, now }), { confirmed: false, sinceMs: now, seenAtMs: now })
  // Inside the run, not long enough yet; the run keeps its start.
  assert.deepEqual(decideDeafConfirmed({ sinceMs: now - MIN, seenAtMs: now - MIN, now }), { confirmed: false, sinceMs: now - MIN, seenAtMs: now })
  // Long enough, exactly at the edge, every look within the gap: confirmed. ISO stamps (the record's) read the same.
  assert.deepEqual(decideDeafConfirmed({ sinceMs: now - CHANNEL_DEAF_CONFIRM_MS, seenAtMs: now - MIN, now }), { confirmed: true, sinceMs: now - CHANNEL_DEAF_CONFIRM_MS, seenAtMs: now })
  assert.equal(decideDeafConfirmed({ sinceMs: new Date(now - 10 * MIN).toISOString(), seenAtMs: new Date(now - MIN).toISOString(), now }).confirmed, true)
  // A gap (a sleep, a watcher that was down) over the limit starts over, however old the run.
  assert.deepEqual(decideDeafConfirmed({ sinceMs: now - 3 * 60 * MIN, seenAtMs: now - CHANNEL_DEAF_SEEN_GAP_MS - 1, now }), { confirmed: false, sinceMs: now, seenAtMs: now })
  assert.equal(decideDeafConfirmed({ sinceMs: now - 10 * MIN, seenAtMs: now - CHANNEL_DEAF_SEEN_GAP_MS, now }).confirmed, true, 'a gap of exactly the limit is still one run')
  // A stamp in the future, or a run that ends before it starts, proves nothing: start over.
  assert.equal(decideDeafConfirmed({ sinceMs: now - 10 * MIN, seenAtMs: now + MIN, now }).confirmed, false)
  assert.equal(decideDeafConfirmed({ sinceMs: now, seenAtMs: now - MIN, now }).confirmed, false)
  assert.equal(decideDeafConfirmed({ sinceMs: 'garbage', seenAtMs: now - MIN, now }).confirmed, false)
  // The confirmation is shorter than the grace hoai-core and the watcher give a start, and longer than one sweep.
  assert.ok(CHANNEL_DEAF_CONFIRM_MS > MIN && CHANNEL_DEAF_CONFIRM_MS < CHANNEL_START_GRACE_MS)
  assert.ok(CHANNEL_DEAF_SEEN_GAP_MS > MIN)
})

test('decideDeafExplained (deafwatch review F2): only a claude-login-expired status written during THIS claude\'s life explains a deaf channel; it reads as the login, never as no-channel-heartbeat', () => {
  const started = Date.parse('2026-11-13T18:00:00Z')
  const verdict = decideDeafExplained({ outcome: 'claude-login-expired', statusAtMs: started + 3 * 60_000, claudeStartedAtMs: started })
  assert.ok(verdict)
  assert.equal(verdict.state, 'failed')
  assert.match(verdict.reason, /^claude-login-expired: /)
  assert.ok(!verdict.reason.includes('no-channel-heartbeat'), 'the Helper table matches no-channel-heartbeat before claude-login-expired')
  assert.ok(verdict.reason.length <= 120)
  // Written as it started (same second) still counts.
  assert.ok(decideDeafExplained({ outcome: 'claude-login-expired', statusAtMs: started, claudeStartedAtMs: started }))
  // Anything else is not explained: an earlier launch's status, another outcome, an unknown time.
  for (const input of [
    { outcome: 'claude-login-expired', statusAtMs: started - 1, claudeStartedAtMs: started },
    { outcome: 'no-channel-heartbeat', statusAtMs: started + 60_000, claudeStartedAtMs: started },
    { outcome: 'health-relaunch', statusAtMs: started + 60_000, claudeStartedAtMs: started },
    { outcome: null, statusAtMs: started + 60_000, claudeStartedAtMs: started },
    { outcome: 'claude-login-expired', statusAtMs: null, claudeStartedAtMs: started },
    { outcome: 'claude-login-expired', statusAtMs: started + 60_000, claudeStartedAtMs: null },
  ]) {
    assert.equal(decideDeafExplained(input), null, JSON.stringify(input))
  }
})

// -- deafwatch for every agent: an agent that is not cleared is looked at, never acted on ----

const WATCH_NOW = Date.parse('2026-11-19T10:00:00Z')
const WATCH_MIN = 60_000
const watchIso = (ms: number) => new Date(ms).toISOString()
const watchDeaf = (missing: string[] | null = null, reason = 'no_channel_process') => ({ verdict: { deaf: true, reason, upMs: 20 * WATCH_MIN, beaconAgeMs: 20 * WATCH_MIN }, missing })
const watchNot = (reason: string) => ({ verdict: { deaf: false, reason }, missing: null })
/** A finding already reported: confirmed two minutes ago and seen every minute since. */
const watchReported = () => ({
  state: 'failed',
  reason: 'no-channel-heartbeat: no live channel (not_cleared)',
  since: watchIso(WATCH_NOW - 2 * WATCH_MIN),
  deafSince: watchIso(WATCH_NOW - 4 * WATCH_MIN),
  deafSeenAt: watchIso(WATCH_NOW - WATCH_MIN),
})

test('decideWatchedDeaf: a deaf agent that is not cleared is reported only once a run of looks has lasted the confirmation, named not_cleared, and found once', () => {
  assert.equal(NOT_CLEARED_HOLD, 'not_cleared', 'the word decideSupervise already uses for an agent the backend did not clear')
  // A first look starts a run of looks. It is stamped and nothing is reported.
  const first = decideWatchedDeaf({ prev: null, readable: true, channel: watchDeaf(), explained: null, now: WATCH_NOW })
  assert.deepEqual(first, { record: { deafSince: watchIso(WATCH_NOW), deafSeenAt: watchIso(WATCH_NOW) }, found: null })
  // One minute on the run is not long enough yet.
  const second = decideWatchedDeaf({ prev: first.record, readable: true, channel: watchDeaf(), explained: null, now: WATCH_NOW + WATCH_MIN })
  assert.deepEqual(second, { record: { deafSince: watchIso(WATCH_NOW), deafSeenAt: watchIso(WATCH_NOW + WATCH_MIN) }, found: null })
  // CHANNEL_DEAF_CONFIRM_MS on it is confirmed: the Helper's word leads, and the hold says why nothing was restarted.
  const third = decideWatchedDeaf({ prev: second.record, readable: true, channel: watchDeaf(), explained: null, now: WATCH_NOW + CHANNEL_DEAF_CONFIRM_MS })
  assert.deepEqual(third, {
    record: {
      state: 'failed',
      reason: 'no-channel-heartbeat: no live channel (not_cleared)',
      since: watchIso(WATCH_NOW + CHANNEL_DEAF_CONFIRM_MS),
      deafSince: watchIso(WATCH_NOW),
      deafSeenAt: watchIso(WATCH_NOW + CHANNEL_DEAF_CONFIRM_MS),
    },
    found: 'deaf',
  })
  // It holds: the same `since`, and it is not found a second time (one log line per episode).
  const fourth = decideWatchedDeaf({ prev: third.record, readable: true, channel: watchDeaf(), explained: null, now: WATCH_NOW + CHANNEL_DEAF_CONFIRM_MS + WATCH_MIN })
  assert.equal(fourth.found, null)
  assert.equal(fourth.record!.since, third.record!.since)
  assert.equal(fourth.record!.deafSeenAt, watchIso(WATCH_NOW + CHANNEL_DEAF_CONFIRM_MS + WATCH_MIN))
  // A silent daemon reads `channel silent`, and a missing plugin file is named in the reason and kept on the record.
  const silent = decideWatchedDeaf({ prev: second.record, readable: true, channel: watchDeaf(null, 'channel_silent'), explained: null, now: WATCH_NOW + CHANNEL_DEAF_CONFIRM_MS })
  assert.equal(silent.record!.reason, 'no-channel-heartbeat: channel silent (not_cleared)')
  const missing = decideWatchedDeaf({ prev: second.record, readable: true, channel: watchDeaf(['bin/bgos-launch.mjs']), explained: null, now: WATCH_NOW + CHANNEL_DEAF_CONFIRM_MS })
  assert.equal(missing.record!.reason, 'no-channel-heartbeat: missing bin/bgos-launch.mjs; no live channel (not_cleared)')
  assert.deepEqual(missing.record!.missingFiles, ['bin/bgos-launch.mjs'])
  // The file is back and the channel still deaf: the record no longer names it.
  const back = decideWatchedDeaf({ prev: missing.record, readable: true, channel: watchDeaf(), explained: null, now: WATCH_NOW + CHANNEL_DEAF_CONFIRM_MS + WATCH_MIN })
  assert.equal('missingFiles' in back.record!, false)
  assert.equal(back.record!.reason, 'no-channel-heartbeat: no live channel (not_cleared)')
  // Nothing it returns is an act: only a record and a word for the log.
  for (const out of [first, second, third, fourth, silent, missing, back]) assert.deepEqual(Object.keys(out).sort(), ['found', 'record'])
})

test('decideWatchedDeaf: a sleep between two looks starts the confirmation over, exactly as for a cleared agent', () => {
  const first = decideWatchedDeaf({ prev: null, readable: true, channel: watchDeaf(), explained: null, now: WATCH_NOW })
  // The next look comes after a gap over CHANNEL_DEAF_SEEN_GAP_MS (the computer slept): a new run, never confirmed by the old one.
  const woke = decideWatchedDeaf({ prev: first.record, readable: true, channel: watchDeaf(), explained: null, now: WATCH_NOW + CHANNEL_DEAF_SEEN_GAP_MS + 1 })
  assert.deepEqual(woke, { record: { deafSince: watchIso(WATCH_NOW + CHANNEL_DEAF_SEEN_GAP_MS + 1), deafSeenAt: watchIso(WATCH_NOW + CHANNEL_DEAF_SEEN_GAP_MS + 1) }, found: null })
})

test('decideWatchedDeaf: a look that does not see the channel deaf ends the run of looks; only a live channel or a claude that is gone ends a reported finding', () => {
  const look = { deafSince: watchIso(WATCH_NOW - WATCH_MIN), deafSeenAt: watchIso(WATCH_NOW - WATCH_MIN) }
  const { deafSince: _since, deafSeenAt: _seen, ...standing } = watchReported()
  const rows: Array<[string, { readable: boolean; channel: ReturnType<typeof watchNot> | null }, 'ends' | 'stands']> = [
    ['the channel is live again', { readable: true, channel: watchNot('live') }, 'ends'],
    ['no claude of the agent runs any more', { readable: true, channel: null }, 'ends'],
    ['a relaunched claude still inside its start grace', { readable: true, channel: watchNot('starting') }, 'stands'],
    ['a start time the listing did not give', { readable: true, channel: watchNot('unknown') }, 'stands'],
    ['a live daemon that has not beaconed yet', { readable: true, channel: watchNot('no_beacon_yet') }, 'stands'],
    ['a process listing that could not be read', { readable: false, channel: null }, 'stands'],
  ]
  for (const [name, seen, outcome] of rows) {
    // A run of looks that was never confirmed leaves nothing behind, whatever ended it.
    assert.deepEqual(decideWatchedDeaf({ prev: look, ...seen, explained: null, now: WATCH_NOW }), { record: null, found: null }, `${name}: an unconfirmed look`)
    assert.deepEqual(decideWatchedDeaf({ prev: null, ...seen, explained: null, now: WATCH_NOW }), { record: null, found: null }, `${name}: no record`)
    // A reported finding: kept word for word (its run of looks dropped) unless the look proves it over.
    assert.deepEqual(decideWatchedDeaf({ prev: watchReported(), ...seen, explained: null, now: WATCH_NOW }), { record: outcome === 'ends' ? null : standing, found: null }, `${name}: a reported finding ${outcome}`)
  }
  // Deaf again right after such a look: the finding stands with its words and its `since` while the new run confirms, and is not found twice.
  const again = decideWatchedDeaf({ prev: standing, readable: true, channel: watchDeaf(['bin/bgos-launch.mjs']), explained: null, now: WATCH_NOW })
  assert.deepEqual(again, { record: { ...standing, deafSince: watchIso(WATCH_NOW), deafSeenAt: watchIso(WATCH_NOW) }, found: null })
})

test('decideWatchedDeaf: a deaf channel its launcher explains (the shared Claude login failed) is reported as the login at once, never as not kept running, and found once', () => {
  const explained = decideDeafExplained({ outcome: 'claude-login-expired', statusAtMs: WATCH_NOW - WATCH_MIN, claudeStartedAtMs: WATCH_NOW - 10 * WATCH_MIN })!
  const first = decideWatchedDeaf({ prev: null, readable: true, channel: watchDeaf(['bin/bgos-launch.mjs']), explained, now: WATCH_NOW })
  assert.deepEqual(first, { record: { state: 'failed', reason: explained.reason, since: watchIso(WATCH_NOW) }, found: 'login' })
  assert.ok(!first.record!.reason.includes('no-channel-heartbeat') && !first.record!.reason.includes(NOT_CLEARED_HOLD))
  // The next sweep: the same finding, the same `since`, not found again.
  assert.deepEqual(decideWatchedDeaf({ prev: first.record, readable: true, channel: watchDeaf(), explained, now: WATCH_NOW + WATCH_MIN }), { record: first.record, found: null })
  // A deaf finding that turns out to be the login: its run of looks and its missing files leave the record, and it is found as the login.
  const turned = decideWatchedDeaf({ prev: { ...watchReported(), missingFiles: ['bin/bgos-launch.mjs'] }, readable: true, channel: watchDeaf(), explained, now: WATCH_NOW })
  assert.deepEqual(turned, { record: { state: 'failed', reason: explained.reason, since: watchReported().since }, found: 'login' })
  // The login is put right and the channel is still deaf: the login words stand while the look confirms, then it is the deaf finding, found once.
  const looking = decideWatchedDeaf({ prev: first.record, readable: true, channel: watchDeaf(), explained: null, now: WATCH_NOW + WATCH_MIN })
  assert.deepEqual(looking, { record: { ...first.record, deafSince: watchIso(WATCH_NOW + WATCH_MIN), deafSeenAt: watchIso(WATCH_NOW + WATCH_MIN) }, found: null })
  const confirmed = decideWatchedDeaf({ prev: looking.record, readable: true, channel: watchDeaf(), explained: null, now: WATCH_NOW + WATCH_MIN + CHANNEL_DEAF_CONFIRM_MS })
  assert.equal(confirmed.found, 'deaf')
  assert.equal(confirmed.record!.reason, 'no-channel-heartbeat: no live channel (not_cleared)')
  assert.equal(confirmed.record!.since, first.record!.since, 'still failed, so its since holds')
})

test('decideWatchedDeaf: the hold says why nothing was restarted, and the 120 character bound never cuts it', () => {
  const confirmable = { deafSince: watchIso(WATCH_NOW - CHANNEL_DEAF_CONFIRM_MS), deafSeenAt: watchIso(WATCH_NOW - WATCH_MIN) }
  const reasonOf = (missing: string[] | null, hold?: string, why = 'no_channel_process') =>
    decideWatchedDeaf({ prev: confirmable, readable: true, channel: watchDeaf(missing, why), explained: null, now: WATCH_NOW, ...(hold ? { hold } : {}) }).record!.reason as string
  // The usual hold, and the one for a computer whose keep-alive list could not be read at all.
  assert.equal(reasonOf(null), 'no-channel-heartbeat: no live channel (not_cleared)')
  assert.equal(CONSENT_UNKNOWN_HOLD, 'consent_unknown')
  assert.equal(reasonOf(null, CONSENT_UNKNOWN_HOLD), 'no-channel-heartbeat: no live channel (consent_unknown)')
  assert.equal(reasonOf(['bin/bgos-launch.mjs'], CONSENT_UNKNOWN_HOLD, 'channel_silent'), 'no-channel-heartbeat: missing bin/bgos-launch.mjs; channel silent (consent_unknown)')
  // While it fits, it is the same sentence a cleared agent's failure has: two files named, the rest counted.
  assert.equal(
    reasonOf(['.claude-plugin/plugin.json', 'bin/hoai-browser-launch.mjs', 'bin/hoai-browser-mcp.mjs']),
    'no-channel-heartbeat: missing .claude-plugin/plugin.json, bin/hoai-browser-launch.mjs +1; no live channel (not_cleared)',
  )
  // Longer names than the bound holds: the file part gives way (one name, then a count), never the hold.
  const long = ['bin/a-new-mcp-server-with-a-rather-long-file-name.mjs', '.claude-plugin/plugin.json', 'bin/hoai-browser-launch.mjs']
  for (const hold of [NOT_CLEARED_HOLD, CONSENT_UNKNOWN_HOLD]) {
    const text = reasonOf(long, hold)
    assert.ok(text.length <= 120, text)
    assert.ok(text.startsWith('no-channel-heartbeat: missing '), text)
    assert.ok(text.endsWith(`no live channel (${hold})`), text)
  }
  assert.equal(reasonOf(long), 'no-channel-heartbeat: missing bin/a-new-mcp-server-with-a-rather-long-file-name.mjs +2; no live channel (not_cleared)')
  const huge = ['x'.repeat(100), 'y'.repeat(100)]
  assert.equal(reasonOf(huge), 'no-channel-heartbeat: missing 2 plugin files; no live channel (not_cleared)')
  // Every pair of the files the shipped plugin names keeps its hold (the worst case fits today, and must keep fitting).
  const shipped = channelFilesOf(readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8'))
  for (const a of shipped) {
    for (const b of shipped) {
      if (a === b) continue
      for (const hold of [NOT_CLEARED_HOLD, CONSENT_UNKNOWN_HOLD]) {
        const text = reasonOf([a, b, ...shipped.filter((f) => f !== a && f !== b)], hold)
        assert.ok(text.length <= 120 && text.endsWith(`(${hold})`), text)
      }
    }
  }
})

test('decideWatchedDeaf: a note that the last look failed never rides on (the look that works ends it), and is never a finding', () => {
  // The sweep keeps the text of a look that threw on the record so it logs it once; the next look that works drops it.
  const failed = { lookError: 'EIO: read failed' }
  assert.deepEqual(decideWatchedDeaf({ prev: failed, readable: true, channel: watchNot('live'), explained: null, now: WATCH_NOW }), { record: null, found: null })
  assert.deepEqual(decideWatchedDeaf({ prev: failed, readable: true, channel: watchDeaf(), explained: null, now: WATCH_NOW }), { record: { deafSince: watchIso(WATCH_NOW), deafSeenAt: watchIso(WATCH_NOW) }, found: null })
  const standing = decideWatchedDeaf({ prev: { ...watchReported(), lookError: 'EIO: read failed' }, readable: true, channel: watchNot('starting'), explained: null, now: WATCH_NOW })
  assert.equal('lookError' in standing.record!, false)
  assert.equal(standing.record!.state, 'failed')
})

test('decideWatchedDeaf: junk in the record never throws and never confirms', () => {
  for (const prev of [null, undefined, 7, 'x', [], { deafSince: 'garbage', deafSeenAt: 'garbage' }, { deafSince: watchIso(WATCH_NOW + WATCH_MIN), deafSeenAt: watchIso(WATCH_NOW + 2 * WATCH_MIN) }]) {
    const out = decideWatchedDeaf({ prev: prev as any, readable: true, channel: watchDeaf(), explained: null, now: WATCH_NOW })
    assert.deepEqual(out, { record: { deafSince: watchIso(WATCH_NOW), deafSeenAt: watchIso(WATCH_NOW) }, found: null }, JSON.stringify(prev))
  }
})
