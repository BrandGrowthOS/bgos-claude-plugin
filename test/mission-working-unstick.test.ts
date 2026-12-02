import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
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
    root, tracker, writes, fence, clock,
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

test('with no write at all, the clear a lost write owes lapses after 30 minutes', async t => {
  const r = rig(t)
  r.loseNext()
  await assert.rejects(r.tracker.mark({ ...scope, working: true }), /socket hang up/)
  r.advance(29 * MINUTE)
  assert.equal(r.unconfirmed(), true, 'a landed true may still show; the clear is still owed')
  r.advance(2 * MINUTE)
  assert.equal(r.unconfirmed(), false, 'the server has read an unrefreshed mark as idle by now')
  await r.tracker.mark({ ...scope, sessionId: 'session-b', working: true, holdMs: 180 * MINUTE })
  assert.equal(r.backend(), true)
  assert.equal(existsSync(r.fence), false, 'the lapsed fence is gone')
})

test('a mark is refused only inside the lost write\'s 5 minutes, and the refusal says when', async t => {
  const r = rig(t)
  r.loseNext()
  await assert.rejects(r.tracker.mark({ ...scope, working: true }), /socket hang up/)
  r.advance(2 * MINUTE)
  await assert.rejects(r.tracker.mark({ ...scope, working: true }),
    /unconfirmed write; a later selection cannot safely replace it yet\. Mark it again in 3 min or later\.$/)
  r.advance(4 * MINUTE)
  // The lost write has landed or never will: this mark is the last word.
  await r.tracker.mark({ ...scope, working: true, holdMs: 180 * MINUTE })
  assert.equal(r.backend(), true)
  assert.deepEqual(r.writes, ['true:lost', 'true'])
})

// The bug's own symptom on the daemon's path: a held mark's refresh that gets
// no answer used to make the next refresh refused, which dropped the hold, and
// the sweep then cleared the goal while its worker still ran.
test('a held mark whose refresh got no answer is refreshed again and stays on', async t => {
  const r = rig(t)
  await r.tracker.mark({ ...scope, working: true, holdMs: 180 * MINUTE })
  r.advance(10 * MINUTE)
  r.loseNext()
  await r.tracker.sweep()
  assert.equal(r.unconfirmed(), true, 'the lost refresh leaves its fence')
  r.advance(10 * MINUTE)
  await r.tracker.sweep()
  assert.deepEqual(r.writes, ['true', 'true:lost', 'true'], 'the next refresh goes through')
  for (let i = 0; i < 40; i++) { r.advance(MINUTE); await r.tracker.sweep() }
  assert.equal(r.backend(), true, 'the goal shows working 60 minutes into a 180 minute hold')
  assert.equal(r.writes.includes('false'), false, 'nothing cleared it')
  assert.equal(r.unconfirmed(), false)
})

test('a peer daemon\'s lost mark does not drop this daemon\'s hold', async t => {
  const r = rig(t)
  await r.tracker.mark({ ...scope, working: true, holdMs: 180 * MINUTE })
  // A second daemon on the same pairing marks the goal and gets no answer.
  const peer = createMissionWorkingTracker({
    now: r.clock,
    isArmed: () => true,
    withWriteLock: writeLocks.createMissionWorkingWriteLock(r.root, { now: r.clock }),
    generation: writeLocks.createMissionWorkingGeneration(r.root),
    hasUnconfirmedWrite: s => writeLocks.hasUnconfirmedWorkingWrite(r.root, s, r.clock),
    patch: async () => { throw new Error('socket hang up') },
  })
  r.advance(7 * MINUTE)
  await assert.rejects(peer.mark({ ...scope, sessionId: 'session-b', working: true }), /socket hang up/)
  // This daemon's 10 minute refresh meets the peer's fence 3 minutes in.
  r.advance(3 * MINUTE)
  await r.tracker.sweep()
  assert.deepEqual(r.writes, ['true'], 'refused inside the 5 minutes')
  for (let i = 0; i < 10; i++) { r.advance(30_000); await r.tracker.sweep() }
  assert.deepEqual(r.writes, ['true', 'true'], 'the hold was kept, and the refresh went through once it could')
  assert.equal(r.backend(), true)
  assert.equal(r.unconfirmed(), false)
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

// The queue, not the fence clock, protects a write that has not answered: it
// holds the goal's first ticket, so no later write reaches the fence at all.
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

test('a clear that fails to answer is itself an unknown write: the fence counts from it', async t => {
  const r = rig(t)
  r.loseNext()
  await assert.rejects(r.tracker.mark({ ...scope, working: true }), /socket hang up/)
  const first = JSON.parse(readFileSync(r.fence, 'utf8'))
  // A clear lost just before the first write's 5 minutes run out.
  r.advance(4 * MINUTE + 50_000)
  r.loseNext()
  await assert.rejects(r.tracker.mark({ ...scope, working: false }), /socket hang up/)
  const second = JSON.parse(readFileSync(r.fence, 'utf8'))
  assert.equal(second.token, first.token, 'the fence still names the first unknown write')
  assert.equal(second.uncertain, true)
  assert.equal(second.sentAt, first.sentAt + 4 * MINUTE + 50_000, 'it now dates from the lost clear')
  // 5 min 20 s after the first write, but 30 s after the lost clear: that
  // clear can still land, so an answered clear here must not lift the fence.
  r.advance(30_000)
  await r.tracker.mark({ ...scope, working: false })
  assert.equal(r.unconfirmed(), true)
  await assert.rejects(r.tracker.mark({ ...scope, working: true }), /unconfirmed write/i)
  // The lapse counts from the lost clear too.
  r.advance(26 * MINUTE)
  assert.equal(r.unconfirmed(), true, '31 min after the first write, under 30 after the lost clear')
  r.advance(4 * MINUTE)
  assert.equal(r.unconfirmed(), false)
  await r.tracker.mark({ ...scope, working: true, holdMs: 180 * MINUTE })
  assert.equal(r.backend(), true)
})

test('a fence re-dated by a lost clear carries that clear\'s value', async t => {
  const r = rig(t)
  r.loseNext()
  await assert.rejects(r.tracker.mark({ ...scope, working: true }), /socket hang up/)
  assert.equal(JSON.parse(readFileSync(r.fence, 'utf8')).working, true)
  r.advance(2 * MINUTE)
  r.loseNext()
  await assert.rejects(r.tracker.mark({ ...scope, working: false }), /socket hang up/)
  const fence = JSON.parse(readFileSync(r.fence, 'utf8'))
  assert.equal(fence.working, false, 'working is the newest unknown write\'s value')
  assert.equal(fence.sentAt, r.clock(), 'and the fence dates from it')
})

// The clear's send time decides, never its answer time: the lost write could
// still land after a clear sent inside its 5 minutes, however late that clear
// answers, so a clear is still owed.
test('a clear sent inside the 5 minutes that answers after them keeps the fence', async t => {
  const r = rig(t)
  r.loseNext()
  await assert.rejects(r.tracker.mark({ ...scope, working: true }), /socket hang up/)
  const first = readFileSync(r.fence, 'utf8')
  r.advance(4 * MINUTE + 50_000)
  const gate = writeLocks.createMissionWorkingWriteLock(r.root, { now: r.clock })
  const slowClear = async () => { r.advance(30_000); return 'answered' }
  assert.equal(await gate(slowClear, { missionId: scope.missionId, goalId: scope.goalId }, false), 'answered')
  assert.equal(r.unconfirmed(), true, 'sent at 4 min 50 s, answered at 5 min 20 s: the fence stays')
  assert.equal(readFileSync(r.fence, 'utf8'), first)
})

// After the wall clock steps back, a fence's send time lies in the future and
// it would neither settle nor lapse until real time caught up.
test('a fence dated in the future, after the clock stepped back, counts from now', async t => {
  const r = rig(t)
  r.loseNext()
  await assert.rejects(r.tracker.mark({ ...scope, working: true }), /socket hang up/)
  r.advance(-24 * 60 * MINUTE)
  r.advance(MINUTE)
  await assert.rejects(r.tracker.mark({ ...scope, working: true }), /unconfirmed write.*Mark it again in 5 min or later\.$/)
  assert.ok(JSON.parse(readFileSync(r.fence, 'utf8')).sentAt <= r.clock(), 'the fence now dates from no later than now')
  r.advance(5 * MINUTE)
  await r.tracker.mark({ ...scope, working: true, holdMs: 180 * MINUTE })
  assert.equal(r.backend(), true, 'held for the 5 minutes a lost write needs, not for the day the clock stepped')
})

test('an older fence whose file time is a moment ahead of the clock is left as it is', async t => {
  const r = rig(t)
  const goal = { missionId: 77, goalId: 7 }
  await writeLocks.createMissionWorkingWriteLock(r.root, { now: r.clock })(async () => {}, goal, true)
  const fence = join(r.root, '77-7', 'unconfirmed-write')
  const legacy = JSON.stringify({ token: 'old-plugin-write', pid: process.pid, working: true, uncertain: true })
  writeFileSync(fence, legacy)
  // File times can run a fraction of a millisecond ahead of Date.now().
  const gate = writeLocks.createMissionWorkingWriteLock(r.root, { now: () => statSync(fence).mtimeMs - 500 })
  await assert.rejects(gate(async () => {}, goal, true), /unconfirmed write/i)
  assert.equal(readFileSync(fence, 'utf8'), legacy, 'no clock step: the fence still ages by its file time')
})

test('a fence dated in the future also lapses from now', async t => {
  const r = rig(t)
  r.loseNext()
  await assert.rejects(r.tracker.mark({ ...scope, working: true }), /socket hang up/)
  r.advance(-24 * 60 * MINUTE)
  await r.tracker.mark({ ...scope, working: false })
  assert.equal(r.unconfirmed(), true)
  r.advance(31 * MINUTE)
  assert.equal(r.unconfirmed(), false, 'the clear it owes ends 30 minutes after the gate first saw it')
})

test('a fence that cannot be read refuses a new mark but lets a clear through', async t => {
  const r = rig(t)
  const gate = writeLocks.createMissionWorkingWriteLock(r.root, { now: r.clock })
  const goal = { missionId: 77, goalId: 6 }
  await gate(async () => {}, goal, true)
  mkdirSync(join(r.root, '77-6', 'unconfirmed-write'))
  const sent: boolean[] = []
  await assert.rejects(gate(async () => { sent.push(true) }, goal, true),
    /unconfirmed write; a later selection cannot safely replace it yet\.$/)
  assert.equal(await gate(async () => { sent.push(false); return 'cleared' }, goal, false), 'cleared')
  await assert.rejects(gate(async () => { sent.push(false); throw new Error('socket hang up') }, goal, false),
    /socket hang up/, 'a lost clear answers with its own error')
  assert.deepEqual(sent, [false, false])
  assert.equal(writeLocks.hasUnconfirmedWorkingWrite(r.root, goal, r.clock), true, 'it still counts as a fence')
})

test('an answered write whose own fence cannot be removed still answers as sent', async t => {
  const r = rig(t)
  r.loseNext()
  await assert.rejects(r.tracker.mark({ ...scope, working: true }), /socket hang up/)
  r.advance(10 * MINUTE)
  const gate = writeLocks.createMissionWorkingWriteLock(r.root, { now: r.clock })
  // The send lands, then the fence turns into a folder nothing can unlink.
  const fenceAsFolder = async () => { rmSync(r.fence); mkdirSync(join(r.fence, 'stuck'), { recursive: true }); return 'sent' }
  assert.equal(await gate(fenceAsFolder, { missionId: scope.missionId, goalId: scope.goalId }, false), 'sent')
})
