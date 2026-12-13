import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { nodeFs } from '../lib/watcher-bundle.mjs'
import { watcherInstallationById } from '../lib/watcher-service.mjs'

const driver = fileURLToPath(new URL('./fixtures/watcher-install-crash.mjs', import.meta.url))
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value))
const entry = 'bin/hoai-watcher.mjs'

test('an interrupted installation converges through heartbeat, manager delivery and status at every durable cut',
  { skip: process.platform === 'win32', timeout: 260_000 }, t => {
  const root = mkdtempSync(join(tmpdir(), 'install-cuts-')), home = join(root, 'home')
  const bundle = join(home, '.bgos-agent/watcher'), model = join(home, 'manager.json')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  function run(op: string, arg = '', cut = '', expected: number[] = [0]) {
    const p = spawnSync(process.execPath, [...(process.allowedNodeEnvironmentFlags.has('--experimental-strip-types') ? ['--experimental-strip-types'] : []), driver, home, op, arg, cut],
      { encoding: 'utf8', env: { ...process.env, HOME: home, NODE_COMPILE_CACHE: join(root, 'compile-cache') }, timeout: 30000 })
    if (cut) assert.equal(p.signal, 'SIGKILL', op + ' ' + cut + ': ' + p.stdout + p.stderr)
    else assert.ok(expected.includes(p.status!), op + ' exit ' + p.status + ': ' + p.stdout + p.stderr)
    return p
  }
  function reset() {
    rmSync(home, { recursive: true, force: true })
    mkdirSync(home)
    run('seed')
  }
  const stage = () => readFileSync(join(home, 'stage'), 'utf8')
  const id = () => basename(stage())
  const journal = () => join(bundle, 'install-records', id() + '.json')
  const fence = () => join(bundle, 'install-transaction.json')
  const trace = () => readFileSync(join(home, 'trace'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const worker = () => run('worker', '', '', [0, 1])
  const status = (install = '') => JSON.parse(run('status', install, '', [0, 1, 78, 2]).stdout)
  function assertRunning(expected?: string, state = status()) {
    const versions = Object.values(read(model).versions)
    assert.equal(versions.length, 1, 'manager running Helper count')
    assert.equal(state.service.active, true)
    assert.equal(state.manifest.version, versions[0], 'status must identify the running Helper')
    assert.equal(readFileSync(join(bundle, entry), 'utf8'), versions[0])
    if (expected) assert.equal(versions[0], expected)
    return versions[0]
  }
  function settle() {
    // Deliver the actual persisted manager command when the observer requests it.
    run('beats')
    if (read(model).queued) {
      worker()
      run('beat', '4')
      if (read(model).queued) worker()
    }
    if (!existsSync(join(home, 'stage'))) {
      assertRunning('1.0.0')
      assert.equal(read(model).deliveries, 0)
      return
    }
    if (existsSync(join(stage(), 'owner', entry))) worker()
    const [state, result] = JSON.parse(run('inspect', id()).stdout)
    const version = assertRunning(undefined, state)
    // A cut while flushing the very first temp file has no installation ID on
    // disk yet. Status still names the previous Helper, and delivery never began.
    if (!existsSync(journal()) && !existsSync(join(stage(), 'activation.json')) &&
        !existsSync(join(bundle, 'install-results', id() + '.json')) && !existsSync(join(stage(), 'owner'))) {
      assert.equal(version, '1.0.0')
      assert.equal(read(model).deliveries, 0)
      return
    }
    assert.ok(!result.pending && !result.recoveryRequired)
    assert.equal(result.ok, version === '2.0.0')
    assert.equal(state.installation.id, id())
  }
  const failures: string[] = []
  function check(name: string, body: () => void) {
    try { body() }
    catch (error) { failures.push(name + ': ' + (error as Error).message) }
  }
  function legacyPrepared() {
    // Feed an actual interrupted snapshot to the reader for the preceding on-disk format.
    if (existsSync(journal())) {
      const record = read(journal())
      write(fence(), { id: id(), phase: record.phase, ...record.snapshot })
      write(join(stage(), 'publication.json'), record.snapshot.files)
      write(join(stage(), 'activation.json'), record.input)
      rmSync(journal())
    }
  }
  function prepared(cut: string, version = '2.0.0') {
    run('submit', version)
    run('worker', '', 'write install-transaction.json ' + cut)
  }
  check('High 1 repaired journal with an exited worker', () => {
    reset()
    prepared('trial')
    const file = existsSync(journal()) ? journal() : join(stage(), 'activation.json')
    const saved = readFileSync(file)
    writeFileSync(file, '{')
    const exit = worker().status
    write(model, { ...read(model), workerExit: exit })
    writeFileSync(file, saved)
    run('beat', '2')
    const afterBeat = read(model)
    if (afterBeat.queued) worker()
    assertRunning('1.0.0')
    assert.equal(afterBeat.lastDispatch, 'kickstart', 'redeliver the loaded, exited worker')
    assert.equal(exit, 1, 'failure-only manager must redeliver the worker')
    assert.equal(status(id()).pending, undefined)
  })
  check('High 2 partial rollback record', () => {
    reset()
    prepared('prepared')
    const file = existsSync(journal()) ? journal() : fence()
    const saved = read(file)
    if (saved.format === 1 && saved.snapshot) {
      // Removing even an otherwise optional-looking field from a complete snapshot
      // must invalidate the whole record, including nested service inputs.
      for (const section of ['', 'input', 'snapshot', 'decision']) {
        for (const key of Object.keys((section ? saved[section] : saved) ?? {})) {
          const partial = structuredClone(saved)
          delete (section ? partial[section] : partial)[key]
          write(file, partial)
          assert.equal(watcherInstallationById(bundle, id(), nodeFs()).recoveryRequired, true, section + '.' + key)
        }
      }
    }
    delete (saved.snapshot ?? saved).original
    if (saved.format === 1 && saved.snapshot) {
      // Require the rollback field even when the remaining record has a valid checksum.
      const { digest, ...body } = saved
      saved.digest = createHash('sha256').update(JSON.stringify(body)).digest('hex')
    }
    write(file, saved)
    worker()
    assertRunning('1.0.0')
    assert.equal(status(id()).recoveryRequired, true)
  })
  check('Medium 1 active rollback copy after delayed cancellation', () => {
    reset()
    run('submit', '3.0.0')
    const delayed = stage()
    const input = existsSync(journal()) ? read(journal()).input : read(join(delayed, 'activation.json'))
    run('submit', '2.0.0')
    worker()
    assert.deepEqual(Object.values(read(model).versions), ['2.0.0'])
    // A previously loaded worker did not understand cancellation intent. Its
    // prepared snapshot records the Helper that committed while it was delayed.
    writeFileSync(join(home, 'stage'), delayed)
    rmSync(journal(), { force: true })
    write(join(delayed, 'activation.json'), input)
    run('worker', '', 'write install-transaction.json prepared')
    legacyPrepared()
    const activation = join(stage(), 'activation.json')
    write(activation, { ...read(activation), canceling: true })
    const backup = join(stage(), 'previous', entry)
    run('beat', '2')
    assert.equal(readFileSync(backup, 'utf8'), '2.0.0')
    worker()
    assertRunning('2.0.0')
    assert.ok(!existsSync(fence()))
  })
  check('Medium 2 read-only worker directory', () => {
    reset()
    run('submit', '2.0.0')
    run('submit', '3.0.0')
    const stages = readdirSync(bundle).filter(name => name.startsWith('.install-')).sort()
    const locked = join(bundle, stages[0]!, 'owner/bin')
    chmodSync(locked, 0o500)
    try {
      run('beat', '2')
      const failed = status(stages[0])
      assert.equal(failed.ok, false)
      assert.equal(failed.pending, undefined)
      assert.match(failed.message, /EACCES|EROFS|EPERM|read-only/i)
      assert.equal(status(stages[1]).canceled, true)
      assertRunning('1.0.0')
    } finally { chmodSync(locked, 0o700) }
  })
  check('Low sole compacted legacy receipt and ambiguous legacy order', () => {
    reset()
    run('submit', '2.0.0')
    const first = id(), results = join(bundle, 'install-results')
    mkdirSync(results, { recursive: true })
    rmSync(journal(), { force: true })
    rmSync(stage(), { recursive: true })
    write(join(results, first + '.json'), { id: first, ok: false, canceled: true, message: 'canceled' })
    run('beat', '2')
    assert.equal(status().installation?.id, first)
    assertRunning('1.0.0')
    run('submit', '3.0.0')
    const second = id()
    if (existsSync(journal())) {
      write(join(stage(), 'activation.json'), read(journal()).input)
      rmSync(journal())
    }
    write(join(results, second + '.json'), { id: second, ok: false, canceled: true, message: 'canceled' })
    run('beat', '4')
    assert.equal(status().installation.recoveryRequired, true)
    assert.equal(read(join(bundle, 'install-result.json')).id, first)
  })
  check('a delayed new-format submission and delivery preserve a later commit', () => {
    reset()
    run('submit', '3.0.0')
    const delayed = stage()
    run('submit', '2.0.0')
    worker()
    writeFileSync(join(home, 'stage'), delayed)
    const decision = JSON.parse(run('resubmit').stdout)
    assert.equal(decision.canceled, true)
    worker()
    assert.deepEqual(status(id()), decision)
    assertRunning('2.0.0')
  })
  let total = 0
  reset()
  const initial = join(root, 'previous-helper')
  cpSync(home, initial, { recursive: true })
  for (const reject of [false, true]) {
    const version = reject ? '2.0.0/reject' : '2.0.0'
    reset()
    run('submit', version)
    const checkpoint = join(root, reject ? 'rejected' : 'submitted')
    cpSync(home, checkpoint, { recursive: true })
    worker()
    assertRunning(reject ? '1.0.0' : '2.0.0')
    const cuts = trace().filter(event => event.op === 'submit' || event.op === 'worker')
    for (const event of cuts) {
      check((reject ? 'rollback' : 'install') + '/' + event.op + '/' + event.serial + ' ' + event.label, () => {
        rmSync(home, { recursive: true, force: true })
        cpSync(event.op === 'submit' ? initial : checkpoint, home, { recursive: true })
        run(event.op, event.op === 'submit' ? version : '', String(event.serial))
        settle()
      })
    }
    total += cuts.length
    t.diagnostic((reject ? 'Rollback' : 'Install') + ' durable writes, removals and manager boundaries: ' + cuts.length)
  }
  t.diagnostic('SIGKILL cuts: ' + total + ', review scenarios: 5, duplicate submission: 1')
  assert.deepEqual(failures, [])
})
