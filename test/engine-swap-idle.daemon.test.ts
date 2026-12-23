/**
 * An agent that is idle since its restart can be moved to another engine.
 *
 * The Helper moves an agent only while its turn record says that no turn runs, and only a prompt used to write one.
 * Here the connector is the real one (server.ts under bun, a loopback server) below a process named claude, as after
 * a restart, and nobody writes to it. Its record must appear by itself, for the session claude resumed.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomInt, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { SessionTranscriptBinder } from '../lib/session-binding.ts'

const skip = process.platform === 'win32' ? 'the stand in for claude is a link, which Windows allows only to administrators' : false

test('The connector of an agent that nobody writes to after its restart records that it is idle', { skip, timeout: 90_000 }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'swap-idle-')))
  const home = join(root, 'home'), folder = join(root, 'work'), claudeHome = join(home, '.claude'), dir = join(home, '.bgos-agent')
  const assistantId = randomInt(1, 1000000), session = randomUUID()
  const http = createServer((req, res) => {
    req.resume()
    const path = req.url ?? '/'
    const data = path.includes('/peers/inbox') ? { chats: [] } : path.includes('/meetings') ? [] : path.includes('/messages') ? { messages: [] } : {}
    res.writeHead(path.startsWith('/socket.io') ? 404 : 200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(data))
  })
  const client = new Client({ name: 'swap-idle-test', version: '1' }, { capabilities: {} })
  let log = ''
  t.after(async () => {
    try { await client.close() } finally {
      await new Promise<void>((done) => { http.close(() => done()); http.closeAllConnections() })
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
  await new Promise<void>((ok) => http.listen(0, '127.0.0.1', ok))
  const address = http.address()
  assert.ok(address && typeof address !== 'string')
  const stateDir = join(dir, String(assistantId))
  for (const path of [stateDir, folder, claudeHome]) mkdirSync(path, { recursive: true })
  writeFileSync(join(dir, `credentials-${assistantId}.json`), JSON.stringify({
    backendUrl: `http://127.0.0.1:${address.port}/api/v1`, pairingToken: randomUUID(), pairingId: randomInt(1, 1000000),
    userId: 'user_' + randomUUID(), assistantId, homeDir: folder, homeSource: 'pairing',
  }))
  writeFileSync(join(folder, '.bgos-agent-id'), String(assistantId))
  writeFileSync(join(stateDir, 'session-id'), session)
  const project = new SessionTranscriptBinder(folder, { claudeHome }).projectDirectory
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, session + '.jsonl'), JSON.stringify({ type: 'user', sessionId: session, cwd: folder, timestamp: new Date().toISOString(), message: { role: 'user', content: 'Earlier.' } }) + '\n')

  const bun = spawnSync('bun', ['-p', 'process.execPath'], { encoding: 'utf8' }).stdout?.trim()
  assert.ok(bun, 'bun runs the connector')
  const claude = join(root, 'claude'), launcher = join(root, 'launch.mjs')
  symlinkSync(process.execPath, claude)
  writeFileSync(launcher, `import { spawn } from 'node:child_process'
const child = spawn(process.argv[2], [process.argv[3]], { stdio: 'inherit' })
child.on('exit', (code) => process.exit(code ?? 0))
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal))
`)
  const transport = new StdioClientTransport({
    command: claude, args: [launcher, bun, resolve(import.meta.dirname, '../server.ts')], cwd: folder, stderr: 'pipe',
    env: {
      PATH: [dirname(bun), dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter), HOME: home, USERPROFILE: home, TMPDIR: root,
      CLAUDE_PLUGIN_ROOT: resolve(import.meta.dirname, '..'), CLAUDE_CONFIG_DIR: claudeHome,
      CLAUDE_CODE_EXECPATH: join(root, 'absent'), BGOS_LAUNCH_CWD: folder, CLAUDE_PROJECT_DIR: folder,
      BGOS_AUTO_UPDATE: 'disabled', HOAI_BROWSER_HOST: 'off', BGOS_BOOT_HELLO: 'off',
      HOAI_SUPERVISED_ASSISTANT_ID: String(assistantId), CLAUDE_CODE_SESSION_ID: session,
    },
  })
  transport.stderr?.on('data', (chunk) => { log += String(chunk) })
  await client.connect(transport)
  await client.listTools()
  const path = join(stateDir, 'engine-swap-turn.json')
  const statePath = join(home, '.bgos-plugin-state', String(assistantId), 'agent-state.json')
  const deadline = Date.now() + 30_000
  while (!(existsSync(path) && existsSync(statePath)) && Date.now() < deadline) await pause(100)
  assert.ok(existsSync(statePath), 'the connector did not publish its state')
  assert.ok(existsSync(path), 'no idle record. The connector said:\n' + log.split('\n').slice(-25).join('\n'))
  const record = JSON.parse(readFileSync(path, 'utf8')), published = JSON.parse(readFileSync(statePath, 'utf8'))
  assert.deepEqual([record.sessionId, record.pid, record.active], [session, published.pid, []], 'what the Helper compares')
  assert.match(record.epoch, /^[a-f0-9-]{36}$/)
})
