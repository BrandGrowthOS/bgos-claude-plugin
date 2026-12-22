// A reaction that answers a message ends its [reply-overdue] reminder. Core rule 1 tells an agent to react and send
// nothing else when the owner's message needs no words back; the reminder still fired four minutes later and asked for
// the very reply the reaction stands in for. Runs the tracker, the reminder sweep and the react dispatch out of
// server.ts (it cannot be imported), as test/reply-overdue-owner-inbound.test.ts does.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { channelNotifyFor } from './helpers/channel-notify.ts'
import { inboundOwesReply } from '../lib/channel-liveness.ts'
import { handleReactTool } from '../lib/react-tool.ts'

const SRC = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const OWNER = 'user_owner900'

function slice(open: string, close: string): string {
  const start = SRC.indexOf(open)
  assert.ok(start >= 0, `${open.trim()} exists in server.ts`)
  const stop = SRC.indexOf(close, start + 1)
  assert.ok(stop > start, `${close.trim()} ends it`)
  return SRC.slice(start, stop + close.length)
}

function daemon(post: () => Promise<unknown> = async () => ({}), others: string[] = [], hold = false) {
  const cards: string[] = []
  // A held card is built only when it is let go, as the quiet turn hold does.
  const held: Array<() => { meta: Record<string, string> } | null> = []
  const known: Record<string, unknown> = {
    handleReactTool,
    bgosPost: post,
    AUTH: { mode: 'pairing' },
    ASSISTANT_ID: '42',
    pendingInbounds: new Map(),
    // The owner's own chats as the inbox lists them (kind main), and the ones known to be somebody else's.
    mainChatIds: ['9001', '9002', '9003'],
    chatOwnership: { isOthers: (chatId: string) => others.includes(chatId) },
    meetingChatIds: new Set<string>(),
    closedPeerChats: new Set<string>(),
    peerReplyRefusedChats: new Set<string>(),
    noteMonitoredChat: () => undefined,
    markConversationClosed: () => undefined,
    inboundOwesReply,
    updateDrainMode: false,
    ownerResetPending: () => false,
    REPLY_OVERDUE_MS: 0,
    deafSessionAction: () => null,
    unansweredProbe: () => null,
    channelLiveness: { lastToolCallAt: 0, recentlyLive: () => true },
    deafProbeSentAt: null,
    deafEscalationDone: false,
    currentAccountError: () => null,
    USER_ID: OWNER,
    log: () => undefined,
    trackMessageOperation: (op: () => Promise<unknown>) => op(),
    deliverToSession: hold
      ? (make: () => { meta: Record<string, string> } | null) => { held.push(make); return Promise.resolve() }
      : channelNotifyFor(() => ({
          notification: async (n: { params: { meta: Record<string, string> } }) => { cards.push(n.params.meta.chat_id) },
        }) as never),
  }
  const scope = new Proxy(known, {
    has: (target, key) => key in target || !(key in globalThis),
    get: (target, key) => (typeof key === 'symbol' ? undefined : target[key as string]),
    set: (target, key, value) => { target[key as string] = value; return true },
  })
  const dispatch = slice("    case 'react':", '\n    case ').replace(/\n    case $/, '')
  const source = [
    slice('function recordInbound(', '\n}\n'),
    slice('function clearInbound(', '\n}\n'),
    slice('function checkReplyOverdue(', '\n}\n'),
    SRC.includes('function reactionAnswered(') ? slice('function reactionAnswered(', '\n}\n') : '',
    `async function react(rawArgs: Record<string, unknown>) { switch ('react') { ${dispatch} } }`,
  ].join('\n').replace(/import\.meta\.url/g, 'IMPORT_META_URL')
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
  // eslint-disable-next-line no-new-func
  const lifted = new Function('scope', `with (scope) {\n${js}\nreturn { recordInbound, clearInbound, checkReplyOverdue, react }\n}`)(scope) as {
    recordInbound(chatId: string, messageId: number, turnState?: string, senderKind?: string, actor?: string | null, addressed?: boolean): void
    clearInbound(chatId: string): void
    checkReplyOverdue(): void
    react(args: Record<string, unknown>): Promise<{ isError?: boolean }>
  }
  return {
    ...lifted,
    arrives: (chatId: string, id: number) => lifted.recordInbound(chatId, id, undefined, 'user', OWNER),
    reminded: () => { lifted.checkReplyOverdue(); return cards },
    letGo: () => {
      for (const make of held.splice(0)) {
        const card = make()
        if (card) cards.push(card.meta.chat_id)
      }
      return cards
    },
  }
}

test('a reaction to the message that waits for an answer ends its reminder', async () => {
  for (const emoji of ['👍', '❤️', '🙏']) {
    const d = daemon()
    d.arrives('9001', 501)
    assert.notEqual((await d.react({ message_id: '501', emoji })).isError, true)
    assert.deepEqual(d.reminded(), [], emoji)
  }
})

test('a reaction in one chat leaves the reminder of another chat alone', async () => {
  const d = daemon()
  d.arrives('9001', 501)
  d.arrives('9002', 502)
  await d.react({ message_id: '501', emoji: '👍' })
  assert.deepEqual(d.reminded(), ['9002'])
})

test('a reaction to an older message does not answer the newer one', async () => {
  const d = daemon()
  d.arrives('9001', 501)
  d.arrives('9001', 505)
  await d.react({ message_id: '501', emoji: '👍' })
  assert.deepEqual(d.reminded(), ['9001'])
})

// Core rule 1 in full: the owner asks for work and the agent reacts 👀 (the result is owed), then the owner says
// thanks and the agent reacts 👍. The thanks needs no words; the work still does, so the reminder still comes.
test('a reaction to the newest message leaves an older one that still waits reminded (work, then thanks)', async () => {
  const d = daemon()
  d.arrives('9001', 501)
  await d.react({ message_id: '501', emoji: '👀' })
  d.arrives('9001', 505)
  await d.react({ message_id: '505', emoji: '👍' })
  assert.deepEqual(d.reminded(), ['9001'])
})

test('a reaction to the newest message leaves an unanswered question before it reminded (question, then thanks)', async () => {
  const d = daemon()
  d.arrives('9001', 501)
  d.arrives('9001', 505)
  await d.react({ message_id: '505', emoji: '👍' })
  assert.deepEqual(d.reminded(), ['9001'])
})

// An older message the tracker learns of after a newer one still waits too: it arrived late, or the owner edited an
// answered message into a new ask (the edit lane records it again).
test('an older message that arrives after the newest one still waits after a reaction to the newest', async () => {
  const d = daemon()
  d.arrives('9001', 505)
  d.arrives('9001', 501)
  await d.react({ message_id: '505', emoji: '👍' })
  assert.deepEqual(d.reminded(), ['9001'])
})

test('an answered message edited into a new ask still waits after a reaction to the thanks that followed', async () => {
  const d = daemon()
  d.arrives('9001', 501)
  d.clearInbound('9001') // answered with a reply
  d.arrives('9001', 505)
  d.arrives('9001', 501) // the owner edits 501 into a new ask
  await d.react({ message_id: '505', emoji: '👍' })
  assert.deepEqual(d.reminded(), ['9001'])
})

test('a message delivered twice is one message waiting, so a reaction to the only one waiting still ends it', async () => {
  const d = daemon()
  d.arrives('9001', 505)
  d.arrives('9001', 505)
  await d.react({ message_id: '505', emoji: '👍' })
  assert.deepEqual(d.reminded(), [])
  const two = daemon()
  for (const id of [501, 505, 505, 501]) two.arrives('9001', id)
  await two.react({ message_id: '505', emoji: '👍' })
  assert.deepEqual(two.reminded(), ['9001'])
})

test('👀 says the work has started, so the result is still owed', async () => {
  const d = daemon()
  d.arrives('9001', 501)
  await d.react({ message_id: '501', emoji: '👀' })
  assert.deepEqual(d.reminded(), ['9001'])
})

test('taking a reaction away, and one the server refused, answer nothing', async () => {
  const taken = daemon()
  taken.arrives('9001', 501)
  await taken.react({ message_id: '501', emoji: '👍', remove: true })
  assert.deepEqual(taken.reminded(), ['9001'])

  const refused = daemon(async () => { throw Object.assign(new Error('no'), { status: 403 }) })
  refused.arrives('9001', 501)
  assert.equal((await refused.react({ message_id: '501', emoji: '👍' })).isError, true)
  assert.deepEqual(refused.reminded(), ['9001'])
})

// Core rule 1 holds only in the owner's own chat: elsewhere a reaction is not the answer, and a peer never hears an
// agent's reaction at all (lib/heard-reaction.ts drops an agent reactor).
test('in a peer side thread waiting for a reply, a reaction does not end the reminder', async () => {
  const d = daemon()
  d.recordInbound('900001', 601, 'expecting_reply', 'agent', null)
  await d.react({ message_id: '601', emoji: '👍' })
  assert.deepEqual(d.reminded(), ['900001'])
})

test('in a group, a message that names the agent stays reminded after a reaction', async () => {
  const d = daemon()
  d.recordInbound('3821', 701, undefined, 'user', 'user_member', true)
  await d.react({ message_id: '701', emoji: '👍' })
  assert.deepEqual(d.reminded(), ['3821'])
})

test('in a shared person\'s chat with the agent, a reaction does not end the reminder', async () => {
  const d = daemon(undefined, ['9003'])
  d.recordInbound('9003', 801, undefined, 'user', 'user_shared')
  await d.react({ message_id: '801', emoji: '👍' })
  assert.deepEqual(d.reminded(), ['9003'])
})

test('in the owner\'s own chat, a reaction ends the reminder even when the message came without a sender id', async () => {
  const d = daemon()
  d.recordInbound('9001', 901, undefined, 'user', null)
  await d.react({ message_id: '901', emoji: '👍' })
  assert.deepEqual(d.reminded(), [])
})

test('a reminder held during the owner\'s turn is not let go once the message was answered meanwhile', async () => {
  const d = daemon(undefined, [], true)
  d.arrives('9001', 501)
  d.arrives('9002', 502)
  d.reminded()
  await d.react({ message_id: '501', emoji: '👍' })
  assert.deepEqual(d.letGo(), ['9002'])
})
