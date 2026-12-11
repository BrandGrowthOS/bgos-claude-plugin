import * as watcher from '../../bin/hoai-watcher.mjs'
import { join } from 'node:path'

const [home, machine] = process.argv.slice(2)
await watcher.main(['run'], {
  home, env: {}, trySupervisorLock: () => watcher.trySupervisorLock(join(machine, 'lock')),
  // Hold the last boundary before the crash guard publishes its boot.
  loadHealth: async () => {
    process.on('message', () => {})
    process.send('holding')
    await new Promise(() => {})
  },
})
