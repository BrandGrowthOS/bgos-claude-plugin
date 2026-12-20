/** Exercise the real Bun daemon across restarts with the same HOME, history and stream.
 * Simulate the backend, the supervisor's child exit, tmux and Claude's MCP client.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Server } from 'socket.io'
import { supervisorFileBody } from '../bin/hoai-core.mjs'

const bun = spawnSync('bun', ['-e', 'process.stdout.write(process.execPath)'], { encoding: 'utf8' }).stdout
const opts = { skip: !bun && 'needs bun', timeout: 60_000 }
const oldPin = '11111111-1111-4111-8111-111111111111'
const chatId = 501
const assistantId = 42
const streamEpoch = 8
const command = { messageType: 'slash_command', commandName: 'new' }
const message = (id: number, text: string, fields: Record<string, unknown> = {}) => ({
  id, chatId, sender: 'user', senderUserId: 'u1', text, messageType: 'standard',
  sentDate: new Date().toISOString(), ...fields,
})

async function fixture(t: TestContext, stream = false) {
  const home = mkdtempSync(join(tmpdir(), 'owner-reset-'))
  const dir = join(home, '.bgos-agent', '42')
  const state = join(home, '.bgos-plugin-state', '42')
  const folder = join(home, 'agent')
  for (const path of [dir, state, folder]) mkdirSync(path, { recursive: true })
  const pin = join(dir, 'session-id')
  const marker = join(dir, 'restart-requested.json')
  const supervisor = join(dir, 'supervisor.json')
  const lock = join(home, '.bgos-agent', 'credentials-42.json.lock')
  let loseLockAfterPoll = false
  const cursorFile = join(state, 'chat-cursors.json')
  const cursor = (id: number) => writeFileSync(cursorFile, JSON.stringify({ v: 1, cursors: { [chatId]: id } }))
  const savedCursor = () => JSON.parse(readFileSync(cursorFile, 'utf8')).cursors[chatId] as number
  const seq = () => JSON.parse(readFileSync(join(state, 'stream-cursor.json'), 'utf8')).seq as number
  writeFileSync(join(folder, '.bgos-agent-id'), '42\n')
  writeFileSync(pin, oldPin)
  writeFileSync(supervisor, supervisorFileBody(process.pid, new Date().toISOString()))
  if (!stream) cursor(102)

  const rows: ReturnType<typeof message>[] = []
  const posts: string[] = []
  const updates: Record<string, unknown>[] = []
  const since: number[] = []
  const http = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://backend')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    res.setHeader('Content-Type', 'application/json')
    const json = (value: unknown) => res.end(JSON.stringify(value))
    switch (url.pathname.replace('/api/v1/', '')) {
      case 'peers/inbox':
        return json({ chats: [{ id: chatId, assistantId, kind: 'main', userId: 'u1' }] })
      case 'meetings': return json([])
      case 'chats/501/messages': {
        const after = Number(url.searchParams.get('afterId'))
        return json({ messages: rows.filter(r => r.id > after).map(message => ({ message, messageFiles: [], messageOptions: [] })) })
      }
      case 'send-message': {
        const id = Math.max(rows.at(-1)?.id ?? 0, Number(updates.at(-1)?.messageId ?? 0)) + 1
        const row = message(id, body.text, { sender: 'assistant', senderUserId: null, senderAssistantId: assistantId })
        rows.push(row)
        posts.push(row.text)
        return json({ message: row })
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
  async function until(check: () => boolean) {
    const end = Date.now() + 15_000
    while (!check() && Date.now() < end) await sleep(25)
    assert.ok(check(), String(check) + '\n' + stderr.slice(-1500))
  }
  async function start({ loseLock = false, tmux = false } = {}) {
    await stop()
    loseLockAfterPoll = loseLock
    rmSync(marker, { force: true }) // the launcher consumes the marker between children
    stderr = ''
    // Record what would reach a live pane without touching the developer's tmux server.
    if (tmux) writeFileSync(join(home, 'tmux'), '#!/bin/sh\necho "$@" >> "$HOME/tmux.log"\n', { mode: 0o755 })
    const transport = new StdioClientTransport({
      command: bun, args: [join(import.meta.dirname, '..', 'server.ts')], cwd: folder, stderr: 'pipe',
      env: {
        PATH: [home, dirname(bun), dirname(process.execPath), '/usr/bin', '/bin'].join(process.platform === 'win32' ? ';' : ':'),
        ...(tmux && { TMUX: join(home, 'socket') + ',59935,1', TMUX_PANE: '%12' }),
        HOME: home, USERPROFILE: home, TMPDIR: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
        BGOS_LAUNCH_CWD: folder, BGOS_BOOT_HELLO: 'off', BGOS_AUTO_UPDATE: 'disabled',
        HOAI_BROWSER_HOST: 'off', BGOS_UPDATE_STREAM: String(stream),
      },
    })
    transport.stderr?.on('data', chunk => { stderr += chunk })
    const cards: number[] = []
    client = new Client({ name: 'fixture', version: '1' })
    client.fallbackNotificationHandler = async n => {
      if (n.method !== 'notifications/claude/channel') return
      const id = Number((n.params?.meta as Record<string, unknown>)?.message_id)
      if (id) cards.push(id)
    }
    await client.connect(transport)
    await client.listTools()
    await until(() => stderr.includes('startup complete: polling armed') && io.of('/').sockets.size > 0)
    if (tmux) assert.match(stderr, /tmux target %12 via tmux-pane/)
    if (loseLock) await until(() => stderr.includes('the arm finished without it'))
    return cards
  }
  function update(row: ReturnType<typeof message>, push = false) {
    const seq = updates.length + 1
    const payload = { ...row, messageId: row.id, assistantId, streamEpoch, seq }
    updates.push({ kind: 'message_new', seq, chatId, messageId: row.id, payload })
    if (push) io.emit('inbound_message', payload)
  }
  const ack = () => client!.callTool({ name: 'channel_ack', arguments: {} })
  return { home, rows, posts, io, pin, marker, supervisor, lock, cursor, savedCursor, ack, seq, since, update, start, until, stop }
}

test('boot waits for authority before /new and leaves the next question for the new daemon', opts, async t => {
  const f = await fixture(t)
  f.rows.push(message(1000, '/new', command), message(1001, 'AFTER-question'))
  const old = await f.start()
  await f.until(() => f.posts.length > 0 || old.length > 0)
  assert.deepEqual(old, [])
  assert.match(f.posts[0]!, /fresh session/)
  assert.equal(JSON.parse(readFileSync(f.marker, 'utf8')).reason, 'owner_reset')
  const fresh = readFileSync(f.pin, 'utf8')
  assert.notEqual(fresh, oldPin)
  assert.deepEqual(await f.start(), [1001])
  assert.equal(readFileSync(f.pin, 'utf8'), fresh)
  assert.equal(f.posts.length, 1)
})

test('a boot that loses the lock after its poll leaves /new and the question to the next holder', opts, async t => {
  const f = await fixture(t, true)
  f.cursor(102)
  f.rows.push(message(1000, '/new', command), message(1001, 'AFTER-question'))
  const passive = await f.start({ loseLock: true })
  await f.stop()
  assert.deepEqual(passive, [])
  assert.deepEqual(f.posts, [])
  assert.equal(readFileSync(f.pin, 'utf8'), oldPin)
  assert.ok(!existsSync(f.marker))
  rmSync(f.lock)
  assert.deepEqual(await f.start(), [])
  await f.until(() => f.posts.length > 0)
  assert.ok(existsSync(f.marker))
  assert.deepEqual(await f.start(), [1001])
})

test('boot refuses an old launcher and an immediate upgrade cannot run the refused /new', opts, async t => {
  const f = await fixture(t)
  writeFileSync(f.supervisor, JSON.stringify({ pid: process.pid, capabilities: ['relaunch'] }))
  f.rows.push(message(1000, '/new', command), message(1001, 'still here?'))
  const cards = await f.start()
  await f.until(() => f.posts.length > 0 && cards.length > 0)
  assert.match(f.posts[0]!, /restart hoai/i)
  assert.deepEqual(cards, [1001])
  assert.equal(readFileSync(f.pin, 'utf8'), oldPin)
  assert.ok(!existsSync(f.marker))
  await f.stop()

  // No tool call proved this session live. Use a new row to witness the
  // replay finishing without relying on recovery of the unacknowledged row.
  assert.equal(f.savedCursor(), 102)
  writeFileSync(f.supervisor, supervisorFileBody(process.pid, new Date().toISOString()))
  f.rows.push(message(1003, 'after upgrade'))
  const resumed = await f.start()
  await f.until(() => resumed.includes(1003) || existsSync(f.marker))
  assert.ok(!existsSync(f.marker), 'the refused /new must stay consumed after upgrade')
  assert.equal(readFileSync(f.pin, 'utf8'), oldPin)
  assert.equal(f.posts.length, 1)

  // Only a new command can start a fresh session. It gets only the new question.
  f.rows.push(message(1004, '/new', command), message(1005, 'fresh question'))
  for (const socket of f.io.of('/').sockets.values()) socket.conn.close()
  await f.until(() => f.posts.length === 2)
  assert.match(f.posts[1]!, /fresh session/)
  assert.ok(existsSync(f.marker))
  assert.deepEqual(await f.start(), [1005])
})

test('an acknowledged question after a refused /new is delivered once across upgrade', opts, async t => {
  const f = await fixture(t)
  writeFileSync(f.supervisor, JSON.stringify({ pid: process.pid, capabilities: ['relaunch'] }))
  f.rows.push(message(1000, '/new', command), message(1001, 'still here?'))
  const cards = await f.start()
  await f.until(() => f.posts.length > 0 && cards.length > 0)
  await f.ack()
  await f.until(() => f.savedCursor() >= 1001)
  await f.stop()
  writeFileSync(f.supervisor, supervisorFileBody(process.pid, new Date().toISOString()))
  f.rows.push(message(1003, 'after upgrade'))
  const resumed = await f.start()
  await f.until(() => resumed.includes(1003))
  assert.deepEqual([...cards, ...resumed], [1001, 1003])
  assert.equal(readFileSync(f.pin, 'utf8'), oldPin)
  assert.ok(!existsSync(f.marker))
  assert.equal(f.posts.length, 1)
})

test('plain tmux refuses /new without clearing the question that follows it', {
  ...opts, skip: opts.skip || (process.platform === 'win32' && 'tmux is POSIX only'),
}, async t => {
  const f = await fixture(t)
  rmSync(f.supervisor)
  f.rows.push(message(1000, '/new', command), message(1001, 'still here?'))
  const cards = await f.start({ tmux: true })
  await f.until(() => f.posts.length > 0 && cards.length > 0)
  const log = join(f.home, 'tmux.log')
  assert.deepEqual(cards, [1001])
  assert.doesNotMatch(existsSync(log) ? readFileSync(log, 'utf8') : '', /send-keys/)
  assert.match(f.posts[0]!, /\/new.*hoai.*\/clear/i)
  assert.equal(readFileSync(f.pin, 'utf8'), oldPin)
  assert.ok(!existsSync(f.marker))
})

test('boot refuses a non-owner and never forwards the command to the model', opts, async t => {
  const f = await fixture(t)
  f.rows.push(message(1000, '/new', { ...command, senderUserId: 'guest' }), message(1001, 'still here?'))
  const cards = await f.start()
  await f.until(() => f.posts.length > 0 && cards.length > 0)
  assert.match(f.posts[0]!, /only the owner/i)
  assert.deepEqual(cards, [1001])
  assert.equal(readFileSync(f.pin, 'utf8'), oldPin)
  assert.ok(!existsSync(f.marker))
})

test('reconnect /new cuts off pre-reset rows despite a stale cursor, restart recovery and delayed socket replay', opts, async t => {
  const f = await fixture(t)
  const old = await f.start()
  f.rows.push(message(1000, 'BEFORE-reset'), message(1001, '/new', command), message(1002, 'AFTER-reset'))
  for (const socket of f.io.of('/').sockets.values()) socket.conn.close()
  await f.until(() => f.posts.length > 0)
  assert.deepEqual(old, [1000])
  assert.equal(f.rows.at(-1)?.id, 1003)
  const fresh = await f.start()
  assert.deepEqual(fresh, [1002])
  f.io.emit('inbound_message', { ...f.rows[0], assistantId, messageId: 1000 })
  f.io.emit('inbound_message', { ...message(1004, 'live'), assistantId, messageId: 1004 })
  await f.until(() => fresh.includes(1004))
  assert.deepEqual(fresh, [1002, 1004])
  await f.stop()
  f.rows.pop() // A restart before the acknowledgement reached history.
  f.cursor(1002)
  assert.deepEqual(await f.start(), [1002])
  assert.equal(f.posts.length, 1)
})

test('a stamped follow-up stays replayable across /new without a saved chat cursor', opts, async t => {
  const f = await fixture(t, true)
  const old = await f.start()
  f.io.emit('update_state', { assistantId, streamEpoch, seq: 0 })
  f.rows.push(message(1000, '/new', command), message(1001, 'AFTER-question'))
  for (const row of f.rows) f.update(row, true)
  await f.until(() => f.posts.length > 0 && f.seq() >= 1)
  await f.stop()
  assert.deepEqual(old, [])
  assert.equal(f.rows.at(-1)?.id, 1002)
  const saved = f.seq()
  f.since.length = 0
  const fresh = await f.start()
  assert.deepEqual({ saved, firstRequest: f.since[0], fresh, resumed: f.seq() },
    { saved: 1, firstRequest: 1, fresh: [1001], resumed: 2 })
  assert.equal(f.posts.length, 1)
})

test('a boot difference containing only stream rows retries past /new on the next boot', opts, async t => {
  const f = await fixture(t, true)
  await f.start()
  await f.stop()
  f.update(message(1000, '', command))
  f.update(message(1001, 'stream only'))
  const old = await f.start()
  await f.until(() => f.posts.length > 0)
  assert.deepEqual(old, [])
  assert.ok(f.seq() < 2)
  await f.stop()
  f.rows.length = 0 // no history projection yet, even for the acknowledgement
  assert.deepEqual(await f.start(), [1001])
  assert.equal(f.seq(), 2)
  assert.equal(f.posts.length, 1)
})

for (const format of ['empty body', 'milliseconds', 'ISO timestamp']) {
  test('updates endpoint replays /new with ' + format, opts, async t => {
    const f = await fixture(t, true)
    const cards = await f.start()
    f.update(message(1000, format === 'empty body' ? '' : '/new', {
      ...command, sentDate: format === 'milliseconds' ? Date.now() : new Date().toISOString(),
    }))
    f.io.emit('update_state', { assistantId, streamEpoch, seq: 1 })
    await f.until(() => f.seq() === 1)
    assert.ok(existsSync(f.marker), 'replay must request a restart before advancing')
    await f.until(() => f.posts.length > 0)
    assert.match(f.posts[0]!, /fresh session/)
    assert.deepEqual(cards, [])
  })
}
