import '../helpers/real-os-sentinel.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { runWatcher } from '../../lib/watcher-core.mjs'

// The loop uses a guarded process. The parent owns the engine children and
// performs each requested sweep against their real fixture state.
const [config] = await once(process, 'message')
let now = Date.now()
const stop = Error('finished fixture polls')
const noCommand = () => ({ code: 1, stdout: '', stderr: '', error: null, timedOut: false })
try {
  await assert.rejects(runWatcher({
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
} finally { process.disconnect!() }
