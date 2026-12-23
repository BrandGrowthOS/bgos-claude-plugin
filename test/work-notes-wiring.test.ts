/**
 * Source guards over the daemon's own text: the live work line
 * (5 Dec 2026). The narrator and the asked rule are driven in
 * test/work-notes.test.ts; what is left here is the wiring between them and
 * the hook rail, scanned because server.ts IS the daemon: importing it starts
 * one.
 *
 * Mutations these tests are proven against:
 *   - no narrator, or posting another route          -> the route case red
 *   - open the line on every prompt (drop askedDelivery) -> the prompt case red
 *   - open it before the turn's chat is fixed         -> the prompt case red
 *   - never step, or never end at turn_end           -> the rail cases red
 *   - tell the rail every chat is the agent's own     -> the own chat case red
 * What the wiring does in a running daemon: test/work-notes.daemon.test.ts.
 */
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'

import { applyHookEventToTurn, emptyTurn, parseHookEvent } from '../lib/hook-events.ts'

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

test('onHookPayload steps on each tool of this turn, never on an earlier turn\'s helper', () => {
  assert.match(handler, /event\.name === 'PreToolUse' && !isEarlierTurnHelper\(hookTurn, payload\)\) workNoteRail\.tool\(/)
  assert.ok(handler.indexOf('workNoteRail.tool(') < handler.indexOf('applyHookEventToTurn('), 'read against the cards as they were before this event')
})

// The turn's own end, not the names of the hooks that usually bring it: Claude
// Code runs no Stop for a prompt the usage limit refused, and the daemon gives
// the mapper that end itself (endRefusedTurn). Every end reaches turn_end.
test('the line ends where the turn ends: at turn_end, which Stop, SessionEnd and a refused prompt all reach', () => {
  const at = server.indexOf("case 'turn_end': {")
  assert.ok(at > 0)
  assert.match(server.slice(at, server.indexOf('break', at)), /void workNoteRail\.end\(\)/)
  const refused = server.slice(server.indexOf('function endRefusedTurn('), server.indexOf('function reportResting('))
  assert.match(refused, /runHookEffects\(ended\.effects\)/)
  const ended = (name: string) =>
    applyHookEventToTurn(emptyTurn(), parseHookEvent({ session_id: 's', hook_event_name: name })!, 1).effects.some((e) => e.kind === 'turn_end')
  assert.deepEqual(['Stop', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse'].map(ended), [true, true, false, false])
})

// A person's message in a group is a person's message, so the chat decides.
test('the rail is told which chats are the agent\'s own: the inbox\'s main chats, and none known to be shared', () => {
  const at = server.indexOf('const workNoteRail = createWorkNoteRail({')
  const built = server.slice(at, server.indexOf('\n})\n', at))
  assert.match(built, /isOwnMainChat: \(chatId\) =>\s*mainChatIds\.includes\(chatId\) && !groupChatIds\.has\(chatId\) && !meetingChatIds\.has\(chatId\) && !peerSideThreadChats\.has\(chatId\)/)
})

// Escape brings no Stop hook, so the session's own transcript is what says it, and the prompt's own time is what
// tells this turn's Escape from the one before it. The daemon test runs this; it skips on Windows.
test('the rail reads an Escape from the session\'s transcript, counted from the prompt\'s own time', () => {
  const at = server.indexOf('const workNoteRail = createWorkNoteRail({')
  const built = server.slice(at, server.indexOf('\n})\n', at))
  assert.match(built, /wasInterrupted: \(sinceMs\) => interruptedSince\(sessionBinder\.readBoundTail\(\), sinceMs\)/)
  assert.match(handler, /workNoteRail\.begin\(askedDelivery\([^\n]*\), lineAt\)/)
})

// The answer ends the narrator's turn, the way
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

// A row a peer agent sent is never a person's ask,
// whatever sender type an older backend or a stream row declares.
test('every turn chat kind treats a row with an agentOrigin as a peer', () => {
  const kinds = [...server.matchAll(/kind: deliveredKind\(\{([\s\S]*?)\n\s*\}\),/g)].map((m) => m[1]!)
  assert.equal(kinds.length, 3, `the poll, stream and live socket sites: ${JSON.stringify(kinds)}`)
  for (const facts of kinds) {
    assert.match(facts, /agent: [^\n]*!!(?:pollAgentOrigin|view\.agentOrigin|wsAgentOrigin),/, facts)
    assert.match(facts, /meeting: meetingChatIds\.has\(chatId\)/, facts)
    assert.match(facts, /event: [^\n]*!== null,/, facts)
  }
  // No site decides it by hand any more.
  assert.doesNotMatch(server, /kind: [^\n]*\? 'peer'/)
})
