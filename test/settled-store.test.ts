/** SETTLED: every message the daemon dealt with itself, in one file (lib/settled-store.ts). */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { oweIn, SETTLED_PER_CHAT, settledStore } from '../lib/settled-store.ts'

const SERVER = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
const path = '/home/test/.bgos-agent/42/settled.json'

function rig() {
  const files = new Map<string, string>()
  const disk = { full: false }
  /** Each daemon reads the file again, as a restarted one does. */
  const daemon = () => settledStore({
    home: '/home/test', assistantId: '42',
    read: (at) => files.get(at) ?? null,
    write: (at, body) => !disk.full && !!files.set(at, body),
  })
  return { files, disk, daemon }
}

test('a settled message is settled for the next daemon too, in its own chat only', () => {
  const { daemon } = rig()
  for (const [id, verdict] of [[1, 'ran'], [2, 'refused'], [3, 'login_code'], [4, 'permission'], [5, 'ignored']] as const) {
    assert.equal(daemon().note('501', id, verdict), true)
  }
  const next = daemon()
  for (const id of [1, 2, 3, 4, 5]) {
    assert.equal(next.has('501', id), true)
    assert.equal(next.has('777', id), false, 'the same id in the chat of a guest says nothing')
  }
  assert.equal(next.has('501', 6), false)
})

test('a chat or a message that is not one is never written', () => {
  const { files, daemon } = rig()
  const store = daemon()
  for (const [chat, id] of [['', 1], ['0', 1], ['__proto__', 1], ['501', 0], ['501', -1], ['501', 1.5], ['501', NaN]] as const) {
    assert.equal(store.note(chat, id, 'ran'), false)
    assert.equal(store.has(chat, id), false)
  }
  store.willSay('__proto__', 'text')
  assert.equal(files.size, 0)
})

test('an accepted /new settles the commands before it, and none of the questions', () => {
  const { daemon } = rig()
  const store = daemon()
  store.update((next) => { next.chats['501'] = { through: 900, floor: 0, messages: {}, said: [] } })
  assert.equal(store.hasCommand('501', 899), true)
  assert.equal(store.hasCommand('501', 901), false)
  assert.equal(store.has('501', 899), false)
  store.note('501', 905, 'ran')
  assert.equal(store.hasCommand('501', 905), true)
})

test('a command that failed is open again, here and after a restart', () => {
  const { daemon } = rig()
  const store = daemon()
  store.note('501', 1, 'ran')
  store.reopen('501', 1)
  store.reopen('501', 2)
  assert.equal(store.has('501', 1), false)
  assert.equal(daemon().hasCommand('501', 1), false)
})

test('a text is known by its words until its row has an id, and then by the id only', () => {
  const { files, daemon } = rig()
  const store = daemon()
  store.willSay('501', 'Starting a fresh session.')
  // The process ended between the post and its answer.
  const next = daemon()
  assert.equal(next.said('501', 42, ' Starting a fresh session.\n'), true)
  assert.equal(next.said('501', 42, 'Here is your answer.'), false)
  assert.equal(next.said('777', 42, 'Starting a fresh session.'), false)
  for (const text of [null, undefined, 7, '']) assert.equal(next.said('501', 42, text), false)
  assert.equal(next.has('501', 42), false, 'a text alone settles no message')
  next.didSay('501', 'Starting a fresh session.', 42)
  assert.equal(daemon().said('501', 42, 'edited since'), true)
  assert.equal(daemon().has('501', 42), true)
  assert.equal(daemon().said('501', 43, 'Starting a fresh session.'), false, 'the session may say the same words later')
  assert.doesNotMatch(files.get(path)!, /fresh/, 'the words are not on disk')
})

test('a post that came back with no id keeps the words', () => {
  const { daemon } = rig()
  const store = daemon()
  store.willSay('501', 'Signed in.')
  store.didSay('501', 'Signed in.', null)
  assert.equal(daemon().said('501', 42, 'Signed in.'), true)
})

test('each chat keeps its newest, and a full one moves the line under its commands', () => {
  const { files, daemon } = rig()
  const store = daemon()
  const last = SETTLED_PER_CHAT + 3
  for (let id = 1; id <= last; id++) {
    store.note('501', id, 'ran')
    store.willSay('501', `text ${id}`)
  }
  store.note('777', 1, 'ran')
  const saved = JSON.parse(files.get(path)!).chats
  assert.equal(Object.keys(saved['501'].messages).length, SETTLED_PER_CHAT)
  assert.equal(saved['501'].said.length, SETTLED_PER_CHAT)
  assert.equal(store.has('501', 3), false)
  assert.equal(store.hasCommand('501', 3), true, 'an old command still never runs again')
  assert.equal(store.has('501', 4), true)
  assert.equal(store.said('501', 9_999, 'text 3'), false)
  assert.equal(store.said('501', 9_999, 'text 4'), true)
  assert.equal(store.has('777', 1), true)
})

test('a disk that cannot save keeps this run right, and the next write saves it all', () => {
  const { disk, daemon } = rig()
  const store = daemon()
  disk.full = true
  assert.equal(store.note('501', 1, 'login_code'), false)
  assert.equal(store.has('501', 1), true)
  assert.equal(store.update((next) => oweIn(next, { chatId: '501', messageId: 1, outcome: 'stale' })), false)
  assert.deepEqual(store.owed(), [], 'a change that must be saved did not happen')
  assert.equal(daemon().has('501', 1), false)
  disk.full = false
  store.note('501', 2, 'ran')
  assert.equal(daemon().has('501', 1), true)
})

test('a broken file reads as empty and is written whole again', () => {
  for (const body of ['', '{', 'null', '[]', '7', '{"chats":7,"owed":7,"handoff":7}',
    '{"chats":{"501":null,"x":{"messages":{"1":"ran"}}},"owed":[null,7,{"chatId":"501","messageId":"1","outcome":"stale"},{"chatId":"x","messageId":1,"outcome":"stale"},{"chatId":"501","messageId":1}],"handoff":{"chatId":"501"}}',
    '{"chats":{"501":{"through":"9","messages":{"1":7},"said":[7,null]}}}']) {
    const { files, daemon } = rig()
    files.set(path, body)
    const store = daemon()
    assert.equal(store.has('501', 1), false, body)
    assert.equal(store.hasCommand('501', 1), false, body)
    assert.deepEqual(store.owed(), [], body)
    assert.equal(store.current().handoff, null, body)
    store.note('501', 1, 'ran')
    assert.equal(daemon().has('501', 1), true, body)
  }
})

test('a daemon that takes the channel back reads what the last holder wrote, and a lost file takes nothing away', () => {
  const { files, daemon } = rig()
  const mine = daemon()
  daemon().note('501', 1, 'ran')
  assert.equal(mine.has('501', 1), false)
  mine.reload()
  assert.equal(mine.has('501', 1), true)
  files.delete(path)
  mine.reload()
  assert.equal(mine.has('501', 1), true)
})

test('each message has an answer of its own, owed until that very one was told', () => {
  const { daemon } = rig()
  const store = daemon()
  const cancelled = { chatId: '501', messageId: 900, outcome: 'cancelled' }
  const line = { chatId: '501', messageId: 901, outcome: 'starting', peer: true as const }
  for (const owed of [{ ...cancelled, outcome: 'restarting' }, line, cancelled]) store.update((next) => oweIn(next, owed))
  assert.deepEqual(daemon().owed(), [line, cancelled], 'a later answer about one message takes its place')
  store.told({ ...cancelled, outcome: 'restarting' })
  store.told({ ...cancelled, messageId: 899 })
  store.told({ ...cancelled, chatId: '777' })
  assert.equal(store.owed().length, 2, 'the earlier answer to the same /new does not count for this one')
  store.told(cancelled)
  assert.deepEqual(daemon().owed(), [line])
  store.told(line)
  assert.deepEqual(daemon().owed(), [])
})

test('server.ts saves a text before it posts it, and its row after (shape pin)', () => {
  for (const name of ['sendDaemonText', 'sendConnectionNotice', 'sendLoginText', 'postPlanVerifierLine']) {
    const start = SERVER.indexOf(`function ${name}(`)
    const body = SERVER.slice(start, SERVER.indexOf('\n}\n', start))
    const [will, post, did] = ['settledMessages.willSay(', "bgosPost('send-message'", 'settledMessages.didSay('].map((text) => body.indexOf(text))
    assert.ok(start > 0 && will! > 0 && will! < post! && post! < did!, name)
  }
})

test('server.ts keeps this in one store, and everything that asks goes through isSettled (shape pin)', () => {
  assert.equal(SERVER.match(/\bsettledStore\(/g)?.length, 1)
  assert.equal(SERVER.match(/settledMessages\.has\(/g)?.length, 1, 'isSettled alone reads it')
  assert.equal(SERVER.match(/settledMessages\.note\(/g)?.length, 1, 'settleMessage alone writes it')
  assert.doesNotMatch(SERVER, /alreadyHandled(Compact|Status|Login)/, 'no list of its own on any rail')
})
