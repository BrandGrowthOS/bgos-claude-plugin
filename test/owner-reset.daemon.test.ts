/** The owner's /new against the real Bun daemon (test/helpers/reset-daemon.ts), across restarts. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { supervisorFileBody } from '../bin/hoai-core.mjs'
import { STARTING_LINE as LINE } from '../lib/session-gate.ts'
import { agentRow, assistantId, command, fixture, message, oldPin, opts, streamEpoch } from './helpers/reset-daemon.ts'

type Rig = Awaited<ReturnType<typeof fixture>>
/** The fresh session gets nothing sent before it ran, and the next question as usual. */
async function startsFresh(f: Rig, options?: Parameters<Rig['start']>[0]) {
  const said = f.posts.length
  const fresh = await f.start(options)
  const next = f.nextId()
  f.live(message(next, 'the next question'))
  await f.until(() => fresh.includes(next))
  assert.deepEqual(fresh, [next])
  assert.equal(f.posts.length, said)
}

test('boot waits for authority before /new, and what was sent behind it gets the line and no session', opts, async t => {
  const f = await fixture(t)
  f.rows.push(message(1000, '/new', command), message(1001, 'AFTER-question'))
  const old = await f.start()
  await f.until(() => f.posts.length > 1 || old.length > 0)
  assert.deepEqual(old, [])
  assert.match(f.posts[0]!, /fresh session in this chat/)
  assert.equal(f.posts[1], LINE)
  assert.equal(JSON.parse(readFileSync(f.marker, 'utf8')).reason, 'owner_reset')
  const fresh = readFileSync(f.pin, 'utf8')
  assert.notEqual(fresh, oldPin)
  await startsFresh(f)
  assert.equal(readFileSync(f.pin, 'utf8'), fresh)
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
  await f.until(() => f.posts.length > 1)
  assert.equal(f.posts[1], LINE)
  assert.ok(existsSync(f.marker))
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
  assert.ok(existsSync(f.marker))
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
  assert.ok(existsSync(f.marker))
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
  assert.ok(existsSync(f.marker))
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

test('the old session gets no question however long the launcher takes', { ...opts, timeout: 90_000 }, async t => {
  const f = await fixture(t)
  const old = await f.start()
  f.live(message(1000, '/new', command), message(1001, 'first question after the reset'))
  await f.until(() => f.posts.length > 1)
  await sleep(31_000)
  f.live(message(f.nextId(), 'and now?'))
  await f.until(() => f.posts.length > 2)
  f.reconnect()
  await sleep(3_000)
  await f.ack()
  assert.deepEqual(old, [], 'the session being replaced took a question')
  assert.deepEqual(f.posts.slice(1), [LINE, LINE])
  assert.ok(existsSync(f.marker), 'the launcher has not taken the request yet')
  await startsFresh(f)
})

test('a restart that never comes is called off once, and the session that stays gets what is sent from then on', opts, async t => {
  const f = await fixture(t)
  const cards = await f.start({ env: { BGOS_NEW_WAIT_SECONDS: '2' } })
  f.live(message(1000, '/new', command), message(1001, 'still here?'))
  await f.until(() => f.posts.length === 3)
  assert.match(f.posts[0]!, /fresh session in this chat/)
  assert.equal(f.posts[1], LINE)
  assert.match(f.posts[2]!, /this session continues/i)
  assert.ok(!existsSync(f.marker), 'a request called off cannot be taken later')
  assert.equal(readFileSync(f.pin, 'utf8'), oldPin)
  f.live(message(1005, 'still here?'))
  await f.until(() => cards.length > 0)
  assert.deepEqual(cards, [1005])
  await f.ack()
  await f.until(() => f.savedCursor() >= 1005)
  await f.stop()
  f.rows.push(message(1006, 'Yes.', agentRow), message(1007, 'next'))
  const later = await f.start()
  await f.until(() => later.includes(1007) || f.posts.length > 3)
  assert.deepEqual(later, [1007])
  assert.equal(f.posts.length, 3)
  assert.ok(!existsSync(f.marker))
  assert.equal(readFileSync(f.pin, 'utf8'), oldPin)
})

test('a /new that cannot be saved hands over nothing sent behind it, and runs once the disk is back', opts, async t => {
  const f = await fixture(t)
  const ledger = join(f.home, '.bgos-agent', '42', 'settled.json')
  mkdirSync(ledger) // nothing can be written over a folder
  f.chats.push({ id: 777, assistantId, kind: 'other', userId: 'u1' })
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
  await f.until(() => f.posts.length > 1)
  assert.match(f.posts[0]!, /fresh session in this chat/)
  assert.equal(f.posts[1], LINE)
  assert.ok(existsSync(f.marker))
  await f.ack()
  f.rows.push(message(f.nextId(), 'Done.', { ...agentRow, chatId: 777 }))
  await startsFresh(f)
  assert.deepEqual(old, [999, 1002])
  assert.equal(f.posts.length, 2)
})

test('a daemon that comes back inside the session being replaced hands it nothing either', opts, async t => {
  const f = await fixture(t)
  const inOld = { env: { CLAUDE_CODE_SESSION_ID: oldPin } }
  const askAgain = async () => {
    const said = f.posts.length
    f.live(message(f.nextId(), 'AFTER-question'))
    await f.until(() => f.posts.length > said)
    assert.equal(f.posts.at(-1), LINE)
  }
  const first = await f.start(inOld)
  f.live(message(1000, '/new', command))
  await f.until(() => f.posts.length > 0)
  const waiting = await f.start({ ...inOld, sameSession: true })
  await askAgain()
  assert.ok(existsSync(f.marker))
  // The launcher has the request and is ending claude.
  await f.stop()
  renameSync(f.marker, f.taken)
  const ending = await f.start({ sameSession: true })
  await askAgain()
  // Both files are gone, yet this is still the session /new is replacing.
  const dying = await f.start(inOld)
  await askAgain()
  assert.deepEqual([first, waiting, ending, dying], [[], [], [], []])
  await startsFresh(f, { env: { CLAUDE_CODE_SESSION_ID: readFileSync(f.pin, 'utf8') } })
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
  await f.until(() => f.posts.length > 1)
  assert.deepEqual(old, [1000])
  assert.equal(f.posts[1], LINE)
  const fresh = await f.start()
  for (const row of f.rows.slice(0, 3)) f.io.emit('inbound_message', { ...row, assistantId, messageId: row.id })
  f.live(message(1005, 'live'))
  await f.until(() => fresh.includes(1005))
  assert.deepEqual(fresh, [1005])
  await f.stop()
  f.rows.splice(3, 2) // A restart before the daemon's own answers reached history.
  f.cursor(999)
  assert.deepEqual(await f.start(), [1005])
  assert.equal(f.posts.length, 2)
})

test('a stamped follow-up is answered once and the stream goes past it, without a saved chat cursor', opts, async t => {
  const f = await fixture(t, true)
  const old = await f.start()
  f.io.emit('update_state', { assistantId, streamEpoch, seq: 0 })
  f.rows.push(message(1000, '/new', command), message(1001, 'AFTER-question'))
  for (const row of f.rows) f.update(row, true)
  await f.until(() => f.posts.length > 1 && f.seq() === 2)
  await f.stop()
  assert.deepEqual(old, [])
  f.since.length = 0
  await startsFresh(f)
  assert.ok(f.since.every((from) => from === 2), 'the next daemon asks for nothing older')
  assert.deepEqual(f.posts.slice(1), [LINE])
})

test('rows only the stream has yet are answered too, and do not come back at the next boot', opts, async t => {
  const f = await fixture(t, true)
  await f.start()
  await f.stop()
  f.update(message(1000, '', command))
  f.update(message(1001, 'stream only'))
  const old = await f.start()
  await f.until(() => f.posts.length > 1)
  assert.deepEqual(old, [])
  await f.stop()
  f.rows.length = 0 // no history projection yet, even for the daemon's own answers
  assert.deepEqual(await f.start(), [])
  await f.until(() => f.seq() === 2)
  await sleep(1_000)
  assert.deepEqual(f.handed(), [])
  assert.deepEqual(f.posts.slice(1), [LINE])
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
