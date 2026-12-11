import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { lockEngineSwap } from '../../lib/engine-swap-files.mjs'
import { nodeFs, watcherHome } from '../../lib/watcher-bundle.mjs'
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
    if (!release || dir !== watcherHome(home)) return release
    locked = true
    return () => { locked = false; return release() }
  },
  readFile(path) {
    if (path === state && !injected && (fault === 'first read' || (fault === 'read' && locked))) {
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
    exec: async (file, args) => {
      if (file === 'launchctl' && args[0] === 'print') {
        const plist = join(home, 'Library/LaunchAgents', basename(args[1]) + '.plist')
        return disk.exists(plist) ? { code: 0, stdout: 'path = ' + plist + '\nstate = not running' } : { code: 113, stdout: '' }
      }
      const start = file === 'bash' && args.includes('--always-on') ? 'claude-code'
        : file === 'launchctl' && ['kickstart', 'bootstrap'].includes(args[0])
          ? args.at(-1).includes('.codex.') ? 'codex' : 'claude-code' : null
      if (!start) return unavailable()
      const reply = once(process, 'message')
      process.send({ start })
      await reply
      return { code: 0, stdout: '' }
    },
  })
  process.send({ report, injected, writes, logs })
} finally { process.disconnect() }
