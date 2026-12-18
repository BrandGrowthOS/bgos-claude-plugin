/**
 * RESTARTFIX9: what the review of round 8 found, as whole Restarts over the fake computer
 * (test/helpers/restart-world.ts). The Helper asks this computer in which folder a claude runs that the
 * agent itself started, because only one in the agent's own folder holds up the next start and goes with
 * the session. When that question was not answered, round 8 took the claude for one that is elsewhere: it
 * was not ended and nothing was refused, so the session was ended, the new start waited for that claude
 * and gave up, and the agent stayed down. Round 7, which did not ask, had brought it back.
 *
 * Now: the question is asked once more, and without an answer nothing is ended and the owner is told.
 * Every outcome is read off the computer, never off what the Helper says it did. (The review's other
 * finding, a chosen login whose .claude.json is damaged, needs a real disk: test/helper-account-check.test.ts
 * and test/owner-restart.real.test.ts.)
 *
 * Run: npx tsx --test test/owner-restart-r9.test.ts
 */

import './helpers/real-os-sentinel.ts'

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { AVA, ELSEWHERE_CLAUDE_PID, SECOND_CLAUDE_PID, assertNoSecrets, restartWorld, type RestartWorld, type WorldOptions } from './helpers/restart-world.ts'
import { JOB_MS, RUNNING, SERVICES } from './helpers/restart-sweep.ts'
import { buildRestartNotice, parseRestartNotice, restartNoticeText } from '../lib/restart-notice.mjs'

type Terminal = Awaited<ReturnType<RestartWorld['go']>>
const told = (w: RestartWorld, terminal: Terminal, name: string) => `${name}: ${JSON.stringify(terminal)}\n${w.logs.join('\n')}`
/** More often than any Restart asks. */
const ALWAYS = 99

/** `done`: one session of the agent, as it is meant to run, and no note of a failure. */
function assertBack(w: RestartWorld, terminal: Terminal, name: string) {
  const all = told(w, terminal, name)
  assert.equal(terminal.state, 'done', all)
  assert.equal(w.sessions(), 1, all)
  const now = w.accountNow()!
  assert.deepEqual([now.own, now.session, now.cwd], [w.meant.own, w.meant.session, AVA], all)
  assert.deepEqual(w.disturbed(), [], all)
  assert.equal(w.notice(), null, all)
  assert.ok(w.tookMs() <= 170_000, `took ${w.tookMs()} ms: ${all}`)
  assertNoSecrets(w, name)
}

/** The session that ran still runs, nothing was ended or started, and the owner is told why. */
function assertKept(w: RestartWorld, terminal: Terminal, name: string, { asked = 0 } = {}) {
  const all = told(w, terminal, name)
  assert.equal(terminal.state, 'failed', all)
  assert.match(terminal.message, /^not back: .*this computer did not say in which folder a Claude Code the agent started itself runs/, all)
  assert.deepEqual(w.before.pids.filter((pid) => !w.pids().includes(pid)), [], `what ran still runs: ${all}`)
  assert.deepEqual([w.ended(), w.spawns, w.serviceStarts(), w.asked()], [[], [], [], asked], `something was ended, started or asked: ${all}`)
  assert.equal(w.sessions(), 1, all)
  assert.deepEqual([w.notice()?.reason, w.notice()?.what], ['not_started', ['claude_folder']], all)
  assertNoSecrets(w, name)
}

/** Every way a Restart ends or replaces a session that runs. */
const WAYS: Array<[string, WorldOptions]> = [
  ['its launcher gone', { runs: 'claude' }],
  ['its launcher gone, on a Mac', { runs: 'claude', platform: 'darwin' }],
  ['a launcher that does not act', { launcher: 'capped', keepAlive: false, answers: false }],
  ['a launcher that does nothing any more', { launcher: 'hung', keepAlive: false }],
  ['a launcher on an old plugin', { oldPlugin: true }],
  ['a launcher that goes down when it is asked', { launcherDiesAsked: true }],
  ['an always-on agent on a Mac, which its own service restarts', { service: 'made' }],
  ['its service made the start, its launcher gone', { service: 'made', runs: 'claude' }],
  ['its service ends it and its command says it failed', { service: 'made', serviceStart: 'miscounts' }],
  ['its service takes the restart and brings nothing up', { service: 'made', serviceStart: 'idle' }],
]
const SECOND: WorldOptions[] = [{ ownSecondClaude: true }, { ownSecondClaude: true, lane: true }, { ownSecondClaude: true, claudeElsewhere: true }]

test('RESTARTFIX9 finding 2: a folder question that fails once is asked again, and the agent comes back', async () => {
  for (const [how, runs] of WAYS) {
    for (const second of SECOND) {
      const name = `${how}, ${JSON.stringify(second)}`
      const w = restartWorld({ ...second, ...runs, foldersFail: 1 })
      const terminal = await w.go()
      assertBack(w, terminal, name)
      assert.equal(w.secondClaudeRuns(), false, `its second claude held up nothing: ${told(w, terminal, name)}`)
    }
  }
})

test('RESTARTFIX9 finding 2: a folder question that stays without an answer ends nothing, asks nobody, and the owner is told', async () => {
  // Its healthy launcher is not asked either: whether it will act, hang or go down shows only after.
  for (const [how, runs] of [...WAYS, ['its launcher alive and healthy', {}] as [string, WorldOptions]]) {
    for (const second of SECOND) {
      for (const foldersFail of [3, ALWAYS]) {
        // On Linux every program is a question of its own: three failures leave one of two answered.
        const name = `${how}, ${JSON.stringify(second)}, ${foldersFail} failures`
        const w = restartWorld({ ...second, ...runs, foldersFail })
        assertKept(w, await w.go(), name)
      }
    }
  }
})

test('RESTARTFIX9 finding 2: with no claude of its own beside the session, a folder question that fails keeps nobody waiting', async () => {
  for (const [how, runs] of [...WAYS, ['its launcher alive and healthy', {}], ['nothing of it runs', { runs: 'nothing' }]] as Array<[string, WorldOptions]>) {
    for (const beside of [{}, { lane: true, otherAgent: true }] as WorldOptions[]) {
      const w = restartWorld({ ...beside, ...runs, foldersFail: ALWAYS })
      assertBack(w, await w.go(), `${how}, ${JSON.stringify(beside)}`)
    }
  }
  // Windows has no such question at all, and no start there waits for another claude.
  for (const runs of [{ runs: 'claude' }, { launcher: 'hung', keepAlive: false }] as WorldOptions[]) {
    const w = restartWorld({ windows: true, ownSecondClaude: true, foldersFail: ALWAYS, ...runs })
    assertBack(w, await w.go(), `on Windows, ${JSON.stringify(runs)}`)
  }
})

test('RESTARTFIX9 finding 2: a claude the agent starts after the first look, whose folder nobody tells, keeps the session too', async () => {
  for (const platform of ['linux', 'darwin'] as const) {
    const w = restartWorld({ ownSecondClaude: 'started-later', runs: 'claude', platform, foldersFail: ALWAYS })
    const terminal = await w.go()
    assertKept(w, terminal, platform)
    assert.ok(w.secondClaudeRuns(), 'the case: it was started while the Restart ran')
    // One failure alone: asked again, and it goes with the session.
    const once = restartWorld({ ownSecondClaude: 'started-later', runs: 'claude', platform, foldersFail: 1 })
    assertBack(once, await once.go(), `${platform}, once`)
    assert.ok(once.kills.some(([pid]) => pid === SECOND_CLAUDE_PID), 'the case: it was there to be ended')
  }
})

test('RESTARTFIX9 finding 2: what the first look was told is not asked again, so a later failure changes nothing for it', async () => {
  for (const second of SECOND) {
    // The first look is answered (on Linux one question for each of its claudes), and nothing after it.
    const w = restartWorld({ ...second, runs: 'claude', foldersFail: ALWAYS, foldersFailFrom: second.claudeElsewhere ? 3 : 2 })
    const terminal = await w.go()
    assertBack(w, terminal, JSON.stringify(second))
    assert.equal(w.secondClaudeRuns(), false, told(w, terminal, JSON.stringify(second)))
  }
})

test('RESTARTFIX9 finding 2: with its old claude ended already, a folder nobody tells does not leave the agent down', async () => {
  // A launcher that hangs: its claude was ended for the request, and it brings nothing back. There is no
  // session left to keep by stopping here. The claude it started meanwhile sits right below that launcher,
  // so it counts as that launcher's session and goes with it, wherever it runs.
  const w = restartWorld({ launcher: 'hung', keepAlive: false, claudeElsewhere: 'under-launcher-later', foldersFail: ALWAYS })
  const terminal = await w.go()
  assertBack(w, terminal, 'hung')
  assert.ok(w.kills.some(([pid]) => pid === ELSEWHERE_CLAUDE_PID), 'the case: it was started while the Restart ran')
})

test('RESTARTFIX9 finding 2: asking again takes only time the job has to spare, however slow the question is', async () => {
  function* slowQuestions(): Generator<WorldOptions> {
    for (const running of RUNNING) {
      for (const service of SERVICES) {
        // On a Mac one question is about all the programs, on Linux each is a question of its own.
        for (const beside of [{ ownSecondClaude: 'started-later' }, { otherAgent: true, ownSecondClaude: 'started-later', platform: 'darwin' }, { stranger: true }] as WorldOptions[]) {
          for (const also of [{}, { slow: true }, { slow: true, stuck: true }, { slow: true, daemonOutlives: true }, { slow: true, comesBack: false }] as WorldOptions[]) {
            // Ten seconds is as long as the second question may take, fifteen is more than that.
            for (const foldersTakeMs of [10_000, 15_000]) {
              for (const foldersFail of [0, 1, ALWAYS]) yield { ...running, ...service, ...beside, ...also, foldersTakeMs, foldersFail }
            }
          }
        }
      }
    }
  }
  let runs = 0
  for (const opts of slowQuestions()) {
    const w = restartWorld(opts)
    const all = told(w, await w.go(), JSON.stringify(opts))
    assert.ok(w.tookMs() <= JOB_MS, `took ${w.tookMs()} ms: ${all}`)
    assert.ok(w.sessions() <= 1, `two sessions: ${all}`)
    runs += 1
  }
  assert.ok(runs >= 9_360, `${runs} combinations`)
})

test('RESTARTFIX9 finding 2: the owner reads what it is and what to do, and the Helper says so once', () => {
  const note = parseRestartNotice(JSON.stringify(buildRestartNotice({ key: 'k', at: Date.now(), reason: 'not_started', what: ['claude_folder'] })))!
  const text = restartNoticeText(note)
  assert.match(text, /^Restart from the app did not restart me\. This computer did not say in which folder a second Claude Code that I started runs, .*Press Restart again in a minute.*\. Nothing of me was ended\.$/)
  assert.doesNotMatch(text, /[\u2013\u2014]/)
})
