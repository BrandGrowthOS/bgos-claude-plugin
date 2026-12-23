import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createOwnerWakes } from '../lib/private-turn.mjs'
import { admitted, scheduleWake } from './helpers/image-admission.ts'
import { AGENT, OWNER, agentHost, emailFrame, ownerFrame } from './helpers/private-turn-host.ts'

const topic = 'Check the deploy'
const hash = createHash('sha256').update(JSON.stringify([topic, '', topic])).digest('hex')

function forTopic(wakes: ReturnType<typeof createOwnerWakes>) {
  return {
    path: wakes.path,
    record: (id: unknown) => wakes.record(id, topic),
    has: (id: unknown) => wakes.has(id, hash),
  }
}

function list(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'owner-wakes-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const machine = randomUUID()
  const options = { root, assistantId: AGENT, machineId: () => machine }
  const wakes = createOwnerWakes(options)
  const read = () => JSON.parse(readFileSync(wakes.path, 'utf8'))
  return { ...forTopic(wakes), options, read }
}

test('startup needs no files, and losing the whole folder or the list alone loses the approval immediately', async t => {
  const { path, record, has, options } = list(t)
  assert.equal(existsSync(dirname(path)), false)
  for (const target of [path, dirname(path)]) {
    assert.equal(has(1), false)
    assert.equal(await record(1), true)
    assert.equal(has(1), true)
    rmSync(target, { recursive: true })
    assert.equal(has(1), false)
    assert.equal(forTopic(createOwnerWakes(options)).has(1), false)
  }
  assert.equal(await record(2), true)
  assert.deepEqual([1, 2].map(has), [false, true])
})

test('the list is private to the computer and agent, including when either changes during a run', async t => {
  const { options, record, path, has } = list(t)
  await record(1)
  const other = forTopic(createOwnerWakes({ ...options, assistantId: randomUUID() }))
  mkdirSync(dirname(other.path))
  writeFileSync(other.path, readFileSync(path))
  assert.equal(other.has(1), false)
  for (const machineId of [() => '', () => { throw Error('unavailable') }]) {
    const unknown = forTopic(createOwnerWakes({ ...options, machineId }))
    assert.equal(unknown.has(1), false)
    assert.equal(await unknown.record(2), false)
  }
  assert.equal(has(1), true)
  const next = randomUUID()
  const moved = forTopic(createOwnerWakes({ ...options, machineId: () => next }))
  assert.equal(moved.has(1), false)
  assert.equal(await moved.record(2), true)
  assert.deepEqual([1, 2].map(moved.has), [false, true])
  assert.equal(has(2), false)
})

test('only positive whole task numbers qualify, with no coercion and no duplicate entries', async t => {
  const { record, has, read } = list(t)
  await record(1)
  for (const bad of [undefined, null, false, '1', [1], {}, 0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(await record(bad), false)
    assert.equal(has(bad), false)
  }
  for (const id of [5, 2, 8, 5, 1]) await record(id)
  assert.deepEqual(read().entries, [1, 5, 2, 8].map(id => [id, hash]))
  assert.equal(has(3), false)
})

test('empty, partial, older and damaged files give no approvals and a fresh schedule repairs them', async t => {
  const { path, record, has, read, options } = list(t)
  await record(1)
  const valid = read()
  for (const bad of ['', '{', 'null', '{"v":1,"ids":[1]}', ...[
    { ...valid, entries: [1, null] }, { ...valid, entries: [[2, hash]] }, { ...valid, v: 1 }, { ...valid, checksum: '' },
  ].map(row => JSON.stringify(row))]) {
    writeFileSync(path, bad)
    assert.deepEqual([1, 2].map(has), [false, false])
    assert.equal(forTopic(createOwnerWakes(options)).has(1), false)
    assert.equal(await record(3), true)
    assert.deepEqual([1, 2, 3].map(has), [false, false, true])
  }
})

test('a list that cannot be read gives no approval, even in the daemon that wrote it', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async t => {
  const { path, record, has, options } = list(t)
  await record(1)
  chmodSync(path, 0)
  assert.equal(has(1), false)
  assert.equal(forTopic(createOwnerWakes(options)).has(1), false)
  assert.equal(await record(2), true)
  assert.deepEqual([1, 2].map(has), [false, true])
})

test('the one MiB read bound refuses an oversized list until a new schedule replaces it', async t => {
  const { path, record, has } = list(t)
  await record(1)
  const full = readFileSync(path, 'utf8').padEnd(1024 * 1024)
  writeFileSync(path, full)
  assert.equal(has(1), true)
  writeFileSync(path, full + ' ')
  assert.equal(has(1), false)
  assert.equal(await record(2), true)
  assert.deepEqual([1, 2].map(has), [false, true])
})

test('at and beyond 5000 answers, neither age nor position between two saved numbers grants or loses approval', async t => {
  const { options, path, has, record, read } = list(t)
  const entries = Array.from({ length: 5000 }, (_, i) => [2 * (i + 1), hash])
  const checksum = createHash('sha256').update(JSON.stringify([options.machineId(), AGENT, entries])).digest('hex')
  mkdirSync(dirname(path))
  writeFileSync(path, JSON.stringify({ v: 2, entries, checksum }))
  assert.deepEqual([1, 2, 3, 10000].map(has), [false, true, false, true])
  await record(10002)
  assert.equal(read().entries.length, 5001)
  assert.deepEqual([1, 2, 3, 10000, 10001, 10002].map(forTopic(createOwnerWakes(options)).has), [false, true, false, true, false, true])
})

test('when the next entry would exceed the read bound the saved entries stay intact', async t => {
  const { options, path, has, record } = list(t)
  const last = Number.MAX_SAFE_INTEGER
  const overhead = JSON.stringify({ v: 2, entries: [], checksum: '0'.repeat(64) }).length
  const count = Math.floor((1024 * 1024 - overhead + 1) / (JSON.stringify([last, hash]).length + 1))
  const entries = Array.from({ length: count }, (_, i) => [last - i, hash])
  const checksum = createHash('sha256').update(JSON.stringify([options.machineId(), AGENT, entries])).digest('hex')
  mkdirSync(dirname(path))
  const before = JSON.stringify({ v: 2, entries, checksum })
  writeFileSync(path, before)
  assert.equal(await record(last - count), false)
  assert.equal(readFileSync(path, 'utf8'), before)
  assert.deepEqual([last, last - count].map(has), [true, false])
})

test('an interrupted first write, a full disk and a brief write failure never grant an unsaved wake', async t => {
  const { options, record, has, path } = list(t)
  const failed = createOwnerWakes(options, { rename() { throw Error('no space') } })
  assert.equal(await failed.record(1, topic), false)
  assert.equal(existsSync(path), false)
  assert.equal(forTopic(createOwnerWakes(options)).has(1), false)
  assert.equal(await record(2), true)
  assert.equal(await failed.record(3, topic), false)
  assert.deepEqual([1, 2, 3].map(forTopic(createOwnerWakes(options)).has), [false, true, false])
  let tries = 0
  const transient = createOwnerWakes(options, { rename(from, to) {
    if (++tries === 1) throw Error('busy')
    renameSync(from, to)
  } })
  assert.equal(await transient.record(4, topic), true)
  assert.deepEqual([1, 2, 3, 4].map(has), [false, true, false, true])
})

test('a read-only state folder keeps earlier wakes usable, and a later save works after access returns', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async t => {
  const { path, record, has } = list(t)
  await record(1)
  chmodSync(dirname(path), 0o500)
  try {
    assert.equal(await record(2), false)
    assert.deepEqual([1, 2].map(has), [true, false])
  } finally {
    chmodSync(dirname(path), 0o700)
  }
  assert.equal(await record(3), true)
  assert.deepEqual([1, 2, 3].map(has), [true, false, true])
})

test('a schedule outside an owner turn works without any local write and leaves existing approvals alone', async t => {
  const host = agentHost(t)
  host.submit(host.card(ownerFrame('Schedule a check')))
  await scheduleWake(host, { answer: { id: 1 } })
  host.stop()
  const { path, has } = forTopic(host.ownerWakes)
  const original = readFileSync(path)
  writeFileSync(join(dirname(path), '.DS_Store'), '')
  writeFileSync(path + '.lock', JSON.stringify({ pid: process.pid, at: Date.now() }))
  host.card(emailFrame('A note'))
  host.submit(host.card(ownerFrame('Continue')))
  let sent = false
  assert.match(await scheduleWake(host, { body: () => { sent = true } }), /^Scheduled\./)
  assert.equal(sent, true)
  assert.deepEqual(readFileSync(path), original)
  assert.deepEqual([1, 12].map(has), [true, false])
})

test('another daemon sees only completed answers during overlapping schedules and a handover', async t => {
  const host = agentHost(t)
  host.submit(host.card(ownerFrame('Schedule two checks')))
  const other = host.rival()
  let release!: () => void
  const until = new Promise<void>(resolve => { release = resolve })
  const first = scheduleWake(host, { answer: { id: 1 }, until })
  await scheduleWake(host, { answer: { id: 2 } })
  const backup = readFileSync(host.ownerWakes.path)
  host.promote(other)
  assert.deepEqual([1, 2].map(forTopic(host.ownerWakes).has), [false, true])
  release()
  await first
  assert.deepEqual([1, 2].map(forTopic(host.ownerWakes).has), [true, true])
  writeFileSync(host.ownerWakes.path, backup)
  host.restart({ newClaude: true })
  assert.deepEqual([1, 2].map(forTopic(host.ownerWakes).has), [false, true])
})

test('two processes finishing together retain both wake answers', async t => {
  const { options, record } = list(t)
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createOwnerWakes } from ${JSON.stringify(new URL('../lib/private-turn.mjs', import.meta.url).href)}
    import { renameSync } from 'node:fs'
    const [root, assistantId, machine] = process.argv.slice(1)
    const wakes = createOwnerWakes({ root, assistantId, machineId: () => machine }, {
      rename(from, to) {
        console.log('writing')
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150)
        renameSync(from, to)
      }
    })
    if (!await wakes.record(2, 'Check the deploy')) process.exitCode = 1
  `, options.root, AGENT, options.machineId()], { stdio: ['ignore', 'pipe', 'inherit'], timeout: 10000, windowsHide: true })
  t.after(() => { if (child.exitCode === null) child.kill() })
  const exited = once(child, 'exit')
  assert.equal(String((await Promise.race([once(child.stdout, 'data'), exited]))[0]).trim(), 'writing')
  assert.equal(await record(1), true)
  assert.equal((await exited)[0], 0)
  assert.deepEqual([1, 2, 3].map(forTopic(createOwnerWakes(options)).has), [true, true, false])
  const next = forTopic(createOwnerWakes(options))
  writeFileSync(next.path + '.lock', JSON.stringify({ pid: child.pid, at: Date.now() }))
  assert.equal(await next.record(3), true, 'a fresh lock left by an exited writer is reclaimed')
  assert.deepEqual([1, 2, 3].map(next.has), [true, true, true])
})

test('a live writer cannot delay an ordinary owner turn, even with a future lock time', async t => {
  const host = agentHost(t)
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeout: 10000, windowsHide: true })
  t.after(() => { if (child.exitCode === null) child.kill() })
  const { path, has, record } = forTopic(host.ownerWakes)
  await record(1)
  for (const lock of [JSON.stringify({ pid: child.pid, at: Date.now() }), JSON.stringify({ pid: child.pid, at: Date.now() + 3600000 }), '{']) {
    writeFileSync(path + '.lock', lock)
    const start = performance.now()
    host.restart({ newClaude: true })
    let finished = false
    const saving = record(2).then(ok => { finished = true; return ok })
    await new Promise(resolve => setImmediate(resolve))
    host.submit(host.card(ownerFrame('Hello')))
    assert.deepEqual(admitted(host), { actingUserId: OWNER })
    assert.equal(finished, false, 'the message finished before the writer gave up')
    const messageMs = performance.now() - start
    assert.equal(await saving, false)
    const elapsed = performance.now() - start
    t.diagnostic(`startup and chat ${Math.round(messageMs)} ms, writer finished at ${Math.round(elapsed)} ms`)
    assert.ok(elapsed < 1200, 'a single bounded retry window')
    assert.deepEqual([1, 2].map(has), [true, false])
    host.stop()
  }
  writeFileSync(path + '.lock', JSON.stringify({ pid: child.pid, at: Date.now() - 60000 }))
  assert.equal(await record(2), true, 'an abandoned lock can be reclaimed')
  assert.deepEqual([1, 2].map(has), [true, true])
})

test('a valid old checksum on a list of numbers alone does not authorize any words', async t => {
  const { options, path, has } = list(t)
  const ids = [1]
  const checksum = createHash('sha256').update(JSON.stringify([options.machineId(), AGENT, ids])).digest('hex')
  mkdirSync(dirname(path))
  writeFileSync(path, JSON.stringify({ v: 1, ids, checksum }))
  assert.equal(has(1), false)
  const next = createOwnerWakes(options)
  assert.equal(await next.record(1, topic), true)
  assert.equal(await next.record(1, topic, 'Different instructions'), false)
  assert.equal(has(1), true)
  assert.equal(next.has(1, null), false)
})
