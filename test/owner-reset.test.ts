import assert from 'node:assert/strict'
import { test } from 'node:test'
import { supervisorFileBody } from '../bin/hoai-core.mjs'
import { requestOwnerReset } from '../lib/owner-reset.ts'

const now = Date.now()
const dir = '/home/test/.bgos-agent/42'
const marker = dir + '/restart-requested.json'
const pin = dir + '/session-id'
const previous = '11111111-1111-4111-8111-111111111111'

function rig() {
  const files = new Map([[pin, previous], [dir + '/supervisor.json', supervisorFileBody(123, new Date(now).toISOString())]])
  const input = {
    home: '/home/test', assistantId: '42', messageId: 901, sentDate: now, now,
    alive: (pid: number) => pid === 123,
    read: (path: string) => files.get(path) ?? null,
    write: (path: string, value: string) => !!files.set(path, value),
    remove: (path: string) => files.delete(path),
  }
  return { files, input }
}

test('/new persists its claim across restarts and repins before even an older launcher can read the marker', () => {
  const { input, files } = rig()
  assert.equal(requestOwnerReset({ ...input, write: (path, value) => {
    if (path === marker) assert.notEqual(files.get(pin), previous)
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

test('/new ignores old or undated replays and never repins without a live launcher', () => {
  const { input, files } = rig()
  for (const sentDate of [null, 'bad date', now - 3600000]) {
    assert.equal(requestOwnerReset({ ...input, sentDate }), 'stale')
  }
  assert.equal(requestOwnerReset({ ...input, alive: () => false }), 'no_launcher')
  assert.equal(files.get(pin), previous)
  assert.equal(files.has(marker), false)
})

test('/new leaves no restart or changed pin after a failed write', () => {
  for (const fail of [pin, marker, 'all']) {
    const { input, files } = rig()
    assert.equal(requestOwnerReset({ ...input, write: (path, body) =>
      fail !== 'all' && path !== fail && input.write(path, body) }), 'failed')
    assert.equal(files.get(pin), previous)
    assert.equal(files.has(marker), false)
  }
})
