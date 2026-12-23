/**
 * THE LIVE WORK LINE, DRIVEN THROUGH THE REAL DAEMON.
 *
 * test/work-notes.test.ts drives the narrator and the rail with a fake clock.
 * What it cannot see is what server.ts hands them: a person's line in a
 * meeting reaches the socket site as a plain user message, and a person's
 * message in a group is a person's message too. This file runs the real daemon
 * (a copy of server.ts under bun), a stand in backend (http and socket.io) and
 * the real hook forwarder (bin/hoai-hook.mjs), and records every work note POST.
 *
 * It also runs what a unit test can only claim: a prompt the agent started
 * itself with the words of a message that never got a prompt, and an ask
 * stopped with Escape, which only the transcript tells the daemon.
 *
 * One daemon, one turn after another, each running `npm test` from its first
 * second. The silent ones come first and the person's own ask comes last, so a
 * rail that died on the way cannot pass as silence.
 *
 * Run with: npx tsx --test test/work-notes.daemon.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AddressInfo } from 'node:net'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Server as SocketServer } from 'socket.io'

import { WORK_NOTE_FIRST_NOTE_MS } from '../lib/work-notes.ts'

const ROOT = join(import.meta.dirname, '..')
const BUN = spawnSync('bun', ['-e', 'process.stdout.write(process.execPath)'], { encoding: 'utf8' }).stdout ?? ''
const SKIP = process.platform === 'win32' ? 'posix only' : BUN ? false : 'needs bun'

const ASSISTANT_ID = 42
const OWNER = 'user_owner1'
const MEMBER = 'user_member2'
const SESSION = '11111111-2222-4333-8444-555555555555'
/** The agent's own chat with its owner. */
const MAIN = 501
/** A chat shared by several people (the inbox lists it as a group). */
const SHARED = 502
/** A group the agent holds a seat in (a channel is read from the same seat list, the same way). */
const ROOM = 503
/** A meeting the agent is in. */
const MEETING = 505

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(check: () => boolean, what: () => string, ms = 25_000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what()}`)
    await sleep(25)
  }
}

interface Note {
  chatId: number
  body: Record<string, unknown>
}

async function startBackend() {
  const notes: Note[] = []
  let nextId = 900_000
  async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    } catch {
      return {}
    }
  }
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://backend').pathname.replace(/^\/api\/v1\//, '')
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const note = /^assistants\/42\/chats\/(\d+)\/work-note$/.exec(path)
    if (req.method === 'POST' && note) {
      const body = await readBody(req)
      notes.push({ chatId: Number(note[1]), body })
      return json(body.text === '' ? { posted: false, reason: 'cleared', level: 'quiet' } : { posted: true, level: 'quiet' })
    }
    if (req.method === 'POST' && path === 'send-message') {
      const body = await readBody(req)
      nextId += 1
      return json({ message: { id: nextId, chatId: body.chatId, sender: 'assistant' } })
    }
    req.resume()
    if (req.method === 'GET' && path === 'peers/inbox') {
      return json({
        chats: [
          { id: MAIN, assistantId: ASSISTANT_ID, kind: 'main', userId: OWNER },
          { id: SHARED, assistantId: ASSISTANT_ID, kind: 'group', userId: OWNER },
          { id: MEETING, assistantId: ASSISTANT_ID, kind: 'meeting', userId: OWNER },
        ],
      })
    }
    if (req.method === 'GET' && path === 'peers/seats') {
      return json({ chats: [{ id: ROOM, kind: 'room' }] })
    }
    if (req.method === 'GET' && path === 'meetings') {
      return json([{ id: 77, chatId: MEETING, status: 'open', title: 'Plan', participants: [], speakerPolicy: 'parallel' }])
    }
    if (req.method === 'GET' && /^chats\/\d+\/messages$/.test(path)) return json({ messages: [] })
    return json({})
  }
  const http = createServer((req, res) => {
    void handle(req, res)
  })
  const io = new SocketServer(http)
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/api/v1`,
    notes,
    connected: () => io.of('/').sockets.size,
    push: (payload: Record<string, unknown>) => {
      io.emit('inbound_message', { assistantId: ASSISTANT_ID, files: [], messageType: 'standard', ...payload })
    },
    close: () => new Promise<void>((resolve) => io.close(() => resolve())),
  }
}

interface Card {
  content: string
  meta: Record<string, string>
}

test('a real daemon posts a work note for the person\'s own ask and for nothing else', { skip: SKIP, timeout: 180_000 }, async () => {
  const backend = await startBackend()
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'work-notes-')))
  const pluginRoot = join(root, 'plugin')
  const home = join(root, 'home')
  const folder = join(root, 'agent')
  for (const dir of [pluginRoot, folder, join(home, '.bgos-agent')]) mkdirSync(dir, { recursive: true })
  for (const entry of ['server.ts', 'lib', 'bin', 'package.json', 'tsconfig.json', '.claude-plugin']) {
    cpSync(join(ROOT, entry), join(pluginRoot, entry), { recursive: true })
  }
  symlinkSync(join(ROOT, 'node_modules'), join(pluginRoot, 'node_modules'))
  writeFileSync(
    join(home, '.bgos-agent', `credentials-${ASSISTANT_ID}.json`),
    JSON.stringify({ backendUrl: backend.url, pairingToken: 'TESTTOKEN', pairingId: 420, userId: OWNER, assistantId: ASSISTANT_ID, homeDir: folder, homeSource: 'pairing' }),
  )
  writeFileSync(join(folder, '.bgos-agent-id'), `${ASSISTANT_ID}\n`)
  // An earlier life: not a first install, so the first run gate is off.
  const cursors = join(home, '.bgos-plugin-state', String(ASSISTANT_ID), 'chat-cursors.json')
  mkdirSync(dirname(cursors), { recursive: true })
  writeFileSync(cursors, JSON.stringify({ v: 1, cursors: { [MAIN]: 0 } }))

  const env = {
    PATH: [dirname(BUN), dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    HOME: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    BGOS_LAUNCH_CWD: folder,
    HOAI_BROWSER_HOST: 'off',
    BGOS_BOOT_HELLO: 'off',
    BGOS_AUTO_UPDATE: 'disabled',
  }
  const stderr: string[] = []
  const cards: Card[] = []
  const transport = new StdioClientTransport({ command: BUN, args: [join(pluginRoot, 'server.ts')], cwd: folder, env, stderr: 'pipe' })
  transport.stderr?.on('data', (chunk: Buffer | string) => stderr.push(...String(chunk).split('\n').filter(Boolean)))
  const client = new Client({ name: 'claude-code-stand-in', version: '0.0.0' }, { capabilities: {} })
  client.fallbackNotificationHandler = async (n) => {
    if (n.method === 'notifications/claude/channel') cards.push(n.params as unknown as Card)
  }
  const tail = () => `daemon stderr tail:\n${stderr.slice(-25).join('\n')}`

  // Claude Code names the project's folder after its path; any other folder is another agent's session.
  const transcript = join(home, '.claude', 'projects', folder.replace(/[^A-Za-z0-9]/g, '-'), `${SESSION}.jsonl`)
  /** One hook event through the real forwarder, exactly as Claude Code runs it. */
  const hook = (event: string, extra: Record<string, unknown> = {}) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [join(pluginRoot, 'bin', 'hoai-hook.mjs')], { cwd: folder, env, stdio: ['pipe', 'ignore', 'ignore'] })
      child.once('error', reject)
      child.once('exit', () => resolve())
      child.stdin.end(JSON.stringify({
        session_id: SESSION, transcript_path: transcript, cwd: folder,
        hook_event_name: event, permission_mode: 'default', ...extra,
      }))
    })
  const promptOf = (card: Card) =>
    `<channel source="plugin:hoai:bgos" ${Object.entries(card.meta).map(([k, v]) => `${k}="${v}"`).join(' ')}>\n${card.content}\n</channel>`

  /** One turn: `npm test` from its first second, still running when the first note may go out, then Stop. */
  const turn = async (prompt: string, midTurn: () => Promise<unknown> = async () => {}, stops = true) => {
    const from = backend.notes.length
    await hook('UserPromptSubmit', { prompt })
    await hook('PreToolUse', { tool_name: 'Bash', tool_use_id: `t${from}-${Date.now()}`, tool_input: { command: 'npm test -- --token=sk-live-abc123' } })
    await midTurn()
    await sleep(WORK_NOTE_FIRST_NOTE_MS + 1_500)
    const during = backend.notes.slice(from)
    if (stops) await hook('Stop')
    return { during, from }
  }
  /** Escape: Claude Code writes this record into the session's transcript and runs no Stop hook. */
  const pressEscape = async () => {
    mkdirSync(dirname(transcript), { recursive: true })
    writeFileSync(transcript, `${JSON.stringify({
      type: 'user', isSidechain: false, sessionId: SESSION, timestamp: new Date().toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] },
    })}\n`)
  }
  /** Push one message and wait for the agent's card. */
  const pushed = async (messageId: number, payload: Record<string, unknown>): Promise<Card> => {
    backend.push({ messageId, ...payload })
    const card = () => cards.find((c) => c.meta.message_id === String(messageId))
    await waitFor(() => card() !== undefined, () => `the card of message ${messageId}; ${tail()}`)
    return card()!
  }
  /** Push one message, wait for the agent's card, and run its turn. */
  const delivered = async (messageId: number, payload: Record<string, unknown>) => turn(promptOf(await pushed(messageId, payload)))

  try {
    await client.connect(transport)
    await client.listTools()
    await waitFor(() => stderr.some((l) => l.includes('startup complete: polling armed')), () => `the daemon to arm; ${tail()}`, 40_000)
    await waitFor(() => backend.connected() > 0, () => `the daemon socket; ${tail()}`)

    const person = (chatId: number, text: string) => ({ chatId, userId: MEMBER, senderUserId: MEMBER, senderType: 'user', text })
    // Every request counts, an empty one too: a group's chat is not even asked for the owner's level.
    const spoke: string[] = []
    let reported = 0
    const silent = async (what: string, run: Promise<unknown>) => {
      await run
      for (const note of backend.notes.slice(reported)) spoke.push(`by the end of ${what}: ${JSON.stringify(note)}`)
      reported = backend.notes.length
    }
    await silent('a person in a group', delivered(7001, { ...person(ROOM, '@agent please run the tests in the group'), chatKind: 'room', groupContext: { chatKind: 'room' } }))
    await silent('a person in a shared chat', delivered(7003, person(SHARED, '@agent please run the tests in the shared chat')))
    await silent('a person in a meeting', delivered(7004, {
      ...person(MEETING, 'Please run the tests for the meeting'), userId: OWNER, senderUserId: OWNER,
      meetingContext: { meetingId: 77, yourTurn: true, senderType: 'user', senderName: 'You', participants: [] },
    }))
    await silent('a scheduled wake', delivered(7005, { chatId: MAIN, userId: OWNER, senderType: 'system', messageType: 'event', text: 'Nightly wake: run the tests again', eventMeta: { source: 'scheduler', title: 'Nightly' } }))
    // A machine's event stored under the owner's name (a dispatch, a watcher push): nobody typed it.
    await silent('a machine event under a person\'s name', delivered(7006, { chatId: MAIN, userId: OWNER, senderUserId: OWNER, senderType: 'user', messageType: 'event', text: 'Watcher push: the build broke, run the tests', eventMeta: { source: 'watcher', title: 'Build' } }))
    // The owner writes while a turn is running, and Claude Code puts the card into that turn with no prompt of its own:
    // the message is delivered and never used. The next prompt is the agent's own and carries the same words.
    const own = (text: string) => ({ chatId: MAIN, userId: OWNER, senderUserId: OWNER, senderType: 'user', text })
    await silent('a prompt the agent started itself', turn('Check the build every hour and run the tests', () => pushed(7007, own('looks good'))))
    await silent('a helper\'s task notification with the words of a message written mid turn', turn(
      '<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n<result>The nightly sweep looks good</result>\n</task-notification>',
      () => pushed(7008, own('Check the deploy every five minutes')),
    ))
    await silent('a cron wake with the words of a message written mid turn', turn('Check the deploy every five minutes'))
    // The owner's own ask, stopped with Escape in its first seconds. The ask after it is narrated (below), so the old
    // record in the transcript stops nothing else.
    const stopped = await pushed(7009, own('Please run the tests on the billing page'))
    await silent('an ask the owner stopped with Escape', turn(promptOf(stopped), pressEscape, false))
    assert.deepEqual(spoke, [], 'work nobody asked for in the agent\'s own chat was narrated')

    // Positive control, in the same daemon: the person's own ask in the agent's own chat.
    // Its Stop waits for the note itself, not for a clock: a busy computer can hand the hooks over seconds late.
    const askCard = await pushed(7010, own('Please run the tests on the invoice export'))
    const asked = await turn(promptOf(askCard), () =>
      waitFor(() => backend.notes.slice(reported).some((n) => n.body.text !== ''), () => `the note of the person's own ask; ${tail()}`))
    const words = asked.during.filter((n) => n.body.text !== '')
    assert.deepEqual(words.map((n) => [n.chatId, n.body.text]), [[MAIN, 'Running the tests.']], `the ask was not narrated; ${tail()}`)
    // The turn end clears it, under the same turn id.
    const last = () => backend.notes.at(-1)!
    await waitFor(() => last().body.text === '' && last().body.turnId === words[0]!.body.turnId, () => `the clear at the turn end; ${JSON.stringify(backend.notes)}`)
    // Nothing but the sentence and the turn id ever left the machine.
    for (const note of backend.notes) assert.deepEqual(Object.keys(note.body).sort(), ['text', 'turnId'])
    assert.doesNotMatch(JSON.stringify(backend.notes), /sk-live|npm|token|invoice/i)
  } finally {
    await client.close().catch(() => {})
    await backend.close()
    rmSync(root, { recursive: true, force: true })
  }
})
