/**
 * RESTARTFIX5: the owner's Restart works from the agent's own start record and from nothing else.
 *
 * Four rounds rebuilt, from outside, how an agent had been started, and each review found a new way for
 * that guess to be wrong (REVIEW.md, findings 1 to 6). These are those findings as whole Restarts over a
 * fake computer (test/helpers/restart-world.ts), held to the new rule:
 *
 *   1. the agent records its own start;                        (test/hoai-start-record.test.ts)
 *   2. no record, or an older one: say so and do nothing;
 *   3. before anything is ended the record is proven to work now, the account by comparing;
 *   4. `done` only when what came back recorded the same folder and account.
 *
 * Every outcome is read off the computer (which processes run, as which account), never off what the
 * Helper says it did. The same rules over every combination: test/owner-restart-sweep.test.ts.
 *
 * Run: npx tsx --test test/owner-restart-record.test.ts
 */

import './helpers/real-os-sentinel.ts'

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { NO_START_RECORD, STARTED_FROM_RECORD_ENV, accountIdentityOf, parseStartRecord } from '../lib/start-record.mjs'
import { isOwnerRestartMarker } from '../bin/hoai-core.mjs'
import { AGENT_KEY, AVA, OLD_ROOT, OTHER_DIR, OWN_DIR, ROOT, SAVED_LOGIN_DIR, SERVICE_DIR, START_RECORD, T0, assertNoSecrets, restartWorld, type RestartWorld, type WorldOptions } from './helpers/restart-world.ts'

type Terminal = Awaited<ReturnType<RestartWorld['go']>>
const told = (w: RestartWorld, terminal: Terminal, name: string) => `${name}: ${JSON.stringify(terminal)}\n${w.logs.join('\n')}`

/** `done`: one session, the old one gone, running in the folder and as the account it was started with. */
function assertBackAsBefore(w: RestartWorld, terminal: Terminal, name: string) {
  const all = told(w, terminal, name)
  assert.equal(terminal.state, 'done', all)
  assert.equal(w.sessions(), 1, all)
  assert.equal(w.pids().some((pid) => w.before.pids.includes(pid) && pid !== 4242), false, `the old session is gone: ${all}`)
  const now = w.accountNow()!
  assert.deepEqual(now.own, w.before.own, `its launcher runs as the account it was started with: ${all}`)
  assert.deepEqual(now.session, w.before.session, `its claude runs as before: ${all}`)
  assert.equal(now.cwd, AVA, all)
  assert.ok(w.tookMs() <= 180_000, `took ${w.tookMs()} ms: ${all}`)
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
  assert.equal(w.serviceStarted(), 0, `its service started nothing: ${all}`)
  assert.doesNotMatch(terminal.message, /[a-z]+_[a-z]+/, `words, not a code: ${all}`)
  assert.ok(w.tookMs() <= 180_000, `took ${w.tookMs()} ms: ${all}`)
  assertNoSecrets(w, name)
}

// -- the rule, where nothing is wrong ----------------------------------------------------------------

test('control: a launcher that acts on the request restarts its claude itself, and done says it runs as before', async () => {
  for (const account of ['folder', 'key', 'default'] as const) {
    const w = restartWorld({ account })
    const terminal = await w.go()
    assertBackAsBefore(w, terminal, account)
    assert.match(terminal.message, /^restarted 912 via marker; it answered at /)
    assert.equal(w.asked(), 1)
    assert.deepEqual(w.spawns, [], 'its own launcher started it: the Helper started nothing')
    assert.notEqual(w.record(), w.before.record, 'it recorded its new start')
  }
})

test('control: the Helper starts an agent that is down from its record, as the account recorded, with the plugin on disk', async () => {
  const w = restartWorld({ runs: 'nothing', oldPlugin: true })
  const terminal = await w.go()
  assertBackAsBefore(w, terminal, 'down')
  assert.match(terminal.message, /^restarted 912 via record-tmux; it answered at /)
  assert.equal(w.spawns.length, 1)
  const start = w.spawns[0]!
  assert.deepEqual(start.args.slice(-3), ['/usr/bin/node', `${ROOT}/bin/hoai-core.mjs`, '--keep-alive'], 'the node of its record, the launcher of the plugin on disk, and what it was started with')
  assert.equal(start.args.includes(`${OLD_ROOT}/bin/hoai-core.mjs`), false)
  assert.deepEqual(accountIdentityOf(start.env), w.before.own, 'the account that was compared is the one handed over')
  assert.equal(start.env[STARTED_FROM_RECORD_ENV], '1')
  assert.equal(parseStartRecord(w.record(), '912')!.startedBy, 'helper', 'and the new launcher recorded who started it')
})

test('control: a claude whose launcher is gone is ended and started again from its record', async () => {
  const w = restartWorld({ runs: 'claude' })
  const terminal = await w.go()
  assertBackAsBefore(w, terminal, 'orphan')
  assert.equal(w.asked(), 0, 'nobody to ask')
  assert.equal(w.spawns.length, 1)
})

test("control: the owner's Restart restarts an agent that looks healthy and busy: no health gate, no turn hold, and it is the owner's", async () => {
  // Busy by every signal: a turn in flight, a reply owed, activity a minute ago, a job under claude.
  const w = restartWorld({ busy: true })
  const terminal = await w.go()
  assertBackAsBefore(w, terminal, 'busy')
  assert.deepEqual(terminal.steps.map((s) => `${s.kind}:${s.state}`), ['observe:ok', 'restart_agent:ok', 'verify_agent:ok'])
  assert.match(terminal.message, /^restarted 912/)
  assert.deepEqual(w.kills, [[7000, 'SIGCONT']], 'woken, and ended by its own launcher')
  assert.equal(w.planned(), 0, 'never the reconcile planner')
  // The launcher is told it is the owner's, so its three an hour do not hold it (bin/hoai-core.mjs).
  assert.deepEqual(w.askedWith().map((body) => isOwnerRestartMarker(body)), [true])
  // Not a Helper restart: the budget the sweep and the check up share is not spent, but the sweep
  // sees the restart so it does not add its own on top.
  const record = w.keepAliveRecord()
  assert.equal(record.attempts ?? 0, 0)
  assert.equal(record.lastRestartAt, new Date(T0).toISOString())
  assert.equal(record.reason, 'owner_restart')
})

test('control: a frozen claude its launcher does not bring back is woken, ended, and started again from its record', async () => {
  // The launcher has used its three relaunches this hour, ignores the request, and ends with its claude.
  const w = restartWorld({ launcher: 'capped', keepAlive: false, answers: false })
  const terminal = await w.go()
  assertBackAsBefore(w, terminal, 'frozen')
  assert.deepEqual(terminal.steps.map((s) => `${s.kind}:${s.state}`), ['observe:ok', 'restart_agent:ok', 'verify_agent:skipped', 'start_agent:ok', 'verify_agent:ok'])
  assert.deepEqual(w.kills, [[7000, 'SIGCONT'], [7000, 'SIGCONT'], [7000, 'SIGKILL']])
  assert.equal(w.spawns.length, 1)
  assert.equal(w.spawns[0]!.file, 'tmux')
  assert.ok(w.spawns[0]!.args.includes(`${ROOT}/bin/hoai-core.mjs`) && w.spawns[0]!.args.includes(AVA))
})

test('the owner Restart never starts a second session beside a live connector, nor on a process list it could not read', async () => {
  // Its claude is ended and its connector lives on: no start beside it.
  const beside = restartWorld({ launcher: 'capped', keepAlive: false, answers: false, daemonOutlives: true })
  const first = await beside.go()
  assert.equal(first.state, 'failed', told(beside, first, 'beside'))
  assert.match(first.message, /^not back: /)
  assert.deepEqual(beside.spawns, [], 'no start beside the live connector')
  // Its claude is ended, and the list cannot be read after that: unknown is not down.
  const unread = restartWorld({ launcher: 'capped', keepAlive: false, answers: false, listFailsAfterEnd: true })
  const second = await unread.go()
  assert.equal(second.state, 'failed', told(unread, second, 'unread'))
  assert.match(second.message, /^not back: /)
  assert.deepEqual(unread.spawns, [], 'unknown is not down')
})

// -- rule 2: no record, or an older one --------------------------------------------------------------

test('a restart with no record ends nothing: no signal, no start, no request, and the owner is told why', async () => {
  for (const record of ['none', 'older', 'unreadable'] as const) {
    for (const runs of ['launcher', 'claude', 'nothing'] as const) {
      for (const service of ['none', 'made', 'waiting'] as const) {
        for (const windows of [false, true]) {
          const name = `record ${record}, runs ${runs}, service ${service}${windows ? ', windows' : ''}`
          const w = restartWorld({ record, runs, service, windows, launcher: 'capped' })
          const terminal = await w.go()
          const all = told(w, terminal, name)
          assert.equal(terminal.state, 'failed', all)
          assert.equal(terminal.message, NO_START_RECORD, all)
          assert.equal(terminal.message, 'This agent started before the Helper could record how; restart it once by hand')
          assert.deepEqual(w.kills, [], `not even woken: ${all}`)
          assert.deepEqual(w.spawns, [], all)
          assert.deepEqual(w.serviceStarts(), [], all)
          assert.equal(w.asked(), 0, `its launcher was not asked: ${all}`)
          assert.deepEqual(w.pids(), w.before.pids, all)
          assert.deepEqual(w.ran, [], `nothing was run to find out more: ${all}`)
          assert.deepEqual(terminal.failedStep, { id: 'restart', kind: 'restart_agent', target: '912', message: NO_START_RECORD })
        }
      }
    }
  }
})

test("a record that is its launcher's own, but which the computer cannot tie to what runs, is not used either", async () => {
  // Its claude runs with no launcher, and is not the one the record started (another start since).
  const w = restartWorld({ runs: 'claude' })
  const record = JSON.parse(w.record()!)
  w.fs.writeFile(START_RECORD, JSON.stringify({ ...record, childPid: 6999 }))
  const terminal = await w.go()
  assert.equal(terminal.message, NO_START_RECORD, told(w, terminal, 'another claude'))
  assert.deepEqual([w.kills, w.spawns, w.asked()], [[], [], 0])
})

// -- finding 1: the person's shell start file --------------------------------------------------------

test("RESTARTFIX5 finding 1: the person's shell start file never replaces the agent's account on a start by the Helper", async () => {
  // ~/.zshenv sets folder B and its key. The launcher ends with its claude, so the Helper starts the agent.
  for (const noTmux of [false, true]) {
    for (const account of ['folder', 'default'] as const) {
      for (const runs of ['launcher', 'nothing'] as const) {
        const name = `${noTmux ? 'script' : 'tmux'}, account ${account}, runs ${runs}`
        const w = restartWorld({ zshenv: true, shell: 'zsh', noTmux, account, runs, launcher: 'capped', keepAlive: false, answers: false })
        const terminal = await w.go()
        assertBackAsBefore(w, terminal, name)
        assert.equal(w.spawns.length, 1, name)
        assert.equal(w.spawns[0]!.throughShell, false, `${name}: no shell of the person's ran the start`)
        assert.notEqual(w.accountNow()!.own!.configDir, OTHER_DIR, name)
      }
    }
  }
})

test('RESTARTFIX5 finding 1: on Linux without tmux the one step that runs a text is given /bin/sh, which reads no start file', async () => {
  const w = restartWorld({ zshenv: true, noTmux: true, launcher: 'capped', keepAlive: false, answers: false })
  assertBackAsBefore(w, await w.go(), 'script')
  const start = w.spawns[0]!
  assert.equal(start.file, 'script')
  assert.equal(start.env.SHELL, '/bin/sh')
  // The Helper's service has no SHELL of its own, so the launcher gets none either, never /bin/sh.
  assert.match(start.args[1]!, /^unset SHELL; exec '\/usr\/bin\/node' /)
})

// -- finding 2: the key read out of `ps` -------------------------------------------------------------

test("RESTARTFIX5 finding 2: the agent's key is never read out of the process list: handed on only when the Helper holds the very same one", async () => {
  for (const platform of ['darwin', 'linux'] as const) {
    // The Helper holds no key: it cannot start this agent as itself, so the agent is left as it is.
    const none = restartWorld({ platform, account: 'key', noisyEnv: true, launcher: 'capped', keepAlive: false })
    assertLeftAsItIs(none, await none.go(), `${platform}, no key`, /ANTHROPIC_API_KEY is missing/)
    assert.deepEqual(none.envReads, [], 'no environment was read from outside')
    // It holds another one: never used in place of the agent's.
    const other = restartWorld({ platform, account: 'key', noisyEnv: true, launcher: 'capped', keepAlive: false, helper: 'other' })
    assertLeftAsItIs(other, await other.go(), `${platform}, another key`, /ANTHROPIC_API_KEY is missing/)
    // It holds the same one (its hash is the record's): the agent comes back with exactly that key.
    const same = restartWorld({ platform, account: 'key', noisyEnv: true, launcher: 'capped', keepAlive: false, helper: 'holds', answers: false })
    assertBackAsBefore(same, await same.go(), `${platform}, the same key`)
    assert.equal(same.spawns[0]!.env.ANTHROPIC_API_KEY, AGENT_KEY)
    assert.deepEqual(same.envReads, [])
    // Its own launcher holds its account in memory: asked, it starts its claude again as before.
    const asked = restartWorld({ platform, account: 'key', noisyEnv: true })
    assertBackAsBefore(asked, await asked.go(), `${platform}, asked`)
    assert.deepEqual([asked.spawns.length, asked.envReads.length], [0, 0])
  }
})

test('RESTARTFIX5 finding 2: on Windows too an agent with a key is never started without it', async () => {
  const w = restartWorld({ windows: true, account: 'key', launcher: 'capped', keepAlive: false })
  assertLeftAsItIs(w, await w.go(), 'windows', /ANTHROPIC_API_KEY is missing/)
})

// -- finding 3: a way back of another account --------------------------------------------------------

test('RESTARTFIX5 finding 3: a service that did not make this start is never the way back, and what runs is not ended for it', async () => {
  // Started by hand as folder B with a key; its service was set up with folder A and waits behind it.
  for (const launcher of ['capped', 'hung'] as const) {
    for (const keepAlive of [false, true]) {
      if (launcher === 'capped' && keepAlive) continue // that one starts its claude again itself
      for (const helper of ['plain', 'holds'] as const) {
        const name = `launcher ${launcher}, keep alive ${keepAlive}, helper ${helper}`
        const w = restartWorld({ service: 'waiting', serviceAccount: 'other', account: 'key', launcher, keepAlive, helper })
        const terminal = await w.go()
        assertLeftAsItIs(w, terminal, name, /its background service did not make this start/)
        assert.match(terminal.message, /left as it is$/, name)
      }
    }
  }
  // Its own launcher is asked instead, and brings it back as it was; the service is never part of it.
  const asked = restartWorld({ service: 'waiting', serviceAccount: 'other', account: 'key' })
  assertBackAsBefore(asked, await asked.go(), 'asked')
  assert.deepEqual([asked.serviceStarts(), asked.serviceStarted()], [[], 0])
})

test('RESTARTFIX5 finding 3: the service that made the start is used only while what it starts from is unchanged', async () => {
  for (const windows of [false, true]) {
    // Unchanged: restarted through it (on Windows its launcher is asked first, as its task has no restart).
    const own = restartWorld({ service: 'made', windows, launcher: windows ? 'hung' : 'acts', answers: false })
    assertBackAsBefore(own, await own.go(), `made, windows ${windows}`)
    assert.equal(own.serviceStarts().length, 1, `windows ${windows}`)
    assert.deepEqual(own.spawns, [], 'through the service, not beside it')
    // Rewritten since: its launcher is asked, the service is not.
    const changed = restartWorld({ service: 'made', serviceChanged: true, windows })
    assertBackAsBefore(changed, await changed.go(), `changed, windows ${windows}`)
    assert.deepEqual([changed.asked(), changed.serviceStarts().length], [1, 0])
    // Rewritten, and its launcher does nothing: what runs is left as it is.
    const stuck = restartWorld({ service: 'made', serviceChanged: true, windows, launcher: 'hung' })
    assertLeftAsItIs(stuck, await stuck.go(), `changed and hung, windows ${windows}`, /its background service did not make this start/)
  }
})

test('an agent its own service runs, which the Helper could not start itself, is restarted by asking its launcher, not through the service', async () => {
  // Its key is not the Helper's to hand on: were the service to bring nothing up, nothing could start it.
  for (const serviceStart of ['ok', 'idle', 'refuses'] as const) {
    const w = restartWorld({ service: 'made', account: 'key', serviceStart })
    const terminal = await w.go()
    assertBackAsBefore(w, terminal, serviceStart)
    assert.match(terminal.message, /^restarted 912 via marker; /, serviceStart)
    assert.deepEqual([w.asked(), w.serviceStarts().length, w.spawns.length], [1, 0, 0], serviceStart)
  }
})

test('RESTARTFIX5 finding 3, rule 4: an agent its service brings back as another account is not done, and the owner is told what differs', async () => {
  // Nothing the service starts from changed, and it starts the agent in folder A now.
  const w = restartWorld({ service: 'made', serviceAccount: 'other' })
  const terminal = await w.go()
  const all = told(w, terminal, 'drift')
  assert.equal(terminal.state, 'failed', all)
  assert.equal(terminal.message, `not back: it came back, but not as it was started (its Claude folder is ${SERVICE_DIR}, not ${OWN_DIR})`, all)
  assert.equal(terminal.failedStep!.kind, 'verify_agent')
  assert.equal(w.keepAliveRecord().state, 'failed', 'never left on record as restarted')
  assertNoSecrets(w, 'drift')
})

test('rule 4: an agent that came back and did not record its new start is not done either', async () => {
  for (const over of [{}, { runs: 'nothing' }, { service: 'made' }] as WorldOptions[]) {
    const w = restartWorld({ ...over, recordFails: true })
    const terminal = await w.go()
    const all = told(w, terminal, JSON.stringify(over))
    assert.equal(terminal.state, 'failed', all)
    assert.equal(terminal.message, 'not back: it came back, but not as it was started (it did not report how it was started)', all)
    assert.equal(w.sessions(), 1, all)
    assert.equal(w.keepAliveRecord().state, 'failed', all)
  }
})

test('rule 4: what differs is told for the folder and for every setting of the account, by name and never by value', async () => {
  // A start the Helper proved, which the computer then made differently: the person's shell start file
  // is read by a start that goes through a shell after all (the fake tmux here is told to).
  const w = restartWorld({ runs: 'nothing', account: 'key', helper: 'holds', zshenv: true, tmuxRunsShell: true })
  const terminal = await w.go()
  const all = told(w, terminal, 'through a shell')
  assert.equal(terminal.state, 'failed', all)
  assert.equal(terminal.message, `not back: it came back, but not as it was started (its Claude folder is ${OTHER_DIR}, not ${OWN_DIR}; ANTHROPIC_API_KEY is another one)`, all)
  assertNoSecrets(w, 'through a shell')
})

// -- finding 4: a saved login ------------------------------------------------------------------------

test("RESTARTFIX5 finding 4: an agent on a saved login keeps its own key across a Restart", async () => {
  // Its launcher holds the agent's own key; its claude runs in the saved login the owner chose.
  const before = restartWorld({ account: 'key', savedLogin: true }).before
  assert.equal(before.session.configDir, SAVED_LOGIN_DIR)
  assert.deepEqual(before.own.keys.map((k) => k.name), ['ANTHROPIC_API_KEY'])
  // Asked: its launcher starts its claude again, and still holds the key.
  const asked = restartWorld({ account: 'key', savedLogin: true })
  assertBackAsBefore(asked, await asked.go(), 'asked')
  // Started by the Helper, which holds the same key: the new launcher has it, its claude the saved login.
  const started = restartWorld({ account: 'key', savedLogin: true, helper: 'holds', launcher: 'capped', keepAlive: false, answers: false })
  assertBackAsBefore(started, await started.go(), 'started')
  assert.equal(started.spawns.length, 1)
  assert.deepEqual(started.accountNow()!.own!.keys.map((k) => k.name), ['ANTHROPIC_API_KEY'], 'its own key is still there to switch back to')
  // The Helper does not hold it: the agent is left as it is, never started without its key.
  const left = restartWorld({ account: 'key', savedLogin: true, launcher: 'capped', keepAlive: false })
  assertLeftAsItIs(left, await left.go(), 'left', /ANTHROPIC_API_KEY is missing/)
})

// -- finding 5: what a start needs is gone -----------------------------------------------------------

test('RESTARTFIX5 finding 5: with its folder, its claude, its node or the plugin gone, a working agent is not touched at all', async () => {
  const why: Record<string, RegExp> = {
    folder: /^not back: the restart failed \(its folder \/hoai-fake-home\/person\/hoai-agents\/ava is not there any more, so its old session was left as it is\)$/,
    pin: /its folder \/hoai-fake-home\/person\/hoai-agents\/ava belongs to agent 913 now, so its old session was left as it is/,
    claude: /Claude Code \(\/agent\/bin\/claude\) does not run any more, so its old session was left as it is/,
    node: /the node it runs on \(\/usr\/bin\/node\) does not run any more, and no other node on this computer runs in its place, so its old session was left as it is/,
    plugin: /the plugin it would start from is not on disk, so its old session was left as it is/,
  }
  const setups: Array<[string, WorldOptions]> = [
    ['its own service runs it', { service: 'made' }],
    ['by hand, its service waits behind it', { service: 'waiting' }],
    ['on Windows, with its task', { service: 'made', windows: true }],
    ['by hand, no service', {}],
    ['by hand, the launcher ends with its claude', { launcher: 'capped', keepAlive: false }],
    ['only its claude runs', { runs: 'claude' }],
  ]
  for (const gone of ['folder', 'pin', 'claude', 'node', 'plugin'] as const) {
    for (const [name, over] of setups) {
      const w = restartWorld({ ...over, gone })
      const terminal = await w.go()
      assertLeftAsItIs(w, terminal, `${gone} gone, ${name}`, why[gone]!)
      assert.deepEqual(w.kills, [], `${gone} gone, ${name}: not even woken`)
      assert.equal(w.asked(), 0, `${gone} gone, ${name}: its launcher was not asked`)
      assert.deepEqual(terminal.failedStep, { id: 'restart', kind: 'restart_agent', target: '912', message: terminal.message })
    }
  }
})

test('RESTARTFIX5 finding 5: the node and the claude of the record are run, not looked at', async () => {
  const w = restartWorld({ runs: 'claude' })
  await w.go()
  assert.deepEqual(w.ran.filter((line) => line.endsWith('--version')), ['/usr/bin/node --version', '/agent/bin/claude --version'])
})

// -- finding 6: a slow computer ----------------------------------------------------------------------

test('RESTARTFIX5 finding 6: on a slow computer an agent that ran is never left down', async () => {
  // One process list takes 10 s, one question to a service 19 s. The launcher ends with its claude.
  const rows: Array<[string, WorldOptions]> = [
    ['no service', {}],
    ['its service is not loaded', { service: 'unloaded' }],
    ['its service waits behind it', { service: 'waiting' }],
  ]
  for (const [name, over] of rows) {
    for (const answers of [true, false]) {
      const w = restartWorld({ ...over, slow: true, launcher: 'capped', keepAlive: false, answers })
      const terminal = await w.go()
      const all = told(w, terminal, `${name}, answers ${answers}`)
      assert.equal(w.sessions(), 1, `one session before, one after: ${all}`)
      if (over.service) assertLeftAsItIs(w, terminal, name, /its background service did not make this start/)
      else assertBackAsBefore(w, terminal, name)
      assert.deepEqual(w.serviceStarts(), [], `no service was tried first: ${all}`)
    }
  }
})

// -- what the owner is told when a proven start does not bring it back -------------------------------

test('a start from the record that brings nothing up is told as that, in words, and is not left on record as restarted', async () => {
  for (const [over, step, message] of [
    [{ comesBack: false }, 'verify', /^not back: restarted via record-tmux, but it did not answer$/],
    [{ spawnFails: true }, 'restart', /^not back: the restart failed \(the program that starts it could not be run\)$/],
  ] as const) {
    const w = restartWorld({ runs: 'nothing', ...over })
    const terminal = await w.go()
    const all = told(w, terminal, JSON.stringify(over))
    assert.equal(terminal.state, 'failed', all)
    assert.match(terminal.message, message, all)
    assert.equal(terminal.failedStep!.id, step, all)
    assert.equal(w.keepAliveRecord().state, 'failed', all)
  }
})

test('the service that made the start, when it brings nothing up, leaves the start to the record, in time', async () => {
  for (const serviceStart of ['idle', 'refuses', 'hangs'] as const) {
    const w = restartWorld({ service: 'made', serviceStart, answers: false })
    const terminal = await w.go()
    assertBackAsBefore(w, terminal, serviceStart)
    assert.match(terminal.message, /started again via record-tmux/, serviceStart)
    assert.deepEqual([w.serviceStarts().length >= 1, w.spawns.length], [true, 1], serviceStart)
  }
  // An agent that is down, which the Helper cannot start as its account: its service may still, as
  // nothing is ended for it. When that brings nothing up either, the owner is told both.
  const w = restartWorld({ runs: 'nothing', service: 'made', serviceStart: 'idle', account: 'key' })
  const terminal = await w.go()
  assert.match(terminal.message, /^not back: its own service did not bring it up, and the Helper cannot start it as the account it runs as \(ANTHROPIC_API_KEY is missing\)$/, told(w, terminal, 'idle, no key'))
  assert.deepEqual(w.spawns, [])
  const up = restartWorld({ runs: 'nothing', service: 'made', account: 'key' })
  assertBackAsBefore(up, await up.go(), 'down, its service starts it')
  assert.deepEqual([up.serviceStarts().length, up.spawns.length], [1, 0])
})

test('a service command that never returns does not take the job past its own time, on a slow computer either', async () => {
  // The agent is down, the Helper cannot start it as its account, and its own service is the one way.
  for (const slow of [false, true]) {
    const w = restartWorld({ runs: 'nothing', service: 'made', serviceStart: 'hangs', account: 'key', slow })
    const terminal = await w.go()
    const all = told(w, terminal, `slow ${slow}`)
    assert.equal(terminal.state, 'failed', all)
    assert.match(terminal.message, /^not back: .*its own service did not start it/, all)
    assert.ok(w.tookMs() <= 170_000, `took ${w.tookMs()} ms: ${all}`)
  }
})

test('what runs is ended only when the Helper itself could start the agent as recorded, its own service or not', async () => {
  // Its launcher does nothing any more, its own service made the start, and its key is not the Helper's.
  for (const over of [{ launcher: 'hung' }, { launcher: 'capped', keepAlive: false }, { runs: 'claude' }] as WorldOptions[]) {
    for (const serviceStart of ['ok', 'idle', 'refuses'] as const) {
      const w = restartWorld({ ...over, service: 'made', account: 'key', serviceStart })
      assertLeftAsItIs(w, await w.go(), `${JSON.stringify(over)}, service ${serviceStart}`, /the Helper cannot start it as the account it runs as \(ANTHROPIC_API_KEY is missing\), so its old session was left as it is/)
    }
  }
})

test('a launcher that brought the old plugin back is replaced from the record, and one that cannot be is said to be still old', async () => {
  const w = restartWorld({ oldPlugin: true })
  const terminal = await w.go()
  assertBackAsBefore(w, terminal, 'old plugin')
  assert.match(terminal.message, /started again via record-tmux/)
  assert.equal(w.running().some((cmd) => cmd.includes(OLD_ROOT)), false)
  // The Helper cannot start it as its account: its own launcher did restart it, as before, on the old plugin.
  const kept = restartWorld({ oldPlugin: true, account: 'key' })
  const done = await kept.go()
  assertBackAsBefore(kept, done, 'old plugin, no key')
  assert.match(done.message, /^restarted 912 via marker; it answered at .*; still on plugin 0\.37\.0, not 0\.38\.4$/)
})

test('a launcher that does nothing any more is replaced only by a start the Helper can prove', async () => {
  // Even a `hoai --keep-alive` one: that it would bring its claude back is not something a hung one does.
  const left = restartWorld({ launcher: 'hung', account: 'key' })
  const terminal = await left.go()
  assertLeftAsItIs(left, terminal, 'hung, no key', /^not back: restarted via marker, but its launcher did not act on the restart, and the Helper cannot start it/)
  // With a start it can prove, the Helper ends that session and starts the agent itself.
  const w = restartWorld({ launcher: 'hung' })
  assertBackAsBefore(w, await w.go(), 'hung')
  assert.equal(w.spawns.length, 1)
})

test('a launcher that never ends is the reason on record, and nothing is started beside it', async () => {
  const w = restartWorld({ launcher: 'hung', stuck: true, answers: false })
  const terminal = await w.go()
  const all = told(w, terminal, 'stuck')
  assert.equal(terminal.state, 'failed', all)
  assert.match(terminal.message, /its old session would not end/, all)
  assert.deepEqual(w.spawns, [], all)
  // One that answers, on the old plugin its launcher brought back: the reason on record is the session
  // that would not end, not the check that passed.
  const old = restartWorld({ oldPlugin: true, stuck: true })
  const failed = await old.go()
  const both = told(old, failed, 'stuck, on the old plugin')
  assert.equal(failed.state, 'failed', both)
  assert.match(failed.message, /its old session would not end/, both)
  const verify = failed.steps.find((s) => s.id === 'verify')
  assert.deepEqual([verify.state, verify.message], ['failed', 'its old session would not end'], both)
  assert.deepEqual([old.keepAliveRecord().state, old.keepAliveRecord().reason], ['failed', 'its old session would not end'], both)
})

// -- kept from rounds 1 to 4: what was right there stays right under the record ----------------------

test("another program on a number the old session just had does not pass for the agent's new session", async () => {
  // `windows`: the start itself asks the same question there, and must not be held by that number either.
  for (const windows of [false, true]) {
    for (const over of [{ launcher: 'hung' }, { runs: 'claude' }] as WorldOptions[]) {
      for (const reused of ['daemon', 'launcher'] as const) {
        const name = `${windows ? 'windows' : 'posix'}, ${JSON.stringify(over)}, the ${reused}'s number`
        const w = restartWorld({ ...over, windows, reused })
        const terminal = await w.go()
        const all = told(w, terminal, name)
        assert.equal(terminal.state, 'done', all)
        assert.equal(w.sessions(), 1, all)
        assert.deepEqual(w.accountNow()!.own, w.before.own, all)
        assert.equal(w.spawns.length, 1, `one start: ${all}`)
      }
    }
  }
})

test('an agent its service did bring up, slow to answer, is waited for and never started a second time', async () => {
  for (const windows of [false, true]) {
    const w = restartWorld({ service: 'made', serviceStart: 'late', windows, launcher: windows ? 'hung' : 'acts' })
    const terminal = await w.go()
    assertBackAsBefore(w, terminal, `windows ${windows}`)
    assert.match(terminal.message, /via (service|task);/, `windows ${windows}`)
    assert.deepEqual([w.serviceStarts().length, w.spawns.length], [1, 0], `windows ${windows}`)
  }
})

test('a service that brings the agent up and loses it again, or says it failed when it did not', async () => {
  // Gone again 30 s later: the record starts it, with time to come up.
  const crashes = restartWorld({ service: 'made', serviceStart: 'crashes' })
  const terminal = await crashes.go()
  assertBackAsBefore(crashes, terminal, 'crashes')
  assert.match(terminal.message, /started again via record-tmux/)
  assert.equal(crashes.spawns.length, 1)
  assert.ok(crashes.leftAtSpawnMs() >= 15_000, `time to come up, ${crashes.leftAtSpawnMs()} ms`)
  // It did start, whatever the command said: never a second session beside it.
  const up = restartWorld({ service: 'made', serviceStart: 'miscounts' })
  assertBackAsBefore(up, await up.go(), 'miscounts')
  assert.deepEqual(up.spawns, [])
})

test('however long its service takes to stop the old session, the start from the record still has its time', async () => {
  // The last one never ends on its own: the whole job is 170 s.
  for (const stopMs of [1_000, 60_000, 76_000, 80_000, 90_000, 110_000, 130_000, 600_000]) {
    const w = restartWorld({ service: 'made', serviceStart: 'idle', stopMs })
    const terminal = await w.go()
    assertBackAsBefore(w, terminal, `stops in ${stopMs} ms`)
    assert.match(terminal.message, /started again via record-/, `${stopMs}`)
    assert.equal(w.spawns.length, 1, `${stopMs}`)
    assert.ok(w.leftAtSpawnMs() >= 15_000, `${stopMs}: time to come up, ${w.leftAtSpawnMs()} ms`)
    assert.ok(w.tookMs() <= 170_000, `${stopMs}: took ${w.tookMs()} ms`)
  }
  // Slow to stop, and then it does bring the agent up: never a second start.
  const slow = restartWorld({ service: 'made', stopMs: 90_000 })
  assertBackAsBefore(slow, await slow.go(), 'slow, and fine')
  assert.deepEqual([slow.serviceStarts().length, slow.spawns.length], [1, 0])
})

test('a service or task that did not start it is told in plain words; the command stays in the log', async () => {
  // Nothing runs, and the Helper cannot start the agent as its account: its own service is the one way.
  for (const [windows, plain, command] of [
    [false, 'its own service did not start it', 'launchctl kickstart'],
    [true, 'its own Windows task did not start it', 'schtasks.exe /Run'],
  ] as const) {
    const w = restartWorld({ runs: 'nothing', service: 'made', serviceStart: 'refuses', account: 'key', windows })
    const terminal = await w.go()
    const all = told(w, terminal, plain)
    assert.match(terminal.message, new RegExp(`^not back: .*${plain}`), all)
    assert.doesNotMatch(terminal.message, /[a-z]+_[a-z]+/, `words, not a code: ${all}`)
    assert.equal(terminal.failedStep!.message, terminal.message, all)
    assert.equal(w.logs.some((line) => line.includes(command)), true, all)
  }
})

test('a Restart that did not bring the agent back is failed with its step, and is never left on record as restarted', async () => {
  // Two ways not to come back: its launcher restarted it and it stays silent; the Helper's own start did.
  const rows: Array<[WorldOptions, string, RegExp]> = [
    [{ answers: false }, 'verify', /^not back: restarted via marker, but it did not answer/],
    [{ launcher: 'hung', comesBack: false }, 'verify-start', /^not back: started again via record-tmux, but it did not answer/],
  ]
  for (const [over, step, message] of rows) {
    const w = restartWorld(over)
    const terminal = await w.go()
    const all = told(w, terminal, JSON.stringify(over))
    assert.equal(terminal.state, 'failed', all)
    assert.match(terminal.message, message, all)
    assert.doesNotMatch(terminal.message, /[a-z]+_[a-z]+/, 'words, not a code')
    assert.deepEqual(terminal.failedStep, { id: step, kind: 'verify_agent', target: '912', message: terminal.message }, all)
    assert.deepEqual([w.keepAliveRecord().state, w.keepAliveRecord().reason], ['failed', 'agent_deaf_after_restart'], all)
  }
})
