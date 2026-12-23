/** Real Chromium is serialized; the runner's own worker tests run separately. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { MAX_TEST_WORKERS, partitionTests, testGroups } from '../scripts/run-test-files.mjs'

const ROOT = join(import.meta.dirname, '..')

test('RUN_TESTS_WORKERS limits both test families and the scheduler cap', () => {
  const script = `import { MAX_TEST_WORKERS, testGroups } from './scripts/run-test-files.mjs'; console.log(JSON.stringify({ cap: MAX_TEST_WORKERS, workers: testGroups([]).map(group => group.concurrency) }))`
  for (const workers of ['1', '2']) {
    const output = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT, env: { ...process.env, RUN_TESTS_WORKERS: workers }, encoding: 'utf8',
    }))
    assert.equal(output.cap, Number(workers))
    assert.deepEqual(output.workers, [Number(workers), 1, 1, 1, Number(workers)])
  }
})

test('real Chromium files leave the parallel pool and run with a concurrency of one', () => {
  const groups = testGroups([
    { file: 'test/unit.test.ts', source: "import { test } from 'node:test'" },
    { file: 'test/browser.chromium.test.ts', source: "import { test } from 'node:test'" },
    { file: 'test/hoai-browser-host.test.ts', source: "import { test } from 'node:test'" },
    { file: 'test\\hoai-browser-host.test.ts', source: "import { test } from 'node:test'" },
    { file: 'test/bun.test.ts', source: "import { test } from " + "'bun:test'" },
    { file: 'test\\run-tests-timeout.test.ts', source: "import { test } from 'node:test'" },
  ])
  assert.deepEqual(groups.map(({ files }) => files), [
    ['test/unit.test.ts'], ['test\\run-tests-timeout.test.ts'],
    ['test/browser.chromium.test.ts', 'test/hoai-browser-host.test.ts', 'test\\hoai-browser-host.test.ts'], [], ['test/bun.test.ts'],
  ])
  assert.deepEqual(groups.map(({ concurrency }) => concurrency), [MAX_TEST_WORKERS, 1, 1, 1, MAX_TEST_WORKERS])
  assert.ok(groups[2]!.args.includes('--test-timeout=120000'))
})

test('there are real Chromium files for that rule to hold', () => {
  const files = readdirSync(join(ROOT, 'test')).filter((name) => name.endsWith('.chromium.test.ts'))
  assert.ok(files.includes('remote-browser-controls.chromium.test.ts'))
  assert.ok(files.length >= 5)
})

test('files that boot real daemons leave the pool and run one at a time, after it: side by side they push fixed limits elsewhere past their time', () => {
  const entries = [
    { file: 'test/unit.test.ts', source: "import { test } from 'node:test'" },
    { file: 'test/one.daemon.test.ts', source: "import { test } from 'node:test'" },
    { file: 'test\\two.daemon.test.ts', source: "import { test } from 'node:test'" },
  ]
  assert.deepEqual(partitionTests(entries).parallelFiles, ['test/unit.test.ts'])
  assert.deepEqual(partitionTests(entries).daemonFiles, ['test/one.daemon.test.ts', 'test\\two.daemon.test.ts'])
  const groups = testGroups(entries)
  const pool = groups.findIndex(({ files }) => files.includes('test/unit.test.ts'))
  const daemons = groups.findIndex(({ files }) => files.includes('test/one.daemon.test.ts'))
  assert.ok(daemons > pool, 'after the pool')
  assert.deepEqual(groups[daemons]!.files, ['test/one.daemon.test.ts', 'test\\two.daemon.test.ts'])
  assert.equal(groups[daemons]!.concurrency, 1)
  assert.equal(groups[daemons]!.family, 'node')
  assert.ok(groups[daemons]!.args.includes('--test-timeout=120000'), 'under the same limits as every node file')
})

/** The jobs of the workflow, each as its own text. */
const jobs = () => readFileSync(join(ROOT, '.github', 'workflows', 'tests.yml'), 'utf8').replace(/\r\n/g, '\n').split('\njobs:\n')[1]!.split(/\n(?=  [a-z][\w-]*:\n)/)

test('the files that run one at a time are a part of their own, and every test file is in just one part', () => {
  const entries = readdirSync(join(ROOT, 'test')).filter((name) => name.endsWith('.test.ts'))
    .map((name) => ({ file: `test/${name}`, source: readFileSync(join(ROOT, 'test', name), 'utf8') }))
  const groups = testGroups(entries)
  const filesOf = (part: string) => groups.filter((group) => group.part === part).flatMap(({ files }) => files)
  assert.deepEqual([...filesOf('pool'), ...filesOf('serial')].sort(), entries.map(({ file }) => file).sort())
  for (const { file } of entries) {
    if (/\.(chromium|daemon)\.test\.ts$/.test(file)) assert.ok(filesOf('serial').includes(file), file)
  }
  assert.ok(filesOf('pool').includes('test/run-tests-timeout.test.ts'))
})

test('Windows runs every part, each in a job with its own time, and Linux runs the whole suite', () => {
  const testing = jobs().filter((job) => /^\s+run: npm test$/m.test(job))
  const partOf = (job: string) => /^\s+RUN_TESTS_PART: '(\w+)'$/m.exec(job)?.[1] ?? 'all'
  const on = (system: string) => testing.filter((job) => job.includes(`runs-on: ${system}-latest\n`))
  assert.deepEqual(on('windows').map(partOf).sort(), [...new Set(testGroups([]).map(({ part }) => part))].sort())
  for (const job of on('windows')) assert.match(job, /^    timeout-minutes: \d+$/m, 'a hung job ends')
  assert.deepEqual(on('ubuntu').map(partOf), ['all'])
})

test('there is a real daemon file for that rule to hold', () => {
  const files = readdirSync(join(ROOT, 'test')).filter((name) => name.endsWith('.daemon.test.ts'))
  assert.ok(files.includes('canary-delivery.daemon.test.ts'))
})
