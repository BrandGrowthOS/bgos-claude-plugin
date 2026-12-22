/**
 * A SCHEDULED FIRE THAT ALREADY RAN COSTS NO TURN AFTER A RESTART (0.92.78).
 *
 * Alex's report (feedback 6d1dfdb9, 2026-12-22): the agent Athena sat for 3 h
 * 27 min on "running prompt hooks" behind a long run of "[replayed: this
 * scheduled fire was already handled at ...]" cards.
 *
 * THE CAUSE. The server writes each fire once and never sends it again, acked
 * or not. The plugin asked for them itself: restart recovery
 * (lib/poll-core.ts selectRestartRecoveryIds) takes an agent row for a reply
 * only when a PERSON's row is right above it, so the agent's own answer to a
 * scheduled wake never counted, and every restart handed the newest 10
 * answered wakes of every chat back as 10 full prompts. They also filled the
 * cap of 10, so an owner's question below them never came back at all.
 *
 * Everything runs against the REAL daemon (a copy of server.ts under bun), a
 * stand in BGOS backend and a stand in for Claude Code that collects the
 * channel cards. One card is one prompt with every prompt hook.
 *
 * Run with: npx tsx --test test/replayed-fires.daemon.test.ts
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AddressInfo } from 'node:net'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Server as SocketServer } from 'socket.io'

const ROOT = join(import.meta.dirname, '..')
const BUN = spawnSync('bun', ['-e', 'process.stdout.write(process.execPath)'], { encoding: 'utf8' }).stdout ?? ''
const SKIP = process.platform === 'win32' ? 'posix only' : BUN ? false : 'needs bun'
const OPTS = { skip: SKIP, timeout: 150_000 }

const ASSISTANT_ID = 42
const OWNER = 'user_owner1'
const MAIN = 501
const MINUTE = 60_000

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(check: () => boolean, what: string, ms = 60_000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
    await sleep(25)
  }
}

type Row = Record<string, unknown> & { id: number }

const ago = (minutes: number) => Date.now() - minutes * MINUTE
function ownerRow(id: number, minutes: number): Row {
  return { id, chatId: MAIN, sender: 'user', text: `owner ${id}`, senderUserId: OWNER, senderAssistantId: null, messageType: 'standard', sentDate: new Date(ago(minutes)).toISOString() }
}
/** This agent's own answer, as the backend stores it. */
function replyRow(id: number, minutes: number): Row {
  return { id, chatId: MAIN, sender: 'assistant', text: `answer ${id}`, senderAssistantId: ASSISTANT_ID, messageType: 'standard', sentDate: new Date(ago(minutes)).toISOString() }
}
const fireIdOf = (task: number, minutes: number) => `scheduled-wake:${task}:${new Date(Math.floor(ago(minutes) / MINUTE) * MINUTE).toISOString()}`
/** A native wake, as the backend's fireWake writes it. */
function wakeRow(id: number, task: number, minutes: number): Row & { fireId: string } {
  const fireId = fireIdOf(task, minutes)
  return {
    id, chatId: MAIN, sender: 'system', text: `Routine ${task}`, senderUserId: null, senderAssistantId: null, messageType: 'event',
    sentDate: new Date(ago(minutes)).toISOString(), fireId,
    eventMeta: { source: 'scheduler', title: `Routine ${task}`, payload: { scheduledTaskId: task, fireId, actingUserId: OWNER } },
  }
}

interface World { cards: Array<{ messageId: number; content: string }>; stderr: string[]; end: () => Promise<void> }

/** Boot the daemon over `rows`, every one of them handed to the session before it (the cursor is at the newest). */
async function bootOver(rows: Row[], ledger: Record<string, unknown>): Promise<World> {
  const http = createServer((req, res) => {
    req.resume()
    const url = new URL(req.url ?? '/', 'http://backend')
    const path = url.pathname.replace(/^\/api\/v1\//, '')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    if (path === 'peers/inbox') return void res.end(JSON.stringify({ chats: [{ id: MAIN, assistantId: ASSISTANT_ID, kind: 'main', userId: OWNER }] }))
    if (path === 'meetings') return void res.end('[]')
    if (path === `chats/${MAIN}/messages`) {
      const page = rows.filter((r) => r.id > Number(url.searchParams.get('afterId') ?? 0)).slice(-50)
      return void res.end(JSON.stringify({ messages: page.map(({ fireId: _fireId, ...message }) => ({ message, messageFiles: [], messageOptions: [] })) }))
    }
    res.end('{}')
  })
  const io = new SocketServer(http)
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  const backendUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}/api/v1`

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'replayed-fires-')))
  const pluginRoot = join(root, 'plugin')
  const home = join(root, 'home')
  const folder = join(root, 'agent')
  const state = join(home, '.bgos-plugin-state', String(ASSISTANT_ID))
  for (const dir of [pluginRoot, folder, state, join(home, '.bgos-agent')]) mkdirSync(dir, { recursive: true })
  for (const entry of ['server.ts', 'lib', 'bin', 'package.json', 'tsconfig.json', '.claude-plugin']) {
    cpSync(join(ROOT, entry), join(pluginRoot, entry), { recursive: true })
  }
  symlinkSync(join(ROOT, 'node_modules'), join(pluginRoot, 'node_modules'))
  writeFileSync(
    join(home, '.bgos-agent', `credentials-${ASSISTANT_ID}.json`),
    JSON.stringify({ backendUrl, pairingToken: 'TESTTOKEN', pairingId: 420, userId: OWNER, assistantId: ASSISTANT_ID, homeDir: folder, homeSource: 'pairing' }),
  )
  writeFileSync(join(folder, '.bgos-agent-id'), `${ASSISTANT_ID}\n`)
  writeFileSync(join(state, 'chat-cursors.json'), JSON.stringify({ v: 1, cursors: { [MAIN]: rows.at(-1)!.id } }))
  writeFileSync(join(state, 'private-fires.json'), JSON.stringify(ledger))

  const cards: World['cards'] = []
  const stderr: string[] = []
  const transport = new StdioClientTransport({
    command: BUN,
    args: [join(pluginRoot, 'server.ts')],
    cwd: folder,
    env: {
      PATH: [dirname(BUN), dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
      HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), BGOS_LAUNCH_CWD: folder,
      HOAI_BROWSER_HOST: 'off', BGOS_BOOT_HELLO: 'off', BGOS_AUTO_UPDATE: 'disabled',
    },
    stderr: 'pipe',
  })
  let partial = ''
  transport.stderr?.on('data', (chunk: Buffer | string) => {
    const lines = (partial + String(chunk)).split('\n')
    partial = lines.pop() ?? ''
    stderr.push(...lines.filter(Boolean))
  })
  const client = new Client({ name: 'claude-code-stand-in', version: '0.0.0' }, { capabilities: {} })
  client.fallbackNotificationHandler = async (n) => {
    if (n.method !== 'notifications/claude/channel') return
    const params = (n.params ?? {}) as { meta?: Record<string, string>; content?: unknown }
    cards.push({ messageId: Number(params.meta?.message_id), content: String(params.content ?? '') })
  }
  const end = async () => {
    await client.close().catch(() => {})
    await new Promise<void>((resolve) => io.close(() => resolve()))
    rmSync(root, { recursive: true, force: true })
  }
  try {
    await client.connect(transport)
    await client.listTools()
    await waitFor(() => stderr.some((l) => l.includes('startup complete: polling armed')), 'the daemon to arm')
    // The boot reads are done by now; anything they hand over, or a second copy of it, arrives well within this.
    await sleep(3_000)
  } catch (err) {
    await end()
    throw new Error(`${String(err)}; daemon stderr tail:\n${stderr.slice(-20).join('\n')}`)
  }
  return { cards, stderr, end }
}

const ids = (w: World) => w.cards.map((c) => c.messageId)

describe('a scheduled fire that already ran is not handed back after a restart', { concurrency: true }, () => {
  test('Athena: 12 answered fires on a record an older plugin wrote cost no prompt, and the question under them comes back', OPTS, async () => {
    // A question nobody answered, then 12 routines that each ran and answered. 24 rows, all below the cursor.
    const rows: Row[] = [ownerRow(100, 700)]
    const fires: Record<string, number> = {}
    for (let i = 0; i < 12; i++) {
      const wake = wakeRow(101 + 2 * i, 60 + i, 600 - i * 45)
      rows.push(wake, replyRow(102 + 2 * i, 599 - i * 45))
      fires[`native:${wake.fireId}`] = ago(600 - i * 45)
    }
    const w = await bootOver(rows, { v: 1, fires, claims: {} })
    try {
      assert.deepEqual(w.cards.filter((c) => c.content.includes('[replayed:')).map((c) => c.messageId), [], 'no replayed fire reaches the agent')
      assert.deepEqual(ids(w), [100], 'the owner\'s question does')
      const line = w.stderr.filter((l) => l.includes('scheduled fire(s) of chat 501 not sent again'))
      assert.equal(line.length, 1, 'one log line for the whole burst')
    } finally {
      await w.end()
    }
  })

  test('a run that ended without a word stays over; an unfinished one comes back once per task, and says so', OPTS, async () => {
    // Task 71 ran and posted nothing (a quiet run). Task 72 was started five times on an account at its limit, so none
    // of its runs ended. Task 73 was cut off once.
    const quiet = wakeRow(101, 71, 400)
    const limited = [102, 103, 104, 105, 106].map((id, i) => wakeRow(id, 72, 300 - i * 30))
    const cut = wakeRow(107, 73, 20)
    const all = [quiet, ...limited, cut]
    const w = await bootOver([ownerRow(99, 500), replyRow(100, 499), ...all], {
      v: 1, claims: {}, overSince: ago(450),
      fires: Object.fromEntries(all.map((r) => [`native:${r.fireId}`, Date.parse(String(r.sentDate))])),
      over: { [`native:${quiet.fireId}`]: ago(399) },
    })
    try {
      assert.deepEqual(ids(w), [106, 107], 'the newest fire of task 72 and the one of task 73')
      for (const card of w.cards) {
        assert.match(card.content, /\[replayed: this scheduled fire was given to you at [^;]+ and its run may not have finished\. Check what is already done before you go on; it opens no private turn\]/)
      }
    } finally {
      await w.end()
    }
  })
})
