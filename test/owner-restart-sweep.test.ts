/**
 * RESTARTFIX5: the owner's Restart over every combination of the fake computer
 * (test/helpers/restart-world.ts), each held to the rules that no single scenario can show hold
 * everywhere. The review of round 4 ran 7584 combinations of the old fake world; this is the same idea
 * for the start record rule.
 *
 * For every combination:
 *   - never two sessions of the agent;
 *   - no record, or an older one: the owner is told so and nothing at all is touched;
 *   - what a start needs is gone: nothing at all is touched;
 *   - `done` only with one session, in its folder, as the account it was started with;
 *   - an agent that runs afterwards as another account is never `done`, and the owner is told it differs;
 *   - a start by the Helper itself never brings the agent up as another account;
 *   - an agent that ran is left down only after a start that was proven was made and brought nothing up;
 *   - no environment is read from outside, no start goes through the person's shell;
 *   - no key and no pairing secret in anything the Helper said or wrote;
 *   - the job ends inside its own time.
 *
 * Run: npx tsx --test test/owner-restart-sweep.test.ts
 */

import './helpers/real-os-sentinel.ts'

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { NO_START_RECORD } from '../lib/start-record.mjs'
import { AVA, assertNoSecrets, restartWorld, type WorldOptions } from './helpers/restart-world.ts'

/** What runs, and how its launcher takes a request. */
const RUNNING: WorldOptions[] = [
  { runs: 'launcher', launcher: 'acts', keepAlive: true },
  { runs: 'launcher', launcher: 'acts', keepAlive: false },
  { runs: 'launcher', launcher: 'capped', keepAlive: true },
  { runs: 'launcher', launcher: 'capped', keepAlive: false },
  { runs: 'launcher', launcher: 'hung', keepAlive: true },
  { runs: 'launcher', launcher: 'hung', keepAlive: false },
  { runs: 'claude' },
  { runs: 'nothing' },
]
const ACCOUNTS: WorldOptions[] = [{ account: 'folder' }, { account: 'key' }, { account: 'default' }]
const HELPERS: WorldOptions[] = [{ helper: 'plain' }, { helper: 'holds' }]
const SERVICES: WorldOptions[] = [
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
const ALSO: WorldOptions[] = [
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
]

function* combinations(): Generator<WorldOptions> {
  for (const running of RUNNING) for (const account of ACCOUNTS) for (const helper of HELPERS) for (const service of SERVICES) for (const also of ALSO) yield { ...running, ...account, ...helper, ...service, ...also }
}

test('every combination of the fake computer keeps the rules of the start record', async (t) => {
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
  for (const opts of combinations()) {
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
    /** The very claude and connector that ran before still run. */
    const sameSession = w.before.pids.filter((pid) => pid !== 4242).every((pid) => w.pids().includes(pid)) && ranBefore === 1
    const sameAccount = now !== null && JSON.stringify([now.own, now.session, now.cwd]) === JSON.stringify([w.before.own, w.before.session, AVA])
    longestMs = Math.max(longestMs, w.tookMs())

    assert.ok(after <= 1, `two sessions: ${all}`)
    assert.ok(w.tookMs() <= 175_000, `took ${w.tookMs()} ms: ${all}`)
    assert.deepEqual(w.envReads, [], `an environment was read from outside: ${all}`)
    assert.equal(w.spawns.some((s) => s.throughShell && !opts.tmuxRunsShell), false, `a start went through the person's shell: ${all}`)
    // Rule 3: the Helper's own start is compared with the record before anything is ended, so what it
    // starts never comes up as another account. (What a service brings up is caught after, by rule 4.)
    assert.ok(w.spawns.length === 0 || now === null || sameAccount, `the Helper started it as another account: ${all}`)
    assertNoSecrets(w, name)

    const noRecord = opts.record !== undefined && opts.record !== 'own'
    if (noRecord) {
      assert.equal(terminal.message, NO_START_RECORD, all)
      assert.ok(untouched && w.kills.length === 0 && w.ran.length === 0, `no record, and something was touched: ${all}`)
      count('refused: no record of this start, nothing touched')
      continue
    }
    if (opts.gone) {
      assert.equal(terminal.state, 'failed', all)
      assert.ok(untouched && w.kills.length === 0, `${opts.gone} is gone, and something was touched: ${all}`)
      count('refused: what a start needs is gone, nothing touched')
      continue
    }
    if (terminal.state === 'done') {
      assert.ok(after === 1 && sameAccount, `done, and not as it was started: ${all}`)
      count(`done: ${/via (marker|service|task|record)/.exec(terminal.message)?.[1] ?? 'other'}`)
      continue
    }
    assert.equal(terminal.state, 'failed', all)
    assert.match(terminal.message, /^not back: /, all)
    if (after === 1 && untouched) {
      count('failed: left exactly as it was, with the reason')
    } else if (after === 1 && sameSession) {
      count('failed: the session that ran still runs, and something was tried')
    } else if (after === 1 && !sameAccount) {
      assert.match(terminal.message, /not as it was started/, `it runs as another account and the owner is not told: ${all}`)
      count('failed: it came back as another account, and the owner is told what differs')
    } else if (after === 1 && /not as it was started \(it did not report/.test(terminal.message)) {
      count('failed: it came back and did not record its start')
    } else if (after === 1) {
      count('failed: still up, and something was tried')
    } else if (ranBefore === 0) {
      count('failed: it was down and stays down, with the reason')
    } else {
      // It ran and is down now. Only after a start that was proven was really made, or because what
      // was left of it could not be ended or seen, which leaves no room for a start beside it.
      const nothingUp = opts.comesBack === false || ['idle', 'refuses', 'hangs', 'crashes'].includes(opts.serviceStart ?? '')
      const cause = opts.stuck
        ? 'its launcher would not end, even for SIGKILL'
        : opts.daemonOutlives
          ? 'its connector would not end, even for SIGKILL'
          : opts.listFailsAfterEnd
            ? 'the list of processes could not be read once its claude had ended (unknown is not down)'
            : w.spawns.length + w.serviceStarts().length === 0
              ? `other: no start was made ${name}`
              : nothingUp
                ? 'a start that was proven was made, and the computer brought nothing up'
                : `other ${name}`
      deadEnds[cause] = (deadEnds[cause] ?? 0) + 1
      count('failed: it ran and is down now')
    }
  }
  const lines = Object.entries(tally).sort((a, b) => b[1] - a[1]).map(([key, n]) => `${String(n).padStart(5)}  ${key}`)
  t.diagnostic(`${runs} combinations, longest job ${longestMs} ms`)
  for (const line of lines) t.diagnostic(line)
  for (const [key, rows] of Object.entries(examples)) for (const row of rows) t.diagnostic(`  e.g. ${key}: ${row}`)
  for (const [cause, n] of Object.entries(deadEnds)) t.diagnostic(`  down after a start: ${n}  ${cause}`)
  // The only ways an agent that ran ends up down: the computer brought nothing up for a start that was
  // proven, or what was left of its old session could not be ended, or seen, at all.
  assert.deepEqual(Object.keys(deadEnds).filter((cause) => cause.startsWith('other')), [])
  assert.ok(runs >= 7584, `${runs} combinations`)
  // And never a silent one: every one of those is a failed job that says so.
  assert.equal(Object.values(deadEnds).reduce((a, b) => a + b, 0), tally['failed: it ran and is down now'] ?? 0)
})
