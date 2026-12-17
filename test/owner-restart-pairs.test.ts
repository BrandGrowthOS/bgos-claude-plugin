/**
 * RESTARTFIX6: the owner's Restart over every PAIR of conditions of the fake computer. The single sweep
 * (test/owner-restart-sweep.test.ts) puts one condition on top of each base; the review of round 5 put
 * two, and that is where a job ran to 192 s of its 170: a slow computer, a service command that hangs,
 * and a launcher that will not end, none of which is over time alone. Same rules for every combination
 * (test/helpers/restart-sweep.ts), over what runs and every service, with the plain account.
 *
 * Run: npx tsx --test test/owner-restart-pairs.test.ts
 */

import './helpers/real-os-sentinel.ts'

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ALSO, JOB_MS, RUNNING, SERVICES, sweep } from './helpers/restart-sweep.ts'
import { restartWorld, type WorldOptions } from './helpers/restart-world.ts'

/** Two conditions that set the same thing are one condition, which the single sweep has. */
const disjoint = (a: WorldOptions, b: WorldOptions) => !Object.keys(a).some((key) => key in b)

function* pairs(): Generator<WorldOptions> {
  const conditions = ALSO.filter((also) => Object.keys(also).length > 0)
  for (const running of RUNNING) {
    for (const service of SERVICES) {
      for (let i = 0; i < conditions.length; i += 1) {
        for (let j = i + 1; j < conditions.length; j += 1) {
          if (disjoint(conditions[i]!, conditions[j]!)) yield { ...running, ...service, ...conditions[i], ...conditions[j] }
        }
      }
    }
  }
}

test('every pair of conditions keeps the rules of the start record, and no job runs past its time', async (t) => {
  const { runs, longestMs } = await sweep(t, pairs())
  assert.ok(runs >= 60_000, `${runs} combinations`)
  assert.ok(longestMs <= JOB_MS, `the longest job took ${longestMs} ms`)
})

test('the job the review met at 192 s: slow, its service command hangs, its launcher will not end', async () => {
  for (const running of [{ launcher: 'acts', keepAlive: true }, { launcher: 'capped', keepAlive: true }, { launcher: 'hung', keepAlive: true }, { launcher: 'hung', keepAlive: false }] as WorldOptions[]) {
    const w = restartWorld({ runs: 'launcher', ...running, service: 'made', serviceStart: 'hangs', slow: true, stuck: true })
    const terminal = await w.go()
    const all = `${JSON.stringify(running)}: ${JSON.stringify(terminal)}`
    assert.equal(terminal.state, 'failed', all)
    assert.ok(w.tookMs() <= JOB_MS, `took ${w.tookMs()} ms: ${all}`)
    // Ending a session on this computer takes four looks at its processes, ten seconds each: the hung
    // command is cut off early enough to leave that time, and the reason is still the true one.
    assert.match(terminal.message, /^not back: the restart failed \(its old session would not end\)$/, all)
  }
})
