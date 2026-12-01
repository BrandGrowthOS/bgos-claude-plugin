import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMissionWorkingTracker } from '../lib/mission-working.ts'
import * as writeLocks from '../lib/mission-working-lock.ts'

// A goal whose write never confirmed used to stay fenced for good: a later
// working: false went through, but nothing ever removed the fence, so every
// new working: true was refused with "unconfirmed write" and the goal showed
// idle while its worker ran. These tests drive the real file gate with one
// clock shared by the tracker and the gate.

const MINUTE = 60_000
const scope = { sessionId: 'session-a', missionId: 77, goalId: 3, headers: {} }
const mission = { mission: { id: 77, status: 'active', miniGoals: [{ id: 3, done: false }] } }

function rig(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), 'working-unstick-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  let now = Date.now()
  const clock = () => now
  let lose = false
  let backend = false
  const writes: string[] = []
  const tracker = createMissionWorkingTracker({
    now: clock,
    isArmed: () => true,
    withWriteLock: writeLocks.createMissionWorkingWriteLock(root, { now: clock }),
    generation: writeLocks.createMissionWorkingGeneration(root),
    hasUnconfirmedWrite: s => writeLocks.hasUnconfirmedWorkingWrite(root, s, clock),
    patch: async (_scope, working) => {
      if (lose) {
        lose = false
        writes.push(`${working}:lost`)
        // The request went out and no answer ever came: no HTTP status.
        throw new Error('socket hang up')
      }
      writes.push(String(working))
      backend = working
      return mission
    },
  })
  const fence = join(root, `${scope.missionId}-${scope.goalId}`, 'unconfirmed-write')
  return {
    root, tracker, writes, fence,
    backend: () => backend,
    loseNext: () => { lose = true },
    advance: (ms: number) => { now += ms },
    unconfirmed: () => writeLocks.hasUnconfirmedWorkingWrite(root, scope, clock),
  }
}

test('a write that never confirms, then working false, then a held working true: the mark goes through', async t => {
  const r = rig(t)
  r.loseNext()
  await assert.rejects(r.tracker.mark({ ...scope, working: true }), /socket hang up/)
  assert.equal(existsSync(r.fence), true, 'the lost write leaves its fence')
  // Long past the time the lost request could still reach the server.
  r.advance(10 * MINUTE)
  await r.tracker.mark({ ...scope, working: false })
  await r.tracker.mark({ ...scope, working: true, holdMs: 180 * MINUTE })
  assert.equal(r.unconfirmed(), false, 'an answered working: false settled the old write')
  assert.equal(r.backend(), true, 'the held mark reaches the server')
  assert.deepEqual(r.writes, ['true:lost', 'false', 'true'])
  r.advance(MINUTE)
  await r.tracker.sweep()
  assert.equal(r.backend(), true, 'the held mark stays on')
  assert.deepEqual(r.writes, ['true:lost', 'false', 'true'])
})

test('the clear that lifted a fence leaves no clear behind for the sweep to repeat', async t => {
  const r = rig(t)
  r.loseNext()
  await assert.rejects(r.tracker.mark({ ...scope, working: true }), /socket hang up/)
  r.advance(10 * MINUTE)
  await r.tracker.mark({ ...scope, working: false })
  r.advance(MINUTE)
  await r.tracker.sweep()
  assert.deepEqual(r.writes, ['true:lost', 'false'])
})

test('a clear inside the lost write\'s time keeps the fence; a later clear lifts it', async t => {
  const r = rig(t)
  r.loseNext()
  await assert.rejects(r.tracker.mark({ ...scope, working: true }), /socket hang up/)
  r.advance(MINUTE)
  await r.tracker.mark({ ...scope, working: false })
  assert.equal(r.unconfirmed(), true, 'the lost write may still land, so its fence stays')
  await assert.rejects(r.tracker.mark({ ...scope, working: true, holdMs: 180 * MINUTE }), /unconfirmed write/i)
  // The daemon's own sweep keeps clearing; once the window has passed, the
  // next answered clear is the last word and lifts the fence.
  r.advance(10 * MINUTE)
  await r.tracker.sweep()
  assert.equal(r.unconfirmed(), false)
  await r.tracker.mark({ ...scope, working: true, holdMs: 180 * MINUTE })
  assert.equal(r.backend(), true)
})

test('a fence lapses by itself after 30 minutes, with no working false at all', async t => {
  const r = rig(t)
  r.loseNext()
  await assert.rejects(r.tracker.mark({ ...scope, working: true }), /socket hang up/)
  r.advance(29 * MINUTE)
  await assert.rejects(r.tracker.mark({ ...scope, sessionId: 'session-b', working: true }), /unconfirmed write/i)
  r.advance(2 * MINUTE)
  assert.equal(r.unconfirmed(), false)
  await r.tracker.mark({ ...scope, sessionId: 'session-b', working: true, holdMs: 180 * MINUTE })
  assert.equal(r.backend(), true)
  assert.equal(existsSync(r.fence), false, 'the lapsed fence is gone')
})

test('the refusal says when the goal can be marked again', async t => {
  const r = rig(t)
  r.loseNext()
  await assert.rejects(r.tracker.mark({ ...scope, working: true }), /socket hang up/)
  r.advance(2 * MINUTE)
  await assert.rejects(r.tracker.mark({ ...scope, working: true }),
    /unconfirmed write.*working: false.*in 3 min.*lapses in 28 min/i)
  r.advance(4 * MINUTE)
  await assert.rejects(r.tracker.mark({ ...scope, working: true }),
    /unconfirmed write.*send working: false for it, then mark it again.*lapses in 24 min/i)
})

test('a fence written by an older plugin, with no send time, ages by its file time', async t => {
  const r = rig(t)
  const gate = writeLocks.createMissionWorkingWriteLock(r.root, { now: () => Date.now() })
  const goal = { missionId: 77, goalId: 4 }
  await gate(async () => {}, goal, true)
  const fence = join(r.root, '77-4', 'unconfirmed-write')
  writeFileSync(fence, JSON.stringify({ token: 'old-plugin-write', pid: process.pid, working: true, uncertain: true }))
  const sent: boolean[] = []
  await assert.rejects(gate(async () => { sent.push(true) }, goal, true), /unconfirmed write/i)
  assert.equal(sent.length, 0, 'a fresh legacy fence still holds')
  const hourAgo = new Date(Date.now() - 60 * MINUTE)
  utimesSync(fence, hourAgo, hourAgo)
  await gate(async () => { sent.push(true) }, goal, true)
  assert.deepEqual(sent, [true], 'a legacy fence from an hour ago has lapsed')
  assert.equal(existsSync(fence), false)
})

test('a write still in flight is never dropped, however long the clock runs', async t => {
  const r = rig(t)
  let now = Date.now()
  const gate = writeLocks.createMissionWorkingWriteLock(r.root, { now: () => now, waitMs: 50 })
  const goal = { missionId: 77, goalId: 5 }
  let release!: () => void
  const barrier = new Promise<void>(resolve => { release = resolve })
  let entered = false
  const inFlight = gate(async () => { entered = true; await barrier }, goal, false)
  while (!entered) await new Promise(resolve => setTimeout(resolve, 5))
  const fence = join(r.root, '77-5', 'unconfirmed-write')
  const receipt = readFileSync(fence, 'utf8')
  now += 120 * MINUTE
  let sent = false
  try {
    await assert.rejects(gate(async () => { sent = true }, goal, false), /timed out/i)
    await assert.rejects(gate(async () => { sent = true }, goal, true), /timed out/i)
    assert.equal(sent, false, 'nothing overtakes a write that has not answered')
    assert.equal(readFileSync(fence, 'utf8'), receipt, 'its fence is untouched')
  } finally {
    release()
    await inFlight
  }
  assert.equal(existsSync(fence), false, 'its own answer removes its fence')
})

test('a clear that fails to answer keeps the old fence', async t => {
  const r = rig(t)
  r.loseNext()
  await assert.rejects(r.tracker.mark({ ...scope, working: true }), /socket hang up/)
  const before = readFileSync(r.fence, 'utf8')
  r.advance(10 * MINUTE)
  r.loseNext()
  await assert.rejects(r.tracker.mark({ ...scope, working: false }), /socket hang up/)
  assert.equal(readFileSync(r.fence, 'utf8'), before, 'only an answered clear settles the old write')
  assert.equal(r.unconfirmed(), true)
})
