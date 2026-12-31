/**
 * A MEMBER'S LATE BUTTON TAP IN A GROUP OR CHANNEL REACHES THE AGENT.
 *
 * An agent posts a yes or no card in a channel it sits in. A member taps Yes
 * eleven minutes later. The backend stamps the card and pushes an
 * `inbound_click` frame, stamped for the group's lane, to the agent's daemon.
 * The daemon had no listener for that frame, and nothing else could tell it:
 *   - a posted card keeps its chat on the fast poll for ten minutes only;
 *   - a seat chat is not on the inbox, so the full sweep never reads it;
 *   - with group lanes on, the open card watch leaves such a chat alone;
 *   - the update stream is off unless BGOS_UPDATE_STREAM is "true".
 *
 * Everything runs against the REAL daemon (a copy of server.ts under bun), a
 * stand in BGOS backend (http and socket.io), a stand in for Claude Code's MCP
 * side, and a stand in `claude` that passes the threads CLI probe and records
 * each turn a group lane is given. The real `claude` is never run. The daemon's
 * clock can be moved forward (test/helpers/shifted-clock.mjs), so "eleven
 * minutes later" is what the daemon itself sees.
 *
 * Run with: npx tsx --test test/group-late-tap.e2e.test.ts
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AddressInfo } from 'node:net'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Server as SocketServer } from 'socket.io'

import { BUTTON_PROMPT_FAST_WINDOW_MS } from '../lib/poll-core.ts'
import { THREADS_HELP_FLAGS } from '../lib/threads-cli.ts'

const ROOT = join(import.meta.dirname, '..')
const CLOCK = join(import.meta.dirname, 'helpers', 'shifted-clock.mjs')
const BUN = spawnSync('bun', ['-e', 'process.stdout.write(process.execPath)'], { encoding: 'utf8' }).stdout ?? ''
const SKIP = process.platform === 'win32' ? 'group lanes are posix only' : BUN ? false : 'needs bun'
const OPTS = { skip: SKIP, timeout: 180_000 }

/** Its own number per run: the group lanes' folder is under /var/tmp, by agent id. */
const ASSISTANT_ID = 900_000_000 + process.pid
const LANE_ROOT = join('/var/tmp', `hoai-group-lanes-${process.getuid?.() ?? -1}`, String(ASSISTANT_ID))
const OWNER = 'sample-owner'
const MEMBER = 'sample-member'
const MAIN = 501
/** A channel this agent sits in and did not found: never on the inbox. */
const CHANNEL = 33600
const ELEVEN_MINUTES = 11 * 60_000

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(check: () => boolean, what: string, ms = 25_000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
    await sleep(25)
  }
}

/** Give something that may never happen the time to happen. */
async function settle(check: () => boolean, ms: number): Promise<void> {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await sleep(25)
}

interface Row {
  id: number
  chatId: number
  text: string
  options: Array<{ id: number; text: string; callbackData: string }>
  answeredAt: string | null
  humanPrincipal: boolean | null
  answerPayload: Record<string, unknown> | null
}

interface Backend {
  url: string
  rows: Row[]
  /** Every page of a chat's history the daemon read: whether it held this row answered. */
  sawAnswered: (rowId: number) => number
  readsOf: (chatId: number) => number
  connected: () => number
  /** Refuse (502) this many reads of exactly this row once it is answered. */
  failReads: Map<number, number>
  /** The card's stamp, as handleCallback writes it: the row, first answer wins. */
  stamp: (row: Row, tapperUserId: string, answeredAtMs: number) => void
  /** The live push of that tap, as the gateway sends it: flat, with the group's lane stamp in a channel. */
  pushClick: (row: Row, tapperUserId: string, over?: Record<string, unknown>) => void
  close: () => Promise<void>
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  } catch {
    return {}
  }
}

async function startBackend(): Promise<Backend> {
  const rows: Row[] = []
  const reads = new Map<number, number>()
  const answeredReads = new Map<number, number>()
  const failReads = new Map<number, number>()
  let nextId = 7000
  let nextOption = 100

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://backend')
    const path = url.pathname.replace(/^\/api\/v1\//, '')
    const json = (body: unknown) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.method === 'POST' && path === 'send-message') {
      const body = await readBody(req)
      const row: Row = {
        id: ++nextId,
        chatId: Number(body.chatId),
        text: String(body.text ?? ''),
        options: (Array.isArray(body.options) ? body.options : []).map((o: Record<string, unknown>) => ({
          id: ++nextOption,
          text: String(o.text ?? ''),
          callbackData: String(o.callbackData ?? ''),
        })),
        answeredAt: null,
        humanPrincipal: null,
        answerPayload: null,
      }
      rows.push(row)
      return json({ message: { id: row.id, chatId: row.chatId, sender: 'assistant' } })
    }
    req.resume()
    if (req.method === 'GET' && path === 'peers/inbox') {
      return json({ chats: [{ id: MAIN, assistantId: ASSISTANT_ID, kind: 'main', userId: OWNER }] })
    }
    if (req.method === 'GET' && path === 'peers/seats') return json({ chats: [{ id: CHANNEL, kind: 'channel' }] })
    if (req.method === 'GET' && path === 'meetings') return json([])
    const history = /^chats\/(\d+)\/messages$/.exec(path)
    if (req.method === 'GET' && history) {
      const chatId = Number(history[1])
      reads.set(chatId, (reads.get(chatId) ?? 0) + 1)
      const afterId = Number(url.searchParams.get('afterId') ?? 0)
      const beforeId = Number(url.searchParams.get('beforeId') ?? Infinity)
      const page = rows.filter((r) => r.chatId === chatId && r.id > afterId && r.id < beforeId)
      const exact = beforeId === afterId + 2 ? page[0] : undefined
      const failures = exact?.answeredAt ? failReads.get(exact.id) ?? 0 : 0
      if (failures > 0) {
        failReads.set(exact!.id, failures - 1)
        res.writeHead(502)
        return void res.end('{}')
      }
      for (const r of page) if (r.answeredAt) answeredReads.set(r.id, (answeredReads.get(r.id) ?? 0) + 1)
      // The history route carries no lane stamp: only the socket, the pairing poll and the stream do.
      return json({
        messages: page.map((r) => ({
          message: {
            id: r.id,
            chatId: r.chatId,
            sender: 'assistant',
            text: r.text,
            messageType: 'standard',
            senderAssistantId: ASSISTANT_ID,
            sentDate: new Date().toISOString(),
            answeredAt: r.answeredAt,
            answerPayload: r.answerPayload,
            ...(r.humanPrincipal === null ? {} : { humanPrincipal: r.humanPrincipal }),
          },
          messageFiles: [],
          messageOptions: r.options.map((o) => ({ ...o, messageId: r.id })),
        })),
      })
    }
    return json({})
  }

  const http = createServer((req, res) => {
    void handle(req, res)
  })
  const io = new SocketServer(http)
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/api/v1`,
    rows,
    sawAnswered: (rowId) => answeredReads.get(rowId) ?? 0,
    readsOf: (chatId) => reads.get(chatId) ?? 0,
    connected: () => io.of('/').sockets.size,
    failReads,
    stamp: (row, tapperUserId, answeredAtMs) => {
      const option = row.options[0]!
      row.answeredAt = new Date(answeredAtMs).toISOString()
      row.humanPrincipal = true
      row.answerPayload = { optionId: option.id, callbackData: option.callbackData, buttonText: option.text, skipped: false, answeredByUserId: tapperUserId }
    },
    pushClick: (row, tapperUserId, over = {}) => {
      const option = row.options[0]!
      io.emit('inbound_click', {
        assistantId: ASSISTANT_ID,
        userId: tapperUserId,
        humanPrincipal: true,
        chatId: row.chatId,
        messageId: row.id,
        optionId: option.id,
        callbackData: option.callbackData,
        buttonText: option.text,
        answeredAt: row.answeredAt,
        ...(row.chatId === CHANNEL
          ? {
              lane: `group:${CHANNEL}`,
              groupThread: { chatId: CHANNEL, title: 'Sample channel', level: 'talk', idlePauseMinutes: 30, note: null, summary: null, sessionId: null, state: 'new', frame: null },
            }
          : {}),
        ...over,
      })
    },
    close: () => new Promise<void>((resolve) => {
      io.close(() => resolve())
      http.closeAllConnections()
    }),
  }
}

/** A turn the stand in `claude` was given: the folder it ran in (a group lane's is its chat id) and the text. */
interface Turn {
  folder: string
  text: string
}

interface World {
  backend: Backend
  turns: () => Turn[]
  /** The channel events handed to the main session. */
  cards: Array<{ content: string; meta: Record<string, string> }>
  log: string[]
  moveClock: (ms: number) => Promise<void>
  daemonNow: () => number
  /** Post a card with the real reply tool; answers its stored row. */
  postCard: (chatId: number, question: string) => Promise<Row>
}

function standInClaude(turnsPath: string): string {
  return [
    `#!${process.execPath}`,
    "const fs = require('node:fs'), path = require('node:path')",
    'const args = process.argv.slice(2)',
    'const said = (text, code) => { process.stdout.write(text + "\\n"); process.exitCode = code }',
    "if (args.includes('--input-format')) {",
    "  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {",
    '    const text = JSON.parse(line).message.content.map((c) => c.text).join("")',
    `    fs.appendFileSync(${JSON.stringify(turnsPath)}, JSON.stringify({ folder: path.basename(process.cwd()), text }) + "\\n")`,
    '    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "On it." }) + "\\n")',
    '  })',
    "} else if (args[0] === '--version') said('2.1.319 (Claude Code)', 0)",
    `else if (args[0] === '--help') said(${JSON.stringify(THREADS_HELP_FLAGS.map((flag) => `  ${flag} <value>  a flag`).join('\n'))}, 0)`,
    "else if (args[0] === '--permission-mode') said('error: Allowed choices are acceptEdits, dontAsk.', 1)",
    "else if (args[0] === '--max-turns') said(\"error: option '--max-turns <turns>' argument missing\", 1)",
    "else if (args[0] === 'auth') said('{\"loggedIn\": true, \"authMethod\": \"claude.ai\"}', 0)",
    'else process.exitCode = 2',
    '',
  ].join('\n')
}

async function withWorld(run: (w: World) => Promise<void>): Promise<void> {
  const backend = await startBackend()
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'group-late-tap-')))
  let client: Client | null = null
  try {
    const pluginRoot = join(root, 'plugin')
    const home = join(root, 'home')
    const folder = join(root, 'agent')
    const binDir = join(root, 'bin')
    for (const dir of [pluginRoot, folder, binDir, join(home, '.bgos-agent')]) mkdirSync(dir, { recursive: true })
    for (const entry of ['server.ts', 'lib', 'bin', 'hooks', 'package.json', 'tsconfig.json', '.claude-plugin']) {
      cpSync(join(ROOT, entry), join(pluginRoot, entry), { recursive: true })
    }
    symlinkSync(join(ROOT, 'node_modules'), join(pluginRoot, 'node_modules'))
    writeFileSync(
      join(home, '.bgos-agent', `credentials-${ASSISTANT_ID}.json`),
      JSON.stringify({ backendUrl: backend.url, pairingToken: 'TESTTOKEN', pairingId: 420, userId: OWNER, assistantId: ASSISTANT_ID, homeDir: folder, homeSource: 'pairing' }),
    )
    writeFileSync(join(folder, '.bgos-agent-id'), `${ASSISTANT_ID}\n`)
    // Not a first install: the daemon has read chats before.
    const cursorPath = join(home, '.bgos-plugin-state', String(ASSISTANT_ID), 'chat-cursors.json')
    mkdirSync(dirname(cursorPath), { recursive: true })
    writeFileSync(cursorPath, JSON.stringify({ v: 1, cursors: { [MAIN]: 102 } }))
    const turnsPath = join(root, 'turns.jsonl')
    const claude = join(binDir, 'claude')
    writeFileSync(claude, standInClaude(turnsPath))
    chmodSync(claude, 0o755)
    const clockPath = join(root, 'clock-offset')
    writeFileSync(clockPath, '0')

    const log: string[] = []
    const cards: World['cards'] = []
    const transport = new StdioClientTransport({
      command: BUN,
      args: ['--preload', CLOCK, join(pluginRoot, 'server.ts')],
      cwd: folder,
      env: {
        PATH: [binDir, dirname(BUN), dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
        CLAUDE_CODE_EXECPATH: claude,
        HOME: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        BGOS_LAUNCH_CWD: folder,
        HOAI_BROWSER_HOST: 'off',
        BGOS_BOOT_HELLO: 'off',
        BGOS_AUTO_UPDATE: 'disabled',
        TMPDIR: root,
        TEST_CLOCK_OFFSET_FILE: clockPath,
      },
      stderr: 'pipe',
    })
    let partial = ''
    transport.stderr?.on('data', (chunk: Buffer | string) => {
      const lines = (partial + String(chunk)).split('\n')
      partial = lines.pop() ?? ''
      for (const line of lines) if (line) log.push(line)
    })
    client = new Client({ name: 'claude-code-stand-in', version: '0.0.0' }, { capabilities: {} })
    client.fallbackNotificationHandler = async (n) => {
      if (n.method !== 'notifications/claude/channel') return
      const params = (n.params ?? {}) as { meta?: Record<string, string>; content?: unknown }
      cards.push({ content: String(params.content ?? ''), meta: params.meta ?? {} })
    }
    let offset = 0
    const w: World = {
      backend,
      cards,
      log,
      turns: () => (existsSync(turnsPath) ? readFileSync(turnsPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Turn) : []),
      moveClock: async (ms) => {
        offset += ms
        writeFileSync(clockPath, String(offset))
        // The daemon rereads the offset every 25 ms, and its scheduler ticks every 2 s.
        await sleep(2_500)
      },
      daemonNow: () => Date.now() + offset,
      postCard: async (chatId, question) => {
        const result = await client!.callTool({
          name: 'reply',
          arguments: { chat_id: String(chatId), text: question, buttons: [{ label: 'Yes', value: 'yes' }, { label: 'No', value: 'no' }] },
        })
        assert.notEqual(result.isError, true, `the card was sent: ${JSON.stringify(result.content)}`)
        const row = backend.rows.find((r) => r.text === question)
        assert.ok(row, 'the backend stored the card')
        assert.equal(row.chatId, chatId)
        assert.equal(row.options.length, 2, 'the card has its two buttons')
        return row
      },
    }
    try {
      await client.connect(transport)
      await client.listTools()
      await waitFor(() => log.some((l) => l.includes('startup complete: polling armed')), 'the daemon to arm', 60_000)
      await waitFor(() => log.some((l) => l.includes('declaring message_threads')), 'group lanes to be on')
      await waitFor(() => backend.connected() > 0, 'the socket')
      await run(w)
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err))
      e.message += `\ndaemon log tail:\n${log.slice(-15).join('\n').replaceAll(root, 'ROOT')}\nturns: ${JSON.stringify(w.turns())}`
      throw e
    }
  } finally {
    await client?.close().catch(() => {})
    await backend.close()
    rmSync(root, { recursive: true, force: true })
    rmSync(LANE_ROOT, { recursive: true, force: true })
  }
}

/** The button taps the channel's lane was told of, whichever card they were on. */
const laneTaps = (w: World): Turn[] => w.turns().filter((t) => t.folder === String(CHANNEL) && t.text.includes('[Button tap in this group]'))

/** Every time the agent was told of this tap: the turns of the channel's lane, and the main session's cards. */
function heardIn(w: World, row: Row): { lane: Turn[]; main: World['cards'] } {
  return {
    lane: laneTaps(w).filter((t) => t.text.includes(`message_id=${row.id}`)),
    main: w.cards.filter((c) => c.meta.message_id === String(row.id) || c.content.includes(`message_id=${row.id}`)),
  }
}

/** A button card in a chat that this daemon's reply tool did not post (the agent's own API call, an earlier run). */
function foreignCard(w: World, id: number, text: string, chatId = MAIN): Row {
  const row: Row = {
    id, chatId, text,
    options: [{ id: id * 10, text: 'Yes', callbackData: 'u:yes' }, { id: id * 10 + 1, text: 'No', callbackData: 'u:no' }],
    answeredAt: null, humanPrincipal: null, answerPayload: null,
  }
  w.backend.rows.push(row)
  return row
}

describe('two open cards in one channel: the lane is told which one a member pressed', { concurrency: 1 }, () => {
  for (const late of [false, true]) {
    test(`${late ? 'eleven minutes after' : 'inside the ten minutes'}: each tap once, with its own question and message id, the main session never`, OPTS, async () => {
      await withWorld(async (w) => {
        const room = await w.postCard(CHANNEL, 'Shall I book the room?')
        const order = await w.postCard(CHANNEL, 'Shall I cancel the order?')
        await waitFor(() => w.backend.readsOf(CHANNEL) >= 3, 'the fast poll of the channel')
        if (late) {
          await w.moveClock(ELEVEN_MINUTES)
          await waitFor(() => w.backend.connected() > 0, 'the socket after the clock moved')
        }
        for (const [row, question, other] of [[room, 'Shall I book the room?', 'cancel the order'], [order, 'Shall I cancel the order?', 'book the room']] as const) {
          w.backend.stamp(row, MEMBER, w.daemonNow())
          w.backend.pushClick(row, MEMBER)
          await settle(() => heardIn(w, row).lane.length > 0, 10_000)
          const heard = heardIn(w, row)
          assert.deepEqual([heard.lane.length, heard.main.length], [1, 0], `${question} the lane once, the main session never`)
          const said = heard.lane[0]!.text.slice(heard.lane[0]!.text.indexOf('[Button tap in this group]'))
          assert.match(said, /pressed .?"Yes"/)
          assert.ok(said.includes(`Original question: ${question}`), said)
          assert.ok(!said.includes(other), 'the other card is not named')
        }
        // The same frames again, and later reads of the channel that carry both answered rows.
        w.backend.pushClick(room, MEMBER)
        w.backend.pushClick(order, MEMBER)
        const seen = w.backend.sawAnswered(room.id)
        await w.postCard(CHANNEL, 'Anything else?')
        await waitFor(() => w.backend.sawAnswered(room.id) >= seen + 2, 'later polls that read the answered cards')
        await sleep(4_000)
        assert.equal(laneTaps(w).length, 2, 'two taps, two turns')
        assert.equal(w.cards.filter((c) => c.content.includes('[button_clicked]')).length, 0, 'none in the main session')
      })
    })
  }

  test('the push is lost: the poll tells the lane, once, with the question, and the main session nothing', OPTS, async () => {
    await withWorld(async (w) => {
      const room = await w.postCard(CHANNEL, 'Shall I book the room?')
      const order = await w.postCard(CHANNEL, 'Shall I cancel the order?')
      await waitFor(() => w.backend.readsOf(CHANNEL) >= 3, 'the fast poll of the channel')
      // The server runs this channel as a lane: the first tap came stamped for it.
      w.backend.stamp(room, MEMBER, w.daemonNow())
      w.backend.pushClick(room, MEMBER)
      await waitFor(() => heardIn(w, room).lane.length > 0, 'the first tap in the lane')
      w.backend.stamp(order, MEMBER, w.daemonNow())
      await settle(() => heardIn(w, order).lane.length + heardIn(w, order).main.length > 0, 20_000)
      // A frame that comes after all is no second tap.
      w.backend.pushClick(order, MEMBER)
      await sleep(3_000)
      const heard = heardIn(w, order)
      assert.deepEqual([heard.lane.length, heard.main.length], [1, 0])
      assert.match(heard.lane[0]!.text, /Original question: Shall I cancel the order\?/)
      assert.equal(laneTaps(w).length, 2)
    })
  })

  test('a card this daemon did not post is read for its question, also when the first read fails', OPTS, async () => {
    await withWorld(async (w) => {
      const row = foreignCard(w, 8101, 'Shall I invite the others?', CHANNEL)
      foreignCard(w, 8102, 'Shall I move the date?', CHANNEL)
      w.backend.failReads.set(row.id, 1)
      w.backend.stamp(row, MEMBER, w.daemonNow())
      w.backend.pushClick(row, MEMBER)
      w.backend.pushClick(row, MEMBER)
      await settle(() => laneTaps(w).length > 0, 10_000)
      await sleep(2_500)
      const heard = heardIn(w, row)
      assert.deepEqual([laneTaps(w).length, heard.lane.length, heard.main.length], [1, 1, 0])
      assert.match(heard.lane[0]!.text, /Original question: Shall I invite the others\?/)
      assert.equal(w.backend.failReads.get(row.id), 0, 'the first read was refused')
    })
  })

  test('a server that runs no lane for the channel sends the tap unstamped: the main session is told once, with the question', OPTS, async () => {
    await withWorld(async (w) => {
      const row = await w.postCard(CHANNEL, 'Shall I book the room?')
      await waitFor(() => w.backend.readsOf(CHANNEL) >= 2, 'the fast poll of the channel')
      w.backend.stamp(row, MEMBER, w.daemonNow())
      w.backend.pushClick(row, MEMBER, { lane: undefined, groupThread: undefined })
      await waitFor(() => heardIn(w, row).main.length > 0, 'the tap in the main session')
      await sleep(4_000)
      const heard = heardIn(w, row)
      assert.deepEqual([laneTaps(w).length, heard.main.length], [0, 1])
      assert.match(heard.main[0]!.content, /Original question: Shall I book the room\?/)
    })
  })
})

describe('a tap in the main chat keeps its question', { concurrency: 1 }, () => {
  test('on a card the reply tool did not post', OPTS, async () => {
    await withWorld(async (w) => {
      await w.postCard(MAIN, 'Keeps the chat on the fast poll?')
      const row = foreignCard(w, 8001, 'Shall I start?')
      const reads = w.backend.readsOf(MAIN)
      await waitFor(() => w.backend.readsOf(MAIN) >= reads + 3, 'polls that saw the card open')
      w.backend.stamp(row, OWNER, w.daemonNow())
      w.backend.pushClick(row, OWNER)
      await waitFor(() => heardIn(w, row).main.length > 0, 'the tap in the main session')
      await sleep(4_000)
      const heard = heardIn(w, row)
      assert.equal(heard.main.length, 1)
      assert.match(heard.main[0]!.content, /Clicked: Yes[^]*Original question: Shall I start\?/)
    })
  })

  test("on the reply tool's own card when its exact read fails once, and the owner's tap stays the owner's", OPTS, async () => {
    await withWorld(async (w) => {
      const row = await w.postCard(MAIN, 'Shall I start?')
      const reads = w.backend.readsOf(MAIN)
      await waitFor(() => w.backend.readsOf(MAIN) >= reads + 2, 'polls that saw the card open')
      w.backend.failReads.set(row.id, 1)
      w.backend.stamp(row, OWNER, w.daemonNow())
      w.backend.pushClick(row, OWNER)
      await waitFor(() => heardIn(w, row).main.length > 0, 'the tap in the main session')
      await sleep(4_000)
      const heard = heardIn(w, row)
      assert.equal(heard.main.length, 1)
      assert.match(heard.main[0]!.content, /Clicked: Yes[^]*Original question: Shall I start\?/)
      assert.ok(!heard.main[0]!.content.includes('<hoai-untracked/>'), "still the owner's own tap")
    })
  })
})

describe('a tap in a group or channel reaches the agent once', { concurrency: 1 }, () => {
  test("a member's tap eleven minutes after the card arrives as inbound_click: exactly one button tap in that channel's lane", OPTS, async () => {
    await withWorld(async (w) => {
      const row = await w.postCard(CHANNEL, 'Shall I book the room?')
      await waitFor(() => w.backend.readsOf(CHANNEL) >= 2, 'the fast poll of the channel')
      assert.ok(ELEVEN_MINUTES > BUTTON_PROMPT_FAST_WINDOW_MS, 'past the fast poll window')
      await w.moveClock(ELEVEN_MINUTES)

      const readsBefore = w.backend.readsOf(CHANNEL)
      w.backend.stamp(row, MEMBER, w.daemonNow())
      await waitFor(() => w.backend.connected() > 0, 'the socket after the clock moved')
      w.backend.pushClick(row, MEMBER)
      await settle(() => heardIn(w, row).lane.length > 0, 10_000)

      const heard = heardIn(w, row)
      assert.equal(heard.lane.length, 1, "the channel's lane was told of the tap once")
      assert.match(heard.lane[0]!.text, /pressed .?"Yes"/)
      assert.equal(heard.main.length, 0, 'the main session was not')
      await waitFor(() => w.backend.rows.some((r) => r.chatId === CHANNEL && r.text === 'On it.'), "the agent's answer in the channel")
      assert.equal(w.backend.readsOf(CHANNEL), readsBefore, 'no read of the channel could have told it')

      // The same frame again, and one addressed to another agent: neither is a second tap.
      w.backend.pushClick(row, MEMBER)
      w.backend.pushClick({ ...row, id: row.id + 5000 }, MEMBER, { assistantId: ASSISTANT_ID + 1 })
      await sleep(2_500)
      assert.equal(heardIn(w, row).lane.length, 1, 'still once')
    })
  })

  test('the same tap by socket and then by a later poll is announced once', OPTS, async () => {
    await withWorld(async (w) => {
      const row = await w.postCard(CHANNEL, 'Shall I send the notes?')
      await waitFor(() => w.backend.readsOf(CHANNEL) >= 2, 'a poll that saw the card open')
      w.backend.pushClick(row, MEMBER, { answeredAt: new Date(w.daemonNow()).toISOString() })
      await waitFor(() => heardIn(w, row).lane.length > 0, "the tap in the channel's lane")
      w.backend.stamp(row, MEMBER, w.daemonNow())
      // An answered card leaves the fast poll. A new open card puts the channel back on it,
      // and its reads carry the answered row.
      await w.postCard(CHANNEL, 'Anything else?')
      await waitFor(() => w.backend.sawAnswered(row.id) >= 2, 'later polls that read the answered card')
      await sleep(1_000)
      const heard = heardIn(w, row)
      assert.deepEqual([heard.lane.length, heard.main.length], [1, 0])
    })
  })

  test('the same tap by poll and then by socket is announced once, in the lane', OPTS, async () => {
    await withWorld(async (w) => {
      const row = await w.postCard(CHANNEL, 'Shall I invite the others?')
      await waitFor(() => w.backend.readsOf(CHANNEL) >= 2, 'a poll that saw the card open')
      w.backend.stamp(row, MEMBER, w.daemonNow())
      await waitFor(() => w.backend.sawAnswered(row.id) > 0, 'the poll to read the answered card')
      await sleep(300)
      w.backend.pushClick(row, MEMBER)
      await sleep(5_000)
      const heard = heardIn(w, row)
      assert.deepEqual([heard.lane.length, heard.main.length], [1, 0])
    })
  })

  test('no push ever comes and this daemon holds no lane for the channel: the main session is told once, never nobody', OPTS, async () => {
    await withWorld(async (w) => {
      const row = await w.postCard(CHANNEL, 'Shall I invite the others?')
      await waitFor(() => w.backend.readsOf(CHANNEL) >= 2, 'a poll that saw the card open')
      w.backend.stamp(row, MEMBER, w.daemonNow())
      await waitFor(() => heardIn(w, row).main.length > 0, 'the poll to announce the tap')
      await sleep(3_000)
      const heard = heardIn(w, row)
      assert.deepEqual([heard.lane.length, heard.main.length], [0, 1])
    })
  })

  test("the owner's tap in the main chat reads exactly as before, with the socket frame or without it", OPTS, async () => {
    await withWorld(async (w) => {
      const told: Array<{ content: string; meta: Record<string, string> }> = []
      for (const push of [false, true]) {
        const row = await w.postCard(MAIN, `Shall I start${push ? ' now' : ''}?`)
        w.backend.stamp(row, OWNER, w.daemonNow())
        if (push) w.backend.pushClick(row, OWNER)
        await waitFor(() => heardIn(w, row).main.length > 0, 'the tap in the main session')
        // Another open card keeps the chat on the fast poll: later reads must not announce it again.
        await w.postCard(MAIN, `Anything else${push ? ' now' : ''}?`)
        const seen = w.backend.sawAnswered(row.id)
        await waitFor(() => w.backend.sawAnswered(row.id) >= seen + 2, 'later polls that read the answered card')
        const heard = heardIn(w, row)
        assert.deepEqual([heard.lane.length, heard.main.length], [0, 1])
        const same = (s: string) => s.replaceAll(String(row.id), 'ID').replaceAll(row.answeredAt!, 'WHEN').replace('start now?', 'start?')
        told.push({
          content: same(heard.main[0]!.content),
          meta: Object.fromEntries(Object.entries(heard.main[0]!.meta).map(([k, v]) => [k, same(v)])),
        })
      }
      assert.match(told[0]!.content, /\[button_clicked\] Clicked: Yes/)
      assert.match(told[0]!.content, /Original question: Shall I start\?/)
      assert.equal(told[0]!.meta.callback_data, 'yes')
      assert.equal(told[0]!.meta.user_id, OWNER)
      assert.deepEqual(told[1], told[0], 'word for word the same event')
    })
  })
})
