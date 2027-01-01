/**
 * When a Keep working goal is left alone (lib/goal-hold.ts), as pure
 * decisions and one small file.
 *
 * The evidence, 30 Dec: every open goal of a mission waited on its owner and
 * the lane kept the native goal looping; the owner had it cleared with a typed
 * `/goal clear`, and the next mission frame typed it back 77 seconds later.
 *
 * Mutations these tests are proven against:
 *   - count a done goal as one that waits      -> the all waiting test red
 *   - read a mission with no goals as waiting  -> the all waiting test red
 *   - keep a hold when the switch reads off    -> the release test red
 *   - release a hold on any frame              -> the typed clear test red
 *   - hold a new mission for an old clear      -> the new mission test red
 *   - forget the owner's go on the next frame  -> the owner acts test red
 *   - write a stop into the file               -> the file test red
 *   - keep two clears in a row as two lines    -> the one answer test red
 *   - keep the lines before an answered set    -> the order test red
 *   - keep an earlier daemon's line past a set -> the earlier daemon test red
 *
 * Run with: node --import tsx --test test/goal-hold.test.ts
 */
import { strict as assert } from 'node:assert'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import {
  GOAL_HOLDS_MAX,
  allGoalsWaiting,
  goalHeldBack,
  goalHoldFilePath,
  goalHoldsAfterFrame,
  goalHoldsWith,
  goalLinesAfterClear,
  goalLinesAfterEnd,
  goalLinesAfterSet,
  goalLinesWith,
  goalMissionNoteAfter,
  openGoalHoldStore,
  type GoalHold,
  type GoalMissionNote,
  type GoalOwnLine,
} from '../lib/goal-hold.ts'
import { goalRestWords } from '../lib/goal-status.ts'
import type { MissionSnapshot } from '../lib/missions.ts'

const CONDITION = 'the price list is published'
const waiting = { on: 'owner' as const, who: 'the owner', why: 'a yes to the price list' }
type Goal = MissionSnapshot['miniGoals'][number]
const goal = (id: number, over: Partial<Goal> = {}): Goal =>
  ({ id, name: `goal ${id}`, doneWhen: `goal ${id} is done`, done: false, ...over }) as Goal
const mission = (over: Partial<MissionSnapshot> = {}): MissionSnapshot => ({
  id: 77,
  title: 'Price list',
  status: 'active',
  miniGoals: [goal(1, { done: true }), goal(2, { waiting }), goal(3, { waiting: { ...waiting, on: 'agent', who: 'the designer' } })],
  doneWhen: CONDITION,
  keepWorking: true,
  turnCap: null,
  updatedAt: '2026-12-30T12:00:00.000Z',
  ...over,
})
const frame = (over: Partial<MissionSnapshot> = {}, name = 'mission_updated', selfAuthored = false) =>
  ({ frame: name as 'mission_updated', mission: mission(over), selfAuthored, condition: CONDITION })

test('a mission is waiting when it has open goals and every one of them waits on somebody', () => {
  assert.equal(allGoalsWaiting(mission()), true, 'on the owner or on another agent')
  const one = mission().miniGoals
  assert.equal(allGoalsWaiting(mission({ miniGoals: [...one, goal(4)] })), false, 'one goal can be worked on')
  assert.equal(allGoalsWaiting(mission({ miniGoals: [...one, goal(4, { waiting: null })] })), false)
  assert.equal(allGoalsWaiting(mission({ miniGoals: [goal(1, { done: true, waiting })] })), false, 'a done goal waits for nobody')
  assert.equal(allGoalsWaiting(mission({ miniGoals: [] })), false, 'a mission without goals says nothing about waiting')
})

test('the owner acting on a waiting mission lets it run, until its open goals change', () => {
  const quiet = goalMissionNoteAfter(null, frame())
  assert.equal(quiet.goAnyway, null, 'a frame that only says how things are is nobody acting')
  assert.equal(goalMissionNoteAfter(quiet, frame()).goAnyway, null)

  const acts: Record<string, [GoalMissionNote, ReturnType<typeof frame>]> = {
    'Keep working off and on again': [goalMissionNoteAfter(quiet, frame({ keepWorking: false })), frame()],
    'more turns': [goalMissionNoteAfter(null, frame({ turnCap: 10 })), frame({ turnCap: 20 })],
    Resume: [quiet, frame({}, 'mission_resumed')],
  }
  for (const [name, [before, act]] of Object.entries(acts)) {
    const go = goalMissionNoteAfter(before, act)
    assert.notEqual(go.goAnyway, null, name)
    const next = goalMissionNoteAfter(go, frame({ turnCap: act.mission.turnCap }))
    assert.equal(next.goAnyway, go.goAnyway, `${name}: and the frame of the first check does not take it back`)
    const answered = goalMissionNoteAfter(next, frame({ miniGoals: [goal(2), goal(3, { waiting })] }))
    assert.equal(answered.goAnyway, null, `${name}: a goal that can be worked on needs no such go`)
  }
  assert.equal(
    goalMissionNoteAfter(quiet, frame({}, 'mission_resumed', true)).goAnyway,
    null,
    'the resume this daemon writes itself is not the owner acting',
  )
})

test('a tick or a changed list of goals is progress, a waiting mark is not', () => {
  const before = goalMissionNoteAfter(null, frame())
  const same = goalMissionNoteAfter(before, frame({ miniGoals: [goal(1, { done: true }), goal(2), goal(3, { waiting })] }))
  assert.equal(same.done, before.done)
  assert.notEqual(goalMissionNoteAfter(before, frame({ miniGoals: [goal(1, { done: true }), goal(2, { done: true }), goal(3)] })).done, before.done)
  assert.notEqual(goalMissionNoteAfter(before, frame({ miniGoals: mission().miniGoals.slice(1) })).done, before.done)
})

// ── The hold ─────────────────────────────────────────────────────────────────

const typed = (over: Partial<GoalHold> = {}): GoalHold =>
  ({ missionId: 77, condition: CONDITION, turnCap: null, why: 'cleared', ...over })
const after = (holds: readonly GoalHold[], over: Partial<MissionSnapshot> = {}, name = 'mission_updated') =>
  goalHoldsAfterFrame(holds, frame(over, name))

test('a typed clear holds its mission through every frame that only repeats the switch', () => {
  let holds = goalHoldsWith([], typed())
  assert.equal(goalHeldBack(holds, 77), true)
  assert.equal(goalHeldBack(holds, 78), false, 'another mission is not held')
  for (const name of ['mission_updated', 'mission_updated', 'mission_paused', 'mission_resumed', 'mission_updated']) {
    holds = after(holds, { status: name === 'mission_paused' ? 'paused' : 'active' }, name)
    assert.equal(goalHeldBack(holds, 77), true, name)
  }
  assert.deepEqual(after(holds, { id: 78, keepWorking: false }), holds, 'nor does another mission release it')
})

test('the owner turning Keep working on again, or the mission changing, releases the hold', () => {
  const holds = [typed()]
  assert.deepEqual(after(holds, { keepWorking: false }), [], 'off is the first half of on again')
  assert.deepEqual(after(holds, { turnCap: 10 }), [], 'a limit chosen now')
  assert.deepEqual(after([typed({ turnCap: 10 })], { turnCap: 20 }), [], 'more turns')
  assert.deepEqual(after([typed({ turnCap: 10 })], { turnCap: null }), [], 'the limit taken off')
  assert.equal(after([typed({ turnCap: 10 })], { turnCap: 10 }).length, 1)
  assert.deepEqual(goalHoldsAfterFrame(holds, { ...frame(), condition: 'something else is published' }), [], 'a new Done when')
  assert.deepEqual(after(holds, { status: 'completed' }, 'mission_completed'), [], 'a closed mission needs none')
})

test('a clear whose mission is not known yet finds it by its words, but never holds a new mission', () => {
  const unknown = [typed({ missionId: null, turnCap: undefined })]
  assert.equal(goalHeldBack(unknown, 77), false)
  const found = after(unknown, { turnCap: 30 })
  assert.deepEqual(found, [typed({ turnCap: 30 })], 'the first frame gives it its mission and its limit')
  assert.deepEqual(after(unknown, {}, 'mission_created'), [], 'the same words in a new mission are a new start')
  assert.deepEqual(goalHoldsAfterFrame(unknown, { ...frame(), condition: 'other words' }), unknown)
})

test('a stop of the daemon holds until the server says off, or on again after it', () => {
  const stopped = typed({ why: 'stopped' })
  assert.equal(after([stopped]).length, 1, 'the frame of the last check still reads on')
  assert.deepEqual(after([stopped], { keepWorking: false }), [])
  const recorded = { ...stopped, asOf: '2026-12-30T12:00:05.000Z' }
  assert.equal(after([recorded], { updatedAt: '2026-12-30T12:00:04.000Z' }).length, 1, 'written before the stop')
  assert.deepEqual(after([recorded], { updatedAt: '2026-12-30T12:00:06.000Z' }), [], 'on in a later write is the owner, though the off was missed')
  assert.equal(after([typed({ asOf: recorded.asOf })], { updatedAt: '2026-12-30T12:00:06.000Z' }).length, 1, 'a typed clear has no such date')
})

test('a mission has one hold, and the list is bounded', () => {
  assert.deepEqual(goalHoldsWith([typed({ why: 'stopped' })], typed()), [typed()])
  let holds: GoalHold[] = []
  for (let id = 1; id <= GOAL_HOLDS_MAX + 3; id++) holds = goalHoldsWith(holds, typed({ missionId: id }))
  assert.equal(holds.length, GOAL_HOLDS_MAX)
  assert.equal(goalHeldBack(holds, 1), false, 'oldest first out')
  assert.equal(goalHeldBack(holds, GOAL_HOLDS_MAX + 3), true)
})

// ── The file ─────────────────────────────────────────────────────────────────

test('typed clears are kept across a restart, stops are not, and a broken file holds nothing', () => {
  const home = mkdtempSync(join(tmpdir(), 'goal-hold-'))
  try {
    const path = goalHoldFilePath(home, '7')
    assert.ok(path.startsWith(home))
    const store = openGoalHoldStore(path)
    const nothing = { holds: [], lines: [], rests: [], notes: [], left: null }
    assert.deepEqual(store.current(), nothing, 'no file yet')
    store.move({ holds: [typed(), typed({ missionId: 78, why: 'stopped' })] })
    assert.equal(store.current().holds.length, 2)
    assert.deepEqual(openGoalHoldStore(path).current().holds, [typed()], 'the server keeps a stop itself')
    store.move({ holds: [] })
    assert.deepEqual(openGoalHoldStore(path).current(), nothing)

    mkdirSync(dirname(path), { recursive: true })
    for (const broken of ['', '{', '[]', 'null', '7', '{"holds":7,"lines":{},"notes":[1]}', '{"lines":[{"kind":"set"},{"kind":"x"}],"notes":[{"id":77}]}', '{"holds":[null,{"missionId":"77"},{"missionId":77,"condition":""}]}']) {
      writeFileSync(path, broken)
      assert.deepEqual(openGoalHoldStore(path).current(), nothing, JSON.stringify(broken))
    }
    writeFileSync(path, JSON.stringify({ holds: [{ missionId: 77, condition: CONDITION, turnCap: 'x', extra: 1 }] }))
    assert.deepEqual(openGoalHoldStore(path).current().holds, [typed({ turnCap: undefined })])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('an unchanged list is not written again', () => {
  const home = mkdtempSync(join(tmpdir(), 'goal-hold-'))
  try {
    const path = goalHoldFilePath(home, '7')
    const store = openGoalHoldStore(path)
    store.move({ holds: [typed()] })
    writeFileSync(path, 'touched')
    store.move({ holds: [typed()] })
    assert.equal(readFileSync(path, 'utf8'), 'touched')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// ── Whose clear it was ───────────────────────────────────────────────────────

const clearOf = (condition: string): GoalOwnLine => ({ kind: 'clear', condition })
const clear = clearOf('A')
const set = (condition: string): GoalOwnLine => ({ kind: 'set', condition })

test('a clear is the daemon own while one of its clears is unanswered, and two in a row get one answer', () => {
  assert.deepEqual(goalLinesAfterClear([]), { own: false, lines: [] })
  assert.deepEqual(goalLinesAfterClear([set('A')]), { own: false, lines: [set('A')] })
  const twice = goalLinesWith(goalLinesWith([], clear), clear)
  assert.deepEqual(goalLinesAfterClear(twice), { own: true, lines: [] }, 'the second finds no goal and is never answered')
  assert.deepEqual(goalLinesAfterClear([clear, set('A'), clear]), { own: true, lines: [set('A'), clear] })
  assert.deepEqual(goalLinesWith([{ ...clear, earlier: true }], clear), [clear], 'after a restart the new one is waited for')
})

test('a line that is not typed yet is answered by nothing', () => {
  const due = [{ ...clear, due: true as const }, { ...set('A'), due: true as const }]
  assert.deepEqual(goalLinesAfterClear(due), { own: false, lines: due }, 'the clear is a person own')
  assert.deepEqual(goalLinesAfterSet(due, 'A'), due, 'and so is the set')
  assert.deepEqual(goalLinesAfterSet([set('A'), ...due], 'A'), due, 'the one that was typed is answered, and the others wait on')
})

test('lines are answered in the order they were typed, so the ones before an answered line are over', () => {
  assert.deepEqual(goalLinesAfterSet([clear, set('A'), clear, set('A')], 'A'), [clear, set('A')])
  assert.deepEqual(goalLinesAfterSet([set('B'), clear, set('A')], 'A'), [], 'a line the runtime never read is over too')
  assert.deepEqual(goalLinesAfterSet([clear], 'typed by a person'), [clear], 'their line says nothing about ours')
  assert.deepEqual(goalLinesAfterEnd([clear, set('A'), clear], 'A'), [set('A'), clear], 'only the clear before the next set found none')
  assert.deepEqual(goalLinesAfterEnd([set('B'), clear], 'A'), [set('B')], 'also behind a line the runtime never read')
  assert.deepEqual(goalLinesAfterEnd([clearOf('B')], 'A'), [clearOf('B')], 'and never one for another goal')
})

test('lines and notes outlive the daemon, and the lines of an earlier one end with any set', () => {
  const home = mkdtempSync(join(tmpdir(), 'goal-hold-'))
  try {
    const path = goalHoldFilePath(home, '7')
    const note = { id: 77, keepWorking: true, turnCap: null, done: '1 done, 2', goAnyway: '2', paused: true }
    openGoalHoldStore(path).move({ lines: [clear, set('A')], notes: [note] })
    const { lines, notes } = openGoalHoldStore(path).current()
    assert.deepEqual(notes, [note])
    assert.deepEqual(lines, [{ ...clear, earlier: true }, { ...set('A'), earlier: true }])
    openGoalHoldStore(path).move({ lines: [{ ...clear, stop: true }] })
    assert.deepEqual(openGoalHoldStore(path).current().lines, [{ ...clear, stop: true, earlier: true }], 'and which clear was a stop')
    openGoalHoldStore(path).move({ lines: [clear, set('A')] })
    assert.equal(goalLinesAfterClear(lines).own, true, 'one that lands after the start is still its own')
    assert.deepEqual(goalLinesAfterSet(lines, 'set by a person since'), [])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a set line is answered by its full words, and the words it may delete are only those the builder makes of it', () => {
  const home = mkdtempSync(join(tmpdir(), 'goal-hold-'))
  try {
    const path = goalHoldFilePath(home, '7')
    const ours = { ...set('A'), rest: 41 }
    const full = (id: number) => `A${goalRestWords(id)}`
    assert.deepEqual(goalLinesAfterSet([ours, clear], full(41)), [clear])
    for (const words of ['A', full(42)]) assert.deepEqual(goalLinesAfterSet([ours, clear], words), [ours, clear], words)

    const rests = [{ condition: 'A', rest: 41 }]
    const left = `/goal ${full(41)}`
    openGoalHoldStore(path).move({ lines: [ours], rests, left })
    const kept = openGoalHoldStore(path).current()
    assert.deepEqual([kept.lines, kept.rests, kept.left], [[{ ...ours, earlier: true }], rests, left])

    const onDisk = (raw: object) => {
      writeFileSync(path, JSON.stringify(raw))
      return openGoalHoldStore(path).current()
    }
    for (const condition of ['/not-a-line', 'two\nlines', 'x'.repeat(791), ' ']) {
      const read = onDisk({ lines: [set(condition), { ...set(condition), rest: 41 }, clear], rests: [{ condition, rest: 41 }], left: `/goal ${condition}` })
      assert.deepEqual([read.lines, read.rests, read.left], [[{ ...clear, earlier: true }], [], null], 'the builder refuses it')
    }
    assert.equal(onDisk({ lines: [ours], left: `/goal ${full(42)}` }).left, null, 'the ending of another mission')
    assert.equal(onDisk({ lines: [ours], left: `/note ${full(41)}` }).left, null, 'another command with our words')
    assert.equal(onDisk({ lines: [{ ...ours, kind: 'clear' }], left: '/goal clear' }).left, '/goal clear', 'a clear of ours')
    assert.equal(onDisk({ lines: [{ ...ours, rest: 'x' }], left: `/goal ${full(41)}` }).left, null, 'an ending nobody can name')
    assert.deepEqual(onDisk({ rests: [{ condition: 'A' }, { condition: 'A', rest: 0 }, { rest: 41 }, null] }).rests, [])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
