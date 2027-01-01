/**
 * email_sort end to end: the real server.ts, spawned under bun as Claude Code
 * spawns it, paired to a fixture backend whose capabilities reply comes only
 * after the session has asked for its tools (the order every start has).
 *
 *  - before the reply email_sort is not offered; after a reply that says the
 *    server sorts email, the session is told its tools changed and finds it;
 *  - a call posts the server's exact shape, as this agent; an unknown kind
 *    posts nothing;
 *  - on an older server it is never offered, and a call posts nothing.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import { type AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import { Server } from 'socket.io'

async function until(what: string, done: () => boolean, log: () => string): Promise<void> {
  const end = Date.now() + 30_000
  while (!done()) {
    if (Date.now() > end) assert.fail(`${what} did not happen in 30 s\n${log().slice(-3000)}`)
    await new Promise((ok) => setTimeout(ok, 50))
  }
}

async function session(version: string, run: (s: {
  assistantId: number
  client: Client
  /** Let the backend answer the capabilities reads, and wait until the daemon has used one. */
  answerCapabilities: () => Promise<void>
  changes: () => number
  sorts: Array<{ headers: IncomingHttpHeaders; body: unknown }>
  until: (what: string, done: () => boolean) => Promise<void>
}) => Promise<void>) {
  const assistantId = randomInt(1, 1000000)
  const chatId = randomInt(1, 1000000)
  const owner = 'user_' + randomUUID()
  const root = mkdtempSync(join(tmpdir(), 'email-sort-daemon-'))
  const home = join(root, 'home')
  const folder = join(root, 'work')
  const sorts: Array<{ headers: IncomingHttpHeaders; body: unknown }> = []
  let release = () => {}
  const released = new Promise<void>((ok) => { release = ok })
  const http = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', async () => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname
      let data: unknown = {}
      if (path.endsWith('/integrations/capabilities')) {
        await released
        data = { channel: 'claude', version, text: '# BGOS Channel Agent Capabilities\nfixture' }
      } else if (path.endsWith('/agent-email/sort')) {
        const body = JSON.parse(raw)
        sorts.push({ headers: req.headers, body })
        data = { emailId: body.emailId, applied: true }
      } else if (path.endsWith('/peers/inbox')) data = { chats: [{ id: chatId, assistantId, kind: 'main', userId: owner }] }
      else if (path.endsWith('/messages')) data = { messages: [] }
      else if (path.endsWith('/meetings')) data = []
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(data))
    })
  })
  const io = new Server(http)
  const client = new Client({ name: 'email-sort-test', version: '1' }, { capabilities: {} })
  let changed = 0
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { changed++ })
  let log = ''
  try {
    await new Promise<void>((ok) => http.listen(0, '127.0.0.1', ok))
    const backendUrl = 'http://127.0.0.1:' + (http.address() as AddressInfo).port + '/api/v1'
    const dir = join(home, '.bgos-agent')
    mkdirSync(dir, { recursive: true })
    mkdirSync(folder)
    writeFileSync(join(dir, 'credentials-' + assistantId + '.json'), JSON.stringify({
      backendUrl, pairingToken: randomUUID(), pairingId: randomInt(1, 1000000), userId: owner, assistantId, homeDir: folder, homeSource: 'pairing',
    }))
    writeFileSync(join(folder, '.bgos-agent-id'), String(assistantId))
    const bun = spawnSync('bun', ['-p', 'process.execPath'], { encoding: 'utf8' }).stdout?.trim()
    assert.ok(bun, 'bun is installed')
    const transport = new StdioClientTransport({
      command: bun,
      args: [resolve(import.meta.dirname, '../server.ts')],
      cwd: folder,
      stderr: 'pipe',
      env: {
        PATH: [dirname(bun), dirname(process.execPath)].join(delimiter),
        HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
        TMPDIR: root, TMP: root, TEMP: root,
        CLAUDE_PLUGIN_ROOT: resolve(import.meta.dirname, '..'),
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        CLAUDE_CODE_EXECPATH: join(root, 'absent'),
        BGOS_LAUNCH_CWD: folder,
        CLAUDE_PROJECT_DIR: folder,
        BGOS_AUTO_UPDATE: 'disabled',
        HOAI_BROWSER_HOST: 'off',
        BGOS_BOOT_HELLO: 'off',
      },
    })
    transport.stderr?.on('data', (chunk) => { log += String(chunk) })
    await client.connect(transport)
    const wait = (what: string, done: () => boolean) => until(what, done, () => log)
    await run({
      assistantId, client, sorts, changes: () => changed, until: wait,
      answerCapabilities: async () => {
        release()
        await wait('the capabilities reply', () => log.includes(`Capability canon ready: v${version}`))
      },
    })
  } finally {
    release()
    await client.close().catch(() => {})
    io.close()
    http.closeAllConnections()
    await new Promise<void>((ok) => http.close(() => ok()))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

const EMAIL_ID = 'b5c1e0b2-6f0e-4c1d-9a51-0c2f6a1e7d33'
const names = async (client: Client) => (await client.listTools()).tools.map((x) => x.name)
const call = (client: Client, kind: string) => client.callTool({ name: 'email_sort', arguments: { email_id: EMAIL_ID, kind } })

test('the tool comes with the reply of a server that sorts email, and a call sends its shape', { timeout: 90_000 }, async () => {
  await session('2026-emailkeepunread1-emailsort1-crewpack1', async (s) => {
    assert.equal(s.client.getServerCapabilities()?.tools?.listChanged, true)
    const before = await names(s.client)
    assert.ok(before.includes('email_keep_unread'))
    assert.equal(before.includes('email_sort'), false, 'nothing is known of the server yet')
    await s.answerCapabilities()
    await s.until('the change of the tool list', () => s.changes() > 0)
    assert.deepEqual((await names(s.client)).filter((name) => !before.includes(name)), ['email_sort'])
    assert.equal(s.changes(), 1, 'told once')

    const unknown = await call(s.client, 'urgent')
    assert.equal(unknown.isError, true)
    assert.equal(s.sorts.length, 0, 'an unknown kind never leaves')

    const sorted = await call(s.client, 'receipt')
    assert.ok(!sorted.isError, JSON.stringify(sorted))
    assert.equal(s.sorts.length, 1)
    assert.deepEqual(s.sorts[0]!.body, { assistantId: s.assistantId, emailId: EMAIL_ID, kind: 'receipt' })
    assert.equal(s.sorts[0]!.headers['x-caller-assistant-id'], String(s.assistantId))
  })
})

test('an older server is never offered the tool, and a call sends it nothing', { timeout: 90_000 }, async () => {
  await session('2026-emailkeepunread1', async (s) => {
    await s.answerCapabilities()
    assert.equal((await names(s.client)).includes('email_sort'), false)
    assert.equal((await call(s.client, 'receipt')).isError, true)
    assert.deepEqual([s.sorts.length, s.changes()], [0, 0])
  })
})
