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

// statusfix1, the review's F2: the answer ends the narrator's turn, the way
// Gobot's finalizeTurn does, so a held or later step never lands under it.
test('the reply tool ends the turn on its chat before the answer is sent', () => {
  const replyStart = server.indexOf("    case 'reply': {")
  assert.ok(replyStart > 0, 'server.ts still has the reply tool')
  const send = server.indexOf("await bgosPost('send-message', body", replyStart)
  assert.ok(send > replyStart, 'the reply tool still posts send-message')
  const reply = server.slice(replyStart, send)
  const ended = reply.indexOf('workNoteRail.replied(resolvedChatId)')
  assert.ok(ended > 0, 'the reply tool ends the work note turn on the chat it answers')
  assert.ok(ended > reply.indexOf('if (!replyAuth.ok) return replyAuth.error'), 'only once the chat is authorized')
})

// statusfix1, the review's F6: a row a peer agent sent is never a person's ask,
// whatever sender type an older backend or a stream row declares.
test('every turn chat kind treats a row with an agentOrigin as a peer', () => {
  const kinds = [...server.matchAll(/turnChat\.note\(\{[\s\S]{0,400}?\n\s*kind: ([^\n]+)/g)]
    .map((m) => m[1]!)
    .filter((expr) => expr.includes("'peer'"))
  assert.equal(kinds.length, 3, `the poll, stream and live socket sites: ${JSON.stringify(kinds)}`)
  for (const expr of kinds) {
    assert.match(expr, /\|\| (?:pollAgentOrigin|view\.agentOrigin|wsAgentOrigin) \? 'peer'/, expr)
  }
})
