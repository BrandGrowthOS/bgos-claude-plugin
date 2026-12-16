/**
 * The owner is told when the private turn hook had to block their message (board row 01a28032), end to end: the REAL
 * daemon delivers an owner's message, the REAL hook process cannot close the live marker before it and exits 2, and the
 * daemon posts one plain line in that chat. The backend and Claude Code are stand ins on 127.0.0.1.
 *
 * Run with: npx tsx --test test/private-turn-blocked-notice.daemon.test.ts
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Server } from 'socket.io'
import { recordPrivateBoundary } from '../bin/hoai-private-turn-hook.mjs'
import { floorKey } from '../lib/floor-state.mjs'
import { privateMarkerPath } from '../lib/private-turn.mjs'
import { SessionTranscriptBinder } from '../lib/session-binding.ts'
import { renderChannel } from './helpers/private-turn-host.ts'

const PLUGIN = resolve(import.meta.dirname, '..')
const ASSISTANT = 42
const CHAT = 7
const OWNER = 'user_owner42'

test('a message the hook had to block is answered in its chat with one line asking to send it again', { timeout: 120_000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'blocked-notice-')))
  const home = join(root, 'home')
  const folder = join(root, 'work')
  const posts: Array<{ chatId: number; text: string }> = []
  const http = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname
      if (req.method === 'POST' && path.endsWith('/send-message')) posts.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      const data = path.endsWith('/peers/inbox') ? { chats: [{ id: CHAT, assistantId: ASSISTANT, kind: 'main', userId: OWNER }] }
        : path.endsWith('/messages') ? { messages: [] } : path.endsWith('/meetings') ? [] : {}
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(data))
    })
  })
  const io = new Server(http)
  const client = new Client({ name: 'claude-code-stand-in', version: '1' }, { capabilities: {} })
  let log = ''
  const until = async (done: () => boolean, what: string) => {
    const deadline = Date.now() + 25_000
    while (!done() && Date.now() < deadline) await pause(25)
    assert.ok(done(), `${what}; daemon log tail:\n${log.slice(-3000)}`)
  }
  try {
    await new Promise<void>((ok) => http.listen(0, '127.0.0.1', ok))
    const backendUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}/api/v1`
    mkdirSync(join(home, '.bgos-agent'), { recursive: true })
    mkdirSync(folder)
    writeFileSync(join(home, '.bgos-agent', `credentials-${ASSISTANT}.json`), JSON.stringify({
      backendUrl, pairingToken: randomUUID(), pairingId: 420, userId: OWNER, assistantId: ASSISTANT, homeDir: folder, homeSource: 'pairing',
    }))
    writeFileSync(join(folder, '.bgos-agent-id'), String(ASSISTANT))
    const bun = spawnSync('bun', ['-p', 'process.execPath'], { encoding: 'utf8' }).stdout?.trim()
    assert.ok(bun)
    const transport = new StdioClientTransport({
      command: bun, args: [join(PLUGIN, 'server.ts')], cwd: folder, stderr: 'pipe',
      env: {
        PATH: [dirname(bun), dirname(process.execPath)].join(delimiter),
        HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMPDIR: root, TMP: root, TEMP: root,
        CLAUDE_PLUGIN_ROOT: PLUGIN, CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_CODE_EXECPATH: join(root, 'absent'),
        BGOS_LAUNCH_CWD: folder, CLAUDE_PROJECT_DIR: folder, BGOS_AUTO_UPDATE: 'disabled', HOAI_BROWSER_HOST: 'off', BGOS_BOOT_HELLO: 'off',
      },
    })
    transport.stderr?.on('data', (chunk) => { log += String(chunk) })
    const cards: Array<{ content: string; meta: Record<string, string> }> = []
    client.fallbackNotificationHandler = async (n) => {
      if (n.method === 'notifications/claude/channel' && String(n.params?.content).includes('Check the list.')) cards.push(n.params as (typeof cards)[number])
    }
    await client.connect(transport)
    await client.listTools()
    await until(() => io.sockets.sockets.size > 0 && log.includes('startup complete: polling armed'), 'the daemon is up')

    const state = join(home, '.bgos-plugin-state')
    const session = randomUUID()
    const project = new SessionTranscriptBinder(folder, { claudeHome: join(home, '.claude') }).projectDirectory
    mkdirSync(project, { recursive: true })
    const transcript = join(project, `${session}.jsonl`)
    writeFileSync(transcript, '')
    const hookEnv = { BGOS_PLUGIN_STATE_DIR: state, CLAUDE_PROJECT_DIR: folder }
    const submission = (prompt: string) => ({ hook_event_name: 'UserPromptSubmit', session_id: session, cwd: folder, transcript_path: transcript, prompt_id: randomUUID(), prompt })
    // A turn before it whose marker is still live.
    assert.ok(recordPrivateBoundary(submission('an earlier prompt'), hookEnv))

    io.emit('inbound_message', {
      assistantId: ASSISTANT, userId: OWNER, senderUserId: OWNER, chatId: CHAT, messageId: 9001, senderType: 'user',
      text: 'Check the list.', messageType: 'standard', files: [], lane: 'owner',
    })
    await until(() => cards.length === 1, 'the message reached Claude Code')
    const blocked = spawnSync(process.execPath, ['--import', pathToFileURL(join(PLUGIN, 'test/helpers/marker-fault.mjs')).href, join(PLUGIN, 'bin/hoai-private-turn-hook.mjs')], {
      env: {
        PATH: process.env.PATH, HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, ...hookEnv,
        HOAI_TEST_MARKER_FAULT: JSON.stringify({ marker: privateMarkerPath(state, floorKey(folder)), writes: 'always', inPlace: true, remove: true }),
      },
      input: JSON.stringify(submission(renderChannel(cards[0]!.content, cards[0]!.meta))), encoding: 'utf8',
    })
    assert.equal(blocked.status, 2, blocked.stderr)

    const told = () => posts.filter((post) => post.text === 'I could not open your message safely; please send it again.')
    await until(() => told().length > 0, 'the owner was told')
    await pause(2500)
    assert.deepEqual(told().map((post) => post.chatId), [CHAT], 'once, in the chat of the message')
  } finally {
    await client.close().catch(() => {})
    await new Promise<void>((ok) => { io.close(() => ok()); http.closeAllConnections() })
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
