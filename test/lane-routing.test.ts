import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LanePositions, eventKey, noteTaken } from '../lib/lane-routing.ts'

test('only the lowest position survives, with one notice per destination despite a partial failure', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lane-positions-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const make = () => new LanePositions(dir, assert.fail)
  const first = make()
  first.skip('9', 3)
  const path = join(dir, '9.wait')
  const sent: string[] = []
  const send = async (chat: string) => { sent.push(chat) }
  await first.warn('9', '8', send)
  assert.deepEqual(sent, [])
  const old = new Date(Date.now() - 601000)
  utimesSync(path, old, old)
  first.skip('9', 1)
  first.skip('9', 2)
  assert.equal(readFileSync(path, 'utf8'), '1')
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o077, 0)
  await assert.rejects(first.warn('9', '8', async chat => {
    if (chat === '9') throw new Error()
    await send(chat)
  }))
  const next = make()
  next.restore()
  assert.equal(next.skipped.get('9'), 1)
  await next.warn('9', '8', send)
  await next.warn('9', '8', send)
  assert.deepEqual(sent, ['8', '9'])
  next.forget('9')
  assert.ok(!existsSync(path))
})

test('a stamp survives removal of the old files and a delivered position suppresses the notice', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lane-positions-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const positions = new LanePositions(dir, assert.fail)
  positions.stamp('9', 3)
  noteTaken(dir, '9', 3)
  writeFileSync(join(dir, 'heads.json'), '')
  positions.restore()
  await positions.switchedOff('9', 3, async () => assert.fail())
  assert.equal(positions.stamped.get('9'), -3)
  assert.equal(existsSync(join(dir, 'heads.json')), false)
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
