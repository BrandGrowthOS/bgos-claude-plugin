/**
 * The email this agent's session was actually handed, saved per chat
 * (lib/handed-email-store.ts). Restart recovery skips an email below the cursor
 * only when it is in this list (Data's review of #479, 2026-12-14).
 *
 * Why a list and not "every email below the cursor": socket delivery moves the
 * cursor BEFORE the card is written to the session, and a card held for an
 * owner turn can be dropped on exit. That email sits below the cursor, was
 * never handed, and must come back after a restart. Only the write to Claude
 * Code (the transport.send wrapper, where emailReadAck.handed fires) proves the
 * session got it.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  HANDED_EMAIL_PER_CHAT_MAX,
  handedEmailFilePath,
  noteHandedEmail,
  openHandedEmailStore,
} from '../lib/handed-email-store.ts'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'handed-email-'))
}

/** A channel card as server.ts writes it to the session. */
function card(chatId: string, messageId: number, meta: Record<string, string> = {}) {
  return {
    method: 'notifications/claude/channel',
    params: {
      content: 'Subject: hello',
      meta: {
        chat_id: chatId,
        message_id: String(messageId),
        user: 'Someone',
        user_id: 'external_email',
        assistant_id: '871',
        ts: '2026-12-14T10:00:00.000Z',
        ...meta,
      },
    },
  }
}

test('the file sits beside the cursor file of this agent', () => {
  assert.equal(
    handedEmailFilePath('/state/871/cursors.json'),
    join('/state/871', 'handed-email.json'),
  )
})

test('an email noted as handed is remembered, in its own chat only', () => {
  const dir = tempDir()
  try {
    const store = openHandedEmailStore(join(dir, 'handed-email.json'))
    assert.equal(store.has('20396', 11), false)
    store.note('20396', 11)
    assert.equal(store.has('20396', 11), true)
    assert.equal(store.has('20396', 12), false)
    assert.equal(store.has('20397', 11), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the list survives a restart: a store opened again reads it', () => {
  const dir = tempDir()
  const path = join(dir, 'handed-email.json')
  try {
    openHandedEmailStore(path).note('20396', 11)
    const again = openHandedEmailStore(path)
    assert.equal(again.has('20396', 11), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('each chat keeps only its newest ids, so the file stays small', () => {
  const dir = tempDir()
  const path = join(dir, 'handed-email.json')
  try {
    const store = openHandedEmailStore(path)
    for (let id = 1; id <= HANDED_EMAIL_PER_CHAT_MAX + 5; id++) store.note('1', id)
    assert.equal(store.has('1', 1), false)
    assert.equal(store.has('1', 5), false)
    assert.equal(store.has('1', 6), true)
    assert.equal(store.has('1', HANDED_EMAIL_PER_CHAT_MAX + 5), true)
    const saved = JSON.parse(readFileSync(path, 'utf8')) as Record<string, number[]>
    assert.equal(saved['1']!.length, HANDED_EMAIL_PER_CHAT_MAX)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('noting the same email twice keeps one entry and writes nothing new', () => {
  const dir = tempDir()
  const path = join(dir, 'handed-email.json')
  try {
    const store = openHandedEmailStore(path)
    store.note('1', 7)
    writeFileSync(path, '{"1":[7],"marker":[1]}')
    store.note('1', 7)
    assert.equal(readFileSync(path, 'utf8'), '{"1":[7],"marker":[1]}')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a missing or broken file reads as an empty list (nothing is skipped, so nothing is lost)', () => {
  const dir = tempDir()
  try {
    assert.equal(openHandedEmailStore(join(dir, 'none.json')).has('1', 1), false)
    const broken = join(dir, 'broken.json')
    writeFileSync(broken, '{not json')
    assert.equal(openHandedEmailStore(broken).has('1', 1), false)
    const odd = join(dir, 'odd.json')
    writeFileSync(odd, '{"1":"seven","2":[3,"x",-1,4]}')
    const store = openHandedEmailStore(odd)
    assert.equal(store.has('1', 7), false)
    assert.equal(store.has('2', 3), true)
    assert.equal(store.has('2', 4), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a folder it cannot write never throws into the send', { skip: process.getuid?.() === 0 }, () => {
  const dir = tempDir()
  const locked = join(dir, 'locked')
  mkdirSync(locked)
  chmodSync(locked, 0o500)
  try {
    const store = openHandedEmailStore(join(locked, 'sub', 'handed-email.json'))
    assert.doesNotThrow(() => store.note('1', 2))
    // Still remembered for this run.
    assert.equal(store.has('1', 2), true)
  } finally {
    chmodSync(locked, 0o700)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('noteHandedEmail notes an email card written to the session', () => {
  const dir = tempDir()
  try {
    const store = openHandedEmailStore(join(dir, 'handed-email.json'))
    noteHandedEmail(store, card('20396', 382428))
    assert.equal(store.has('20396', 382428), true)
    noteHandedEmail(store, card('20396', 382429, { user_id: 'user_x', sender_type: 'external_email' }))
    assert.equal(store.has('20396', 382429), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('noteHandedEmail leaves a person, an agent and a non card alone', () => {
  const dir = tempDir()
  try {
    const store = openHandedEmailStore(join(dir, 'handed-email.json'))
    noteHandedEmail(store, card('5', 1, { user_id: 'user_kc' }))
    noteHandedEmail(store, { method: 'notifications/claude/channel', params: { content: '', meta: {} } })
    noteHandedEmail(store, { method: 'something/else' })
    noteHandedEmail(store, null)
    assert.equal(store.has('5', 1), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
