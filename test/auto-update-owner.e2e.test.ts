/**
 * THE APP'S AUTOMATIC UPDATES SWITCH IS ANSWERED BY A RUNNING DAEMON.
 *
 * Runs the REAL daemon (a copy of server.ts under bun) against a stand in
 * backend (http and socket.io) and a stand in for Claude Code (an MCP client),
 * on a computer whose own BGOS_AUTO_UPDATE is off, and sends the two frames as
 * the backend builds them. `claude` on its PATH is a stub that only refuses,
 * and its home and config folders are temporary.
 *
 * Run with: npx tsx --test test/auto-update-owner.e2e.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AddressInfo } from 'node:net'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Server as SocketServer } from 'socket.io'

const ROOT = join(import.meta.dirname, '..')
const BUN = spawnSync('bun', ['-e', 'process.stdout.write(process.execPath)'], { encoding: 'utf8' }).stdout ?? ''
const SKIP = process.platform === 'win32' ? 'posix only' : BUN ? false : 'needs bun'
const ASSISTANT_ID = 42

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitQuietly(check: () => boolean, ms: number): Promise<void> {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await sleep(25)
}

type Body = Record<string, unknown>
interface Rig {
  press: (rpcId: string, op: 'auto_update_on' | 'auto_update_off') => Promise<Body | undefined>
  /** The newest readiness the daemon reported, once `want` holds for it. */
  readiness: (want: (r: Body) => boolean) => Promise<Body | undefined>
  tail: () => string
}

async function withDaemon(install: 'marketplace' | 'clone', run: (rig: Rig) => Promise<void>): Promise<void> {
  const answers: Array<{ path: string; body: Body }> = []
  const readings: Body[] = []
  let connected = false
  const http = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://backend').pathname.replace(/^\/api\/v1\//, '')
      let body: Body = {}
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Body
      } catch {}
      if (path.startsWith('integrations/update-rpc/')) answers.push({ path, body })
      if (body && typeof body.updateReadiness === 'object' && body.updateReadiness) readings.push(body.updateReadiness as Body)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (req.method === 'GET' && path === 'peers/inbox') return res.end(JSON.stringify({ chats: [] }))
      if (req.method === 'GET' && path === 'meetings') return res.end('[]')
      res.end('{}')
    })
  })
  const io = new SocketServer(http)
  io.on('connection', () => {
    connected = true
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  const backendUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}/api/v1`

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'auto-update-owner-e2e-')))
  const home = join(root, 'home')
  const config = join(home, '.claude')
  const folder = join(root, 'agent')
  const bin = join(root, 'bin')
  const pluginRoot = install === 'marketplace' ? join(config, 'plugins', 'cache', 'hoai', 'hoai', '9.9.9') : join(root, 'plugin')
  for (const dir of [pluginRoot, folder, bin, join(home, '.bgos-agent')]) mkdirSync(dir, { recursive: true })
  for (const entry of ['server.ts', 'lib', 'bin', 'package.json', 'tsconfig.json', '.claude-plugin']) {
    cpSync(join(ROOT, entry), join(pluginRoot, entry), { recursive: true })
  }
  symlinkSync(join(ROOT, 'node_modules'), join(pluginRoot, 'node_modules'))
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexit 1\n')
  chmodSync(join(bin, 'claude'), 0o755)
  writeFileSync(
    join(home, '.bgos-agent', `credentials-${ASSISTANT_ID}.json`),
    JSON.stringify({ backendUrl, pairingToken: 'TESTTOKEN', pairingId: 144, userId: 'u1', assistantId: ASSISTANT_ID, homeDir: folder, homeSource: 'pairing' }),
  )
  writeFileSync(join(folder, '.bgos-agent-id'), `${ASSISTANT_ID}\n`)

  const stderr: string[] = []
  const transport = new StdioClientTransport({
    command: BUN,
    args: [join(pluginRoot, 'server.ts')],
    cwd: folder,
    env: {
      PATH: [bin, dirname(BUN), dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
      HOME: home,
      CLAUDE_CONFIG_DIR: config,
      BGOS_LAUNCH_CWD: folder,
      HOAI_BROWSER_HOST: 'off',
      BGOS_BOOT_HELLO: 'off',
      BGOS_AUTO_UPDATE: 'off',
    },
    stderr: 'pipe',
  })
  let partial = ''
  transport.stderr?.on('data', (chunk: Buffer | string) => {
    const lines = (partial + String(chunk)).split('\n')
    partial = lines.pop() ?? ''
    for (const line of lines) if (line) stderr.push(line)
  })
  const client = new Client({ name: 'claude-code-stand-in', version: '0.0.0' }, { capabilities: {} })
  const tail = () => `\nanswers: ${JSON.stringify(answers)}\nreadings: ${JSON.stringify(readings.slice(-2))}\nstderr tail:\n${stderr.slice(-15).join('\n')}`
  try {
    await client.connect(transport)
    await client.listTools()
    await waitQuietly(() => connected && stderr.some((l) => l.includes('startup complete: polling armed')), 60_000)
    assert.ok(connected, `the daemon never joined the socket${tail()}`)
    await sleep(300)
    await run({
      tail,
      press: async (rpcId, op) => {
        const path = `integrations/update-rpc/${rpcId}/auto-update`
        io.emit('update_rpc', { rpcId, op })
        await waitQuietly(() => answers.some((a) => a.path === path), 10_000)
        return answers.find((a) => a.path === path)?.body
      },
      readiness: async (want) => {
        await waitQuietly(() => readings.length > 0 && want(readings.at(-1)!), 10_000)
        return readings.at(-1)
      },
    })
  } finally {
    await client.close().catch(() => {})
    await new Promise<void>((resolve) => io.close(() => resolve()))
    rmSync(root, { recursive: true, force: true })
  }
}

const picked = (r: Body | undefined) =>
  r && { autoUpdateEnabled: r.autoUpdateEnabled, ownerSwitch: r.ownerSwitch, ownerAutoUpdate: r.ownerAutoUpdate }

test('a computer with its own off reports it until the owner presses On, and then updates run', { skip: SKIP, timeout: 120_000 }, async () => {
  await withDaemon('marketplace', async (rig) => {
    const before = await rig.readiness(() => true)
    assert.deepEqual(picked(before), { autoUpdateEnabled: false, ownerSwitch: true, ownerAutoUpdate: true }, rig.tail())

    assert.deepEqual(await rig.press('r-on', 'auto_update_on'), { autoUpdateEnabled: true }, rig.tail())
    const on = await rig.readiness((r) => r.autoUpdateEnabled === true)
    assert.deepEqual(picked(on), { autoUpdateEnabled: true, ownerSwitch: true, ownerAutoUpdate: true }, rig.tail())

    // Off from the app stops what runs by itself; Update now keeps working.
    assert.deepEqual(await rig.press('r-off', 'auto_update_off'), { autoUpdateEnabled: false }, rig.tail())
    const off = await rig.readiness((r) => r.ownerAutoUpdate === false)
    assert.deepEqual(picked(off), { autoUpdateEnabled: true, ownerSwitch: true, ownerAutoUpdate: false }, rig.tail())
  })
})

test('a clone with its own off says so and changes nothing: no crash rollback runs there', { skip: SKIP, timeout: 120_000 }, async () => {
  await withDaemon('clone', async (rig) => {
    assert.deepEqual(await rig.press('r-on', 'auto_update_on'), { autoUpdateEnabled: false, refused: 'env_off' }, rig.tail())
    const after = await rig.readiness(() => true)
    assert.deepEqual(picked(after), { autoUpdateEnabled: false, ownerSwitch: true, ownerAutoUpdate: true }, rig.tail())
  })
})
