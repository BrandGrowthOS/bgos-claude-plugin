/** THE GATE: what waits for the owner's /new, what never goes, and what outlives this process (lib/session-gate.ts). */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sessionGate, type GateSubject } from '../lib/session-gate.ts'

const path = '/home/test/.bgos-agent/42/held-input.json'
const HOUR = 60 * 60_000

function rig() {
  const files = new Map<string, string>()
  const world = { pending: false, now: 1_000_000, full: false, settled: new Set<string>() }
  const logs: string[] = []
  /** Each daemon reads the file again, as a restarted one does. */
  const daemon = () => {
    const gate = sessionGate({
      home: '/home/test', assistantId: '42',
      read: (at) => files.get(at) ?? null,
      write: (at, body) => !world.full && !!files.set(at, body),
      now: () => world.now, log: (line) => logs.push(line),
      pending: () => world.pending,
      settled: (chatId, messageId) => world.settled.has(`${chatId}/${messageId}`),
    })
    gate.reload()
    return gate
  }
  const saved = () => (JSON.parse(files.get(path) ?? '{"held":[]}') as { held: Array<Record<string, unknown>> }).held
  return { files, world, logs, daemon, saved }
}
const nothing = () => {}
const row = (messageId: number, edit = false): GateSubject => ({ message: { chatId: '501', messageId, edit } })

test('with nothing pending everything goes, and only a settled message does not', () => {
  const { world, daemon, saved } = rig()
  const gate = daemon()
  world.settled.add('501/2')
  assert.equal(gate.ask(row(1), nothing), 'go')
  assert.equal(gate.ask(row(2), nothing), 'settled')
  assert.equal(gate.ask({ message: { chatId: '777', messageId: 2 } }, nothing), 'go', 'the same id in another chat')
  assert.equal(gate.ask(row(2, true), nothing), 'go', 'an edit is new words')
  for (const subject of [{ tap: { chatId: '501', messageId: 2 } }, { saved: () => ({ content: 'task' }) }, { only: 'session' }, { only: 'now' }] as GateSubject[]) {
    assert.equal(gate.ask(subject, nothing), 'go')
  }
  assert.deepEqual(gate.held(), [])
  assert.deepEqual(saved(), [])
})

test('while /new is pending every kind waits, and the file says what the next session gets', () => {
  const { world, daemon, saved } = rig()
  const gate = daemon()
  world.pending = true
  world.settled.add('501/2')
  assert.equal(gate.ask(row(1), nothing), 'held')
  assert.equal(gate.ask(row(2), nothing), 'settled', 'a sign-in code is not kept for later either')
  assert.equal(gate.ask(row(1, true), nothing), 'held')
  assert.equal(gate.ask({ tap: { chatId: '501', messageId: 7 } }, nothing), 'held')
  assert.equal(gate.ask({ saved: () => ({ content: 'do it', meta: { event_type: 'voice_task_dispatch', chat_id: 501, none: undefined, nil: null } }) }, nothing), 'held')
  assert.equal(gate.ask({ message: { chatId: '9', messageId: 3 }, saved: () => ({ content: 'a line', meta: { chat_id: '9' } }) }, nothing), 'held')
  assert.equal(gate.ask({ only: 'session' }, nothing), 'held')
  const at = world.now
  assert.deepEqual(saved(), [
    { kind: 'message', chatId: '501', messageId: 1, at },
    { kind: 'message', chatId: '501', messageId: 1, at, edit: true },
    { kind: 'tap', chatId: '501', messageId: 7, at },
    { kind: 'card', chatId: '501', messageId: 0, at, content: 'do it', meta: { event_type: 'voice_task_dispatch', chat_id: '501' } },
    { kind: 'card', chatId: '9', messageId: 3, at, content: 'a line', meta: { chat_id: '9' } },
  ])
  assert.equal(gate.held().length, 6, 'a notice about this session waits in this process only')
})

test('a caller that waits is refused at once, and nothing is kept for it', () => {
  const { world, daemon, saved } = rig()
  const gate = daemon()
  world.pending = true
  assert.throws(() => gate.ask({ only: 'now' }, nothing), /fresh session/)
  assert.deepEqual(gate.held(), [])
  assert.deepEqual(saved(), [])
})

test('two rails that bring one row hold it once, and a claimed copy is never replaced', () => {
  const { world, daemon, saved } = rig()
  const gate = daemon()
  world.pending = true
  const [first, second, third] = [() => 1, () => 2, () => 3]
  gate.ask(row(1), first)
  gate.ask(row(1), second)
  assert.equal(gate.held().length, 1)
  assert.equal(gate.held()[0]!.again, second, 'an unclaimed copy goes by the latest')
  gate.ask(row(2), first, { claimed: true })
  gate.ask(row(2), third)
  assert.equal(gate.held()[1]!.again, first)
  // Two edits already claimed are two sets of words.
  gate.ask(row(2, true), first, { claimed: true })
  gate.ask(row(2, true), second, { claimed: true })
  assert.equal(gate.held().length, 4)
  assert.equal(saved().length, 4)
  assert.equal(gate.holds({ chatId: '501', messageId: 1 }), true)
  assert.equal(gate.holds({ chatId: '501', messageId: 1, edit: true }), false)
  assert.equal(gate.holds({ chatId: '777', messageId: 1 }), false)
})

test('an item leaves the file only once it went, and a failed one comes back later', async () => {
  const { world, daemon, saved } = rig()
  const gate = daemon()
  world.pending = true
  gate.ask(row(1), nothing)
  world.pending = false
  const item = gate.held()[0]!
  await gate.release(item, () => {
    assert.equal(saved().length, 1, 'a process that dies in here loses nothing')
    throw new Error('no network')
  })
  assert.equal(saved().length, 1)
  assert.equal(item.nextAtMs, world.now + 2_000)
  await gate.release(item, () => Promise.reject(new Error('still none')))
  assert.equal(item.nextAtMs, world.now + 4_000)
  for (let i = 0; i < 20; i++) await gate.release(item, () => Promise.reject(new Error('none')))
  assert.equal(item.nextAtMs, world.now + 60_000)
  await gate.release(item, nothing)
  assert.deepEqual(gate.held(), [])
  assert.deepEqual(saved(), [])
})

test('what only this process knows is tried once', async () => {
  const { world, daemon } = rig()
  const gate = daemon()
  world.pending = true
  gate.ask({ only: 'session' }, nothing)
  await gate.release(gate.held()[0]!, () => { throw new Error('gone') })
  assert.deepEqual(gate.held(), [])
})

test('an item on its way out that meets another /new is held again, not lost', async () => {
  const { world, daemon, saved } = rig()
  const gate = daemon()
  world.pending = true
  gate.ask(row(1), nothing)
  await gate.release(gate.held()[0]!, () => { assert.equal(gate.ask(row(1), nothing, { claimed: true }), 'held') })
  assert.equal(gate.held().length, 1)
  assert.equal(gate.held()[0]!.claimed, true)
  assert.equal(saved().length, 1)
})

test('the next daemon finds what the last one held, oldest first', () => {
  const { world, daemon } = rig()
  const last = daemon()
  world.pending = true
  last.ask(row(1), nothing, { claimed: true })
  last.ask({ tap: { chatId: '501', messageId: 7 } }, nothing)
  last.ask({ only: 'session' }, nothing)
  const next = daemon()
  assert.deepEqual(next.held().map(({ record, claimed, again }) => [record!.kind, claimed, again]), [['message', false, undefined], ['tap', false, undefined]])
  assert.equal(next.ask(row(1), nothing), 'held')
  assert.equal(next.held().length, 2, 'and does not hold the same row twice')
})

test('a card kept as text comes back with its author, and a broken one is nobody', () => {
  const { files, world, daemon } = rig()
  world.pending = true
  const saved = () => ({ content: 'a line', meta: { chat_id: '9' } })
  const last = daemon()
  last.ask({ message: { chatId: '9', messageId: 3 }, saved, author: { other: 'peer', assistantId: '7' } }, nothing)
  last.ask({ message: { chatId: '9', messageId: 4 }, saved, author: { other: null, assistantId: null } }, nothing)
  const authors = () => daemon().held().map(({ record }) => (record as { author?: unknown }).author)
  assert.deepEqual(authors(), [{ other: 'peer', assistantId: '7' }, undefined])
  files.set(path, '{"held":[{"kind":"card","at":1,"content":"x","meta":{},"author":{"other":"owner","assistantId":7}}]}')
  assert.deepEqual(authors(), [undefined])
})

test('a day is too old for a message, a quarter of an hour for a task from a call', () => {
  const { world, logs, daemon, saved } = rig()
  const gate = daemon()
  world.pending = true
  gate.ask(row(1), nothing)
  gate.ask({ saved: () => ({ content: 'task', meta: { event_type: 'voice_task_dispatch' } }) }, nothing)
  gate.dropExpired()
  assert.equal(gate.held().length, 2)
  world.now += HOUR
  gate.dropExpired()
  assert.deepEqual(saved().map((record) => record.kind), ['message'])
  world.now += 24 * HOUR
  gate.dropExpired()
  assert.deepEqual(gate.held(), [])
  assert.deepEqual(saved(), [])
  assert.equal(logs.length, 2)
})

test('a full disk is said, and this process still holds', () => {
  const { world, logs, daemon } = rig()
  const gate = daemon()
  Object.assign(world, { pending: true, full: true })
  assert.equal(gate.ask(row(1), nothing), 'held')
  assert.equal(gate.held().length, 1)
  assert.match(logs[0]!, /could not be saved/)
})

test('a broken file holds nothing, and a broken record is left out', () => {
  for (const body of ['', '{', 'null', '[]', '{"held":7}', '{"held":[null,7,{"kind":"message"},{"kind":"message","chatId":"x","messageId":1,"at":1},{"kind":"tap","chatId":"501","messageId":0,"at":1},{"kind":"card","at":1,"content":7,"meta":{}},{"kind":"other","chatId":"501","messageId":1,"at":1}]}']) {
    const { files, daemon } = rig()
    files.set(path, body)
    assert.deepEqual(daemon().held(), [], body)
  }
  const { files, daemon } = rig()
  files.set(path, '{"held":[{"kind":"card","at":1,"chatId":"501","messageId":"1","content":"text","meta":{"a":"b","c":7}},{"kind":"tap","chatId":"501","messageId":7,"at":1}]}')
  assert.deepEqual(daemon().held().map(({ record }) => record), [
    { kind: 'card', chatId: '501', messageId: 0, at: 1, content: 'text', meta: { a: 'b' } },
    { kind: 'tap', chatId: '501', messageId: 7, at: 1 },
  ])
})
