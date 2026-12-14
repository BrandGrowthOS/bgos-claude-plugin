import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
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

async function testInterruptions(root: string) {
  const home = join(root, 'home')
  const bundle = join(home, '.bgos-agent/watcher'), model = join(home, 'manager.json')
  function start(op: string, arg = '', cut = '') {
    const flags = process.allowedNodeEnvironmentFlags.has('--experimental-strip-types') ? ['--experimental-strip-types'] : []
    const child = spawn(process.execPath, [...flags, driver, home, op, arg, cut], {
      env: { ...process.env, HOME: home, NODE_COMPILE_CACHE: join(root, 'compile-cache') },
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000,
    })
    let stdout = '', stderr = ''
    child.stdout.setEncoding('utf8').on('data', data => { stdout += data })
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
    const closed = once(child, 'close').then(([status, signal]) => ({ status, signal, stdout, stderr }))
    return { child, closed }
  }
  async function run(op: string, arg = '', cut = '', expected: number[] = [0]) {
    const p = await start(op, arg, cut).closed
    if (cut) assert.equal(p.signal, 'SIGKILL', op + ' ' + cut + ': ' + p.stdout + p.stderr)
    else assert.ok(expected.includes(p.status), op + ' exit ' + p.status + ': ' + p.stdout + p.stderr)
    return p
  }
  async function reset() {
    rmSync(home, { recursive: true, force: true })
    mkdirSync(home)
    await run('seed')
  }
  const stage = () => readFileSync(join(home, 'stage'), 'utf8')
  const id = () => basename(stage())
  const journal = () => join(bundle, 'install-records', id() + '.json')
  const fence = () => join(bundle, 'install-transaction.json')
  const trace = () => readFileSync(join(home, 'trace'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const worker = () => run('worker', '', '', [0, 1])
  const status = async (install = '') => JSON.parse((await run('status', install, '', [0, 1, 78, 2])).stdout)
  async function assertRunning(expected?: string, state?: any) {
    state ??= await status()
    const versions = Object.values(read(model).versions)
    assert.equal(versions.length, 1, 'manager running Helper count')
    assert.equal(state.service.active, true)
    assert.equal(state.manifest.version, versions[0], 'status must identify the running Helper')
    assert.equal(readFileSync(join(bundle, entry), 'utf8'), versions[0])
    if (expected) assert.equal(versions[0], expected)
    return versions[0]
  }
  async function settle() {
    // Deliver the actual persisted manager command when the observer requests it.
    await run('beats')
    if (read(model).queued) {
      await worker()
      await run('beat', '4')
      if (read(model).queued) await worker()
    }
    if (!existsSync(join(home, 'stage'))) {
      await assertRunning('1.0.0')
      assert.equal(read(model).deliveries, 0)
      return
    }
    if (existsSync(join(stage(), 'owner', entry))) await worker()
    const [state, result] = JSON.parse((await run('inspect', id())).stdout)
    const version = await assertRunning(undefined, state)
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
  const check = (name: string, body: () => Promise<void>) => test(name, { timeout: 45_000 }, body)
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
  async function prepared(cut: string, version = '2.0.0') {
    await run('submit', version)
    await run('worker', '', 'write install-transaction.json ' + cut)
  }
  async function restartAtLogin() {
    await run('helper', '', 'Helper reads gate decision')
    const before = read(model).deliveries
    const { child, closed } = start('helper')
    try {
      const queued = await Promise.race([
        once(child.stdout, 'data').then(([line]) => line),
        closed.then(p => { throw Error('Helper exited before redelivery: ' + p.stderr) }),
        new Promise((_, reject) => {
          const timer = setTimeout(() => reject(Error('Helper waited at the gate without redelivering the worker')), 5000)
          child.once('close', () => clearTimeout(timer))
        }),
      ])
      assert.equal(queued, 'worker queued\n')
      assert.equal(read(model).deliveries, before + 1)
      // Deliver the persisted worker. The manager stops this Helper at bootout.
      const delivery = start('worker', 'stop Helper')
      delivery.child.stdout.on('data', line => {
        if (line === 'Helper stopped\n') child.kill('SIGTERM')
      })
      const delivered = await delivery.closed
      assert.equal(delivered.status, 0, delivered.stderr)
      assert.equal((await closed).signal, 'SIGTERM')
      assert.equal(read(journal()).phase, 'done', 'recovery finished before status')
      assert.equal(existsSync(fence()), false)
      await assertRunning('1.0.0')
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
    }
  }
  for (const phase of ['trial', 'restoring']) {
    await check('login redelivers a missing worker after the Helper dies in ' + phase, async () => {
      await reset()
      await prepared(phase, phase === 'trial' ? '2.0.0' : '2.0.0/reject')
      await restartAtLogin()
    })
  }
  async function submitTwo() {
    await reset()
    await run('submit', '2.0.0')
    await run('submit', '3.0.0')
    const [bad, good] = readdirSync(bundle).filter(name => name.startsWith('.install-')).sort()
    assert.ok(bad && good)
    return { bad, good }
  }
  function damageWorkerDirectory(id: string) {
    const path = join(bundle, id, 'owner/bin')
    rmSync(path, { recursive: true })
    writeFileSync(path, 'regular file')
    return path
  }
  await check('a bad worker directory logs its ID and the heartbeat cancels the next submission', async () => {
    const { bad, good } = await submitTwo()
    damageWorkerDirectory(bad)
    const { stderr } = await run('minutes', '120,121')
    assert.equal(stderr.split('\n').filter(line => line.includes(bad) && /EEXIST|ENOTDIR/.test(line)).length, 1)
    assert.equal(read(join(bundle, 'install-records', good + '.json')).decision.canceled, true)
  })
  await check('status names a damaged worker and completes the next cancellation', async () => {
    const { bad, good } = await submitTwo()
    // Interrupt both cancellations after the hourly check, then repair just the second directory.
    damageWorkerDirectory(bad)
    const second = damageWorkerDirectory(good)
    await run('beat', '2')
    rmSync(second)
    const { stdout, stderr } = await run('status', '', '', [78])
    assert.equal(stderr.trim().split('\n').length, 1, stderr)
    assert.ok(stderr.includes(bad), stderr)
    assert.match(stderr, /EEXIST|ENOTDIR/)
    const state = JSON.parse(stdout)
    assert.equal(state.installation.id, good)
    assert.equal(state.installation.canceled, true)
    await assertRunning('1.0.0', state)
  })
  await check('a damaged record reports once per hour on the same Helper', async () => {
    await reset()
    await run('submit', '2.0.0')
    writeFileSync(journal(), '{')
    const { stderr } = await run('minutes', '0,1,2,3,4,5,6,7,8,9,59,60')
    assert.deepEqual(stderr.split('\n').filter(line => line.includes(id())).map(line => line.split(' ')[0]), ['0', '60'])
  })
  for (const phase of ['submitted', 'prepared']) {
    await check('a damaged ' + phase + ' worker reports once and stays stopped', async () => {
      await reset()
      if (phase === 'prepared') await prepared(phase)
      else await run('submit', '2.0.0')
      const saved = readFileSync(journal())
      writeFileSync(journal(), '{')
      const p = await worker()
      assert.deepEqual(p.stderr.trim().split('\n'), ['Inspect the per-ID installation record and restore a verified copy before retrying the Helper installation.'])
      assert.equal(p.status, 0)
      assert.deepEqual(Object.values(read(model).versions), ['1.0.0'])
      assert.equal((await status(id())).recoveryRequired, true)
      if (phase === 'submitted') {
        write(model, { ...read(model), workerExit: p.status })
        writeFileSync(journal(), saved)
        await run('beat', '2')
        assert.equal(read(model).lastDispatch, 'kickstart', 'resume the repaired submission')
        await worker()
        await assertRunning('2.0.0')
      }
    })
  }
  await check('launchd backs off a worker crash within the documented redispatch budget', async () => {
    await reset()
    await run('submit', '2.0.0')
    assert.match(readFileSync(join(stage(), 'owner.plist'), 'utf8'), /<key>ThrottleInterval<\/key><integer>2<\/integer>/)
  })
  for (const cut of ['mkdir ID', 'flushed temp install-records/ID.json']) {
    await check('the next heartbeat cleans the unpublished stage after ' + cut, async () => {
      await reset()
      await run('submit', '2.0.0', cut)
      assert.equal(readdirSync(bundle).filter(name => name.startsWith('.install-')).length, 1)
      const records = join(bundle, 'install-records')
      mkdirSync(records, { recursive: true })
      const other = 'notes.json.in-progress'
      writeFileSync(join(records, other), 'keep')
      if (cut.startsWith('flushed')) assert.equal(readdirSync(records).length, 2)
      await run('beat', '0')
      assert.deepEqual(readdirSync(bundle).filter(name => name.startsWith('.install-')), [])
      assert.deepEqual(readdirSync(records), [other])
      assert.equal(read(model).deliveries, 0)
    })
  }
  await check('High 1 repaired journal with an exited worker', async () => {
    await reset()
    await prepared('trial')
    const file = existsSync(journal()) ? journal() : join(stage(), 'activation.json')
    const saved = readFileSync(file)
    writeFileSync(file, '{')
    const exit = (await worker()).status
    write(model, { ...read(model), workerExit: exit })
    writeFileSync(file, saved)
    await run('beat', '2')
    const afterBeat = read(model)
    if (afterBeat.queued) await worker()
    await assertRunning('1.0.0')
    assert.equal(afterBeat.lastDispatch, 'kickstart', 'redeliver the loaded, exited worker')
    assert.equal(exit, 0, 'a reported record stays stopped until repair')
    assert.equal((await status(id())).pending, undefined)
  })
  await check('High 2 partial rollback record', async () => {
    await reset()
    await prepared('prepared')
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
    await worker()
    await assertRunning('1.0.0')
    assert.equal((await status(id())).recoveryRequired, true)
  })
  await check('Medium 1 active rollback copy after delayed cancellation', async () => {
    await reset()
    await run('submit', '3.0.0')
    const delayed = stage()
    const input = existsSync(journal()) ? read(journal()).input : read(join(delayed, 'activation.json'))
    await run('submit', '2.0.0')
    await worker()
    assert.deepEqual(Object.values(read(model).versions), ['2.0.0'])
    // A previously loaded worker did not understand cancellation intent. Its
    // prepared snapshot records the Helper that committed while it was delayed.
    writeFileSync(join(home, 'stage'), delayed)
    rmSync(journal(), { force: true })
    write(join(delayed, 'activation.json'), input)
    await run('worker', '', 'write install-transaction.json prepared')
    legacyPrepared()
    const activation = join(stage(), 'activation.json')
    write(activation, { ...read(activation), canceling: true })
    const backup = join(stage(), 'previous', entry)
    await run('beat', '2')
    assert.equal(readFileSync(backup, 'utf8'), '2.0.0')
    await worker()
    await assertRunning('2.0.0')
    assert.ok(!existsSync(fence()))
  })
  await check('Medium 2 read-only worker directory', async () => {
    await reset()
    await run('submit', '2.0.0')
    await run('submit', '3.0.0')
    const stages = readdirSync(bundle).filter(name => name.startsWith('.install-')).sort()
    const locked = join(bundle, stages[0]!, 'owner/bin')
    chmodSync(locked, 0o500)
    try {
      await run('beat', '2')
      const failed = await status(stages[0])
      assert.equal(failed.ok, false)
      assert.equal(failed.pending, undefined)
      assert.match(failed.message, /EACCES|EROFS|EPERM|read-only/i)
      assert.equal((await status(stages[1])).canceled, true)
      await assertRunning('1.0.0')
    } finally { chmodSync(locked, 0o700) }
  })
  await check('Low sole compacted legacy receipt and ambiguous legacy order', async () => {
    await reset()
    await run('submit', '2.0.0')
    const first = id(), results = join(bundle, 'install-results')
    mkdirSync(results, { recursive: true })
    rmSync(journal(), { force: true })
    rmSync(stage(), { recursive: true })
    write(join(results, first + '.json'), { id: first, ok: false, canceled: true, message: 'canceled' })
    await run('beat', '2')
    assert.equal((await status()).installation?.id, first)
    await assertRunning('1.0.0')
    await run('submit', '3.0.0')
    const second = id()
    if (existsSync(journal())) {
      write(join(stage(), 'activation.json'), read(journal()).input)
      rmSync(journal())
    }
    write(join(results, second + '.json'), { id: second, ok: false, canceled: true, message: 'canceled' })
    await run('beat', '4')
    assert.equal((await status()).installation.recoveryRequired, true)
    assert.equal(read(join(bundle, 'install-result.json')).id, first)
  })
  await check('a delayed new-format submission and delivery preserve a later commit', async () => {
    await reset()
    await run('submit', '3.0.0')
    const delayed = stage()
    await run('submit', '2.0.0')
    await worker()
    writeFileSync(join(home, 'stage'), delayed)
    const decision = JSON.parse((await run('resubmit')).stdout)
    assert.equal(decision.canceled, true)
    await worker()
    assert.deepEqual(await status(id()), decision)
    await assertRunning('2.0.0')
  })
  await reset()
  const initial = join(root, 'previous-helper')
  cpSync(home, initial, { recursive: true })
  for (const reject of [false, true]) {
    const version = reject ? '2.0.0/reject' : '2.0.0'
    await reset()
    await run('submit', version)
    const checkpoint = join(root, reject ? 'rejected' : 'submitted')
    cpSync(home, checkpoint, { recursive: true })
    await worker()
    await assertRunning(reject ? '1.0.0' : '2.0.0')
    const cuts = trace().filter(event => event.op === 'submit' || event.op === 'worker')
    for (const event of cuts) {
      await check((reject ? 'rollback' : 'install') + '/' + event.op + '/' + event.serial + ' ' + event.label, async () => {
        rmSync(home, { recursive: true, force: true })
        cpSync(event.op === 'submit' ? initial : checkpoint, home, { recursive: true })
        await run(event.op, event.op === 'submit' ? version : '', String(event.serial))
        if (event.op === 'worker' && ['trial', 'restoring'].includes(read(journal()).phase)) await restartAtLogin()
        else await settle()
      })
    }
  }
}

if (process.platform === 'win32') {
  test.skip('POSIX Helper installation crash recovery', () => {})
} else {
  const root = mkdtempSync(join(tmpdir(), 'install-cuts-'))
  try { await testInterruptions(root) }
  finally { rmSync(root, { recursive: true, force: true }) }
}
