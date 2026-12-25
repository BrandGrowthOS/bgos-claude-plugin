/** The real Bun daemon, across restarts with the same HOME, history and stream.
 * Simulate the backend, the supervisor's child exit, tmux and Claude's MCP client.
 */
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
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
  id, chatId, sender: 'user', senderUserId: 'user_1', text, messageType: 'standard',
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
  const ready = join(dir, 'restart-requested.ready.json')
  const confirmed = join(dir, 'restart-requested.confirmed.json')
  const supervisor = join(dir, 'supervisor.json')
  const lock = join(home, '.bgos-agent', 'credentials-42.json.lock')
  let loseLockAfterPoll = false
  const cursorFile = join(state, 'chat-cursors.json')
  const cursor = (id: number) => writeFileSync(cursorFile, JSON.stringify({ v: 1, cursors: { [chatId]: id, 777: id } }))
  const chats = [{ id: chatId, assistantId, kind: 'main', userId: 'user_1' }]
  const meetings: unknown[] = []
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
  /** What was answered on a voice call. */
  const results: Array<{ route: string; body: Record<string, unknown> }> = []
  const nextId = () => (rows.at(-1)?.id ?? 999) + 1
  /** What a send meets: `refused` never lands, `gone` never will, `lost` lands and is answered with an error.
   *  And the status a read of one chat's history gets. */
  const net = {
    send: (_text: string): 'ok' | 'refused' | 'gone' | 'lost' => 'ok', read: (_chatId: number) => 200,
    /** A read of a chat's history waits as long as this says so. */
    wait: (_chatId: number): boolean | Promise<boolean> => false,
    /** Is this chat in the list yet? */
    made: (_chatId: number): boolean => true,
  }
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
      while (await net.wait(Number(history[1])));
      const status = net.read(Number(history[1]))
      if (status !== 200) return fails(status)
      const after = Number(url.searchParams.get('afterId'))
      const before = Number(url.searchParams.get('beforeId') ?? Infinity)
      const page = rows.filter(r => r.id > after && r.id < before && r.chatId === Number(history[1]))
      return json({ messages: page.map(message => ({ message, messageFiles: [], messageOptions: buttons.get(message.id) ?? [] })) })
    }
    if (route.endsWith('/result')) results.push({ route, body })
    switch (route) {
      case 'peers/inbox': return json({ chats: chats.filter(({ id }) => net.made(id)) })
      case 'meetings': return json(meetings)
      case 'send-message': {
        const meets = net.send(body.text)
        if (meets === 'refused' || meets === 'gone') return fails(meets === 'gone' ? 404 : 503)
        const id = Math.max(rows.at(-1)?.id ?? 0, Number(updates.at(-1)?.messageId ?? 0)) + 1
        const row = message(id, body.text, { ...agentRow, chatId: body.chatId })
        rows.push({ ...row, ...(body.replyToId && { replyToId: body.replyToId }) })
        posts.push(row.text)
        if (body.options?.length) buttons.set(id, body.options.map((option: object, i: number) => ({ id: i + 1, ...option })))
        return meets === 'lost' ? fails(503) : json({ message: row })
      }
      case 'messages': {
        // A card with options, as the backend stores one: a question, or a permission prompt.
        const id = nextId()
        rows.push(message(id, body.text, { ...agentRow, chatId: body.chatId, messageType: body.messageType ?? 'standard', answeredAt: null, answerPayload: null }))
        buttons.set(id, (body.options ?? []).map((option: object, i: number) => ({ id: i + 1, ...option })))
        return json({ id, askId: 'ask-' + id })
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
  /** Claude exits, and its daemon with it. What it was handed can still be read. */
  const stop = async () => { await session?.client.close() }
  t.after(async () => {
    await stop()
    await io.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  })
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  const address = http.address()
  assert.ok(address && typeof address === 'object')
  writeFileSync(join(dir, '..', 'credentials-42.json'), JSON.stringify({
    backendUrl: 'http://127.0.0.1:' + address.port + '/api/v1', pairingToken: 'TESTTOKEN',
    pairingId: 420, userId: 'user_1', assistantId, homeDir: folder, homeSource: 'pairing',
  }))

  /** One Claude session: its MCP client, its daemon's log, and every card it got, with its kind and its words. */
  type Session = { client: Client; log: string; handed: Array<{ id: number; event: string; content: string }>; cards: number[]; verdicts: unknown[] }
  let session: Session | undefined
  const log = () => session?.log ?? ''
  async function until(check: () => boolean) {
    const end = Date.now() + 15_000
    while (!check() && Date.now() < end) await sleep(25)
    assert.ok(check(), [String(check), log().slice(-1500), freshLog().slice(-1500)].join('\n----\n'))
  }
  let freshLog = () => ''
  async function open(env: Record<string, string>, onOpen = (_session: Session) => {}): Promise<Session> {
    const transport = new StdioClientTransport({
      command: bun, args: [join(import.meta.dirname, '..', '..', 'server.ts')], cwd: folder, stderr: 'pipe',
      env: {
        PATH: [home, dirname(bun), dirname(process.execPath), '/usr/bin', '/bin'].join(process.platform === 'win32' ? ';' : ':'),
        HOME: home, USERPROFILE: home, TMPDIR: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
        BGOS_LAUNCH_CWD: folder, BGOS_BOOT_HELLO: 'off', BGOS_AUTO_UPDATE: 'disabled',
        HOAI_BROWSER_HOST: 'off', BGOS_UPDATE_STREAM: String(stream), BGOS_NEW_QUIET_SECONDS: '1', ...env,
      },
    })
    const opened: Session = { client: new Client({ name: 'fixture', version: '1' }), log: '', handed: [], cards: [], verdicts: [] }
    onOpen(opened)
    transport.stderr?.on('data', chunk => { opened.log += chunk })
    opened.client.fallbackNotificationHandler = async n => {
      if (n.method === 'notifications/claude/channel/permission') opened.verdicts.push(n.params)
      if (n.method !== 'notifications/claude/channel') return
      const meta = (n.params?.meta ?? {}) as Record<string, unknown>
      const id = Number(meta.message_id ?? 0)
      opened.handed.push({ id, event: String(meta.event_type ?? 'message'), content: String(n.params?.content) })
      if (id) opened.cards.push(id)
    }
    await opened.client.connect(transport)
    await opened.client.listTools()
    return opened
  }
  /** Another session of the same agent, open beside the first, which has the channel. */
  async function beside(env: Record<string, string>): Promise<Session> {
    const other = await open(env)
    t.after(() => other.client.close())
    const end = Date.now() + 15_000
    while (!/passive/.test(other.log) && Date.now() < end) await sleep(25)
    assert.match(other.log, /passive/)
    return other
  }
  /**
   * The launcher that starts the fresh session beside the old one (bin/hoai-core.mjs): it takes the request, starts the
   * fresh one, and ends the old one only once the fresh one has confirmed. `hold` keeps the fresh one from starting.
   */
  async function overlap({ hold = false, env = {} as Record<string, string>, freshEnv = {} as Record<string, string>, start: options = {} as Parameters<typeof start>[0] } = {}) {
    writeFileSync(supervisor, supervisorFileBody(process.pid, new Date().toISOString(), null, { beside: true }))
    await start({ ...options, env: { CLAUDE_CODE_SESSION_ID: oldPin, ...env, ...options?.env } })
    const run = { hold, old: session!, fresh: null as Session | null, ended: false, stopWatching: () => clearInterval(watch) }
    freshLog = () => run.fresh?.log ?? ''
    let busy = false
    const watch = setInterval(async () => {
      if (busy) return
      busy = true
      try {
        if (existsSync(marker)) renameSync(marker, taken)
        if (existsSync(taken) && !run.hold && !run.fresh) {
          await open({ CLAUDE_CODE_SESSION_ID: readFileSync(pin, 'utf8'), ...env, ...freshEnv }, opened => { run.fresh = opened })
        } else if (existsSync(confirmed) && !run.ended) {
          session = run.fresh!
          await run.old.client.close()
          run.ended = true
          rmSync(confirmed)
        }
      } finally {
        busy = false
      }
    }, 50)
    t.after(async () => {
      run.stopWatching()
      await Promise.all([run.old.client.close(), run.fresh?.client.close()])
    })
    return run
  }
  /** One session. Returns the ids of the messages it is handed, as they come. */
  async function start({ loseLock = false, tmux = false, sameSession = false, env = {} as Record<string, string> } = {}) {
    await stop()
    loseLockAfterPoll = loseLock
    // The launcher consumes the marker between children. A daemon that comes
    // back inside the session it left has had no such handoff.
    if (!sameSession) for (const file of [marker, taken, ready, confirmed]) rmSync(file, { force: true })
    // Record what would reach a live pane without touching the developer's tmux server.
    if (tmux) writeFileSync(join(home, 'tmux'), '#!/bin/sh\necho "$@" >> "$HOME/tmux.log"\n', { mode: 0o755 })
    const pane = { TMUX: join(home, 'socket') + ',59935,1', TMUX_PANE: '%12' }
    await open({ ...(tmux && pane), ...env }, opened => { session = opened })
    await until(() => log().includes('startup complete: polling armed') && io.of('/').sockets.size > 0)
    if (tmux) assert.match(log(), /tmux target %12 via tmux-pane/)
    if (loseLock) await until(() => log().includes('the arm finished without it'))
    return session!.cards
  }
  function update(row: Row, push = false) {
    const seq = updates.length + 1
    const payload = { ...row, messageId: row.id, assistantId, streamEpoch, seq }
    updates.push({ kind: 'message_new', seq, chatId: row.chatId, messageId: row.id, payload })
    if (push) io.emit('inbound_message', payload)
  }
  /** A card the owner answered: in its row, and on the stream with nothing but the answer, as the backend writes it. */
  function answer(id: number, words: string) {
    const question = rows.find(row => row.id === id)?.messageType === 'ask_user_input'
    const answered = {
      answeredAt: new Date().toISOString(), humanPrincipal: true,
      answerPayload: question ? { freeText: words, answeredByUserId: 'user_1' }
        : { callbackData: '__custom__', buttonText: '', customText: words, answeredByUserId: 'user_1' },
    }
    Object.assign(rows.find(row => row.id === id)!, answered)
    if (!stream) return
    const seq = updates.length + 1
    updates.push({ kind: 'buttons_answered', seq, chatId, messageId: id, payload: answered })
    io.emit('update_state', { assistantId, streamEpoch, seq })
  }
  /** Over the socket and into history, the way a person's message arrives while the daemon runs. */
  function live(...sent: Row[]) {
    rows.push(...sent)
    for (const row of sent) io.emit('inbound_message', { ...row, assistantId, messageId: row.id })
  }
  const reconnect = () => { for (const socket of io.of('/').sockets.values()) socket.conn.close() }
  /** A tool call of the running session, and its result as text. */
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    JSON.stringify(await session!.client.callTool({ name, arguments: args }, undefined, { timeout: 50_000 }))
  const ack = () => call('channel_ack')
  return {
    home, chats, meetings, rows, buttons, posts, results, net, io, pin, marker, taken, ready, confirmed, supervisor, lock, cursor, savedCursor, ack, call, seq, since,
    update, answer, live, nextId, reconnect, start, overlap, beside, until, stop, log,
    handed: () => session?.handed ?? [], verdicts: () => session?.verdicts ?? [], client: () => session!.client,
  }
}
