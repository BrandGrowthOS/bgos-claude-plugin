/**
 * Stands in for one running Claude Code that starts the plugin's daemon, for test/account-notice-kept.daemon.test.ts: the daemon finds
 * this process as its claude (it is started through a link named `claude`), and it stays the same one while its daemon is started
 * again. The test says `start` and `stop` over the process channel, and gets what the daemon logs.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

// Linux names a process by its main thread, which node names itself.
process.title = 'claude'

const { command, args, cwd, env } = JSON.parse(process.env.TEST_DAEMON)
let client = null

const start = async () => {
  const transport = new StdioClientTransport({ command, args, cwd, env, stderr: 'pipe' })
  transport.stderr?.on('data', (chunk) => process.send({ log: String(chunk) }))
  client = new Client({ name: 'claude-code-stand-in', version: '0.0.0' }, { capabilities: {} })
  await client.connect(transport)
  await client.listTools()
}
const stop = async () => {
  await client?.close()
  client = null
}

process.on('message', async ({ ask }) => {
  try {
    await (ask === 'start' ? start() : stop())
    process.send({ done: ask })
  } catch (err) {
    process.send({ done: ask, error: String(err) })
  }
})
// The test ended, however it did: so does the daemon.
process.on('disconnect', () => stop().catch(() => {}).finally(() => process.exit(0)))
