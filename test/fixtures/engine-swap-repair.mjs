import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { renameSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { lockEngineSwap } from '../../lib/engine-swap-files.mjs'
import { nodeExec, nodeFs, watcherHome } from '../../lib/watcher-bundle.mjs'
import { buildRpcClient } from '../../lib/watcher-core.mjs'
import { keepAliveStatePath, runKeepAliveSweep } from '../../lib/watcher-keepalive.mjs'

const [config] = await once(process, 'message')
const { home, url, root, time, fault } = config
const disk = nodeFs(), state = keepAliveStatePath(home)
let locked = false, injected = false, writes = 0
const fs = {
  ...disk,
  async lockEngineSwap(dir) {
    const release = await lockEngineSwap({ fs: disk }, dir, false)
    if (release && fault === 'post-link' && dir.endsWith('/' + config.id)) {
      const verify = release.verify
      release.verify = () => {
        if (!injected && disk.listDir(join(home, 'Library/LaunchAgents')).some(name => name.startsWith('ai.hoai.codex.'))) {
          injected = true
          renameSync(dir, dir + '.previous')
        }
        verify()
      }
    }
    if (!release || dir !== watcherHome(home)) return release
    locked = true
    return () => { locked = false; return release() }
  },
  readFile(path) {
    if (path === state && !injected && (fault === 'first read' || (fault === 'read' && locked) || (fault === 'late-read' && locked && writes === 1))) {
      injected = true
      return null
    }
    return disk.readFile(path)
  },
  writeFile(path, bytes, options) {
    if (path === state) {
      writes++
      if (JSON.parse(bytes).agents?.[config.id]?.reason === 'install_in_progress') {
        if (fault === 'checkpoint' && !injected) {
          injected = true
          throw Error('fixture checkpoint failed')
        }
        if (fault === 'switch') writeFileSync(join(home, 'authority-changed'), '')
      }
    }
    disk.writeFile(path, bytes, options)
  },
}
const unavailable = () => ({ code: 1, stdout: '' })
const logs = []
try {
  const report = await runKeepAliveSweep({
    home, fs, env: { AGENT_ENGINE_SWAP: config.flag }, credentials: { backendUrl: url },
    platform: 'darwin', uid: 501, nodePath: process.execPath, now: () => time,
    sleep: async () => {}, execSync: unavailable, pluginRootOverride: root,
    hasCommand: () => false, hasTmux: true, hasScript: true, log: line => logs.push(line),
    pidAlive: pid => { try { process.kill(pid, 0); return true } catch { return false } },
    swapClient: token => buildRpcClient({ backendUrl: url, token, fetch }),
    fetchKeepAlive: async () => ({ ok: true, status: 200, json: { enabled: true, assistantIds: [config.id] } }),
    exec: (file, args) => {
      if (fault === 'missing-executable' && args.includes('--always-on')) return nodeExec()(join(home, 'absent-installer'), [])
      return execute(file, args)
    },
  })
  process.send({ report, injected, writes, logs })
} finally { process.disconnect() }

async function execute(file, args) {
  if (file === 'ps' && process.env.SWAP_NATIVE_PEERS === '1' && config.peer) {
    // Read this trial's PID from the kernel. Other Helpers on the build host
    // belong to other users of the machine and are outside the fixture.
    return nodeExec()(file, ['-p', String(config.peer.pid), '-ww', '-o', args.at(-1)], { env: { ...process.env, LC_ALL: 'C' } })
  }
  if (file === 'ps') {
    const peer = config.peer ?? { pid: process.pid, command: process.execPath }
    return { code: 0, stdout: peer.pid + (args.at(-1) === 'pid=,command=' ? ' ' : ' 1 501 Fri Dec 11 12:00:00 2026 ') + peer.command }
  }
  if (file === 'launchctl' && args[0] === 'bootout') {
    const reply = once(process, 'message')
    process.send({ stop: args.at(-1).includes('.codex.') ? 'codex' : 'claude-code' })
    await reply
    return { code: 0, stdout: '' }
  }
  if (file === 'launchctl' && args[0] === 'print') {
    const plist = join(home, 'Library/LaunchAgents', basename(args[1]) + '.plist')
    return disk.exists(plist) ? { code: 0, stdout: 'path = ' + plist + '\nstate = not running' } : { code: 113, stdout: '' }
  }
  const start = file === 'bash' && args.includes('--always-on') ? 'claude-code'
    : file === 'launchctl' && ['kickstart', 'bootstrap'].includes(args[0])
      ? args.at(-1).includes('.codex.') ? 'codex' : 'claude-code' : null
  if (!start) return unavailable()
  if (fault === 'crash-dispatch') {
    const child = spawnSync(process.execPath, ['-e', "require('node:fs').writeFileSync(process.argv[1], String(process.pid))", join(home, 'installer-pid')])
    process.exit(child.status === 0 ? 73 : 1)
  }
  const reply = once(process, 'message')
  process.send({ start })
  await reply
  return { code: 0, stdout: '' }
}
