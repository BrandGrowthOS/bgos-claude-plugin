import { join } from 'node:path'
import { once } from 'node:events'
import { trySupervisorLock } from '../../bin/hoai-watcher.mjs'
import { buildRpcClient } from '../../lib/watcher-core.mjs'
import { nodeFs } from '../../lib/watcher-bundle.mjs'
import { runEngineSwaps } from '../../lib/watcher-engine-swap.mjs'
import { runKeepAliveSweep } from '../../lib/watcher-keepalive.mjs'

const methods = ['running', 'stopped', 'ready', 'idle', 'generation', 'stamp', 'pause', 'start', 'stopUnselected']
const [config] = await once(process, 'message')
if (config.installer) {
  const noCommand = () => ({ code: 1, stdout: '' })
  await runKeepAliveSweep({ home: config.home, env: { AGENT_ENGINE_SWAP: 'false' }, fs: nodeFs(), platform: 'darwin',
    trySupervisorLock: () => trySupervisorLock(join(config.home, 'machine.lock')), pluginRootOverride: config.root, now: () => config.time, pidAlive: () => false,
    nodePath: process.execPath, execSync: noCommand,
    fetchKeepAlive: async () => ({ ok: true, status: 200, json: { enabled: true, assistantIds: [config.id] } }),
    exec: async (_file, args) => {
      if (args.includes('--always-on')) {
        process.send('installing')
        await once(process, 'message')
      }
      return noCommand()
    } })
  throw Error('The installer fixture should be interrupted inside its command.')
}
const services = Object.fromEntries(methods.map(name => [name, async (...args) => {
  const response = once(process, 'message')
  process.send({ method: name, args })
  const [reply] = await response
  if (reply.error) throw Error(reply.error)
  return reply.value
}]))
const ctx = { home: config.home, credentials: { backendUrl: config.url }, env: { AGENT_ENGINE_SWAP: 'true' },
  fs: nodeFs(), trySupervisorLock: () => trySupervisorLock(join(config.home, 'machine.lock')), engineServices: () => services, swapClient: token => buildRpcClient({ backendUrl: config.url, token, fetch }) }
const held = await runEngineSwaps(ctx, [config.row])
process.send({ held: [...held] })
process.disconnect()
