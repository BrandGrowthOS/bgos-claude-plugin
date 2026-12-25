/**
 * The REAL server.ts as a process, against a pretend server, for an agent its
 * owner shares with a friend. The same scenario can be driven on this build
 * and on the last release without shared person lanes (BASELINE_COMMIT), so a
 * test can say "exactly as before" and mean it.
 *
 * Every id, name and key is made up. Nothing here reaches a real service: the
 * home folder is a temporary one and the server is on the loopback address.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Server as SocketServer, type Socket } from 'socket.io'

import { SessionTranscriptBinder } from '../../lib/session-binding.ts'
import { renderChannel } from './private-turn-host.ts'

export const ROOT = join(import.meta.dirname, '..', '..')
/** 0.92.60: the last release before shared person lanes. */
export const BASELINE_COMMIT = '972679f522f4f0079347b5fcc9246f4a2bae3006'

const BUN = spawnSync('bun', ['-e', 'process.stdout.write(process.execPath)'], { encoding: 'utf8' }).stdout ?? ''
export const DAEMON_SKIP: string | false = process.platform === 'win32' ? 'posix only' : BUN ? false : 'needs bun'
/** A shallow clone has no 0.92.60 to compare with. */
export const BASELINE_SKIP: string | false =
  DAEMON_SKIP || (spawnSync('git', ['cat-file', '-e', `${BASELINE_COMMIT}^{commit}`], { cwd: ROOT }).status === 0 ? false : 'needs the 0.92.60 commit in this clone')
/** Lanes only run where `expect` is, as on a real host. */
export const LANES_SKIP: string | false =
  DAEMON_SKIP || (['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin'].some((dir) => existsSync(join(dir, 'expect'))) ? false : 'needs expect')

export const ASSISTANT = 4242
export const OWNER = 'user_sampleowner'
export const FRIEND = 'user_samplefriend'
export const MEMBER = 'user_samplemember'

const pause = (ms: number) => new Promise((ok) => setTimeout(ok, ms))

export async function until(done: () => boolean, what: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms
  while (!done()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await pause(20)
  }
}

/**
 * The parent of every folder a daemon runs in here. bun lists each folder above the one it starts in, and a Mac's own
 * temp folder can hold over a million entries: from there one start took 12 to 16 s, and 2 s from here, at the same
 * load. That alone used up the 60 s limit of a test that starts two or three. Linux has its temp folder here already.
 */
const TEMP = process.platform === 'win32' ? tmpdir() : '/tmp'

/** The last release's files, unpacked once from this clone's own history. */
export function unpackBaseline(): { root: string; remove: () => void } {
  const root = realpathSync(mkdtempSync(join(TEMP, 'plugin-09260-')))
  const tar = spawnSync('sh', ['-c', 'git archive "$1" server.ts lib bin package.json tsconfig.json .claude-plugin hooks skills commands | tar -x -C "$2"', 'sh', BASELINE_COMMIT, root], { cwd: ROOT, encoding: 'utf8' })
  assert.equal(tar.status, 0, tar.stderr)
  symlinkSync(join(ROOT, 'node_modules'), join(root, 'node_modules'))
  return { root, remove: () => rmSync(root, { recursive: true, force: true }) }
}

// ── the pretend server ──────────────────────────────────────────────────────

export type Row = Record<string, any> & { id: number; chatId: number }
export interface Sent { person?: boolean; method: string; path: string; body: Record<string, any> }

export interface PretendServer {
  url: string
  rows: Row[]
  inbox: Array<Record<string, unknown>>
  /** The seats route's chats, or null: an older server, which answers 404. */
  seats: Array<{ id: number; kind: string }> | null
  meetings: Array<Record<string, unknown>>
  /** Does the server run person lanes for this agent? `false` answers 404 on lanes/state, as the switch off does. */
  lanesOn: boolean
  /** Everything the daemon wrote to the server, in order. */
  sent: Sent[]
  requests: string[]
  reads: URL[]
  laneRows: Row[]
  stateReply?: (req: IncomingMessage, res: ServerResponse) => void
  /** Holds back the answer to a text the daemon sent, which the server already has (`sent`). */
  beforeSendReply?: () => Promise<void> | undefined
  ownerOnly: (event: string, payload: Record<string, unknown>) => void
  /** Which button the owner taps on the next permission cards, or null to leave them open. */
  tapCards: number | null
  connected: () => number
  connections: () => number
  emit: (event: string, payload: Record<string, unknown>) => void
  /** Drop the live connection, as a deploy does. Rows stored while it is down reach the daemon by the poll alone. */
  cut: () => void
  holdConnections: (hold: boolean) => void
  /** The next message id. One rising sequence for everybody, as the real server's: a read starts after the last id seen. */
  nextId: () => number
  close: () => Promise<void>
}

async function bodyOf(req: IncomingMessage): Promise<Record<string, any>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer))
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, any>
  } catch {
    return {}
  }
}

export async function startPretendServer(init: { inbox: Array<Record<string, unknown>>; lanesOn?: boolean }): Promise<PretendServer> {
  let nextId = 1_000
  let nextOption = 900_000
  let connections = 0
  let held = false
  const server = {
    url: '', rows: [], laneRows: [], requests: [], reads: [], inbox: init.inbox, seats: null, meetings: [], lanesOn: init.lanesOn === true, sent: [], tapCards: null,
  } as unknown as PretendServer

  const laneState = () => ({ enabled: true, assistants: [{ assistantId: ASSISTANT, lanesOn: true, activatedAt: null }] })

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://pretend')
    const path = url.pathname.replace(/^\/api\/v1\//, '')
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const body = req.method === 'GET' ? (req.resume(), {}) : await bodyOf(req)
    if (req.method !== 'GET') server.sent.push({ method: String(req.method), path, body, person: !!req.headers['x-bgos-session'] })
    server.requests.push(req.method + ' ' + path)
    if (req.method === 'GET') server.reads.push(url)
    if (path === 'send-message') await server.beforeSendReply?.()
    if (path === 'integrations/lanes/state' && server.stateReply) return server.stateReply(req, res)
    const lane = { actorUserId: FRIEND, assistantId: ASSISTANT, stamp: 'person:' + FRIEND, pairingId: '1' }
    if (path === 'integrations/lanes/session') return json({ sessionToken: 'lsess_standin_person_0001', expiresAt: new Date(Date.now() + 3600000).toISOString(), lane })
    if (path === 'integrations/lanes/me') return json({ ...lane, lane: lane.stamp })
    if (path === 'integrations/lanes/inbound') return json({
      messages: server.laneRows.filter(row => row.id > Number(url.searchParams.get('since_message_id'))).slice(0, 200),
    })
    if (path === 'vault/lane/items') return json({ items: [] })
    if (path.endsWith('/fill')) return json({ status: 'waiting', requestId: 'wait1' })
    if (path === 'vault/lane/fills/wait1') return json({ status: 'denied' })
    if (path === 'integrations/browser/mcp') {
      if (body.message.method === 'tools/call') return json({ message: 'private fixture diagnostic' }, 503)
      return json({ status: 'done', message: { result: { tools: [{ name: 'browser_snapshot', inputSchema: { type: 'object' } }] } } })
    }
    if (path === 'peers/inbox') return json({ chats: server.inbox })
    if (path === 'peers/seats') return server.seats === null ? json({ message: 'Not Found' }, 404) : json({ chats: server.seats })
    if (path === 'meetings') return json(server.meetings)
    if (path === 'integrations/lanes/state') return server.lanesOn ? json(laneState()) : json({ message: 'Not Found' }, 404)
    const history = /^chats\/(\d+)\/messages$/.exec(path)
    if (req.method === 'GET' && history) {
      const after = Number(url.searchParams.get('afterId') ?? 0)
      const before = Number(url.searchParams.get('beforeId') ?? Infinity) || Infinity
      const limit = Number(url.searchParams.get('limit') ?? 50)
      const page = server.rows
        .filter((r) => r.chatId === Number(history[1]) && r.id > after && r.id < before)
        .sort((a, b) => a.id - b.id)
        .slice(-limit)
      return json({
        messages: page.map(({ options, ...message }) => ({ message, messageFiles: [], messageOptions: options ?? [] })),
        hasMore: false,
        nextCursor: null,
      })
    }
    if (req.method === 'POST' && (path === 'messages' || path === 'send-message')) {
      const options = (Array.isArray(body.options) ? body.options : []).map((o: any) => ({ id: nextOption++, text: String(o.text ?? ''), callbackData: String(o.callbackData ?? ''), style: null }))
      const row: Row = {
        id: nextId++, chatId: Number(body.chatId), sender: 'assistant', text: String(body.text ?? ''), messageType: String(body.messageType ?? 'standard'),
        renderMode: body.renderMode ?? null, eventMeta: null, approvalMeta: body.approvalMeta ?? null, senderUserId: null, senderAssistantId: ASSISTANT,
        sentDate: new Date().toISOString(), options, answeredAt: null, answerPayload: null,
      }
      server.rows.push(row)
      if (body.messageType === 'approval_request' && server.tapCards !== null) answerRow(row, server.tapCards, OWNER, 'owner')
      return path === 'messages'
        ? json({ id: row.id, chatId: row.chatId, text: row.text })
        : json({ message: { id: row.id, chatId: row.chatId, text: row.text } })
    }
    return json({})
  }

  const http = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  const io = new SocketServer(http, { allowRequest: (_req, callback) => callback(null, !held) })
  io.on('connection', (socket: Socket) => {
    connections += 1
    // The server says which agents run lanes to each connection, and only while lanes run.
    if (server.lanesOn) socket.emit('lanes_state', { pairingId: 1, assistants: laneState().assistants })
  })
  await new Promise<void>((ok) => http.listen(0, '127.0.0.1', ok))
  server.url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/api/v1`
  server.connected = () => io.of('/').sockets.size
  server.connections = () => connections
  server.ownerOnly = (event, payload) => {
    for (const socket of io.of('/').sockets.values()) if (!socket.handshake.auth.laneSession) socket.emit(event, payload)
  }
  server.emit = (event, payload) => { io.emit(event, payload) }
  // Not disconnectSockets(): the client never comes back by itself from a disconnect the server asked for.
  server.cut = () => { for (const socket of io.of('/').sockets.values()) socket.conn.close() }
  server.holdConnections = (hold) => { held = hold }
  server.nextId = () => nextId++
  server.close = () => new Promise<void>((ok) => {
    io.close(() => ok())
    http.closeAllConnections()
  })
  return server
}

/** A person's answer to a card with buttons, as the server stores it. */
export function answerRow(row: Row, index: number, by: string, standing: string): void {
  const option = row.options[index]
  assert.ok(option, `card ${row.id} has a button ${index}`)
  row.answeredAt = new Date().toISOString()
  row.answerPayload = {
    optionId: option.id, callbackData: option.callbackData, buttonText: option.text, skipped: false,
    answeredByUserId: by, answeredByRelationship: standing, humanPrincipal: true,
  }
}

// ── the daemon ──────────────────────────────────────────────────────────────

export interface Note { content: string; meta: Record<string, string> }

export interface Daemon {
  root: string
  notes: Note[]
  verdicts: Array<{ request_id: string; behavior: string }>
  log: () => string
  client: Client
  /** Claude Code starts the turn this card opens: its prompt hooks run. */
  beginTurn: (note: Note) => Promise<void>
  /** Claude Code asks for a permission. Answers the request's id. */
  askPermission: (tool: string, input: string) => Promise<string>
  stop: (keep?: boolean) => Promise<void>
}

/** A stand in for the claude CLI that knows every flag a locked lane needs, so lanes can be declared; or one too old for that. */
function writeStandInClaude(binDir: string, tooOldForLanes: boolean): void {
  const flags = [...(tooOldForLanes ? [] : ['--restricted']), '--strict-mcp-config', '--mcp-config', '--settings', '--permission-mode', '--tools', '--session-id', '--resume', '--debug-file', '--model', '--effort']
  const path = join(binDir, 'claude')
  writeFileSync(path, [
    '#!/bin/sh',
    'case "$1" in',
    `  --help) printf '${flags.map((f) => `  ${f} <value>  made up\\n`).join('')}' ;;`,
    '  --permission-mode) echo "error: Allowed choices are acceptEdits, default, dontAsk, plan." >&2; exit 1 ;;',
    '  --dangerously-load-development-channels|--append-system-prompt-file) echo "error: option argument missing" >&2; exit 1 ;;',
    '  *) exit 2 ;;',
    'esac',
    '',
  ].join('\n'))
  chmodSync(path, 0o755)
}

export async function startDaemon(server: PretendServer, opts: { root?: string; pluginRoot?: string; autoApprove?: boolean; cursors?: Record<string, number>; accountKey?: boolean; tooOldForLanes?: boolean } = {}): Promise<Daemon> {
  const pluginRoot = opts.pluginRoot ?? ROOT
  const root = opts.root ?? realpathSync(mkdtempSync(join(TEMP, 'shared-agent-')))
  const home = join(root, 'home')
  const folder = join(root, 'work')
  const binDir = join(root, 'bin')
  const stateDir = join(home, '.bgos-plugin-state')
  for (const dir of [folder, binDir, join(home, '.bgos-agent'), join(stateDir, String(ASSISTANT))]) mkdirSync(dir, { recursive: true })
  writeStandInClaude(binDir, opts.tooOldForLanes === true)
  if (!opts.accountKey) writeFileSync(join(home, '.bgos-agent', `credentials-${ASSISTANT}.json`), JSON.stringify({
    backendUrl: server.url, pairingToken: 'MADE-UP-TOKEN', pairingId: 1, userId: OWNER, assistantId: ASSISTANT, homeDir: folder, homeSource: 'pairing',
  }))
  writeFileSync(join(folder, '.bgos-agent-id'), `${ASSISTANT}\n`)
  if (!opts.root) writeFileSync(join(stateDir, String(ASSISTANT), 'chat-cursors.json'), JSON.stringify({ v: 1, cursors: opts.cursors ?? {} }))

  const transport = new StdioClientTransport({
    command: BUN,
    args: [join(pluginRoot, 'server.ts')],
    cwd: folder,
    stderr: 'pipe',
    env: {
      PATH: [binDir, dirname(BUN), dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
      HOME: home,
      TMPDIR: root,
      CLAUDE_PLUGIN_ROOT: pluginRoot,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      CLAUDE_PROJECT_DIR: folder,
      BGOS_LAUNCH_CWD: folder,
      BGOS_AUTO_UPDATE: 'disabled',
      BGOS_AUTO_APPROVE: opts.autoApprove === true ? 'true' : 'false',
      BGOS_BOOT_HELLO: 'off',
      HOAI_BROWSER_HOST: 'off',
      BGOS_POLL_INTERVAL_MS: '200',
      ...(opts.accountKey ? { BGOS_API_KEY: 'MADE-UP-ACCOUNT-KEY', BGOS_BACKEND_URL: server.url, BGOS_USER_ID: OWNER, BGOS_ASSISTANT_ID: String(ASSISTANT) } : {}),
    },
  })
  let log = ''
  transport.stderr?.on('data', (chunk) => { log += String(chunk) })
  const client = new Client({ name: 'claude-code-stand-in', version: '1' }, { capabilities: {} })
  const notes: Note[] = []
  const verdicts: Daemon['verdicts'] = []
  client.fallbackNotificationHandler = async (n) => {
    if (n.method === 'notifications/claude/channel') notes.push({ content: String(n.params?.content ?? ''), meta: { ...((n.params?.meta ?? {}) as Record<string, string>) } })
    if (n.method === 'notifications/claude/channel/permission') verdicts.push({ ...(n.params as Daemon['verdicts'][number]) })
  }
  const stop = async (keep = false) => {
    await client.close().catch(() => {})
    if (!keep) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  try {
    await client.connect(transport)
    await client.listTools()
    await until(() => server.connected() > 0 && log.includes('startup complete: polling armed'), 'the daemon to arm', 60_000)
    if (server.lanesOn && !opts.root) await until(() => log.includes('lanes are ON for this agent'), 'the daemon to hear that lanes are on')
  } catch (err) {
    await stop()
    throw new Error(`${String(err)}\n${log.split('\n').slice(-25).join('\n')}`)
  }

  // Claude Code's own side: one session, its transcript and its prompt hooks, of the version under test.
  const session = randomUUID()
  const project = new SessionTranscriptBinder(folder, { claudeHome: join(home, '.claude') }).projectDirectory
  mkdirSync(project, { recursive: true })
  const transcript = join(project, `${session}.jsonl`)
  writeFileSync(transcript, '')
  const hookEnv = { BGOS_PLUGIN_STATE_DIR: stateDir, CLAUDE_PROJECT_DIR: folder }
  const { recordPrivateBoundary } = await import(pathToFileURL(join(pluginRoot, 'bin', 'hoai-private-turn-hook.mjs')).href)
  const { appendEvent } = await import(pathToFileURL(join(pluginRoot, 'bin', 'hoai-hook.mjs')).href)
  let request = 0
  return {
    root, notes, verdicts, client, stop,
    log: () => log,
    beginTurn: async (note) => {
      const payload = {
        session_id: session, cwd: folder, transcript_path: transcript, hook_event_name: 'UserPromptSubmit', prompt_id: randomUUID(),
        prompt: renderChannel(note.content, note.meta),
      }
      recordPrivateBoundary(payload, hookEnv)
      appendEvent(payload, { env: hookEnv, startedAt: Date.now() })
    },
    askPermission: async (tool, input) => {
      // Five letters, never an "l": the only shape Claude Code's own request ids have.
      const request_id = `abcd${'abcdefghijkmnopqrstuvwxyz'[request++ % 25]}`
      await client.notification({
        method: 'notifications/claude/channel/permission_request',
        params: { request_id, tool_name: tool, description: 'List the files', input_preview: input },
      })
      return request_id
    },
  }
}

// ── what people do, as the server sends it ──────────────────────────────────

export interface Said {
  id: number
  chatId: number
  by: string
  text: string
  /** owner, shared_recipient or room_member: the server's word for who wrote it. */
  standing?: string
  /** The lane stamp, which the server puts on a delivery only while lanes run. */
  lane?: string
  extra?: Record<string, unknown>
}

/** A person's message as the live connection carries it. */
export function liveMessage(m: Said): Record<string, unknown> {
  return {
    assistantId: ASSISTANT, userId: m.by, chatId: m.chatId, messageId: m.id, text: m.text, files: [], messageType: 'standard', senderType: 'user',
    sender: { userId: m.by, displayName: 'Sample Person', ...(m.standing ? { relationship: m.standing } : {}) },
    ...(m.lane ? { lane: m.lane } : {}),
    ...(m.extra ?? {}),
  }
}

/** The same message as the history read returns it. */
export function storedMessage(m: Said): Row {
  return {
    id: m.id, chatId: m.chatId, sender: 'user', text: m.text, messageType: 'standard', senderUserId: m.by, senderAssistantId: null,
    sentDate: new Date().toISOString(), options: [], answeredAt: null, answerPayload: null,
    ...(m.lane ? { lane: m.lane } : {}),
  }
}

/** A person sends a message: it is stored, then pushed. */
export function say(server: PretendServer, m: Said): void {
  server.rows.push(storedMessage(m))
  server.emit('inbound_message', liveMessage(m))
}

/** A person edits a message they sent. */
export function edit(server: PretendServer, m: Said): void {
  const row = server.rows.find((r) => r.id === m.id)
  assert.ok(row, `message ${m.id} exists`)
  const updatedAt = new Date().toISOString()
  Object.assign(row, { text: m.text, updatedAt, editedAt: updatedAt })
  server.emit('message_edited', { ...row, assistantId: ASSISTANT, messageId: m.id, senderType: 'user', ...(m.lane ? { lane: m.lane } : {}) })
}

/** A person reacts to one of the agent's messages, or takes it back: the server names both by the same reaction id. */
export function react(server: PretendServer, r: { id: number; chatId: number; by: string; standing: string; lane?: string; removed?: boolean }): void {
  server.emit('inbound_reaction', {
    assistantId: ASSISTANT, chatId: r.chatId, messageId: r.id, reactionId: String(r.id), name: 'Sample Person', preview: 'Ready?', emoji: r.removed ? '' : '👍',
    ...(r.removed ? { removed: true } : {}),
    reactorUserId: r.by, senderRelationship: r.standing, ...(r.lane ? { lane: r.lane } : {}),
  })
}

/** The agent posts a card with two buttons in a chat. Answers its stored row. */
export async function postButtons(server: PretendServer, daemon: Daemon, chatId: number, text: string): Promise<Row> {
  const result = await daemon.client.callTool({ name: 'reply', arguments: { chat_id: String(chatId), text, buttons: [{ label: 'Yes', value: 'yes' }, { label: 'No', value: 'no' }] } })
  assert.notEqual(result.isError, true, JSON.stringify(result.content))
  const row = server.rows.filter((r) => r.chatId === chatId && r.text.includes(text)).at(-1)
  assert.ok(row, 'the pretend server stored the card')
  return row
}
