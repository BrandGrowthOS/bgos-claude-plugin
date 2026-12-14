import assert from 'node:assert/strict'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { main as watcherMain } from '../bin/hoai-watcher.mjs'
import { stageWatcherBundle } from '../lib/watcher-bundle.mjs'
import { autoRefreshWatcher, AUTO_REFRESH_RETRY_MS } from '../lib/watcher-core.mjs'
import { adoptWatcherActivation, lastWatcherInstallation, runWatcherActivation, submitWatcherRefresh, watcherInstallationById, watcherServiceSpec } from '../lib/watcher-service.mjs'
import { fakeServiceHost } from './helpers/fake-service-host.ts'
import { memoryFs } from './helpers/memory-fs.ts'

const entry = 'bin/hoai-watcher.mjs'
const ok = { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
const lost = { ...ok, code: 1, stderr: 'Transport endpoint is not connected' }
const stopped = { ...ok, stdout: 'state = not running\nlast exit code = 0' }

function installation(platform: 'darwin' | 'linux', previousSubmitter = false) {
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
    if (file === 'systemd-run' || args.at(-1)?.endsWith('/owner.plist')) {
      if (previousSubmitter) {
        // Recreate the files a still-suspended 0.92.15 submitter actually left.
        const stage = file === 'systemd-run' ? dirname(dirname(dirname(args.at(-2)!))) : dirname(args.at(-1)!)
        const id = basename(stage)
        fs.rm(join(spec.bundleDir, 'install-records', id + '.json'))
        fs.writeFile(join(stage, 'activation.json'), JSON.stringify({ ...spec.activation, installationId: id, receiptAware: true, refresh: true }))
      }
      return submit(args)
    }
    if (args.some(arg => arg.includes('hoai-helper-install-'))) return lookup(args)
    return host.exec(file, args)
  }
  let now = Date.now() + 2 * AUTO_REFRESH_RETRY_MS
  const messages: string[] = []
  return {
    fs, spec, stage, absent, exec, messages,
    onSubmit: (fn: Command) => { submit = fn },
    onLookup: (fn: Command) => { lookup = fn },
    advance: (ms: number) => { now += ms },
    // Every beat starts a fresh Helper context reading the same files.
    beat: (lastRefresh: { at: string, installationId: string } | null = null) => autoRefreshWatcher({ ctx: { exec }, home, platform, fs, now: () => now,
      lastRefresh, freshness: { stale: false }, manifest: null, log: (line: string) => messages.push(line), writeState() {} }),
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

test('Linux cancels a repaired submission after collection without restarting the worker', async () => {
  const h = installation('linux'), bundle = await h.stage(), id = basename(bundle.stage)
  const journal = join(h.spec.bundleDir, 'install-records', id + '.json')
  const calls: string[] = []
  h.onSubmit(() => { calls.push('systemd-run'); return ok })
  await h.dispatch(bundle)
  const saved = h.fs.readFile(journal)!
  h.fs.writeFile(journal, '{')
  const errors: string[] = []
  const code = await watcherMain(['activate-staged'], {
    home: h.spec.home, platform: 'linux', fs: h.fs, exec: h.exec,
    scriptPath: join(bundle.stage, 'owner', entry), err: line => errors.push(line),
  })
  assert.equal(code, 0)
  assert.match(errors.join('\n'), /restore a verified copy/)
  h.fs.writeFile(journal, saved)

  // A submission only needs LoadState. Even extra inactive state before
  // collection must not turn this into an active rollback's restart.
  let collected = false
  h.onLookup(args => {
    calls.push(args[1]!)
    return collected ? h.absent : { ...ok, stdout: 'LoadState=loaded\nActiveState=inactive' }
  })
  await h.beat()
  assert.equal(watcherInstallationById(h.spec.bundleDir, id, h.fs).pending, true)
  collected = true
  h.advance(AUTO_REFRESH_RETRY_MS)
  await h.beat()
  assert.equal(watcherInstallationById(h.spec.bundleDir, id, h.fs).canceled, true)
  assert.deepEqual(calls.filter(call => call !== 'show'), ['systemd-run'])
})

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
  const h = installation('darwin', true), bundle = await h.stage(), id = basename(bundle.stage)
  await h.dispatch(bundle)
  const receipt = join(h.spec.bundleDir, 'install-results', id + '.json')
  const write = h.fs.writeFile
  h.fs.writeFile = (path, bytes, opts) => {
    if (path === receipt) throw Error('interrupted before receipt')
    write(path, bytes, opts)
  }
  await h.beat()
  assert.deepEqual(h.messages, ['Helper installation ' + id + ': interrupted before receipt'])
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
  const h = installation('darwin', true), bundle = await h.stage()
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
  const h = installation('darwin', true), bundle = await h.stage(), stage = bundle.stage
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
  const h = installation('darwin', true), bundle = await h.stage(), id = basename(bundle.stage)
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

test('a waiting cancellation wins its own admission during another installation', async () => {
  const h = installation('darwin', true), bundle = await h.stage(), id = basename(bundle.stage)
  await h.dispatch(bundle)
  const journal = join(bundle.stage, 'activation.json'), write = h.fs.writeFile
  h.fs.writeFile = (path, bytes, opts) => {
    write(path, bytes, opts)
    if (path === journal && JSON.parse(bytes).canceling) throw Error('cut after intent')
  }
  await h.beat()
  assert.deepEqual(h.messages, ['Helper installation ' + id + ': cut after intent'])
  h.fs.writeFile = write
  const transaction = join(h.spec.bundleDir, 'install-transaction.json')
  const other = JSON.stringify({ id: basename((await h.stage()).stage), phase: 'trial' })
  write(transaction, other)
  const decision = await runWatcherActivation(h.spec, bundle.stage, { fs: h.fs, exec: h.exec, unlock: async () => {} })
  assert.equal(decision.canceled, true)
  assert.equal(h.fs.readFile(transaction), other)
  h.fs.rm(transaction)
  await h.dispatch(await h.stage())
  assert.equal(h.fs.readFile(join(bundle.stage, 'owner', entry)), '// Installation canceled.\n')
  assert.match(h.fs.readFile(join(bundle.stage, 'owner.plist'))!, /\/usr\/bin\/true/)
})

for (const clock of ['deadline', 'submission', 'file time', 'corrected clock']) {
  test('repairs a far future ' + clock + ' before the next manager lookup', async () => {
    const h = installation('linux', true), bundle = await h.stage(), journal = join(bundle.stage, 'activation.json')
    await h.dispatch(bundle)
    const future = 10 * 365 * 24 * AUTO_REFRESH_RETRY_MS
    const last = clock === 'submission' ? { at: new Date(Date.now() + future).toISOString(), installationId: basename(bundle.stage) } : null
    let checks = 0
    h.onLookup(() => {
      const next = JSON.parse(h.fs.readFile(journal)!).nextCheckAt
      assert.ok(Number.isSafeInteger(next))
      assert.equal(h.fs.lockEngineSwap('watcher-install'), null)
      checks++
      return lost
    })
    if (clock === 'deadline') h.fs.writeFile(journal, JSON.stringify({ ...JSON.parse(h.fs.readFile(journal)!), nextCheckAt: Number.MAX_VALUE }))
    if (clock === 'file time') h.fs.touch(journal, Date.now() + future)
    if (clock === 'corrected clock') { h.advance(future); await h.beat(); h.advance(-future); checks = 0 }
    await h.beat(last)
    assert.equal(checks, 1)
    const reserved = JSON.parse(h.fs.readFile(journal)!).nextCheckAt
    assert.ok(Math.abs(reserved - (Date.now() + 3 * AUTO_REFRESH_RETRY_MS)) < 10000)
    await h.beat(last)
    assert.equal(checks, 1)
  })
}

for (const damage of ['truncated activation', 'missing home', 'wrong home', 'invalid cancellation intent', 'foreign decision', 'truncated decision']) {
  test(damage + ' exposes recovery for one ID and lets the next worker finish', async () => {
    const h = installation('darwin', true)
    const [first, second] = [await h.stage(), await h.stage()].sort((a, b) => a.stage.localeCompare(b.stage))
    await h.dispatch(first!)
    await h.dispatch(second!)
    const stage = first!.stage, id = basename(stage), next = basename(second!.stage)
    const journal = join(stage, 'activation.json'), activation = JSON.parse(h.fs.readFile(journal)!)
    const receipt = join(h.spec.bundleDir, 'install-results', id + '.json')
    if (damage === 'foreign decision') h.fs.writeFile(receipt, JSON.stringify({ id: next, ok: true, message: 'installed' }))
    else if (damage === 'truncated decision') h.fs.writeFile(receipt, '{')
    else {
      if (damage === 'missing home') delete activation.home
      if (damage === 'wrong home') activation.home = '/elsewhere'
      if (damage === 'invalid cancellation intent') activation.canceling = 'true'
      h.fs.writeFile(journal, damage === 'truncated activation' ? '{' : JSON.stringify(activation))
    }
    const checked: string[] = []
    h.onLookup(args => { checked.push(args.at(-1)!); return h.absent })
    await h.beat()
    const problem = watcherInstallationById(h.spec.bundleDir, id, h.fs)
    assert.equal(problem.id, id)
    assert.equal(problem.recoveryRequired, true)
    assert.match(problem.message, /restore|inspect/i)
    assert.ok(h.fs.exists(join(stage, entry)))
    assert.ok(!checked.some(label => label.includes(id.slice(9))))
    assert.equal(watcherInstallationById(h.spec.bundleDir, next, h.fs).canceled, true)
    await h.dispatch(await h.stage())
    assert.ok(h.fs.exists(join(stage, 'owner', entry)))
  })
}

for (const superseded of [false, true]) {
  test('replays a canceled receipt and respects the latest decision, superseded=' + superseded, async () => {
    const h = installation('darwin', true), bundle = await h.stage(), id = basename(bundle.stage)
    await h.dispatch(bundle)
    const receipt = join(h.spec.bundleDir, 'install-results', id + '.json')
    const write = h.fs.writeFile
    h.fs.writeFile = (path, bytes, opts) => {
      write(path, bytes, opts)
      if (path === receipt) throw Error('cut after decision')
    }
    await h.beat()
    assert.deepEqual(h.messages, ['Helper installation ' + id + ': cut after decision'])
    h.fs.writeFile = write
    let expected = id
    if (superseded) {
      const later = await h.stage()
      expected = basename(later.stage)
      const newer = JSON.stringify({ id: expected, ok: true, message: 'installed' })
      write(join(h.spec.bundleDir, 'install-results', expected + '.json'), newer)
      write(join(h.spec.bundleDir, 'install-result.json'), newer)
    }
    await h.beat()
    assert.equal(lastWatcherInstallation(h.spec.bundleDir, h.fs)?.id, expected)
    assert.equal(h.fs.exists(join(bundle.stage, entry)), false)
    assert.equal(watcherInstallationById(h.spec.bundleDir, id, h.fs).canceled, true)
  })
}

test('a legacy admission fence survives a cut before either bootstrap input changes', async () => {
  const h = installation('darwin', true), bundle = await h.stage(), id = basename(bundle.stage)
  await h.dispatch(bundle)
  const journal = join(bundle.stage, 'activation.json'), receipt = join(h.spec.bundleDir, 'install-results', id + '.json')
  const worker = join(bundle.stage, 'owner', entry), previous = h.fs.readFile(worker)
  const write = h.fs.writeFile
  write(journal, JSON.stringify(h.spec.activation))
  h.fs.writeFile = (path, bytes, opts) => {
    write(path, bytes, opts)
    if (path === receipt || path === journal && JSON.parse(bytes).canceling) throw Error('cut at the first fence')
  }
  await h.beat()
  assert.deepEqual(h.messages, ['Helper installation ' + id + ': cut at the first fence'])
  h.fs.writeFile = write
  assert.equal(h.fs.readFile(worker), previous)
  assert.equal(JSON.parse(h.fs.readFile(receipt) ?? 'null')?.canceled, true)
  await h.beat()
  assert.equal(h.fs.readFile(worker), '// Installation canceled.\n')
  assert.match(h.fs.readFile(join(bundle.stage, 'owner.plist'))!, /\/usr\/bin\/true/)
  assert.equal(lastWatcherInstallation(h.spec.bundleDir, h.fs)?.id, id)
  assert.ok(h.fs.exists(journal), 'the suspended legacy caller still needs its marker')
})

test('status lists pending IDs alongside a damaged journal in both output formats', async () => {
  const h = installation('linux')
  const bad = await h.stage(), good = await h.stage()
  await h.dispatch(bad)
  await h.dispatch(good)
  const id = basename(bad.stage), next = basename(good.stage)
  h.fs.writeFile(join(h.spec.bundleDir, 'install-records', id + '.json'), '{')
  for (const json of [true, false]) {
    const output: string[] = [], errors: string[] = []
    await watcherMain(json ? ['status', '--json'] : ['status'], {
      home: h.spec.home, platform: 'linux', fs: h.fs, exec: h.exec,
      out: line => output.push(line), err: line => errors.push(line),
    })
    assert.equal(errors.length, 1)
    assert.ok(errors[0]!.includes(id))
    assert.match(errors[0]!, /restore a verified copy/)
    if (json) {
      const state = JSON.parse(output.join('\n'))
      assert.ok(state.installations.some((item: any) => item.id === next && item.pending))
    } else assert.ok(output.some(line => line.includes(next) && line.includes('pending')))
  }
})

test('status diagnoses a damaged latest pointer and a later decision can replace it', async () => {
  const h = installation('darwin'), bundle = await h.stage(), id = basename(bundle.stage)
  await h.dispatch(bundle)
  const latest = join(h.spec.bundleDir, 'install-result.json')
  for (const raw of ['{', 'null', JSON.stringify({ id: '../other' }), JSON.stringify({ id, ok: 'false' }), JSON.stringify({ id })]) {
    h.fs.writeFile(latest, raw)
    assert.equal(lastWatcherInstallation(h.spec.bundleDir, h.fs)?.recoveryRequired, true)
    assert.equal(watcherInstallationById(h.spec.bundleDir, id, h.fs)?.pending, true)
  }
  await h.beat()
  assert.equal(lastWatcherInstallation(h.spec.bundleDir, h.fs)?.canceled, true)
})

test('a definite rejection replays its status and removes its stage after a cut', async () => {
  const h = installation('linux'), bundle = await h.stage(), id = basename(bundle.stage)
  const receipt = join(h.spec.bundleDir, 'install-results', id + '.json')
  const write = h.fs.writeFile
  h.onSubmit(() => ({ ...lost, stderr: 'Access denied' }))
  h.fs.writeFile = (path, bytes, opts) => {
    write(path, bytes, opts)
    if (path === receipt) throw Error('cut after rejection')
  }
  await assert.rejects(h.dispatch(bundle), /cut after rejection/)
  h.fs.writeFile = write
  await h.beat()
  assert.equal(lastWatcherInstallation(h.spec.bundleDir, h.fs)?.id, id)
  assert.match(watcherInstallationById(h.spec.bundleDir, id, h.fs).message, /Access denied/)
  assert.equal(h.fs.exists(bundle.stage), false)
})

test('an interrupted legacy cancellation can reconstruct its worker from the saved fence', async () => {
  const h = installation('darwin', true), bundle = await h.stage(), id = basename(bundle.stage)
  await h.dispatch(bundle)
  const journal = join(bundle.stage, 'activation.json'), receipt = join(h.spec.bundleDir, 'install-results', id + '.json')
  const write = h.fs.writeFile
  write(journal, JSON.stringify(h.spec.activation))
  h.fs.writeFile = (path, bytes, opts) => {
    write(path, bytes, opts)
    if (path === receipt) throw Error('cut after fence')
  }
  await h.beat()
  assert.deepEqual(h.messages, ['Helper installation ' + id + ': cut after fence'])
  h.fs.writeFile = write
  h.fs.rm(journal)
  await h.beat()
  assert.equal(h.fs.readFile(join(bundle.stage, 'owner', entry)), '// Installation canceled.\n')
  assert.match(h.fs.readFile(join(bundle.stage, 'owner.plist'))!, /\/usr\/bin\/true/)
  assert.equal(JSON.parse(h.fs.readFile(journal)!).canceled, true)
  assert.equal(h.fs.exists(join(bundle.stage, entry)), false)
  assert.equal(lastWatcherInstallation(h.spec.bundleDir, h.fs)?.id, id)
})

test('the staged-entry handoff reads its cancellation before adopting a new installation', async () => {
  const h = installation('linux'), bundle = await h.stage()
  await h.dispatch(bundle)
  await h.beat()
  const decision = await adoptWatcherActivation(h.spec, bundle.stage, { fs: h.fs, exec: async () => {
    assert.fail('a settled installation cannot submit another worker')
  }, unlock: async () => {} })
  assert.equal(decision.id, basename(bundle.stage))
  assert.equal(decision.canceled, true)
})
