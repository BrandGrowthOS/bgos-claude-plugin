/** The real Bun daemon, across restarts with the same HOME, history and stream.
 * Simulate the backend, the supervisor's child exit, tmux and Claude's MCP client.
 */
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Server } from 'socket.io'
import { supervisorFileBody } from '../../bin/hoai-core.mjs'

const bun = spawnSync('bun', ['-e', 'process.stdout.write(process.execPath)'], { encoding: 'utf8' }).stdout
export const opts = { skip: !bun && 'needs bun', timeout: 60_000 }
export const oldPin = '11111111-1111-4111-8111-111111111111'
export const chatId = 501
export const assistantId = 42
export const streamEpoch = 8
export const command = { messageType: 'slash_command', commandName: 'new' }
export const agentRow = { sender: 'assistant', senderUserId: null, senderAssistantId: assistantId }
export type Row = Record<string, unknown> & { id: number; chatId: number; text: string }
export const message = (id: number, text: string, fields: Record<string, unknown> = {}): Row => ({
  id, chatId, sender: 'user', senderUserId: 'u1', text, messageType: 'standard',
  sentDate: new Date().toISOString(), ...fields,
})

export async function fixture(t: TestContext, stream = false) {
  const home = mkdtempSync(join(tmpdir(), 'owner-reset-'))
  const dir = join(home, '.bgos-agent', '42')
  const state = join(home, '.bgos-plugin-state', '42')
  const folder = join(home, 'agent')
  for (const path of [dir, state, folder]) mkdirSync(path, { recursive: true })
  const pin = join(dir, 'session-id')
  const marker = join(dir, 'restart-requested.json')
  const taken = join(dir, 'restart-requested.taken.json')
  const supervisor = join(dir, 'supervisor.json')
  const lock = join(home, '.bgos-agent', 'credentials-42.json.lock')
  let loseLockAfterPoll = false
  const cursorFile = join(state, 'chat-cursors.json')
  const cursor = (id: number) => writeFileSync(cursorFile, JSON.stringify({ v: 1, cursors: { [chatId]: id, 777: id } }))
  const chats = [{ id: chatId, assistantId, kind: 'main', userId: 'u1' }]
  const savedCursor = () => JSON.parse(readFileSync(cursorFile, 'utf8')).cursors[chatId] as number
  const seq = () => JSON.parse(readFileSync(join(state, 'stream-cursor.json'), 'utf8')).seq as number
  writeFileSync(join(folder, '.bgos-agent-id'), '42\n')
  writeFileSync(pin, oldPin)
  writeFileSync(supervisor, supervisorFileBody(process.pid, new Date().toISOString()))
  if (!stream) cursor(102)

  const rows: Row[] = []
  /** The buttons under a row, by its id. */
  const buttons = new Map<number, unknown[]>()
  const posts: string[] = []
  /** What a send meets: `refused` never lands, `gone` never will, `lost` lands and is answered with an error.
   *  And the status a read of one chat's history gets. */
  const net = { send: (_text: string): 'ok' | 'refused' | 'gone' | 'lost' => 'ok', read: (_chatId: number) => 200 }
  const updates: Record<string, unknown>[] = []
  const since: number[] = []
  const http = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://backend')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    res.setHeader('Content-Type', 'application/json')
    const json = (value: unknown) => res.end(JSON.stringify(value))
    const fails = (status: number) => {
      res.statusCode = status
      return json({ message: 'no' })
    }
    const route = url.pathname.replace('/api/v1/', '')
    const history = /^chats\/(\d+)\/messages$/.exec(route)
    if (history) {
      const status = net.read(Number(history[1]))
      if (status !== 200) return fails(status)
      const after = Number(url.searchParams.get('afterId'))
      const before = Number(url.searchParams.get('beforeId') ?? Infinity)
      const page = rows.filter(r => r.id > after && r.id < before && r.chatId === Number(history[1]))
      return json({ messages: page.map(message => ({ message, messageFiles: [], messageOptions: buttons.get(message.id) ?? [] })) })
    }
    switch (route) {
      case 'peers/inbox': return json({ chats })
      case 'meetings': return json([])
      case 'send-message': {
        const meets = net.send(body.text)
        if (meets === 'refused' || meets === 'gone') return fails(meets === 'gone' ? 404 : 503)
        const id = Math.max(rows.at(-1)?.id ?? 0, Number(updates.at(-1)?.messageId ?? 0)) + 1
        const row = message(id, body.text, { ...agentRow, chatId: body.chatId })
        rows.push(row)
        posts.push(row.text)
        return meets === 'lost' ? fails(503) : json({ message: row })
      }
      case 'integrations/session':
        // Mint is between the boot poll and the final lock check.
        if (loseLockAfterPoll) writeFileSync(lock, JSON.stringify({ pid: process.pid, heartbeatAt: Date.now() }))
        return json({ sessionToken: 'fixture', stream: { enabled: true, streamEpoch, assistants: [{ assistantId, seq: updates.length }] } })
      case 'integrations/updates': {
        const from = Number(url.searchParams.get('since'))
        since.push(from)
        return json({ updates: updates.slice(from), state: updates.length, final: true, streamEpoch })
      }
      default: return json({})
    }
  })
  const io = new Server(http)
  let client: Client | undefined
  const stop = async () => {
    await client?.close()
    client = undefined
  }
  t.after(async () => {
    await stop()
    await io.close()
    rmSync(home, { recursive: true, force: true })
  })
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  const address = http.address()
  assert.ok(address && typeof address === 'object')
  writeFileSync(join(dir, '..', 'credentials-42.json'), JSON.stringify({
    backendUrl: 'http://127.0.0.1:' + address.port + '/api/v1', pairingToken: 'TESTTOKEN',
    pairingId: 420, userId: 'u1', assistantId, homeDir: folder, homeSource: 'pairing',
  }))

  let stderr = ''
  /** Every card the running session got, with its kind and its words. */
  let handed: Array<{ id: number; event: string; content: string }> = []
  async function until(check: () => boolean) {
    const end = Date.now() + 15_000
    while (!check() && Date.now() < end) await sleep(25)
    assert.ok(check(), String(check) + '\n' + stderr.slice(-1500))
  }
  /** One session. Returns the ids of the messages it is handed, as they come. */
  async function start({ loseLock = false, tmux = false, sameSession = false, env = {} as Record<string, string> } = {}) {
    await stop()
    loseLockAfterPoll = loseLock
    // The launcher consumes the marker between children. A daemon that comes
    // back inside the session it left has had no such handoff.
    if (!sameSession) for (const file of [marker, taken]) rmSync(file, { force: true })
    stderr = ''
    // Record what would reach a live pane without touching the developer's tmux server.
    if (tmux) writeFileSync(join(home, 'tmux'), '#!/bin/sh\necho "$@" >> "$HOME/tmux.log"\n', { mode: 0o755 })
    const transport = new StdioClientTransport({
      command: bun, args: [join(import.meta.dirname, '..', '..', 'server.ts')], cwd: folder, stderr: 'pipe',
      env: {
        PATH: [home, dirname(bun), dirname(process.execPath), '/usr/bin', '/bin'].join(process.platform === 'win32' ? ';' : ':'),
        ...(tmux && { TMUX: join(home, 'socket') + ',59935,1', TMUX_PANE: '%12' }),
        HOME: home, USERPROFILE: home, TMPDIR: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
        BGOS_LAUNCH_CWD: folder, BGOS_BOOT_HELLO: 'off', BGOS_AUTO_UPDATE: 'disabled',
        HOAI_BROWSER_HOST: 'off', BGOS_UPDATE_STREAM: String(stream), ...env,
      },
    })
    transport.stderr?.on('data', chunk => { stderr += chunk })
    const cards: number[] = []
    const events: typeof handed = []
    handed = events
    client = new Client({ name: 'fixture', version: '1' })
    client.fallbackNotificationHandler = async n => {
      if (n.method !== 'notifications/claude/channel') return
      const meta = (n.params?.meta ?? {}) as Record<string, unknown>
      const id = Number(meta.message_id ?? 0)
      events.push({ id, event: String(meta.event_type ?? 'message'), content: String(n.params?.content) })
      if (id) cards.push(id)
    }
    await client.connect(transport)
    await client.listTools()
    await until(() => stderr.includes('startup complete: polling armed') && io.of('/').sockets.size > 0)
    if (tmux) assert.match(stderr, /tmux target %12 via tmux-pane/)
    if (loseLock) await until(() => stderr.includes('the arm finished without it'))
    return cards
  }
  function update(row: Row, push = false) {
    const seq = updates.length + 1
    const payload = { ...row, messageId: row.id, assistantId, streamEpoch, seq }
    updates.push({ kind: 'message_new', seq, chatId: row.chatId, messageId: row.id, payload })
    if (push) io.emit('inbound_message', payload)
  }
  /** A card the owner answered: in its row, and on the stream with nothing but the answer, as the backend writes it. */
  function answer(id: number, customText: string) {
    const answered = {
      answeredAt: new Date().toISOString(),
      answerPayload: { callbackData: '__custom__', buttonText: '', customText, answeredByUserId: 'u1' },
    }
    Object.assign(rows.find(row => row.id === id)!, answered)
    if (!stream) return
    const seq = updates.length + 1
    updates.push({ kind: 'buttons_answered', seq, chatId, messageId: id, payload: { ...answered, humanPrincipal: true } })
    io.emit('update_state', { assistantId, streamEpoch, seq })
  }
  /** Over the socket and into history, the way a person's message arrives while the daemon runs. */
  function live(...sent: Row[]) {
    rows.push(...sent)
    for (const row of sent) io.emit('inbound_message', { ...row, assistantId, messageId: row.id })
  }
  const nextId = () => (rows.at(-1)?.id ?? 999) + 1
  const reconnect = () => { for (const socket of io.of('/').sockets.values()) socket.conn.close() }
  const ack = () => client!.callTool({ name: 'channel_ack', arguments: {} })
  return {
    home, chats, rows, buttons, posts, net, io, pin, marker, taken, supervisor, lock, cursor, savedCursor, ack, seq, since,
    update, answer, live, nextId, reconnect, start, until, stop, handed: () => handed, log: () => stderr,
  }
}
