/**
 * RESTARTFIX8: what the review of round 7 found, as whole Restarts over the fake computer
 * (test/helpers/restart-world.ts):
 *
 *   1. on Mac and Linux a Restart ended the running claude of other people who use the agent (their
 *      lanes, which the agent's connector starts) and of another agent this one had started. Beside a
 *      background service that did not make the start it also left the agent down, with an untrue reason;
 *   2. a saved login chosen for the agent that is there, and whose start still refuses (its CLAUDE.md is
 *      a link, its settings.json is broken): the agent was ended and stayed down;
 *   3. two things no test held: a provider chosen while the Restart runs, and that nothing below the
 *      agent's own processes is ended on Windows.
 *
 * Every outcome is read off the computer, never off what the Helper says it did.
 *
 * Run: npx tsx --test test/owner-restart-r8.test.ts
 */

import './helpers/real-os-sentinel.ts'

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  AVA,
  LANE_CLAUDE_PID,
  OTHER_AGENT_CLAUDE_PID,
  OTHER_PROVIDER,
  OWN_DIR,
  PROVIDER,
  SAVED_LOGIN_DIR,
  SECOND_CLAUDE_PID,
  assertNoSecrets,
  restartWorld,
  type RestartWorld,
  type WorldOptions,
} from './helpers/restart-world.ts'

type Terminal = Awaited<ReturnType<RestartWorld['go']>>
const told = (w: RestartWorld, terminal: Terminal, name: string) => `${name}: ${JSON.stringify(terminal)}\n${w.logs.join('\n')}`

/** `done`: one session of the agent, as it is meant to run, and nothing of anybody else's touched. */
function assertBack(w: RestartWorld, terminal: Terminal, name: string) {
  const all = told(w, terminal, name)
  assert.equal(terminal.state, 'done', all)
  assert.equal(w.sessions(), 1, all)
  const now = w.accountNow()!
  assert.deepEqual([now.own, now.session, now.cwd], [w.meant.own, w.meant.session, AVA], all)
  assert.deepEqual(w.disturbed(), [], `what is not its own was ended or signalled: ${all}`)
  assert.equal(w.notice(), null, all)
  assert.ok(w.tookMs() <= 170_000, `took ${w.tookMs()} ms: ${all}`)
  assertNoSecrets(w, name)
}

/** `failed`, and everything is exactly as it was: nothing ended, nothing started, nobody asked. */
function assertLeftAsItIs(w: RestartWorld, terminal: Terminal, name: string, why: RegExp) {
  const all = told(w, terminal, name)
  assert.equal(terminal.state, 'failed', all)
  assert.match(terminal.message, why, all)
  assert.deepEqual(w.pids(), w.before.pids, `what ran still runs: ${all}`)
  assert.deepEqual([w.ended(), w.spawns, w.serviceStarts(), w.asked()], [[], [], [], 0], `something was ended, started or asked: ${all}`)
  assertNoSecrets(w, name)
}

/** Every way a Restart ends or replaces the old session, and the ones that leave that to somebody else. */
const WAYS: Array<[string, WorldOptions]> = [
  ['its launcher alive and healthy', {}],
  ['its launcher gone', { runs: 'claude' }],
  ['its launcher gone, on a Mac', { runs: 'claude', platform: 'darwin' }],
  ['a launcher that does not act', { launcher: 'capped', keepAlive: false, answers: false }],
  ['a launcher that does nothing any more', { launcher: 'hung', keepAlive: false }],
  ['a launcher on an old plugin', { oldPlugin: true }],
  ['a launcher that goes down when it is asked', { launcherDiesAsked: true }],
  ['an always-on agent on a Mac, which its own service restarts', { service: 'made' }],
  ['its service made the start, its launcher gone', { service: 'made', runs: 'claude' }],
  ["its service ends it and its command says it failed", { service: 'made', serviceStart: 'miscounts' }],
  ['its service takes the restart and brings nothing up', { service: 'made', serviceStart: 'idle' }],
  ['nothing of it runs', { runs: 'nothing' }],
]

const OTHERS: Array<[string, WorldOptions]> = [
  ["another person's lane", { lane: true }],
  ['another agent it started', { otherAgent: true }],
  ['a claude it started in another folder', { claudeElsewhere: true }],
  ['all three', { lane: true, otherAgent: true, claudeElsewhere: true }],
]

// -- finding 1: other people's sessions ------------------------------------------------------------------

test("RESTARTFIX8 finding 1: a Restart never touches another person's lane, another agent, or a claude in another folder", async () => {
  for (const [who, others] of OTHERS) {
    for (const [how, runs] of WAYS) {
      for (const windows of runs.service || runs.platform ? [false] : [false, true]) {
        const name = `${who}, ${how}${windows ? ', on Windows' : ''}`
        const w = restartWorld({ ...others, ...runs, ...(windows ? { windows } : {}) })
        if (runs.runs !== 'nothing') assert.ok(w.notItsOwn().length > 0, `the case: ${name}`)
        assertBack(w, await w.go(), name)
      }
    }
  }
})

test("RESTARTFIX8 finding 1: the agent's own second claude in its folder still goes with its session, the lane beside it does not", async () => {
  for (const [how, runs] of WAYS.filter(([, runs]) => Object.keys(runs).length > 0 && runs.runs !== 'nothing' && !runs.launcherDiesAsked)) {
    const w = restartWorld({ ownSecondClaude: true, lane: true, otherAgent: true, ...runs })
    const terminal = await w.go()
    assertBack(w, terminal, how)
    assert.equal(w.secondClaudeRuns(), false, `${how}: the second claude held up nothing: ${told(w, terminal, how)}`)
    assert.ok(w.pids().includes(LANE_CLAUDE_PID) && w.pids().includes(OTHER_AGENT_CLAUDE_PID), how)
  }
})

test('RESTARTFIX8 finding 1: a second claude its launcher started, or one the agent starts after the first look, goes with the session too', async () => {
  // Each would keep the next launcher waiting in that folder, and the agent would stay down. One that is
  // started after the first look is known for its own while its parent still runs, which is when the
  // Helper itself ends the session; under a launcher that ends its claude first, nothing says whose it is.
  const rows: WorldOptions[] = [
    { ownSecondClaude: 'under-launcher', launcher: 'capped', keepAlive: false, answers: false },
    { ownSecondClaude: 'under-launcher', launcher: 'hung', keepAlive: false },
    { ownSecondClaude: 'under-launcher', oldPlugin: true },
    { ownSecondClaude: 'started-later', runs: 'claude' },
    { ownSecondClaude: 'started-later', runs: 'claude', platform: 'darwin' },
  ]
  for (const row of rows) {
    const name = JSON.stringify(row)
    const w = restartWorld({ ...row, lane: true })
    const terminal = await w.go()
    assertBack(w, terminal, name)
    assert.ok(w.kills.some(([pid]) => pid === SECOND_CLAUDE_PID), `the case: it was there to be ended: ${told(w, terminal, name)}`)
    assert.equal(w.secondClaudeRuns(), false, told(w, terminal, name))
  }
})

test('finding 1: a computer slow to say where a program runs does not leave the agent down, or run past its time', async () => {
  // Round 8 asks that question, to end the agent's own claudes in its folder alone. It may take 30 s
  // (PROCESS_LIST_TIMEOUT_MS), also on a computer that takes 10 s for a list of its processes.
  const ways: WorldOptions[] = [
    { launcher: 'capped', keepAlive: false, answers: false }, { launcher: 'hung', keepAlive: false }, { oldPlugin: true }, { runs: 'claude' },
    { service: 'made', serviceStart: 'idle' }, { service: 'made', serviceStart: 'hangs' },
  ]
  for (const way of ways) {
    for (const slow of [false, true]) {
      for (const foldersTakeMs of [5_000, 15_000, 25_000]) {
        const w = restartWorld({ ownSecondClaude: true, slow, foldersTakeMs, ...way })
        assertBack(w, await w.go(), JSON.stringify({ ...way, slow, foldersTakeMs }))
      }
    }
  }
})

test('RESTARTFIX8 finding 1: a lane never keeps the agent down behind a service that did not make its start', async () => {
  // Its launcher went down when it was asked, and a background service that did not make this start is
  // there. Round 7 took the lane for "a Claude Code it started itself" that is "still open in its
  // folder", ended the Restart there, and the agent stayed down. A lane is never in that folder.
  for (const others of [{ lane: true }, { otherAgent: true }, { claudeElsewhere: true }] as WorldOptions[]) {
    for (const service of [{ service: 'waiting', serviceStart: 'idle' }, { service: 'unloaded' }] as WorldOptions[]) {
      const name = JSON.stringify({ ...others, ...service })
      const w = restartWorld({ ...others, ...service, launcherDiesAsked: true, serviceAccount: 'other' })
      assertBack(w, await w.go(), name)
    }
  }
})

test("RESTARTFIX8 finding 1: another agent's claude in this agent's folder is not its own: nothing is ended, and the reason is the true one", async () => {
  // Every new start of this agent would wait for that one, and only that agent's launcher may end it.
  for (const runs of [{ runs: 'claude' }, { runs: 'claude', service: 'made' }] as WorldOptions[]) {
    const w = restartWorld({ otherAgent: 'in-its-folder', ...runs })
    const terminal = await w.go()
    assertLeftAsItIs(w, terminal, JSON.stringify(runs), /^not back: the restart failed \(another Claude Code is open in its folder, and a new start would wait for that one/)
    assert.deepEqual([w.notice()?.reason, w.notice()?.what], ['not_started', ['other_claude']])
  }
})

test('RESTARTFIX8 point 4: on Windows nothing below its own is ended, also where its launcher went down by itself', async () => {
  // No start there waits for another claude in the folder, so ending one brings the agent nothing.
  for (const others of [{ ownSecondClaude: true }, { ownSecondClaude: true, lane: true }] as WorldOptions[]) {
    for (const runs of [{ launcherDiesAsked: true }, { runs: 'claude' }, { launcher: 'capped', keepAlive: false, answers: false }, { service: 'made' }] as WorldOptions[]) {
      const name = JSON.stringify({ ...others, ...runs })
      const w = restartWorld({ windows: true, ...others, ...runs })
      const terminal = await w.go()
      assertBack(w, terminal, name)
      assert.equal(w.secondClaudeRuns(), true, told(w, terminal, name))
      assert.equal(w.kills.some(([pid]) => pid === SECOND_CLAUDE_PID), false, told(w, terminal, name))
    }
  }
})

// -- finding 2: the chosen login is there, and its start still refuses -----------------------------------

const PARTS = ['login_settings', 'login_instructions', 'login_files', 'login_conversation'] as const

test('RESTARTFIX8 finding 2: a login whose files cannot be carried fails the proof, before anything is ended or asked', async () => {
  // Its own healthy launcher would refuse as well: it carries the same files at every start of its claude.
  for (const loginBlocked of PARTS) {
    for (const [how, runs] of WAYS) {
      for (const chosen of [{ savedLogin: true }, { choosesLater: 'saved' }] as WorldOptions[]) {
        const name = `${loginBlocked}, ${how}, ${JSON.stringify(chosen)}`
        const w = restartWorld({ helperLogins: 'unset', ...chosen, loginBlocked, ...runs })
        const ran = w.sessions()
        const terminal = await w.go()
        assertLeftAsItIs(w, terminal, name, /^not back: the restart failed \(a file that goes with it cannot be carried/)
        assert.equal(w.sessions(), ran, name)
        assert.deepEqual([w.notice()?.reason, w.notice()?.what, w.notice()?.touched], ['not_started', [loginBlocked], false], name)
      }
    }
  }
})

test('RESTARTFIX8 finding 2: for an agent that does not take that login, its files are none of its business', async () => {
  for (const [how, runs] of WAYS.filter(([, runs]) => !runs.service)) {
    for (const own of [{ savedLogin: true, startedWith: 'logins-off' }, { savedLogin: true, startedWith: 'own-pairing' }, { savedLogin: true, choosesLater: 'own' }] as WorldOptions[]) {
      const w = restartWorld({ helperLogins: 'unset', loginBlocked: 'login_instructions', ...own, ...runs })
      const name = `${how}, ${JSON.stringify(own)}`
      assertBack(w, await w.go(), name)
      assert.equal(w.accountNow()!.session.configDir, OWN_DIR, name)
    }
  }
  // Control: with nothing in the way the agent does come back on the login chosen for it.
  const control = restartWorld({ helperLogins: 'unset', savedLogin: true, runs: 'claude' })
  assertBack(control, await control.go(), 'control')
  assert.equal(control.accountNow()!.session.configDir, SAVED_LOGIN_DIR)
})

// -- point 3: a provider chosen while the Restart runs -----------------------------------------------------

test('RESTARTFIX8 point 3: a provider the owner chooses while the Restart runs is what the agent is held to', async () => {
  // The Helper asked first, so that it ends nothing for a start that would stop. Between that answer
  // and the start the owner chose another provider, and the launcher read the newer choice. That is
  // what was asked for: the Helper asks once more before it calls it a difference.
  for (const [how, runs] of WAYS) {
    const w = restartWorld({ provider: true, providerChangesDuring: true, ...runs })
    assert.equal(w.before.session.provider, PROVIDER, how)
    const terminal = await w.go()
    assertBack(w, terminal, how)
    assert.equal(w.accountNow()!.session.provider, OTHER_PROVIDER, `the case: it came back on the newer choice: ${how}`)
    assert.equal(w.brainAsks().length, 2, `asked before anything was ended, and once more: ${told(w, terminal, how)}`)
  }
})
