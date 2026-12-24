import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LASTING_REFUSAL_MS, LanePositions, SharingRefusal, eventKey, noteTaken } from '../lib/lane-routing.ts'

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

test('a refusal counts as off only once it lasts, and never after sharing was on', () => {
  const refusal = new SharingRefusal()
  assert.equal(refusal.refused(false, 0), false, 'the first one may pass')
  assert.equal(refusal.refused(false, LASTING_REFUSAL_MS - 1), false)
  assert.equal(refusal.refused(true, LASTING_REFUSAL_MS), false, 'sharing was on: never')
  assert.equal(refusal.refused(false, LASTING_REFUSAL_MS), true)
  refusal.answered()
  assert.equal(refusal.refused(false, LASTING_REFUSAL_MS + 1), false, 'a clear answer starts the count again')
})

test('that sharing was on survives a restart, until a clear off', t => {
  const dir = mkdtempSync(join(tmpdir(), 'lane-positions-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const make = () => { const p = new LanePositions(dir, assert.fail); p.restore(); return p }
  assert.equal(make().wasOn(), false)
  make().confirmed(true)
  assert.equal(make().wasOn(), true)
  make().confirmed(false)
  assert.equal(make().wasOn(), false)
  make().stamp('9', 3)
  assert.equal(make().wasOn(), true, 'a message for a private session proves it too')
})

test('a removal and a final count share the reaction id and are still their own actions', () => {
  const key = (raw: Record<string, unknown>) => eventKey({ chatId: '9', messageId: 1, kind: 'reaction', raw: { reactionId: '7', ...raw } })
  const actions = [key({}), key({ removed: true }), key({ reactionCount: 2 }), key({ removed: true, reactionCount: 0 })]
  assert.equal(new Set(actions).size, 4)
  assert.equal(key({ removed: false }), key({}), 'a repeat of the reaction is still a repeat')
  assert.equal(key({ removed: true }), key({ removed: true, emoji: '' }), 'and so is a repeat of its removal')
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
