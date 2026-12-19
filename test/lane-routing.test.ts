import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LaneDeliveryLine, eventKey, type Envelope } from '../lib/lane-routing.ts'

test('the legacy path writes nothing and a stalled chat warns once without content across restarts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lane-line-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'delivery.json')
  let active = false
  let checks = 0
  let resolved = false
  const lines: string[] = [], delivered: number[] = []
  const make = () => new LaneDeliveryLine({
    dir, active: () => active, route: () => resolved ? 'OWNER' : 'UNSURE',
    refresh: async () => { checks++ }, history: async () => null,
    deliver: async row => { delivered.push(row.messageId) }, done: () => {}, log: line => lines.push(line),
  })
  const row: Envelope = { chatId: '9', messageId: 1, kind: 'message', raw: { text: 'private fixture' } }
  const first = make()
  assert.equal(first.hold(row), false)
  assert.equal(existsSync(file), false)
  first.confirm(true)
  assert.ok(first.hold(row))
  assert.ok(first.hold({ ...row, messageId: 2 }))
  assert.equal(first.clamp('9', 5), 0)
  assert.equal(first.clamp('8', 5), 5)
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0)
  const snapshot = JSON.parse(readFileSync(file, 'utf8'))
  for (const pending of snapshot.rows) pending.since -= 601_000
  writeFileSync(file, JSON.stringify(snapshot))
  const after = make()
  assert.equal(after.on, true)
  active = true
  after.resume()
  await new Promise(resolve => setTimeout(resolve, 400))
  assert.equal(checks, 2)
  assert.deepEqual(delivered, [])
  resolved = true
  await new Promise(resolve => setTimeout(resolve, 550))
  assert.deepEqual(delivered, [1, 2])
  assert.equal(lines.length, 1)
  assert.doesNotMatch(lines[0]!, /fixture|9/)
  assert.ok(make().hold(row))
  assert.equal(readFileSync(file, 'utf8').includes('private fixture'), false)
  active = false
})

test('reaction ids and edit times distinguish actions on one message', () => {
  const row = { chatId: '9', messageId: 1 }
  const keys = [
    eventKey({ ...row, kind: 'message', raw: {} }),
    eventKey({ ...row, kind: 'tap', raw: {} }),
    ...[1, 2].map(reactionId => eventKey({ ...row, kind: 'reaction', raw: { reactionId } })),
    ...[1, 2].map(edited_at => eventKey({ ...row, kind: 'edit', raw: { edited_at } })),
  ]
  assert.equal(new Set(keys).size, keys.length)
  assert.equal(eventKey({ ...row, kind: 'message', raw: { editedAt: 1 } }), keys[4])
  assert.equal(eventKey({ ...row, kind: 'message', raw: { edited_at: 2 } }), keys[5])
})
