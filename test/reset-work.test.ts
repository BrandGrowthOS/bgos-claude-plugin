/** When the old session has finished what it was given, so /new may let it go (lib/reset-work.ts). */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { type SessionWork, stillWorking } from '../lib/reset-work.ts'

const at = 1_000_000_000
const SECOND = 1_000
const idle: SessionWork = {
  turnLive: false, hooks: true, looping: false, operations: 0, permissions: 0, unanswered: 0, handedAt: null, actedAt: null, turnEndedAt: null,
}
const works = (over: Partial<SessionWork>) => stillWorking({ ...idle, ...over }, at)

test('a session with nothing in hand is free at once', () => {
  assert.equal(works({}), false)
  assert.equal(works({ hooks: false }), false)
  assert.equal(works({ handedAt: at - 60 * SECOND, actedAt: at - 40 * SECOND }), false)
})

test('a running turn, a delivery or thread under way, or an open permission prompt is work', () => {
  for (const over of [{ turnLive: true }, { operations: 1 }, { permissions: 1 }]) {
    assert.equal(works(over), true, JSON.stringify(over))
    assert.equal(works({ ...over, hooks: false }), true, JSON.stringify(over))
  }
})

test('what was handed over a moment ago has not begun its turn yet', () => {
  for (const hooks of [true, false]) {
    assert.equal(works({ hooks, handedAt: at - 2 * SECOND }), true)
    assert.equal(works({ hooks, handedAt: at - 60 * SECOND, actedAt: at - 2 * SECOND }), true, 'the next one may be queued behind it')
  }
})

test('with hooks a turn that ended has answered, also when it chose to say nothing', () => {
  assert.equal(works({ unanswered: 1, handedAt: at - 60 * SECOND, actedAt: at - 30 * SECOND }), false)
})

test('with hooks a card the session never began is waited for', () => {
  assert.equal(works({ handedAt: at - 60 * SECOND, actedAt: at - 90 * SECOND }), true)
  assert.equal(works({ handedAt: at - 60 * SECOND }), true)
  assert.equal(works({ handedAt: at - 180 * SECOND }), false, 'but not for ever')
})

test('without hooks nothing says when a turn ends, so an open question is given longer', () => {
  const quiet = (over: Partial<SessionWork>) => works({ hooks: false, ...over })
  assert.equal(quiet({ unanswered: 1, handedAt: at - 90 * SECOND, actedAt: at - 60 * SECOND }), true)
  assert.equal(quiet({ unanswered: 1, handedAt: at - 300 * SECOND, actedAt: at - 130 * SECOND }), false)
  assert.equal(quiet({ handedAt: at - 60 * SECOND, actedAt: at - 20 * SECOND }), false, 'it was answered, and nothing followed')
})

test('a goal that starts one turn after another is let go between two of them, once everything handed over had its turn', () => {
  const goal = { turnLive: true, looping: true, handedAt: at - 60 * SECOND, actedAt: at }
  assert.equal(works({ ...goal, turnEndedAt: at - 90 * SECOND }), true, 'the turn with the last message still runs')
  assert.equal(works({ ...goal, turnEndedAt: at - 30 * SECOND }), false)
  assert.equal(works({ ...goal, turnEndedAt: at - 30 * SECOND, unanswered: 1 }), true)
  assert.equal(works({ ...goal, turnEndedAt: at - 30 * SECOND, operations: 1 }), true)
  assert.equal(works({ ...goal, handedAt: null, turnEndedAt: null }), true, 'its first turn is not cut short')
  assert.equal(works({ ...goal, looping: false, turnEndedAt: at - 30 * SECOND }), true, 'any other turn runs to its end')
})

test('the tests can shorten every wait, and nothing else about it', () => {
  const work = { ...idle, handedAt: at - 2 * SECOND }
  assert.equal(stillWorking(work, at, 1), true)
  assert.equal(stillWorking({ ...work, actedAt: at - 2 * SECOND }, at, 1), false)
  assert.equal(stillWorking({ ...work, handedAt: at - 13 * SECOND }, at, 1), false)
})
