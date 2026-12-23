/** A stand-in for Claude Code under the real launcher: it draws a live footer, takes keys, starts this repo's daemon and
 *  answers every message, one that says "wait" once $HOME/go exists. $HOME/claude.log says what each session saw. While
 *  $HOME/broken exists it cannot start. */
import { appendFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const args = process.argv.slice(2)
const at = args.findIndex((arg) => arg === '--session-id' || arg === '--resume')
if (at < 0) {
  console.log('2.1.400 (Claude Code)')
  process.exit(0)
}
const { HOME, STUB_BUN } = process.env
if (existsSync(join(HOME, 'broken'))) process.exit(1)
const id = args[at + 1]
const log = (what, value = '') => appendFileSync(join(HOME, 'claude.log'), JSON.stringify({ id, what, value }) + '\n')
const client = new Client({ name: 'claude', version: '1' })
let ending = false
const end = async (why) => {
  if (ending) return
  ending = true
  log('end', why)
  await client.close().catch(() => {})
  process.exit(0)
}
for (const signal of ['SIGTERM', 'SIGHUP']) process.on(signal, () => void end(signal))
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.on('data', (keys) => {
  log('keys', String(keys))
  if (String(keys).includes('\x03')) void end('ctrl-c')
})

client.fallbackNotificationHandler = async ({ method, params }) => {
  if (method !== 'notifications/claude/channel' || !params?.meta?.message_id) return
  const text = String(params.content)
  log('card', text)
  while (/wait/.test(text) && !existsSync(join(HOME, 'go'))) await sleep(50)
  await client.callTool({ name: 'reply', arguments: { chat_id: String(params.meta.chat_id), text: `${id} answers` } })
}
log('start', process.pid)
process.stdout.write(`session ${id}\r\n  bypass permissions on (shift+tab to cycle)\r\n`)
await client.connect(new StdioClientTransport({
  command: STUB_BUN, args: [join(import.meta.dirname, '..', '..', 'server.ts')], stderr: 'ignore',
  env: { ...process.env, CLAUDE_CODE_SESSION_ID: id },
}))
client.onclose = () => void end('daemon gone')
await client.listTools()
log('up')
