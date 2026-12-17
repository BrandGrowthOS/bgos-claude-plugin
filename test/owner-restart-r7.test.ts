/**
 * RESTARTFIX7: what the review of round 6 found, as whole Restarts over the fake computer
 * (test/helpers/restart-world.ts). The rule stays: the agent records its own start, and a Restart uses
 * only that record. These are the cases round 6 broke or still missed (REVIEW.md, findings 1 to 5):
 *
 *   1. cloud settings in the agent's shell (AWS_REGION and the like) blocked the Restart of an agent on
 *      a normal Claude account: they were compared with no provider switch on;
 *   2. the saved logins switch and the pairing file path were recorded and not handed on, so the agent
 *      came back on another Claude account and the Restart said done;
 *   3. a login the owner chose for the agent, gone since: the agent was ended and stayed down, with a
 *      healthy launcher too;
 *   4. with its launcher gone, a second claude the agent itself had started kept the new one from
 *      starting;
 *   5. the provider check compared a file with itself, and a provider agent whose provider the server
 *      could not name was ended and stayed down.
 *
 * Every outcome is read off the computer (which processes run, as which account, with which
 * environment), never off what the Helper says it did.
 *
 * Run: npx tsx --test test/owner-restart-r7.test.ts
 */

import './helpers/real-os-sentinel.ts'

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { parseStartRecord } from '../lib/start-record.mjs'
import {
  AVA,
  OTHER_PROVIDER,
  OWN_DIR,
  OWN_PAIRING_PATH,
  PROVIDER,
  SAVED_LOGIN_DIR,
  SECOND_CLAUDE_PID,
  STRANGER_PID,
  assertNoSecrets,
  restartWorld,
  type RestartWorld,
  type WorldOptions,
} from './helpers/restart-world.ts'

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

/** What runs, wherever the Helper has to start the agent itself, and one where it only asks. */
const HELPER_STARTS: Array<[string, WorldOptions]> = [
  ['nothing runs', { runs: 'nothing' }],
  ['its launcher gone', { runs: 'claude' }],
  ['a launcher that does not act', { launcher: 'capped', keepAlive: false, answers: false }],
  ['a launcher on an old plugin', { oldPlugin: true }],
]

// -- finding 1: cloud settings in the agent's shell ----------------------------------------------------

test('RESTARTFIX7 finding 1: an agent on a normal Claude account whose shell sets cloud settings is restarted', async () => {
  // AWS_REGION, AWS_PROFILE, GOOGLE_CLOUD_PROJECT and the like, set for other tools. The Helper, started
  // in the background, has none of them. No provider switch is on, so none of them picks an account.
  for (const shellCloud of [true, 'switch-off'] as const) {
    for (const [how, runs] of [...HELPER_STARTS, ['its launcher alive', {}] as [string, WorldOptions]]) {
      for (const account of ['folder', 'default'] as const) {
        const name = `${how}, ${account}${shellCloud === 'switch-off' ? ', a provider switch set to 0' : ''}`
        const w = restartWorld({ shellCloud, ...runs, account })
        const terminal = await w.go()
        assertBackAsMeant(w, terminal, name)
        assert.match(terminal.message, /^restarted 912/, name)
      }
    }
  }
})

test('finding 1: the record of a normal Claude account names no cloud setting, and one on Bedrock names its own alone', async () => {
  const plain = restartWorld({ shellCloud: true })
  const record = parseStartRecord(plain.record(), '912')!
  const nameOf = (k: { name: string }) => k.name
  assert.deepEqual(record.own.keys.map(nameOf), [], 'no cloud setting is part of a normal Claude account')
  assert.deepEqual(record.session.keys.map(nameOf), [])
  // On Bedrock the AWS settings are the account. The Google and Azure ones of the same shell are not.
  const bedrock = restartWorld({ account: 'bedrock', shellCloud: true })
  const names = parseStartRecord(bedrock.record(), '912')!.own.keys.map(nameOf).sort()
  assert.deepEqual(names, ['AWS_PROFILE', 'AWS_REGION', 'CLAUDE_CODE_USE_BEDROCK'])
})

test('finding 1: with the switch on the cloud settings are still the account: another AWS profile is never started', async () => {
  for (const also of [{ runs: 'claude' }, { runs: 'nothing' }] as WorldOptions[]) {
    const w = restartWorld({ account: 'bedrock', helper: 'bedrock-other', ...also })
    const terminal = await w.go()
    assertLeftAsItIs(w, terminal, JSON.stringify(also), /the Helper cannot start it as the account it runs as \(AWS_PROFILE is missing\)/)
    assert.deepEqual([w.notice()?.what, w.notice()?.names], [['account'], ['AWS_PROFILE']])
  }
  const same = restartWorld({ account: 'bedrock', helper: 'bedrock-same', runs: 'claude' })
  assertBackAsMeant(same, await same.go(), 'same')
  assert.equal(same.spawns[0]!.env.AWS_PROFILE, 'client-a')
})

// -- finding 2: the saved logins switch and the pairing file path ---------------------------------------

test('RESTARTFIX7 finding 2: an agent started with the saved logins switched off comes back with them switched off', async () => {
  // A saved login is this computer's default, and the owner changed nothing. The Helper says nothing of
  // the saved logins in its own environment, so nothing but the record can hand the switch on.
  for (const [how, runs] of HELPER_STARTS) {
    const w = restartWorld({ startedWith: 'logins-off', savedLogin: true, helperLogins: 'unset', ...runs })
    assert.equal(w.before.session.configDir, OWN_DIR, `${how}: it runs on its own login`)
    const terminal = await w.go()
    assertBackAsMeant(w, terminal, how)
    assert.equal(w.accountNow()!.session.configDir, OWN_DIR, `${how}: its claude is on its own login, not the saved one`)
    assert.equal(w.launcherEnv()!.HOAI_HELPER_ACCOUNTS, 'false', `${how}: its launcher was started with the switch it had`)
  }
})

test('RESTARTFIX7 finding 2: an agent started with a pairing file of its own comes back with that file', async () => {
  for (const [how, runs] of HELPER_STARTS) {
    const w = restartWorld({ startedWith: 'own-pairing', savedLogin: true, helperLogins: 'unset', ...runs })
    assert.equal(w.before.session.configDir, OWN_DIR, `${how}: it runs on its own login`)
    const terminal = await w.go()
    assertBackAsMeant(w, terminal, how)
    assert.equal(w.accountNow()!.session.configDir, OWN_DIR, `${how}: its claude is on its own login, not the saved one`)
    assert.equal(w.launcherEnv()!.BGOS_CREDENTIALS_PATH, OWN_PAIRING_PATH, `${how}: its launcher was pointed at its own pairing file again`)
  }
})

test("finding 2, the other way round: the Helper's own switch is never handed on, so the agent keeps the login chosen for it", async () => {
  // The Helper has the saved logins switched off for itself; the agent does not, and runs on a saved login.
  for (const [how, runs] of HELPER_STARTS) {
    const w = restartWorld({ savedLogin: true, helperLogins: 'off', ...runs })
    assert.equal(w.before.session.configDir, SAVED_LOGIN_DIR, how)
    const terminal = await w.go()
    assertBackAsMeant(w, terminal, how)
    assert.equal(w.accountNow()!.session.configDir, SAVED_LOGIN_DIR, `${how}: its claude is on the login chosen for it`)
    assert.equal(w.launcherEnv()!.HOAI_HELPER_ACCOUNTS, undefined, `${how}: the Helper's own switch was handed on`)
  }
})

test('finding 2: done is not said when its launcher comes back without the two settings', async () => {
  // Something between the Helper and the launcher loses them. The launcher then reads the saved logins
  // as any other agent does, and its claude takes this computer's default login. Both are told: what
  // its launcher read is not what was recorded, and its claude is not on the login those settings give.
  for (const [startedWith, name] of [['logins-off', 'HOAI_HELPER_ACCOUNTS'], ['own-pairing', 'BGOS_CREDENTIALS_PATH']] as const) {
    const w = restartWorld({ startedWith, savedLogin: true, helperLogins: 'unset', runs: 'claude', startLosesLogins: true })
    const terminal = await w.go()
    const all = told(w, terminal, startedWith)
    assert.equal(terminal.state, 'failed', all)
    assert.match(terminal.message, /^not back: it came back, but not as it was started \(/, all)
    assert.equal(w.accountNow()!.session.configDir, SAVED_LOGIN_DIR, `the case: it did come back on another login: ${all}`)
    assert.deepEqual([w.notice()?.reason, w.notice()?.what, w.notice()?.names], ['not_as_started', ['logins', 'login'], [name]], all)
    assertNoSecrets(w, startedWith)
  }
})

test('finding 2: the pairing file that is handed on names no agent: in a folder that names none, nothing is ended for such a start', async () => {
  // Its folder has no pin, two agents are paired here, and it was pointed at a pairing file. The
  // launcher that keeps an agent running does not take that file for a name (it counts the pairing
  // files of the computer), so a launcher started there could not tell which agent it is.
  for (const [how, runs] of [['its launcher gone', { runs: 'claude' }], ['nothing runs', { runs: 'nothing' }]] as Array<[string, WorldOptions]>) {
    const w = restartWorld({ unnamed: true, startedWith: 'own-pairing', savedLogin: true, helperLogins: 'unset', ...runs })
    const ran = w.sessions()
    const terminal = await w.go()
    assertLeftAsItIs(w, terminal, how, /does not say which agent it is, and 2 agents are paired on this computer, so a new start there could not tell/)
    assert.equal(w.sessions(), ran, how)
    assert.deepEqual([w.notice()?.reason, w.notice()?.what], ['not_started', ['folder_unnamed']], how)
  }
})

// -- finding 3: a chosen login that is gone -------------------------------------------------------------

test('RESTARTFIX7 finding 3: a login chosen for the agent that is gone fails the proof, before anything is ended or asked', async () => {
  // Every new start of its claude would refuse that login: its own live launcher's too.
  for (const [how, runs] of [...HELPER_STARTS, ['its launcher alive and healthy', {}] as [string, WorldOptions]]) {
    const w = restartWorld({ savedLogin: true, chosenLoginGone: true, helperLogins: 'unset', ...runs })
    const ran = w.sessions()
    const terminal = await w.go()
    assertLeftAsItIs(w, terminal, how, /^not back: the restart failed \(the Claude login chosen for it is not on this computer any more/)
    assert.equal(w.sessions(), ran, how)
    assert.deepEqual([w.notice()?.reason, w.notice()?.what], ['not_started', ['login']], how)
  }
})

test('finding 3: for an agent the saved logins are not for, a login that is gone is none of its business', async () => {
  // Switched off for it, or pointed at a pairing of its own: the question is asked as ITS launcher
  // would ask it, with what its record says of the two, and for either the answer is its own login.
  for (const startedWith of ['logins-off', 'own-pairing'] as const) {
    for (const [how, runs] of [...HELPER_STARTS, ['its launcher alive', {}] as [string, WorldOptions]]) {
      const w = restartWorld({ startedWith, savedLogin: true, chosenLoginGone: true, helperLogins: 'unset', ...runs })
      assertBackAsMeant(w, await w.go(), `${startedWith}, ${how}`)
      assert.equal(w.accountNow()!.session.configDir, OWN_DIR, `${startedWith}, ${how}`)
    }
  }
})

test('finding 3: where the saved logins cannot be asked after the start, the agent is held to the login it had, never to a guess', async () => {
  // The proof asked and got an answer. After the start the question fails: that is no answer, and never
  // "its launcher's own folder". The login it ran on before is what it is held to, and it is back on it.
  for (const [how, runs] of [...HELPER_STARTS, ['its launcher alive', {}] as [string, WorldOptions]]) {
    const w = restartWorld({ savedLogin: true, chosenLoginGone: 'unreadable-later', helperLogins: 'unset', ...runs })
    const terminal = await w.go()
    const all = told(w, terminal, how)
    assert.equal(terminal.state, 'done', all)
    assert.equal(w.accountNow()!.session.configDir, SAVED_LOGIN_DIR, all)
  }
})

// -- finding 4: a second claude the agent itself started ------------------------------------------------

test('RESTARTFIX7 finding 4: with its launcher gone, a second claude the agent itself started is ended with its session', async () => {
  for (const [how, runs] of [
    ['its launcher gone', { runs: 'claude' }],
    ['its launcher gone, on a Mac', { runs: 'claude', platform: 'darwin' }],
    ['a launcher that does not act', { launcher: 'capped', keepAlive: false, answers: false }],
    ['a launcher on an old plugin', { oldPlugin: true }],
    ['its launcher gone, and its own service made the start', { runs: 'claude', service: 'made' }],
  ] as Array<[string, WorldOptions]>) {
    const w = restartWorld({ ownSecondClaude: true, ...runs })
    assert.equal(w.secondClaudeRuns(), true, how)
    const terminal = await w.go()
    assertBackAsMeant(w, terminal, how)
    assert.equal(w.secondClaudeRuns(), false, `${how}: the second claude is gone with the session that started it`)
    assert.ok(w.kills.some(([pid, signal]) => pid === SECOND_CLAUDE_PID && signal === 'SIGTERM'), `${how}: it was ended by the Helper`)
  }
})

test("finding 4: only the agent's own: a second claude nothing ties to the agent is never signalled, and holds the Restart", async () => {
  // Under the computer's first process already, it could be anybody's.
  const w = restartWorld({ ownSecondClaude: 'detached', runs: 'claude' })
  const terminal = await w.go()
  assertLeftAsItIs(w, terminal, 'detached', /^not back: the restart failed \(another Claude Code is open in its folder/)
  assert.equal(w.secondClaudeRuns(), true)
  assert.equal(w.kills.some(([pid]) => pid === SECOND_CLAUDE_PID), false)
  // And a person's own claude beside the agent's second one: the person's is never touched.
  const both = restartWorld({ ownSecondClaude: true, stranger: true, runs: 'claude' })
  const second = await both.go()
  assertLeftAsItIs(both, second, 'both', /another Claude Code is open in its folder/)
  assert.equal(both.strangerRuns(), true)
})

test('finding 4: its own live launcher is asked as before, and starts its claude again', async () => {
  const w = restartWorld({ ownSecondClaude: true })
  const terminal = await w.go()
  const all = told(w, terminal, 'live')
  assert.equal(terminal.state, 'done', all)
  assert.match(terminal.message, /^restarted 912 via marker/, all)
  assert.equal(w.sessions(), 1, all)
  assert.deepEqual(w.spawns, [], all)
})

test("finding 4: a service that did not make the start waits behind the agent's second claude, so that one is not ended for it", async () => {
  // Its launcher went down when it was asked. What still holds its folder is the second claude, and
  // behind that one waits a background service that would start the agent as an account nothing
  // recorded. Ending it would hand the agent over, so it is left, and the owner is told.
  const w = restartWorld({ ownSecondClaude: true, launcherDiesAsked: true, service: 'waiting', serviceAccount: 'other' })
  const terminal = await w.go()
  const all = told(w, terminal, 'rival')
  assert.equal(terminal.state, 'failed', all)
  assert.match(terminal.message, /^not back: restarted via marker, but it went down, and a Claude Code it started itself is still open in its folder, and its background service, which did not make this start, would start it the moment that one ends, as an account nothing recorded$/, all)
  assert.equal(w.secondClaudeRuns(), true, all)
  assert.equal(w.kills.some(([pid, signal]) => pid === SECOND_CLAUDE_PID && signal !== 'SIGCONT'), false, `it was signalled: ${all}`)
  assert.deepEqual([w.spawns, w.serviceStarts()], [[], []], all)
  assert.equal(w.accountNow(), null, `nothing came up as another account: ${all}`)
  assert.deepEqual([w.notice()?.reason, w.notice()?.what], ['not_started', ['service_rival']], all)
  assertNoSecrets(w, 'rival')
  // With no such service behind it, the second claude is ended and the agent started from its record.
  const free = restartWorld({ ownSecondClaude: true, launcherDiesAsked: true })
  assertBackAsMeant(free, await free.go(), 'free')
  assert.equal(free.secondClaudeRuns(), false)
})

test("finding 4: where its own service ends the session, the second claude is ended too, whatever that service's command said", async () => {
  // Its service made the start, so its service restarts it: it ends the launcher and everything the
  // launcher started, and its run.sh then waits for every claude in the folder to go. The second claude
  // outlives that, and nobody else ends it.
  const taken = restartWorld({ ownSecondClaude: true, service: 'made' })
  const first = await taken.go()
  assertBackAsMeant(taken, first, 'service')
  assert.match(first.message, /^restarted 912 via service/)
  assert.equal(taken.secondClaudeRuns(), false)
  // The service ended the session, brought nothing up behind the second claude, and its command
  // reported a failure. The start from the record that follows would wait for that claude as well.
  const miscounts = restartWorld({ ownSecondClaude: true, service: 'made', serviceStart: 'miscounts' })
  const second = await miscounts.go()
  assertBackAsMeant(miscounts, second, 'miscounts')
  assert.equal(miscounts.secondClaudeRuns(), false)
  assert.ok(miscounts.kills.some(([pid, signal]) => pid === SECOND_CLAUDE_PID && signal === 'SIGTERM'), 'it was ended by the Helper')
})

test('finding 4: on Windows no start waits for another claude in the folder, so the second one is left alone', async () => {
  const w = restartWorld({ windows: true, ownSecondClaude: true, runs: 'claude' })
  const terminal = await w.go()
  const all = told(w, terminal, 'windows')
  assert.equal(terminal.state, 'done', all)
  assert.equal(w.sessions(), 1, all)
  assert.equal(w.secondClaudeRuns(), true, all)
  assert.equal(w.kills.some(([pid]) => pid === SECOND_CLAUDE_PID), false, all)
})

// -- finding 5: the provider ----------------------------------------------------------------------------

test('RESTARTFIX7 finding 5: a provider agent whose provider the server cannot name is not ended', async () => {
  // A launcher started now could not confirm its provider and would start nothing.
  for (const [how, runs] of [
    ['its launcher gone', { runs: 'claude' }],
    ['a launcher that does not act', { launcher: 'capped', keepAlive: false, answers: false }],
    ['its launcher gone, and its own service made the start', { runs: 'claude', service: 'made' }],
  ] as Array<[string, WorldOptions]>) {
    const w = restartWorld({ provider: true, brainServer: 'down', ...runs })
    const terminal = await w.go()
    const all = told(w, terminal, how)
    assert.equal(terminal.state, 'failed', all)
    assert.equal(w.sessions(), 1, `${how}: its session still runs: ${all}`)
    assert.deepEqual(w.ended(), [], `${how}: nothing was ended: ${all}`)
    assert.deepEqual(w.spawns, [], `${how}: nothing was started: ${all}`)
    assert.match(terminal.message, /the server did not say which service it runs on/, all)
    assert.deepEqual([w.notice()?.reason, w.notice()?.what], ['not_started', ['provider']], all)
    assertNoSecrets(w, how)
  }
})

test('finding 5: with nothing running, its own service is not asked to start a provider agent the server cannot name', async () => {
  // Whoever starts the launcher, it gets no answer and starts nothing: a kickstart would be a start
  // that is known to fail, and the reason the owner is told would be lost behind "it did not come back".
  const w = restartWorld({ provider: true, brainServer: 'down', runs: 'nothing', service: 'made' })
  const terminal = await w.go()
  const all = told(w, terminal, 'nothing runs')
  assert.equal(terminal.state, 'failed', all)
  assert.deepEqual([w.serviceStarts(), w.spawns, w.ended()], [[], [], []], `nothing was asked, started or ended: ${all}`)
  assert.match(terminal.message, /the server did not say which service it runs on/, all)
  assert.deepEqual([w.notice()?.reason, w.notice()?.what], ['not_started', ['provider']], all)
})

test('finding 5: its own live launcher holds its provider in memory, so it is still asked and the Restart is done', async () => {
  const w = restartWorld({ provider: true, brainServer: 'down' })
  const terminal = await w.go()
  assertBackAsMeant(w, terminal, 'live')
  assert.match(terminal.message, /^restarted 912 via marker/)
})

test('finding 5: an agent on its Claude account is started as before when that server does not answer', async () => {
  for (const [how, runs] of HELPER_STARTS) {
    const w = restartWorld({ brainServer: 'down', ...runs })
    assertBackAsMeant(w, await w.go(), how)
  }
})

test('RESTARTFIX7 finding 5: the provider it came back on is held to the one the owner chose, asked of the server', async () => {
  // The owner chose another provider and pressed Restart. Its launcher could not read the new choice and
  // stayed on the one it had; the Helper could. That is not what was asked, and is not done.
  const kept = restartWorld({ provider: 'changed', brainServer: 'launcher-down' })
  const terminal = await kept.go()
  const all = told(kept, terminal, 'kept')
  assert.equal(terminal.state, 'failed', all)
  assert.equal(kept.accountNow()!.session.provider, PROVIDER, all)
  assert.match(terminal.message, /^not back: it came back, but not as it was started \(its claude runs on another provider than the one chosen for it\)$/, all)
  assert.deepEqual([kept.notice()?.reason, kept.notice()?.what], ['not_as_started', ['provider']], all)
  // The same press with a launcher that reads the choice: done, on the new provider.
  const taken = restartWorld({ provider: 'changed' })
  assertBackAsMeant(taken, await taken.go(), 'taken')
  assert.equal(taken.accountNow()!.session.provider, OTHER_PROVIDER)
})

test('finding 5: a server that did not answer before the start is asked again after it', async () => {
  // The outage was over a moment later. Its own live launcher, the only one asked while the server was
  // silent, read the newer choice and moved to it: held to the provider it had before, that would be
  // "not as it was started" for doing exactly what was asked.
  const moved = restartWorld({ provider: 'changed', brainServer: 'late' })
  assertBackAsMeant(moved, await moved.go(), 'moved')
  assert.equal(moved.accountNow()!.session.provider, OTHER_PROVIDER)
  assert.equal(moved.brainAsks().length, 2, 'asked before anything was ended, and once more after the start')
  // With nothing chosen since: done, on the provider it had.
  const same = restartWorld({ provider: true, brainServer: 'late' })
  assertBackAsMeant(same, await same.go(), 'same')
  assert.equal(same.accountNow()!.session.provider, PROVIDER)
  // With its launcher gone, no answer before the start is a no: nothing is ended for a start that would stop.
  const gone = restartWorld({ provider: 'changed', brainServer: 'late', runs: 'claude' })
  assertLeftAsItIs(gone, await gone.go(), 'gone', /the server did not say which service it runs on/)
})

test('finding 5: where the server answers nobody, the agent is held to the provider it ran on, never to a guess', async () => {
  // Nobody on this computer can read what was chosen since. A Restart with nothing chosen since looks
  // exactly the same from here: only its own live launcher is asked, and it comes back on what it had.
  for (const provider of [true, 'changed'] as const) {
    const w = restartWorld({ provider, brainServer: 'down' })
    const terminal = await w.go()
    const all = told(w, terminal, String(provider))
    assert.equal(terminal.state, 'done', all)
    assert.match(terminal.message, /^restarted 912 via marker/, all)
    assert.equal(w.accountNow()!.session.provider, PROVIDER, all)
    assert.deepEqual([w.spawns, w.serviceStarts(), w.ended().filter(([pid]) => pid === 4242)], [[], [], []], `no launcher was started or ended: ${all}`)
    assert.ok(w.brainAsks().length >= 2, `asked again after the start: ${all}`)
    assertNoSecrets(w, String(provider))
  }
})

test("finding 5: the server is asked with the agent's own pairing, and the provider's key goes nowhere", async () => {
  for (const startedWith of [undefined, 'own-pairing'] as const) {
    const w = restartWorld({ provider: true, runs: 'claude', ...(startedWith ? { startedWith } : {}) })
    const terminal = await w.go()
    assertBackAsMeant(w, terminal, String(startedWith))
    assert.equal(new Set(w.brainAsks()).size, 1, `one pairing was shown, the agent's own: ${JSON.stringify(w.brainAsks().length)}`)
    assertNoSecrets(w, String(startedWith))
  }
})
