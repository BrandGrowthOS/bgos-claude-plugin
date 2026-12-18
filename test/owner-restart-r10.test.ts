/**
 * RESTARTFIX10: what the review of round 9 found, as whole Restarts over the fake computer
 * (test/helpers/restart-world.ts). Before anything is ended the Helper asks this computer in which folder
 * the claudes of everybody else run, because one that is open in the agent's folder holds up every start.
 * Round 9 asked once more when that was not answered, without a look at the clock: after a question that
 * hung for its whole 30 s, ten more were gone, and the job had none left for the start that brings the
 * agent back once its launcher has not. Round 8, which asked once, had brought it back.
 *
 * Run: npx tsx --test test/owner-restart-r10.test.ts
 */

import './helpers/real-os-sentinel.ts'

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { AVA, assertNoSecrets, restartWorld, type RestartWorld, type WorldOptions } from './helpers/restart-world.ts'
import { parseRestartNotice, restartNoticeText } from '../lib/restart-notice.mjs'

type Terminal = Awaited<ReturnType<RestartWorld['go']>>
const told = (w: RestartWorld, terminal: Terminal, name: string) => `${name}: ${JSON.stringify(terminal)}\n${w.logs.join('\n')}`
/** Longer than any question of the Helper may take: it hangs until its limit. */
const HANGS = 35_000
/** More often than any Restart asks. */
const ALWAYS = 99

/** `done`: one session of the agent, as it is meant to run, nobody else's touched, and inside the job's time. */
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

/**
 * Nothing of the agent was ended or started, and the owner is told who is in its folder. Its live
 * launcher may have been asked: it starts its claude again without that wait (rule 3, `base`).
 */
function assertStrangerSeen(w: RestartWorld, terminal: Terminal, name: string) {
  const all = told(w, terminal, name)
  assert.equal(terminal.state, 'failed', all)
  assert.match(terminal.message, /another Claude Code is open in its folder/, all)
  assert.deepEqual([w.ended(), w.spawns, w.serviceStarts()], [[], [], []], `something was ended or started: ${all}`)
  assert.equal(w.sessions(), 1, `its session does not run any more: ${all}`)
  assert.equal(w.strangerRuns(), true, all)
  assert.deepEqual([w.notice()?.reason, w.notice()?.what], ['not_started', ['other_claude']], all)
}

test('RESTARTFIX10 finding 1: where somebody else\'s Claude runs is asked twice, so one in the agent\'s folder is seen and the agent is left running', async () => {
  // Its launcher would bring nothing back, and the person's Claude in its folder would hold up every start.
  for (const platform of ['linux', 'darwin'] as const) {
    for (const [how, slow] of [
      ['the first question fails at once', { foldersFail: 1 }],
      ['the first question fails after nine seconds', { foldersFail: 1, foldersTakeMs: 9_000 }],
      // With time to spare it is asked again, for what time there is.
      ['the first question hangs, and the second one answers', { foldersTakeMs: HANGS, foldersSlowFor: 1 }],
    ] as Array<[string, WorldOptions]>) {
      for (const runs of [{ launcher: 'capped', keepAlive: false }, { launcher: 'hung', keepAlive: false }, { runs: 'claude' }] as WorldOptions[]) {
        const opts = { stranger: true, platform, ...runs, ...slow }
        const w = restartWorld(opts)
        assertStrangerSeen(w, await w.go(), `${how}: ${JSON.stringify(opts)}`)
      }
    }
  }
})

/** Somebody else's session that runs below the agent, in a folder of its own. */
const OTHERS: WorldOptions[] = [{ otherAgent: true }, { lane: true }]

test('RESTARTFIX10 finding 1: where somebody else\'s Claude runs is asked again only with time that bringing the agent back does not need', async () => {
  for (const others of OTHERS) {
    for (const [how, runs] of [
      // Its launcher has used up its restarts, so the agent goes down with its claude and the Helper starts it.
      ['a question that hangs', { launcher: 'capped', keepAlive: false, foldersTakeMs: HANGS }],
      ['a question that hangs, on a Mac', { launcher: 'capped', keepAlive: false, foldersTakeMs: HANGS, platform: 'darwin' }],
      ['a question that hangs, on a slow computer', { launcher: 'capped', keepAlive: false, foldersTakeMs: HANGS, slow: true }],
      // What its service (on a Mac) brings up goes away again, so the Helper's own start has to follow that one.
      ['a question that takes nine seconds and fails, on a slow computer', { runs: 'claude', service: 'made', serviceStart: 'crashes', slow: true, daemonOutlives: true, foldersTakeMs: 9_000, foldersFail: ALWAYS }],
    ] as Array<[string, WorldOptions]>) {
      const opts = { ...others, ...runs }
      const name = `${how}: ${JSON.stringify(opts)}`
      const w = restartWorld(opts)
      assertBack(w, await w.go(), name)
    }
  }
})

test('RESTARTFIX10 finding 3: a folder nobody tells, met after its launcher was asked, never has the owner read that nothing was ended', async () => {
  // Its launcher does not act, and its claude was ended on the way; then a claude its launcher started
  // meanwhile runs in a folder this computer does not tell, so its launcher is not replaced.
  for (const platform of ['linux', 'darwin'] as const) {
    const opts: WorldOptions = { launcher: 'capped', keepAlive: true, answers: false, claudeElsewhere: 'under-launcher-later', foldersFail: ALWAYS, platform }
    const w = restartWorld(opts)
    const terminal = await w.go()
    const all = told(w, terminal, JSON.stringify(opts))
    assert.match(terminal.message, /its launcher did not act on the restart, and this computer did not say in which folder a Claude Code the agent started itself runs/, all)
    assert.ok(w.ended().length > 0 && w.asked() === 1, `the case: its launcher was asked and its claude ended: ${all}`)
    const note = parseRestartNotice(JSON.stringify(w.notice()))!
    assert.deepEqual([note.reason, note.what, note.touched], ['not_started', ['claude_folder'], true], all)
    assert.doesNotMatch(restartNoticeText(note), /Nothing of me was ended/, all)
  }
  // Control: before anything is asked or ended, the owner does read that.
  const w = restartWorld({ runs: 'claude', ownSecondClaude: 'started-later', foldersFail: ALWAYS })
  const terminal = await w.go()
  assert.deepEqual([w.ended(), w.asked()], [[], 0], told(w, terminal, 'control'))
  assert.match(restartNoticeText(parseRestartNotice(JSON.stringify(w.notice()))!), /Nothing of me was ended\.$/)
})
