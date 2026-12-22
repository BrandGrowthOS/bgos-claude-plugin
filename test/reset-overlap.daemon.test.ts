/**
 * The owner's /new with both sessions running (test/helpers/reset-daemon.ts `overlap`). The old session keeps all it was
 * sent and answers it. It ends only once the fresh one has confirmed. The line is for what would be lost between the two.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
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
  f.io.emit('inbound_reaction', { assistantId, chatId, messageId: 991, reactionId: '1', emoji: '👍', senderRelationship: 'owner', reactorUserId: 'u1', name: 'Owner' })
  await f.until(() => lines(f).length === 3)
  f.io.emit('voice_rpc', { rpcId: 'v', op: 'consult', assistantId, chatId, userId: 'u1', payload: { callId: 'c1', name: 'claude_agent_consult', args: { question: 'what is on my calendar?' } } })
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

test('a tap the old session took and did not finish in its time gets the line, because no chat offers it again', opts, async t => {
  const f = await fixture(t)
  f.cursor(990)
  f.rows.push(message(990, 'which one?', agentRow))
  f.buttons.set(990, [{ id: 1, text: 'Blue', callbackData: 'u:blue' }])
  const run = await f.overlap({ env: { BGOS_NEW_FINISH_SECONDS: '4' } })
  await askNew(f)
  f.answer(990, GREEN)
  f.reconnect()
  await f.until(() => /green/.test(words(run.old)))
  await ended(f, run)
  await f.until(() => lines(f).length > 0)
  await sleep(1_000)
  assert.deepEqual(lines(f), [chatId])
})
