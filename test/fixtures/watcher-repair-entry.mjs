import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [entry, ...args] = process.argv.slice(2)
const { main, trySupervisorLock } = await import(pathToFileURL(entry).href)
// Exercise the copied entry, including its fallback, on this fixture's machine.
process.exitCode = await main(args, {
  trySupervisorLock: () => trySupervisorLock(join(process.env.HOME, 'supervisor.lock')),
  tryInstallationLock: () => trySupervisorLock(join(process.env.HOME, 'install.lock')),
})
