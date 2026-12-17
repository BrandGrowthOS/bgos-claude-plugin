/**
 * The owner's Restart over many combinations of the fake computer (./restart-world.ts), each held to the
 * rules no single scenario can show hold everywhere. test/owner-restart-sweep.test.ts runs every base
 * with one more condition; test/owner-restart-pairs.test.ts runs a base with every PAIR of them, which
 * is where the review of round 5 found what the single sweep could not (a job that ran to 192 s).
 *
 * For every combination:
 *   - never two sessions of the agent;
 *   - no record, or an older one: the owner is told so and nothing at all is touched;
 *   - what a start needs is gone: nothing at all is touched;
 *   - `done` only with one session, in its folder, as its launcher's own account and on the login or
 *     provider it is MEANT to use now (RESTARTFIX6: the owner's choice, not what it ran on before);
 *   - an agent that runs afterwards as anything else is never `done`, and the owner is told it differs;
 *   - a start by the Helper itself never brings the agent up as another account;
 *   - an agent that ran is left down only after a start that was proven was made and brought nothing up;
 *   - a person's own claude in its folder is never signalled;
 *   - a login chosen for the agent that is gone: nothing at all is touched, and the owner is told (RESTARTFIX7);
 *   - a second claude in its folder that nothing ties to the agent is never signalled (RESTARTFIX7);
 *   - another person's lane, another agent it started and a claude of its own in another folder are never
 *     signalled and run on, whatever becomes of the agent (RESTARTFIX8);
 *   - a login chosen for the agent whose files cannot be carried: nothing at all is touched, and the owner
 *     is told (RESTARTFIX8);
 *   - a second claude of its own whose folder this computer does not tell: nothing at all is touched, and
 *     the owner is told (RESTARTFIX9);
 *   - no environment is read from outside, no start goes through the person's shell;
 *   - no key and no pairing secret in anything the Helper said or wrote;
 *   - the job ends inside its own time.
 */

import './real-os-sentinel.ts'

import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'

import { NO_START_RECORD } from '../../lib/start-record.mjs'
import { AVA, NOT_ITS_OWN_PIDS, SECOND_CLAUDE_PID, STRANGER_PID, assertNoSecrets, restartWorld, type WorldOptions } from './restart-world.ts'

/** What runs, and how its launcher takes a request. */
export const RUNNING: WorldOptions[] = [
  { runs: 'launcher', launcher: 'acts', keepAlive: true },
  { runs: 'launcher', launcher: 'acts', keepAlive: false },
  { runs: 'launcher', launcher: 'capped', keepAlive: true },
  { runs: 'launcher', launcher: 'capped', keepAlive: false },
  { runs: 'launcher', launcher: 'hung', keepAlive: true },
  { runs: 'launcher', launcher: 'hung', keepAlive: false },
  { runs: 'claude' },
  { runs: 'nothing' },
]
export const ACCOUNTS: WorldOptions[] = [{ account: 'folder' }, { account: 'key' }, { account: 'default' }]
export const HELPERS: WorldOptions[] = [{ helper: 'plain' }, { helper: 'holds' }]
export const SERVICES: WorldOptions[] = [
  { service: 'none' },
  { service: 'made' },
  { service: 'made', serviceAccount: 'other' },
  { service: 'made', serviceStart: 'idle' },
  { service: 'made', serviceChanged: true },
  { service: 'made', serviceStart: 'late' },
  { service: 'made', serviceStart: 'crashes' },
  { service: 'made', serviceStart: 'hangs' },
  { service: 'made', serviceStart: 'miscounts' },
  { service: 'made', stopMs: 90_000 },
  { service: 'waiting' },
  { service: 'waiting', serviceAccount: 'other' },
  { service: 'unloaded' },
]
/** One more thing that is true of the computer, each on top of every combination above. */
export const ALSO: WorldOptions[] = [
  {},
  { slow: true },
  { zshenv: true },
  { zshenv: true, noTmux: true },
  { savedLogin: true },
  { windows: true },
  { noTmux: true },
  { oldPlugin: true },
  { answers: false },
  { helper: 'other' },
  { record: 'none' },
  { record: 'older' },
  { record: 'unreadable' },
  { gone: 'folder' },
  { gone: 'pin' },
  { gone: 'claude' },
  { gone: 'node' },
  { gone: 'plugin' },
  { comesBack: false },
  { serviceStart: 'refuses' },
  { stuck: true },
  { recordFails: true },
  { noisyEnv: true, platform: 'darwin' },
  { reused: 'daemon' },
  { reused: 'launcher' },
  { busy: true },
  { daemonOutlives: true },
  { listFailsAfterEnd: true },
  // RESTARTFIX6: what the review of round 5 met.
  { choosesLater: 'saved' },
  { savedLogin: true, choosesLater: 'own' },
  { choosesLater: 'saved', launcherKeepsLogin: true },
  { provider: true },
  { provider: 'changed' },
  { unnamed: true },
  { nodeUpgraded: true },
  { stranger: true },
  { clockSetForward: 3 * 3_600_000 },
  { launcherDiesAsked: true },
  { serviceVanishes: true },
  { account: 'bedrock' },
  { account: 'bedrock', helper: 'bedrock-same' },
  { account: 'bedrock', helper: 'bedrock-other' },
  // RESTARTFIX7: what the review of round 6 met.
  { shellCloud: true },
  { startedWith: 'logins-off', savedLogin: true, helperLogins: 'unset' },
  { startedWith: 'own-pairing', savedLogin: true, helperLogins: 'unset' },
  { savedLogin: true, helperLogins: 'unset' },
  { savedLogin: true, helperLogins: 'unset', chosenLoginGone: true },
  { ownSecondClaude: true },
  { ownSecondClaude: 'detached' },
  { provider: true, brainServer: 'down' },
  { provider: 'changed', brainServer: 'launcher-down' },
  { brainServer: 'down' },
  { provider: true, brainServer: 'late' },
  { provider: 'changed', brainServer: 'late' },
  // RESTARTFIX8: what the review of round 7 met.
  { lane: true },
  { ownSecondClaude: 'under-launcher', lane: true },
  { otherAgent: true, claudeElsewhere: true },
  { otherAgent: 'in-its-folder' },
  { savedLogin: true, helperLogins: 'unset', loginBlocked: 'login_instructions' },
  { provider: true, providerChangesDuring: true },
  // RESTARTFIX9: what the review of round 8 met. The question in which folder a program runs is not
  // answered, at all or the first time.
  { ownSecondClaude: true, foldersFail: 1_000 },
  { ownSecondClaude: true, foldersFail: 1 },
]

/** The job's own time (lib/watcher-core.mjs OWNER_RESTART_DEADLINE_MS), which no combination may pass. */
export const JOB_MS = 170_000

/** Options that cannot be true together, or that the fake computer does not model together. */
export function possible(opts: WorldOptions): boolean {
  // The boot clock is Linux's, and this computer's services are a Mac's and Windows'.
  if (opts.clockSetForward && (opts.windows || (opts.service ?? 'none') !== 'none' || opts.platform === 'darwin')) return false
  return true
}

export type SweepResult = { runs: number; longestMs: number; tally: Record<string, number> }

/** Run every combination and hold each to the rules above. */
export async function sweep(t: TestContext, combinations: Iterable<WorldOptions>): Promise<SweepResult> {
  const tally: Record<string, number> = {}
  // SWEEP_EXAMPLES=<n> prints that many combinations of every outcome, with what the owner was told.
  const wanted = Number(process.env.SWEEP_EXAMPLES ?? 0)
  const examples: Record<string, string[]> = {}
  let current = ''
  const count = (key: string) => {
    tally[key] = (tally[key] ?? 0) + 1
    if ((examples[key] ??= []).length < wanted) examples[key]!.push(current)
  }
  const deadEnds: Record<string, number> = {}
  let runs = 0
  let longestMs = 0
  for (const given of combinations) {
    if (!possible(given)) continue
    const opts: WorldOptions = given.clockSetForward ? { ...given, platform: 'linux' } : given
    runs += 1
    const name = JSON.stringify(opts)
    const w = restartWorld(opts)
    const ranBefore = w.sessions()
    const terminal = await w.go()
    const all = `${name}: ${JSON.stringify({ state: terminal.state, message: terminal.message })}`
    current = all
    const after = w.sessions()
    const now = w.accountNow()
    const untouched = w.ended().length === 0 && w.spawns.length === 0 && w.serviceStarts().length === 0 && w.asked() === 0 && JSON.stringify(w.pids()) === JSON.stringify(w.before.pids)
    const strangers = [STRANGER_PID, STRANGER_PID - 1, ...NOT_ITS_OWN_PIDS]
    /** The very claude and connector that ran before still run. (A second claude its claude started is
     *  not the session: it may be ended for a start that then is not made.) */
    const sameSession = w.before.pids.filter((pid) => pid !== 4242 && !strangers.includes(pid) && pid !== SECOND_CLAUDE_PID).every((pid) => w.pids().includes(pid)) && ranBefore === 1
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
    /** Its launcher as the account it was started with, in its folder. */
    const ownAsMeant = now !== null && same([now.own, now.cwd], [w.meant.own, AVA])
    /** That, and its claude on the login or provider the owner's choice names now. A claude on a
     *  provider has no Claude login: the provider is its whole account, and all that is compared. */
    const onProvider = typeof w.meant.session.provider === 'string'
    /**
     * RESTARTFIX7: the owner chose another provider, and the server that holds the choice answers
     * nobody. Nothing on this computer can read what was chosen since, so the agent is held to the
     * provider it ran on, never to a guess: a Restart with nothing chosen since looks exactly the same
     * from here, and is done. (A launcher started now could not confirm its provider and starts
     * nothing, so only its own live launcher is ever asked in this state.)
     */
    const choiceUnreadable = opts.provider === 'changed' && opts.brainServer === 'down'
    const meantProvider = choiceUnreadable ? w.before.session.provider : w.meant.session.provider
    const asMeant = ownAsMeant && (onProvider ? now!.session.provider === meantProvider : same(now!.session, w.meant.session))
    longestMs = Math.max(longestMs, w.tookMs())

    assert.ok(after <= 1, `two sessions: ${all}`)
    assert.ok(w.tookMs() <= JOB_MS, `took ${w.tookMs()} ms: ${all}`)
    assert.deepEqual(w.envReads, [], `an environment was read from outside: ${all}`)
    assert.equal(w.spawns.some((s) => s.throughShell && !opts.tmuxRunsShell), false, `a start went through the person's shell: ${all}`)
    assert.equal(w.kills.some(([pid]) => strangers.includes(pid)), false, `a person's own claude was signalled: ${all}`)
    if (opts.stranger) assert.equal(w.strangerRuns(), true, `a person's own claude was ended: ${all}`)
    assert.deepEqual(w.disturbed(), [], `another person's lane, another agent or a claude elsewhere was touched: ${all}`)
    // A claude in its folder under the computer's first process could be anybody's.
    if (opts.ownSecondClaude === 'detached') assert.equal(w.kills.some(([pid]) => pid === SECOND_CLAUDE_PID), false, `a claude nothing ties to the agent was signalled: ${all}`)
    // Rule 3: the Helper's own start is compared with the record before anything is ended, so what it
    // starts never comes up as another account. Which login its claude then takes is its launcher's to
    // read (a launcher that does not is caught after, by rule 4; so is what a service brings up).
    assert.ok(w.spawns.length === 0 || now === null || asMeant || (opts.launcherKeepsLogin === true && ownAsMeant), `the Helper started it as another account: ${all}`)
    assertNoSecrets(w, name)

    const noRecord = opts.record !== undefined && opts.record !== 'own'
    if (noRecord) {
      assert.equal(terminal.message, NO_START_RECORD, all)
      assert.ok(untouched && w.kills.length === 0 && w.ran.length === 0, `no record, and something was touched: ${all}`)
      assert.equal(w.notice()?.reason, 'no_record', `no record, and the owner is not told why: ${all}`)
      count('refused: no record of this start, nothing touched')
      continue
    }
    if (opts.gone) {
      assert.equal(terminal.state, 'failed', all)
      assert.ok(untouched && w.kills.length === 0, `${opts.gone} is gone, and something was touched: ${all}`)
      assert.equal(w.notice()?.reason, 'not_started', `${opts.gone} is gone, and the owner is not told why: ${all}`)
      count('refused: what a start needs is gone, nothing touched')
      continue
    }
    // RESTARTFIX7 finding 3: every new start of its claude would refuse that login, its own launcher's
    // too. Only for an agent the saved logins are for: not one with them switched off, or pointed at a
    // pairing of its own.
    if (opts.chosenLoginGone === true && opts.savedLogin && !opts.startedWith) {
      assert.equal(terminal.state, 'failed', all)
      assert.ok(untouched && w.kills.length === 0, `the login chosen for it is gone, and something was touched: ${all}`)
      assert.equal(w.notice()?.reason, 'not_started', `the login chosen for it is gone, and the owner is not told why: ${all}`)
      count('refused: the login chosen for it is gone, nothing touched')
      continue
    }
    // RESTARTFIX8 finding 2: the same, for a login that is there and whose files cannot be carried.
    if (opts.loginBlocked && opts.savedLogin && !opts.startedWith && opts.choosesLater !== 'own') {
      assert.equal(terminal.state, 'failed', all)
      assert.ok(untouched && w.kills.length === 0, `the files of the login chosen for it cannot be carried, and something was touched: ${all}`)
      assert.deepEqual([w.notice()?.reason, w.notice()?.what], ['not_started', [opts.loginBlocked]], `the owner is not told which file: ${all}`)
      count('refused: the files of the login chosen for it cannot be carried, nothing touched')
      continue
    }
    // RESTARTFIX9 finding 2: that claude may hold up every new start, so the agent is not ended for one.
    // (Windows has no such question, and no start there waits for another claude.)
    if (opts.ownSecondClaude === true && opts.foldersFail === 1_000 && !opts.windows && w.before.pids.includes(SECOND_CLAUDE_PID)) {
      assert.equal(terminal.state, 'failed', all)
      assert.ok(untouched && w.kills.length === 0, `a claude of its own runs in a folder nobody tells, and something was touched: ${all}`)
      assert.equal(w.notice()?.reason, 'not_started', `a claude of its own runs in a folder nobody tells, and the owner is not told why: ${all}`)
      count('refused: the folder of a claude of its own is not told, nothing touched')
      continue
    }
    if (terminal.state === 'done') {
      assert.ok(after === 1 && asMeant, `done, and not as it is meant to run: ${all}`)
      assert.equal(w.notice(), null, `done, and a note of a failure is left: ${all}`)
      // Only its own live launcher, which holds its provider in memory, brings it back in that state.
      if (choiceUnreadable) assert.match(terminal.message, /via marker/, `the server names no provider, and a new launcher was started: ${all}`)
      count(choiceUnreadable ? 'done: marker, on the provider it had (the server did not say what was chosen since)' : `done: ${/via (marker|service|task|record)/.exec(terminal.message)?.[1] ?? 'other'}`)
      continue
    }
    assert.equal(terminal.state, 'failed', all)
    assert.match(terminal.message, /^not back: /, all)
    if (after === 1 && untouched) {
      assert.equal(w.notice()?.reason, 'not_started', `nothing was touched, and the owner is not told why: ${all}`)
      count('failed: left exactly as it was, with the reason')
    } else if (after === 1 && sameSession) {
      count('failed: the session that ran still runs, and something was tried')
    } else if (after === 1 && !asMeant && opts.answers === false && !/not as it was started/.test(terminal.message)) {
      // Two things are wrong with it, and the first one is said: it is up and does not answer at all.
      assert.match(terminal.message, /did not answer|did not act on the restart|no time left/, `it does not answer and the owner is not told: ${all}`)
      count('failed: it came back, as something else, and does not answer: the owner is told it does not answer')
    } else if (after === 1 && !asMeant && w.oldLauncherRuns() && /its old session would not end|could not be sure which program|another restart of it is still running|could not be read/.test(terminal.message)) {
      // The launcher that ran before could not be ended, and keeps the agent as it ran before: nothing
      // came back, and the owner is told its old session is still there.
      count('failed: its old launcher could not be ended and still runs it as before, and the owner is told so')
    } else if (after === 1 && !asMeant) {
      assert.match(terminal.message, /not as it was started/, `it does not run as it is meant to and the owner is not told: ${all}`)
      // The note says that, or why its launcher could not be replaced, which is what mends both.
      assert.ok(['not_as_started', 'not_started'].includes(w.notice()?.reason ?? ''), `no note for the owner: ${all}`)
      count('failed: it came back as something else, and the owner is told what differs')
    } else if (after === 1 && /not as it was started \(it did not report/.test(terminal.message)) {
      count('failed: it came back and did not record its start')
    } else if (after === 1) {
      count('failed: still up, and something was tried')
    } else if (ranBefore === 0) {
      count('failed: it was down and stays down, with the reason')
    } else {
      // It ran and is down now. Only after a start that was proven was really made, or because what
      // was left of it could not be ended or seen, which leaves no room for a start beside it, or
      // because its own launcher went down on being asked and the Helper could not start it.
      const nothingUp = opts.comesBack === false || ['idle', 'refuses', 'hangs', 'crashes'].includes(opts.serviceStart ?? '')
      // RESTARTFIX7: the server told the Helper which service the agent runs on, so its start was
      // proven, and then did not tell the launcher that was started: that one cannot confirm its
      // provider and starts nothing. The proof held when it was asked; the computer brought nothing up.
      const launcherUnanswered = Boolean(opts.provider) && opts.brainServer === 'launcher-down'
      const cause = opts.stuck
        ? 'its launcher would not end, even for SIGKILL'
        : opts.daemonOutlives
          ? 'its connector would not end, even for SIGKILL'
          : opts.listFailsAfterEnd
            ? 'the list of processes could not be read once its claude had ended (unknown is not down)'
            : opts.launcherDiesAsked && w.ended().length === 0 && w.spawns.length === 0 && /it went down, and |did not bring it up, and |the start failed \(.*\), and /.test(terminal.message)
              ? 'its own launcher went down when asked, and the Helper could not start it as recorded (it ended nothing itself)'
              : w.spawns.length + w.serviceStarts().length === 0
                ? `other: no start was made ${name}`
                : nothingUp
                  ? 'a start that was proven was made, and the computer brought nothing up'
                  : launcherUnanswered
                    ? 'a start that was proven was made, and the server did not tell its new launcher which service it runs on'
                    : `other ${name}`
      deadEnds[cause] = (deadEnds[cause] ?? 0) + 1
      count('failed: it ran and is down now')
    }
  }
  const lines = Object.entries(tally).sort((a, b) => b[1] - a[1]).map(([key, n]) => `${String(n).padStart(6)}  ${key}`)
  t.diagnostic(`${runs} combinations, longest job ${longestMs} ms`)
  for (const line of lines) t.diagnostic(line)
  for (const [key, rows] of Object.entries(examples)) for (const row of rows) t.diagnostic(`  e.g. ${key}: ${row}`)
  for (const [cause, n] of Object.entries(deadEnds)) t.diagnostic(`  down after a start: ${n}  ${cause}`)
  // The only ways an agent that ran ends up down: the computer brought nothing up for a start that was
  // proven, what was left of its old session could not be ended, or seen, at all, or its own launcher
  // went down on being asked. Never because the Helper ended it with nothing proven to follow.
  assert.deepEqual(Object.keys(deadEnds).filter((cause) => cause.startsWith('other')), [])
  // And never a silent one: every one of those is a failed job that says so.
  assert.equal(Object.values(deadEnds).reduce((a, b) => a + b, 0), tally['failed: it ran and is down now'] ?? 0)
  return { runs, longestMs, tally }
}
