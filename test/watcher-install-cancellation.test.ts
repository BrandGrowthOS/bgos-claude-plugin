import assert from 'node:assert/strict'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { stageWatcherBundle } from '../lib/watcher-bundle.mjs'
import { autoRefreshWatcher, AUTO_REFRESH_RETRY_MS } from '../lib/watcher-core.mjs'
import { runWatcherActivation, submitWatcherRefresh, watcherInstallationById, watcherServiceSpec } from '../lib/watcher-service.mjs'
import { fakeServiceHost } from './helpers/fake-service-host.ts'
import { memoryFs } from './helpers/memory-fs.ts'

const entry = 'bin/hoai-watcher.mjs'
const ok = { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
const lost = { ...ok, code: 1, stderr: 'Transport endpoint is not connected' }
const stopped = { ...ok, stdout: 'state = not running\nlast exit code = 0' }

function installation(platform: 'darwin' | 'linux') {
  const home = '/fixture', fs = memoryFs(), uid = 501
  const spec = watcherServiceSpec({ home, platform, uid, nodePath: '/fixture/node' })
  const host = fakeServiceHost({ fs, platform, uid, managerHome: home })
  if (platform === 'darwin') host.seed.launchd(spec.files[0]!.path, spec.files[0]!.content)
  else host.seed.unit(spec.label, spec.files[0]!.content)
  fs.writeFile('/package/' + entry, '// candidate')
  const stage = () => stageWatcherBundle({ fs, home, pluginRoot: '/package', pluginVersion: '2.0.0', files: [entry] })
  const absent = { ...ok, code: platform === 'darwin' ? 113 : 4, stdout: 'LoadState=not-found' }
  type Command = (args: readonly string[]) => typeof ok | Promise<typeof ok>
  let submit: Command = () => lost
  let lookup: Command = () => absent
  const exec = async (file: string, args: readonly string[]) => {
    if (file === 'systemd-run' || args.at(-1)?.endsWith('/owner.plist')) return submit(args)
    if (args.some(arg => arg.includes('hoai-helper-install-'))) return lookup(args)
    return host.exec(file, args)
  }
  let now = Date.now() + 2 * AUTO_REFRESH_RETRY_MS
  return {
    fs, spec, stage, absent,
    onSubmit: (fn: Command) => { submit = fn },
    onLookup: (fn: Command) => { lookup = fn },
    advance: (ms: number) => { now += ms },
    // Every beat starts a fresh Helper context reading the same files.
    beat: () => autoRefreshWatcher({ ctx: { exec }, home, platform, fs, now: () => now,
      lastRefresh: null, freshness: { stale: false }, manifest: null, log() {}, writeState() {} }),
    dispatch: (bundle: Awaited<ReturnType<typeof stage>>) => submitWatcherRefresh(spec, bundle, { fs, exec, unlock: async () => {} }),
  }
}

for (const platform of ['darwin', 'linux'] as const) {
  test(platform + ' retains the canceled worker when its submitting caller resumes', async () => {
    const h = installation(platform), bundle = await h.stage(), id = basename(bundle.stage)
    const captured = Promise.withResolvers<readonly string[]>(), reply = Promise.withResolvers<typeof ok>()
    h.onSubmit(args => { captured.resolve(args); return reply.promise })
    const pending = h.dispatch(bundle)
    const args = await captured.promise
    await h.beat()
    const decision = watcherInstallationById(h.spec.bundleDir, id, h.fs)
    assert.equal(decision.canceled, true)
    reply.resolve(lost)
    assert.deepEqual(await pending, decision)
    bundle.close()
    assert.equal(h.fs.exists(join(bundle.stage, 'activation.json')), false)
    const worker = join(bundle.stage, 'owner', entry)
    assert.equal(h.fs.readFile(worker), '// Installation canceled.\n')
    if (platform === 'linux') assert.equal(args.at(-2), worker)
    else assert.equal(h.fs.exists(args.at(-1)!), true)
  })

  test(platform + ' keeps the hourly manager check across Helper restarts', async () => {
    const h = installation(platform), bundle = await h.stage()
    await h.dispatch(bundle)
    let checks = 0
    h.onLookup(() => { checks++; return lost })
    await h.beat()
    h.advance(1)
    await h.beat()
    h.advance(AUTO_REFRESH_RETRY_MS - 2)
    await h.beat()
    assert.equal(checks, 1)
    h.advance(1)
    await h.beat()
    assert.equal(checks, 2)
  })
}

test('a canceled launchd bootstrap first read later uses an OS executable', async () => {
  const h = installation('darwin'), bundle = await h.stage()
  const plist = join(bundle.stage, 'owner.plist')
  await h.dispatch(bundle)
  const original = h.fs.readFile(plist)!
  const label = 'hoai-helper-install-' + basename(bundle.stage).slice(9)
  assert.ok(original.includes('<string>' + join(bundle.stage, 'owner', entry) + '</string>'))
  await h.beat()
  const retained = h.fs.readFile(plist)!
  assert.ok(retained.includes('<key>Label</key><string>' + label + '</string>'))
  assert.match(retained, /<key>ProgramArguments<\/key><array><string>\/usr\/bin\/true<\/string><\/array>/)
  assert.equal(retained.includes(process.execPath), false)
})

test('interruption before the cancellation receipt leaves a safe plist and a recoverable decision', async () => {
  const h = installation('darwin'), bundle = await h.stage(), id = basename(bundle.stage)
  await h.dispatch(bundle)
  const receipt = join(h.spec.bundleDir, 'install-results', id + '.json')
  const write = h.fs.writeFile
  h.fs.writeFile = (path, bytes, opts) => {
    if (path === receipt) throw Error('interrupted before receipt')
    write(path, bytes, opts)
  }
  await assert.rejects(h.beat(), /interrupted before receipt/)
  assert.ok(h.fs.readFile(join(bundle.stage, 'owner.plist'))!.includes('<string>/usr/bin/true</string>'))
  h.fs.writeFile = write
  // A worker that had already loaded the original command crosses admission
  // after the interruption. It must finish the decision before any install.
  const exec = async (file: string, args: readonly string[]) => {
    assert.equal(file, 'launchctl')
    assert.deepEqual(args, ['print', 'gui/501/hoai-helper-install-' + id.slice(9)])
    return { ...ok, stdout: 'state = running\npid = 824' }
  }
  const result = await runWatcherActivation(h.spec, bundle.stage, { fs: h.fs, exec, unlock: async () => {} })
  assert.equal(result.canceled, true)
  assert.deepEqual(watcherInstallationById(h.spec.bundleDir, id, h.fs), result)
})

test('a stopped canceled launchd job releases its payload only after verified bootout', async () => {
  const h = installation('darwin'), bundle = await h.stage()
  const id = basename(bundle.stage), label = 'gui/501/hoai-helper-install-' + id.slice(9)
  await h.dispatch(bundle)
  let prints = 0, bootouts = 0
  h.onLookup(args => {
    assert.deepEqual(args, ['print', label])
    return ++prints === 1 ? h.absent : { ...ok, stdout: 'state = running\npid = 824\nlast exit code = 0' }
  })
  await h.beat()
  const activation = join(bundle.stage, 'activation.json'), payload = join(bundle.stage, entry)
  assert.ok(h.fs.exists(activation) && h.fs.exists(payload))
  // The next submissions see the exited worker. The first bootout returns
  // before unloading completes. Only the second lookup confirms removal.
  h.onSubmit(() => ok)
  h.onLookup(args => {
    if (args[0] === 'bootout') { assert.deepEqual(args, ['bootout', label]); bootouts++; return ok }
    assert.deepEqual(args, ['print', label])
    return bootouts === 2 ? h.absent : stopped
  })
  await h.dispatch(await h.stage())
  assert.equal(bootouts, 1)
  assert.ok(h.fs.exists(activation) && h.fs.exists(payload))
  await h.dispatch(await h.stage())
  assert.equal(bootouts, 2)
  assert.equal(h.fs.exists(activation) || h.fs.exists(payload), false)
  assert.ok(h.fs.exists(join(bundle.stage, 'owner.plist')))
  assert.deepEqual(h.fs.listDir(dirname(join(bundle.stage, 'owner', entry))), ['hoai-watcher.mjs'])
})

test('an installer started before receipt-aware cleanup can resume its old finalizer', async () => {
  const h = installation('darwin'), bundle = await h.stage(), stage = bundle.stage
  await h.dispatch(bundle)
  // The previous installer journaled only the service inputs.
  h.fs.writeFile(join(stage, 'activation.json'), JSON.stringify(h.spec.activation))
  await h.beat()
  if (!h.fs.exists(join(stage, 'activation.json')) && !h.fs.exists(join(stage, 'publication.json'))) h.fs.rm(stage)
  assert.ok(h.fs.exists(join(stage, 'owner.plist')))
  assert.ok(h.fs.exists(join(stage, 'owner', entry)))
  assert.equal(h.fs.exists(join(stage, entry)), false)
})

test('a later submission replaces a previously compacted Darwin bootstrap', async () => {
  const h = installation('darwin'), bundle = await h.stage(), id = basename(bundle.stage)
  await h.dispatch(bundle)
  h.fs.writeFile(join(h.spec.bundleDir, 'install-results', id + '.json'), JSON.stringify({ id, canceled: true, ok: false }))
  h.fs.rm(join(bundle.stage, 'activation.json'))
  h.onSubmit(() => ok)
  await h.dispatch(await h.stage())
  assert.ok(h.fs.readFile(join(bundle.stage, 'owner.plist'))!.includes('<string>/usr/bin/true</string>'))
})

test('a delayed rejection waits for reconciliation to finish deciding the same ID', async () => {
  const h = installation('linux'), bundle = await h.stage()
  const captured = Promise.withResolvers<void>(), reply = Promise.withResolvers<typeof ok>()
  h.onSubmit(() => { captured.resolve(); return reply.promise })
  const submission = h.dispatch(bundle)
  await captured.promise
  const checking = Promise.withResolvers<void>(), confirmed = Promise.withResolvers<typeof ok>()
  const callerLookup = Promise.withResolvers<void>()
  let checks = 0
  h.onLookup(() => {
    if (++checks === 1) { checking.resolve(); return confirmed.promise }
    callerLookup.resolve()
    return h.absent
  })
  const reconciliation = h.beat()
  await checking.promise
  reply.resolve({ ...lost, stderr: 'Access denied' })
  await callerLookup.promise
  await new Promise(resolve => setImmediate(resolve))
  confirmed.resolve(h.absent)
  await reconciliation
  const result = await submission
  assert.equal(result.canceled, true)
  assert.deepEqual(watcherInstallationById(h.spec.bundleDir, basename(bundle.stage), h.fs), result)
  assert.ok(h.fs.exists(join(bundle.stage, 'owner', entry)))
})
