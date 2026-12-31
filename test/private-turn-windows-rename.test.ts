import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createFireLedger, writePrivateJson } from '../lib/private-turn.mjs'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'private-rename-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'turn.ready')
  writeFileSync(path, 'previous')
  return { dir, path }
}

function failure(code: string) {
  return Object.assign(new Error(code), { code })
}

// Only the final rename is simulated. The target and temporary files are real.
function heldTarget(errors: Error[], platform: NodeJS.Platform = 'win32') {
  const sources: string[] = []
  const delays: number[] = []
  const io = {
    platform,
    sleep: (ms: number) => { delays.push(ms) },
    rename(from: string, to: string) {
      sources.push(from)
      const error = errors[sources.length - 1]
      if (error) throw error
      renameSync(from, to)
    },
  }
  return { io, sources, delays }
}

for (const [index, code] of ['EPERM', 'EACCES', 'EBUSY'].entries()) {
  test(`Windows replaces a held private turn file after ${code}`, (t) => {
    const { dir, path } = fixture(t)
    const failures = index + 1
    const { io, sources, delays } = heldTarget(Array.from({ length: failures }, () => failure(code)))
    writePrivateJson(path, { open: true }, io)
    assert.equal(sources.length, failures + 1)
    assert.equal(new Set(sources).size, 1)
    assert.deepEqual(delays, [10, 20, 40].slice(0, failures))
    assert.equal(readFileSync(path, 'utf8'), '{"open":true}')
    assert.deepEqual(readdirSync(dir), ['turn.ready'])
  })
}

test('Windows gives up after five waits, removes the temp and throws the first rename error', (t) => {
  const { dir, path } = fixture(t)
  const first = failure('EPERM')
  const { io, sources, delays } = heldTarget([first, ...Array.from({ length: 5 }, () => failure('EBUSY'))])
  assert.throws(() => writePrivateJson(path, {}, io), (error) => error === first)
  assert.equal(sources.length, 6)
  assert.deepEqual(delays, [10, 20, 40, 80, 160])
  assert.equal(readFileSync(path, 'utf8'), 'previous')
  assert.deepEqual(readdirSync(dir), ['turn.ready'])
})

test('a permanent Windows rename error stops retries immediately', (t) => {
  const { dir, path } = fixture(t)
  const permanent = failure('ENOENT')
  for (const errors of [[permanent], [failure('EPERM'), permanent]]) {
    const { io, sources, delays } = heldTarget(errors)
    assert.throws(() => writePrivateJson(path, {}, io), (error) => error === permanent)
    assert.equal(sources.length, errors.length)
    assert.deepEqual(delays, errors.length === 1 ? [] : [10])
    assert.equal(readFileSync(path, 'utf8'), 'previous')
    assert.deepEqual(readdirSync(dir), ['turn.ready'])
  }
})

for (const platform of ['darwin', 'linux'] as const) {
  test(`${platform} throws each sharing error on the first rename without waiting`, (t) => {
    const { dir, path } = fixture(t)
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      const first = failure(code)
      const { io, sources, delays } = heldTarget([first], platform)
      assert.throws(() => writePrivateJson(path, {}, io), (error) => error === first)
      assert.equal(sources.length, 1)
      assert.deepEqual(delays, [])
      assert.equal(readFileSync(path, 'utf8'), 'previous')
      assert.deepEqual(readdirSync(dir), ['turn.ready'])
    }
  })
}

test('a failed native rename leaves the target directory and no temp file', (t) => {
  const { dir } = fixture(t)
  const target = join(dir, 'directory')
  mkdirSync(target)
  assert.throws(() => writePrivateJson(target, {}))
  assert.deepEqual(readdirSync(dir).sort(), ['directory', 'turn.ready'])
})

test('the fire ledger retries the same completed file while its target is held', (t) => {
  const { dir, path } = fixture(t)
  const { io, sources, delays } = heldTarget([failure('EPERM'), failure('EBUSY')])
  const ledger = createFireLedger({ path, now: () => 42 }, io)
  assert.equal(ledger.record('fire'), true)
  assert.equal(ledger.handledAt('fire'), 42)
  assert.equal(sources.length, 3)
  assert.equal(new Set(sources).size, 1)
  assert.deepEqual(delays, [10, 20])
  assert.deepEqual(readdirSync(dir), ['turn.ready'])
})
