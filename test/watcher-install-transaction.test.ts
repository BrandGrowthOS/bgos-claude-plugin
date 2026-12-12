import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { nodeFs, stageWatcherBundle, watcherHome } from '../lib/watcher-bundle.mjs'
import { installWatcherService, runWatcherActivation, verifyWatcherInstall, watcherServiceSpec } from '../lib/watcher-service.mjs'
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
  fs.writeFile(join(root, entry), '// new')
  fs.writeFile(join(root, 'package.json'), '{"version":"1.0.0"}')
  fs.writeFile(join(live, entry), '// old')
  const bundle = await stageWatcherBundle({ pluginRoot: root, home, fs, files: [entry] })
  const rename = fs.rename
  fs.rename = (src, dest) => {
    rename(src, dest)
    assert.ok(fs.exists(join(live, entry)), 'missing registered executable')
  }
  bundle.publish()
  bundle.rollback()
  assert.equal(fs.readFile(join(live, entry)), '// old')
})

test('Linux transfers an in-service install to a separate user unit before any live writes', async () => {
  const home = '/fixture', fs = memoryFs()
  const spec = watcherServiceSpec({ platform: 'linux', home, uid: 501, nodePath: '/fixture/node' })
  const stage = join(watcherHome(home), '.install-00000000-0000-4000-8000-000000000001')
  const bundle = { stage, publish: () => assert.fail('published in the old unit'), rollback: () => {} }
  for (const label of [spec.label, spec.legacy.label]) {
    fs.writeFile('/proc/self/cgroup', '0::/user.slice/' + label + '.service\n')
    let released = false
    const exec = async (cmd: string, args: readonly string[]) => {
      assert.equal(cmd, 'systemd-run')
      assert.ok(!args.includes('--pipe'), 'worker lifetime must be independent of the caller pipe')
      assert.ok(released)
      assert.equal(args.at(-2), join(stage, 'owner', 'bin', 'hoai-watcher.mjs'))
      assert.equal(args.at(-1), 'activate-staged')
      assert.equal(JSON.parse(fs.readFile(join(stage, 'activation.json'))!).home, home)
      assert.equal(fs.exists(spec.files[0]!.path), false)
      return { code: 1, stdout: '', stderr: 'manager refused activation', error: null, timedOut: false }
    }
    const refused = await installWatcherService(spec, { fs, exec, bundle })
    assert.equal(refused.ok, false)
    assert.equal(fs.exists(spec.files[0]!.path), false)
    const result = await installWatcherService(spec, { fs, exec, bundle, unlock: async () => { released = true } })
    assert.equal(result.ok, false)
    assert.match(result.message, /manager refused activation/)
    assert.ok(released)
  }
})
