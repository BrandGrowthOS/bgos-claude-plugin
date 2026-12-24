import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { noteBrowserDiscarded } from '../lib/person-access.mjs'
import { laneDaemonEnv, lanePaths } from '../lib/lane-core.mjs'
import { ASSISTANT, FRIEND, MEMBER, OWNER, ROOT, LANES_SKIP, startDaemon, startPretendServer, until, liveMessage, storedMessage, edit, react, answerRow, postButtons, type Daemon, type Note, type PretendServer } from './helpers/shared-agent-daemon.ts'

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
  try {
    await client.connect(transport)
    await client.listTools()
    await until(() => server.connected() === 2, 'both sockets', 8000)
  } catch (err) {
    // A process left behind keeps this file from ending.
    await client.close().catch(() => {})
    throw err
  }
  return { client, notes, paths: p }
}

async function rig(t: TestContext, lanesOn = true) {
  const server = await startPretendServer({ lanesOn, inbox: [
    { id: ownerChat, assistantId: ASSISTANT, kind: 'main', userId: OWNER },
    { id: chatId, assistantId: ASSISTANT, kind: 'main', userId: FRIEND },
  ] })
  // Before anything starts, so a start that fails or runs out of time leaves no process behind either.
  const r = { server } as { server: PretendServer; owner: Daemon; friend: Awaited<ReturnType<typeof person>> }
  t.after(async () => { await r.friend?.client.close(); await r.owner?.stop(); await server.close() })
  r.owner = await startDaemon(server, { cursors: { [chatId]: 900 } })
  server.laneRows.push({ ...storedMessage({ ...row(901), lane }), created_at: new Date().toISOString() })
  r.friend = await person(server, r.owner.root)
  await until(() => ids(r.friend.notes).includes(901), 'person poll', 8000)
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

const positions = (root: string) => join(root, 'home', '.bgos-agent', String(ASSISTANT), 'lane-delivery')
const waitFile = (root: string) => join(positions(root), chatId + '.wait')
const retry = 'Your last message did not reach the agent. Please send it again.'
const laneRow = (id: number, by = FRIEND) => ({ ...storedMessage({ ...row(id), by, lane }), created_at: new Date().toISOString() })
const unavailable: PretendServer['stateReply'] = (_, res) => { res.writeHead(503); res.end() }
function store(server: PretendServer, id: number) {
  server.rows.push(storedMessage(row(id)))
  server.ownerOnly('inbound_message', liveMessage(row(id)))
}

async function reconnect(server: PretendServer) {
  const before = server.connections()
  server.cut()
  await until(() => server.connections() > before && server.connected() === 2, 'both sockets again', 12000)
}

for (const deleted of [false, true]) test('a person reads independently after a failed check, deleted=' + deleted, options, async t => {
  const { owner, friend, server } = await rig(t)
  server.stateReply = unavailable
  server.ownerOnly('inbound_message', liveMessage(row(1001)))
  await pause(350)
  server.stateReply = undefined
  if (!deleted) server.laneRows.push(laneRow(1001))
  else server.emit('message_deleted', { assistantId: ASSISTANT, chatId, messageId: 1001 })
  if (deleted) await reconnect(server)
  else await until(() => ids(friend.notes).includes(1001), 'the regular person poll without reconnecting', 38000)
  for (const id of [1002, 1003]) server.emit('inbound_message', liveMessage({ ...row(id), lane }))
  await until(() => ids(friend.notes).includes(1003), 'later messages', 5000)
  await pause(400)
  assert.deepEqual(ids(friend.notes), deleted ? [901, 1002, 1003] : [901, 1001, 1002, 1003])
  assert.deepEqual(ids(owner.notes), [])
  assert.ok(!existsSync(waitFile(owner.root)))
  assert.ok(!existsSync(join(positions(owner.root), 'delivery.json')))
})

test('a stopped person gets one resend notice per switch and the next messages go through', options, async t => {
  const r = await rig(t)
  const { server, friend } = r
  await friend.client.close()
  const notices = () => server.sent.filter(s => s.body.text === retry).map(s => s.body.chatId)
  for (const start of [1001, 1011]) {
    server.lanesOn = true
    server.emit('lanes_state', { assistants: [{ assistantId: ASSISTANT, lanesOn: true }] })
    const message = liveMessage({ ...row(start), lane })
    server.ownerOnly('inbound_message', message)
    server.ownerOnly('inbound_message', message)
    await pause(250)
    // A history read might not carry the live stamp.
    server.rows.push(storedMessage(row(start)))
    server.lanesOn = false
    for (const id of [start + 1, start + 2, start + 3]) store(server, id)
    await until(() => ids(r.owner.notes).includes(start + 3), 'ordinary messages after switch', 4500)
    await until(() => notices().length === (start === 1001 ? 1 : 2), 'one notice per switch', 4000)
    assert.deepEqual(ids(r.owner.notes), [start + 1, start + 2, start + 3])
    const root = r.owner.root
    await until(() => Number(readFileSync(join(positions(root), chatId + '.stamp'), 'utf8')) === -start, 'the notice saved as sent')
    await r.owner.stop(true)
    r.owner = await startDaemon(server, { root })
    server.cut()
    await until(() => server.connected() === 1, 'owner reconnect')
    await pause(500)
    assert.ok(!ids(r.owner.notes).includes(start))
    r.owner.notes.length = 0
  }
  assert.deepEqual(notices(), [chatId, chatId])
})

test('a person who took the private message needs no resend notice', options, async t => {
  const { server, friend, owner } = await rig(t)
  server.emit('inbound_message', liveMessage({ ...row(1001), lane }))
  await until(() => ids(friend.notes).includes(1001), 'delivered')
  server.lanesOn = false
  store(server, 1002)
  await until(() => ids(owner.notes).includes(1002), 'first ordinary message', 5000)
  await pause(400)
  assert.deepEqual(ids(owner.notes), [1002])
  assert.ok(!server.sent.some(s => s.body.text === retry))
})

test('a forward seen only by the person stays private in unstamped history after reconnect', options, async t => {
  const { server, owner, friend } = await rig(t)
  server.laneRows.push(laneRow(1001, OWNER))
  await reconnect(server)
  await until(() => ids(friend.notes).includes(1001), 'forward in the person list', 5000)
  server.lanesOn = false
  server.rows.push(storedMessage({ ...row(1001), by: OWNER }), storedMessage(row(1002)))
  await reconnect(server)
  await until(() => ids(owner.notes).includes(1002), 'ordinary message on the next connection', 12000)
  assert.deepEqual(ids(owner.notes), [1002])
  assert.ok(!server.sent.some(s => s.body.text === retry))
})

test('replay below a skipped message stays delivered and recovery uses the server copy', options, async t => {
  const { server, owner } = await rig(t, false)
  store(server, 1001)
  await until(() => ids(owner.notes).includes(1001), 'first ordinary row', 4000)
  server.emit('lanes_state', { assistants: [{ assistantId: ASSISTANT, lanesOn: true }] })
  server.stateReply = unavailable
  store(server, 1002)
  server.ownerOnly('inbound_message', liveMessage(row(1001)))
  store(server, 1003)
  await pause(450)
  assert.deepEqual(ids(owner.notes), [1001])
  server.rows.find(m => m.id === 1002)!.text = 'fresh from the server'
  server.stateReply = undefined
  await until(() => ids(owner.notes).includes(1003), 'in order from the server', 9000)
  await pause(300)
  assert.deepEqual(ids(owner.notes), [1001, 1002, 1003])
  assert.match(owner.notes[1]!.content, /fresh from the server/)
  assert.ok(server.reads.some(u => u.pathname.endsWith('/messages') && u.searchParams.get('afterId') === '1001'))
})

test('a delayed off answer reads past a deletion and delivers the remaining rows in order', options, async t => {
  const { server, owner } = await rig(t)
  server.stateReply = (_, res) => { setTimeout(() => { res.writeHead(404); res.end('{}') }, 600) }
  for (const id of [1001, 1002, 1003]) store(server, id)
  server.rows.splice(server.rows.findIndex(m => m.id === 1001), 1)
  await until(() => ids(owner.notes).includes(1003), 'the remaining rows', 5000)
  assert.deepEqual(ids(owner.notes), [1002, 1003])
})

test('an edit comes from history and a repeated live reaction is heard once after confirmation', options, async t => {
  const { server, owner } = await rig(t, false)
  store(server, 1001)
  await until(() => ids(owner.notes).includes(1001), 'original')
  server.stateReply = unavailable
  server.emit('lanes_state', { assistants: [] })
  edit(server, { ...row(1001), text: 'corrected fixture' })
  react(server, row(1002))
  await pause(500)
  assert.deepEqual(ids(owner.notes), [1001])
  server.stateReply = undefined
  server.emit('lanes_state', { assistants: [{ assistantId: ASSISTANT, lanesOn: false }] })
  await until(() => owner.notes.length >= 2, 'edit from the server', 5000)
  for (let i = 0; i < 2; i++) react(server, row(1002))
  await until(() => ids(owner.notes).includes(1002), 'live reaction')
  await pause(350)
  assert.deepEqual(ids(owner.notes), [1001, 1001, 1002])
  assert.equal(owner.notes[1]?.meta.event_type, 'message_edited')
  assert.match(owner.notes[1]!.content, /corrected fixture/)
})

test('an unknown destination leaves only the lowest position, warns both chats once and survives restart', options, async t => {
  const r = await rig(t)
  const { server } = r
  const root = r.owner.root
  server.stateReply = unavailable
  for (const id of [1002, 1001, 1003]) store(server, id)
  server.ownerOnly('inbound_message', liveMessage({ ...row(1004, ownerChat), by: OWNER, standing: 'owner' }))
  await until(() => ids(r.owner.notes).includes(1004), 'unrelated owner chat')
  await pause(400)
  assert.deepEqual(ids(r.owner.notes), [1004])
  assert.equal(Number(readFileSync(waitFile(root), 'utf8')), 1001)
  for (const f of readdirSync(positions(root), { withFileTypes: true })) {
    if (f.isFile()) assert.doesNotMatch(readFileSync(join(positions(root), f.name), 'utf8'), /private fixture|Sample Person|user_samplefriend/)
  }
  await r.owner.stop(true)
  const old = new Date(Date.now() - 601000)
  utimesSync(waitFile(root), old, old)
  server.lanesOn = false
  r.owner = await startDaemon(server, { root })
  const warnings = () => server.sent.filter(s => s.path === 'send-message')
  await until(() => existsSync(join(positions(root), chatId + '.person')), 'both fixed notices, saved as sent')
  await r.owner.stop(true)
  r.owner = await startDaemon(server, { root })
  await pause(700)
  assert.deepEqual(warnings().map(s => s.body.chatId).sort(), [ownerChat, chatId])
  for (const s of warnings()) assert.doesNotMatch(s.body.text, /fixture|user_|\d/)
  assert.deepEqual(ids(r.owner.notes), [])
  server.stateReply = undefined
  await until(() => ids(r.owner.notes).includes(1003), 'recovery after warning', 8000)
  assert.deepEqual(ids(r.owner.notes), [1001, 1002, 1003])
})

/** Stops the owner's daemon while the server still holds back the answer to the text just sent. */
async function stopBeforeReply(r: Awaited<ReturnType<typeof rig>>, sentSoFar: () => number, nth: number) {
  let answer!: () => void
  const held = new Promise<void>(ok => { answer = ok })
  r.server.beforeSendReply = () => sentSoFar() === nth ? held : undefined
  return async () => {
    await until(() => sentSoFar() === nth, 'text ' + nth + ' at the server', 8000)
    const stopped = r.owner.stop(true)
    await pause(300)
    answer()
    await stopped
    assert.equal(sentSoFar(), nth, 'a stopping agent starts no other text')
    r.server.beforeSendReply = undefined
  }
}

for (const nth of [1, 2]) test('a stop before the answer to sharing notice ' + nth + ' arrives does not send it again', options, async t => {
  const r = await rig(t)
  const { server } = r
  const root = r.owner.root
  server.stateReply = unavailable
  store(server, 1001)
  await until(() => existsSync(waitFile(root)), 'the saved position')
  await r.owner.stop(true)
  const old = new Date(Date.now() - 601000)
  utimesSync(waitFile(root), old, old)
  // The connection no longer says that sharing is on, and the question about it gets no answer.
  server.lanesOn = false
  const warned =() => server.sent.filter(s => s.path === 'send-message').map(s => s.body.chatId)
  const stop = await stopBeforeReply(r, () => warned().length, nth)
  r.owner = await startDaemon(server, { root })
  await stop()
  r.owner = await startDaemon(server, { root })
  await until(() => existsSync(join(positions(root), chatId + '.person')), 'both notices saved as sent', 8000)
  await pause(700)
  assert.deepEqual(warned(), [ownerChat, chatId])
})

test('a stop before the answer to a resend notice arrives does not send it again', options, async t => {
  const r = await rig(t)
  const { server } = r
  const root = r.owner.root
  await r.friend.client.close()
  server.ownerOnly('inbound_message', liveMessage({ ...row(1001), lane }))
  const stamp = join(positions(root), chatId + '.stamp')
  await until(() => existsSync(stamp), 'the saved private message')
  const asked = () => server.sent.filter(s => s.body.text === retry).map(s => s.body.chatId)
  const stop = await stopBeforeReply(r, () => asked().length, 1)
  server.lanesOn = false
  store(server, 1002)
  await stop()
  r.owner = await startDaemon(server, { root })
  await until(() => Number(readFileSync(stamp, 'utf8')) === -1001, 'the notice saved as sent', 8000)
  await pause(700)
  assert.deepEqual(asked(), [chatId])
})

for (const broken of['', '{', '{"v":1,"rows":[{"raw":{"text":"obsolete"}}],"on":true}']) {
  test('obsolete handoffs are removed without playback, old file length ' + broken.length, options, async t => {
    const r = await rig(t)
    const { server } = r
    const root = r.owner.root
    await r.friend.client.close()
    await r.owner.stop(true)
    const dir = positions(root)
    mkdirSync(dir, { recursive: true })
    for (const name of ['delivery.json', 'heads.json']) writeFileSync(join(dir, name), broken)
    writeFileSync(join(r.friend.paths.stateDir, 'waiting-for-earlier.json'), broken)
    writeFileSync(join(r.friend.paths.stateDir, 'delivery-receipts.json'), '{}')
    writeFileSync(join(r.friend.paths.stateDir, 'cursor.json'), broken)
    writeFileSync(waitFile(root), broken)
    server.lanesOn = false
    server.stateReply = unavailable
    r.owner = await startDaemon(server, { root })
    r.friend = await person(server, root)
    server.emit('inbound_message', liveMessage({ ...row(1002), lane }))
    store(server, 1003)
    await until(() => ids(r.friend.notes).includes(1002), 'fresh person message', 4000)
    await pause(350)
    assert.deepEqual(ids(r.owner.notes), [])
    for (const name of ['delivery.json', 'heads.json']) assert.ok(!existsSync(join(dir, name)))
    assert.ok(!existsSync(join(r.friend.paths.stateDir, 'waiting-for-earlier.json')))
    for (const file of ['cursor.json', 'delivery-receipts.json']) {
      assert.ok(readdirSync(r.friend.paths.stateDir).some(name => name.startsWith(file + '.') && name.endsWith('.bad')))
    }
    assert.ok(readdirSync(dir).some(name => name.includes('.bad')))
    assert.match(r.owner.log(), /unreadable.*position/i)
  })
}

test('a person accepts the owner as author on live and polled forwards only for their lane', options, async t => {
  const { server, friend, owner } = await rig(t)
  server.laneRows.push(laneRow(1001, OWNER), laneRow(1002, MEMBER))
  await reconnect(server)
  for (const [i, by] of [OWNER, MEMBER, FRIEND].entries()) {
    server.emit('inbound_message', liveMessage({ ...row(1003 + i), by, lane }))
  }
  await until(() => ids(friend.notes).includes(1005), 'the last turn', 5000)
  assert.deepEqual([ids(owner.notes), ids(friend.notes)], [[], [901, 1001, 1003, 1005]])
})

test('a corrected row from the person list arrives before the next message and stale actions stay silent', options, async t => {
  const { server, owner, friend } = await rig(t)
  const old = new Date(Date.now() - 40 * 86400000).toISOString()
  server.laneRows.push({ ...laneRow(1298), created_at: old, editedAt: old },
    { ...laneRow(1299), created_at: old, answeredAt: old, answerPayload: { answeredByUserId: FRIEND, buttonText: 'old' } },
    { ...laneRow(1300), editedAt: new Date().toISOString() }, laneRow(1301))
  await reconnect(server)
  await until(() => ids(friend.notes).includes(1301), 'person history', 5000)
  assert.deepEqual([ids(owner.notes), ids(friend.notes)], [[], [901, 1300, 1301]])
  assert.equal(friend.notes[1]?.meta.event_type, 'message_edited')
})

test('a reaction and a card alone discover a switch off', options, async t => {
  const { owner, server, friend } = await rig(t)
  const card = await postButtons(server, owner, chatId, 'Continue?')
  server.lanesOn = false
  react(server, row(1001))
  answerRow(card, 0, FRIEND, 'shared_recipient')
  await until(() => owner.notes.length >= 2, 'the reaction and the card')
  await pause(700)
  assert.deepEqual([ids(owner.notes), ids(friend.notes)], [[1001, card.id], [901]])
})

for (const fault of ['late', '304', '500', 'cut', 'wrong type', 'empty', 'other agent']) {
  test('no private delivery before confirmed off across restart with ' + fault, options, async t => {
    const r = await rig(t)
    const { server, friend } = r
    server.stateReply = (_, res) => {
      if (fault === 'cut') return res.destroy() as any
      if (fault === 'late') return
      const status = Number(fault) || 200
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ assistants: fault === 'empty' ? [] : [{
        assistantId: fault === 'other agent' ? ASSISTANT + 1 : ASSISTANT, lanesOn: fault === 'wrong type' ? 'false' : false,
      }] }))
    }
    store(server, 1001)
    await pause(300)
    assert.deepEqual(ids(r.owner.notes), [])
    const root = r.owner.root
    await r.owner.stop(true)
    server.lanesOn = false
    r.owner = await startDaemon(server, { root })
    store(server, 1002)
    react(server, row(1002))
    server.ownerOnly('message_edited', { ...liveMessage(row(1001)), text: 'updated', editedAt: new Date().toISOString() })
    await pause(400)
    assert.deepEqual([ids(r.owner.notes), ids(friend.notes)], [[], [901]])
    server.stateReply = undefined
    server.emit('lanes_state', { assistants: [{ assistantId: ASSISTANT, lanesOn: false }] })
    await until(() => ids(r.owner.notes).includes(1002), 'confirmed off', 5000)
    assert.deepEqual(ids(r.owner.notes), [1001, 1002])
  })
}
