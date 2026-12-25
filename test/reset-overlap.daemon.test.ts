/**
 * The owner's /new with both sessions running (test/helpers/reset-daemon.ts `overlap`). The old session keeps all it was
 * sent and answers it. It ends only once the fresh one has confirmed. The line is for what would be lost between the two.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { privateFiresPath, writePrivateJson } from '../lib/private-turn.mjs'
import { STARTING_LINE as LINE } from '../lib/session-gate.ts'
import { agentRow, assistantId, chatId, command, fixture, message, oldPin, opts as base, streamEpoch } from './helpers/reset-daemon.ts'

const opts = { ...base, timeout: 90_000 }
type Rig = Awaited<ReturnType<typeof fixture>>
type Run = Awaited<ReturnType<Rig['overlap']>>
const lines = (f: Rig) => f.rows.filter((row) => row.text === LINE && row.sender === 'assistant').map((row) => row.chatId)
const words = (session: Run['old'] | null) => (session?.handed ?? []).map((card) => card.content).join('\n')
const GREEN = 'what about green instead?'
const QUESTIONS = [{ text: 'Which colour?', options: [{ label: 'Blue', value: 'blue' }, { label: 'Red', value: 'red' }] }]
const asked = (f: Rig) => f.rows.find((row) => row.messageType === 'ask_user_input')!
/** The session that works answers in the chat, so it has nothing left to do there. */
const reply = (run: Run, text: string, chat = chatId) => run.old.client.callTool({ name: 'reply', arguments: { chat_id: String(chat), text } })
const askNew = async (f: Rig) => {
  const id = f.nextId()
  f.live(message(id, '/new', command))
  await f.until(() => f.posts.some((text) => /fresh session in this chat/.test(text)))
  return id
}
const ended = (f: Rig, run: Run) => f.until(() => run.ended)
/** The socket drops and comes back, and the daemon reads its chats again. */
async function reconnect(f: Rig) {
  const back = new Promise((resolve) => f.io.once('connection', resolve))
  f.reconnect()
  await back
  await sleep(500)
}

/** The owner's next question, which only the fresh session gets. */
async function nextQuestion(f: Rig, run: Run) {
  const id = f.nextId()
  f.live(message(id, 'the next question'))
  await f.until(() => run.fresh!.cards.includes(id))
  assert.ok(!run.old.cards.includes(id))
}

for (const kind of ['question', 'buttons'] as const) {
  for (const stream of [false, true]) {
    test(`an answer to a ${kind} card sent behind /new reaches the session that asked, which is not ended first${stream ? ' (stream)' : ''}`, opts, async t => {
      const f = await fixture(t, stream)
      const run = await f.overlap({ hold: true })
      if (stream) f.io.emit('update_state', { assistantId, streamEpoch, seq: 0 })
      f.live(message(999, 'ask me'))
      await f.until(() => run.old.cards.includes(999))
      if (kind === 'question') await f.call('ask_user_input', { chat_id: '501', wait_seconds: 0, questions: QUESTIONS })
      else await reply(run, 'Which colour?')
      const card = kind === 'question' ? asked(f) : f.rows.find((row) => row.text === 'Which colour?')!
      if (kind === 'buttons') f.buttons.set(card.id, [{ id: 1, text: 'Blue', callbackData: 'u:blue' }])
      await reconnect(f)
      await askNew(f)
      f.answer(card.id, GREEN)
      await reconnect(f)
      await f.until(() => /green/.test(words(run.old)))
      assert.ok(!run.ended && !run.fresh, 'the fresh one has not even started')
      await reply(run, 'Green it is.')
      run.hold = false
      await ended(f, run)
      assert.doesNotMatch(words(run.fresh), /green/)
      assert.deepEqual(lines(f), [])
      await nextQuestion(f, run)
    })
  }
}

test('what is sent while the fresh session starts is answered by the old one, and what comes after by the fresh one', opts, async t => {
  const f = await fixture(t)
  const run = await f.overlap({ hold: true })
  await askNew(f)
  const during = f.nextId()
  f.live(message(during, 'a question'), message(during + 1, 'one in another chat', { chatId: 888 }))
  await f.until(() => run.old.cards.length === 2)
  assert.deepEqual(run.old.cards, [during, during + 1])
  run.hold = false
  await f.until(() => existsSync(f.ready))
  await sleep(2_500)
  assert.ok(!run.ended, 'the old session has not answered yet')
  assert.deepEqual(run.fresh!.handed, [])
  await reply(run, 'Here you are.')
  await reply(run, 'And here.', 888)
  await ended(f, run)
  await nextQuestion(f, run)
  assert.deepEqual(run.fresh!.cards.filter((id) => id <= during + 1), [], 'an answered message comes back')
  assert.deepEqual(lines(f), [])
  assert.deepEqual(f.posts.slice(1), ['Here you are.', 'And here.'], 'one /new, one answer to it')
  assert.ok(!existsSync(f.marker) && !existsSync(f.taken) && !existsSync(f.ready))
  assert.notEqual(readFileSync(f.pin, 'utf8'), oldPin)
})

test('a question the old session took and did not answer in its time is given to the fresh one', opts, async t => {
  const f = await fixture(t)
  const run = await f.overlap({ env: { BGOS_NEW_FINISH_SECONDS: '4' } })
  await askNew(f)
  const id = f.nextId()
  f.live(message(id, 'a question'))
  await f.until(() => run.old.cards.includes(id))
  await run.old.client.callTool({ name: 'channel_ack', arguments: {} }) // it was seen, and nobody answered it
  await ended(f, run)
  await f.until(() => run.fresh!.cards.includes(id))
  assert.deepEqual(lines(f), [], 'it is not lost, so nobody is asked to send it again')
})

test('a second /new while the fresh session starts asks for that same one', opts, async t => {
  const f = await fixture(t)
  const run = await f.overlap({ hold: true })
  await askNew(f)
  f.live(message(f.nextId(), '/new', command))
  await f.until(() => f.posts.length === 2)
  assert.equal(f.posts[1], f.posts[0])
  const pin = readFileSync(f.pin, 'utf8')
  run.hold = false
  await ended(f, run)
  await nextQuestion(f, run)
  await sleep(1_500)
  assert.equal(readFileSync(f.pin, 'utf8'), pin)
  assert.ok(!existsSync(f.marker) && !existsSync(f.taken))
  assert.equal(f.posts.length, 2)
  assert.deepEqual(run.fresh!.cards.length, 1)
})

for (const letGo of [false, true]) {
  test(`a fresh session that ends before it confirmed costs nothing: the old one goes on with all of it${letGo ? ', also when it had let go' : ''}`, opts, async t => {
    const f = await fixture(t)
    const gap = letGo ? await between(t, f) : null
    const run = gap?.run ?? await f.overlap()
    if (!letGo) {
      f.live(message(999, 'a long one'))
      await f.until(() => run.old.cards.includes(999))
    }
    await askNew(f)
    if (gap) await gap.open()
    else await f.until(() => existsSync(f.ready))
    const waits = f.nextId()
    f.live(message(waits, 'a question meanwhile'))
    // Its claude ends, and the launcher takes the request away.
    run.stopWatching()
    await run.fresh!.client.close()
    gap?.close()
    rmSync(f.ready)
    await f.until(() => f.posts.some((text) => /this session continues/.test(text)))
    await f.until(() => run.old.cards.includes(waits))
    assert.equal(readFileSync(f.pin, 'utf8'), oldPin)
    const next = f.nextId()
    f.live(message(next, 'and now?'))
    await f.until(() => run.old.cards.includes(next))
    assert.deepEqual(run.old.cards, [...(letGo ? [] : [999]), waits, next])
    assert.deepEqual(run.fresh!.handed, [])
    assert.deepEqual(lines(f), [])
  })
}

test('a daemon that comes back inside the old session while the fresh one starts goes on answering there', opts, async t => {
  const f = await fixture(t)
  const run = await f.overlap({ hold: true })
  await askNew(f)
  await f.until(() => existsSync(f.taken))
  const cards = await f.start({ sameSession: true, env: { CLAUDE_CODE_SESSION_ID: oldPin } })
  const id = f.nextId()
  f.live(message(id, 'still you?'))
  await f.until(() => cards.includes(id))
  assert.ok(existsSync(f.taken) && !run.ended)
  assert.deepEqual(lines(f), [])
})

// ── Between the two ──────────────────────────────────────────────────────────

/** The old session has let go and the fresh one has not confirmed: here its arm waits on the chats it reads first. */
async function between(t: TestContext, f: Rig, over: Parameters<Rig['overlap']>[0] = {}) {
  let hold = true
  t.after(() => { hold = false })
  const run = await f.overlap(over)
  const letGo = () => /lets go of the channel/.test(run.old.log)
  const held = () => hold && letGo()
  f.net.wait = () => held() && sleep(100).then(held)
  return {
    run,
    async open() {
      await f.until(letGo)
      await sleep(1_500)
      assert.ok(!run.ended && existsSync(f.ready), 'the fresh one confirmed already')
    },
    close: () => { hold = false },
  }
}

/** The fresh session reads its chats, and is held before it can confirm: at the last chat it reads first. */
const [OTHER, LAST] = [502, 888]
async function handed(t: TestContext, f: Rig, over: Parameters<Rig['overlap']>[0] = {}) {
  for (const id of [OTHER, LAST]) f.chats.push({ id, assistantId, kind: 'main', userId: 'user_1' })
  let holds = (_chat: number) => true
  t.after(() => { holds = () => false })
  const run = await f.overlap(over)
  const letGo = () => /lets go of the channel/.test(run.old.log)
  f.net.wait = (chat) => letGo() && holds(chat) && sleep(50).then(() => holds(chat))
  return {
    run,
    /** The old session has let go, and the fresh one has not read a chat yet. */
    async open() {
      await f.until(letGo)
      await sleep(1_500)
      assert.deepEqual(run.fresh!.handed, [])
    },
    /** It reads all chats but the last. */
    read: () => { holds = (chat) => chat === LAST },
    /** Its claude ends, and the launcher takes the request away. */
    async ends() {
      run.stopWatching()
      await run.fresh!.client.close()
      holds = () => false
      rmSync(f.ready)
      await continues(f)
    },
    close: () => { holds = () => false },
  }
}
const continues = (f: Rig) => f.until(() => f.posts.some((text) => /this session continues/.test(text)))
/** What the hooks of the fresh session leave when it has begun this question. */
const begins = (f: Rig, id: number) => writePrivateJson(privateFiresPath(join(f.home, '.bgos-plugin-state'), assistantId),
  { v: 1, fires: { [`owner:${id}`]: Date.now() }, claims: { [`owner:${id}`]: 'its turn' } })

test('what the fresh session was handed in a chat the old one never read goes to the old one too', opts, async t => {
  const f = await fixture(t)
  const made = 503
  f.chats.push({ id: made, assistantId, kind: 'main', userId: 'user_1' })
  let old: Run['old'] | null = null
  f.net.made = (chat) => chat !== made || /lets go of the channel/.test(old?.log ?? '')
  const gap = await handed(t, f)
  const { run } = gap
  old = run.old
  await askNew(f)
  await gap.open()
  // The socket of the old one was down when it came, so only the chat holds it.
  const id = f.nextId()
  f.rows.push(message(id, 'a question in a new chat', { chatId: made }))
  gap.read()
  await f.until(() => run.fresh!.cards.includes(id))
  begins(f, id)
  await gap.ends()
  await f.until(() => run.old.cards.includes(id))
  await sleep(1_500)
  assert.deepEqual(run.old.cards, [id])
  assert.match(words(run.old), /\[Interrupted request\. Check earlier work before continuing\.\]\n/)
  assert.deepEqual(lines(f), [])
})

for (const slow of [false, true]) {
  test(`what the fresh session was handed and did not answer goes to the old one when it ${slow ? 'is too slow' : 'ends'} before it confirmed`, opts, async t => {
    const f = await fixture(t)
    const gap = await handed(t, f, { env: slow ? { BGOS_NEW_WAIT_SECONDS: '8' } : {} })
    const { run } = gap
    await askNew(f)
    await gap.open()
    // More than one restart would offer again, and one the fresh session does answer.
    const first = f.nextId()
    const questions = Array.from({ length: 12 }, (_, i) => first + i)
    f.live(...questions.map((id) => message(id, `question ${id}`)), message(first + 12, 'answered', { chatId: OTHER }))
    gap.read()
    await f.until(() => run.fresh!.cards.length === 13)
    await run.fresh!.client.callTool({ name: 'reply', arguments: { chat_id: String(OTHER), text: 'The answer.' } })
    begins(f, first)
    if (slow) {
      await continues(f)
      gap.close()
    } else await gap.ends()
    await f.until(() => run.old.cards.length >= 12)
    assert.ok(f.savedCursor() >= first + 11, 'the fresh one moved the saved place past all of them')
    const next = f.nextId()
    f.live(message(next, 'and now?'), message(next + 1, 'and here?', { chatId: OTHER }))
    await f.until(() => run.old.cards.includes(next + 1))
    await sleep(1_500)
    assert.deepEqual(run.old.cards, [...questions, next, next + 1], 'each once, in order, and not the one that has its answer')
    assert.match(run.old.handed[0]!.content, /^\[Interrupted request\. Check earlier work before continuing\.\]\nquestion/)
    assert.doesNotMatch(words(run.old), /already handled/)
    assert.deepEqual(lines(f), [])
  })
}

test('with the stream on, a question the fresh session had begun goes to the old one as interrupted too, not as already handled', opts, async t => {
  const f = await fixture(t, true)
  const gap = await handed(t, f)
  const { run } = gap
  f.io.emit('update_state', { assistantId, streamEpoch, seq: 0 })
  await askNew(f)
  await gap.open()
  const [first, second, third] = [f.nextId(), f.nextId() + 1, f.nextId() + 2]
  for (const id of [first, second, third]) {
    const row = message(id, `question ${id}`)
    f.rows.push(row)
    f.update(row, true)
  }
  gap.read()
  await f.until(() => run.fresh!.cards.length === 3)
  // It began two of them, one in a turn that names no claim, and called no tool: its place in the chat is not saved, so
  // the stream is what brings them back.
  writePrivateJson(privateFiresPath(join(f.home, '.bgos-plugin-state'), assistantId),
    { v: 1, fires: { [`owner:${first}`]: Date.now(), [`owner:${second}`]: Date.now() }, claims: { [`owner:${first}`]: 'its turn' } })
  await gap.ends()
  await f.until(() => run.old.cards.length >= 3)
  await sleep(1_500)
  assert.deepEqual(run.old.cards, [first, second, third], 'each once, in order')
  assert.match(run.old.log, new RegExp(`Stream replay message in chat ${chatId}: "question ${first}"`))
  const [begun, unclaimed, untouched] = run.old.handed.map((card) => card.content)
  assert.match(begun!, /^\[Interrupted request\. Check earlier work before continuing\.\]\nquestion/)
  assert.match(unclaimed!, /^\[Interrupted request: another session began this message at [^\]]+ and ended\. [^\]]+\]\nquestion/)
  assert.match(untouched!, /^question/)
  assert.doesNotMatch(words(run.old), /already handled/)
  assert.deepEqual(lines(f), [])
})

test('an answer the old session still owed does not pass for one to what only the fresh session was handed', opts, async t => {
  const f = await fixture(t)
  const gap = await handed(t, f, { env: { BGOS_NEW_FINISH_SECONDS: '4' } })
  const { run } = gap
  await askNew(f)
  const [before, after] = [f.nextId(), f.nextId() + 1]
  f.live(message(before, 'a long one'))
  await f.until(() => run.old.cards.includes(before))
  await gap.open()
  f.live(message(after, 'and another'))
  gap.read()
  await f.until(() => run.fresh!.cards.includes(after))
  await run.fresh!.client.callTool({ name: 'channel_ack', arguments: {} })
  await reply(run, 'The long answer.')
  await gap.ends()
  await f.until(() => run.old.cards.includes(after))
  await sleep(1_500)
  assert.deepEqual(run.old.cards, [before, after])
  assert.deepEqual(lines(f), [])
})

test('between the two only what comes once gets the line, and what a chat holds reaches the fresh session', opts, async t => {
  const f = await fixture(t)
  f.cursor(990)
  f.rows.push(message(990, 'which one?', agentRow))
  f.buttons.set(990, [{ id: 1, text: 'Blue', callbackData: 'u:blue' }])
  const gap = await between(t, f)
  const { run } = gap
  f.live(message(991, 'the frst draft'))
  await f.until(() => run.old.cards.includes(991))
  await run.old.client.callTool({ name: 'reply', arguments: { chat_id: '501', text: 'Got it. Which size?', buttons: [{ label: 'Small', value: 'small' }] } })
  await f.call('ask_user_input', { chat_id: '501', wait_seconds: 0, questions: QUESTIONS })
  await askNew(f)
  await gap.open()
  const [id, room] = [f.nextId(), 888]
  f.live(message(id, 'a question'))
  // One card the daemon only read, one it posted, and a question.
  f.answer(990, GREEN)
  f.answer(f.rows.find((row) => /Which size/.test(row.text))!.id, 'the big one')
  f.answer(asked(f).id, 'yellow in the end')
  await sleep(1_000)
  assert.deepEqual(lines(f), [], 'all four wait in the chat for the fresh one')

  f.live(message(id + 1, 'in a room only the socket brings', { chatId: room }))
  await f.until(() => lines(f).length === 1)
  const draft = f.rows.find((row) => row.id === 991)!
  Object.assign(draft, { text: 'the first draft', editedAt: new Date(Date.now() + 1_000).toISOString() })
  f.io.emit('message_edited', { ...draft, messageId: 991, assistantId })
  await f.until(() => lines(f).length === 2)
  f.io.emit('inbound_reaction', { assistantId, chatId, messageId: 991, reactionId: '1', emoji: '👍', senderRelationship: 'owner', reactorUserId: 'user_1', name: 'Owner' })
  await f.until(() => lines(f).length === 3)
  f.io.emit('voice_rpc', { rpcId: 'v', op: 'consult', assistantId, chatId, userId: 'user_1', payload: { callId: 'c1', name: 'claude_agent_consult', args: { question: 'what is on my calendar?' } } })
  await f.until(() => f.results.length > 0)
  assert.equal((f.results[0]!.body.payload as { text?: string }).text, LINE)

  gap.close()
  await ended(f, run)
  await f.until(() => run.fresh!.cards.includes(id))
  await nextQuestion(f, run)
  assert.deepEqual(lines(f), [room, chatId, chatId])
  assert.doesNotMatch(words(run.old), /a question|calendar|first draft/)
  assert.equal(run.fresh!.cards.filter((card) => card === id).length, 1)
  for (const answer of [/green/, /the big one/, /yellow in the end/]) await f.until(() => answer.test(words(run.fresh)))
  await sleep(2_000)
  assert.equal(run.fresh!.handed.length, 5, 'each of them once')
})

/** The next socket waits at the door until it is let in. */
function door(f: Rig) {
  let shut = false
  const waiting: Array<() => void> = []
  f.io.use((_socket, next) => { shut ? waiting.push(next) : next() })
  return {
    shut: () => { shut = true },
    async knocks() {
      await f.until(() => waiting.length > 0)
      await sleep(1_000)
    },
    /** The ids of those that are let in. */
    async open() {
      const inside: string[] = []
      f.io.on('connection', ({ id }) => inside.push(id))
      shut = false
      const all = waiting.splice(0)
      for (const next of all) next()
      await f.until(() => inside.length >= all.length)
      return inside
    },
    /** What the server tells a socket as it joins, once, and no other socket. */
    greet(ids: string[]) {
      f.io.to(ids).emit('meeting_state_resync', { meetingId: 7, currentSpeakerId: Number(assistantId), lastMessageId: 1 })
      f.io.to(ids).emit('lanes_state', { pairingId: 1, assistants: [{ assistantId: Number(assistantId), lanesOn: true }] })
    },
  }
}
function wasGreeted(run: Run): void {
  assert.equal(words(run.fresh).split('It is your turn').length, 2, 'the turn it holds in a meeting, once')
  assert.match(run.fresh!.log, /lanes are ON/)
}
const spoken = (f: Rig, rpcId: string, question: string) =>
  ({ rpcId, op: 'consult', assistantId, chatId, userId: 'user_1', payload: { callId: 'c' + rpcId, name: 'claude_agent_consult', args: { question } } })
const heardByOld = (f: Rig, count: number) => f.until(() => f.results.filter(({ body }) => (body.payload as { text?: string })?.text === LINE).length === count)

test('the fresh session takes over once its socket hears, and until then what comes once reaches the old one', opts, async t => {
  const f = await fixture(t)
  const socket = door(f)
  const run = await f.overlap()
  socket.shut()
  await askNew(f)
  await socket.knocks()
  assert.ok(!run.ended, 'it cannot hear yet')
  f.io.emit('voice_rpc', spoken(f, 'v1', 'what is on my calendar?'))
  await heardByOld(f, 1)
  const waits = f.nextId()
  f.live(message(waits, 'a question meanwhile'))
  // The server says that it is connected, and has not put it in the room of its agent yet.
  const inside = await socket.open()
  await f.until(() => /WS connected/.test(run.fresh!.log))
  f.io.except(inside).emit('voice_rpc', spoken(f, 'v2', 'and tomorrow?'))
  await heardByOld(f, 2)
  socket.greet(inside)
  await ended(f, run)
  f.io.emit('voice_rpc', spoken(f, 'v3', 'and on Sunday?'))
  await f.until(() => /on Sunday/.test(words(run.fresh)))
  wasGreeted(run)
  await f.until(() => run.fresh!.cards.includes(waits))
  assert.doesNotMatch(words(run.old) + words(run.fresh), /calendar|tomorrow/)
  assert.equal(run.fresh!.cards.filter((card) => card === waits).length, 1)
  assert.deepEqual(lines(f), [])
})

for (const acted of [false, true]) {
  test(`a tap and a card answer the fresh session was handed before it ended ${acted ? 'stay with it when it answered' : 'go to the old one'}`, opts, async t => {
    const f = await fixture(t, true)
    const run = await f.overlap()
    f.live(message(999, 'ask me'))
    await f.until(() => run.old.cards.includes(999))
    await run.old.client.callTool({ name: 'reply', arguments: { chat_id: '501', text: 'Which size?', buttons: [{ label: 'Small', value: 'small' }] } })
    await f.call('ask_user_input', { chat_id: '501', wait_seconds: 0, questions: QUESTIONS })
    const socket = door(f)
    let holds = true
    t.after(() => { holds = false })
    f.net.wait = () => holds && /lets go of the channel/.test(run.old.log) && sleep(50).then(() => holds)
    socket.shut()
    await askNew(f)
    await f.until(() => /lets go of the channel/.test(run.old.log))
    f.answer(f.rows.find((row) => row.text === 'Which size?')!.id, 'the big one')
    f.answer(asked(f).id, 'yellow in the end')
    holds = false
    await socket.knocks()
    await f.until(() => /the big one/.test(words(run.fresh)))
    if (acted) await run.fresh!.client.callTool({ name: 'reply', arguments: { chat_id: '501', text: 'The big one it is.' } })
    run.stopWatching()
    await run.fresh!.client.close()
    rmSync(f.ready)
    await continues(f)
    await f.until(() => /yellow in the end/.test(words(run.old)))
    if (!acted) await f.until(() => /the big one/.test(words(run.old)))
    await sleep(2_500)
    assert.equal(run.old.handed.filter((card) => /the big one/.test(card.content)).length, acted ? 0 : 1)
    assert.equal(run.old.handed.filter((card) => /yellow in the end/.test(card.content)).length, 1)
    assert.deepEqual(lines(f), [])
  })
}

test('a fresh session that lost the channel while it armed waits for its socket too when it has it again', opts, async t => {
  const f = await fixture(t)
  const socket = door(f)
  const gap = await handed(t, f)
  const { run } = gap
  await askNew(f)
  await gap.open()
  gap.read()
  writeFileSync(f.lock, JSON.stringify({ pid: process.pid, heartbeatAt: Date.now() + 60_000 }))
  gap.close()
  await f.until(() => /pairing lock now held by pid/.test(run.fresh!.log))
  socket.shut()
  f.reconnect()
  const id = f.nextId()
  f.live(message(id, 'a question meanwhile'))
  rmSync(f.lock)
  await f.until(() => /pairing lock reclaimed on recheck/.test(run.fresh!.log.split('pairing lock now held by pid')[1]!))
  await sleep(2_000)
  assert.ok(!run.ended, 'it cannot hear yet')
  socket.greet(await socket.open())
  await ended(f, run)
  await f.until(() => run.fresh!.cards.includes(id))
  await f.until(() => /your turn/.test(words(run.fresh)))
  wasGreeted(run)
  assert.deepEqual(run.old.cards, [])
  assert.deepEqual(lines(f), [])
})

test('a socket that does not open does not hold up the /new, and what waits in the chats is read', opts, async t => {
  const f = await fixture(t)
  const socket = door(f)
  const run = await f.overlap()
  socket.shut()
  await askNew(f)
  await socket.knocks()
  const id = f.nextId()
  f.live(message(id, 'a question meanwhile'))
  await ended(f, run)
  assert.match(run.fresh!.log, /the socket is not open yet/)
  await f.until(() => run.fresh!.cards.includes(id))
  assert.ok(!run.old.cards.includes(id))
})

// The time to finish begins once the fresh session is up. With `slow` the tap is older than that whole time.
for (const slow of [false, true]) {
  test(`a tap the old session took and did not finish in its time gets the line, because no chat offers it again${slow ? ', also when the fresh one was slow to start' : ''}`, opts, async t => {
    const f = await fixture(t)
    f.cursor(990)
    for (const id of [989, 990]) {
      f.rows.push(message(id, 'which one?', agentRow))
      f.buttons.set(id, [{ id: 1, text: 'Blue', callbackData: 'u:blue' }])
    }
    // Quiet for longer than all of this takes, so that only its time ends it.
    const run = await f.overlap({ hold: true, env: { BGOS_NEW_FINISH_SECONDS: '4', BGOS_NEW_QUIET_SECONDS: '5' } })
    f.answer(989, 'yellow')
    await reconnect(f)
    await f.until(() => /yellow/.test(words(run.old)))
    await reply(run, 'Yellow it is.')
    await askNew(f)
    f.answer(990, GREEN)
    f.reconnect()
    await f.until(() => /green/.test(words(run.old)))
    if (slow) await sleep(3_000)
    run.hold = false
    await ended(f, run)
    assert.match(run.old.log, /did not finish in 4s/)
    await f.until(() => lines(f).length > 0)
    await sleep(1_000)
    assert.deepEqual(lines(f), [chatId], 'one line: the tap from before the /new had its answer')
    assert.doesNotMatch(words(run.fresh), /green/)
  })
}
