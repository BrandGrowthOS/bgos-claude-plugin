import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { main as watcherMain } from '../bin/hoai-watcher.mjs'
import { autoRefreshWatcher, runReconcileJob } from '../lib/watcher-core.mjs'
import { nodeFs, stageWatcherBundle, watcherHome } from '../lib/watcher-bundle.mjs'
import { installWatcherService, runWatcherActivation, watcherInstallationById, verifyWatcherInstall, watcherServiceSpec } from '../lib/watcher-service.mjs'
import { fakeServiceHost } from './helpers/fake-service-host.ts'
import { memoryFs, type MemoryFs } from './helpers/memory-fs.ts'

for (const platform of ['linux', 'darwin'] as const) {
  for (const fault of ['definition write', 'publish', 'start', 'readiness', 'delayed exit', 'success']) {
    test(platform + ' same-label install with ' + fault, async t => {
      const home = mkdtempSync(join(tmpdir(), 'helper-install-'))
      t.after(() => rmSync(home, { recursive: true, force: true }))
      const fs = nodeFs(), live = watcherHome(home), root = join(home, 'plugin')
      const spec = watcherServiceSpec({ platform, home, uid: 501, bundleDir: live, nodePath: '/fixture/new-node' })
      const list = fs.listDir
      fs.listDir = path => path.startsWith(home + '/') ? list(path) : []
      const old = watcherServiceSpec({ platform, home, uid: 501, bundleDir: live, nodePath: '/fixture/old-node' })
      const host = fakeServiceHost({ platform, fs: fs as unknown as MemoryFs, managerHome: home, uid: 501 })
      const entry = 'bin/hoai-watcher.mjs', file = spec.files[0]!
      const oldEntry = '// previous Helper\n', nextEntry = '// replacement Helper\n'
      const credentials = join(live, 'credentials.json')
      fs.writeFile(join(root, entry), nextEntry)
      fs.writeFile(join(root, 'package.json'), '{"version":"1.0.0"}')
      fs.writeFile(join(live, entry), oldEntry)
      fs.writeFile(credentials, 'previous credentials', { mode: 0o600 })
      if (platform === 'darwin') host.seed.launchd(file.path, old.files[0]!.content)
      else host.seed.unit(old.label, old.files[0]!.content)
      fs.chmod(file.path, 0o640)
      const staged = await stageWatcherBundle({ pluginRoot: root, home, fs, files: [entry] })
      fs.writeFile(join(staged.stage, 'credentials.json'), 'replacement credentials', { mode: 0o600 })
      const write = fs.writeFile
      fs.writeFile = (path, bytes, opts) => {
        if (path === file.path && bytes === file.content) {
          assert.equal(fs.readFile(join(live, entry)), oldEntry)
          assert.equal(fs.readFile(credentials), 'previous credentials')
          if (fault === 'definition write') throw Error('fixture disk full')
        }
        write(path, bytes, opts)
      }
      const rename = fs.rename
      fs.rename = (source, dest) => {
        if (fault === 'publish' && dest === join(live, 'manifest.json')) throw Error('fixture rename failure')
        rename(source, dest)
      }
      const exec: typeof host.exec = async (cmd, args) => {
        if (cmd === 'systemd-run' || args.includes(join(staged.stage, 'owner.plist'))) {
          await runWatcherActivation(spec, staged.stage, { fs, exec, unlock: async () => {}, sleep: async () => {} })
          return { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
        }
        const launching = args.includes('bootstrap') || args.includes('start')
        const newDefinition = fs.readFile(file.path) === file.content
        if (fault === 'start' && launching && newDefinition) {
          if (platform === 'linux') await host.exec('systemctl', ['--user', 'stop', spec.label])
          return { code: 1, stdout: '', stderr: 'replacement cannot start', timedOut: false, error: null }
        }
        const result = await host.exec(cmd, args)
        if (launching && result.code === 0 && newDefinition && fault !== 'delayed exit') {
          assert.equal(fs.exists(join(live, 'manifest.json')), false, 'version committed before readiness')
          const status = platform === 'darwin' ? spec.probeCommand.args : ['--user', 'show', '--property=ActiveState,SubState,MainPID', spec.label]
          const report = await host.exec(platform === 'darwin' ? 'launchctl' : 'systemctl', status)
          const pid = Number(/(?:pid = |MainPID=)(\d+)/.exec(report.stdout)?.[1])
          fs.writeFile(join(staged.stage, 'ready.json'), JSON.stringify({ id: staged.stage.split('/').at(-1), pid, fingerprint: staged.fingerprint }))
        }
        if ((fault === 'readiness' || (fault === 'delayed exit' && host.calls.filter(c => c.includes('SubState') || c.includes('launchctl print')).length > 20)) && newDefinition && result.stdout.includes(platform === 'darwin' ? 'state = running' : 'SubState=running'))
          return { ...result, stdout: result.stdout.replace('state = running', 'state = exited').replace('SubState=running', 'SubState=auto-restart') }
        return result
      }
      const result = await installWatcherService(spec, { fs, exec, bundle: staged, sleep: async () => {} })
      staged.close(result.ok)
      assert.equal(result.ok, fault === 'success', result.message)
      assert.equal(Object.values(host.running()).reduce((a, b) => a + b, 0), 1)
      assert.equal(fs.readFile(file.path), result.ok ? file.content : old.files[0]!.content)
      assert.equal(fs.readFile(join(live, entry)), result.ok ? nextEntry : oldEntry)
      assert.equal(fs.readFile(credentials), result.ok ? 'replacement credentials' : 'previous credentials')
      if (!result.ok) assert.equal(statSync(file.path).mode & 0o777, 0o640)
      assert.equal(statSync(credentials).mode & 0o777, 0o600)
      assert.equal(fs.exists(join(staged.stage, 'previous')), false)
      const persisted = JSON.parse(fs.readFile(join(live, 'install-result.json'))!)
      assert.equal(persisted.ok, result.ok)
    })
  }

  test(platform + ' checks a separate user manager even if its label matches the caller', async () => {
    const home = '/fixture', fs = memoryFs()
    const spec = watcherServiceSpec({ platform, home, uid: 501, nodePath: '/fixture/node' })
    const host = fakeServiceHost({ platform, fs, managerHome: home, uid: 501 })
    for (const scenario of ['old', 'inaccessible', 'upgraded']) {
      const exec: typeof host.exec = async (cmd, args) => {
        const ok = (stdout: string) => ({ code: 0, stdout, timedOut: false, error: null, stderr: '' })
        if (cmd === 'dscl') return ok('nobody -2\nfixture 501\npeer 502')
        if (args[0] === 'list-units') return ok('user@501.service loaded active running\nuser@502.service loaded active running')
        if (cmd === 'id') return ok('peer')
        if (args.includes('--machine=peer@.host') || args.some(s => /^(user|gui)\/502/.test(s))) {
          if (scenario === 'inaccessible') return { ...ok(''), code: 1, stderr: 'Permission denied' }
          if (args.includes('list-unit-files')) return ok(spec.label + '.service enabled')
          if (args.includes('user/502') || args.includes('gui/502')) return ok('  123 0 ' + spec.label)
          return ok(scenario === 'old' ? 'Environment=HOME=/fixture' :
            platform === 'darwin' ? 'HOAI_HELPER_LOCK_PROTOCOL => 1' : 'Environment=HOAI_HELPER_LOCK_PROTOCOL=1')
        }
        return host.exec(cmd, args)
      }
      if (scenario === 'upgraded') await verifyWatcherInstall(spec, { fs, exec })
      else await assert.rejects(verifyWatcherInstall(spec, { fs, exec }), /peer/)
    }
  })
}

test('Linux accepts an empty filtered unit list and rejects manager errors and timeouts', async () => {
  const home = '/fixture', fs = memoryFs()
  const spec = watcherServiceSpec({ platform: 'linux', home, uid: 501, nodePath: '/fixture/node' })
  const host = fakeServiceHost({ platform: 'linux', fs, managerHome: home, uid: 501 })
  for (const [stderr, timedOut, code, error] of [['', false, 1, null], ['no bus', false, 1, null], ['no bus', false, 0, null],
    ['', true, 1, null], ['', false, 2, null], ['', false, 1, 'spawn failed']] as const) {
    const exec: typeof host.exec = async (file, args) => args.includes('list-unit-files')
      ? { code, stdout: '', stderr, timedOut, error } : host.exec(file, args)
    const check = verifyWatcherInstall(spec, { exec, fs })
    if (stderr || timedOut || code !== 1 || error) await assert.rejects(check)
    else await check
  }
})

test('Every manager inventory receives a finite deadline', async () => {
  const fs = memoryFs()
  const spec = watcherServiceSpec({ platform: 'linux', home: '/fixture', uid: 501, nodePath: '/fixture/node' })
  const host = fakeServiceHost({ platform: 'linux', fs, managerHome: spec.home, uid: 501 })
  await verifyWatcherInstall(spec, { fs, exec: async (cmd, args, options) => {
    if (args.includes('list-unit-files') || args.includes('list-units')) {
      assert.ok(options?.timeoutMs && options.timeoutMs <= 30000, cmd)
    }
    return host.exec(cmd, args)
  } })
})

for (const platform of ['linux', 'darwin'] as const) {
  test(platform + ' refuses a readable peer registration before login', async () => {
    const fs = memoryFs()
    const home = '/fixture', peer = '/peer'
    const spec = watcherServiceSpec({ platform, home, uid: 501, nodePath: '/fixture/node' })
    const def = watcherServiceSpec({ platform, home: peer, uid: 502, nodePath: '/fixture/node' }).files[0]!
    fs.writeFile(def.path, def.content.replaceAll('HOAI_HELPER_LOCK_PROTOCOL', 'OLD_PROTOCOL'))
    fs.writeFile(peer + '/.config/systemd/user/default.target.wants/' + def.path.split('/').at(-1), fs.readFile(def.path)!)
    fs.writeFile('/etc/passwd', 'peer:x:502:502::/peer:/bin/sh')
    const host = fakeServiceHost({ platform, fs, managerHome: home, uid: 501 })
    const exec: typeof host.exec = async (file, args) => {
      const ok = (stdout: string) => ({ code: 0, stdout, stderr: '', error: null, timedOut: false })
      if (file === 'dscl') return ok(args.includes('NFSHomeDirectory') ? 'peer /peer' : 'peer 502')
      if (args[0] === 'print' && args.some(s => /^(user|gui)\/502$/.test(s)))
        return { ...ok(''), code: 113, stderr: 'Could not find domain for user' }
      return host.exec(file, args)
    }
    await assert.rejects(verifyWatcherInstall(spec, { fs, exec }), /peer/)
  })
}

test('The registered executable stays present at each bundle publication boundary', async t => {
  const home = mkdtempSync(join(tmpdir(), 'publish-entry-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const fs = nodeFs(), live = watcherHome(home), root = join(home, 'plugin')
  const entry = 'bin/hoai-watcher.mjs'
  const outputs: string[] = []
  fs.writeFile(join(root, entry), 'console.log("candidate")')
  fs.writeFile(join(root, 'package.json'), '{"version":"1.0.0"}')
  fs.writeFile(join(live, entry), 'console.log("previous")')
  const bundle = await stageWatcherBundle({ pluginRoot: root, home, fs, files: [entry] })
  const write = fs.writeFile
  fs.writeFile = (path, bytes, options) => {
    write(path, bytes, options)
    if (path === join(live, entry)) outputs.push(execFileSync(process.execPath, [path], { encoding: 'utf8' }).trim())
  }
  const rename = fs.rename
  fs.rename = (src, dest) => {
    rename(src, dest)
    assert.ok(fs.exists(join(live, entry)), 'missing registered executable')
  }
  bundle.publish()
  bundle.rollback()
  assert.deepEqual(outputs, ['candidate', 'previous'])
  assert.equal(fs.readFile(join(live, entry)), 'console.log("previous")')
})

test('Linux transfers an in-service install to a separate user unit before any live writes', async () => {
  const home = '/fixture', fs = memoryFs()
  const spec = watcherServiceSpec({ platform: 'linux', home, uid: 501, nodePath: '/fixture/node' })
  for (const label of [spec.label, spec.legacy.label]) {
    const stage = join(watcherHome(home), '.install-' + crypto.randomUUID())
    const bundle = { stage, publish: () => assert.fail('published in the old unit'), rollback: () => {} }
    fs.writeFile('/proc/self/cgroup', '0::/user.slice/' + label + '.service\n')
    let released = false
    let properties: readonly string[] = []
    const exec = async (cmd: string, args: readonly string[]) => {
      if (cmd === 'systemctl' && args.includes('--property=LoadState'))
        return { code: 4, stdout: 'LoadState=not-found', stderr: '', error: null, timedOut: false }
      assert.equal(cmd, 'systemd-run')
      properties = args.filter(arg => arg.startsWith('--property='))
      assert.ok(args.includes('--collect'))
      assert.ok(!args.includes('--pipe'), 'worker lifetime must be independent of the caller pipe')
      assert.ok(released)
      assert.equal(args.at(-2), join(stage, 'owner', 'bin', 'hoai-watcher.mjs'))
      assert.equal(args.at(-1), 'activate-staged')
      assert.equal(JSON.parse(fs.readFile(join(spec.bundleDir, 'install-records', basename(stage) + '.json'))!).input.home, home)
      assert.equal(fs.exists(spec.files[0]!.path), false)
      return { code: 1, stdout: '', stderr: 'Failed to start transient service unit: Access denied', error: null, timedOut: false }
    }
    const refused = await installWatcherService(spec, { fs, exec, bundle })
    assert.equal(refused.ok, false)
    assert.equal(fs.exists(spec.files[0]!.path), false)
    const result = await installWatcherService(spec, { fs, exec, bundle, unlock: async () => { released = true } })
    assert.ok(properties.includes('--property=Restart=on-failure'))
    assert.ok(properties.includes('--property=RestartSec=2'))
    assert.deepEqual(properties.filter(arg => arg.startsWith('--property=StartLimit')), ['--property=StartLimitIntervalSec=0'])
    assert.equal(result.ok, false)
    assert.match(result.message, /Access denied/)
    assert.ok(released)
  }
})

for (const platform of ['darwin', 'linux'] as const) {
  test(platform + ' reconciles submissions and retains the ID-specific decision across later attempts', async () => {
    const home = '/fixture', fs = memoryFs()
    const spec = watcherServiceSpec({ platform, home, uid: 501, nodePath: '/fixture/node' })
    const host = fakeServiceHost({ platform, fs, managerHome: home, uid: 501 })
    if (platform === 'darwin') host.seed.launchd(spec.files[0]!.path, spec.files[0]!.content)
    else host.seed.unit(spec.label, spec.files[0]!.content)
    const decisions: string[] = []
    for (const mode of ['refused', 'refused', 'unknown', 'lost reply', 'transport failure', 'accepted after timeout', 'accepted']) {
      const stage = join(spec.bundleDir, '.install-' + crypto.randomUUID())
      const id = basename(stage)
      let checked = false
      const bundle = { stage, publish: () => assert.fail(), rollback: () => assert.fail() }
      const exec = async (file: string, args: readonly string[]) => {
        if (file === 'systemd-run' || args.at(-1) === join(stage, 'owner.plist')) return {
          code: mode === 'accepted' ? 0 : ['refused', 'lost reply', 'transport failure'].includes(mode) ? 1 : null,
          timedOut: mode.includes('timeout') || mode === 'unknown', stdout: '', error: null,
          stderr: mode === 'refused' ? 'Access denied' : mode === 'transport failure' ? 'Transport endpoint is not connected' : 'Manager connection timed out',
        }
        if (args.some(arg => arg.includes(id.slice(9)))) {
          checked = true
          const accepted = mode === 'accepted after timeout'
          return { code: accepted ? 0 : mode === 'unknown' ? 1 : platform === 'darwin' ? 113 : 4,
            stdout: accepted ? 'LoadState=loaded' : mode !== 'unknown' ? 'LoadState=not-found' : '', stderr: '', timedOut: false, error: null }
        }
        return host.exec(file, args)
      }
      const result = await installWatcherService(spec, { bundle, fs, exec, sleep: async () => {} })
      assert.equal(result.id, id)
      assert.equal(checked, mode !== 'accepted')
      assert.equal(fs.exists(stage), mode !== 'refused')
      const later = watcherInstallationById(spec.bundleDir, id, fs)
      if (mode === 'refused') {
        assert.equal(later.ok, false)
        assert.equal(later.pending, undefined)
        decisions.push(id)
      } else assert.equal(later.pending, true)
    }
    for (const id of decisions) {
      let output = ''
      const code = await watcherMain(['status', '--installation', id, '--json'], { home, platform, fs, out(line: string) { output = line } })
      assert.equal(code, 1)
      assert.equal(JSON.parse(output).id, id)
      assert.equal(JSON.parse(output).ok, false)
    }
  })

  test(platform + ' rejects an acknowledgement first observed at 16 seconds', async t => {
    const home = '/fixture', fs = memoryFs()
    const spec = watcherServiceSpec({ platform, home, uid: 501, nodePath: '/new/node' })
    const old = watcherServiceSpec({ platform, home, uid: 501, nodePath: '/old/node' })
    const host = fakeServiceHost({ platform, fs, managerHome: home, uid: 501 })
    const entry = 'bin/hoai-watcher.mjs', dir = spec.bundleDir
    if (platform === 'darwin') host.seed.launchd(old.files[0]!.path, old.files[0]!.content)
    else host.seed.unit(old.label, old.files[0]!.content)
    for (const [root, version] of [[dir, '1.0.0'], ['/package', '2.0.0']]) {
      fs.writeFile(join(root!, entry), '// ' + version)
      fs.writeFile(join(root!, 'package.json'), JSON.stringify({ version }))
    }
    const bundle = await stageWatcherBundle({ fs, home, pluginRoot: '/package', files: [entry] })
    let elapsed = 0
    t.mock.method(performance, 'now', () => elapsed)
    const budgets: number[] = []
    const exec = async (file: string, args: readonly string[], opts?: { timeoutMs?: number }) => {
      const res = await host.exec(file, args)
      const phase = JSON.parse(fs.readFile(join(dir, 'install-transaction.json')) ?? 'null')?.phase
      if (phase === 'trial' && (args.includes('--property=ActiveState,SubState,MainPID') || args.includes('print'))) {
        budgets.push(opts!.timeoutMs!)
        elapsed += 4000
        if (elapsed === 16000) fs.writeFile(join(bundle.stage, 'ready.json'), JSON.stringify({
          id: basename(bundle.stage), pid: Number(/(?:pid = |MainPID=)(\d+)/.exec(res.stdout)?.[1]), fingerprint: bundle.fingerprint,
        }))
      }
      return res
    }
    const result = await runWatcherActivation(spec, bundle.stage, { fs, exec, unlock: async () => {}, sleep: async () => {} })
    assert.equal(result.ok, false)
    assert.deepEqual(budgets, [5000, 5000, 5000, 3000])
    assert.equal(fs.readFile(join(dir, entry)), '// 1.0.0')
  })
}

for (const source of ['heartbeat', 'reconcile job', 'legacy help probe'] as const) {
  test(source + ' leaves the old version live until the manager tries the registered entry', async t => {
    const home = mkdtempSync(join(tmpdir(), 'refresh-handoff-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const dir = watcherHome(home), fs = nodeFs(), env = { USER: 'fixture' }
    const root = join(home, '.claude', 'plugins', 'cache', 'plugin', '2.0.0')
    const manifest = { version: '1.0.0', fingerprint: 'prior', files: ['bin/hoai-watcher.mjs'], pluginRoot: root }
    const entry = manifest.files[0]!
    fs.writeFile(join(dir, entry), '// previous')
    fs.writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
    fs.writeFile(join(root, 'package.json'), '{"version":"2.0.0"}')
    fs.writeFile(join(root, entry), 'if (process.argv[2] === "run") setTimeout(() => process.exit(41), 80)')
    const list = fs.listDir
    fs.listDir = path => path.startsWith(home) ? list(path) : []
    Object.assign(fs, { lockEngineSwap: () => () => {} })
    const uid = process.getuid?.() ?? 501
    const spec = watcherServiceSpec({ platform: 'darwin', home, uid, nodePath: process.execPath, env })
    const host = fakeServiceHost({ platform: 'darwin', fs: fs as unknown as MemoryFs, uid, managerHome: home })
    host.seed.launchd(spec.files[0]!.path, spec.files[0]!.content)
    let stage = '', trialExit: number | null = null
    const exec = async (cmd: string, args: readonly string[]) => {
      if (args.at(-1) === 'help') {
        const probe = spawnSync(cmd, args, { timeout: 3000 })
        return { code: probe.status, stdout: '', stderr: '', error: null, timedOut: false }
      }
      if (args.at(-1)?.endsWith('/owner.plist')) {
        stage = dirname(args.at(-1)!)
        return { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
      }
      if (args.includes('bootstrap') && JSON.parse(fs.readFile(join(dir, 'install-transaction.json')) ?? 'null')?.phase === 'trial') {
        assert.equal(fs.readFile(join(stage, 'previous', entry)), '// previous')
        assert.equal(JSON.parse(fs.readFile(join(dir, 'manifest.json'))!).version, '1.0.0')
        trialExit = spawnSync(process.execPath, [join(dir, entry), 'run'], { timeout: 3000 }).status
      }
      return host.exec(cmd, args)
    }
    const ctx = { env, home, uid, nodePath: process.execPath, platform: 'darwin', fs, exec, manifest,
      now: Date.now, log() {}, execSync: () => ({ code: 1, stdout: '' }), client: { progress: async () => {} },
      modules: { observeMarketplaceInstall: async () => ({ installed: { present: true, version: '2.0.0', installPath: root } }),
        planMachine: () => ({ verdict: 'nothing_to_do', steps: [] }) } }
    if (source === 'heartbeat') {
      await autoRefreshWatcher({ ...ctx, ctx, lastRefresh: null, freshness: { stale: true, installedVersion: '2.0.0', pluginRoot: root },
        writeState: () => {} })
    } else if (source === 'reconcile job') {
      await runReconcileJob(ctx, 'fixture-job', { op: 'reconcile' })
    } else {
      const next = join(dir, 'next')
      fs.writeFile(join(next, 'manifest.json'), JSON.stringify({ ...manifest, version: '2.0.0' }))
      const code = await watcherMain(['help'], { ...ctx, fs, exec, bundleDir: next, out() {}, err() {} })
      assert.equal(code, 1, 'the old caller must leave the live bundle alone')
    }
    assert.ok(stage, 'manager never received the refresh')
    assert.equal(fs.readFile(join(dir, entry)), '// previous')
    assert.equal(JSON.parse(fs.readFile(join(dir, 'manifest.json'))!).version, '1.0.0')
    const result = await runWatcherActivation(spec, stage, { fs, exec, unlock: async () => {}, sleep: async () => {} })
    assert.equal(trialExit, 41)
    assert.equal(result.ok, false)
    assert.equal(fs.readFile(join(dir, entry)), '// previous')
    assert.equal(JSON.parse(fs.readFile(join(dir, 'manifest.json'))!).version, '1.0.0')
  })
}

for (const platform of ['linux', 'darwin'] as const) {
  test(platform + ' reconciles a missing worker on a later heartbeat and fences late acceptance', async t => {
    const home = mkdtempSync(join(tmpdir(), 'refresh-reconcile-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const fs = nodeFs(), dir = watcherHome(home), entry = 'bin/hoai-watcher.mjs'
    const root = join(home, 'package'), env = { USER: 'fixture' }, uid = 501
    const manifest = { version: '1.0.0', fingerprint: 'prior', files: [entry], pluginRoot: root }
    fs.writeFile(join(dir, entry), '// previous')
    fs.writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
    fs.writeFile(join(root, entry), '// candidate')
    fs.writeFile(join(root, 'package.json'), '{"version":"2.0.0"}')
    const read = fs.readFile, list = fs.listDir
    fs.readFile = path => path === '/proc/self/cgroup' ? '0::/fixture\n' :
      path.endsWith('/fixture/cgroup.procs') ? String(process.pid) : read(path)
    fs.listDir = path => path.startsWith(home) ? list(path) : []
    Object.assign(fs, { lockEngineSwap: () => () => {} })
    const spec = watcherServiceSpec({ platform, home, uid, nodePath: process.execPath, env })
    const host = fakeServiceHost({ platform, fs: fs as unknown as MemoryFs, managerHome: home, uid })
    if (platform === 'linux') host.seed.unit(spec.label, spec.files[0]!.content)
    else host.seed.launchd(spec.files[0]!.path, spec.files[0]!.content)
    const stages: string[] = []
    let lookups = 0, manager = 'unavailable', stamp = Date.now()
    const ok = { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
    const exec = async (file: string, args: readonly string[]) => {
      if (args.at(-1) === 'help') return ok
      if (file === 'systemd-run' || args.at(-1)?.endsWith('/owner.plist')) {
        stages.push(file === 'systemd-run' ? dirname(dirname(dirname(args.at(-2)!))) : dirname(args.at(-1)!))
        return stages.length === 1 ? { ...ok, code: 1, stderr: 'The connection was disconnected' } : ok
      }
      if (args.some(arg => arg.includes('hoai-helper-install-'))) {
        lookups++
        if (manager === 'loaded') return { ...ok, stdout: 'LoadState=loaded' }
        return manager === 'absent' ? { ...ok, code: platform === 'linux' ? 4 : 113, stdout: 'LoadState=not-found' } :
          { ...ok, code: 1, stderr: 'Manager unavailable' }
      }
      return host.exec(file, args)
    }
    let lastRefresh: any = null
    const ctx = { exec, uid, env, nodePath: process.execPath }
    const beat = () => autoRefreshWatcher({ ctx, platform, fs, home, manifest,
      now: () => stamp, log() {}, lastRefresh, freshness: { stale: true, installedVersion: '2.0.0', pluginRoot: root },
      writeState: (patch: any) => { lastRefresh = patch.bundleRefresh } })
    await beat()
    const first = stages[0]!, id = basename(first)
    stamp += 7 * 86400000
    await beat()
    assert.equal(watcherInstallationById(dir, id, fs).pending, true)
    assert.equal(stages.length, 1)
    manager = 'loaded'
    stamp += 86400000
    await beat()
    assert.equal(watcherInstallationById(dir, id, fs).pending, true)
    assert.equal(stages.length, 1)
    manager = 'absent'
    stamp += 86400000
    await beat()
    assert.ok(lookups > 1, 'heartbeat must consult the manager again')
    assert.equal(stages.length, 2)
    assert.notEqual(stages[1], first)
    assert.equal(lastRefresh.installationId, basename(stages[1]!))
    const decision = watcherInstallationById(dir, id, fs)
    assert.equal(decision.ok, false)
    assert.ok(!decision.pending)
    const replacement = stages[1]!
    const admitted = await runWatcherActivation(spec, replacement, { fs, unlock: async () => {}, sleep: async () => {},
      exec: async (file: string, args: readonly string[]) => {
        const res = await exec(file, args)
        const pid = /(?:pid = |MainPID=)([1-9]\d*)/.exec(res.stdout)?.[1]
        if (pid && JSON.parse(fs.readFile(join(dir, 'install-transaction.json')) ?? 'null')?.phase === 'trial') {
          fs.writeFile(join(replacement, 'ready.json'), JSON.stringify({ id: basename(replacement), pid: Number(pid),
            fingerprint: JSON.parse(fs.readFile(join(replacement, 'manifest.json'))!).fingerprint }))
        }
        return res
      } })
    assert.equal(admitted.ok, true, admitted.message)
    // Release the original manager command after its replacement has committed.
    const late = spawnSync(process.execPath, [join(first, 'owner', entry), 'activate-staged'], { timeout: 3000 })
    assert.equal(late.status, 0, String(late.stderr))
    // A worker that loaded its modules earlier also observes the decision under the install lock.
    assert.deepEqual(await runWatcherActivation(spec, first, { fs, exec, unlock: async () => {} }), decision)
    assert.deepEqual(watcherInstallationById(dir, id, fs), decision)
    assert.equal(fs.readFile(join(dir, entry)), '// candidate')
  })
}

for (const enablement of ['disabled', 'enabled-runtime']) for (const commit of [true, false]) {
  test('scoped refresh preserves ' + enablement + ' across ' + (commit ? 'commit' : 'rollback'), async () => {
    const home = '/fixture', fs = memoryFs(), entry = 'bin/hoai-watcher.mjs'
    const spec = watcherServiceSpec({ platform: 'linux', home, uid: 501, nodePath: '/fixture/node' })
    const host = fakeServiceHost({ platform: 'linux', fs, managerHome: home })
    host.seed.unit(spec.label, spec.files[0]!.content)
    fs.writeFile(join(spec.bundleDir, entry), '// old')
    fs.writeFile(join('/package', entry), '// next')
    fs.writeFile('/package/package.json', '{"version":"2.0.0"}')
    const bundle = await stageWatcherBundle({ fs, home, pluginRoot: '/package', files: [entry] })
    fs.writeFile(join(bundle.stage, 'activation.json'), JSON.stringify({ ...spec.activation, refresh: true }))
    let current = enablement
    const exec: typeof host.exec = async (file, args) => {
      if (args.includes('is-enabled')) return { code: current === 'disabled' ? 1 : 0, stdout: current, stderr: '', error: null, timedOut: false }
      if (args.includes('stop')) assert.equal(JSON.parse(fs.readFile(join(spec.bundleDir, 'install-records', basename(bundle.stage) + '.json'))!).snapshot.refreshEnablement, enablement)
      if (args.includes('enable')) current = args.includes('--runtime') ? 'enabled-runtime' : 'enabled'
      if (args.includes('disable')) current = 'disabled'
      const res = await host.exec(file, args)
      if (commit && args.includes('start')) {
        const state = await host.exec(file, ['--user', 'show', spec.label])
        fs.writeFile(join(bundle.stage, 'ready.json'), JSON.stringify({ id: basename(bundle.stage),
          pid: Number(/MainPID=(\d+)/.exec(state.stdout)?.[1]), fingerprint: bundle.fingerprint }))
      }
      return res
    }
    const result = await runWatcherActivation(spec, bundle.stage, { fs, exec, unlock: async () => {}, sleep: async () => {} })
    assert.equal(result.ok, commit)
    assert.equal(current, enablement)
    assert.deepEqual([...host.active], [spec.label])
  })
}

for (const enabled of [false, true]) {
  test('a failed migration restores the running legacy unit with enabled=' + enabled, async () => {
    const home = '/fixture', fs = memoryFs()
    const spec = watcherServiceSpec({ platform: 'linux', home, uid: 501, nodePath: '/new/node' })
    const old = watcherServiceSpec({ platform: 'linux', home, uid: 501, nodePath: '/old/node' })
    const host = fakeServiceHost({ platform: 'linux', fs, managerHome: home, uid: 501 })
    host.seed.unit(spec.legacy.label, old.files[0]!.content)
    if (!enabled) host.enabled.delete(spec.legacy.label)
    if (enabled) {
      // Relative paths resolve from the worker's HOME. The system account owns no units.
      fs.writeFile('/etc/passwd', 'system:x:12:12::/:/bin/false\nfixture:x:501:501::/fixture:/bin/sh')
      fs.writeFile(home + '/.config/systemd/user/default.target.wants/' + spec.legacy.label + '.service',
        old.files[0]!.content.replace('HOAI_HELPER_LOCK_PROTOCOL', 'OLD_PROTOCOL'))
      const list = fs.listDir, read = fs.readFile
      fs.listDir = path => list(join(path.startsWith('/') ? '/' : home, path))
      fs.readFile = path => read(join(path.startsWith('/') ? '/' : home, path))
    }
    const entry = 'bin/hoai-watcher.mjs'
    fs.writeFile(join(spec.bundleDir, entry), '// old')
    fs.writeFile(join('/package', entry), '// next')
    fs.writeFile('/package/package.json', JSON.stringify({ version: '2.0.0' }))
    const bundle = await stageWatcherBundle({ fs, home, pluginRoot: '/package', files: [entry] })
    const exec = async (file: string, args: readonly string[]) => {
      if (file === 'systemd-run') {
        await runWatcherActivation(spec, bundle.stage, { fs, exec, unlock: async () => {}, sleep: async () => {} })
        return { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
      }
      if (args.includes('stop') && args.at(-1) === spec.legacy.label) {
        const saved = JSON.parse(fs.readFile(join(spec.bundleDir, 'install-records', basename(bundle.stage) + '.json'))!).snapshot.legacy
        assert.equal(saved.label, spec.legacy.label)
        assert.equal(saved.path, spec.legacy.files[0])
        assert.equal(saved.enabled, enabled ? 'enabled' : 'disabled')
      }
      return host.exec(file, args)
    }
    const result = await installWatcherService(spec, { fs, bundle, exec })
    assert.equal(result.ok, false)
    assert.match(result.message, /Restored the previous Helper/)
    assert.equal(fs.readFile(spec.legacy.files[0]!), old.files[0]!.content)
    assert.equal(host.enabled.has(spec.legacy.label), enabled)
    assert.deepEqual([...host.active], [spec.legacy.label])
    assert.equal(fs.exists(spec.files[0]!.path), false)
    assert.equal(host.enabled.has(spec.label), false)
    assert.equal(fs.readFile(join(spec.bundleDir, entry)), '// old')
  })
}
