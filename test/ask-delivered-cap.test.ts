/**
 * The tracker remembers the last 200 delivered ask ids in pending-asks.json
 * (lib/ask-tracker.ts). Once that list was full, the merge of the file evicted
 * the id just delivered, the card was read back as still pending, and the ask
 * tick announced it again every 5 s, across restarts too.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

import { AskTracker } from '../lib/ask-tracker.ts'

const FULL = 200

/** A state file the unfixed tracker left after offering one card five times. */
const LOOPING_STATE = fileURLToPath(new URL('./fixtures/ask-looping-state.json', import.meta.url))

const earlierIds = (n: number, prefix = 'earlier') => Array.from({ length: n }, (_, i) => `${prefix}-${i + 1}`)

function withFile<T>(delivered: string[], fn: (filePath: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'ask-cap-'))
  const filePath = join(dir, 'pending-asks.json')
  writeFileSync(filePath, JSON.stringify({ v: 1, pending: [], delivered }))
  try {
    return fn(filePath)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function onFile(filePath: string): { pending: string[]; delivered: string[] } {
  const body = JSON.parse(readFileSync(filePath, 'utf8'))
  return { pending: body.pending.map((a: { askId: string }) => a.askId), delivered: body.delivered }
}

function group(askId: string, messageId: number) {
  return {
    askId,
    chatId: '7',
    questions: [{ messageId, text: 'Ship it?', options: [{ label: 'Yes', value: 'yes' }] }],
  }
}

function answer(tracker: AskTracker, messageId: number): void {
  tracker.record(messageId, { optionValue: 'yes', optionLabel: 'Yes' })
}

/** What the server does on its ask tick: read the file, announce each complete group, mark it delivered. */
function tick(tracker: AskTracker, times = 1): string[] {
  const offered: string[] = []
  for (let i = 0; i < times; i++) {
    tracker.refresh()
    for (const ask of tracker.completeUndelivered()) {
      offered.push(ask.askId)
      tracker.delivered(ask.askId)
    }
  }
  return offered
}

for (const [name, count] of [
  ['a card delivered when 200 ids are on file is offered once, never again', FULL],
  ['control: a card delivered when 199 ids are on file is offered once, never again', FULL - 1],
] as const) {
  test(name, () => {
    withFile(earlierIds(count), (filePath) => {
      const tracker = new AskTracker({ filePath })
      tracker.register(group('card', 301))
      answer(tracker, 301)
      assert.deepEqual(tick(tracker), ['card'])
      assert.deepEqual(tick(tracker, 3), [], 'no re-offer')
      assert.deepEqual(onFile(filePath).pending, [])
      assert.ok(onFile(filePath).delivered.includes('card'), 'its id is on file')
      assert.equal(onFile(filePath).delivered.length, FULL)
    })
  })
}

test('the id just delivered is kept as the newest on file, and the oldest one goes', () => {
  withFile(earlierIds(FULL), (filePath) => {
    const tracker = new AskTracker({ filePath })
    tracker.register(group('card', 301))
    answer(tracker, 301)
    tick(tracker, 3)
    assert.deepEqual(onFile(filePath).delivered, [...earlierIds(FULL).slice(1), 'card'])
  })
})

test('the id just delivered is kept when the file holds 200 ids this daemon never saw', () => {
  withFile([], (filePath) => {
    const tracker = new AskTracker({ filePath })
    tracker.register(group('card', 301))
    answer(tracker, 301)
    // Other daemons of the agent delivered 200 cards; this one's card is still pending there.
    const body = JSON.parse(readFileSync(filePath, 'utf8'))
    writeFileSync(filePath, JSON.stringify({ ...body, delivered: earlierIds(FULL, 'theirs') }))
    tracker.delivered('card')
    assert.deepEqual(tick(tracker, 3), [])
    assert.deepEqual(onFile(filePath).pending, [])
    assert.equal(onFile(filePath).delivered.at(-1), 'card')
  })
})

test('a card withdrawn when 200 ids are on file stays withdrawn', () => {
  withFile(earlierIds(FULL), (filePath) => {
    const tracker = new AskTracker({ filePath })
    tracker.register(group('card', 301))
    tracker.withdraw('card')
    tracker.refresh()
    assert.deepEqual(tracker.pending(), [])
    assert.deepEqual(onFile(filePath).pending, [])
    assert.ok(onFile(filePath).delivered.includes('card'))
  })
})

test('two trackers on one full file: a card one delivered is not offered again, and the other keeps its id', () => {
  withFile(earlierIds(FULL), (filePath) => {
    const alive = () => true
    const asker = new AskTracker({ filePath, self: { pid: 4001, startedAt: Date.now() }, isAlive: alive })
    const other = new AskTracker({ filePath, self: { pid: 4002, startedAt: Date.now() }, isAlive: alive })
    asker.register(group('card', 301))
    other.refresh()
    assert.deepEqual(other.pending().map((a) => a.askId), ['card'], 'the other daemon holds the card too')
    answer(asker, 301)
    assert.deepEqual(tick(asker), ['card'])
    assert.deepEqual(tick(other, 3), [])
    assert.deepEqual(tick(asker, 3), [])
    // The other daemon's own save must neither bring the card back nor forget that it was delivered.
    other.register(group('theirs', 302))
    assert.equal(other.wasDelivered('card'), true)
    assert.deepEqual(onFile(filePath).pending, ['theirs'])
    assert.ok(onFile(filePath).delivered.includes('card'))
    assert.deepEqual(tick(asker, 3), [])
  })
})

test('a restart after delivery, with 200 ids on file, does not offer the card again', () => {
  withFile(earlierIds(FULL), (filePath) => {
    const first = new AskTracker({ filePath, self: { pid: 4001, startedAt: Date.now() - 1000 } })
    first.register(group('card', 301))
    answer(first, 301)
    assert.deepEqual(tick(first), ['card'])
    const restarted = new AskTracker({ filePath, self: { pid: 4002, startedAt: Date.now() + 1000 }, isAlive: () => false })
    assert.deepEqual(tick(restarted, 3), [])
    assert.deepEqual(onFile(filePath).pending, [])
    assert.equal(restarted.wasDelivered('card'), true)
  })
})

test('a state file left by a looping daemon is offered once more and then never, with no hand edit', () => {
  withFile([], (filePath) => {
    copyFileSync(LOOPING_STATE, filePath)
    const captured = onFile(filePath)
    assert.deepEqual(captured.pending, ['looping-card'], 'the captured shape: card still pending')
    assert.equal(captured.delivered.length, FULL, 'the captured shape: list full')
    assert.equal(captured.delivered.includes('looping-card'), false, 'the captured shape: delivery not on file')
    // The fixture's clock is synthetic: it was posted 1001 s after the epoch.
    let now = 2_000_000
    const restart = () => new AskTracker({ filePath, now: () => (now += 1000), isAlive: () => false })
    const fixed = restart()
    // Nothing on file says it was ever sent, so it goes out this one last time.
    assert.deepEqual(tick(fixed, 5), ['looping-card'])
    assert.deepEqual(onFile(filePath).pending, [])
    assert.equal(onFile(filePath).delivered.at(-1), 'looping-card')
    assert.deepEqual(tick(restart(), 5), [])
  })
})

test('an id another daemon delivered is learned by one whose list of 200 is already full', () => {
  withFile(earlierIds(FULL), (filePath) => {
    const holder = new AskTracker({ filePath })
    // Another daemon of the agent delivered a card: its list moved on by one.
    writeFileSync(filePath, JSON.stringify({ v: 1, pending: [], delivered: [...earlierIds(FULL).slice(1), 'elsewhere'] }))
    holder.refresh()
    assert.equal(holder.wasDelivered('elsewhere'), true)
    holder.register(group('own', 302))
    assert.ok(onFile(filePath).delivered.includes('elsewhere'), 'and its own save keeps it on file')
  })
})
