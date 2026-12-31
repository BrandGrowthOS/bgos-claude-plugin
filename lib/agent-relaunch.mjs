/**
 * agent-relaunch: end ONE agent's session, have it started again through its own restart authority, and prove
 * that it is back. The owner's Restart (lib/watcher-core.mjs runOwnerRestartJob) and the limit pass's restart on
 * a new login (lib/watcher-limit.mjs) are this one path (restartlimit1).
 *
 * WHAT COUNTS AS BACK. One channel reply used to be the only proof, and it had 75 s. An agent that comes back to
 * a day of missed messages, or to a question at its start, answers those first: it was up and at work while the
 * app said "Still down". The first of these now says what is so:
 *   back          the channel replied, from a daemon that started after the restart (lib/agent-verify.mjs);
 *   catching_up   a real model turn in the transcript, written after the old session had ended; or, when the
 *                 time is up, a turn in flight by the new daemon's own state;
 *   limited       Claude refused the new session at its usage limit: it is up, and no restart helps;
 *   not_back      none of them, with the whole time used while anything of the agent still runs.
 * The old session can never prove the new one: nothing counts from the transcript unless every claude the
 * agent had is known to have ended, and its old daemon's state is never read as the new one's.
 *
 * Plain JavaScript, node >= 18 builtins only, import-safe; every effect comes in through `ctx`.
 */

import { defaultPidAlive, joinDir, listAgents } from './agent-inventory.mjs'
import { pluginSkipped, restartAgent } from './agent-restart.mjs'
import { verifyAgent } from './agent-verify.mjs'
import { AGENT_STATE_FILE_NAME, advanceAgentRecord, isAgentStateFresh, parseAgentState } from './keepalive-plan.mjs'
import { oweWakeAfterRelaunch, wakeIsOwed } from './limit-wake-record.mjs'
import { listProcesses } from './process-tree.mjs'
import { defaultExecSync } from './service-supervision.mjs'
import {
  endOldClaudes,
  observeAgentForCheckup,
  observeInstall,
  parseTranscriptTail,
  readKeepAliveRecord,
  readTail,
  wakeAgentClaudes,
  writeKeepAliveRecord,
} from './watcher-checkup.mjs'
import { transcriptPathFor } from './watcher-keepalive.mjs'

/** The first verify's share: a launcher relaunch answers in seconds, a cold start in under a minute. After it an
 *  agent with nothing left running is started again; one that still runs keeps the rest of the time. */
export const RELAUNCH_FIRST_VERIFY_MS = 75_000
/** Kept back from the verify, so the report lands inside the deadline. */
const REPORT_MARGIN_MS = 3_000
/** A second start is not begun with less than this left: its verify needs the time. */
const MIN_START_MS = 15_000
/** The limit pass's restart, whole. The sweep makes them one agent after another. */
export const LIMIT_RELAUNCH_DEADLINE_MS = 120_000

const LOGIN_CHANGED_MEANWHILE = 'the Claude login changed meanwhile'

const NO_STEPS = { begin() {}, ok() {}, fail() {}, skip() {}, add() {} }

/** What the new session itself has shown since `sinceMs` (null: the old one may still write, so nothing). */
function sessionWatch({ row, configDir, fs, now, pidAlive, sinceMs, oldDaemonPid }) {
  const state = () => (row.pluginStateDir ? parseAgentState(fs.readFile(joinDir(row.pluginStateDir, AGENT_STATE_FILE_NAME)), row.assistantId) : null)
  return {
    proof() {
      if (sinceMs === null || !row.cwd) return null
      const sessionId = state()?.sessionId || row.sessionId
      if (!sessionId) return null
      const tail = parseTranscriptTail(readTail(fs, transcriptPathFor({ configDir, cwd: row.cwd, sessionId })), now())
      if (tail.error?.kind === 'rate_limit' && tail.error.atMs >= sinceMs) return { kind: 'limited', atMs: tail.error.atMs, resetsAtMs: tail.error.resetsAtMs }
      if (tail.lastActivityAtMs !== null && tail.lastActivityAtMs >= sinceMs) return { kind: 'worked', atMs: tail.lastActivityAtMs }
      return null
    },
    inFirstTurn() {
      const seen = state()
      return sinceMs !== null && seen !== null && seen.turnInFlight && seen.pid !== oldDaemonPid && seen.updatedAtMs > sinceMs && isAgentStateFresh(seen, { now: now(), pidAlive })
    },
  }
}

/**
 * @param {Record<string, any>} ctx the watcher's own context (lib/watcher-core.mjs)
 * @param {Record<string, any>} row an agent row (lib/agent-inventory.mjs listAgents)
 * @param {{ install: Record<string, any>, seen: Record<string, any>, deadlineAt: number, reason: string, notice: { by: string, why?: string },
 *   steps?: Record<string, any>, post?: (state: string) => Promise<unknown>, keepOnline?: () => unknown, loginMoved?: () => string | null }} p
 *   `install` and `seen` from observeInstall and observeAgentForCheckup; `steps` a StepLedger with `restart`
 *   and `verify` rows, when a job reports them; `loginMoved` (relaunchOnNewLogin) is asked in the same step as each start;
 *   `notice` who restarts it, for the session each start brings up (lib/restart-notice.mjs); with no `why`, a start of an agent
 *   that was down says so
 * @returns {Promise<{ state: 'back' | 'catching_up' | 'limited' | 'not_back' | 'restart_failed' | 'start_failed',
 *   how: string, again: boolean, running: boolean, message: string, restartedAtMs: number, answeredAt: string | null, resetsAtMs: number | null, moved?: string }>}
 *   `moved`: nothing was started, because of `loginMoved`; `running`: not back, though a claude of the agent was seen running after the restart
 */
export async function relaunchAgent(ctx, row, { install, seen, deadlineAt, reason, notice, steps = NO_STEPS, post = async () => {}, keepOnline = ctx.heartbeatIfDue, loginMoved = () => null }) {
  const { log, now, sleep, fs, exec, env, home, platform } = ctx
  const pidAlive = ctx.pidAlive ?? defaultPidAlive
  const uid = Number.isInteger(ctx.uid) ? ctx.uid : null
  const id = row.assistantId
  const rowNow = () => listAgents({ home, env, platform, fs, pidAlive: ctx.pidAlive, execSync: ctx.execSync ?? defaultExecSync, now: now(), uid }).find((a) => a.assistantId === id) ?? row
  const onlineSleep = async (ms) => {
    await sleep(ms)
    try {
      await keepOnline?.()
    } catch {
      // staying online is best effort
    }
  }
  const relist = async () => {
    const snap = await listProcesses({ platform, exec, env })
    return snap.ok ? snap.processes : null
  }
  const restartDeps = (atMs, wasDown) => ({
    notice: notice && { ...notice, atMs, ...(wasDown && !notice.why ? { why: 'stopped' } : {}) },
    platform,
    pluginRoot: install.pluginRoot,
    nodePath: ctx.nodePath,
    fs,
    exec,
    spawnDetached: ctx.spawnDetached,
    now,
    env,
    uid: ctx.uid,
    hasTmux: ctx.hasTmux,
    hasScript: ctx.hasScript,
    hasCommand: ctx.hasCommand,
    kill: ctx.kill,
    pidAlive: ctx.pidAlive,
    beforeAct: () => {
      const no = () => {
        const moved = loginMoved()
        return moved === null ? null : { message: LOGIN_CHANGED_MEANWHILE, moved }
      }
      const before = no()
      if (before) return before
      // Before the act: the new daemon reads it at its start. Writing takes its time, so the login is asked for once more after it,
      // with nothing left to do but the act. After a no the wake is owed only if it was before.
      const owed = wakeIsOwed(row, fs)
      oweWakeAfterRelaunch(row, fs)
      const after = no()
      if (after && !owed) oweWakeAfterRelaunch(row, fs, false)
      return after
    },
  })
  const note = (how, atMs) => {
    const prev = readKeepAliveRecord(home, fs, id)
    writeKeepAliveRecord(home, fs, id, advanceAgentRecord({ ...(prev ?? {}), lastRestartAt: new Date(atMs).toISOString() }, { state: 'restarted', reason }, now()), now())
    log(`restart ${id}: ${reason.replace('_', ' ')} via ${how}`)
  }
  const timeLeft = () => deadlineAt - now() - REPORT_MARGIN_MS

  // 1. Wake, hand the restart to the agent's own authority, end what does not end.
  steps.begin('restart')
  await post('running')
  wakeAgentClaudes({ claudes: seen.claudes, kill: ctx.kill, log, id, platform })
  const restartedAtMs = now()
  // Nothing of the agent ran when this began (a readable listing, no claude, no daemon): a start.
  const wasDown = seen.listed && seen.claudes.length === 0 && seen.daemonPid === null
  const out = await restartAgent(row, restartDeps(restartedAtMs, wasDown))
  log(`restart ${id}: restart via ${out.how}: ${out.ok ? 'ok' : 'FAILED'} ${out.message}`)
  const result = (state, over = {}) => ({ state, how: out.how, again: false, running: false, message: out.message, restartedAtMs, answeredAt: null, resetsAtMs: null, ...over })
  // Only a restart that was handed over ends what is left of the old session: a refused one (another
  // HOME's service, a launcher it cannot reach) leaves the agent as it was, never killed with nothing to start it.
  let sinceMs = null
  if (out.ok) {
    const ended = seen.claudes.length === 0 || (await endOldClaudes({ claudes: seen.claudes, kill: ctx.kill, pidAlive, sleep: onlineSleep, now, relist, log, id, platform })).ended
    if (ended && seen.listed) sinceMs = now()
    steps.ok('restart', `via ${out.how}`)
    note(out.how, restartedAtMs)
  } else {
    steps.fail('restart', out.message)
    // Not for this login any more. The agent is as it was, and whoever asked decides anew.
    if (out.moved) return result('restart_failed', { moved: out.moved })
  }

  const watchOf = (r, from) => sessionWatch({ row: r, configDir: install.configDir, fs, now, pidAlive, sinceMs: from, oldDaemonPid: seen.daemonPid ?? null })
  const verify = async (r, watch, stepId, fromMs, timeoutMs) => {
    steps.begin(stepId)
    await post('running')
    // A window of 0 would read as the default one.
    const got = await verifyAgent(r, { restartedAtMs: fromMs, fs, now, sleep: onlineSleep, timeoutMs: Math.max(1, timeoutMs), requestProbe: true, log, sessionProof: watch.proof })
    log(`restart ${id}: verify ${got.ok ? 'live' : 'FAILED'} ${got.message} ${JSON.stringify(got.evidence)}`)
    return got
  }
  /** The result a verify proves, or null when it proved nothing yet. */
  const proved = (got, stepId, over) => {
    if (got.ok) {
      steps.ok(stepId, got.session ? 'worked after the restart' : `live ${got.evidence?.lastLiveAt ?? ''}`.trim())
      return result(got.session ? 'catching_up' : 'back', { ...over, message: got.message, answeredAt: got.session ? new Date(got.session.atMs).toISOString() : got.evidence?.lastLiveAt || new Date(now()).toISOString() })
    }
    if (got.session?.kind === 'limited') {
      steps.fail(stepId, 'still_on_usage_limit')
      return result('limited', { ...over, message: got.message, resetsAtMs: got.session.resetsAtMs })
    }
    return null
  }
  const stillDown = (watch, got, stepId, over) => {
    if (watch.inFirstTurn()) {
      steps.ok(stepId, 'in its first turn')
      return result('catching_up', { ...over, message: 'turn_in_flight', answeredAt: new Date(now()).toISOString() })
    }
    steps.fail(stepId, got.message)
    return result('not_back', { ...over, message: got.message })
  }

  // 2. The first look, bounded so a start still fits when the agent stayed down.
  const watch = watchOf(row, sinceMs)
  let got = { ok: false, message: out.ok ? 'not_verified' : out.message, evidence: null }
  if (out.ok) {
    got = await verify(row, watch, 'verify', restartedAtMs, Math.min(RELAUNCH_FIRST_VERIFY_MS, timeLeft()))
    const found = proved(got, 'verify')
    if (found) return found
  }

  // 3. Nothing of the agent runs any more: start it through what is left, once, and verify again.
  const again = await observeAgentForCheckup({ row: rowNow(), install, home, env, platform, fs, exec, now: now(), pidAlive: ctx.pidAlive, uid, realpath: ctx.realpath }).catch(() => null)
  // Down is what a readable listing proves: none of the agent's claude processes and no live daemon.
  const down = again !== null && again.listed && again.claudes.length === 0 && again.daemonPid === null
  if (down && timeLeft() >= MIN_START_MS) {
    steps.skip('verify', `no_answer:${got.message}`)
    steps.add({ id: 'start', kind: 'start_agent', target: id, state: 'running' })
    steps.add({ id: 'verify-start', kind: 'verify_agent', target: id, state: 'pending' })
    await post('running')
    const fresh = rowNow()
    const startedAtMs = now()
    const started = await restartAgent(fresh, restartDeps(startedAtMs, true))
    log(`restart ${id}: start via ${started.how}: ${started.ok ? 'ok' : 'FAILED'} ${started.message}`)
    const over = { again: true, how: started.how }
    if (!started.ok) {
      steps.fail('start', started.message)
      // Nothing was handed over at either step, and this start is refused only because Claude Code leaves the plugin
      // out: `held`, as below. The agent's processes ended by themselves between the wake and this look. The same where the
      // login changed since (`moved`). After a first start that was handed over, or may have been, neither is said: that try was made.
      const nothingStarted = !out.ok && !out.unsure
      return result('start_failed', { ...over, message: started.message, ...(nothingStarted && started.held ? { held: started.held } : {}), ...(nothingStarted && started.moved ? { moved: started.moved } : {}) })
    }
    steps.ok('start', `via ${started.how}`)
    note(started.how, startedAtMs)
    const second = watchOf(fresh, startedAtMs)
    const back = await verify(fresh, second, 'verify-start', startedAtMs, timeLeft())
    return proved(back, 'verify-start', over) ?? stillDown(second, back, 'verify-start', over)
  }
  if (!out.ok) {
    steps.skip('verify', 'nothing_restarted')
    // `held`: the authority refused it only because Claude Code leaves the plugin out (lib/agent-restart.mjs).
    return result('restart_failed', out.held ? { held: out.held } : {})
  }

  // 4. It runs and has not answered yet: the rest of the time is its own, never thrown away. A slow start of
  // its plugin may take up to 2 minutes (lib/deaf-relaunch.mjs CONNECT_LIMIT_MS).
  if (timeLeft() > 0) {
    got = await verify(row, watch, 'verify', restartedAtMs, timeLeft())
    const found = proved(got, 'verify')
    if (found) return found
  }
  return stillDown(watch, got, 'verify', { running: Boolean(again?.claudes.length) })
}

/**
 * The limit pass's restart (`ctx.restart` of lib/watcher-limit.mjs): observe, relaunch, prove. Throws only what
 * the observation throws; the pass counts that as a restart that failed.
 * @param {Record<string, any>} ctx the watcher's own context
 * @param {Record<string, any>} row
 * @param {{ deadlineAt?: number, keepOnline?: () => unknown, loginMoved?: () => string | null }} [opts] `loginMoved`: why the login
 *   signed in now is not the one this restart is for any more, or null. Asked before anything of the agent is woken, and again in
 *   the same step as each start (relaunchAgent): no session is ever started on a login nobody asked about
 * @returns {Promise<{ ok: boolean, back: boolean, how: string, message: string, restartedAtMs: number, moved?: string, refused?: { resetsAtMs: number | null },
 *   held?: { reason: string, untilMs: number, why: string, message: string } }>} `held`: nothing was restarted, because Claude
 *   Code leaves the plugin out (lib/agent-restart.mjs pluginSkipped)
 */
export async function relaunchOnNewLogin(ctx, row, opts = {}) {
  const { home, env, platform, fs, exec, now, modules, manifest } = ctx
  const deadlineAt = Math.min(now() + LIMIT_RELAUNCH_DEADLINE_MS, opts.deadlineAt ?? Number.POSITIVE_INFINITY)
  const install = await observeInstall({ row, env, home, fs, modules, manifest, pluginRootOverride: ctx.pluginRootOverride })
  const seen = await observeAgentForCheckup({ row, install, home, env, platform, fs, exec, now: now(), pidAlive: ctx.pidAlive, uid: Number.isInteger(ctx.uid) ? ctx.uid : null, realpath: ctx.realpath })
  // Asked once more here, after the look at the agent's processes and before anything of it is woken: a slow start of
  // another agent may have failed since the limit pass asked. Nothing is touched, and the pass takes its try back.
  const skipped = pluginSkipped(row, { fs, now: now(), env })
  if (skipped) {
    ctx.log?.(`restart ${row.assistantId}: limit restart not made: ${skipped.why}`)
    return { ok: false, back: false, how: 'none', message: skipped.message, restartedAtMs: now(), held: skipped }
  }
  // And the login: that look takes seconds, and its owner may have signed in to another one, or back to the one at its limit.
  const moved = opts.loginMoved?.() ?? null
  if (moved !== null) {
    ctx.log?.(`restart ${row.assistantId}: limit restart not made: the Claude login changed meanwhile (${moved})`)
    return { ok: false, back: false, how: 'none', message: LOGIN_CHANGED_MEANWHILE, restartedAtMs: now(), moved }
  }
  const out = await relaunchAgent(ctx, row, { install, seen, deadlineAt, reason: 'limit_restart', notice: { by: 'helper', why: 'login' }, ...(opts.keepOnline ? { keepOnline: opts.keepOnline } : {}), ...(opts.loginMoved ? { loginMoved: opts.loginMoved } : {}) })
  if (out.moved) ctx.log?.(`restart ${row.assistantId}: limit restart not made: the Claude login changed meanwhile (${out.moved})`)
  // Not for a start that was only held, or not for this login any more: nothing was restarted, and the limit pass makes it at a later look.
  if ((out.state === 'not_back' || out.state === 'start_failed') && !out.held && !out.moved) {
    // A person's Restart that waited behind this one must still restart: only a record that says `restarted`
    // stands for it (watcher-core.mjs lastRestartSince). The sweep clears this once the agent is seen up.
    writeKeepAliveRecord(home, fs, row.assistantId, advanceAgentRecord(readKeepAliveRecord(home, fs, row.assistantId), { state: 'failed', reason: 'limit_restart_not_back' }, now()), now())
  }
  return {
    ok: out.state !== 'restart_failed' && out.state !== 'start_failed',
    back: out.state === 'back' || out.state === 'catching_up',
    how: out.how,
    message: out.message,
    restartedAtMs: out.restartedAtMs,
    ...(out.state === 'limited' ? { refused: { resetsAtMs: out.resetsAtMs } } : {}),
    ...(out.held ? { held: out.held } : {}),
    ...(out.moved ? { moved: out.moved } : {}),
  }
}
