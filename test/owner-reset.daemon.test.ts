/**
 * The owner's /new against the real Bun daemon (test/helpers/reset-daemon.ts), across restarts, under a launcher that
 * runs one session at a time: the one that is there answers what it was given, and only then its restart is asked for.
 * Two sessions at once: reset-overlap.daemon.test.ts.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { supervisorFileBody } from '../bin/hoai-core.mjs'
import { STARTING_LINE as LINE } from '../lib/session-gate.ts'
import { agentRow, assistantId, command, fixture, message, oldPin, opts, streamEpoch } from './helpers/reset-daemon.ts'

type Rig = Awaited<ReturnType<typeof fixture>>
/** The fresh session gets what the old one left unanswered (`left`), and the next question as usual. Nobody is asked to
 *  send anything again. */
async function startsFresh(f: Rig, options?: Parameters<Rig['start']>[0], left: number[] = []) {
  const said = f.posts.length
  const fresh = await f.start(options)
  const next = f.nextId()
  f.live(message(next, 'the next question'))
  await f.until(() => fresh.includes(next))
  assert.deepEqual(fresh, [...left, next])
  assert.equal(f.posts.length, said)
  assert.ok(!f.posts.includes(LINE))
}
/** The session that is there answers what it was given, and its restart is asked for after that and not before. */
async function finishes(f: Rig, ...chats: number[]) {
  assert.ok(!existsSync(f.marker), 'the restart is asked for while a question waits')
  for (const chat of chats.length ? chats : [501]) await f.call('reply', { chat_id: String(chat), text: 'Here you are.' })
  await f.until(() => existsSync(f.marker))
}

test('boot waits for authority before /new, and what was sent behind it is answered before that session ends', opts, async t => {
  const f = await fixture(t)
  f.rows.push(message(1000, '/new', command), message(1001, 'AFTER-question'))
  const old = await f.start()
  await f.until(() => old.length > 0)
  assert.deepEqual(old, [1001])
  assert.match(f.posts[0]!, /fresh session in this chat/)
  await sleep(2_500)
  await finishes(f)
  assert.equal(JSON.parse(readFileSync(f.marker, 'utf8')).reason, 'owner_reset')
  const fresh = readFileSync(f.pin, 'utf8')
  assert.notEqual(fresh, oldPin)
  await startsFresh(f)
  assert.equal(readFileSync(f.pin, 'utf8'), fresh)
})

test('an answer to a question card given behind /new, both waiting when the agent starts, reaches the session that asked', opts, async t => {
  const f = await fixture(t)
  await f.start()
  f.live(message(999, 'ask me'))
  await f.until(() => f.handed().length > 0)
  await f.call('ask_user_input', { chat_id: '501', wait_seconds: 0, questions: [{ text: 'Which colour?', options: [{ label: 'Blue', value: 'blue' }, { label: 'Red', value: 'red' }] }] })
  await sleep(1_000)
  await f.stop()
  f.rows.push(message(f.nextId(), '/new', command))
  f.answer(f.rows.find((row) => row.messageType === 'ask_user_input')!.id, 'what about green instead?')
  await f.start()
  await f.until(() => f.handed().some((card) => /green/.test(card.content)))
  await sleep(2_500)
  await finishes(f)
  await startsFresh(f)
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
  const next = await f.start()
  await f.until(() => next.length > 0)
  assert.deepEqual(next, [1001])
  await finishes(f)
  await startsFresh(f)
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

  // Only a new command can start a fresh session.
  f.rows.push(message(1004, '/new', command))
  f.reconnect()
  await f.until(() => f.posts.length === 2)
  assert.match(f.posts[1]!, /fresh session in this chat/)
  await finishes(f)
  await startsFresh(f)
})

for (const answered of [true, false]) {
  test('a question behind a refused /new ' + (answered ? 'is delivered once when the session answered it' : 'comes back when only the daemon spoke after it'), opts, async t => {
    const f = await fixture(t)
    writeFileSync(f.supervisor, JSON.stringify({ pid: process.pid, capabilities: ['relaunch'] }))
    f.rows.push(message(1000, '/new', command), message(1001, 'still here?'))
    const cards = await f.start()
    await f.until(() => f.posts.length > 0 && cards.length > 0)
    await f.ack()
    await f.until(() => f.savedCursor() >= 1001)
    await f.stop()
    assert.equal(f.rows.at(-1)?.id, 1002, 'the refusal is the row right after the question')
    if (answered) f.rows.push(message(1003, 'Yes, I am here.', agentRow))
    writeFileSync(f.supervisor, supervisorFileBody(process.pid, new Date().toISOString()))
    f.rows.push(message(1004, 'after upgrade'))
    const resumed = await f.start()
    await f.until(() => resumed.includes(1004))
    assert.deepEqual([...cards, ...resumed], answered ? [1001, 1004] : [1001, 1001, 1004])
    assert.equal(readFileSync(f.pin, 'utf8'), oldPin)
    assert.ok(!existsSync(f.marker))
    assert.equal(f.posts.length, 1)
  })
}

test('a /new refused while the inbox missed its chat stays refused after the inbox returns', opts, async t => {
  const f = await fixture(t)
  const listed = f.chats.splice(0)
  const first = await f.start()
  f.live(message(1000, '/new', command), message(1001, 'and this?'))
  await f.until(() => first.length > 0)
  const refusal = f.posts[0]
  assert.ok(refusal, 'what came while the chat was looked up waits for the answer to the /new')
  f.live(message(1004, 'and this?'))
  await f.until(() => first.length > 1)
  assert.deepEqual(first, [1001, 1004], 'no fresh session starts, so nobody is asked to send anything again')
  await f.stop()
  f.chats.push(...listed)
  f.cursor(1004) // a chat the inbox does not list keeps no cursor of its own
  f.rows.push(message(1005, 'Here.', agentRow), message(1006, 'still here?'))
  const second = await f.start()
  await f.until(() => second.length > 0 || f.posts.length > 1)
  assert.ok(!existsSync(f.marker), 'a refused /new ran at restart')
  assert.deepEqual(second, [1006])
  assert.equal(readFileSync(f.pin, 'utf8'), oldPin)
  assert.equal(f.posts.length, 1)
  assert.doesNotMatch(refusal, /only the owner/i, 'an unknown chat says nothing about who asked')
  assert.match(refusal, /this session continues/i)
})

test('a chat the last inbox read missed is looked up before its /new is decided', opts, async t => {
  const f = await fixture(t)
  const listed = f.chats.splice(0)
  const old = await f.start()
  f.chats.push(...listed)
  f.live(message(1000, '/new', command))
  await f.until(() => f.posts.length > 0)
  assert.match(f.posts[0]!, /fresh session in this chat/)
  await f.until(() => existsSync(f.marker)) // it was given nothing, so it has nothing to finish
  await startsFresh(f)
  assert.deepEqual(old, [])
})

test('a guest is refused once across restarts, and never in place of a waiting owner', opts, async t => {
  const f = await fixture(t)
  const guest = { chatId: 777, senderUserId: 'guest' }
  f.chats.push({ id: 777, assistantId, kind: 'main', userId: 'guest' })
  f.rows.push(message(1005, '/new', { ...command, ...guest }))
  assert.deepEqual(await f.start(), [])
  await f.until(() => f.posts.length > 0)
  assert.match(f.posts[0]!, /only the owner/i)
  await f.stop()
  f.rows.push(message(1007, 'I will keep this chat', guest))
  const second = await f.start()
  await f.until(() => second.includes(1007))
  assert.equal(f.posts.length, 1, 'one guest command, one refusal')
  assert.equal(readFileSync(f.pin, 'utf8'), oldPin)
  assert.ok(!existsSync(f.marker))
  await f.stop()
  // An older id than the guest's, in the owner's chat, and nobody has decided it.
  f.rows.unshift(message(1003, '/new', command))
  await f.start()
  await f.until(() => f.posts.some((text) => /fresh session in this chat/.test(text)))
  await f.until(() => existsSync(f.marker))
})

test('a guest who sends /login is refused once across restarts too', opts, async t => {
  const f = await fixture(t)
  f.rows.push(message(1000, '/login', { ...command, commandName: 'login', senderUserId: 'guest' }))
  await f.start()
  await f.until(() => f.posts.length > 0)
  assert.match(f.posts[0]!, /login was not run/)
  await f.stop()
  f.rows.push(message(1002, 'still here?'))
  const later = await f.start()
  await f.until(() => later.includes(1002))
  assert.equal(f.posts.length, 1)
})

test('what is sent once the old session has finished waits for the fresh one, however long the launcher takes', { ...opts, timeout: 90_000 }, async t => {
  const f = await fixture(t)
  const old = await f.start()
  f.live(message(1000, '/new', command), message(1001, 'first question after the reset'))
  await f.until(() => old.length > 0)
  await finishes(f)
  await sleep(31_000)
  const waits = f.nextId()
  f.live(message(waits, 'and now?'))
  f.reconnect()
  await sleep(3_000)
  await f.ack()
  assert.deepEqual(old, [1001], 'the session being replaced took another question')
  assert.equal(f.posts.length, 2, 'nothing is lost, so nobody is asked to send it again')
  assert.ok(existsSync(f.marker), 'the launcher has not taken the request yet')
  await startsFresh(f, undefined, [waits])
})

test('a restart that never comes is called off once, and the session that stays gets what is sent from then on', opts, async t => {
  const f = await fixture(t)
  const cards = await f.start({ env: { BGOS_NEW_WAIT_SECONDS: '2' } })
  f.live(message(1000, '/new', command), message(1001, 'still here?'))
  await f.until(() => cards.length > 0)
  await finishes(f)
  const meanwhile = f.nextId()
  f.live(message(meanwhile, 'and now?'))
  await f.until(() => f.posts.length === 3)
  assert.match(f.posts[0]!, /fresh session in this chat/)
  assert.match(f.posts[2]!, /this session continues/i)
  assert.ok(!existsSync(f.marker), 'a request called off cannot be taken later')
  assert.equal(readFileSync(f.pin, 'utf8'), oldPin)
  await f.until(() => cards.includes(meanwhile))
  const after = f.nextId()
  f.live(message(after, 'still here?'))
  await f.until(() => cards.includes(after))
  assert.deepEqual(cards, [1001, meanwhile, after])
  await f.ack()
  await f.until(() => f.savedCursor() >= after)
  await f.stop()
  f.rows.push(message(after + 1, 'Yes.', agentRow), message(after + 2, 'next'))
  const later = await f.start()
  await f.until(() => later.includes(after + 2) || f.posts.length > 3)
  assert.deepEqual(later, [after + 2])
  assert.equal(f.posts.length, 3)
  assert.ok(!existsSync(f.marker))
  assert.equal(readFileSync(f.pin, 'utf8'), oldPin)
  // The next /new asks again.
  f.live(message(f.nextId(), '/new', command))
  await f.until(() => f.posts.length > 3)
  assert.match(f.posts[3]!, /fresh session in this chat/)
  await finishes(f)
  assert.notEqual(readFileSync(f.pin, 'utf8'), oldPin)
})

test('behind a /new that cannot be saved everything waits, and goes its way once the disk is back', opts, async t => {
  const f = await fixture(t)
  const ledger = join(f.home, '.bgos-agent', '42', 'settled.json')
  mkdirSync(ledger) // nothing can be written over a folder
  f.chats.push({ id: 777, assistantId, kind: 'other', userId: 'user_1' })
  const old = await f.start()
  f.live(message(998, '/new', { ...command, senderUserId: 'guest' }), message(999, 'before'))
  await f.until(() => old.length > 0)
  f.live(message(1000, '/new', command), message(1001, 'AFTER-question'))
  // A read of the chats meanwhile. The socket moved the cursor to the /new, so it finds the question alone.
  f.reconnect()
  await sleep(2_500)
  assert.deepEqual(old, [999], 'a guest turns nobody away')
  f.live(message(1002, 'and in another chat', { chatId: 777 }))
  await f.until(() => old.includes(1002))
  assert.deepEqual(f.posts, [], 'nothing starts yet, so nobody is told that it does')
  assert.equal(readFileSync(f.pin, 'utf8'), oldPin)
  assert.ok(!existsSync(f.marker))
  rmSync(ledger, { recursive: true })
  await f.until(() => old.includes(1001))
  assert.match(f.posts[0]!, /fresh session in this chat/)
  await finishes(f, 501, 777)
  await startsFresh(f)
  assert.deepEqual(old, [999, 1002, 1001], 'what waited is answered by the session that is there')
  assert.equal(f.posts.length, 3)
})

test('a daemon that comes back inside the old session goes on finishing, and then hands it nothing more', opts, async t => {
  const f = await fixture(t)
  const inOld = { env: { CLAUDE_CODE_SESSION_ID: oldPin } }
  const left: number[] = []
  const askAgain = async () => {
    left.push(f.nextId())
    f.live(message(left.at(-1)!, 'AFTER-question'))
    await sleep(2_500)
  }
  const first = await f.start(inOld)
  f.live(message(1000, '/new', command), message(1001, 'one more'))
  await f.until(() => first.length > 0)
  await f.ack()
  const finishing = await f.start({ ...inOld, sameSession: true })
  await f.until(() => finishing.length > 0)
  await finishes(f)
  await f.stop()
  // The launcher reads the request, has it and ends claude, and then no file is there: still the session /new replaces.
  for (const step of [() => {}, () => renameSync(f.marker, f.taken), () => rmSync(f.taken)]) {
    step()
    const back = await f.beside(inOld.env)
    await askAgain()
    await back.client.close()
    assert.deepEqual(back.handed, [])
  }
  assert.deepEqual([first, finishing], [[1001], [1001]])
  await startsFresh(f, { env: { CLAUDE_CODE_SESSION_ID: readFileSync(f.pin, 'utf8') } }, left)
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
  f.reconnect()
  await f.until(() => old.length > 1)
  assert.deepEqual(old, [1000, 1002])
  await finishes(f)
  const fresh = await f.start()
  // The command and what is older. A later row whose frame comes again is handed over again, as after any restart.
  for (const row of f.rows.slice(0, 2)) f.io.emit('inbound_message', { ...row, assistantId, messageId: row.id })
  f.live(message(1005, 'live'))
  await f.until(() => fresh.includes(1005))
  assert.deepEqual(fresh, [1005])
  await f.stop()
  f.rows.splice(3, 1) // A restart before the daemon's own answer reached history.
  f.cursor(999)
  // A cursor that far back brings an answered row again, with or without a /new. Never one from before it.
  const again = await f.start()
  await f.until(() => again.length > 1)
  assert.deepEqual([...again].sort(), [1002, 1005])
  assert.equal(f.posts.length, 2)
})

test('a stamped follow-up is answered once and the stream goes past it, without a saved chat cursor', opts, async t => {
  const f = await fixture(t, true)
  const old = await f.start()
  f.io.emit('update_state', { assistantId, streamEpoch, seq: 0 })
  f.rows.push(message(1000, '/new', command), message(1001, 'AFTER-question'))
  for (const row of f.rows) f.update(row, true)
  await f.until(() => old.length > 0)
  await finishes(f)
  await f.until(() => f.seq() === 2)
  await f.stop()
  assert.deepEqual(old, [1001])
  f.since.length = 0
  await startsFresh(f)
  assert.ok(f.since.every((from) => from === 2), 'the next daemon asks for nothing older')
})

test('rows only the stream has yet are answered too, and do not come back at the next boot', opts, async t => {
  const f = await fixture(t, true)
  await f.start()
  await f.stop()
  f.update(message(1000, '', command))
  f.update(message(1001, 'stream only'))
  const old = await f.start()
  await f.until(() => old.length > 0)
  assert.deepEqual(old, [1001])
  await finishes(f)
  await f.stop()
  f.rows.length = 0 // no history projection yet, even for what was answered
  assert.deepEqual(await f.start(), [])
  await f.until(() => f.seq() === 2)
  await sleep(1_000)
  assert.deepEqual(f.handed(), [])
  assert.equal(f.posts.length, 2)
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
    const saved = JSON.parse(readFileSync(join(f.home, '.bgos-agent', '42', 'settled.json'), 'utf8'))
    assert.equal(saved.handoff?.messageId, 1000, 'replay must save the request before advancing')
    await f.until(() => f.posts.length > 0 && existsSync(f.marker))
    assert.match(f.posts[0]!, /fresh session/)
    assert.deepEqual(cards, [])
  })
}
