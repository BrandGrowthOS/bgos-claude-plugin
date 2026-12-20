import assert from 'node:assert/strict'
import { test } from 'node:test'
import { supervisorFileBody } from '../bin/hoai-core.mjs'
import * as resets from '../lib/owner-reset.ts'

const { requestOwnerReset } = resets
const now = Date.now()
const dir = '/home/test/.bgos-agent/42'
const marker = dir + '/restart-requested.json'
const pin = dir + '/session-id'
const previous = '11111111-1111-4111-8111-111111111111'

function rig() {
  const files = new Map([[pin, previous], [dir + '/supervisor.json', supervisorFileBody(123, new Date(now).toISOString())]])
  const input = {
    home: '/home/test', assistantId: '42', chatId: '501', messageId: 901, sentDate: now, now,
    alive: (pid: number) => pid === 123,
    read: (path: string) => files.get(path) ?? null,
    write: (path: string, value: string) => !!files.set(path, value),
    remove: (path: string) => files.delete(path),
  }
  const floors = () => resets.ownerResetFloors(input.home, '42', dir => [...files.keys()].map(p => p.slice(dir.length + 1)), input.read)
  return { files, input, floors }
}

test('/new persists its claim across restarts and repins before the launcher can read the marker', () => {
  const { input, files, floors } = rig()
  assert.equal(requestOwnerReset({ ...input, write: (path, value) => {
    if (path === marker) {
      assert.notEqual(files.get(pin), previous)
      assert.deepEqual(floors(), new Map([['501', 901]]))
    }
    return input.write(path, value)
  } }), 'restarting')
  assert.match(files.get(pin)!, /^[0-9a-f-]{36}$/)
  assert.equal(JSON.parse(files.get(marker)!).reason, 'owner_reset')
  files.delete(marker)
  const after = files.get(pin)
  for (const messageId of [901, 900]) {
    assert.equal(requestOwnerReset({ ...input, messageId }), 'duplicate')
    assert.equal(files.has(marker), false)
    assert.equal(files.get(pin), after)
  }
})

test('an older launcher claims only the refused /new, even across an immediate upgrade', () => {
  const { input, files, floors } = rig()
  const capable = files.get(dir + '/supervisor.json')!
  files.set(dir + '/supervisor.json', JSON.stringify({ pid: 123, capabilities: ['relaunch'] }))
  const before = new Map(files)
  assert.equal(requestOwnerReset(input), 'upgrade_launcher')
  assert.deepEqual(files, before.set(pin + '.last-reset', '901'))
  assert.equal(floors().size, 0)
  files.set(dir + '/supervisor.json', capable)
  assert.equal(requestOwnerReset({ ...input, now: now + 1_000 }), 'duplicate')
  assert.equal(requestOwnerReset({ ...input, messageId: 902 }), 'restarting')
})

test('a launcher refusal must be saved before it can be reported', () => {
  const { input, files } = rig()
  files.set(dir + '/supervisor.json', JSON.stringify({ pid: 123, capabilities: ['relaunch'] }))
  assert.equal(requestOwnerReset({ ...input, write: () => false }), 'failed')
  assert.equal(files.get(pin), previous)
  assert.equal(files.has(marker), false)
})

test('/new ignores old or undated replays and never repins without a live launcher', () => {
  const { input, files, floors } = rig()
  for (const sentDate of [null, 'bad date', now - 3600000]) {
    assert.equal(requestOwnerReset({ ...input, sentDate }), 'stale')
  }
  assert.equal(requestOwnerReset({ ...input, alive: () => false }), 'no_launcher')
  assert.equal(floors().size, 0)
  assert.equal(requestOwnerReset(input), 'duplicate', 'a refused reset cannot run when a launcher appears')
  assert.equal(files.get(pin), previous)
  assert.equal(files.has(marker), false)
})

test('/new leaves no restart or changed pin after a failed write', () => {
  for (const fail of [pin, marker, pin + '.last-reset.501', 'all']) {
    const { input, files, floors } = rig()
    assert.equal(requestOwnerReset({ ...input, write: (path, body) =>
      fail !== 'all' && path !== fail && input.write(path, body) }), 'failed')
    assert.equal(files.get(pin), previous)
    assert.equal(files.has(marker), false)
    assert.equal(floors().size, 0)
    assert.equal(requestOwnerReset(input), 'restarting', 'a failed reset leaves the same request retryable')
  }
})

test('a later failed handoff preserves the last successful boundary and its pin', () => {
  const { input, files } = rig()
  assert.equal(requestOwnerReset(input), 'restarting')
  files.delete(marker)
  const before = new Map(files)
  assert.equal(requestOwnerReset({ ...input, messageId: 905,
    write: (path, body) => path !== marker && input.write(path, body) }), 'failed')
  assert.deepEqual(files, before)
})
