/**
 * RESTARTFIX6: what the review of round 5 found on the start record rule, as whole Restarts over the fake
 * computer (test/helpers/restart-world.ts). The rule stays: the agent records its own start, and a Restart
 * uses only that record. These are the cases it broke or missed (REVIEW.md, findings 1 to 6):
 *
 *   1. the owner chose another Claude login, pressed Restart, it worked, and was reported as failed;
 *   2. an agent on a provider always came back "not as it was started" (its launcher's own bridge);
 *   3. an agent its folder does not name passed the proof, was ended, and stayed down;
 *   4. after a Node upgrade every Restart was refused, with a healthy launcher too;
 *   5. a person's own claude in the agent's folder: the agent was ended and stayed down;
 *   6. the owner never read the reason; provider settings beside the keys were not compared; a clock set
 *      forward on Linux refused every Restart; two paths had no test.
 *
 * Every outcome is read off the computer (which processes run, as which account), never off what the
 * Helper says it did. A service file changed while the launcher runs is in test/hoai-start-record.test.ts:
 * that one is the launcher's to notice.
 *
 * Run: npx tsx --test test/owner-restart-r6.test.ts
 */

import './helpers/real-os-sentinel.ts'

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { NO_START_RECORD, STARTED_FROM_RECORD_ENV, parseStartRecord } from '../lib/start-record.mjs'
import { AVA, OWN_DIR, SAVED_LOGIN_DIR, STATE_DIR, STRANGER_PID, VERSIONED_NODE, assertNoSecrets, restartWorld, type RestartWorld, type WorldOptions } from './helpers/restart-world.ts'

type Terminal = Awaited<ReturnType<RestartWorld['go']>>
const told = (w: RestartWorld, terminal: Terminal, name: string) => `${name}: ${JSON.stringify(terminal)}\n${w.logs.join('\n')}`

/** `done`: one session of the agent, the old one gone, its launcher as recorded and its claude as the owner's choice says NOW. */
function assertBackAsMeant(w: RestartWorld, terminal: Terminal, name: string) {
  const all = told(w, terminal, name)
  assert.equal(terminal.state, 'done', all)
  assert.equal(w.sessions(), 1, all)
  assert.equal(w.pids().some((pid) => w.before.pids.includes(pid) && pid !== 4242 && pid !== STRANGER_PID && pid !== STRANGER_PID - 1), false, `the old session is gone: ${all}`)
  const now = w.accountNow()!
  assert.deepEqual(now.own, w.meant.own, `its launcher runs as the account it was started with: ${all}`)
  assert.deepEqual(now.session, w.meant.session, `its claude runs on what the owner chose for it: ${all}`)
  assert.equal(now.cwd, AVA, all)
  assert.ok(w.tookMs() <= 170_000, `took ${w.tookMs()} ms: ${all}`)
  assert.equal(w.notice(), null, `nothing went wrong, so the owner is told nothing more: ${all}`)
  assertNoSecrets(w, name)
}

/** `failed`, and the agent is exactly as it was: nothing ended, nothing started, nobody asked. */
function assertLeftAsItIs(w: RestartWorld, terminal: Terminal, name: string, why: RegExp) {
  const all = told(w, terminal, name)
  assert.equal(terminal.state, 'failed', all)
  assert.match(terminal.message, why, all)
  assert.deepEqual(w.pids(), w.before.pids, `what ran still runs: ${all}`)
  assert.deepEqual(w.ended(), [], `nothing was ended: ${all}`)
  assert.deepEqual(w.spawns, [], `nothing was started: ${all}`)
  assert.deepEqual(w.serviceStarts(), [], `its service was not asked: ${all}`)
  assert.equal(w.asked(), 0, `nobody was asked: ${all}`)
  assert.doesNotMatch(terminal.message, /[a-z]+_[a-z]+/, `words, not a code: ${all}`)
  assert.ok(w.tookMs() <= 170_000, `took ${w.tookMs()} ms: ${all}`)
  assertNoSecrets(w, name)
}

// -- finding 1: the login the owner chose, not the one that ran before ---------------------------------

const CHOICES: Array<[string, WorldOptions]> = [
  ['a saved login chosen', { choosesLater: 'saved' }],
  ['its own login chosen again', { savedLogin: true, choosesLater: 'own' }],
]

test('RESTARTFIX6 finding 1: a Restart right after the owner chose another Claude login is done, on the login chosen', async () => {
  const RUNS: Array<[string, WorldOptions]> = [
    ['its launcher alive', {}],
    ['its launcher gone', { runs: 'claude' }],
    ['down', { runs: 'nothing' }],
    ['a launcher that does not act', { launcher: 'capped', keepAlive: false, answers: false }],
  ]
  for (const [choice, chosen] of CHOICES) {
    for (const [how, runs] of RUNS) {
      for (const account of ['folder', 'key'] as const) {
        const name = `${choice}, ${how}, ${account}`
        const w = restartWorld({ ...chosen, ...runs, account, helper: 'holds' })
        const terminal = await w.go()
        assertBackAsMeant(w, terminal, name)
        assert.notDeepEqual(w.accountNow()!.session, w.before.session, `${name}: the owner's choice was applied`)
        assert.equal(w.accountNow()!.session.configDir, chosen.choosesLater === 'saved' ? SAVED_LOGIN_DIR : OWN_DIR, name)
        assert.match(terminal.message, /^restarted 912/, name)
      }
    }
  }
})

test('RESTARTFIX6 finding 1: the same through its own service, and on Windows', async () => {
  for (const [choice, chosen] of CHOICES) {
    for (const also of [{ service: 'made', runs: 'nothing' }, { service: 'made' }, { windows: true, runs: 'claude' }, { windows: true }] as WorldOptions[]) {
      const name = `${choice} ${JSON.stringify(also)}`
      const w = restartWorld({ ...chosen, ...also })
      assertBackAsMeant(w, await w.go(), name)
    }
  }
})

test('finding 1, the other way round: an agent that comes back on the login it had, although the owner chose another, is not done', async () => {
  // Its launcher does not take the new choice: its claude is started on the login of before.
  for (const [choice, chosen] of CHOICES) {
    const w = restartWorld({ ...chosen, launcherKeepsLogin: true })
    const terminal = await w.go()
    const all = told(w, terminal, choice)
    assert.equal(terminal.state, 'failed', all)
    assert.match(terminal.message, /^not back: it came back, but not as it was started \(its claude runs in the Claude folder .*, not .*, the login chosen for it\)$/, all)
    assert.equal(w.notice()?.reason, 'not_as_started', all)
    assert.deepEqual(w.notice()?.what, ['login'], all)
  }
})

// -- finding 2: a provider agent ------------------------------------------------------------------------

test('RESTARTFIX6 finding 2: a provider agent started from its record is done when it runs', async () => {
  // A launcher that was not there before has a bridge of its own: another address, another token.
  const RUNS: Array<[string, WorldOptions]> = [
    ['its launcher gone', { runs: 'claude' }],
    ['down', { runs: 'nothing' }],
    ['its launcher alive', {}],
    ['by its service', { service: 'made', runs: 'nothing' }],
    ['on Windows', { windows: true, runs: 'claude' }],
  ]
  for (const [how, runs] of RUNS) {
    for (const provider of [true, 'changed'] as const) {
      const name = `${how}${provider === 'changed' ? ', and the owner chose another provider' : ''}`
      const w = restartWorld({ provider, ...runs })
      const terminal = await w.go()
      assertBackAsMeant(w, terminal, name)
      // What its launcher's own bridge handed its claude is nobody's account: it is not in the record at all.
      const record = parseStartRecord(w.record(), '912') as any
      assert.deepEqual(record.session.keys.map((k: any) => k.name).filter((n: string) => /ANTHROPIC_(BASE_URL|AUTH_TOKEN)/.test(n)), [], name)
      assert.equal(record.session.provider, w.meant.session.provider, `${name}: the record names the provider it runs on`)
      assert.ok(record.session.provider, name)
    }
  }
})

// -- finding 3: an agent its folder does not name -------------------------------------------------------

test('RESTARTFIX6 finding 3: an agent its folder does not name is not ended: a new start there could not tell which agent it is', async () => {
  for (const also of [{ runs: 'claude' }, { runs: 'claude', platform: 'darwin' }, { runs: 'nothing' }] as WorldOptions[]) {
    const name = JSON.stringify(also)
    const w = restartWorld({ unnamed: true, ...also })
    const ran = w.sessions()
    const terminal = await w.go()
    assertLeftAsItIs(w, terminal, name, /^not back: the restart failed \(its folder .* does not say which agent it is/)
    assert.equal(w.sessions(), ran, name)
    assert.equal(w.notice()?.reason, 'not_started', name)
    assert.deepEqual(w.notice()?.what, ['folder_unnamed'], name)
  }
})

test('finding 3: its own live launcher is still asked, and on Windows the hidden start names the agent itself', async () => {
  // The launcher holds which agent it is in memory: it starts its own claude again.
  const live = restartWorld({ unnamed: true })
  const first = await live.go()
  assertBackAsMeant(live, first, 'live')
  assert.match(first.message, /^restarted 912 via marker/)
  assert.deepEqual(live.spawns, [])
  // A launcher that does not act is not replaced: the Helper could not start the agent as itself.
  const capped = restartWorld({ unnamed: true, launcher: 'capped', keepAlive: false, answers: false })
  const second = await capped.go()
  assert.equal(second.state, 'failed', told(capped, second, 'capped'))
  assert.equal(capped.sessions(), 1, 'its session still runs')
  assert.deepEqual(capped.spawns, [])
  assert.deepEqual(capped.ended(), [])
  // Windows: the hidden start is given the agent's number, so its folder need not say.
  const win = restartWorld({ unnamed: true, windows: true, runs: 'claude' })
  assertBackAsMeant(win, await win.go(), 'windows')
})

// -- finding 4: a Node upgrade --------------------------------------------------------------------------

test('RESTARTFIX6 finding 4: after a Node upgrade a Restart still works: a node that runs now is proven by running it, and used', async () => {
  const live = restartWorld({ nodeUpgraded: true })
  const first = await live.go()
  assertBackAsMeant(live, first, 'live')
  assert.match(first.message, /^restarted 912 via marker/)
  for (const also of [{ runs: 'claude' }, { runs: 'nothing' }, { launcher: 'capped', keepAlive: false, answers: false }, { runs: 'claude', noTmux: true }] as WorldOptions[]) {
    const name = JSON.stringify(also)
    const w = restartWorld({ nodeUpgraded: true, ...also })
    const terminal = await w.go()
    assertBackAsMeant(w, terminal, name)
    assert.equal(w.spawns.length, 1, name)
    const words = w.spawns[0]!.args.join(' ')
    assert.equal(words.includes(VERSIONED_NODE), false, `${name}: started on the node that is gone: ${words}`)
    assert.ok(words.includes('/usr/bin/node'), `${name}: the node its own PATH finds now: ${words}`)
    assert.ok(w.ran.includes('/usr/bin/node --version'), `${name}: that node was run before anything was ended`)
  }
})

test('finding 4: with no node that runs at all, nothing is touched, as before', async () => {
  for (const also of [{}, { runs: 'claude' }] as WorldOptions[]) {
    const w = restartWorld({ nodeUpgraded: true, gone: 'node', ...also })
    const terminal = await w.go()
    assertLeftAsItIs(w, terminal, JSON.stringify(also), /does not run any more, and no other node on this computer runs in its place/)
    assert.deepEqual(w.notice()?.what, ['node'])
  }
})

// -- finding 5: a person's own claude in the agent's folder ---------------------------------------------

test("RESTARTFIX6 finding 5: with a person's own claude open in the agent's folder nothing is ended, and the owner is told", async () => {
  // Its own service waits for that claude just the same (its run.sh, and the launcher it starts).
  for (const also of [{ runs: 'claude' }, { runs: 'claude', platform: 'darwin' }, { runs: 'nothing' }, { runs: 'claude', service: 'made' }, { runs: 'nothing', service: 'made' }] as WorldOptions[]) {
    const name = JSON.stringify(also)
    const w = restartWorld({ stranger: true, ...also })
    const ran = w.sessions()
    const terminal = await w.go()
    assertLeftAsItIs(w, terminal, name, /^not back: the restart failed \(another Claude Code is open in its folder, and a new start would wait for that one/)
    assert.equal(w.sessions(), ran, name)
    assert.equal(w.strangerRuns(), true, name)
    assert.deepEqual(w.notice()?.what, ['other_claude'], name)
  }
})

test("finding 5: the person's claude is never signalled, and the agent's own launcher is still asked", async () => {
  const live = restartWorld({ stranger: true })
  const first = await live.go()
  assertBackAsMeant(live, first, 'live')
  assert.match(first.message, /^restarted 912 via marker/)
  assert.equal(live.strangerRuns(), true)
  // A launcher that does not act: its claude is not ended for a start that would only wait.
  const capped = restartWorld({ stranger: true, launcher: 'capped', keepAlive: false, answers: false })
  const second = await capped.go()
  assert.equal(second.state, 'failed', told(capped, second, 'capped'))
  assert.equal(capped.sessions(), 1)
  assert.deepEqual(capped.spawns, [])
  for (const w of [live, capped]) assert.equal(w.kills.some(([pid]) => pid === STRANGER_PID || pid === STRANGER_PID - 1), false, 'the person\'s own claude was signalled')
})

// -- finding 6, the smaller ones ------------------------------------------------------------------------

test('RESTARTFIX6 finding 6: the owner is told the reason: what the Helper leaves for the agent to say', async () => {
  const none = restartWorld({ record: 'none' })
  const first = await none.go()
  assert.equal(first.message, NO_START_RECORD)
  assert.equal(none.notice()?.reason, 'no_record', JSON.stringify(none.notice()))
  // A key the Helper does not hold: the agent is left as it is, and the setting is named, never its value.
  const key = restartWorld({ account: 'key', runs: 'claude' })
  const second = await key.go()
  assertLeftAsItIs(key, second, 'key', /ANTHROPIC_API_KEY is missing/)
  assert.deepEqual([key.notice()?.reason, key.notice()?.what, key.notice()?.names], ['not_started', ['account'], ['ANTHROPIC_API_KEY']])
  // It came back as another account: what differs is told by name.
  const other = restartWorld({ service: 'made', serviceAccount: 'other', runs: 'nothing' })
  const third = await other.go()
  assert.match(third.message, /not as it was started/, told(other, third, 'other'))
  assert.equal(other.notice()?.reason, 'not_as_started')
  assert.ok(other.notice()?.what.includes('account'), JSON.stringify(other.notice()))
  // A Restart that worked leaves nothing to say, and takes an older note away.
  const fine = restartWorld({})
  fine.fs.writeFile(`${STATE_DIR}/restart-notice.json`, '{"schemaVersion":1,"reason":"no_record"}')
  assert.equal((await fine.go()).state, 'done')
  assert.equal(fine.notice(), null)
})

test('RESTARTFIX6 finding 6: provider settings beside the keys are compared: another AWS profile is another account', async () => {
  // An agent on Bedrock as client-a, and a Helper that has client-b in its own environment.
  for (const also of [{ runs: 'claude' }, { runs: 'nothing' }] as WorldOptions[]) {
    const w = restartWorld({ account: 'bedrock', helper: 'bedrock-other', ...also })
    const terminal = await w.go()
    // The Helper's own profile is never handed on as the agent's: the agent's is one it does not hold.
    assertLeftAsItIs(w, terminal, JSON.stringify(also), /the Helper cannot start it as the account it runs as \(AWS_PROFILE is missing\)/)
    assert.deepEqual([w.notice()?.what, w.notice()?.names], [['account'], ['AWS_PROFILE']])
  }
  // The same profile: started, as the same account.
  const same = restartWorld({ account: 'bedrock', helper: 'bedrock-same', runs: 'claude' })
  assertBackAsMeant(same, await same.go(), 'same')
  assert.equal(same.spawns[0]!.env.AWS_PROFILE, 'client-a')
  assert.equal(same.spawns[0]!.env[STARTED_FROM_RECORD_ENV], '1')
})

test('RESTARTFIX6 finding 6: on Linux a clock set forward after the agent started does not refuse the Restart', async () => {
  for (const also of [{}, { runs: 'claude' }, { runs: 'nothing' }, { launcher: 'capped', keepAlive: false, answers: false }] as WorldOptions[]) {
    for (const clockSetForward of [10_000, 3 * 3_600_000]) {
      const name = `${JSON.stringify(also)} ${clockSetForward}`
      const w = restartWorld({ clockSetForward, platform: 'linux', ...also })
      assertBackAsMeant(w, await w.go(), name)
    }
  }
})

test('finding 6: the clock rule still refuses a record that is older than the launcher that runs', async () => {
  for (const clockSetForward of [0, 10_000]) {
    const w = restartWorld({ record: 'older', platform: 'linux', clockSetForward })
    const terminal = await w.go()
    assertLeftAsItIs(w, terminal, String(clockSetForward), new RegExp(`^${NO_START_RECORD}$`))
  }
})

test('an older record is refused as that wherever its folder is not what the inventory wants: it is never what a start is made from', async () => {
  // The list of agents drops a launch note whose folder is gone, names another agent, or names none
  // beside a second paired agent. The gate reads the note itself: when it was written is what counts.
  // On Windows the last of these would otherwise have been STARTED, from a record of an earlier start.
  for (const [name, opts] of [
    ['Windows, a folder that names no agent, nothing runs', { windows: true, unnamed: true, runs: 'nothing' }],
    ['a folder that names no agent, nothing runs', { unnamed: true, runs: 'nothing' }],
    ['its folder is gone, nothing runs', { gone: 'folder', runs: 'nothing' }],
    ['its folder names another agent, nothing runs', { gone: 'pin', runs: 'nothing' }],
  ] as Array<[string, WorldOptions]>) {
    const w = restartWorld({ record: 'older', ...opts })
    const terminal = await w.go()
    assertLeftAsItIs(w, terminal, name, new RegExp(`^${NO_START_RECORD}$`))
    assert.equal(w.notice()?.reason, 'no_record', name)
  }
})

// -- finding 6: the two paths that had no test ----------------------------------------------------------

test('finding 6, missing test: an agent that goes down after it was asked, and that the Helper cannot start, is told as that and nothing is started', async () => {
  // Its launcher ends its claude for the request and ends itself. The Helper does not hold its key.
  const w = restartWorld({ account: 'key', helper: 'plain', keepAlive: false, launcherDiesAsked: true })
  const terminal = await w.go()
  const all = told(w, terminal, 'went down')
  assert.equal(terminal.state, 'failed', all)
  assert.match(terminal.message, /^not back: restarted via marker, but it went down, and the Helper cannot start it as the account it runs as \(ANTHROPIC_API_KEY is missing\)$/, all)
  assert.deepEqual(w.spawns, [], `nothing was started without its key: ${all}`)
  assert.equal(w.sessions(), 0, all)
  assert.equal(w.keepAliveRecord().state, 'failed', all)
  assert.deepEqual([w.notice()?.reason, w.notice()?.what], ['not_started', ['account']], all)
  assertNoSecrets(w, 'went down')
  // The same agent with a Helper that holds its key is started again from its record.
  const held = restartWorld({ account: 'key', helper: 'holds', keepAlive: false, launcherDiesAsked: true })
  assertBackAsMeant(held, await held.go(), 'held')
  assert.equal(held.spawns.length, 1)
})

test('finding 6, missing test: a service that is gone by the time it is asked is never replaced by a guessed start', async () => {
  for (const runs of ['claude', 'nothing'] as const) {
    const w = restartWorld({ service: 'made', runs, serviceVanishes: true })
    const terminal = await w.go()
    const all = told(w, terminal, runs)
    if (runs === 'claude') {
      // The Helper looked at the service, and it was taken away before it was used.
      assertBackAsMeant(w, terminal, runs)
      assert.match(terminal.message, /^restarted 912: started again via record-tmux/, all)
      assert.deepEqual(w.serviceStarts(), [], `a service that is not there was asked: ${all}`)
      assert.equal(w.spawns.length, 1, all)
      // Only ever the start that was proven: its record's, marked as the Helper's.
      assert.equal(w.spawns[0]!.env[STARTED_FROM_RECORD_ENV], '1', all)
    } else {
      // Nothing ran, so nothing was looked at in between: its service made the start again.
      assertBackAsMeant(w, terminal, runs)
    }
  }
})
