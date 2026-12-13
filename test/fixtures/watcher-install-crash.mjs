// The parent restarts this process with only its HOME and the persisted manager
// registration. A SIGKILL bypasses JS catch/finally and the installer's finalizers.
import native, { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { autoRefreshWatcher, runWatcher } from '../../lib/watcher-core.mjs'
import { nodeFs, stageWatcherBundle, watcherHome } from '../../lib/watcher-bundle.mjs'
import { installWatcherService, watcherServiceSpec } from '../../lib/watcher-service.mjs'
import { main, trySupervisorLock } from '../../bin/hoai-watcher.mjs'
import { fakeServiceHost } from '../helpers/fake-service-host.ts'

const [home, op, arg, cut] = process.argv.slice(2)
const platform = 'darwin', uid = 501, fs = nodeFs(), dir = watcherHome(home)
fs.lockEngineSwap = path => trySupervisorLock(path.startsWith(home + '/') ? path : join(home, path))
fs.trySupervisorLock = () => trySupervisorLock(join(home, 'supervisor.lock'))
const entry = 'bin/hoai-watcher.mjs', modelPath = join(home, 'manager.json')
const model = op === 'seed' ? { jobs: [], versions: {}, deliveries: 0, queued: false } : JSON.parse(readFileSync(modelPath))
const save = () => writeFileSync(modelPath, JSON.stringify(model))
let serial = 0
function boundary(label) {
  appendFileSync(join(home, 'trace'), JSON.stringify({ op, serial: ++serial, label }) + '\n')
  if (Number(cut) === serial || cut === label) process.kill(process.pid, 'SIGKILL')
}
const list = fs.listDir
fs.listDir = (path, strict) => path.startsWith(home) ? list(path, strict) : []
const host = fakeServiceHost({ platform, uid, fs, managerHome: home })
for (const [label, job] of model.jobs) host.launchd.set(label, job)
const spec = watcherServiceSpec({ platform, uid, home, env: {}, nodePath: process.execPath })
const definition = spec.files[0].path
const stageFile = join(home, 'stage')
let stage = fs.readFile(stageFile)
const recorded = path => relative(dir, path).replace(/\.install-[a-f0-9-]{36}/g, 'ID').replace(/\.[a-f0-9-]{36}$/, '.tmp')
const exec = async (file, args) => {
  if (file === 'launchctl' && (args.at(-1)?.endsWith('/owner.plist') || args[0] === 'kickstart' && args.at(-1).includes('hoai-helper-install-'))) {
    model.deliveries++
    model.queued = true
    model.lastDispatch = args[0]
    save()
    boundary('worker queued')
    if (op === 'helper') process.stdout.write('worker queued\n')
    return { code: 0, stdout: '', stderr: '' }
  }
  if (file === 'launchctl' && args[0] === 'print' && args.at(-1)?.includes('hoai-helper-install-') && Number.isInteger(model.workerExit))
    return { code: 0, stdout: 'state = exited\nlast exit code = ' + model.workerExit, stderr: '' }
  if (file === 'launchctl' && args.at(-1)?.includes('hoai-helper-install-'))
    return { code: 113, stdout: '', stderr: 'absent' }
  const starting = file === 'launchctl' && args[0] === 'bootstrap'
  const version = fs.readFile(join(dir, entry))
  if (starting && model.reject === version) return { code: 5, stdout: '', stderr: 'start refused' }
  const reply = await host.exec(file, args)
  if (file === 'launchctl' && ['bootstrap', 'bootout'].includes(args[0]) && reply.code === 0) {
    model.jobs = [...host.launchd]
    for (const label of Object.keys(model.versions)) if (!host.launchd.has(label)) delete model.versions[label]
    if (starting) model.versions[spec.label] = version
    save()
    boundary('manager ' + args[0])
    if (!starting && op === 'worker' && arg === 'stop Helper') process.stdout.write('Helper stopped\n')
    if (starting && stage && version === fs.readFile(join(stage, entry))) {
      const status = await host.exec('launchctl', spec.probeCommand.args)
      const manifest = JSON.parse(fs.readFile(join(stage, 'manifest.json')))
      fs.writeFile(join(stage, 'ready.json'), JSON.stringify({ id: basename(stage),
        pid: Number(/pid = (\d+)/.exec(status.stdout)[1]), fingerprint: manifest.fingerprint }), { atomic: true, durable: true })
    }
  }
  return reply
}
if (op === 'seed') {
  fs.writeFile(join(dir, entry), '1.0.0')
  fs.writeFile(join(dir, 'manifest.json'), JSON.stringify({ version: '1.0.0', fingerprint: 'old', files: [entry] }))
  host.seed.launchd(definition, spec.files[0].content)
  model.jobs = [...host.launchd]
  model.versions[spec.label] = '1.0.0'
  save()
} else {
  let durablePath = ''
  const nativeWrite = native.writeFileSync, nativeRename = native.renameSync
  native.writeFileSync = (path, ...args) => {
    nativeWrite(path, ...args)
    if (durablePath && args[1]?.flush && path.startsWith(durablePath + '.')) boundary('flushed temp ' + recorded(durablePath))
  }
  native.renameSync = (src, dest) => {
    nativeRename(src, dest)
    if (durablePath && dest === durablePath) boundary('atomic rename ' + recorded(dest))
  }
  syncBuiltinESMExports()
  const write = fs.writeFile
  fs.writeFile = (path, bytes, options) => {
    // Root bypasses mode bits. Exercise the same EACCES boundary on root-run CI.
    if (process.getuid?.() === 0 && path.endsWith('/owner/' + entry) && fs.stat(dirname(path))?.mode === 0o500)
      throw Object.assign(Error('EACCES on read-only worker directory'), { code: 'EACCES' })
    durablePath = options?.durable ? path : ''
    try { write(path, bytes, options) } finally { durablePath = '' }
    if (options?.durable || path === join(dir, entry)) {
      const phase = path.endsWith('.json') ? JSON.parse(bytes).phase : null
      boundary('write ' + recorded(path) + (phase ? ' ' + phase : ''))
    }
  }
  const mkdir = fs.mkdir
  fs.mkdir = (path, options) => {
    mkdir(path, options)
    if (options?.durable) boundary('mkdir ' + recorded(path))
  }
  const copy = fs.copyFile
  fs.copyFile = (src, dest, options) => {
    copy(src, dest, options)
    if (options?.durable) boundary('copy ' + recorded(dest))
  }
  const rename = fs.rename
  fs.rename = (src, dest, options) => { rename(src, dest, options); boundary('rename ' + recorded(dest)) }
  const rm = fs.rm
  fs.rm = path => {
    const present = fs.exists(path)
    rm(path)
    if (present) boundary('remove ' + recorded(path))
  }
  const common = { home, platform, fs, exec, env: {}, out: line => process.stdout.write(line + '\n'),
    err: line => process.stderr.write(line + '\n') }
  if (op === 'submit') {
    const root = join(home, 'plugin')
    const [version, rejected] = arg.split('/')
    // Model files are outside the installed bundle; their writes are fixture setup.
    write(join(root, entry), version)
    write(join(root, 'package.json'), JSON.stringify({ version }))
    const bundle = await stageWatcherBundle({ home, fs, pluginRoot: root, files: [entry] })
    stage = bundle.stage
    write(stageFile, stage)
    model.reject = rejected ? version : null
    save()
    const result = await installWatcherService(spec, { bundle, fs, exec, unlock: async () => {}, sleep: async () => {} })
    if (!result.ok && !result.pending) throw Error(result.message)
    bundle.close()
  } else if (op === 'resubmit') {
    const result = await installWatcherService(spec, { bundle: { stage }, fs, exec, unlock: async () => {}, sleep: async () => {} })
    process.stdout.write(JSON.stringify(result))
  } else if (op === 'worker') {
    model.queued = false
    save()
    const owner = join(stage, 'owner', entry)
    const installed = await import(pathToFileURL(owner))
    if (installed.main) process.exitCode = await installed.main(['activate-staged'], { ...common, scriptPath: owner })
  } else if (op === 'helper') {
    // At login only the registered Helper starts. The transient job is gone.
    host.seed.launchd(definition, fs.readFile(definition))
    model.jobs = [...host.launchd]
    model.versions = { [spec.label]: fs.readFile(join(dir, entry)) }
    model.queued = false
    delete model.workerExit
    save()
    process.exitCode = await main(['run'], { ...common, scriptPath: join(dir, entry),
      runWatcherImpl(deps) {
        if (!deps.installation) throw Error('Expected the registered Helper to reach its installation gate')
        if (cut) {
          const ready = deps.installation.ready, read = fs.readFile
          deps.installation.ready = (...args) => {
            fs.readFile = path => {
              const bytes = read(path)
              if (path === join(dir, 'install-records', basename(stage) + '.json')) boundary('Helper reads gate decision')
              return bytes
            }
            return ready(...args)
          }
        }
        return runWatcher(deps)
      },
    })
  } else if (op === 'beat' || op === 'beats' || op === 'minutes') {
    const ctx = { exec }, start = Date.now()
    const times = op === 'minutes' ? arg.split(',').map(Number) : op === 'beats' ? [120, 240] : [Number(arg) * 60]
    for (const minutes of times) {
      await autoRefreshWatcher({ ctx, home, platform, fs, now: () => start + minutes * 60000,
        manifest: null, lastRefresh: null, freshness: { stale: false },
        log: line => console.error(minutes + ' ' + line), writeState() {} })
      if (op === 'beats' && model.queued) break
    }
  } else if (op === 'inspect') {
    const statuses = []
    const observed = { ...common, out: line => statuses.push(JSON.parse(line)) }
    await main(['status', '--json'], observed)
    if (arg) await main(['status', '--json', '--installation', arg], observed)
    process.stdout.write(JSON.stringify(statuses))
  } else if (op === 'status') {
    const args = arg ? ['--installation', arg] : []
    process.exitCode = await main(['status', '--json', ...args], common)
  } else throw Error('Unknown fixture operation')
}
