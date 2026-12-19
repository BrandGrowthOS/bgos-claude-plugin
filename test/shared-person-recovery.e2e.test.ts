import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { noteBrowserDiscarded } from '../lib/person-access.mjs'
import { laneDaemonEnv, lanePaths } from '../lib/lane-core.mjs'
import { ASSISTANT, FRIEND, OWNER, ROOT, LANES_SKIP, startDaemon, startPretendServer, until, liveMessage, storedMessage, react, answerRow, postButtons, type Note, type PretendServer } from './helpers/shared-agent-daemon.ts'

const lane = 'person:' + FRIEND
const ownerChat = 501
const chatId = 601
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const row = (id: number, chat = chatId) => ({ id, chatId: chat, by: FRIEND, text: 'private fixture ' + id, standing: 'shared_recipient' })
const ids = (notes: Note[]) => notes.map(n => Number(n.meta.message_id))
const options = { skip: LANES_SKIP, timeout: 60_000 }

async function person(server: PretendServer, root: string) {
  const home = join(root, 'home')
  const p = lanePaths({ home, assistantId: String(ASSISTANT), userId: FRIEND })
  for (const dir of [p.workDir, p.stateDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(p.ticketPath, JSON.stringify({ laneTicket: 'lt_person_fixture', ticketExpiresAt: new Date(Date.now() + 120000).toISOString() }))
  const transport = new StdioClientTransport({ command: 'bun', args: [join(ROOT, 'lane-server.ts')], cwd: p.workDir, stderr: 'pipe',
    env: { ...laneDaemonEnv({ assistantId: ASSISTANT, userId: FRIEND, workDir: p.workDir, laneDir: p.laneDir, stateDir: p.stateDir, backendUrl: server.url.replace('/api/v1', ''), loginMode: 'inherit' }),
      HOME: home, TMPDIR: root, PATH: process.env.PATH!, HOAI_LANE_LAUNCH_POLICY: JSON.stringify({ v: 1, browser: true }) } })
  const client = new Client({ name: 'fixture', version: '1' }, { capabilities: {} })
  const notes: Note[] = []
  client.fallbackNotificationHandler = async n => {
    if (n.method === 'notifications/claude/channel') notes.push(n.params as unknown as Note)
  }
  await client.connect(transport)
  await client.listTools()
  await until(() => server.connected() === 2, 'both sockets', 8000)
  return { client, notes }
}

async function rig(t: TestContext) {
  const server = await startPretendServer({ lanesOn: true, inbox: [
    { id: ownerChat, assistantId: ASSISTANT, kind: 'main', userId: OWNER },
    { id: chatId, assistantId: ASSISTANT, kind: 'main', userId: FRIEND },
  ] })
  const owner = await startDaemon(server, { cursors: { [chatId]: 900 } })
  server.laneRows.push({ ...storedMessage({ ...row(901), lane }), created_at: new Date().toISOString() })
  const friend = await person(server, owner.root)
  const r = { owner, friend, server }
  t.after(async () => { await friend.client.close(); await r.owner.stop(); await server.close() })
  await until(() => ids(friend.notes).includes(901), 'person poll', 8000)
  return r
}

test('one person poll, message, edit, reaction and button answer and no owner copies', options, async t => {
  const { owner, server, friend } = await rig(t)
  const original = liveMessage({ ...row(1001), lane })
  const edit = { ...original, editedAt: new Date().toISOString(), text: 'replacement' }
  for (let i = 0; i < 2; i++) server.emit('inbound_message', original)
  server.emit('message_edited', edit)
  server.emit('inbound_message', edit)
  for (let i = 0; i < 2; i++) {
    react(server, { ...row(1003), lane })
    server.emit('buttons_answered', { ...liveMessage({ ...row(1004), lane }), answerPayload: { answeredByUserId: FRIEND, buttonText: 'Yes', callbackData: 'yes' } })
  }
  await until(() => ids(friend.notes).includes(1004), 'the last action in this chat', 8000)
  await pause(750)
  assert.deepEqual([ids(owner.notes), ids(friend.notes)], [[], [901, 1001, 1001, 1003, 1004]])
  assert.match(friend.notes[2]!.content, /replacement/)
  assert.equal(friend.notes[2]!.meta.event_type, 'message_edited')
  assert.match(friend.notes.at(-1)!.content, /Yes/)
})

test('a waiting fill with two possible chats sends no notice and errors have fixed words', options, async t => {
  const { server, friend } = await rig(t)
  server.emit('inbound_message', liveMessage({ ...row(1001, 602), lane }))
  await until(() => friend.notes.length === 2, 'the second chat')
  const call = (name: string, args: any) => friend.client.callTool({ name, arguments: args })
  await call('reply', { chat_id: String(chatId), text: 'Working' })
  const result = await call('vault_fill', { sessionId: 'session', tabId: 'tab', origin: 'https://example.test', itemId: '2f1c3a4b-5d6e-4f70-8a9b-0c1d2e3f4a5b' })
  assert.match(JSON.stringify(result), /owner_denied/)
  const error = await call('browser_snapshot', {})
  assert.equal(error.isError, true)
  assert.deepEqual([server.sent.filter(s => s.path === 'send-message').map(s => s.body.chatId), JSON.stringify(error).includes('private fixture diagnostic')], [[chatId], false])
})

test('no answer holds only this chat through restart, then a confirmed destination receives it once', options, async t => {
  const r = await rig(t)
  const { server, friend } = r
  server.stateReply = (_, res) => { res.writeHead(503); res.end() }
  server.ownerOnly('inbound_message', liveMessage(row(1001)))
  server.ownerOnly('inbound_message', liveMessage(row(1002)))
  server.ownerOnly('inbound_message', liveMessage({ ...row(1003, ownerChat), by: OWNER, standing: 'owner' }))
  await until(() => ids(r.owner.notes).includes(1003), 'independent owner chat')
  await pause(500)
  const before = ids(r.owner.notes)
  const root = r.owner.root
  await r.owner.stop(true)
  server.lanesOn = false
  r.owner = await startDaemon(server, { root })
  server.ownerOnly('inbound_message', liveMessage(row(1004)))
  await pause(500)
  assert.deepEqual([before, ids(r.owner.notes), ids(friend.notes)], [[1003], [], [901]])
  server.lanesOn = true
  server.stateReply = undefined
  for (const id of [1001, 1002, 1004]) server.rows.push(storedMessage({ ...row(id), lane }))
  await until(() => friend.notes.length >= 4, 'person pickup from corrected history', 15000)
  assert.deepEqual([ids(r.owner.notes), ids(friend.notes)], [[], [901, 1001, 1002, 1004]])
})

test('a delayed first state read cannot reverse two messages when switching off', options, async t => {
  const { owner, server, friend } = await rig(t)
  let calls = 0
  server.stateReply = (_, res) => { setTimeout(() => { res.writeHead(404); res.end('{}') }, calls++ ? 0 : 600) }
  for (const id of [1001, 1002]) server.ownerOnly('inbound_message', liveMessage(row(id)))
  await until(() => owner.notes.length >= 2, 'ordered legacy messages', 5000)
  assert.deepEqual([ids(owner.notes), ids(friend.notes)], [[1001, 1002], [901]])
})

test('a reaction and a card alone discover a switch off', options, async t => {
  const { owner, server, friend } = await rig(t)
  const card = await postButtons(server, owner, chatId, 'Continue?')
  server.lanesOn = false
  react(server, row(1001))
  answerRow(card, 0, FRIEND, 'shared_recipient')
  await pause(4500)
  assert.deepEqual([ids(owner.notes), ids(friend.notes)], [[1001, card.id], [901]])
})

test('invalid, unchanged and interrupted state responses never release private rows', options, async t => {
  const { owner, server, friend } = await rig(t)
  const replies = [200, 304, 200, 503, 0]
  server.stateReply = (_, res) => {
    const status = replies.shift() ?? 503
    if (!status) { res.destroy(); return }
    res.writeHead(status, { ETag: '"same"', 'content-type': 'application/json' })
    res.end(JSON.stringify(replies.length === 4 ? { assistants: [{ assistantId: ASSISTANT, lanesOn: true }] } : {}))
  }
  for (let i = 0; i < 6; i++) {
    server.ownerOnly('inbound_message', liveMessage({ ...row(1010 + i, 610 + i), ...(i === 4 ? { standing: undefined } : {}), ...(i === 5 ? { lane: 'owner' } : {}) }))
    await pause(100)
  }
  // Force a real catch-up. A healthy socket can idle for a full sweep
  // between history reads, so a fixed sleep never proved this row was held.
  server.holdConnections(true)
  server.cut()
  server.rows.push(storedMessage(row(1020)))
  const file = join(owner.root, 'home', '.bgos-agent', String(ASSISTANT), 'lane-delivery', 'delivery.json')
  await until(() => JSON.parse(readFileSync(file, 'utf8')).rows.some((entry: any) => entry.messageId === 1020), 'poll row on the durable line', 14000)
  server.holdConnections(false)
  await until(() => server.connected() === 2 && !replies.length, 'both sessions reconnected and fault sequence complete', 12000)
  assert.deepEqual([ids(owner.notes), ids(friend.notes)], [[], [901]])
  server.stateReply = undefined
  server.lanesOn = false
  await until(() => owner.notes.length >= 7, 'a valid off answer releases all rows', 15000)
    .catch(() => assert.fail('released ids ' + JSON.stringify(ids(owner.notes))))
  assert.deepEqual(ids(owner.notes).sort(), [1010, 1011, 1012, 1013, 1014, 1015, 1020])
})

test('an interrupted state read holds text, edits and reactions together until switch-off', options, async t => {
  const { owner, server, friend } = await rig(t)
  server.stateReply = (_, res) => { res.writeHead(503); res.end() }
  const original = liveMessage(row(1100))
  const edited = { ...original, editedAt: new Date(Date.now() + 1000).toISOString(), text: 'corrected fixture' }
  server.ownerOnly('inbound_message', original)
  server.ownerOnly('message_edited', edited)
  server.ownerOnly('message_edited', edited)
  react(server, row(1101))
  server.ownerOnly('inbound_message', liveMessage(row(1102)))
  await pause(700)
  assert.deepEqual([ids(owner.notes), ids(friend.notes)], [[], [901]])
  server.stateReply = undefined
  server.lanesOn = false
  await until(() => ids(owner.notes).includes(1102), 'ordered release', 12000)
  assert.deepEqual([ids(owner.notes), ids(friend.notes)], [[1100, 1100, 1101, 1102], [901]])
  assert.equal(owner.notes[1]?.meta.event_type, 'message_edited')
  assert.match(owner.notes[1]!.content, /corrected fixture/)
})

test('verified owner thread frames receive one owner answer and a discarded browser gives one person notice', options, async t => {
  const { server, owner, friend } = await rig(t)
  const target = { agentRoot: join(owner.root, 'home', '.bgos-agent'), assistantId: ASSISTANT, userId: FRIEND }
  noteBrowserDiscarded(target)
  for (const op of ['thread_close', 'thread_turn']) {
    // An incomplete turn gets a refusal without launching a thread process.
    server.emit('voice_rpc', { rpcId: 'fixture-' + op, op, assistantId: ASSISTANT, actorUserId: OWNER, payload: {} })
  }
  const responses = () => server.sent.filter(s => s.path.includes('voice-rpc/fixture-') && s.path.endsWith('/result'))
  const notices = () => server.sent.filter(s => s.path === 'send-message' && s.body.text.includes('other sign-ins'))
  await until(() => notices().length > 0 && responses().length >= 2, 'thread answers and browser notice', 8000)
  await pause(650)
  assert.deepEqual(responses().map(s => s.person), [false, false])
  assert.deepEqual(notices().map(s => [s.person, s.body.chatId]), [[true, chatId]])
  assert.deepEqual([ids(owner.notes), ids(friend.notes)], [[], [901]])
})

test('a later stamped socket message cannot pass a private row waiting on history', options, async t => {
  const { server, owner, friend } = await rig(t)
  server.stateReply = (_, res) => { res.writeHead(503); res.end() }
  server.ownerOnly('inbound_message', liveMessage(row(1200)))
  await until(() => server.requests.includes('GET integrations/lanes/state'), 'first retry')
  server.emit('inbound_message', liveMessage({ ...row(1201), lane }))
  await pause(400)
  assert.deepEqual([ids(owner.notes), ids(friend.notes)], [[], [901]])
  server.rows.push(storedMessage({ ...row(1200), lane }))
  await until(() => friend.notes.length >= 3, 'both messages placed', 12000)
  await pause(700)
  assert.deepEqual([ids(owner.notes), ids(friend.notes)], [[], [901, 1200, 1201]])
})

test('a corrected row handed over as a message arrives before the next message', options, async t => {
  const { server, owner, friend } = await rig(t)
  server.ownerOnly('inbound_message', { ...liveMessage({ ...row(1300), lane }), editedAt: new Date().toISOString() })
  server.ownerOnly('inbound_message', liveMessage({ ...row(1301), lane }))
  await until(() => friend.notes.length >= 3, 'both handoffs', 12000)
  assert.deepEqual([ids(owner.notes), ids(friend.notes)], [[], [901, 1300, 1301]])
  assert.equal(friend.notes[1]?.meta.event_type, 'message_edited')
})
