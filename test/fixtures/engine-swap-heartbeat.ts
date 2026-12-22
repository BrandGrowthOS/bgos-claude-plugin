import '../helpers/real-os-sentinel.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { runWatcher } from '../../lib/watcher-core.mjs'
import { nodeFs } from '../../lib/watcher-bundle.mjs'
import { runKeepAliveSweep } from '../../lib/watcher-keepalive.mjs'
import { runGuarded } from '../../lib/watcher-health.mjs'
import { runFallbackGuard } from '../../bin/hoai-watcher.mjs'

// The loop uses a guarded process. The parent owns the engine children and
// performs each requested sweep against their real fixture state.
const [config] = await once(process, 'message')
let now = Date.now()
const stop = Error('finished fixture polls')
const noCommand = () => ({ code: 1, stdout: '', stderr: '', error: null, timedOut: false })
try {
  if (config.failedWrite) {
    const fs = nodeFs(), write = fs.writeFile
    let failed = false
    fs.writeFile = (path, ...args) => {
      if (path.endsWith('keepalive-state.json')) { failed = true; throw Error('ENOSPC') }
      write(path, ...args)
    }
    const report = await runKeepAliveSweep({ home: config.home, platform: config.platform, env: { AGENT_ENGINE_SWAP: 'false' }, fs,
      execSync: noCommand, exec: async () => noCommand(), now: () => now, pidAlive: () => false,
      fetchKeepAlive: async () => ({ ok: true, status: 200, json: { enabled: true, assistantIds: [config.id] } }) } as any)
    assert.ok(failed)
    assert.match(report.engineSwaps?.[0]?.reason ?? '', /waiting/i)
  }
  if (config.singleSweep) {
    const fs = nodeFs(), write = fs.writeFile
    let refuse = config.refuseFirstState === true
    fs.writeFile = (path, ...args) => {
      if (refuse && path.endsWith('keepalive-state.json')) { refuse = false; throw Error('ENOSPC') }
      write(path, ...args)
    }
    await runWatcher({ home: config.home, fs, env: { AGENT_ENGINE_SWAP: config.flag, HOAI_HELPER_ACCOUNTS: 'false' },
      once: true, platform: 'darwin', now: () => config.time, modules: {}, pidAlive: () => false,
      execSync: noCommand, exec: async () => noCommand(), hasCommand: () => false, hasScript: false, hasTmux: false } as any)
  } else await assert.rejects(runWatcher({
    home: config.home, platform: config.platform, env: { HOAI_HELPER_ACCOUNTS: 'false' }, modules: {},
    exec: async () => noCommand(), execSync: noCommand, hasTmux: false, hasScript: false,
    hasCommand: () => false, pidAlive: () => false, now: () => now, sleep: async () => { throw stop },
    keepAliveSweep: async () => {
      const response = once(process, 'message')
      process.send!('sweep')
      const [message] = await response
      if (message.error) throw Error(message.error)
      now += 61000
      return message.report
    },
    limitPass: async () => ({ agents: [] }), windowsPass: async () => ({ memory: {}, report: null }),
  } as any), error => error === stop)
  if (config.failedWrite) {
    const error = Error('fixture watcher stopped')
    const guard = { home: config.home, platform: config.platform, sleep: async () => {}, err: () => {} }
    await runGuarded({ ...guard, load: async () => { throw error }, run: async () => 0 })
    await runFallbackGuard({ ...guard, error })
  }
} finally { process.disconnect!() }
