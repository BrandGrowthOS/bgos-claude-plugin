import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { bundleFingerprint, watcherHome } from '../lib/watcher-bundle.mjs'
import { lastWatcherInstallation, reconcileWatcherSubmission, runWatcherActivation, watcherInstallTrial, watcherServiceSpec } from '../lib/watcher-service.mjs'
import { fakeServiceHost } from './helpers/fake-service-host.ts'
import { memoryFs, type MemoryFs } from './helpers/memory-fs.ts'

const home = '/fixture', dir = watcherHome(home), uid = 501
const id = '.install-00000000-0000-4000-8000-000000000001', stage = join(dir, id)
const entry = 'bin/hoai-watcher.mjs'
const manifest = (version: string) => JSON.stringify({ version, fingerprint: version, files: [entry] })
const sleep = async () => {}
const deps = { sleep, unlock: sleep }

for (const phase of ['trial', 'restoring']) {
  test('Admitted Helper reads the durable ' + phase + ' decision before handling jobs', async () => {
    const fs = memoryFs()
    fs.writeFile(join(dir, entry), '// fixture')
    const fingerprint = bundleFingerprint(dir, fs, [entry])
    fs.writeFile(join(phase === 'trial' ? stage : dir, 'manifest.json'), JSON.stringify({ version: '2.0.0', fingerprint, files: [entry] }))
    const spec = watcherServiceSpec({ home, platform: 'darwin', uid, nodePath: '/fixture/node' })
    fs.writeFile(join(stage, 'activation.json'), JSON.stringify(spec.activation))
    fs.writeFile(join(dir, 'install-transaction.json'), JSON.stringify({ id, phase, original: spec.files[0]!.content, mode: 0o644 }))
    const decision = { id, ok: phase === 'trial', message: phase === 'trial' ? 'installed' : 'restored' }
    const admitted = watcherInstallTrial(dir, fs, async () => {
      const ack = fs.readFile(join(stage, 'ready.json'))
      if (phase === 'trial') assert.deepEqual(JSON.parse(ack!), { id, pid: process.pid, fingerprint })
      else assert.equal(ack, null)
      fs.writeFile(join(dir, 'install-results', id + '.json'), JSON.stringify(decision))
    })
    const running = async () => ({ code: 0, stdout: 'state = running', stderr: '', error: null, timedOut: false })
    assert.deepEqual(await admitted!.ready(running), decision)
    fs.writeFile(join(dir, 'install-result.json'), JSON.stringify({ id }))
    assert.deepEqual(lastWatcherInstallation(dir, fs), decision)
  })
}

test('Linux redelivers an interrupted restore without a worker start limit', async () => {
  const fs = memoryFs()
  const spec = watcherServiceSpec({ home, platform: 'linux', uid, nodePath: '/fixture/node' })
  fs.writeFile(join(stage, 'activation.json'), JSON.stringify(spec.activation))
  fs.writeFile(join(dir, 'install-transaction.json'), JSON.stringify({ id, phase: 'restoring', original: spec.files[0]!.content, mode: 0o644 }))
  fs.writeFile(join(stage, 'publication.json'), JSON.stringify({ prior: [entry], next: [entry] }))
  fs.writeFile(join(stage, 'previous', entry), '// original')
  const label = 'hoai-helper-install-' + id.slice(9)
  for (const loaded of [true, false]) {
    const calls: string[][] = []
    const exec = async (cmd: string, args: readonly string[]) => {
      calls.push([cmd, ...args])
      const stdout = loaded ? 'LoadState=loaded\nActiveState=inactive' : 'LoadState=not-found'
      return { code: args.includes('show') && !loaded ? 4 : 0, stdout, stderr: '', error: null, timedOut: false }
    }
    const result = await reconcileWatcherSubmission(home, 'linux', id, { fs, exec })
    assert.equal(result.pending, true)
    assert.deepEqual(calls[0], ['systemctl', '--user', 'show', '--property=LoadState,ActiveState', label + '.service'])
    if (loaded) assert.deepEqual(calls[1], ['systemctl', '--user', 'restart', label + '.service'])
    else {
      assert.equal(calls[1]![0], 'systemd-run')
      assert.ok(calls[1]!.includes('--unit=' + label))
      assert.ok(calls[1]!.includes('--property=StartLimitIntervalSec=0'))
    }
  }
})

for (const platform of ['linux', 'darwin'] as const) {
  for (const rejectStart of [false, true]) {
    test(platform + ' resumes every ' + (rejectStart ? 'rollback' : 'publication') + ' boundary from disk', async t => {
      const specFor = (nodePath: string) => watcherServiceSpec({ platform, home, uid, nodePath, env: {} })
      const spec = specFor('/new/node'), old = specFor('/old/node'), definition = spec.files[0]!.path
      const fs = memoryFs()
      const manager = (fs: MemoryFs) => fakeServiceHost({ platform, managerHome: home, fs, uid })
      const host = manager(fs)
      for (const [base, version] of [[dir, '1.0.0'], [stage, '2.0.0']] as const) {
        fs.writeFile(join(base, entry), '// Helper ' + version)
        fs.writeFile(join(base, 'lib', 'runtime.mjs'), version)
        fs.writeFile(join(base, 'manifest.json'), manifest(version))
        fs.writeFile(join(base, 'credentials.json'), version)
      }
      if (platform === 'darwin') host.seed.launchd(definition, old.files[0]!.content)
      else host.seed.unit(old.label, old.files[0]!.content)
      // Each snapshot is the entire surviving filesystem and service-manager
      // state after an operation. No installer object crosses a boundary.
      let stoppedAt = 0
      function snapshot(boundary: string) {
        const stopped = Object.values(host.running()).every(count => count === 0)
        if (!stopped) stoppedAt = 0
        else if (!stoppedAt) stoppedAt = performance.now()
        const outage = stoppedAt ? performance.now() - stoppedAt : 0
        assert.ok(fs.readFile(join(dir, entry)), boundary)
        return { boundary, outage, files: Object.fromEntries(fs.files), dirs: [...fs.dirs], modes: [...fs.modes],
          jobs: [...host.launchd], active: [...host.active], enabled: [...host.enabled] }
      }
      const cuts: ReturnType<typeof snapshot>[] = []
      for (const operation of ['writeFile', 'rename', 'copyFile', 'rm'] as const) {
        const original = fs[operation] as (...args: any[]) => void
        fs[operation] = (...args: any[]) => {
          original(...args)
          cuts.push(snapshot(operation + ' ' + args[0]))
        }
      }
      const exec: typeof host.exec = async (cmd, args) => {
        const start = args.includes('start') || args.includes('bootstrap')
        const candidate = fs.readFile(definition) === spec.files[0]!.content
        if (rejectStart && start && candidate) return { code: 1, stdout: '', stderr: 'start failure', timedOut: false, error: null }
        const result = await host.exec(cmd, args)
        cuts.push(snapshot(cmd + ' ' + args.join(' ')))
        if (start && candidate && !rejectStart) {
          const status = await host.exec(cmd, platform === 'darwin' ? spec.probeCommand.args : ['--user', 'show', spec.label])
          const pid = Number(/(?:pid = |MainPID=)(\d+)/.exec(status.stdout)?.[1])
          fs.writeFile(join(stage, 'ready.json'), JSON.stringify({ pid, id, fingerprint: '2.0.0' }))
        }
        return result
      }
      const result = await runWatcherActivation(spec, stage, { fs, exec, ...deps })
      assert.equal(result.ok, !rejectStart, result.message)
      let recoveries = 0
      const contract = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
      const maxGap = Number(/restart gap of at most (\d+) seconds/.exec(contract)?.[1]) * 1000
      const maxRecovery = Number(/recovery from that cut has a (\d+)-second budget/.exec(contract)?.[1]) * 1000
      const gapTimes: number[] = []
      const measured = new Set<string>()
      for (const cut of cuts) {
        const disk = memoryFs(cut.files, cut.dirs)
        for (const [file, mode] of cut.modes) disk.modes.set(file, mode)
        const next = manager(disk)
        for (const [name, job] of cut.jobs) next.launchd.set(name, job)
        for (const name of cut.active) next.active.add(name)
        for (const name of cut.enabled) next.enabled.add(name)
        const transaction = disk.exists(join(dir, 'install-transaction.json'))
        const journal = JSON.parse(disk.readFile(join(dir, 'install-records', id + '.json')) ?? 'null')
        const receipt = journal?.decision ? JSON.stringify(journal.decision) : null
        if (transaction || receipt || journal && journal.phase !== 'submitted') {
          const interrupted = Object.values(next.running()).every(count => count === 0)
          const start = performance.now()
          const phase = JSON.parse(disk.readFile(join(dir, 'install-transaction.json')) ?? 'null')?.phase
          if (interrupted && ['prepared', 'restoring'].includes(phase) && cut.boundary === 'writeFile ' + join(dir, entry) && !measured.has(phase)) {
            // Include the worker's manager retry interval in the restart gap.
            await new Promise(resolve => setTimeout(resolve, 2000))
            measured.add(phase)
          }
          const recovered = await runWatcherActivation(spec, stage, { fs: disk, exec: next.exec, ...deps })
          assert.equal(recovered.ok, receipt ? JSON.parse(receipt).ok : false, cut.boundary)
          if (interrupted) {
            const recovery = performance.now() - start
            assert.ok(recovery <= maxRecovery, cut.boundary + ' took ' + recovery + ' ms after worker death')
            const elapsed = cut.outage + recovery
            gapTimes.push(elapsed)
            assert.ok(elapsed <= maxGap, cut.boundary + ' recovery took ' + elapsed + ' ms against ' + maxGap)
          }
          recoveries++
        }
        const version = receipt && JSON.parse(receipt).ok ? '2.0.0' : '1.0.0'
        assert.equal(Object.values(next.running()).reduce((n, v) => n + v, 0), 1, cut.boundary)
        assert.equal(disk.readFile(join(dir, entry)), '// Helper ' + version, cut.boundary)
        assert.equal(disk.readFile(join(dir, 'credentials.json')), version, cut.boundary)
        assert.equal(disk.readFile(join(dir, 'manifest.json')), manifest(version), cut.boundary)
        assert.equal(disk.readFile(definition), version === '2.0.0' ? spec.files[0]!.content : old.files[0]!.content, cut.boundary)
      }
      assert.ok(measured.has('prepared'))
      if (rejectStart) assert.ok(measured.has('restoring'))
      assert.ok(gapTimes.length > 0)
      t.diagnostic('Longest measured recovery after a zero-Helper cut: ' + Math.max(...gapTimes).toFixed(2) + ' ms')
      assert.ok(recoveries > 20)
      t.diagnostic(cuts.length + ' boundaries, ' + recoveries + ' fresh worker invocations')
    })
  }
}
