/**
 * The gate and the settled store in the real Bun daemon (test/helpers/reset-daemon.ts), under a launcher that runs one
 * session at a time. The session that is there keeps all it was sent and answers it. Once it has let go, what a chat
 * holds waits there for the fresh session. What comes only once would be lost, so its sender is told so in one line. And
 * what the daemon dealt with itself is neither replayed nor answered again.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { FOLLOW_UP_NOT_NAMED } from '../lib/channel-liveness.ts'
import { STARTING_LINE as LINE } from '../lib/session-gate.ts'
import { agentRow, assistantId, chatId, command, fixture, message, oldPin, opts, streamEpoch } from './helpers/reset-daemon.ts'

type Rig = Awaited<ReturnType<typeof fixture>>
const waitTwo = { env: { BGOS_NEW_WAIT_SECONDS: '2' } }
const posix = { ...opts, skip: opts.skip || (process.platform === 'win32' && 'the stand-in claude is a shell script') }
const [ownId, besideId] = ['2', '3'].map((digit) => `${digit.repeat(8)}-2222-4222-8222-222222222222`)
const named = (id: string, over = {}) => ({ env: { CLAUDE_CODE_SESSION_ID: id, ...over } })

/** The owner sends /new, and the daemon says a fresh session is starting. */
async function askNew(f: Rig, id = f.nextId()) {
  const before = f.posts.length
  f.live(message(id, '/new', command))
  await f.until(() => f.posts.length > before)
  assert.match(f.posts[before]!, /fresh session in this chat/)
}
/** The same, and the session that is there has nothing left to do, so it lets go. */
async function letsGo(f: Rig, id = f.nextId()) {
  await askNew(f, id)
  await f.until(() => existsSync(f.marker))
}
const reply = (f: Rig, chat = chatId) => f.call('reply', { chat_id: String(chat), text: 'Here you are.' })
/** The rows that carry the line, as [chat, the message it replies to]. */
const lines = (f: Rig) => f.rows.filter((row) => row.text === LINE && row.sender === 'assistant').map((row) => [row.chatId, row.replyToId ?? null])
const lineCount = (f: Rig, count: number) => f.until(() => lines(f).length >= count)
const words = (f: Rig) => f.handed().map((card) => card.content).join('\n')

/** A card with one button, which the owner answers in words. */
function askColour(f: Rig) {
  f.rows.push(message(990, 'which one?', agentRow))
  f.buttons.set(990, [{ id: 1, text: 'Blue', callbackData: 'u:blue' }])
}
const GREEN = 'what about green instead?'
const QUESTIONS = [{ text: 'Which colour?', options: [{ label: 'Blue', value: 'blue' }, { label: 'Red', value: 'red' }] }]
const asked = (f: Rig) => f.rows.find((row) => row.messageType === 'ask_user_input')!
const rpc = (f: Rig, op: string, payload = {}) => f.io.emit('voice_rpc', { rpcId: op, op, assistantId, chatId, userId: 'user_1', payload })

// ── The rule ─────────────────────────────────────────────────────────────────

test('once the old session has let go what comes once gets the line, and what a chat holds goes to the fresh one', { ...opts, timeout: 90_000 }, async t => {
  const f = await fixture(t)
  f.cursor(990)
  askColour(f)
  await f.start()
  f.live(message(991, 'the frst draft'))
  await f.until(() => f.handed().length === 1)
  await reply(f)
  await letsGo(f)

  const waits = f.nextId()
  f.live(message(waits, 'a question'), message(waits + 1, 'one in a chat the inbox does not list', { chatId: 888 }))
  await lineCount(f, 1)
  const draft = f.rows.find((row) => row.id === 991)!
  Object.assign(draft, { text: 'the first draft', editedAt: new Date(Date.now() + 1_000).toISOString() })
  f.io.emit('message_edited', { ...draft, messageId: 991, assistantId })
  await lineCount(f, 2)
  const back = new Promise((resolve) => f.io.once('connection', resolve))
  f.answer(990, GREEN)
  f.reconnect()
  await back
  await sleep(500)
  const reaction = { assistantId, chatId, messageId: 991, reactionId: '1', emoji: '👍', senderRelationship: 'owner', reactorUserId: 'user_1', name: 'Owner' }
  f.io.emit('inbound_reaction', reaction)
  await lineCount(f, 3)
  f.io.emit('inbound_reaction', { ...reaction, reactionId: '2', emoji: '', removed: true })

  rpc(f, 'consult', { callId: 'c1', name: 'claude_agent_consult', args: { question: 'what is on my calendar?' } })
  rpc(f, 'dispatch', { taskId: 'vt1', question: 'book the room', confirmed: true })
  f.io.emit('voice_task_dispatch', { assistant_id: assistantId, task_id: 'vt2', question: 'call them back', chat_id: chatId, confirmed: true })
  await f.until(() => f.results.length >= 4)
  const result = (part: string) => f.results.find(({ route }) => route.includes(part))?.body
  assert.equal((result('voice-rpc/consult/')?.payload as { text?: string }).text, LINE)
  assert.equal(result('voice-rpc/dispatch/')?.ok, true, 'a task that is refused is queued by the server, and would come back later')
  for (const task of ['vt1', 'vt2']) {
    assert.deepEqual(result(`voice-tasks/${task}/`), { ok: false, error: { code: 'DISPATCH_FAILED', message: LINE } })
  }

  await sleep(1_000)
  assert.deepEqual(lines(f).map(([chat]) => chat).sort(), [501, 501, 888])
  assert.equal(f.handed().length, 1, 'the session being replaced took one of them')
  assert.ok(existsSync(f.marker))
  const answered = f.posts.length
  assert.deepEqual(readdirSync(join(f.pin, '..')).filter((name) => /held|queue|replay/.test(name)), [])

  await f.start()
  await f.until(() => f.handed().length >= 2)
  f.live(message(f.nextId(), 'the next question'))
  await f.until(() => /the next question/.test(words(f)))
  await sleep(1_000)
  assert.equal(f.handed().length, 3, 'the question and the tap, once each, and nothing its sender was told about')
  assert.match(words(f), /a question/)
  assert.ok(words(f).includes(GREEN))
  assert.doesNotMatch(words(f), /the first draft|the inbox does not list|calendar/)
  assert.equal(f.posts.length, answered)
  assert.equal(f.results.length, 4)
})

test('with the stream on, a message and a tap behind /new are answered by the old session, and the stream goes on past them', opts, async t => {
  const f = await fixture(t, true)
  askColour(f)
  await f.start()
  f.io.emit('update_state', { assistantId, streamEpoch, seq: 0 })
  const sent = [message(1000, '/new', command), message(1001, 'AFTER-question')]
  f.rows.push(...sent)
  for (const row of sent) f.update(row, true)
  await f.until(() => f.handed().length === 1)
  f.answer(990, GREEN)
  await f.until(() => words(f).includes(GREEN))
  assert.ok(!existsSync(f.marker), 'the restart is asked for while a question waits')
  await reply(f)
  await f.until(() => existsSync(f.marker) && f.seq() === 3)
  await f.start()
  await sleep(1_500)
  assert.deepEqual(f.handed(), [])
  assert.equal(f.posts.length, 2)
  assert.deepEqual(lines(f), [])
})

test('when the restart never comes, what waited is given to the session that stays, and what got the line is not', opts, async t => {
  const f = await fixture(t)
  f.cursor(990)
  askColour(f)
  await f.start({ env: { BGOS_NEW_WAIT_SECONDS: '4' } })
  await letsGo(f, 1001)
  f.live(message(f.nextId(), 'a question'), message(f.nextId() + 1, 'one in another chat', { chatId: 888 }))
  f.answer(990, GREEN)
  f.reconnect()
  await lineCount(f, 1)
  assert.deepEqual(f.handed(), [])
  await f.until(() => f.posts.some((text) => /this session continues/.test(text)))
  assert.equal(readFileSync(f.pin, 'utf8'), oldPin)
  await f.until(() => f.handed().length >= 2)
  f.live(message(f.nextId(), 'the next question'))
  await f.until(() => /the next question/.test(words(f)))
  await sleep(1_000)
  assert.equal(f.handed().length, 3, 'each of them once')
  assert.match(words(f), /a question/)
  assert.ok(words(f).includes(GREEN))
  assert.deepEqual(lines(f), [[888, null]])
  assert.equal(f.posts.length, 3)
})

test('however much is sent meanwhile, the launcher gets all of its time', opts, async t => {
  const f = await fixture(t)
  await f.start({ env: { BGOS_NEW_WAIT_SECONDS: '6' } })
  await letsGo(f, 1000)
  const began = Date.now()
  for (let sent = 1; sent <= 12; sent++) {
    f.live(message(f.nextId(), `question ${sent}`, { chatId: 888 }))
    await lineCount(f, sent)
  }
  assert.ok(existsSync(f.marker), `called off after ${Date.now() - began} ms`)
  await f.until(() => f.posts.some((text) => /this session continues/.test(text)))
  assert.ok(Date.now() - began > 3_500, `called off after ${Date.now() - began} ms`)
})

test('the owner\'s Stop reaches the session that is running', opts, async t => {
  const f = await fixture(t)
  await f.start()
  await letsGo(f, 1000)
  rpc(f, 'stop_turn')
  await f.until(() => f.handed().length > 0)
  assert.deepEqual(f.handed().map((card) => card.event), ['stop_turn'])
  await f.until(() => f.results.length > 0)
  assert.equal((f.results[0]!.body.payload as { stopped?: boolean }).stopped, true)
  assert.ok(existsSync(f.marker))
})

// ── A /new that starts nothing, or not yet ───────────────────────────────────

const ago = (minutes: number) => ({ sentDate: new Date(Date.now() - minutes * 60_000).toISOString() })
const ids = (f: Rig) => f.handed().map((card) => card.id)
/** The agent's other chat, which the inbox lists. */
const otherChat = (f: Rig) => { f.chats.push({ id: 777, assistantId, kind: 'other', userId: 'user_1' }) }

for (const stream of [false, true]) {
  test(`a /new from the night before turns nothing away, in no chat${stream ? ', with the stream on' : ''}`, { ...opts, timeout: 90_000 }, async t => {
    const f = await fixture(t, stream)
    otherChat(f)
    if (stream) {
      await f.start()
      f.io.emit('update_state', { assistantId, streamEpoch, seq: 0 })
      await sleep(1_000)
      await f.stop()
      f.cursor(102)
    }
    const sent = [
      message(1000, '/new', { ...command, ...ago(600) }),
      message(1001, 'please send the invoice tonight', { chatId: 777, ...ago(500) }),
      message(1002, 'and what is on tomorrow?', ago(490)),
    ]
    f.rows.push(...sent)
    if (stream) for (const row of sent) f.update(row)
    await f.start()
    await f.until(() => f.handed().length >= 2)
    await f.until(() => f.posts.length > 0)
    await sleep(1_500)
    assert.deepEqual(ids(f).sort(), [1001, 1002])
    assert.deepEqual(lines(f), [], 'a fresh session was promised, and none starts')
    assert.equal(f.posts.length, 1)
    assert.match(f.posts[0]!, /too late to run it/)
    assert.ok(!existsSync(f.marker))
    assert.equal(readFileSync(f.pin, 'utf8'), oldPin)
  })
}

test('while the chat of a /new is looked up only that chat waits, and gets its answer in order once the /new is refused', opts, async t => {
  const f = await fixture(t)
  otherChat(f)
  await f.start()
  f.live(message(1000, '/new', { ...command, chatId: 888 }))
  f.live(message(1001, 'behind it', { chatId: 888 }), message(1002, 'a question in the main chat'), message(1003, 'one in another', { chatId: 777 }))
  await f.until(() => f.handed().length >= 2)
  assert.deepEqual(ids(f), [1002, 1003])
  assert.deepEqual(f.posts, [], 'the /new is not decided yet')
  f.live(message(1004, 'and behind that', { chatId: 888 }))
  await f.until(() => f.handed().length >= 4)
  assert.deepEqual(ids(f), [1002, 1003, 1001, 1004])
  await sleep(1_500)
  assert.equal(f.handed().length, 4, 'none of them comes twice')
  assert.equal(f.posts.length, 1)
  assert.match(f.posts[0]!, /could not find this chat/)
  assert.ok(!existsSync(f.marker))
})

test('a tap, a reaction and an edit in another chat reach the running session while a /new is looked up', opts, async t => {
  const f = await fixture(t)
  f.cursor(990)
  askColour(f)
  await f.start()
  f.live(message(991, 'the frst draft'))
  await f.until(() => f.handed().length === 1)
  f.live(message(1000, '/new', { ...command, chatId: 888 }))
  const draft = f.rows.find((row) => row.id === 991)!
  Object.assign(draft, { text: 'the first draft', editedAt: new Date(Date.now() + 1_000).toISOString() })
  f.io.emit('message_edited', { ...draft, messageId: 991, assistantId })
  f.io.emit('inbound_reaction', { assistantId, chatId, messageId: 991, reactionId: '1', emoji: '👍', senderRelationship: 'owner', reactorUserId: 'user_1', name: 'Owner' })
  await f.until(() => f.handed().length >= 3)
  f.answer(990, GREEN)
  f.reconnect()
  await f.until(() => words(f).includes(GREEN))
  assert.match(words(f), /the first draft/)
  assert.deepEqual(lines(f), [])
})

test('a question in another chat that the old session never answered is not lost with that session', { ...opts, timeout: 90_000 }, async t => {
  const f = await fixture(t)
  otherChat(f)
  f.rows.push(message(1000, '/new', command), message(1001, 'please send the invoice', { chatId: 777 }), message(1002, 'behind it'))
  await f.start({ env: { BGOS_NEW_FINISH_SECONDS: '6' } })
  await f.until(() => f.handed().length === 2)
  assert.deepEqual(ids(f).sort(), [1001, 1002])
  await reply(f)
  await f.ack() // the other one was seen, and nobody answered it
  await f.until(() => existsSync(f.marker))
  await f.start()
  await f.until(() => ids(f).includes(1001))
  await sleep(1_000)
  assert.deepEqual(ids(f), [1001], 'the fresh session gets what nobody answered, and nothing else')
  assert.deepEqual(lines(f), [])
})

test('when the session that is open takes the channel because no fresh one came, what waited reaches it', { ...opts, timeout: 90_000 }, async t => {
  const f = await fixture(t)
  otherChat(f)
  await f.start(named(ownId!, waitTwo.env))
  await letsGo(f, 1000)
  await f.stop()
  rmSync(f.marker)
  // Hours later somebody opens another session, without the launcher.
  f.rows.push(message(1002, 'please send the invoice tonight', { chatId: 777 }))
  const other = await f.beside(named(besideId!, waitTwo.env).env)
  await f.until(() => other.cards.includes(1002) || lines(f).length > 0)
  await f.until(() => f.posts.some((text) => /this session continues/.test(text)))
  assert.deepEqual(lines(f), [], 'the /new was given up before anything was handed over')
})

// ── Mission buttons in the app ───────────────────────────────────────────────

/** `updatedAt` stands still, so a frame sent twice is one frame that came twice. */
const mission = (fields = {}) => ({
  id: 70, assistantId, chatId, title: 'Tidy the export folder', status: 'active', miniGoals: [], keepWorking: true, turnCap: 5,
  createdByAssistant: false, updatedAt: '2026-12-22T00:00:00.000Z', ...fields,
})
const press = (f: Rig, frame: string, fields = {}, envelope = {}) => f.io.emit(frame, { assistantId, chatId, mission: mission(fields), ...envelope })
/** What was typed into the pane, the Enter keys left out. */
const typed = (f: Rig) => {
  try {
    return readFileSync(join(f.home, 'tmux.log'), 'utf8').split('\n').filter((line) => /send-keys/.test(line) && !/(C-m|Enter)$/.test(line))
  } catch {
    return []
  }
}
const events = (f: Rig) => f.handed().map((card) => card.event)

test('with no /new a new goal is typed into the session, and Pause takes it back', { ...opts, ...posix }, async t => {
  const f = await fixture(t)
  await f.start({ tmux: true })
  press(f, 'mission_created')
  await f.until(() => typed(f).some((line) => /\/goal Tidy/.test(line)))
  await f.until(() => events(f).includes('mission_started'))
  press(f, 'mission_paused', { status: 'paused' })
  await f.until(() => events(f).includes('mission_paused'))
  assert.deepEqual(lines(f), [])
})

test('while a fresh session starts a new goal and a Resume are typed nowhere, and the owner is told once for each', { ...opts, ...posix }, async t => {
  const f = await fixture(t)
  await f.start({ tmux: true })
  press(f, 'mission_created', { id: 73, title: 'Keep working switched on', keepWorking: false })
  await f.until(() => events(f).length === 1)
  await f.ack()
  await letsGo(f, 1000)
  press(f, 'mission_created')
  await lineCount(f, 1)
  press(f, 'mission_created')
  press(f, 'mission_resumed', { id: 71, title: 'Write the report' })
  await lineCount(f, 2)
  press(f, 'mission_created', { id: 72, title: 'A mission in another chat', chatId: 777, keepWorking: false })
  await lineCount(f, 3)
  press(f, 'mission_updated', { id: 73, title: 'Keep working switched on' })
  await lineCount(f, 4)
  await sleep(1_500)
  assert.deepEqual(lines(f).map(([chat]) => chat), [501, 501, 777, 501])
  assert.deepEqual(typed(f), [], 'the goal was typed into the session being replaced')
  assert.deepEqual(events(f), ['mission_started'])
  assert.ok(existsSync(f.marker))
})

for (const seen of [false, true]) {
  test(`a mission that only moved on, with nobody pressing anything, is told to nobody while a fresh session starts${seen ? ', also one the old session worked on' : ''}`, { ...opts, ...posix }, async t => {
    const f = await fixture(t)
    await f.start({ tmux: true })
    if (seen) {
      press(f, 'mission_created')
      press(f, 'mission_created', { id: 73, title: 'Off', keepWorking: false })
      await f.until(() => events(f).length === 2 && typed(f).some((line) => /\/goal Tidy/.test(line)))
      await f.ack()
    }
    const before = [typed(f).length, events(f).length]
    await letsGo(f, 1000)
    const later = (minute: number) => ({ updatedAt: `2026-12-22T00:0${minute}:00.000Z` })
    // The server sends these for every open mission: the agent needs somebody, uses a turn, ticks off a step.
    for (const [id, chat] of [[70, chatId], [99, 777]] as const) {
      const of = { id, chatId: chat, createdByAssistant: !seen }
      press(f, 'mission_updated', { ...of, ...later(1) }, { chatId: chat })
      press(f, 'mission_updated', { ...of, turnsUsed: 2, ...later(2) }, { chatId: chat })
      press(f, 'mission_ticked', { ...of, miniGoals: [{ id: 1, title: 'one', done: true }], ...later(3) }, { chatId: chat })
      press(f, 'mission_updated', { ...of, title: 'Tidy it all', ...later(4) }, { chatId: chat })
    }
    press(f, 'mission_updated', { id: 73, title: 'Still off', keepWorking: false, ...later(1) })
    // The agent switches it on for itself.
    press(f, 'mission_updated', { id: 73, keepWorking: true, ...later(2) }, { cleared_by: 'agent' })
    await sleep(1_500)
    assert.deepEqual(lines(f), [])
    assert.deepEqual([typed(f).length, events(f).length], before)
  })
}

for (const [button, frame, event, fields] of [
  ['Pause', 'mission_paused', 'mission_paused', { status: 'paused' }],
  ['Set aside', 'mission_abandoned', 'mission_cleared', { status: 'abandoned' }],
  ['Mark done', 'mission_completed', 'mission_cleared', { status: 'completed' }],
] as const) {
  test(`${button} reaches the running session while a fresh one starts, like a Stop, and nobody is told to send it again`, opts, async t => {
    const f = await fixture(t)
    await f.start(waitTwo)
    press(f, 'mission_created', { keepWorking: false })
    await f.until(() => events(f).includes('mission_started'))
    await f.ack()
    await letsGo(f, 1000)
    press(f, frame, { keepWorking: false, ...fields })
    await f.until(() => events(f).includes(event))
    await f.until(() => f.posts.some((text) => /this session continues/.test(text)))
    assert.deepEqual(events(f), ['mission_started', event])
    assert.deepEqual(lines(f), [])
  })
}

test('what the agent did to its own missions, and a mission card that only changed, is told to nobody', opts, async t => {
  const f = await fixture(t)
  await f.start()
  await letsGo(f, 1000)
  press(f, 'mission_created', { createdByAssistant: true, keepWorking: false }, { cleared_by: 'agent' })
  press(f, 'mission_resumed', { id: 71, keepWorking: false }, { cleared_by: 'agent' })
  press(f, 'mission_ticked', { id: 71, keepWorking: false })
  press(f, 'mission_updated', { id: 71, keepWorking: false })
  press(f, 'mission_failed', { id: 71, status: 'failed', keepWorking: false }, { cleared_by: 'agent' })
  await sleep(1_500)
  assert.deepEqual(lines(f), [])
  assert.deepEqual(f.handed(), [])
})

test('while a fresh session starts /steer and /compact type nothing: one waits for it, the other is meant for no later session', { ...opts, ...posix }, async t => {
  const f = await fixture(t)
  await f.start({ tmux: true })
  await letsGo(f, 1000)
  const steer = f.nextId()
  f.live(message(steer, '/steer stop there', { messageType: 'slash_command', commandName: 'steer', commandArgs: 'stop there' }))
  f.live(message(steer + 1, '/compact', { messageType: 'slash_command', commandName: 'compact' }))
  await lineCount(f, 1)
  await sleep(1_500)
  assert.deepEqual(typed(f), [])
  await f.start({ tmux: true })
  await f.until(() => ids(f).includes(steer))
  await sleep(1_000)
  assert.deepEqual(ids(f), [steer])
  assert.deepEqual(lines(f), [[501, null]])
})

// ── A meeting ────────────────────────────────────────────────────────────────

/** A line in the meeting's room, as the two frames the backend sends for it. */
const sayIn = (f: Rig, messageId: number, { turn = false, person = false, text = 'I will take the first part.' } = {}) => {
  const who = person ? { senderAssistantId: null, senderType: 'user', senderName: 'Owner' } : { senderAssistantId: 7, senderType: 'agent', senderName: 'Peer' }
  const floor = { currentSpeakerId: turn ? assistantId : 7 }
  f.io.emit('meeting_message', { assistantId, meetingId: 9, chatId: 900, messageId, text, yourTurnFor: turn ? [assistantId] : [], ...floor, ...who })
  f.io.emit('inbound_message', {
    assistantId, chatId: 900, messageId, sender: person ? 'user' : 'assistant', text, ...who, ...(person && { senderUserId: 'user_1' }),
    meetingContext: { meetingId: 9, participants: [], yourTurn: turn, ...floor, ...who },
  })
}

test('in a meeting only the socket brings, a person or a line that gives this agent the turn is answered with the line, and no other', opts, async t => {
  const f = await fixture(t)
  await f.start()
  await letsGo(f, 1000)
  for (const id of [5000, 5001, 5002]) sayIn(f, id)
  await sleep(1_500)
  assert.deepEqual(lines(f), [], 'an agent that only listens speaks in the room')
  sayIn(f, 5010, { turn: true })
  await lineCount(f, 1)
  sayIn(f, 5011, { person: true, text: 'Can everyone hear me?' })
  await lineCount(f, 2)
  await sleep(1_000)
  assert.deepEqual(lines(f).map(([chat]) => chat), [900, 900])
  assert.deepEqual(f.handed(), [])
  // What was only overheard is dealt with too: nothing of it comes back.
  await f.start()
  await sleep(1_500)
  assert.deepEqual(f.handed(), [])
})

test('in a meeting whose room can be read again nobody gets the line, and the fresh session reads on there', opts, async t => {
  const f = await fixture(t)
  f.chats.push({ id: 900, assistantId: 7, kind: 'meeting', userId: 'user_1' })
  f.meetings.push({ id: 9, chatId: 900, status: 'open', title: 'Standup', participants: [{ assistantId: 7, name: 'Peer' }, { assistantId, name: 'Me' }] })
  await f.start()
  await letsGo(f, 1000)
  const asked = f.nextId()
  sayIn(f, asked, { person: true, text: 'Can everyone hear me?' })
  f.rows.push(message(asked, 'Can everyone hear me?', { chatId: 900 }))
  await sleep(1_500)
  assert.deepEqual([lines(f), f.handed()], [[], []])
  await f.start()
  await f.until(() => /Can everyone hear me/.test(words(f)))
  assert.deepEqual(lines(f), [])
})

test('in a group what another agent says is answered with the line only when it names this agent', opts, async t => {
  const f = await fixture(t)
  await f.start()
  await letsGo(f, 1000)
  const say = (messageId: number, notNamed: string) => f.io.emit('inbound_message', {
    assistantId, chatId: 777, messageId, sender: 'assistant', senderType: 'room_agent', senderAssistantId: 7,
    text: `[BGOS Group "Team"]\nPeer (an agent in this chat) wrote the message below.\n${notNamed}\n\nI will take the first part.`,
  })
  say(5000, `${FOLLOW_UP_NOT_NAMED} If you have nothing to add, stay silent and send nothing.`)
  say(5001, `${FOLLOW_UP_NOT_NAMED} If you have nothing to add, stay silent and send nothing.`)
  await sleep(1_500)
  assert.deepEqual(lines(f), [])
  say(5002, 'It named you.')
  await lineCount(f, 1)
  assert.deepEqual(lines(f).map(([chat]) => chat), [777])
  assert.deepEqual(f.handed(), [])
})

// ── Question cards ───────────────────────────────────────────────────────────

test('an answer to a question card a tool call waits on is its result, also with /new right behind it', opts, async t => {
  const f = await fixture(t)
  await f.start()
  f.live(message(1000, 'pick one for me'))
  await f.until(() => f.handed().length > 0)
  const ask = () => f.call('ask_user_input', { chat_id: '501', wait_seconds: 40, questions: QUESTIONS })
  const control = ask()
  await f.until(() => !!asked(f))
  f.answer(asked(f).id, 'control words')
  assert.match(await control, /control words/, 'with no /new it is the result')
  asked(f).messageType = 'answered already'

  const waiting = ask()
  await f.until(() => !!asked(f))
  // The answer lands first and /new right behind it, so the call finds both.
  f.answer(asked(f).id, GREEN)
  f.live(message(f.nextId(), '/new', command))
  assert.match(await waiting, /green/)
  await reply(f)
  await f.until(() => existsSync(f.marker))
  await f.start()
  await sleep(6_000) // the card tracker reads its cards every five seconds
  assert.deepEqual(f.handed(), [])
  assert.deepEqual(lines(f), [])
})

test('a wait on a question card ends with /new, and an answer given after it still reaches the session that asked', opts, async t => {
  const f = await fixture(t)
  await f.start()
  f.live(message(1000, 'pick one for me'))
  await f.until(() => f.handed().length > 0)
  const waiting = f.call('ask_user_input', { chat_id: '501', wait_seconds: 40, questions: QUESTIONS })
  await f.until(() => !!asked(f))
  await askNew(f)
  assert.match(await waiting, /pending/)
  f.answer(asked(f).id, GREEN)
  await f.until(() => /green/.test(words(f)))
  assert.ok(!existsSync(f.marker))
  await reply(f)
  await f.until(() => existsSync(f.marker))
  await f.start()
  await sleep(6_000)
  assert.deepEqual(f.handed(), [])
  assert.deepEqual(lines(f), [])
})

// ── Permission prompts ───────────────────────────────────────────────────────

test('a permission prompt is the owner\'s to answer until the old session has let go, which waits for the answer', opts, async t => {
  const f = await fixture(t)
  await f.start()
  const cards = () => f.rows.filter((row) => row.messageType === 'approval_request').length
  for (const [at, request_id] of ['abcde', 'fghjk', 'mnpqr'].entries()) {
    await f.client().notification({
      method: 'notifications/claude/channel/permission_request',
      params: { request_id, tool_name: 'Bash', description: 'Run a command', input_preview: 'ls' },
    })
    await f.until(() => cards() === at + 1)
  }
  f.live(message(f.nextId(), 'yes abcde'))
  await f.until(() => f.verdicts().length === 1)
  await askNew(f)
  f.live(message(f.nextId(), 'yes fghjk'))
  await f.until(() => f.verdicts().length === 2)
  await reply(f)
  await sleep(2_500)
  assert.ok(!existsSync(f.marker), 'one prompt is still open')
  f.live(message(f.nextId(), 'no mnpqr'))
  await f.until(() => f.verdicts().length === 3)
  await reply(f)
  await f.until(() => existsSync(f.marker))
  assert.deepEqual(f.verdicts(), [
    { request_id: 'abcde', behavior: 'allow' }, { request_id: 'fghjk', behavior: 'allow' }, { request_id: 'mnpqr', behavior: 'deny' },
  ])
  assert.deepEqual(lines(f), [])
})

// ── Who is answered, and how often ───────────────────────────────────────────

test('the agent\'s own words are neither answered nor handed over, a peer is answered in its thread, and two starting agents do not answer each other', opts, async t => {
  const f = await fixture(t)
  await f.start()
  await letsGo(f, 1000)
  const own = { senderUserId: null, senderAssistantId: assistantId }
  f.live(
    message(f.nextId(), 'my own last word in the room', { chatId: 888, sender: 'assistant', senderType: 'room_agent', ...own }),
    message(f.nextId() + 1, 'my own question to a peer', { chatId: 889, ...own, agentOrigin: { sourceAssistantId: assistantId, sourceAssistantName: 'Me', peerConversationId: 7 } }),
  )
  await sleep(1_000)
  assert.equal(f.posts.length, 1)
  const peer = { chatId: 890, senderUserId: null, senderAssistantId: 7, agentOrigin: { sourceAssistantId: 7, sourceAssistantName: 'Peer', peerConversationId: 8 } }
  const from = f.nextId()
  f.live(message(from, 'can you help me?', peer))
  await lineCount(f, 1)
  assert.deepEqual(lines(f), [[890, from]])
  f.live(message(f.nextId(), LINE, peer))
  await sleep(1_500)
  assert.equal(f.posts.length, 2)
  await f.start()
  await sleep(1_500)
  assert.deepEqual(f.handed(), [])
  assert.equal(f.posts.length, 2)
})

test('commands meanwhile: another /new asks for the same fresh session, /status is answered, and a guest is still refused', opts, async t => {
  const f = await fixture(t)
  await f.start()
  f.live(message(999, 'one more thing'))
  await f.until(() => f.handed().length === 1)
  await askNew(f, 1000)
  const send = (name: string, over = {}) => f.live(message(f.nextId(), '/' + name, { ...command, commandName: name, ...over }))
  send('new')
  await f.until(() => f.posts.length === 2)
  assert.equal(f.posts[1], f.posts[0], 'it has what it asked for')
  send('status')
  await f.until(() => f.posts.length === 3)
  assert.match(f.posts[2]!, /0\.\d+\.\d+/)
  send('new', { senderUserId: 'guest' })
  await f.until(() => f.posts.length === 4)
  assert.match(f.posts[3]!, /Only the owner/)
  await reply(f)
  await f.until(() => existsSync(f.marker))
  const pin = readFileSync(f.pin, 'utf8')
  // One more, that the fresh session reads: it is new already.
  send('new')
  await sleep(1_500)
  assert.equal(f.posts.length, 5)
  await f.start()
  await f.until(() => f.posts.length === 6)
  assert.equal(f.posts[5], f.posts[0])
  await sleep(2_500)
  assert.equal(readFileSync(f.pin, 'utf8'), pin, 'one restart for all of them')
  assert.ok(!existsSync(f.marker))
  assert.deepEqual(f.handed(), [])
  assert.deepEqual(lines(f), [])
})

test('a line that could not be posted is posted by the next daemon, once for each message', opts, async t => {
  const f = await fixture(t)
  await f.start()
  await letsGo(f, 1000)
  f.net.send = () => 'refused'
  f.live(message(f.nextId(), 'one', { chatId: 889 }), message(f.nextId() + 1, 'two', { chatId: 888 }))
  await sleep(1_500)
  assert.deepEqual(lines(f), [])
  await f.stop()
  f.net.send = () => 'ok'
  await f.start()
  await lineCount(f, 2)
  await sleep(1_500)
  assert.deepEqual(lines(f).map(([chat]) => chat).sort(), [888, 889])
  assert.deepEqual(f.handed(), [])
  await f.start()
  await sleep(1_500)
  assert.equal(lines(f).length, 2)
})

// ── Two sessions of one agent ────────────────────────────────────────────────

test('a session that was open beside the old one leaves the channel to the fresh one, which confirms by its name', { ...opts, timeout: 90_000 }, async t => {
  const f = await fixture(t)
  await f.start(named(ownId!))
  const other = await f.beside(named(besideId!).env)
  await letsGo(f, 1000)
  // The launcher takes the request and ends the old claude. The fresh one takes a while to start.
  rmSync(f.marker, { force: true })
  await f.stop()
  await sleep(12_000)
  assert.deepEqual(other.handed, [])
  assert.doesNotMatch(other.log, /promoting from passive/)
  await f.start(named(readFileSync(f.pin, 'utf8')))
  f.live(message(f.nextId(), 'the next question'))
  await f.until(() => f.handed().length > 0)
  assert.match(words(f), /the next question/)
  await sleep(6_000)
  assert.deepEqual(other.handed, [])
  assert.equal(f.posts.length, 1)
})

test('a session opened while the fresh one starts leaves the channel to it too', { ...opts, timeout: 90_000 }, async t => {
  const f = await fixture(t)
  await f.start(named(ownId!))
  await letsGo(f, 1000)
  rmSync(f.marker, { force: true })
  await f.stop()
  const other = await f.beside(named(besideId!).env)
  assert.match(other.log, /left to that one/)
  await f.start(named(readFileSync(f.pin, 'utf8')))
  f.live(message(f.nextId(), 'the next question'))
  await f.until(() => f.handed().length > 0)
  await sleep(6_000)
  assert.deepEqual(other.handed, [])
})

test('when no fresh session comes the one that is open takes the channel in the end, and the owner is told', { ...opts, timeout: 90_000 }, async t => {
  const f = await fixture(t)
  const brief = { BGOS_NEW_WAIT_SECONDS: '8' }
  await f.start(named(ownId!, brief))
  const other = await f.beside(named(besideId!, brief).env)
  await letsGo(f, 1000)
  rmSync(f.marker, { force: true })
  await f.stop()
  await f.until(() => /promoting from passive/.test(other.log))
  await f.until(() => f.posts.length > 1)
  assert.match(f.posts[1]!, /this session continues/)
  assert.equal(readFileSync(f.pin, 'utf8'), oldPin)
  await f.until(() => f.io.of('/').sockets.size > 0)
  f.live(message(f.nextId(), 'still here?'))
  await f.until(() => other.handed.length > 0)
  assert.match(other.handed[0]!.content, /still here\?/)
})

test('rows the session had before /new are not taken for edits of them', opts, async t => {
  const f = await fixture(t)
  const old = await f.start()
  f.live(message(1000, 'one'), message(1001, 'two'))
  await f.until(() => old.length === 2)
  f.rows.push(message(1002, '/new', command), message(1003, 'AFTER-question'))
  f.reconnect()
  await f.until(() => old.length === 3)
  await reply(f)
  await f.until(() => existsSync(f.marker))
  f.reconnect()
  await sleep(3_000)
  assert.deepEqual(await f.start(), [])
  await sleep(1_500)
  assert.deepEqual(f.handed(), [])
  assert.equal(f.posts.length, 2)
})

// ── A sign-in code ───────────────────────────────────────────────────────────

const STATE = 'S'.repeat(20) + 'tateTATEtateTATEtateTAT'
const CODE = 'abcdefghijklmnopqrstuvwxyz0123456789#' + STATE
async function signIn(f: Rig) {
  writeFileSync(join(f.home, 'claude'), `#!/bin/sh
case "$1 $2" in
  "auth login") echo "https://claude.com/cai/oauth/authorize?code=true&state=${STATE}"; read code; exit 0;;
  "auth status") echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0;;
esac
exit 0
`, { mode: 0o755 })
  await f.start()
  f.live(message(1000, '/login subscription', { ...command, commandName: 'login', commandArgs: 'subscription' }))
  await f.until(() => f.posts.some((text) => text.includes('Open this link')))
}
const leaked = (f: Rig) => f.handed().filter((card) => card.content.includes(STATE))

test('a code that was withheld or used is neither handed over nor answered after a restart', posix, async t => {
  const f = await fixture(t)
  await signIn(f)
  f.live(message(f.nextId(), 'here is the code: ' + CODE))
  await f.until(() => f.posts.length === 2)
  assert.match(f.posts[1]!, /did not pass it on/)
  f.live(message(f.nextId(), CODE))
  await f.until(() => f.posts.length === 3)
  assert.match(f.posts[2]!, /Signed in/)
  await f.ack()
  await f.until(() => f.savedCursor() >= f.rows.at(-2)!.id)
  for (let boot = 0; boot < 2; boot++) {
    await f.stop()
    const witness = f.nextId()
    f.rows.push(message(witness, 'next'))
    const cards = await f.start()
    await f.until(() => cards.includes(witness))
    await sleep(1_000)
    assert.deepEqual(leaked(f), [])
    assert.equal(f.posts.length, 3)
  }
})

for (const rail of ['socket', 'poll', 'stream'] as const) {
  test(`a code pasted while /new is pending goes to the sign-in and to no session (${rail})`, posix, async t => {
    const f = await fixture(t, rail === 'stream')
    await signIn(f)
    if (rail === 'stream') f.io.emit('update_state', { assistantId, streamEpoch, seq: 0 })
    f.live(message(f.nextId(), 'something to work on', { chatId: 888 }))
    await f.until(() => f.handed().length === 1)
    await askNew(f)
    const before = f.posts.length
    const pasted = message(f.nextId(), CODE)
    if (rail === 'socket') f.live(pasted)
    else {
      f.rows.push(pasted)
      if (rail === 'poll') f.reconnect()
      else f.update(pasted, true)
    }
    await f.until(() => f.posts.length > before)
    assert.match(f.posts[before]!, /Signed in/)
    assert.equal(f.handed().length, 1)
    await f.stop()
    f.rows.push(message(f.nextId(), 'after the restart'))
    const fresh = await f.start()
    await f.until(() => fresh.length > 0)
    await sleep(1_500)
    assert.deepEqual(leaked(f), [])
    assert.equal(f.posts.length, before + 1, 'the used code was answered again')
  })
}

test('a code pasted once the old session has let go is kept from the fresh one too, and its owner is told', posix, async t => {
  const f = await fixture(t)
  await signIn(f)
  await letsGo(f)
  const before = f.posts.length
  f.live(message(f.nextId(), CODE))
  await sleep(1_000)
  await f.start()
  await f.until(() => f.posts.length > before)
  assert.match(f.posts[before]!, /did not pass it on/)
  await sleep(1_000)
  assert.deepEqual(f.handed(), [])
})

// ── Commands and what the owner is told ──────────────────────────────────────

test('an owner command that ran is not run again after a restart', posix, async t => {
  const f = await fixture(t)
  await signIn(f)
  f.live(message(f.nextId(), '/status', { ...command, commandName: 'status' }))
  await f.until(() => f.posts.length === 2)
  for (let boot = 0; boot < 2; boot++) {
    await f.start()
    await sleep(1_500)
    assert.equal(f.posts.length, 2, 'one /login, one /status, one answer each')
  }
})

test('a command whose answer never went out is answered after a restart, once', opts, async t => {
  const f = await fixture(t)
  await f.start()
  f.net.send = () => 'refused'
  f.live(message(1000, '/status', { ...command, commandName: 'status' }))
  await sleep(1_500)
  assert.deepEqual(f.posts, [])
  f.net.send = () => 'ok'
  await f.start()
  await f.until(() => f.posts.length > 0)
  await f.start()
  await sleep(1_500)
  assert.equal(f.posts.length, 1)
})

test('a cancel the owner was not told of is told as soon as a post gets through', opts, async t => {
  const f = await fixture(t)
  const cards = await f.start(waitTwo)
  let failures = 0
  f.net.send = (text) => (/did not start/.test(text) && failures++ < 2 ? 'refused' : 'ok')
  await askNew(f, 1000)
  await f.until(() => failures > 0)
  f.live(message(1002, 'still here?'))
  await f.until(() => cards.length > 0)
  assert.equal(f.posts.length, 1, 'a failed post does not hold the question up')
  await f.until(() => f.posts.length === 2)
  assert.match(f.posts[1]!, /this session continues/)
  await f.start()
  await sleep(1_500)
  assert.equal(f.posts.length, 2)
})

test('a cancel nobody was told of before the process ended is told by the next one', opts, async t => {
  const f = await fixture(t)
  await f.start(waitTwo)
  f.net.send = (text) => (/did not start/.test(text) ? 'refused' : 'ok')
  await letsGo(f, 1000)
  await f.until(() => readFileSync(f.pin, 'utf8') === oldPin)
  await sleep(500)
  await f.stop()
  assert.equal(f.posts.length, 1)
  f.net.send = () => 'ok'
  await f.start()
  await f.until(() => f.posts.length === 2)
  assert.match(f.posts[1]!, /this session continues/)
  await f.start()
  await sleep(1_500)
  assert.equal(f.posts.length, 2)
})

test('an answer to a chat that is gone is given up, not tried for ever', opts, async t => {
  const f = await fixture(t)
  await f.start(waitTwo)
  let tries = 0
  f.net.send = (text) => (/did not start/.test(text) && ++tries ? 'gone' : 'ok')
  await askNew(f, 1000)
  await f.until(() => tries > 0)
  await sleep(6_000)
  assert.equal(tries, 1)
  assert.equal(f.posts.length, 1)
})

test('a post that landed and was answered with an error is not posted twice, and is no answer to a question', opts, async t => {
  const f = await fixture(t)
  const cards = await f.start(waitTwo)
  let tries = 0
  f.net.send = (text) => (/did not start/.test(text) && ++tries ? 'lost' : 'ok')
  await askNew(f, 1000)
  // The question is in history before that post, and is first read after it.
  f.net.read = () => (tries > 0 ? 200 : 503)
  f.rows.push(message(1002, 'still here?'))
  await f.until(() => tries > 0)
  f.reconnect()
  await f.until(() => cards.length > 0)
  await sleep(5_000)
  assert.equal(f.posts.length, 2, 'the chat is read before a second try')
  await f.ack()
  await f.until(() => f.savedCursor() >= 1002)
  const later = await f.start()
  await f.until(() => later.length > 0)
  assert.deepEqual(later, [1002], 'only the daemon spoke after it')
  assert.equal(f.posts.length, 2)
})

test('a /new too old to run gets a reply, before the session that stays gets the question, and once', opts, async t => {
  const f = await fixture(t)
  const sentDate = new Date(Date.now() - 180_000).toISOString()
  f.rows.push(message(1000, '/new', { ...command, sentDate }), message(1001, 'and this?', { sentDate }))
  const cards = await f.start()
  await f.until(() => cards.length > 0 && f.posts.length > 0)
  assert.match(f.posts[0]!, /too late to run it, so this session continues/)
  assert.deepEqual(cards, [1001])
  assert.equal(readFileSync(f.pin, 'utf8'), oldPin)
  assert.ok(!existsSync(f.marker))
  await f.start()
  await sleep(1_500)
  assert.equal(f.posts.length, 1)
})
