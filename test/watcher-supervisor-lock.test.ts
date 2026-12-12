import assert from 'node:assert/strict'
import { fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as watcher from '../bin/hoai-watcher.mjs'
import * as core from '../lib/watcher-core.mjs'
import { nodeFs } from '../lib/watcher-bundle.mjs'

const fixture = join(import.meta.dirname, 'fixtures/supervisor-holder.mjs')
for (const scenario of ['renamed runtime', 'runtime option with filename', 'boot publication race', 'fatal startup', 'fallback fatal startup']) {
  test('Machine lock covers ' + scenario, { timeout: 10000 }, async t => {
    const home = mkdtempSync(join(tmpdir(), 'supervisor-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const runtime = join(home, process.platform === 'win32' ? 'fixture.exe' : 'fixture-runtime')
    if (process.platform !== 'win32') symlinkSync(process.execPath, runtime)
    const args = scenario === 'runtime option with filename' ? ['--diagnostic-dir', home] : []
    const owner = fork(fixture, [join(home, 'holder'), home], { execPath: process.platform === 'win32' ? process.execPath : runtime,
      execArgv: args, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    const exited = once(owner, 'exit')
    t.after(async () => { if (owner.exitCode === null && !owner.signalCode) owner.kill('SIGKILL'); await exited })
    assert.equal((await Promise.race([once(owner, 'message'), exited]))[0], 'holding')
    let waits = 0, runs = 0
    const boot = join(home, '.bgos-agent/watcher/boots.json'), crash = join(home, '.bgos-agent/watcher/crash.json')
    const options = { home, env: {}, trySupervisorLock: () => watcher.trySupervisorLock(join(home, 'lock')),
      sleep: async () => {
        waits++
        assert.equal(existsSync(boot), false)
        assert.equal(existsSync(crash), false)
        assert.equal(runs, 0)
        owner.kill('SIGKILL')
        assert.deepEqual(await exited, [null, 'SIGKILL'])
      },
      ...(scenario === 'fallback fatal startup' && { loadHealth: async () => { throw Error('fixture health failure') } }),
      loadModules: async () => { runs++; if (scenario === 'fatal startup') throw Error('fixture loader failure'); return {} },
      exec: async () => ({}), spawnDetached: () => ({}), fs: nodeFs(), runWatcherImpl: async () => 0, err: () => {} }
    const result = await watcher.main(['run'], options as any)
    assert.equal(waits, 1, 'the second Helper must wait for the live holder')
    assert.equal(JSON.parse(readFileSync(boot, 'utf8')).length, 1)
    assert.equal(existsSync(crash), scenario.includes('fatal'))
    assert.equal(result, scenario.includes('fatal') ? 1 : 0)
  })
}

test('A file reader with watcher and run operands leaves supervision available', { skip: process.platform === 'win32' }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'reader-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const entry = join(home, 'hoai-watcher.mjs'), run = join(home, 'run')
  writeFileSync(entry, 'fixture\n')
  writeFileSync(run, 'fixture\n')
  const reader = spawn('tail', ['-f', entry, 'run'], { cwd: home, stdio: ['ignore', 'pipe', 'ignore'] })
  const exited = once(reader, 'exit')
  t.after(async () => { reader.kill(); await exited })
  await once(reader.stdout!, 'data')
  // Feed the previous implementation the reader's actual argv. The lock
  // implementation has no process inventory dependency.
  const inventory = { listHelperProcesses: async () => ({ ok: true, processes: [{ pid: reader.pid, argv: reader.spawnargs }] }) }
  const previous = (core as any).watcherPeerWatch
  const sleep = async () => { throw Error('the file reader blocked the Helper') }
  const options = { home, ...inventory, sleep, fs: nodeFs(), exec: async () => ({}), spawnDetached: () => ({}),
    trySupervisorLock: () => watcher.trySupervisorLock(join(home, 'lock')), loadModules: async () => ({}), runWatcherImpl: async () => 0,
    ...(previous && { peerWatch: previous({ ...inventory, home, fs: nodeFs(), sleep }) }) }
  assert.equal(await watcher.main(['run'], options as any), 0)
})

test('A pre-lock Windows self update hands the old registered service to the installer before boot', async t => {
  const home = mkdtempSync(join(tmpdir(), 'helper-upgrade-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const bundleDir = join(home, 'bundle'), scriptPath = join(bundleDir, 'bin/hoai-watcher.mjs')
  const spawns: unknown[] = []
  const result = await watcher.main(['run'], { platform: 'win32', home, bundleDir, scriptPath,
    fs: { readFile: () => 'shell.Run "fixture", 0, False\r\n' },
    trySupervisorLock: () => watcher.trySupervisorLock(join(home, 'lock')),
    loadHealth: async () => { throw Error('shared health must wait for service replacement') },
    spawnDetached: (file: string, args: string[]) => { spawns.push([file, args]); return { pid: 42 } },
  } as any)
  assert.equal(result, 0)
  assert.deepEqual(spawns, [[process.execPath, [scriptPath, 'install']]])
  assert.equal(existsSync(join(home, '.bgos-agent/watcher/boots.json')), false)
})

test('Linux uses the abstract socket namespace and Windows uses a local named pipe', async t => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  t.after(() => Object.defineProperty(process, 'platform', platform))
  let endpoint = ''
  t.mock.method(Server.prototype, 'listen', function (options: { path: string }, ready: () => void) {
    endpoint = options.path
    ready()
  })
  t.mock.method(Server.prototype, 'close', (done: () => void) => done())
  for (const os of ['linux', 'win32']) {
    Object.defineProperty(process, 'platform', { ...platform, value: os })
    const release = await watcher.trySupervisorLock('fixture')
    assert.ok(release)
    await release()
    assert.ok(endpoint.startsWith(os === 'linux' ? '\0hoai-supervisor-' : '\\\\.\\pipe\\hoai-supervisor-'))
  }
})

test('An admitted Helper waits for the install transaction before writing its boot', async t => {
  const home = mkdtempSync(join(tmpdir(), 'install-gate-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const options = { home, env: {}, fs: nodeFs(), trySupervisorLock: () => watcher.trySupervisorLock(join(home, 'supervisor')),
    tryInstallationLock: () => watcher.trySupervisorLock(join(home, 'installer')), exec: async () => ({}),
    spawnDetached: () => ({}), loadModules: async () => ({}), runWatcherImpl: async () => 0 }
  let daemon: Promise<number>
  await watcher.withInstallationLock(options, async () => {
    daemon = watcher.main(['run'], options as any)
    await new Promise(done => setTimeout(done, 125))
    assert.equal(existsSync(join(home, '.bgos-agent/watcher/boots.json')), false)
  })
  assert.equal(await daemon!, 0)
  assert.equal(existsSync(join(home, '.bgos-agent/watcher/boots.json')), true)
})

test('The Darwin machine lock remains accessible across accounts with a private umask', { skip: process.platform !== 'darwin' }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'lock-mode-')), path = join(home, 'lock')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const mask = process.umask(0o077)
  try {
    const release = await watcher.trySupervisorLock(path)
    assert.ok(release)
    try { assert.equal(statSync(path).mode & 0o777, 0o644) }
    finally { await release() }
  } finally { process.umask(mask) }
})

test('Darwin publishes the lock at its final mode and distinguishes denied access from contention', { skip: process.platform !== 'darwin' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lock-publication-'))
  const path = join(dir, 'lock')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const link = fs.linkSync
  let published = false
  t.mock.method(fs, 'linkSync', (source: string, dest: string) => {
    assert.equal(dest, path)
    assert.equal(existsSync(path), false)
    assert.equal(statSync(source).mode & 0o777, 0o644)
    link(source, dest)
    published = true
  })
  syncBuiltinESMExports()
  const mask = process.umask(0o777)
  try {
    const release = await watcher.trySupervisorLock(path)
    assert.ok(release)
    try {
      assert.equal(published, true)
      assert.equal(await watcher.trySupervisorLock(path), null)
    } finally { await release() }
    t.mock.method(fs, 'openSync', () => { throw Object.assign(Error('lock access denied'), { code: 'EACCES' }) })
    syncBuiltinESMExports()
    await assert.rejects(watcher.trySupervisorLock(path), { code: 'EACCES' })
  } finally {
    process.umask(mask)
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
})
