/**
 * lib/deaf-relaunch.mjs: when hoai starts a claude again whose channel never came up.
 * Pure rules on a clock the test holds; the launcher that follows them is in hoai-core.backboot.test.ts.
 *
 * Run: npx tsx --test test/deaf-relaunch.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { CONNECT_LIMIT_MS, DEAF_RETRY_WAITS_MS, EARLY_LOOK_MS, HEARTBEAT_WAIT_MS, MAX_FREE_RELAUNCHES, connectRanOut, decideDeafRelaunch, heartbeatWaitMs, pluginStillStarting } from '../lib/deaf-relaunch.mjs'

const MIN = 60_000
const HOUR = 60 * MIN
const T0 = Date.UTC(2026, 10, 21, 18, 57, 0)
const look = (over: Record<string, unknown> = {}) =>
  decideDeafRelaunch({ now: T0, deafAtMs: T0, tries: 0, free: 0, skipped: false, budgetFreeAtMs: null, ...over } as never)

test('the connect limit is 2 minutes, and the first look comes after a slow start could still have connected', () => {
  assert.equal(CONNECT_LIMIT_MS, 2 * MIN)
  assert.equal(HEARTBEAT_WAIT_MS, 4 * MIN)
  assert.equal(heartbeatWaitMs({}), 4 * MIN)
  assert.equal(heartbeatWaitMs({ MCP_TIMEOUT: '120000' }), 4 * MIN)
  assert.equal(heartbeatWaitMs({ MCP_TIMEOUT: '5000' }), 4 * MIN, 'a shorter limit of the owner never hurries the look')
  assert.equal(heartbeatWaitMs({ MCP_TIMEOUT: '600000' }), 12 * MIN, 'a longer limit of the owner is waited out')
  assert.equal(heartbeatWaitMs({ MCP_TIMEOUT: '9999999999' }), 60 * MIN, 'never longer than an hour: a timer that long would fire at once')
  for (const junk of ['', 'soon', '-1', undefined]) assert.equal(heartbeatWaitMs({ MCP_TIMEOUT: junk }), 4 * MIN, String(junk))
})

test('a failure noted once this start could have run out of time is its own; one noted before is another session\'s', () => {
  assert.equal(EARLY_LOOK_MS, 60_000, 'the early look comes once claude\'s own connect must be over: up to a minute to reach the plugin, then the limit')
  const ranOut = (atMs: number | null, waitMs = HEARTBEAT_WAIT_MS) => connectRanOut({ failure: atMs === null ? null : { atMs }, startedAt: T0, waitMs })
  assert.equal(ranOut(T0 + CONNECT_LIMIT_MS), true)
  assert.equal(ranOut(T0 + CONNECT_LIMIT_MS + 20_000), true)
  assert.equal(ranOut(T0 + CONNECT_LIMIT_MS - 1), false)
  assert.equal(ranOut(T0 - MIN), false, 'from before this start')
  assert.equal(ranOut(null), false, 'nothing noted')
  assert.equal(ranOut(T0 + 3 * MIN, 12 * MIN), false, 'an owner\'s longer limit is not over yet')
})

test('the first deaf start is started again at once, the next ones further apart, never more than an hour, and never the last time', () => {
  assert.deepEqual(look(), { act: true, free: false, atMs: T0 })
  assert.deepEqual([...DEAF_RETRY_WAITS_MS], [0, 10 * MIN, 20 * MIN, 40 * MIN, 60 * MIN])
  for (const [tries, wait] of [[1, 10], [2, 20], [3, 40], [4, 60], [5, 60], [500, 60]] as const) {
    assert.deepEqual(look({ tries }), { act: false, free: false, atMs: T0 + wait * MIN }, `after ${tries}`)
    assert.equal(look({ tries, now: T0 + wait * MIN - 1 }).act, false, `after ${tries}, a moment early`)
    assert.equal(look({ tries, now: T0 + wait * MIN }).act, true, `after ${tries}, on time`)
  }
})

test('never more than 3 of them in an hour, whatever the hour', () => {
  const at: number[] = []
  let now = T0
  for (let tries = 0; tries < 12; tries++) {
    // Each start is looked at once its wait is over, then every minute until it is started again.
    const deafAtMs = (now += HEARTBEAT_WAIT_MS)
    for (let minutes = 0; !look({ now, deafAtMs, tries }).act; minutes++) {
      assert.ok(minutes < 24 * 60, `start ${tries + 1} comes within a day`)
      now += MIN
    }
    at.push(now)
  }
  assert.ok(now - T0 < 13 * HOUR, 'and it goes on')
  for (const start of at) assert.ok(at.filter((t) => t >= start && t - start < 60 * MIN).length <= 3, new Date(start).toISOString())
})

test('a start that never tried the plugin (the failure was still remembered) is started again at once and counts for nothing', () => {
  assert.deepEqual(look({ skipped: true, tries: 3 }), { act: true, free: true, atMs: T0 })
  assert.deepEqual(look({ skipped: true, tries: 1, budgetFreeAtMs: T0 + 30 * MIN }), { act: true, free: true, atMs: T0 }, 'a full hourly budget does not hold it')
})

test('those free starts end too: after 3 in a row the ordinary waits apply', () => {
  assert.equal(MAX_FREE_RELAUNCHES, 3)
  assert.deepEqual(look({ skipped: true, free: 3, tries: 1 }), { act: false, free: false, atMs: T0 + 10 * MIN })
})

test('a full hourly budget puts it off until the hour frees, it does not end it', () => {
  assert.deepEqual(look({ budgetFreeAtMs: T0 + 25 * MIN }), { act: false, free: false, atMs: T0 + 25 * MIN })
  assert.equal(look({ budgetFreeAtMs: T0 + 25 * MIN, now: T0 + 25 * MIN }).act, true)
  assert.equal(look({ tries: 3, budgetFreeAtMs: T0 + 25 * MIN }).atMs, T0 + 40 * MIN, 'the later of the two')
})

test('a plugin that holds the agent\'s lock is connected and still coming up: left alone, for 15 minutes at most', () => {
  const now = T0 + 6 * MIN
  const lock = { pid: 7, heartbeatAt: now - 5_000 }
  assert.equal(pluginStillStarting({ lock, startedAt: T0, now }), true)
  assert.equal(pluginStillStarting({ lock: null, startedAt: T0, now }), false)
  assert.equal(pluginStillStarting({ lock: { pid: 7, heartbeatAt: now - 61_000 }, startedAt: T0, now }), false, 'nobody holds it any more')
  assert.equal(pluginStillStarting({ lock: { pid: 7, heartbeatAt: T0 - 1 }, startedAt: T0, now: T0 + 30_000 }), false, 'the plugin of the claude before')
  const at = (ms: number) => pluginStillStarting({ lock: { pid: 7, heartbeatAt: T0 + ms }, startedAt: T0, now: T0 + ms })
  assert.equal(at(15 * MIN - 1), true)
  assert.equal(at(15 * MIN), false, 'an owner cannot reach it all that time')
})
