/**
 * What an engine is told about a chat it was away from (lib/engine-swap-history.mjs).
 * Its place in the chat on a real boot: test/engine-swap-history.daemon.test.ts.
 *
 * Run with: npx tsx --test test/engine-swap-history.test.ts
 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { blockFor, openHistory, recentChatBlock, saveHistory } from '../lib/engine-swap-history.mjs'

const swapId = randomUUID()
const owner = 'owner-1'
const chat7 = { chatId: 7, ownerUserId: owner, assistantId: 31, from: 'codex' as const }
const row = (id: number, fields: object = {}) =>
  ({ id, sender: 'user', senderUserId: owner, messageType: 'standard', text: 'message ' + id, ...fields })
const rows = (...ids: number[]) => ids.map(id => row(id))
const idsIn = (block: string | null) => [...(block ?? '').matchAll(/message (\d+)/g)].map(m => Number(m[1]))

test('the block is exactly the one both connectors agreed on', () => {
  const vector = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'recent-chat-vector.json'), 'utf8'))
  assert.ok(vector.cases.length >= 4)
  for (const one of vector.cases) {
    const chat = one.rows.map((r: { text: string | [string, number] }) =>
      ({ ...r, text: Array.isArray(r.text) ? r.text[0].repeat(r.text[1]) : r.text }))
    const block = recentChatBlock(chat, one.opts)
    if ('block' in one) assert.equal(block, one.block, one.name)
    else assert.deepEqual([block?.length, createHash('sha256').update(block ?? '').digest('hex')], [one.length, one.sha256], one.name)
  }
})

test('the newest 30 messages, and never more than 12000 characters', () => {
  const many = Array.from({ length: 45 }, (_, i) => row(100 + i))
  const opts = { ownerUserId: owner, upTo: 200, since: null, from: 'codex' as const }
  assert.deepEqual(idsIn(recentChatBlock(many, opts)), Array.from({ length: 30 }, (_, i) => 115 + i))
  for (const size of [1, 700, 1500, 1501, 4000]) {
    const block = recentChatBlock(many.map(r => ({ ...r, text: 'x'.repeat(size) })), opts)!
    assert.ok(block.length <= 12_000, String(size))
    assert.ok(!block.includes('x'.repeat(1501)))
  }
  // A cut never leaves half of a character behind.
  const cut = recentChatBlock([row(1, { text: 'x'.repeat(1499) + '\u{1F600}' })], opts)!
  assert.ok(cut.endsWith('x'))
})

test('back on Claude: only what it missed, once per chat', () => {
  const s = { swapId, handledUpTo: 200, awaySince: 150, primed: [] }
  assert.deepEqual(idsIn(blockFor(s, chat7, rows(140, 160, 200, 201))), [160, 200])
  assert.equal(blockFor(s, chat7, rows(160)), null)
  assert.deepEqual(s.primed, [7])
  assert.deepEqual(idsIn(blockFor(s, { ...chat7, chatId: 8 }, rows(170))), [170], 'another chat has its own turn')
  assert.equal(blockFor(null, chat7, rows(160)), null, 'no move, nothing to tell')
})

// The merge that brings lib/loop-grant.mjs in has no conflict where the missed messages are put in front of a card.
test('once the plugin has loop grants, the missed messages go out without them', () => {
  if (!existsSync(join(import.meta.dirname, '..', 'lib', 'loop-grant.mjs'))) return
  const server = readFileSync(join(import.meta.dirname, '..', 'server.ts'), 'utf8').replace(/\r\n/g, '\n')
  const start = server.indexOf('\nfunction missedWhileAway(')
  const body = server.slice(start, server.indexOf('\n}\n', start))
  assert.ok(start >= 0 && body.includes('blockFor('), 'missedWhileAway builds the missed messages')
  assert.match(body, /\$\{redactLoopGrants\(block\)\}/, 'wrap the missed messages in redactLoopGrants, in missedWhileAway')
})

test('in a group the agent keeps its own lines and nobody else gets one', () => {
  const s = { swapId, handledUpTo: 200, awaySince: null, primed: [] }
  const block = blockFor(s, chat7, [
    row(1), row(2, { senderUserId: 'member-1' }),
    row(3, { sender: 'assistant', senderUserId: null, senderType: 'room_agent', senderAssistantId: 31 }),
    row(4, { sender: 'assistant', senderUserId: null, senderType: 'room_agent', senderAssistantId: 32 }),
    row(5, { sender: 'assistant', senderUserId: null, senderAssistantId: 32 }),
    row(6, { sender: 'assistant', senderUserId: null, senderAssistantId: 31, peerConversationId: 9 }),
  ])
  assert.deepEqual(idsIn(block), [1, 3])
  assert.match(block!, /\nOwner: message 1\nYou: message 3$/)
})

test('the place is kept until the next move, and a restart in the same move tells nobody twice', t => {
  const dir = mkdtempSync(join(tmpdir(), 'swap-history-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'engine-swap-history.json')
  assert.equal(openHistory(dir, null), null)
  const marker = { swapId, handledUpTo: 200, awaySince: 100, engine: 'claude-code' }
  const s = openHistory(dir, marker)!
  assert.deepEqual(s, { swapId, handledUpTo: 200, awaySince: 100, primed: [] })
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600)
  blockFor(s, chat7, rows(150))
  saveHistory(dir, s)
  assert.deepEqual(openHistory(dir, marker), { ...s, primed: [7] }, 'a restart inside the move')
  assert.deepEqual(openHistory(dir, null), { ...s, primed: [7] }, 'a restart after the move was settled')
  const next = randomUUID()
  assert.deepEqual(openHistory(dir, { swapId: next, handledUpTo: 300, awaySince: null }),
    { swapId: next, handledUpTo: 300, awaySince: null, primed: [] })
  // A marker with no place: this engine reads on from its own, and an older move no longer speaks for it.
  assert.equal(openHistory(dir, { swapId: randomUUID(), handledUpTo: null, awaySince: null }), null)
  assert.equal(existsSync(path), false)
  for (const broken of ['{', '[]', JSON.stringify({ swapId, handledUpTo: 'x', awaySince: null, primed: [] })]) {
    writeFileSync(path, broken)
    assert.equal(openHistory(dir, null), null, broken)
  }
})
