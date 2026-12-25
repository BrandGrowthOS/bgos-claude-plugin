import { BrowserPool, ChromiumEngine } from '../../bin/hoai-browser-host.mjs'
import { restorePersonNames } from '../../lib/person-access.mjs'

const [, , agentRoot, context, executable] = process.argv
const pool = new BrowserPool({
  agentRoot,
  createEngine: paths => new ChromiumEngine({ ...paths, executable, scope: 'fixture' }),
  afterStart: (engine, _slot, ctx) => restorePersonNames({ agentRoot, ...ctx, engine }),
})
const { engine } = await pool.acquire(JSON.parse(context))
process.send({ pid: engine._child.pid, dir: engine._runtimeDir })
