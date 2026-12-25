/** Real Chromium is serialized; the runner's own worker tests run separately. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { MAX_TEST_WORKERS, partitionTests, testGroups } from '../scripts/run-test-files.mjs'
import { bashOrSkip } from './helpers/posix-bash.ts'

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

test('the real Chrome files and the real daemon files are a part each, and every test file is in just one part', () => {
  const entries = readdirSync(join(ROOT, 'test')).filter((name) => name.endsWith('.test.ts'))
    .map((name) => ({ file: `test/${name}`, source: readFileSync(join(ROOT, 'test', name), 'utf8') }))
  const groups = testGroups(entries)
  const filesOf = (part: string) => groups.filter((group) => group.part === part).flatMap(({ files }) => files)
  assert.deepEqual([...filesOf('pool'), ...filesOf('chromium'), ...filesOf('daemon')].sort(), entries.map(({ file }) => file).sort())
  for (const { file } of entries) {
    const own = /\.(chromium|daemon)\.test\.ts$/.exec(file)?.[1]
    if (own) assert.ok(filesOf(own).includes(file), file)
  }
  assert.ok(filesOf('chromium').includes('test/hoai-browser-host.test.ts'))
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

type Job = { name?: string; needs?: string[]; if?: string; 'runs-on': string; steps: { run?: string; env?: Record<string, string> }[] }

test('the check named test (windows) is green only when every Windows job is, also when one was cut or did not run', (t) => {
  const yaml = readFileSync(join(ROOT, '.github', 'workflows', 'tests.yml'), 'utf8')
  const parsed = execFileSync('bun', ['-e', 'console.log(JSON.stringify(Bun.YAML.parse(await Bun.stdin.text())))'], { input: yaml, encoding: 'utf8' })
  const all: Record<string, Job> = JSON.parse(parsed).jobs
  const named = Object.values(all).filter(({ name }) => name === 'test (windows)')
  assert.equal(named.length, 1)
  const check = named[0]!
  const windows = Object.keys(all).filter((id) => all[id]!['runs-on'] === 'windows-latest' && all[id]!.steps.some(({ run }) => run === 'npm test'))
  assert.ok(windows.length > 1)
  assert.deepEqual([...check.needs ?? []].sort(), windows.sort())
  assert.equal(check.if, 'always()', 'without it the check is skipped after a red job, and GitHub lets a skipped check through')
  for (const job of [check, ...windows.map((id) => all[id]!)]) assert.doesNotMatch(JSON.stringify(job), /continue-on-error/)
  assert.equal(check.steps.length, 1)
  const { run, env } = check.steps[0]!
  assert.deepEqual(env, { RESULTS: "${{ join(needs.*.result, ' ') }}" })

  const bash = bashOrSkip(t)
  if (!bash) return
  const exit = (results: string[]) => spawnSync(bash, ['-e', '-c', run!], { env: { ...process.env, RESULTS: results.join(' ') } }).status
  const green = windows.map(() => 'success')
  assert.equal(exit(green), 0)
  for (const bad of ['failure', 'cancelled', 'skipped']) {
    for (const i of windows.keys()) assert.equal(exit(green.map((ok, at) => at === i ? bad : ok)), 1, `${windows[i]} ${bad}`)
  }
  assert.equal(exit([]), 1, 'no results prove nothing')
})

test('there is a real daemon file for that rule to hold', () => {
  const files = readdirSync(join(ROOT, 'test')).filter((name) => name.endsWith('.daemon.test.ts'))
  assert.ok(files.includes('canary-delivery.daemon.test.ts'))
})
