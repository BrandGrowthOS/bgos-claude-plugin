// Real stdio, socket, private hooks and pairing headers against a loopback server.
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { randomInt, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Server } from 'socket.io'
import { appendEvent } from '../bin/hoai-hook.mjs'
import { recordPrivateBoundary } from '../bin/hoai-private-turn-hook.mjs'
import { SessionTranscriptBinder } from '../lib/session-binding.ts'
import fixtures from './fixtures/open-loops-6eb915d8fc.json' with { type: 'json' }
import { renderChannel } from './helpers/private-turn-host.ts'

async function until(done: () => boolean) {
  const deadline = Date.now() + 20000
  while (!done() && Date.now() < deadline) await pause(25)
  assert.ok(done(), 'timed out waiting for the local daemon')
}

for (const kind of ['single', 'digest'] as const) {
  test(kind + ' wake sends each grant only on its paired route and keeps it out of cards, logs and results',
    t => checkWake(t, kind))
}

test('with HOAI_LOOPS_ANY_TURN on, loops_due before any turn makes one paired request with no grant',
  t => checkWake(t, 'single', true))

async function checkWake(t: TestContext, kind: 'single' | 'digest', anyTurn = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'loop-mcp-')))
  const home = join(root, 'home'), folder = join(root, 'work')
  const assistantId = randomInt(1, 1000000), chatId = randomInt(1, 1000000)
  const userId = 'user_' + randomUUID(), pairingToken = randomUUID()
  const { text, title, peek } = fixtures[kind]
  const first = 'loop-grant:2:1'
  const second = 'loop-grant:3:2'
  const seen: { path: string, paired: boolean, grant: string | string[] | undefined }[] = []
  const prefix = '/api/v1/integrations/assistants/' + assistantId + '/loops'
  let capabilities: string[] | undefined
  const http = createServer((req, res) => {
    const path = new URL(req.url!, 'http://localhost').pathname
    if (path.endsWith('/integrations/heartbeat')) {
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => { capabilities = JSON.parse(body).capabilities ?? capabilities })
    } else req.resume()
    const grant = req.headers['x-bgos-loop-grant']
    if (path.startsWith(prefix) || grant) seen.push({
      path, grant, paired: req.headers['x-bgos-pairing'] === pairingToken && !req.headers['x-bgos-acting-user'],
    })
    const data = path.endsWith('/peers/inbox') ? { chats: [{ id: chatId, assistantId, kind: 'main', userId }] }
      : path.endsWith('/messages') ? { messages: [] }
      : path.endsWith('/meetings') ? []
      : path.endsWith('/scheduled-tasks/agent') ? [{ objective: text }]
      : path.startsWith(prefix) ? { line: 'ok ' + first }
      : {}
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(data))
  })
  const io = new Server(http)
  const client = new Client({ name: 'loop-test', version: '1' })
  t.after(async () => {
    try { await client.close() } finally {
      await new Promise<void>(done => { io.close(() => done()); http.closeAllConnections() })
      rmSync(root, { recursive: true, force: true })
    }
  })
  await new Promise<void>(ok => http.listen(0, '127.0.0.1', ok))
  const address = http.address()
  assert.ok(address && typeof address !== 'string')
  const backendUrl = 'http://127.0.0.1:' + address.port + '/api/v1'
  const dir = join(home, '.bgos-agent')
  mkdirSync(dir, { recursive: true })
  mkdirSync(folder)
  writeFileSync(join(dir, 'credentials-' + assistantId + '.json'), JSON.stringify({
    backendUrl, pairingToken, pairingId: randomInt(1, 1000000), userId, assistantId, homeDir: folder, homeSource: 'pairing',
  }))
  writeFileSync(join(folder, '.bgos-agent-id'), String(assistantId))
  const bun = spawnSync('bun', ['-p', 'process.execPath'], { encoding: 'utf8' }).stdout.trim()
  const transport = new StdioClientTransport({
    command: bun, args: [resolve(import.meta.dirname, '../server.ts')], cwd: folder, stderr: 'pipe',
    env: {
      PATH: [dirname(bun), dirname(process.execPath)].join(delimiter), HOME: home, USERPROFILE: home,
      APPDATA: home, LOCALAPPDATA: home, TMPDIR: root, TMP: root, TEMP: root,
      CLAUDE_PLUGIN_ROOT: resolve(import.meta.dirname, '..'), CLAUDE_CONFIG_DIR: join(home, '.claude'),
      CLAUDE_CODE_EXECPATH: join(root, 'absent'), BGOS_LAUNCH_CWD: folder, CLAUDE_PROJECT_DIR: folder,
      BGOS_AUTO_UPDATE: 'disabled', HOAI_BROWSER_HOST: 'off', BGOS_BOOT_HELLO: 'off',
      ...(anyTurn ? { HOAI_LOOPS_ANY_TURN: 'true' } : {}),
    },
  })
  let log = ''
  const outputs: unknown[] = []
  const cards: { content: string, meta: Record<string, string> }[] = []
  transport.stderr?.on('data', chunk => { log += String(chunk) })
  client.fallbackNotificationHandler = async n => {
    outputs.push(n)
    if (n.method === 'notifications/claude/channel' && String(n.params?.content).includes(title)) {
      cards.push(n.params as (typeof cards)[number])
    }
  }
  await client.connect(transport)
  const list = await client.listTools()
  assert.equal(list.tools.filter(tool => /^loops?_/.test(tool.name)).length, 4)
  await until(() => capabilities !== undefined && io.sockets.sockets.size > 0 && log.includes('startup complete: polling armed'))
  assert.ok(capabilities?.includes('open_loops'), 'the heartbeat must declare the listed loop tools')
  const call = async (name: string, args = {}) => {
    const result = await client.callTool({ name, arguments: args })
    outputs.push(result)
    return result.isError === true
  }
  if (anyTurn) {
    assert.ok(!await call('loops_due'), 'admitted before any turn')
    assert.deepEqual(seen, [{ path: prefix + '/due', paired: true, grant: undefined }])
    assert.ok(await call('list_schedules'), 'the other private tools still need a verified turn')
    assert.ok(!JSON.stringify(outputs).includes('loop-grant:'), 'a tool result contains a private handle')
    return
  }
  assert.ok(await call('loops_due'))
  assert.deepEqual(seen, [], 'refused before any request')
  const fireId = 'scheduled-wake:1:' + new Date().toISOString()
  io.emit('inbound_message', {
    assistantId, userId, chatId, messageId: randomInt(1, 1000000), text, files: [], senderType: 'system', messageType: 'event',
    eventMeta: { source: 'scheduler', title, peek, payload: { scheduledTaskId: 1, fireId, actingUserId: userId } },
  })
  await until(() => cards.length === 1)
  const session = randomUUID()
  const project = new SessionTranscriptBinder(folder, { claudeHome: join(home, '.claude') }).projectDirectory
  mkdirSync(project, { recursive: true })
  const transcript = join(project, session + '.jsonl')
  writeFileSync(transcript, '')
  const env = { BGOS_PLUGIN_STATE_DIR: join(home, '.bgos-plugin-state'), CLAUDE_PROJECT_DIR: folder }
  const event = { session_id: session, cwd: folder, transcript_path: transcript, hook_event_name: 'UserPromptSubmit',
    prompt_id: randomUUID(), prompt: renderChannel(cards[0].content, cards[0].meta) }
  recordPrivateBoundary(event, env)
  appendEvent(event, { env, startedAt: Date.now() })
  await until(() => log.includes('admitted its sender'))
  assert.ok(!await call('loops_due'))
  assert.ok(!await call('loop_set', { loop: 'L-2', note: 'Check again.' }))
  assert.ok(!await call('loop_close', { loop: 'L-3', reason: 'Answered' }))
  assert.ok(!await call('list_schedules'))
  assert.deepEqual(seen, [
    { path: prefix + '/due', paired: true, grant: kind === 'single' ? first : undefined },
    { path: prefix + '/L-2/set', paired: true, grant: first },
    { path: prefix + '/L-3/close', paired: true, grant: kind === 'digest' ? second : undefined },
  ])
  assert.ok(!log.includes('loop-grant:'), 'daemon log contains a private handle')
  assert.ok(!JSON.stringify(outputs).includes('loop-grant:'), 'a card or tool result contains a private handle')
}
