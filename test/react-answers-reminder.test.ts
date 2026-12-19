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

function daemon(post: () => Promise<unknown> = async () => ({})) {
  const cards: string[] = []
  const known: Record<string, unknown> = {
    handleReactTool,
    bgosPost: post,
    AUTH: { mode: 'pairing' },
    ASSISTANT_ID: '42',
    pendingInbounds: new Map(),
    meetingChatIds: new Set<string>(),
    closedPeerChats: new Set<string>(),
    peerReplyRefusedChats: new Set<string>(),
    noteMonitoredChat: () => undefined,
    markConversationClosed: () => undefined,
    inboundOwesReply,
    updateDrainMode: false,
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
    channelNotify: channelNotifyFor(() => ({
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
  const lifted = new Function('scope', `with (scope) {\n${js}\nreturn { recordInbound, checkReplyOverdue, react }\n}`)(scope) as {
    recordInbound(chatId: string, messageId: number, turnState?: string, senderKind?: string, actor?: string): void
    checkReplyOverdue(): void
    react(args: Record<string, unknown>): Promise<{ isError?: boolean }>
  }
  return {
    ...lifted,
    arrives: (chatId: string, id: number) => lifted.recordInbound(chatId, id, undefined, 'user', OWNER),
    reminded: () => { lifted.checkReplyOverdue(); return cards },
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
