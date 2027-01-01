// The feed tools and mission_id through the real daemon: stdio, socket, private hooks and pairing headers against a
// loopback server. All names are invented.
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Server } from 'socket.io'
import { appendEvent } from '../bin/hoai-hook.mjs'
import { recordPrivateBoundary } from '../bin/hoai-private-turn-hook.mjs'
import { SessionTranscriptBinder } from '../lib/session-binding.ts'
import { renderChannel } from './helpers/private-turn-host.ts'

const ASSISTANT = 7, OWN_CHAT = 21, THEIR_CHAT = 22
const OWNER = 'user_owner', RECIPIENT = 'user_recipient'
const card = { key: 'k1', kind: 'know', topic: 'Bills', title: 'The water bill is due on Friday', body: 'It is 40.', reason: 'You asked me to watch your bills.' }
const two = [{ label: 'Yes', value: 'yes' }, { label: 'No', value: 'no' }]
const about = (missionId: number) => ({ source: 'job-question', title: 'Question', payload: { missionId } })

async function until(done: () => boolean, what: string) {
  const deadline = Date.now() + 20000
  while (!done() && Date.now() < deadline) await pause(25)
  assert.ok(done(), `timed out waiting for ${what}`)
}

type Sent = { method: string, path: string, body: any, headers: Record<string, unknown> }

async function daemon(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'feed-mcp-')))
  const home = join(root, 'home'), folder = join(root, 'work')
  const pairingToken = randomUUID()
  const sent: Sent[] = []
  const state = { capabilities: undefined as string[] | undefined, feed: { status: 200, data: {} as unknown } }
  let nextId = 500
  const http = createServer((req, res) => {
    const path = new URL(req.url!, 'http://localhost').pathname.replace('/api/v1/', '')
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      const body = raw.startsWith('{') ? JSON.parse(raw) : null
      if (path.endsWith('integrations/heartbeat')) state.capabilities = body?.capabilities ?? state.capabilities
      const feed = path.includes('/feed/')
      const write = req.method === 'POST' && (path === 'messages' || path === 'send-message')
      if (feed || write) sent.push({ method: req.method!, path, body, headers: req.headers })
      const id = ++nextId
      const data = feed ? state.feed.data
        : path === 'send-message' ? { message: { id, chatId: body?.chatId } }
        : write ? { id, askId: 'ask-1', approvalMeta: body?.approvalMeta }
        : path.endsWith('peers/inbox') ? { chats: [
            { id: OWN_CHAT, assistantId: ASSISTANT, kind: 'main', userId: OWNER },
            { id: THEIR_CHAT, assistantId: ASSISTANT, kind: 'main', userId: RECIPIENT },
          ] }
        : path.endsWith('/messages') ? { messages: [] }
        : path.endsWith('/meetings') || path.endsWith('/scheduled-tasks/agent') ? []
        : {}
      res.writeHead(feed ? state.feed.status : 200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(data))
    })
  })
  const io = new Server(http)
  const client = new Client({ name: 'feed-test', version: '1' })
  t.after(async () => {
    try { await client.close() } finally {
      await new Promise<void>(done => { io.close(() => done()); http.closeAllConnections() })
      rmSync(root, { recursive: true, force: true })
    }
  })
  await new Promise<void>(ok => http.listen(0, '127.0.0.1', ok))
  const address = http.address()
  assert.ok(address && typeof address !== 'string')
  const dir = join(home, '.bgos-agent')
  mkdirSync(dir, { recursive: true })
  mkdirSync(folder)
  writeFileSync(join(dir, `credentials-${ASSISTANT}.json`), JSON.stringify({
    backendUrl: `http://127.0.0.1:${address.port}/api/v1`, pairingToken, pairingId: 1, userId: OWNER,
    assistantId: ASSISTANT, homeDir: folder, homeSource: 'pairing',
  }))
  writeFileSync(join(folder, '.bgos-agent-id'), String(ASSISTANT))
  const bun = spawnSync('bun', ['-p', 'process.execPath'], { encoding: 'utf8' }).stdout.trim()
  const transport = new StdioClientTransport({
    command: bun, args: [resolve(import.meta.dirname, '../server.ts')], cwd: folder, stderr: 'pipe',
    env: {
      PATH: [dirname(bun), dirname(process.execPath)].join(delimiter), HOME: home, USERPROFILE: home,
      APPDATA: home, LOCALAPPDATA: home, TMPDIR: root, TMP: root, TEMP: root,
      CLAUDE_PLUGIN_ROOT: resolve(import.meta.dirname, '..'), CLAUDE_CONFIG_DIR: join(home, '.claude'),
      CLAUDE_CODE_EXECPATH: join(root, 'absent'), BGOS_LAUNCH_CWD: folder, CLAUDE_PROJECT_DIR: folder,
      BGOS_AUTO_UPDATE: 'disabled', HOAI_BROWSER_HOST: 'off', BGOS_BOOT_HELLO: 'off', BGOS_AUTO_APPROVE: 'false',
    },
  })
  let log = ''
  const cards: { content: string, meta: Record<string, unknown> }[] = []
  transport.stderr?.on('data', chunk => { log += String(chunk) })
  client.fallbackNotificationHandler = async n => {
    if (n.method === 'notifications/claude/channel') cards.push(n.params as (typeof cards)[number])
  }
  await client.connect(transport)
  await until(() => state.capabilities !== undefined && io.sockets.sockets.size > 0 && log.includes('startup complete: polling armed'), 'the daemon')

  const session = randomUUID()
  const project = new SessionTranscriptBinder(folder, { claudeHome: join(home, '.claude') }).projectDirectory
  mkdirSync(project, { recursive: true })
  const transcript = join(project, `${session}.jsonl`)
  writeFileSync(transcript, '')
  const env = { BGOS_PLUGIN_STATE_DIR: join(home, '.bgos-plugin-state'), CLAUDE_PROJECT_DIR: folder }
  let messageId = 9000
  const hook = (event: Record<string, unknown>) => {
    const payload = { session_id: session, cwd: folder, transcript_path: transcript, ...event }
    recordPrivateBoundary(payload, env)
    appendEvent(payload, { env, startedAt: Date.now() })
  }
  const admitted = () => log.split('admitted its sender').length - 1
  /** One message as the socket delivers it, then the prompt the CLI runs for it. */
  const turn = async (words: string, frame: Record<string, unknown>) => {
    const before = admitted()
    io.emit('inbound_message', { assistantId: ASSISTANT, userId: OWNER, chatId: OWN_CHAT, messageId: ++messageId, text: words, files: [], ...frame })
    const mine = () => cards.find(one => one.content.includes(words))
    await until(() => mine() !== undefined, `the card of "${words}"`)
    hook({ hook_event_name: 'UserPromptSubmit', prompt_id: randomUUID(), prompt: renderChannel(mine()!.content, mine()!.meta as Record<string, string>) })
    await until(() => admitted() > before, `the turn of "${words}"`)
  }
  const wake = (words: string, payload: Record<string, unknown>) => turn(words, {
    senderType: 'system', messageType: 'event',
    eventMeta: { source: 'scheduler', title: words, payload: { ...payload, actingUserId: OWNER } },
  })
  const call = async (name: string, args: Record<string, unknown>) => {
    const from = sent.length
    const result = await client.callTool({ name, arguments: args }) as { content: { text: string }[], isError?: boolean }
    return { text: result.content[0]!.text, isError: result.isError === true, sent: sent.slice(from) }
  }
  return { client, state, sent, cards, pairingToken, turn, wake, call, stop: () => hook({ hook_event_name: 'Stop', stop_hook_active: false }), log: () => log }
}

test('the owner posts to the feed on a look, a recipient and an unproven turn never do, and feed_off is said once', async t => {
  const d = await daemon(t)
  const { tools } = await d.client.listTools()
  assert.deepEqual(tools.map(tool => tool.name).filter(name => name.startsWith('feed_')), ['feed_post_card', 'feed_update_card'])
  assert.ok(d.state.capabilities?.includes('personal_feed'), 'the heartbeat declares the feed tools')

  assert.equal((await d.call('feed_post_card', card)).isError, true, 'no turn, no card')
  await d.turn('hello from a recipient', { chatId: THEIR_CHAT, userId: RECIPIENT, senderType: 'user', messageType: 'text', sender: { userId: RECIPIENT, displayName: 'Sam', relationship: 'recipient' } })
  for (const [name, args] of [['feed_post_card', card], ['feed_update_card', { cardId: 31, done: true }]] as const) {
    assert.match((await d.call(name, args)).text, /your owner's alone/)
  }
  assert.equal(d.sent.length, 0)
  d.stop()

  await d.wake('Your first look of the day', { kind: 'proactive_check_in' })
  d.state.feed.data = { ok: true, cardId: 31, cardsToday: 1, line: 'Saved. This is card 1 of 8 for today.' }
  const posted = await d.call('feed_post_card', card)
  assert.equal(posted.text, 'Saved. This is card 1 of 8 for today.\nCard id: 31')
  assert.deepEqual(posted.sent.map(({ method, path, body }) => ({ method, path, body })), [
    { method: 'POST', path: `integrations/assistants/${ASSISTANT}/feed/cards`, body: card },
  ])
  assert.equal(posted.sent[0]!.headers['x-bgos-pairing'], d.pairingToken)
  assert.equal(posted.sent[0]!.headers['x-bgos-acting-user'], undefined)
  const updated = await d.call('feed_update_card', { cardId: 31, done: true })
  assert.deepEqual([updated.sent[0]!.method, updated.sent[0]!.path], ['PATCH', `integrations/assistants/${ASSISTANT}/feed/cards/31`])

  const off = { ok: false, code: 'feed_off', line: 'The feed is not on for you. Nothing was saved.' }
  d.state.feed.data = off
  const first = await d.call('feed_post_card', { ...card, key: 'k2' })
  const again = await d.call('feed_update_card', { cardId: 31, done: true })
  assert.deepEqual([first.text, first.sent.length, again.text, again.sent.length], [off.line, 1, off.line, 0])
  // Every value the session was sent beside its cards is a string.
  assert.ok(d.cards.length >= 2)
  for (const { meta } of d.cards) for (const [name, value] of Object.entries(meta)) assert.equal(typeof value, 'string', name)
  assert.ok(!d.log().includes(card.title), 'no word of a card is logged')
})

test('what the agent asks about a mission names it on its row, and an approval names the one mission of its turn', async t => {
  const d = await daemon(t)
  await d.wake('Sam said yes to the clay class', { kind: 'personal_feed_yes', cardId: 31, missionId: 541 })
  const chat_id = String(OWN_CHAT)
  const questions = [{ text: 'Which day?', options: two }, { text: 'Which time?', options: two }]

  const asked = await d.call('ask_user_input', { chat_id, wait_seconds: 0, questions, mission_id: 541 })
  assert.deepEqual(asked.sent.map(row => row.body.eventMeta), [about(541), about(541)], 'every row of the carousel')
  const bare = await d.call('ask_user_input', { chat_id, wait_seconds: 0, questions })
  assert.deepEqual(bare.sent.map(row => 'eventMeta' in row.body), [false, false])

  const buttons = await d.call('reply', { chat_id, text: 'Shall I book it?', buttons: two, mission_id: 541 })
  assert.deepEqual([buttons.sent[0]!.path, buttons.sent[0]!.body.eventMeta], ['send-message', about(541)])
  const plain = await d.call('reply', { chat_id, text: 'It is booked.', mission_id: 541 })
  assert.ok(!('eventMeta' in plain.sent[0]!.body), 'a reply that asks nothing is ordinary words')

  const plan = await d.call('propose_plan', { chat_id, title: 'Book the class', steps: [{ text: 'Book' }], mission_id: 541 })
  assert.equal(plan.sent[0]!.body.eventMeta.payload.missionId, 541)
  assert.equal(plan.sent[0]!.body.eventMeta.payload.kind, 'plan_card')

  for (const [name, args] of [
    ['ask_user_input', { chat_id, wait_seconds: 0, questions }], ['reply', { chat_id, text: 'Shall I?', buttons: two }],
    ['propose_plan', { chat_id, title: 'Book', steps: [{ text: 'Book' }] }],
  ] as const) {
    const refused = await d.call(name, { ...args, mission_id: '541' })
    assert.deepEqual([refused.isError, refused.sent.length], [true, 0], name)
    assert.match(refused.text, /mission_id/)
  }

  const approval = async (request_id: string) => {
    const from = d.sent.length
    await d.client.notification({
      method: 'notifications/claude/channel/permission_request',
      params: { request_id, tool_name: 'Bash', description: 'List the files', input_preview: '{"command":"ls"}' },
    } as never)
    await until(() => d.sent.slice(from).some(row => row.body.messageType === 'approval_request'), 'the approval card')
    return d.sent.slice(from).find(row => row.body.messageType === 'approval_request')!.body
  }
  const own = await approval('abcde')
  assert.deepEqual(own.eventMeta, about(541))
  assert.equal(own.approvalMeta.request_id, 'abcde')

  // A second mission in the same turn: the card names neither.
  await d.call('reply', { chat_id, text: 'And the other one?', buttons: two, mission_id: 542 })
  assert.ok(!('eventMeta' in await approval('abcdf')))
  d.stop()
  await d.wake('Your next look', { kind: 'proactive_check_in' })
  assert.ok(!('eventMeta' in await approval('abcdg')), 'the next turn names no mission')
})
