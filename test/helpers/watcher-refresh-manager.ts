import { basename, dirname, join } from 'node:path'
import { runWatcherActivation, watcherActivationInput, watcherServiceSpec } from '../../lib/watcher-service.mjs'
import { fakeServiceHost, type ExecResult } from './fake-service-host.ts'
import type { MemoryFs } from './memory-fs.ts'

/** Run the independent worker against an isolated registration. The manager reports
 * a PID and the fixture runtime acknowledges its own stage as it starts. */
export function refreshManager(home: string, fs: MemoryFs, platform: string, nodePath: string,
  fallback: (file: string, args: readonly string[], options?: any) => Promise<ExecResult>, uid = 501) {
  if (platform === 'win32') return fallback
  const spec = watcherServiceSpec({ home, platform, uid, nodePath, env: {} })
  const host = fakeServiceHost({ platform: platform as 'linux' | 'darwin', managerHome: home, uid, fs })
  const file = spec.files[0]!
  if (platform === 'darwin') host.seed.launchd(file.path, file.content)
  else host.seed.unit(spec.label, file.content)
  let stage: string | undefined
  const exec = async (cmd: string, args: readonly string[], opts?: any): Promise<ExecResult> => {
    if (cmd === 'systemd-run' || args.at(-1)?.endsWith('/owner.plist')) {
      stage = cmd === 'systemd-run' ? dirname(dirname(dirname(args.at(-2)!))) : dirname(args.at(-1)!)
      const activation = watcherActivationInput(spec.bundleDir, basename(stage), fs, platform)
      await runWatcherActivation(watcherServiceSpec(activation), stage, { fs, exec, unlock: async () => {}, sleep: async () => {} })
      return { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
    }
    if (!['launchctl', 'systemctl', 'loginctl', 'dscl', 'getent'].includes(cmd)) return fallback(cmd, args, opts)
    const res = await host.exec(cmd, args)
    const pid = /(?:pid = |MainPID=)([1-9]\d*)/.exec(res.stdout)?.[1]
    const trial = fs.readFile(join(spec.bundleDir, 'install-transaction.json'))
    if (stage && pid && trial && JSON.parse(trial).phase === 'trial' && !fs.exists(join(stage, 'ready.json'))) {
      const manifest = JSON.parse(fs.readFile(join(stage, 'manifest.json'))!)
      fs.writeFile(join(stage, 'ready.json'), JSON.stringify({ id: basename(stage), pid: Number(pid), fingerprint: manifest.fingerprint }))
    }
    return res
  }
  return exec
}
