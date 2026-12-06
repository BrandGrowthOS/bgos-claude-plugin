/**
 * Source guards over the daemon's own text: the live work line (statuscheck,
 * KC 5 Dec 2026). The narrator and the asked rule are driven in
 * test/work-notes.test.ts; what is left here is the wiring between them and
 * the hook rail, scanned because server.ts IS the daemon: importing it starts
 * one.
 *
 * Mutations these tests are proven against:
 *   - no narrator, or posting another route          -> the route case red
 *   - open the line on every prompt (drop askedDelivery) -> the prompt case red
 *   - open it before the turn's chat is fixed         -> the prompt case red
 *   - never step, or never end at Stop / SessionEnd   -> the rail case red
 */
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'

const server = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const handlerStart = server.indexOf('function onHookPayload(')
const handler = server.slice(handlerStart, server.indexOf('\n}\n', handlerStart))

test('the daemon builds one narrator posting the user scoped work note route', () => {
  assert.equal(server.match(/new WorkNoteNarrator\(/g)?.length ?? 0, 1)
  assert.match(server, /bgosPost\(\s*`assistants\/\$\{[A-Za-z_.]+\}\/chats\/\$\{[A-Za-z_.]+\}\/work-note`/)
})

test('onHookPayload opens the line on an asked prompt, after the turn chat is fixed', () => {
  assert.ok(handlerStart > 0, 'server.ts still has onHookPayload')
  const prompt = handler.indexOf("if (event.name === 'UserPromptSubmit') {")
  const begin = handler.indexOf('workNoteRail.begin(askedDelivery(')
  assert.ok(prompt >= 0 && begin > prompt, 'the line opens inside the prompt branch, through askedDelivery')
  assert.ok(begin > handler.indexOf('turnChat.beginTurn('), 'after the turn chat is fixed')
})

test('onHookPayload steps on each tool and ends the line at Stop and SessionEnd', () => {
  assert.match(handler, /event\.name === 'PreToolUse'[\s\S]{0,200}workNoteRail\.tool\(/)
  assert.match(handler, /event\.name === 'Stop' \|\| event\.name === 'SessionEnd'[\s\S]{0,120}workNoteRail\.end\(\)/)
})
