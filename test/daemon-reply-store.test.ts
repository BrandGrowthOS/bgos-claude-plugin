/** What the daemon wrote itself, so that no restart takes it for the session's answer (lib/daemon-reply-store.ts). */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DAEMON_REPLIES_PER_CHAT_MAX, daemonReplyFilePath, openDaemonReplyStore } from '../lib/daemon-reply-store.ts'

const SERVER = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')

function tempFile(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-reply-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return daemonReplyFilePath(join(dir, 'state', 'chat-cursors.json'))
}

test('a daemon text is known after a restart, in its own chat only, and its words are not on disk', t => {
  const path = tempFile(t)
  openDaemonReplyStore(path).note('501', 'Starting a fresh session.')
  const next = openDaemonReplyStore(path)
  assert.equal(next.has('501', ' Starting a fresh session.\n'), true)
  assert.equal(next.has('501', 'Here is your answer.'), false)
  assert.equal(next.has('777', 'Starting a fresh session.'), false)
  for (const text of [null, undefined, 7, '']) assert.equal(next.has('501', text), false)
  assert.doesNotMatch(readFileSync(path, 'utf8'), /fresh/)
})

test('each chat keeps its newest texts, and one said again counts as new', t => {
  const path = tempFile(t)
  const store = openDaemonReplyStore(path)
  store.note('501', 'again')
  store.note('501', 'oldest')
  store.note('501', 'again')
  for (let i = 0; i < DAEMON_REPLIES_PER_CHAT_MAX - 1; i++) store.note('501', `text ${i}`)
  store.note('777', 'other chat')
  assert.equal(store.has('501', 'oldest'), false)
  assert.equal(store.has('501', 'again'), true)
  assert.equal(JSON.parse(readFileSync(path, 'utf8'))['501'].length, DAEMON_REPLIES_PER_CHAT_MAX)
})

test('a broken file reads as empty, and a disk that cannot save keeps this run right', t => {
  const path = tempFile(t)
  mkdirSync(dirname(path), { recursive: true })
  for (const body of ['', '{', 'null', '[]', '{"501":7}', '{"501":[null,7]}']) {
    writeFileSync(path, body)
    assert.equal(openDaemonReplyStore(path).has('501', 'x'), false, body)
  }
  rmSync(path)
  mkdirSync(path) // nothing can be written over a folder
  const store = openDaemonReplyStore(path)
  store.note('501', 'still known')
  store.reload()
  assert.equal(store.has('501', 'still known'), true)
})

test('a daemon that takes the channel back reads what the last holder wrote', t => {
  const path = tempFile(t)
  const mine = openDaemonReplyStore(path)
  openDaemonReplyStore(path).note('501', 'said by the other one')
  assert.equal(mine.has('501', 'said by the other one'), false)
  mine.reload()
  assert.equal(mine.has('501', 'said by the other one'), true)
})

test('server.ts notes a text before it posts it, since a restart can end it before the answer (shape pin)', () => {
  for (const name of ['sendDaemonText', 'sendConnectionNotice', 'sendLoginText', 'postPlanVerifierLine']) {
    const start = SERVER.indexOf(`function ${name}(`)
    const body = SERVER.slice(start, SERVER.indexOf('\n}\n', start))
    const note = body.indexOf('daemonReplies.note(')
    assert.ok(start > 0 && note > 0 && note < body.indexOf("bgosPost('send-message'"), name)
  }
})
