/**
 * THE TURN END REACHES HOAI, WHATEVER THE TURN SENT (lane workingstuck1,
 * 2026-12-21).
 *
 * After a turn that ended with only a reaction, the owner saw the agent
 * "working" until their next message. HOAI learned a turn ended only from a reply row or
 * a tool card settling, and finishHookTurn sent nothing at Stop for a turn
 * with no card (`if (pending === null) return`). Now every Stop of a turn
 * attributed to a chat tells the server, on the status route the daemon
 * already calls, with `turnEndedChatId`. The server ends the turn only in a
 * chat of this agent, and an older server strips the unknown field.
 *
 * Pinned here:
 *  - turnEndBody: a turn attributed to a chat ends it; a card kept for a
 *    child agent still working ends nothing (the agent is still working);
 *    an unattributed turn ends nothing (a guess would end the wrong chat);
 *  - server.ts sends it from finishHookTurn, after the final card write, for
 *    every path out of that function, the no card turn included.
 *
 * Mutations that make this file fail (run by hand when the module changes):
 *  M1 turnEndBody drops the keepCard check: "a card kept for a working child".
 *  M2 finishHookTurn sends the turn end before the card write (or inside the
 *     card path only): "server.ts sends the turn end after the card, always".
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

import { turnEndBody } from '../lib/turn-end-signal.js'

test('a turn attributed to a chat ends it, card or no card', () => {
  assert.deepEqual(turnEndBody('4242', false), { turnEndedChatId: 4242 })
  assert.deepEqual(turnEndBody(4242, false), { turnEndedChatId: 4242 })
})

test('a card kept for a working child ends nothing: the agent still works', () => {
  assert.equal(turnEndBody('4242', true), null)
})

test('an unattributed turn, or a chat id that is no chat, ends nothing', () => {
  for (const chatId of [null, undefined, '', 'chat-1', '0', '-3', '1.5']) {
    assert.equal(turnEndBody(chatId, false), null, String(chatId))
  }
})

test('server.ts sends the turn end after the card, always', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'server.ts'), 'utf8')
  const start = src.indexOf('async function finishHookTurn(')
  assert.ok(start >= 0, 'finishHookTurn is in server.ts')
  const body = src.slice(start, src.indexOf('\n}\n', start))
  // The turn_end effect still runs finishHookTurn and nothing else: the send
  // lives inside it, so no caller can skip it.
  assert.match(src, /case 'turn_end': \{\n\s*void finishHookTurn\(effect\.keepCard\)\n\s*break/)
  // The attributed chat is read BEFORE the turn is cleared, and never from
  // hookChatId's fallback guess.
  const readAt = body.indexOf('const ended = turnEndBody(endingTurn?.chatId ?? null, keepCard)')
  const currentAt = body.indexOf('const endingTurn = turnChat.current(Date.now())')
  const clearAt = body.indexOf('endHookTurn(keepCard)')
  assert.ok(currentAt >= 0 && readAt > currentAt && clearAt > readAt, 'the chat is read, then the turn is cleared')
  const sendFn = body.slice(body.indexOf('const sendTurnEnd'), body.indexOf('for (const due of endTurnPlanVerifiers('))
  assert.match(sendFn, /bgosPatch\(`assistants\/\$\{ASSISTANT_ID\}\/status`, ended\)/)
  assert.doesNotMatch(sendFn, /hookChatId\(\)/)
  // Every way out reaches the send: the no card turn's early return, and the
  // card path only after its last write has landed (in the finally).
  const early = body.indexOf('if (pending === null || (chatId === null && cardId === null)) {')
  assert.ok(early > clearAt, 'the early return is still there')
  assert.match(body.slice(early, body.indexOf('return', early) + 6), /sendTurnEnd\(\)\s*\n\s*return/)
  const awaitWrite = body.indexOf('const id = await write')
  const lastFinally = body.lastIndexOf('} finally {')
  const lastSend = body.lastIndexOf('sendTurnEnd()')
  assert.ok(awaitWrite > early && lastFinally > awaitWrite && lastSend > lastFinally, 'the card write, then the turn end')
  // Exactly the two exits, so no path sends it twice.
  assert.equal(body.split('sendTurnEnd()').length - 1, 2)
})
