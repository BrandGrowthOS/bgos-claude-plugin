/**
 * Data's review of #261 (M1): a reply reminder keeps an owner's private turn (lib/private-turn.mjs rawCard,
 * PRIVATE_CARRIED_CARDS) only when the unanswered message it names was the owner's own. server.ts keeps who sent the
 * pending inbound (the lane's privateActor, recordInbound) and marks the reminder card `owner_inbound` only then; a
 * reminder about a share recipient's or a peer agent's message carries no mark and ends the owner's turn as any card
 * with no delivery does.
 *
 * Runs recordInbound and checkReplyOverdue out of server.ts (it cannot be imported), as test/peer-403-loop.test.ts does.
 */

import { channelNotifyFor } from './helpers/channel-notify.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { inboundOwesReply } from '../lib/channel-liveness.ts'
import { viewStreamMessage } from '../lib/stream-apply.ts'
import type { StreamUpdate } from '../lib/update-stream.ts'

const SRC = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const OWNER = 'user_owner900'
const RECIPIENT = 'user_recipient900'

function serverSlice(open: string, close: string): string {
  const start = SRC.indexOf(open)
  assert.ok(start >= 0, `${open.trim()} exists in server.ts`)
  const stop = SRC.indexOf(close, start)
  assert.ok(stop > start, `${close.trim()} ends it`)
  return SRC.slice(start, stop + close.length)
}

type Card = { content: string; meta: Record<string, string> }

/** server.ts's inbound tracker and reply-overdue sweep, with the overdue window at 0 so a sweep fires at once. */
function overdueSweep() {
  const cards: Card[] = []
  // The sweep's deaf session branch names import.meta, which is not legal outside a module; it never runs here.
  const source = ['recordInbound', 'clearInbound', 'applyMessageDeleted', 'checkReplyOverdue'].map((name) => serverSlice(`function ${name}(`, '\n}\n')).join('\n')
    .replace(/import\.meta\.url/g, 'IMPORT_META_URL')
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
  const known: Record<string, unknown> = {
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
    ASSISTANT_ID: '900',
    viewStreamMessage,
    humanMessageEdits: { deleteMessage: () => undefined },
    streamHeldEmptyChatByMessageId: new Map(),
    log: () => undefined,
    trackMessageOperation: (op: () => Promise<unknown>) => op(),
    // channelNotify sends through the same double (0.86.20, test/helpers/channel-notify.ts).
    get channelNotify(): ReturnType<typeof channelNotifyFor> { return channelNotifyFor(() => (this as unknown as { mcp: { notification: (n: unknown) => unknown } }).mcp) },
    mcp: { notification: async (n: { params: Card }) => { cards.push(n.params) } },
  }
  const scope = new Proxy(known, {
    has: (target, key) => key in target || !(key in globalThis),
    get: (target, key) => (typeof key === 'symbol' ? undefined : target[key as string]),
    set: (target, key, value) => {
      target[key as string] = value
      return true
    },
  })
  // eslint-disable-next-line no-new-func
  const lifted = new Function('scope', `with (scope) {\n${js}\nreturn { recordInbound, applyMessageDeleted, checkReplyOverdue }\n}`)(scope) as {
    recordInbound(chatId: string, messageId: number, turnState?: string, senderKind?: string | null, actingUserId?: string | null): void
    applyMessageDeleted(update: StreamUpdate): void
    checkReplyOverdue(): void
  }
  const remove = (chatId: number, messageId: number) =>
    lifted.applyMessageDeleted({ seq: 0, kind: 'message_deleted', chatId, messageId, payload: { chatId, messageId } })
  return { ...lifted, remove, cards }
}

test('Data\'s review (M1): the reminder for the owner\'s own unanswered message is marked owner_inbound', () => {
  const sweep = overdueSweep()
  sweep.recordInbound('9001', 501, undefined, 'user', OWNER)
  sweep.checkReplyOverdue()
  assert.equal(sweep.cards.length, 1)
  assert.equal(sweep.cards[0].meta.event_type, 'reply_overdue')
  assert.equal(sweep.cards[0].meta.owner_inbound, 'true')
})

test('Data\'s review control (M1): the reminder for a share recipient\'s, a peer agent\'s or an unknown sender\'s message carries no owner_inbound', () => {
  for (const [label, senderKind, actor] of [['a share recipient', 'user', RECIPIENT], ['a peer agent', 'agent', null], ['no actor', 'user', undefined]] as const) {
    const sweep = overdueSweep()
    sweep.recordInbound('9003', 502, undefined, senderKind, actor)
    sweep.checkReplyOverdue()
    assert.equal(sweep.cards.length, 1, label)
    assert.equal('owner_inbound' in sweep.cards[0].meta, false, `${label}: no owner_inbound`)
  }
})

test('Data\'s review control (M1): a later message of someone else in the same chat replaces the owner\'s, so its reminder carries no owner_inbound', () => {
  const sweep = overdueSweep()
  sweep.recordInbound('9001', 501, undefined, 'user', OWNER)
  sweep.recordInbound('9001', 502, undefined, 'user', RECIPIENT)
  sweep.checkReplyOverdue()
  assert.equal(sweep.cards.length, 1)
  assert.equal(sweep.cards[0].meta.message_id, '502')
  assert.equal('owner_inbound' in sweep.cards[0].meta, false)
})

test('after the newest waiting message is deleted, the reminder names the one before it and says whose that one was', () => {
  for (const [label, order, deleted, named, owners] of [
    ['a guest, then the owner', [[501, RECIPIENT], [502, OWNER]], 502, '501', false],
    ['the owner, then a guest', [[501, OWNER], [502, RECIPIENT]], 502, '501', true],
    ['the owner, learnt of after a guest\'s newer one', [[502, RECIPIENT], [501, OWNER]], 502, '501', true],
    ['a guest, learnt of after the owner\'s newer one', [[502, OWNER], [501, RECIPIENT]], 502, '501', false],
    ['an older one deleted', [[501, RECIPIENT], [502, OWNER]], 501, '502', true],
  ] as Array<[string, Array<[number, string]>, number, string, boolean]>) {
    const sweep = overdueSweep()
    for (const [id, actor] of order) sweep.recordInbound('9001', id, undefined, 'user', actor)
    sweep.remove(9001, deleted)
    sweep.checkReplyOverdue()
    assert.deepEqual(sweep.cards.map(({ meta }) => [meta.message_id, meta.owner_inbound === 'true']), [[named, owners]], label)
  }
})

test('once every waiting message is deleted, nothing is reminded', () => {
  const sweep = overdueSweep()
  sweep.recordInbound('9001', 501, undefined, 'user', OWNER)
  sweep.recordInbound('9001', 502, undefined, 'user', OWNER)
  sweep.remove(9001, 502)
  sweep.remove(9001, 501)
  sweep.checkReplyOverdue()
  assert.deepEqual(sweep.cards, [])
})

test('Data\'s review (M1): every lane hands recordInbound the same actor it hands privateTurns.deliver', () => {
  const actorOf = (line: string): string | null => {
    const at = line.indexOf('actingUserId: privateActor(')
    if (at < 0) return null
    const start = at + 'actingUserId: '.length
    let depth = 0
    for (let i = start; i < line.length; i++) {
      if (line[i] === '(') depth++
      else if (line[i] === ')' && --depth === 0) return line.slice(start, i + 1)
    }
    return null
  }
  const actors = SRC.split('\n').filter((line) => line.includes('content: privateTurns.deliver(')).map(actorOf)
  assert.equal(actors.length, 4, 'poll, stream, socket and edits')
  // The tracker's last argument is whether the message addressed this agent
  // (board row 59a6d097); the actor is the argument before it.
  const calls = [...SRC.matchAll(/\n\s*recordInbound\(([\s\S]*?)\)\n/g)]
    .map((m) => m[1].replace(/\s+/g, ' ').trim().replace(/,? inboundAddressesAgent\(\{[^}]*\}\),?$/, ''))
  assert.equal(calls.length, 4, 'one recordInbound per lane')
  for (const [index, actor] of actors.entries()) {
    assert.ok(actor, `lane ${index}: its deliver names an actor`)
    assert.ok(calls[index].endsWith(`, ${actor},`) || calls[index].endsWith(`, ${actor}`), `lane ${index}: recordInbound(${calls[index]}) ends with ${actor}`)
  }
})
