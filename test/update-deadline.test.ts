/**
 * lib/update-deadline.mjs decideDeadlineMoment: the watcher's rule for a never idle agent past its bound. The
 * sweep's own tests (test/watcher-keepalive.test.ts, "update deadline") drive it through a whole sweep; these pin
 * the rule on its own, where a sweep would hide a hold behind its safe moment.
 *
 * Run: npx tsx --test test/update-deadline.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { buildStoppedJobs, deadlineAtMs, decideDeadlineMoment, parseStoppedJobs } from '../lib/update-deadline.mjs'

const NOW = Date.parse('2026-12-21T14:00:00.000Z')
const MIN = 60_000
const HOUR = 60 * MIN

/** A fresh daemon on the hook signal, its build staged 6 h 1 min ago, busy `quietMin` minutes ago, nothing open. */
function moment(state: Record<string, unknown> = {}, quietMin = 5, over: Record<string, unknown> = {}) {
  return decideDeadlineMoment({
    now: NOW,
    sinceMs: NOW - 6 * HOUR - MIN,
    localHour: 12,
    autoUpdateEnabled: true,
    stateFresh: true,
    state: { turnInFlight: false, turnSignal: 'hooks', pendingMessages: 0, pendingPermissions: 0, activeOperations: 0, threadWork: 0, openAsks: 0, ...state },
    activityMs: [NOW - quietMin * MIN],
    personAttached: false,
    markerPending: false,
    treeReadable: true,
    ...over,
  })
}

test('a daemon that publishes its open questions is restarted 2 min after a turn', () => {
  assert.deepEqual(moment(), { due: true, reason: 'update_deadline' })
  assert.deepEqual(moment({}, 1), { due: false, reason: 'between_turns' })
  assert.deepEqual(moment({ openAsks: 1 }), { due: false, reason: 'open_ask' })
})

test('a daemon too old to publish its open questions keeps the 10 min quiet window: an open question card it holds would be lost', () => {
  // Unknown is not none: the field is absent (null after parseAgentState).
  assert.deepEqual(moment({ openAsks: null }), { due: false, reason: 'open_ask_unknown' })
  assert.deepEqual(moment({ openAsks: undefined }, 9), { due: false, reason: 'open_ask_unknown' })
  // Ten quiet minutes is what the watcher always asked of such a daemon: then only the job held it.
  assert.deepEqual(moment({ openAsks: null }, 10), { due: true, reason: 'update_deadline' })
  // Every other hold still comes first.
  assert.deepEqual(moment({ openAsks: null, turnInFlight: true }), { due: false, reason: 'turn_in_flight' })
  assert.deepEqual(moment({ openAsks: null }, 5, { autoUpdateEnabled: false }), { due: false, reason: 'updates_disabled' })
})

test('a turn flag holds the deadline whatever the quiet: a stale flag with a job is a turn in flight (the rule both authorities use)', () => {
  assert.deepEqual(moment({ turnInFlight: true }, 3 * 60), { due: false, reason: 'turn_in_flight' })
})

test('the night bound is 01:00 to 05:59 on this computer: midnight and 06:00 are day', () => {
  const sinceMs = NOW
  assert.equal(deadlineAtMs({ sinceMs, localHour: 0 }), sinceMs + 6 * HOUR)
  assert.equal(deadlineAtMs({ sinceMs, localHour: 1 }), sinceMs + 2 * HOUR)
  assert.equal(deadlineAtMs({ sinceMs, localHour: 5 }), sinceMs + 2 * HOUR)
  assert.equal(deadlineAtMs({ sinceMs, localHour: 6 }), sinceMs + 6 * HOUR)
})

test('the jobs record names each job once, at most 10, and is read back only in its own schema', () => {
  const twice = buildStoppedJobs({ assistantId: '912', from: '0.62.0', target: '0.62.1', now: NOW, jobs: [{ command: 'python poll.py', cwd: '/w' }, { command: 'python poll.py', cwd: '/w' }, { command: 'python poll.py', cwd: '/x' }] })
  assert.deepEqual(twice.jobs, [{ command: 'python poll.py', cwd: '/w' }, { command: 'python poll.py', cwd: '/x' }])
  const many = buildStoppedJobs({ assistantId: '912', from: '0.62.0', target: '0.62.1', now: NOW, jobs: Array.from({ length: 12 }, (_, i) => ({ command: `job ${i}`, cwd: null })) })
  assert.equal(many.jobs.length, 10)
  assert.ok(parseStoppedJobs(JSON.stringify(twice), { assistantId: '912', now: NOW + MIN }))
  assert.equal(parseStoppedJobs(JSON.stringify({ ...twice, schemaVersion: 2 }), { assistantId: '912', now: NOW + MIN }), null)
})

test('an unreadable tmux answer holds it: only a person known not to be attached lets it go', () => {
  assert.deepEqual(moment({}, 5, { personAttached: null }), { due: false, reason: 'person_attached' })
  assert.deepEqual(moment({}, 5, { personAttached: true }), { due: false, reason: 'person_attached' })
})
