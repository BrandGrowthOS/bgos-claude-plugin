/**
 * The Super Agent tools end to end: the real server.ts, spawned under bun as Claude Code spawns it, paired to a stand-in
 * for the server's own routes. Between turns nobody has asked for anything, so a move goes out named as not the owner's
 * (`basis: null`, sent and not left out) and comes back as the owner's card, the agent's own move goes out with no
 * body, and the reads are refused before anything is sent.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Server } from 'socket.io'

test('the daemon lists the Super Agent tools and sends a move as the server reads it', { timeout: 90_000 }, async () => {
  const assistantId = randomInt(1, 1000000)
  const chatId = randomInt(1, 1000000)
  const owner = 'user_' + randomUUID()
  const pairingToken = 'pair_' + randomUUID()
  const root = mkdtempSync(join(tmpdir(), 'super-agent-daemon-'))
  const home = join(root, 'home')
  const folder = join(root, 'work')
  const asked: { method: string; path: string; body: string; pairing: unknown }[] = []
  const http = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    let body = ''
    req.on('data', (chunk) => { body += String(chunk) })
    req.on('end', () => {
      let data: unknown = {}
      if (path.includes('/integrations/subscriptions/')) {
        asked.push({ method: String(req.method), path, body, pairing: req.headers['x-bgos-pairing'] })
        data = path.endsWith('/move-self')
          ? { outcome: 'moving', batchId: 'b1', move: {} }
          : { outcome: 'card', cardId: 'c1', why: 'not_owner_turn' }
      } else if (path.endsWith('/peers/inbox')) data = { chats: [{ id: chatId, assistantId, kind: 'main', userId: owner }] }
      else if (path.endsWith('/messages')) data = { messages: [] }
      else if (path.endsWith('/meetings')) data = []
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(data))
    })
  })
  const io = new Server(http)
  const client = new Client({ name: 'super-agent-test', version: '1' }, { capabilities: {} })
  try {
    await new Promise<void>((ok) => http.listen(0, '127.0.0.1', ok))
    const backendUrl = 'http://127.0.0.1:' + (http.address() as AddressInfo).port + '/api/v1'
    const dir = join(home, '.bgos-agent')
    mkdirSync(dir, { recursive: true })
    mkdirSync(folder)
    writeFileSync(join(dir, 'credentials-' + assistantId + '.json'), JSON.stringify({
      backendUrl, pairingToken, pairingId: randomInt(1, 1000000), userId: owner, assistantId, homeDir: folder, homeSource: 'pairing',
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
    transport.stderr?.on('data', () => { /* Drained, so a chatty daemon never blocks on a full pipe. */ })
    await client.connect(transport)

    const names = (await client.listTools()).tools.map((t) => t.name)
    for (const name of ['super_agent_status', 'subscriptions_list', 'subscription_move', 'subscription_move_self', 'super_agent_suggest']) {
      assert.ok(names.includes(name), `${name} is listed`)
    }
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args })
      return { text: (result.content as { text: string }[])[0]!.text, isError: result.isError === true }
    }
    // The daemon takes its agent's lock a moment after the handshake. Until then a move does not start.
    let own = await call('subscription_move_self')
    for (let i = 0; i < 100 && /does not hold the active agent connection/.test(own.text); i++) {
      assert.equal(asked.length, 0, 'nothing is sent without the lock')
      await sleep(200)
      own = await call('subscription_move_self')
    }
    assert.match(own.text, /not done yet/)
    const moved = await call('subscription_move', { agent_id: 7, subscription_id: 'plan-b' })
    assert.equal(moved.isError, false)
    assert.match(moved.text, /Nothing moved.*card/)
    const base = `/api/v1/integrations/subscriptions/agents/${assistantId}`
    assert.deepEqual(asked, [
      { method: 'POST', path: `${base}/move-self`, body: '', pairing: pairingToken },
      { method: 'POST', path: `${base}/move`, body: JSON.stringify({ agentId: 7, subscriptionId: 'plan-b', basis: null }), pairing: pairingToken },
    ])
    for (const [name, args] of [['super_agent_status', {}], ['subscriptions_list', {}], ['super_agent_suggest', { role_id: 'finance' }]] as const) {
      assert.equal((await call(name, args)).isError, true, `${name} between turns`)
    }
    assert.equal(asked.length, 2, 'a read with no owner turn sends nothing')
  } finally {
    try { await client.close() } finally {
      await new Promise<void>((ok) => { io.close(() => ok()); http.closeAllConnections() })
      rmSync(root, { recursive: true, force: true })
    }
  }
})
