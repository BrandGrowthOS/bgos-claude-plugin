import { once } from 'node:events'
import { buildRpcClient } from '../../lib/watcher-core.mjs'
import { nodeFs } from '../../lib/watcher-bundle.mjs'
import { runEngineSwaps } from '../../lib/watcher-engine-swap.mjs'

const methods = ['running', 'stopped', 'ready', 'idle', 'generation', 'stamp', 'pause', 'start']
const [config] = await once(process, 'message')
const services = Object.fromEntries(methods.map(name => [name, async (...args) => {
  const response = once(process, 'message')
  process.send({ method: name, args })
  const [reply] = await response
  if (reply.error) throw Error(reply.error)
  return reply.value
}]))
const ctx = { home: config.home, credentials: { backendUrl: config.url }, env: { AGENT_ENGINE_SWAP: 'true' },
  fs: nodeFs(), engineServices: () => services, swapClient: token => buildRpcClient({ backendUrl: config.url, token, fetch }) }
const held = await runEngineSwaps(ctx, [config.row])
process.send({ held: [...held] })
process.disconnect()
