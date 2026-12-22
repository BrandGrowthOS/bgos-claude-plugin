/**
 * The gate and the settled store in the real Bun daemon (test/helpers/reset-daemon.ts):
 * nothing meant for the next session reaches the old one, nothing is lost, and
 * what the daemon dealt with itself is neither replayed nor answered again.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { agentRow, assistantId, chatId, command, fixture, message, oldPin, opts, streamEpoch } from './helpers/reset-daemon.ts'

type Rig = Awaited<ReturnType<typeof fixture>>
const waitTwo = { env: { BGOS_NEW_WAIT_SECONDS: '2' } }
const posix = { ...opts, skip: opts.skip || (process.platform === 'win32' && 'the stand-in claude is a shell script') }

/** The owner sends /new, and the daemon says a fresh session is starting. */
async function askNew(f: Rig, id = f.nextId()) {
  const before = f.posts.length
  f.live(message(id, '/new', command))
  await f.until(() => f.posts.length > before)
  assert.match(f.posts[before]!, /fresh session/)
}

/** A card with one button, which the owner answers in words. */
function askColour(f: Rig) {
  f.rows.push(message(990, 'which one?', agentRow))
  f.buttons.set(990, [{ id: 1, text: 'Blue', callbackData: 'u:blue' }])
}
const GREEN = 'what about green instead?'
const speak = (f: Rig) => f.io.emit('voice_task_dispatch', {
  assistant_id: assistantId, task_id: 'vt1', question: 'what is on my calendar?', chat_id: chatId, confirmed: true,
})
const events = (f: Rig) => f.handed().map((card) => card.event)
function held(f: Rig): unknown[] {
  const path = join(f.home, '.bgos-agent', '42', 'held-input.json')
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as { held: unknown[] }).held : []
}

test('a tap, a spoken question and a chat the inbox does not list wait for the fresh session, and reach it once', opts, async t => {
  const f = await fixture(t)
  f.cursor(1000)
  askColour(f)
  await f.start()
  await askNew(f, 1001)
  speak(f)
  const other = f.nextId()
  f.live(message(other, 'a question in another chat', { chatId: 888 }))
  await f.until(() => held(f).length === 2)
  f.answer(990, GREEN)
  f.reconnect()
  await f.until(() => held(f).length === 3)
  await sleep(500)
  assert.deepEqual(f.handed(), [], 'the session being replaced took one of them')
  await f.stop()

  await f.start()
  await f.until(() => f.handed().length >= 3)
  await sleep(1_000)
  assert.deepEqual(events(f).sort(), ['button_clicked', 'message', 'voice_task_dispatch'])
  const [tap, task, asked] = ['button_clicked', 'voice_task_dispatch', 'message'].map((event) => f.handed().find((card) => card.event === event)!)
  assert.match(tap!.content, /what about green instead\?/)
  assert.match(task!.content, /what is on my calendar\?/)
  assert.doesNotMatch(task!.content, /hoai-private-turn/, 'a task read back from a file opens no turn of the owner')
  assert.equal(asked!.id, other)
  assert.deepEqual(held(f), [])
  await f.stop()

  await f.start()
  await sleep(1_500)
  assert.deepEqual(events(f).filter((event) => event !== 'message'), [], 'and not again after that')
  assert.equal(f.posts.length, 1)
})

test('the same three stay with the session that runs when the restart never comes', opts, async t => {
  const f = await fixture(t)
  f.cursor(1000)
  askColour(f)
  await f.start({ env: { BGOS_NEW_WAIT_SECONDS: '5' } })
  await askNew(f, 1001)
  speak(f)
  f.live(message(f.nextId(), 'a question in another chat', { chatId: 888 }))
  await f.until(() => held(f).length === 2)
  f.answer(990, GREEN)
  f.reconnect()
  await f.until(() => held(f).length === 3)
  assert.deepEqual(f.handed(), [])
  await f.until(() => f.handed().length >= 3)
  await sleep(1_500)
  assert.deepEqual(events(f).sort(), ['button_clicked', 'message', 'voice_task_dispatch'])
  assert.equal(f.posts.length, 2)
  assert.match(f.posts[1]!, /this session continues/)
  assert.equal(readFileSync(f.pin, 'utf8'), oldPin)
})

test('with the stream on, a tap and a question behind /new wait too, and arrive once', opts, async t => {
  const f = await fixture(t, true)
  askColour(f)
  await f.start()
  f.io.emit('update_state', { assistantId, streamEpoch, seq: 0 })
  const asked = [message(1000, '/new', command), message(1001, 'AFTER-question')]
  f.rows.push(...asked)
  f.update(asked[0]!, true)
  await f.until(() => f.posts.length > 0)
  f.answer(990, GREEN)
  await f.until(() => held(f).length > 0)
  f.update(asked[1]!, true)
  await sleep(2_000)
  assert.deepEqual(f.handed(), [])
  await f.stop()
  await f.start()
  await f.until(() => f.handed().length >= 2)
  await sleep(1_500)
  assert.deepEqual(f.handed().map((card) => [card.id, card.event]).sort(), [[1001, 'message'], [990, 'button_clicked']])
  assert.equal(f.seq(), 3)
  assert.equal(f.posts.length, 1)
})

test('what was held is read again: a deleted message stays away, an edited one comes with its last words', opts, async t => {
  const f = await fixture(t)
  await f.start()
  await askNew(f, 1000)
  const [gone, changed] = [f.nextId(), f.nextId() + 1]
  f.live(message(gone, 'never mind', { chatId: 888 }), message(changed, 'the frst draft', { chatId: 888 }))
  await f.until(() => held(f).length === 2)
  await f.stop()
  f.rows.splice(f.rows.findIndex((row) => row.id === gone), 1)
  Object.assign(f.rows.find((row) => row.id === changed)!, { text: 'the first draft', editedAt: new Date().toISOString() })
  await f.start()
  await f.until(() => f.handed().length > 0)
  await sleep(1_500)
  assert.deepEqual(f.handed().map((card) => card.id), [changed])
  assert.match(f.handed()[0]!.content, /the first draft/)
})

test('a held message that cannot be read yet is tried again, and one the server refuses for good is not lost in silence', opts, async t => {
  const f = await fixture(t)
  await f.start()
  await askNew(f, 1000)
  const [later, gone] = [f.nextId(), f.nextId() + 1]
  f.live(message(later, 'in a moment', { chatId: 888 }), message(gone, 'in a chat I lost', { chatId: 999 }))
  await f.until(() => held(f).length === 2)
  let reads = 0
  f.net.read = (chat) => (chat === 999 ? 404 : chat === 888 && reads++ < 2 ? 503 : 200)
  await f.start()
  await f.until(() => f.handed().length === 2)
  const [note, came] = [f.handed().find((card) => card.id === gone)!, f.handed().find((card) => card.id === later)!]
  assert.equal(note.event, 'message_unreadable')
  assert.match(note.content, /ask them to send it again/)
  assert.doesNotMatch(note.content, /in a chat I lost/)
  assert.match(came.content, /in a moment/)
  assert.deepEqual(held(f), [])
})

test('rows the session had before /new are not taken for edits of them', opts, async t => {
  const f = await fixture(t)
  const old = await f.start()
  f.live(message(1000, 'one'), message(1001, 'two'))
  await f.until(() => old.length === 2)
  f.rows.push(message(1002, '/new', command), message(1003, 'AFTER-question'))
  f.reconnect()
  await f.until(() => f.posts.length > 0)
  f.reconnect()
  await sleep(3_000)
  assert.deepEqual(await f.start(), [1003])
  await sleep(1_500)
  assert.deepEqual(f.handed().map((card) => card.id), [1003])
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
    assert.deepEqual(f.handed(), [])
    await f.stop()
    f.rows.push(message(f.nextId(), 'after the restart'))
    const fresh = await f.start()
    await f.until(() => fresh.length > 0)
    await sleep(1_500)
    assert.deepEqual(leaked(f), [])
    assert.equal(f.posts.length, before + 1, 'the used code was answered again')
  })
}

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
  await askNew(f, 1000)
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
  f.net.send = (text) => (/did not start/.test(text) ? 'lost' : 'ok')
  await askNew(f, 1000)
  f.live(message(1002, 'still here?'))
  await f.until(() => cards.length > 0)
  await f.until(() => f.posts.length === 2)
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
