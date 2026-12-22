/**
 * THE REPLY TOOL NAMES A CARD WHEN THE REPLY WAS CARD SHAPED (server.ts, the
 * reply case, and lib/reply-card-shape.ts).
 *
 * After a reply is sent, and only on a daemon that declares ui_card, a card
 * shaped reply (an email draft, a table, a status list, a comparison) gets ONE
 * line appended to the tool result, never to the message: at most once per
 * chat per 30 minutes. The send itself is never blocked, delayed or changed.
 *
 * WHY THIS RUNS THE REAL CODE OUT OF server.ts. server.ts cannot be imported
 * without booting a daemon, so, as test/peer-403-loop.test.ts does, the
 * harness lifts the reply case of the tool switch, transpiles it, and runs it
 * against stubs, with bgosPost capturing the exact bytes of every send. On
 * code without the nudge the same harness lifts the same case and the line
 * never comes.
 *
 * Run with: npx tsx --test test/reply-card-nudge.test.ts
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import ts from 'typescript'
import { FetchTimeoutError, boundedFetch, isFetchTimeoutError } from '../lib/bounded-fetch.ts'
import { deafSessionAction, inboundOwesReply, lastToolCallPhrase, unansweredProbe } from '../lib/channel-liveness.ts'
import { buildLivenessProbeNotification } from '../lib/boot-hello.ts'
import { OwnMessages } from '../lib/own-messages.ts'
import { errorBodyText } from '../lib/error-body.ts'
import { classifyPeerRefusal } from '../lib/peer-refusal.ts'
import { channelNotifyFor } from './helpers/channel-notify.ts'
import {
  collidesWithReserved,
  escapeAgentButtonValue,
  getFileCategory,
  normalizeButtonStyle,
  protectBackslashesForMarkdown,
} from '../lib/message-text.ts'
import * as peerClosedReply from '../lib/peer-closed-reply.ts'

// Absent on code without the nudge, which is exactly what the red run needs.
const shapes: Record<string, unknown> = await import('../lib/reply-card-shape.ts').catch(() => ({}))

const SERVER = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

const START = Date.UTC(2026, 9, 25, 9, 0, 0)
const MINUTE = 60_000
const LINE_START = 'This reply would read better as a card'
const MAIN_CHAT = '33001'
// What the result says about a voice request, read from the stored row the
// send-message answer carries (its isAudioMessage).
const VOICE_SENT = 'sent as a voice note'
const VOICE_AS_TEXT = 'sent as text, not a voice note'
const VOICE_MAYBE_TEXT = 'voice note requested, it may arrive as text'
// The voice timeout result: delivery is unknown and a reminder follows.
const VOICE_TIMEOUT =
  'Voice note requested. The send timed out: the reply may have been delivered, or it may have been lost. ' +
  'Do not send it again now. If a reply-overdue reminder comes for this chat in about 4 minutes, ' +
  'the reply may have been lost: send it once more then.'
// The voice timeout result when the stream or the poll saw a new assistant
// message land in the chat after the send started.
const VOICE_PROBABLY_DELIVERED =
  'Voice note requested. The send timed out, but a new message from you showed up in this chat after the send started, ' +
  'so the reply was probably delivered. Do not send it again.'
const VOICE_WORDS = [VOICE_SENT, VOICE_AS_TEXT, VOICE_MAYBE_TEXT, 'Voice note requested']

const EMAIL_DRAFT = [
  'Here is the draft for Sarah, ready to paste:',
  '',
  '```',
  'To: sarah.lee@pjprestaurants.com',
  'Cc: ahmad@pjprestaurants.com',
  'Subject: October LTO results and the November plan',
  '',
  'Hi Sarah,',
  '',
  'The October LTO closed at 4.2 percent over plan across the 38 stores, with the',
  'strongest lift in the Dubai cluster. I have attached the store level sheet.',
  '',
  'For November I suggest we keep the same price point and move the spend to',
  'delivery apps. Can we review on Tuesday?',
  '',
  'Best,',
  'Kc',
  '```',
].join('\n')

const TABLE = [
  'Here is how the four regions did last week against plan:',
  '',
  '| Region | Sales | Plan | Variance |',
  '| --- | ---: | ---: | ---: |',
  '| Dubai | 412,300 | 398,000 | +3.6% |',
  '| Abu Dhabi | 221,950 | 230,000 | -3.5% |',
  '| Sharjah | 133,400 | 128,000 | +4.2% |',
  '| Northern Emirates | 87,120 | 90,500 | -3.7% |',
  '',
  'Dubai and Sharjah carried the week; Abu Dhabi is down on delivery.',
].join('\n')

const PROSE = 'Done. The sheet is updated and I sent the link to Ahmad. Anything else?'

/** The reply case of the tool switch, wrapped in a function of its own. */
function liftReplyCase(): string {
  const start = SERVER.indexOf("\n    case 'reply': {")
  const end = SERVER.indexOf("\n    case 'propose_plan': {", start)
  assert.ok(start > 0 && end > start, 'the reply case exists')
  return `async function replyTool(rawArgs) {
    const replyAuth = rawArgs.chat_id ? resolveAuthorizedChat(rawArgs.chat_id) : null
    const replyMeeting = replyAuth?.ok ? meetingIdByChatId.get(replyAuth.chatId) : undefined
    const privateCall = null
    switch ('reply') { ${SERVER.slice(start + 1, end)} }
  }\n`
}

/** The send_to_peer case, wrapped the same way. */
function liftSendToPeerCase(): string {
  const start = SERVER.indexOf("\n    case 'send_to_peer': {")
  const end = SERVER.indexOf("\n    case 'complete_peer_thread': {", start)
  assert.ok(start > 0 && end > start, 'the send_to_peer case exists')
  return `async function sendToPeerTool(rawArgs) {\n  switch ('send_to_peer') {\n${SERVER.slice(start + 1, end)}\n  }\n}\n`
}

/** A top level function through its closing brace on a line of its own, or
 *  nothing when server.ts has none (a helper the fix adds; the red run has none). */
function liftIfPresent(header: string): string {
  const start = SERVER.indexOf(`\n${header}`)
  if (start < 0) return ''
  const end = SERVER.indexOf('\n}\n', start)
  assert.ok(end > start, `${header} ends on a bare closing brace`)
  return SERVER.slice(start + 1, end + 3)
}

/** The same, and server.ts must have it. */
function lift(header: string): string {
  const found = liftIfPresent(header)
  assert.ok(found, `${header} exists in server.ts`)
  return found
}

// A fake backend on a local port, for the daemon's own HTTP client.

type BackendMode = 'stall' | 'error500'
const servers: Array<{ server: Server; sockets: Set<Socket> }> = []
after(async () => {
  for (const { server, sockets } of servers) {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

/** A backend that takes the send and never answers (stall), or answers 500. */
async function startBackend(mode: BackendMode): Promise<{ url: string; received: string[] }> {
  const received: string[] = []
  const sockets = new Set<Socket>()
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      received.push(Buffer.concat(chunks).toString('utf8'))
      if (mode === 'stall') return
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ statusCode: 500, message: 'Internal server error' }))
    })
  })
  server.on('connection', (socket: Socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  servers.push({ server, sockets })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`, received }
}

type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean }

const TEST_FILE = {
  fileName: 'notes.txt',
  fileData: 'data:text/plain;base64,bm90ZXM=',
  fileMimeType: 'text/plain',
  isImage: false,
  isVideo: false,
  isDocument: true,
  isAudio: false,
}

interface Harness {
  reply(chatId: string, text: string, fields?: Record<string, unknown>): Promise<ToolResult>
  /** send_to_peer, the backend answering with this side thread and conversation. */
  sendToPeer(sideThreadChatId: string, conversationId: number, turnState?: string): Promise<ToolResult>
  closedPeerChats: Set<string>
  pendingInbounds: Map<string, { messageId: number; ts?: number }>
  /** An inbound from the owner that owes a reply, as the daemon records it. */
  recordInbound(chatId: string, messageId: number): void
  /** One pass of the reply-overdue sweep. */
  sweep(): void
  /** The reply-overdue reminders sent so far, as chat id and message id. */
  reminders: Array<{ chatId: string; messageId: string }>
  /** The words of each reminder, in order. */
  reminderTexts: string[]
  /** The liveness probes sent so far (the deaf branch, with `deaf`). */
  probes: number
  /** A bgos tool call by the session now (it answers a probe, with `deaf`). */
  toolCall(): void
  /** The stream or the poll sees an assistant message land in this chat and clears its tracker. */
  seeAssistantMessage(chatId: string, messageId: number): void
  /** The stream's reply boundary for one assistant message: new, finalized or edited, with its words. */
  streamSees(chatId: string, messageId: number, opts?: { kind?: StreamKind; text?: string }): void
  /** The poll's reply boundary for the assistant rows one read returned, above the read's cursor. */
  pollSees(chatId: string, rows: Array<{ id: number; text?: string }>, lastSeen: number): void
  /** The chat's highest seen message id (the per chat cursor). */
  setCursor(chatId: string, messageId: number): void
  /** The daemon's own tracker clear, as a close, a delete or another reply runs it. */
  clearInbound(chatId: string): void
  /** Run this while the next send is in flight, before it answers or fails. */
  duringNextSend(fn: () => void): void
  /** This daemon's record of its own stored messages. */
  ownMessages: OwnMessages
  advance(ms: number): void
  /** Exact bytes of every send-message body, in order. */
  sent: string[]
  logs: string[]
}

// Where the stream and the poll clear a tracker on an assistant message (the
// fix adds it; before it, both cleared the tracker bare).
type StreamKind = 'message_new' | 'message_finalized' | 'message_edited'
const BOUNDARY = [
  SERVER.match(/^const assistantLandings = .*$/m)?.[0] ?? '',
  SERVER.match(/^const ASSISTANT_LANDINGS_PER_CHAT = .*$/m)?.[0] ?? '',
  liftIfPresent('function noteAssistantLanding('),
  liftIfPresent('function sendSeenLanding('),
  liftIfPresent('function streamAssistantBoundary('),
  liftIfPresent('function pollAssistantBoundary<'),
].join('\n')
const HAS_BOUNDARY = BOUNDARY.includes('function streamAssistantBoundary(')
assert.equal(BOUNDARY.includes('function pollAssistantBoundary<'), HAS_BOUNDARY, 'the stream and poll helpers come together')
// The round before: one helper both the stream and the poll called.
const SEEN_HELPER = HAS_BOUNDARY
  ? ''
  : [
      SERVER.match(/^const assistantMessageSeenAt = .*$/m)?.[0] ?? '',
      liftIfPresent('function clearInboundOnAssistantMessage('),
    ].join('\n')

/** A text the daemon posted itself (lib/settled-store.ts). */
const DAEMON_TEXT = 'Claude Code is signed in.'

function harness(opts: {
  declared: () => readonly string[]
  /** Thrown by every send, or by the sends this picks (a voice send only, say). */
  sendError?: Error | ((body: Record<string, unknown>) => Error | undefined)
  fileError?: Error
  peerChats?: string[]
  closedChats?: string[]
  /** Fields of the stored row the send-message answer carries. */
  answer?: Record<string, unknown>
  /** A chat refresh (discoverChats, after the POST) that throws this. */
  discoverError?: Error
  /** The daemon's real HTTP client against this backend, in place of the stub. */
  backend?: string
  httpTimeoutMs?: number
  /** The real deaf branch (deafSessionAction) on a session that is live only within a window of its last tool call. */
  deaf?: boolean
}): Harness {
  const source = [
    liftIfPresent('function rememberPeerConvChat('),
    liftIfPresent('function notePeerConversationOpened('),
    lift('function recordInbound('),
    lift('function clearInbound('),
    SEEN_HELPER,
    BOUNDARY,
    lift('function checkReplyOverdue('),
    ...(opts.backend
      ? [
          lift('class HttpError extends Error {'),
          lift('function httpStatusOf('),
          lift('function bgosCall<T>('),
          lift('async function bgosPost('),
        ]
      : []),
    liftReplyCase(),
    liftSendToPeerCase(),
  ]
    .join('\n')
    // The sweep's deaf branch names the script it runs from; it never runs
    // here, and import.meta is not legal outside a module.
    .replace(/import\.meta\.url/g, 'IMPORT_META_URL')
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText

  let clock = START
  class FakeDate extends Date {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(clock)
      else super(args[0] as string)
    }
    static now(): number {
      return clock
    }
  }

  const sent: string[] = []
  const logs: string[] = []
  const reminders: Array<{ chatId: string; messageId: string }> = []
  const reminderTexts: string[] = []
  let probes = 0
  let duringSend: (() => void) | null = null
  const ownMessages = new OwnMessages({ filePath: null, assistantId: '947' })
  const chatLastSeen = new Map<string, number>()
  const liveness = {
    lastToolCallAt: null as number | null,
    recentlyLive: (now: number, windowMs: number) => liveness.lastToolCallAt !== null && now - liveness.lastToolCallAt < windowMs,
  }
  const closedPeerChats = new Set<string>(opts.closedChats ?? [])
  const pendingInbounds = new Map<string, { messageId: number }>()
  const peerConvByChat = new Map((opts.peerChats ?? []).map((c) => [c, '76']))
  let peerSendResult: unknown = null
  const recorder: unknown = new Proxy(function () {}, {
    get: (_t, key) => (key === Symbol.toPrimitive ? () => '' : recorder),
    apply: () => undefined,
  })
  let mcp: { notification: (n: any) => Promise<void> }
  const Nudges = shapes.ReplyCardNudges as (new (o: { now: () => number }) => unknown) | undefined
  const known: Record<string, unknown> = {
    ...shapes,
    ...peerClosedReply,
    questionTurn: null,
    Date: FakeDate,
    log: (line: string) => logs.push(line),
    ASSISTANT_ID: '947',
    resolveAuthorizedChat: (id: string) => ({ ok: true, chatId: id, sessionHandle: undefined }),
    peerReplyRefusedChats: new Set<string>(),
    pendingInbounds,
    // The inbound tracker and the reply-overdue sweep, as a live session
    // reads them: the session is live, so the deaf branch never runs.
    noteMonitoredChat: () => undefined,
    markConversationClosed: () => undefined,
    inboundOwesReply,
    USER_ID: 'user_owner947',
    updateDrainMode: false,
    REPLY_OVERDUE_MS: 240_000,
    ...(opts.deaf
      ? { deafSessionAction, unansweredProbe, lastToolCallPhrase, buildLivenessProbeNotification, channelLiveness: liveness }
      : { deafSessionAction: () => null, unansweredProbe: () => null, channelLiveness: { lastToolCallAt: 0, recentlyLive: () => true } }),
    ownMessages,
    settledMessages: { said: (_chatId: string, _messageId: number, text: unknown) => text === DAEMON_TEXT },
    chatLastSeen,
    deafProbeSentAt: null,
    deafEscalationDone: false,
    currentAccountError: () => null,
    trackMessageOperation: (op: () => Promise<unknown>) => op(),
    deliverToSession: channelNotifyFor(() => mcp),
    mcp: (mcp = {
      notification: async (n: { params: { meta?: Record<string, string> } }) => {
        const meta = n.params.meta ?? {}
        if (meta.event_type === 'reply_overdue') {
          reminders.push({ chatId: meta.chat_id, messageId: meta.message_id })
          reminderTexts.push(String((n.params as { content?: unknown }).content))
        }
        if (meta.event_type === 'liveness_probe') probes += 1
      },
    }),
    discoverChats: async () => {
      if (opts.discoverError) throw opts.discoverError
    },
    meetingIdByChatId: new Map<string, number>(),
    peerConvByChat,
    peerSideThreadChats: new Set<string>(),
    mainChatIds: [MAIN_CHAT],
    groupChatIds: new Set<string>(),
    meetingChatIds: new Set<string>(),
    peerConvChats: new Map((opts.peerChats ?? []).map((c) => ['76', c])),
    closedPeerChats,
    bgosPeerPost: async () => peerSendResult,
    // The real one: what the backend stores is the protected text.
    protectBackslashesForMarkdown,
    collidesWithReserved,
    escapeAgentButtonValue,
    getFileCategory,
    normalizeButtonStyle,
    resolveFile: async () => {
      if (opts.fileError) throw opts.fileError
      return TEST_FILE
    },
    recentButtonPrompts: new Map<string, unknown>(),
    usageTracker: { collect: () => null },
    peerRefusalOf: () => null,
    isFetchTimeoutError,
    ...(opts.backend
      ? {
          // The daemon's own client (bgosPost, bgosCall, boundedFetch) on a
          // real socket: a stalled backend times out exactly as it does live.
          boundedFetch,
          authHeaders: () => ({}),
          noteAuthOutcome: () => undefined,
          isBackendUrl: () => false,
          messagesCallerHeaders: () => ({}),
          errorBodyText,
          classifyPeerRefusal,
          a2aRouteRefusedChats: new Set<string>(),
          API_BASE: opts.backend,
          HTTP_TIMEOUT_MS: opts.httpTimeoutMs ?? 30_000,
        }
      : {
          bgosPost: async (path: string, body: unknown) => {
            assert.equal(path, 'send-message')
            sent.push(JSON.stringify(body))
            const during = duringSend
            duringSend = null
            during?.()
            const sendError = typeof opts.sendError === 'function' ? opts.sendError(body as Record<string, unknown>) : opts.sendError
            if (sendError) throw sendError
            const chatId = String((body as { chatId: unknown }).chatId)
            return {
              message: { id: 9002, ...(opts.answer ?? {}) },
              ...(peerConvByChat.has(chatId) ? { peerDelivery: { state: 'forwarded' } } : {}),
            }
          },
        }),
    // The gate's own inputs, as a Linux pairing with no tmux target reads them.
    compactTarget: null,
    FLOOR_HOOK: { registered: false },
    laneSupport: () => ({ ok: false, missing: [] }),
    AUTH: { mode: 'pairing' },
    declaredCapabilities: () => opts.declared(),
    ...(Nudges ? { replyCardNudges: new Nudges({ now: () => clock }) } : {}),
  }
  const scope = new Proxy(known, {
    has: (target, key) => key in target || !(key in globalThis),
    get: (target, key) => (typeof key === 'symbol' ? undefined : key in target ? target[key] : recorder),
    set: (target, key, value) => {
      target[key as string] = value
      return true
    },
  })
  // eslint-disable-next-line no-new-func
  const factory = new Function(
    'scope',
    `with (scope) {\n${js}\nreturn { replyTool, sendToPeerTool, recordInbound, checkReplyOverdue, ` +
      `clearInboundOnAssistantMessage: ${SEEN_HELPER.trim() ? 'clearInboundOnAssistantMessage' : 'null'}, clearInbound, ` +
      `streamAssistantBoundary: ${HAS_BOUNDARY ? 'streamAssistantBoundary' : 'null'}, ` +
      `pollAssistantBoundary: ${HAS_BOUNDARY ? 'pollAssistantBoundary' : 'null'} }\n}`,
  )
  const lifted = factory(scope) as {
    replyTool(args: Record<string, unknown>): Promise<ToolResult>
    sendToPeerTool(args: Record<string, unknown>): Promise<ToolResult>
    recordInbound(chatId: string, messageId: number, turnState?: string, senderKind?: string | null, actingUserId?: string | null): void
    checkReplyOverdue(): void
    clearInboundOnAssistantMessage: ((chatId: string, messageId: unknown) => void) | null
    streamAssistantBoundary: ((chatId: string, cls: string, view: { messageId: number; text: string }) => void) | null
    pollAssistantBoundary:
      | ((chatId: string, rows: unknown[], isAssistant: (row: any) => boolean, lastSeen: number) => void)
      | null
    clearInbound(chatId: string): void
  }

  /** The stream's reply boundary, or the round before's: every assistant message, any kind, went to the one helper. */
  const streamSees = (chatId: string, messageId: number, o: { kind?: StreamKind; text?: string } = {}) => {
    const kind = o.kind ?? 'message_new'
    if (lifted.streamAssistantBoundary) lifted.streamAssistantBoundary(chatId, kind, { messageId, text: o.text ?? '' })
    else if (lifted.clearInboundOnAssistantMessage) lifted.clearInboundOnAssistantMessage(chatId, messageId)
    else lifted.clearInbound(chatId)
  }

  return {
    reply: (chatId, text, fields) => lifted.replyTool({ chat_id: chatId, text, ...fields }),
    sendToPeer: (sideThreadChatId, conversationId, turnState) => {
      peerSendResult = { sideThreadChatId: Number(sideThreadChatId), conversationId, message: { id: 9100 } }
      return lifted.sendToPeerTool({
        target_assistant_id: 950,
        parent_message_id: 501,
        text: 'Can you pull the October numbers for the Marina store?',
        ...(turnState ? { turn_state: turnState } : {}),
      })
    },
    closedPeerChats,
    pendingInbounds,
    recordInbound: (chatId, messageId) => lifted.recordInbound(chatId, messageId, undefined, 'user', 'user_owner947'),
    sweep: () => lifted.checkReplyOverdue(),
    reminders,
    reminderTexts,
    get probes() {
      return probes
    },
    toolCall: () => {
      liveness.lastToolCallAt = clock
    },
    // Where the stream and the poll clear a tracker on an assistant message:
    // through the helper where server.ts has it, as a bare clear before it.
    seeAssistantMessage: (chatId, messageId) => streamSees(chatId, messageId),
    streamSees: (chatId, messageId, o) => streamSees(chatId, messageId, o),
    pollSees: (chatId, rows, lastSeen) => {
      const read = rows.map((r) => ({ message: { id: r.id, text: r.text ?? '' }, sender: 'assistant' }))
      if (lifted.pollAssistantBoundary) {
        lifted.pollAssistantBoundary(chatId, read, (m) => m.sender === 'assistant', lastSeen)
        return
      }
      // The round before: the first assistant row past the pending inbound.
      const pending = pendingInbounds.get(chatId)
      const first = pending ? read.find((m) => m.message.id > pending.messageId) : undefined
      if (first) lifted.clearInboundOnAssistantMessage?.(chatId, first.message.id)
    },
    setCursor: (chatId, messageId) => {
      chatLastSeen.set(chatId, messageId)
    },
    clearInbound: (chatId) => lifted.clearInbound(chatId),
    duringNextSend: (fn) => {
      duringSend = fn
    },
    ownMessages,
    advance: (ms) => {
      clock += ms
    },
    sent,
    logs,
  }
}

const DECLARED = () => ['mission_events', 'plan_card', 'ui_card'] as const
const UNDECLARED = () => ['mission_events', 'plan_card'] as const

function textOf(result: ToolResult): string {
  assert.equal(result.content.length, 1, 'one text block')
  return result.content[0].text
}

test('a card shaped reply returns the line once, a second within 30 minutes does not', async () => {
  const h = harness({ declared: DECLARED })

  const first = textOf(await h.reply('33001', EMAIL_DRAFT))
  const [sentLine, nudge, ...rest] = first.split('\n')
  assert.equal(sentLine, 'Sent (message_id: 9002) Delivered to the main chat 33001.')
  assert.equal(rest.length, 0, 'exactly ONE line appended')
  assert.ok(nudge.startsWith(LINE_START), nudge)
  assert.ok(nudge.includes('an email draft: a keyvalue block for To, Cc and Subject, then the body'), nudge)
  assert.ok(nudge.includes('show_component with kind ui_card (see Cards you compose in bgos_capabilities)'), nudge)

  h.advance(10 * MINUTE)
  assert.equal(textOf(await h.reply('33001', TABLE)), 'Sent (message_id: 9002) Delivered to the main chat 33001.', 'inside the window')
  h.advance(19 * MINUTE)
  assert.equal(textOf(await h.reply('33001', EMAIL_DRAFT)), 'Sent (message_id: 9002) Delivered to the main chat 33001.', 'still inside the window')

  h.advance(1 * MINUTE)
  const later = textOf(await h.reply('33001', TABLE))
  assert.ok(later.startsWith('Sent (message_id: 9002) Delivered to the main chat 33001.\n'), later)
  assert.ok(later.includes('a table block'), 'past the window the table is named')
  assert.equal(h.sent.length, 4, 'every reply was sent')
})

test('a prose reply returns the plain result', async () => {
  const h = harness({ declared: DECLARED })
  assert.equal(textOf(await h.reply('33001', PROSE)), 'Sent (message_id: 9002) Delivered to the main chat 33001.')
})

test('the reply schema lists the optional boolean voice field and its guidance', () => {
  const start = SERVER.indexOf("\n      name: 'reply',")
  const end = SERVER.indexOf("\n      name: 'propose_plan',", start)
  assert.ok(start >= 0 && end > start, 'find the reply tool schema')
  const schema = SERVER.slice(start, end)
  const voice = schema.match(/^ {10}voice: \{\n([\s\S]*?)^ {10}\},$/m)
  assert.ok(voice, 'voice is in the reply schema')
  assert.match(voice[1], /^\s*type: 'boolean',$/m)
  assert.doesNotMatch(schema, /^\s*required:.*'voice'/m)
  const description = voice[1].match(/^\s*description:([\s\S]*)$/m)
  assert.ok(description, 'voice has a description')
  assert.equal(
    Array.from(description[1].matchAll(/'([^']*)'/g), (part) => part[1]).join(''),
    [
      'Set this to true on one reply only when the person asks for a voice note.',
      'Wait for a new request before using it again. Keep the reply short and plain, at most 600 characters.',
      'Speech skips code blocks, tables and link addresses.',
      'The server sends the reply as text instead when it is over 600 characters or has nothing to speak, when it has files,',
      'when it goes to a group, meeting, channel or side thread, or to any chat other than your main chat with your owner,',
      'when Voice notes are off, or when 3 voice notes are already being made at once.',
      'If speech fails, the same reply arrives as text.',
      'The tool result says whether it went as a voice note or as text. Send it once, unless a reminder asks.',
    ].join(' '),
  )
})

test('the bundled instructions tell the caller when to ask for a voice note', () => {
  const start = SERVER.indexOf('    instructions: [\n')
  const end = SERVER.indexOf("\n    ].join('\\n'),", start)
  assert.ok(start >= 0 && end > start, 'find the bundled instructions')
  const lines = SERVER.slice(start, end).split('\n').map((line) => line.trim())
  assert.ok(lines.includes(
    "'Set `voice: true` on one short, plain reply only when the person asks for a voice note.',",
  ), 'the voice note instruction is on its own line')
})

test('a requested voice note adds just the voice field on that single reply', async () => {
  const h = harness({ declared: UNDECLARED })
  const text = 'The notes are ready.'
  const result = await h.reply(MAIN_CHAT, text, { voice: true })
  assert.ok(!result.isError, textOf(result))
  assert.equal(h.sent.length, 1)
  assert.equal(JSON.parse(h.sent[0]).voice, true)

  await h.reply(MAIN_CHAT, text)
  assert.equal(h.sent.length, 2)
  assert.ok(!Object.hasOwn(JSON.parse(h.sent[1]), 'voice'))
  assert.deepEqual(JSON.parse(h.sent[0]), { ...JSON.parse(h.sent[1]), voice: true })
})

test('the result and send log say a voice note when the stored row is one', async () => {
  const h = harness({ declared: UNDECLARED, answer: { isAudioMessage: true } })
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(textOf(result), `Sent (message_id: 9002, ${VOICE_SENT}) Delivered to the main chat 33001.`)
  const sendLog = h.logs.filter((line) => line.startsWith('reply sent to chat '))
  assert.deepEqual(sendLog, [`reply sent to chat 33001 (message_id: 9002, ${VOICE_SENT})`])
})

test('the result and send log say text when the server stored the voice request as text', async () => {
  // The server answers with the stored row: a reply it did not speak (files,
  // a group, a side thread, Voice notes off, speech failed) is a text row.
  for (const isAudioMessage of [null, false]) {
    const h = harness({ declared: UNDECLARED, answer: { isAudioMessage } })
    const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
    assert.equal(
      textOf(result),
      `Sent (message_id: 9002, ${VOICE_AS_TEXT}) Delivered to the main chat 33001.`,
      `isAudioMessage = ${isAudioMessage}`,
    )
    assert.ok(h.logs.some((line) => line === `reply sent to chat 33001 (message_id: 9002, ${VOICE_AS_TEXT})`), h.logs.join('\n'))
    assert.ok(!textOf(result).includes(VOICE_SENT))
  }
})

test('an answer without isAudioMessage says the voice note may arrive as text', async () => {
  const h = harness({ declared: UNDECLARED })
  const text = 'The notes are ready.'
  const result = await h.reply(MAIN_CHAT, text, { voice: true })
  assert.equal(textOf(result), `Sent (message_id: 9002, ${VOICE_MAYBE_TEXT}) Delivered to the main chat 33001.`)
  const ordinary = await h.reply(MAIN_CHAT, text)
  for (const words of VOICE_WORDS) assert.ok(!textOf(ordinary).includes(words), words)
  const sendLogs = h.logs.filter((line) => line.startsWith('reply sent to chat '))
  assert.equal(sendLogs.length, 2)
  assert.ok(sendLogs[0].includes(VOICE_MAYBE_TEXT))
  for (const words of VOICE_WORDS) assert.ok(!sendLogs[1].includes(words), words)
})

test('an ordinary reply never reads a voice word, even off an audio row', async () => {
  const h = harness({ declared: UNDECLARED, answer: { isAudioMessage: true } })
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'The notes are ready.')), 'Sent (message_id: 9002) Delivered to the main chat 33001.')
})

test('ordinary replies omit voice and keep the same request bytes', async () => {
  const h = harness({ declared: UNDECLARED })
  const text = 'The notes are ready.'
  await h.reply('33001', text)
  assert.ok(!Object.hasOwn(JSON.parse(h.sent[0]), 'voice'))

  for (const voice of [false, 'true', 1, null]) {
    await h.reply('33001', text, { voice })
    assert.equal(h.sent.at(-1), h.sent[0], `body for voice = ${JSON.stringify(voice)}`)
  }
  assert.equal(h.sent.length, 5)
})

test('a voice send timeout says the reply may have landed and keeps its overdue reminder', async () => {
  const sendError = new FetchTimeoutError('POST send-message', 30_000)
  const h = harness({ declared: UNDECLARED, sendError })
  const inbound = { messageId: 1 }
  h.pendingInbounds.set(MAIN_CHAT, inbound)
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(result.isError, true)
  assert.equal(textOf(result), VOICE_TIMEOUT)
  assert.doesNotMatch(textOf(result), /was lost/)
  assert.equal(h.sent.length, 1)
  // A landed reply clears the tracker when the stream or the poll sees it; a
  // lost one is still owed, so the tracker stays.
  assert.equal(h.pendingInbounds.get(MAIN_CHAT), inbound)
})

test('P2: a stalled backend times out a voice reply and the reminder still fires', async () => {
  const backend = await startBackend('stall')
  const h = harness({ declared: UNDECLARED, backend: backend.url, httpTimeoutMs: 300 })
  h.recordInbound(MAIN_CHAT, 501)
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(result.isError, true)
  assert.equal(textOf(result), VOICE_TIMEOUT)
  assert.equal(backend.received.length, 1, 'the backend took the send')
  assert.equal(JSON.parse(backend.received[0]).voice, true)
  assert.ok(h.logs.some((line) => line.startsWith('network deadline exceeded after 300ms: POST send-message')), h.logs.join('\n'))

  // Nothing was stored, so nothing clears the tracker: four minutes after the
  // owner's message the sweep reminds the agent, once.
  h.advance(239_000)
  h.sweep()
  assert.deepEqual(h.reminders, [], 'not before four minutes')
  h.advance(1_000)
  h.sweep()
  h.sweep()
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(h.reminders, [{ chatId: MAIN_CHAT, messageId: '501' }])
})

/** Times out every voice send; a text send lands. */
const voiceTimesOut = (body: Record<string, unknown>) =>
  body.voice === true ? new FetchTimeoutError('POST send-message', 30_000) : undefined

/** Let the reminder's channel send settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}

test('Q1: a voice reply after the reminder fired times out, and a new reminder follows 4 minutes later', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.recordInbound(MAIN_CHAT, 501)
  h.advance(240_000)
  h.sweep()
  await settle()
  assert.equal(h.reminders.length, 1, 'the first reminder, before the agent answered')

  h.advance(60_000)
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  h.advance(239_000)
  h.sweep()
  await settle()
  assert.equal(h.reminders.length, 1, 'not before 4 minutes from the timeout')
  h.advance(1_000)
  h.sweep()
  await settle()
  assert.equal(h.reminders.length, 2, 'the lost reply is reminded again')
  assert.deepEqual(h.reminders.at(-1), { chatId: MAIN_CHAT, messageId: '501' })
  assert.equal(textOf(result), VOICE_TIMEOUT)
})

test('Q2: the resend the reminder asks for stalls too, and still gets a reminder', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.recordInbound(MAIN_CHAT, 501)
  const first = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  h.advance(240_000)
  h.sweep()
  await settle()
  assert.equal(h.reminders.length, 1, 'the reminder after the first timeout')

  const second = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  h.advance(240_000)
  h.sweep()
  await settle()
  assert.equal(h.reminders.length, 2, 'the reminder after the second timeout')
  assert.equal(h.sent.length, 2)
  assert.equal(textOf(first), VOICE_TIMEOUT)
  assert.equal(textOf(second), VOICE_TIMEOUT)
})

test('Q3: with no reminder armed (an earlier text reply cleared it), a voice timeout reads as the ordinary failure', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.recordInbound(MAIN_CHAT, 501)
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'On it, one minute.')), 'Sent (message_id: 9002) Delivered to the main chat 33001.')
  assert.equal(h.pendingInbounds.has(MAIN_CHAT), false, 'the text reply cleared the tracker')

  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(result.isError, true)
  assert.equal(textOf(result), 'Failed to send: timed out after 30000ms: POST send-message')
  assert.equal(h.pendingInbounds.has(MAIN_CHAT), false)
})

test('Q4: a voice reply sent just before 4 minutes is reminded again 4 minutes after its timeout', async () => {
  // The reminder clock starts at the inbound, so one reminder can fire while
  // the send is still in flight. The timeout starts the clock again.
  const backend = await startBackend('stall')
  const h = harness({ declared: UNDECLARED, backend: backend.url, httpTimeoutMs: 300 })
  h.recordInbound(MAIN_CHAT, 501)
  h.advance(235_000)
  const reply = h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  h.advance(5_000)
  h.sweep()
  await settle()
  assert.equal(h.reminders.length, 1, 'a reminder while the send is in flight')
  h.advance(25_000)
  const result = await reply
  h.advance(239_000)
  h.sweep()
  await settle()
  assert.equal(h.reminders.length, 1, 'not before 4 minutes from the timeout')
  h.advance(1_000)
  h.sweep()
  await settle()
  assert.equal(h.reminders.length, 2, 'a reminder 4 minutes after the timeout')
  assert.doesNotMatch(textOf(result), /was lost/)
  assert.equal(textOf(result), VOICE_TIMEOUT)
})

test('C1: the stream sees the voice reply land before the send times out: probably delivered, no resend, no reminder', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.recordInbound(MAIN_CHAT, 501)
  h.duringNextSend(() => {
    // The backend stored the reply; the stream shows it before the answer.
    h.advance(5_000)
    h.seeAssistantMessage(MAIN_CHAT, 9002)
  })
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(result.isError, true)
  assert.equal(textOf(result), VOICE_PROBABLY_DELIVERED)
  assert.equal(h.pendingInbounds.has(MAIN_CHAT), false)
  for (let i = 0; i < 3; i++) {
    h.advance(240_000)
    h.sweep()
  }
  await settle()
  assert.deepEqual(h.reminders, [], 'the landed reply is owed nothing')
  assert.equal(h.sent.length, 1)
})

test('C2: a tracker dropped mid send without a landing (a delete, a close) keeps the failure', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.recordInbound(MAIN_CHAT, 501)
  h.duringNextSend(() => h.clearInbound(MAIN_CHAT))
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(textOf(result), 'Failed to send: timed out after 30000ms: POST send-message')
})

test('C3: the stream sees an earlier reply this daemon already stored, mid send: the failure stands', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.recordInbound(MAIN_CHAT, 501)
  // "On it" went out and was stored; its echo arrives while the voice send waits.
  h.ownMessages.note({ message: { id: 9001, sender: 'assistant' } })
  h.duringNextSend(() => h.seeAssistantMessage(MAIN_CHAT, 9001))
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(textOf(result), 'Failed to send: timed out after 30000ms: POST send-message')
})

test('C4: an assistant message seen before the send started does not read as this reply', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.recordInbound(MAIN_CHAT, 501)
  h.seeAssistantMessage(MAIN_CHAT, 9003)
  h.advance(1_000)
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(textOf(result), 'Failed to send: timed out after 30000ms: POST send-message')
})

// The chat as these shapes find it: the owner's message, older agent rows
// below it, and the per chat cursor at the newest id seen.
const OLD_ROW = 8950
const INBOUND = 8990
const CURSOR = 9000

test('E1: an older agent row edited mid send is not the landing and clears nothing: the reminder comes', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.setCursor(MAIN_CHAT, CURSOR)
  h.recordInbound(MAIN_CHAT, INBOUND)
  h.duringNextSend(() => {
    h.streamSees(MAIN_CHAT, OLD_ROW, { kind: 'message_edited', text: 'Last week: the notes are ready.' })
    h.streamSees(MAIN_CHAT, OLD_ROW, { kind: 'message_finalized', text: 'Last week: the notes are ready.' })
  })
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(textOf(result), VOICE_TIMEOUT)
  h.advance(240_000)
  h.sweep()
  await settle()
  assert.deepEqual(h.reminders, [{ chatId: MAIN_CHAT, messageId: String(INBOUND) }])
})

test('E2: an older agent row delivered late mid send is not the landing and clears nothing: the reminder comes', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.setCursor(MAIN_CHAT, CURSOR)
  h.recordInbound(MAIN_CHAT, INBOUND)
  h.duringNextSend(() => h.streamSees(MAIN_CHAT, OLD_ROW, { text: 'The notes are ready.' }))
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(textOf(result), VOICE_TIMEOUT)
  h.advance(240_000)
  h.sweep()
  await settle()
  assert.deepEqual(h.reminders, [{ chatId: MAIN_CHAT, messageId: String(INBOUND) }])
})

test('E3: a late row newer than the message but not above the cursor at send start answers it, and reads as failed', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.setCursor(MAIN_CHAT, CURSOR)
  h.recordInbound(MAIN_CHAT, INBOUND)
  h.duringNextSend(() => h.streamSees(MAIN_CHAT, CURSOR - 5, { text: 'The notes are ready.' }))
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(textOf(result), 'Failed to send: timed out after 30000ms: POST send-message')
})

test('E4: a new row above the cursor with other words is not this reply', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.setCursor(MAIN_CHAT, CURSOR)
  h.recordInbound(MAIN_CHAT, INBOUND)
  h.duringNextSend(() => h.streamSees(MAIN_CHAT, CURSOR + 1, { text: 'Scheduled check: all systems normal.' }))
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(textOf(result), 'Failed to send: timed out after 30000ms: POST send-message')
})

test('E5: a new row above the cursor with the sent words is this reply', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.setCursor(MAIN_CHAT, CURSOR)
  h.recordInbound(MAIN_CHAT, INBOUND)
  h.duringNextSend(() => h.streamSees(MAIN_CHAT, CURSOR + 1, { text: 'The notes are ready.' }))
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(textOf(result), VOICE_PROBABLY_DELIVERED)
})

test('E6: an edit or finalize of a row above the cursor, never seen arriving, is not a landing either', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.setCursor(MAIN_CHAT, CURSOR)
  h.recordInbound(MAIN_CHAT, INBOUND)
  h.duringNextSend(() => {
    h.streamSees(MAIN_CHAT, CURSOR + 1, { kind: 'message_edited' })
    h.streamSees(MAIN_CHAT, CURSOR + 1, { kind: 'message_finalized' })
  })
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(textOf(result), 'Failed to send: timed out after 30000ms: POST send-message')
})

test('P3: the poll notes the reply behind an own card: probably delivered, one send', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.setCursor(MAIN_CHAT, CURSOR)
  h.recordInbound(MAIN_CHAT, INBOUND)
  // The stream is down. One read returns this agent's own question card
  // (stored by an earlier call) and then the voice reply.
  h.ownMessages.note({ message: { id: CURSOR + 1, sender: 'assistant' } })
  h.duringNextSend(() =>
    h.pollSees(MAIN_CHAT, [{ id: CURSOR + 1, text: 'Which file?' }, { id: CURSOR + 2, text: 'The notes are ready.' }], CURSOR),
  )
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(textOf(result), VOICE_PROBABLY_DELIVERED)
  assert.equal(h.sent.length, 1)
})

test('what the daemon says itself answers no question: the reminder still comes', async () => {
  for (const rail of ['stream', 'poll']) {
    for (const [text, reminders] of [[DAEMON_TEXT, 1], ['The notes are ready.', 0]] as const) {
      const h = harness({ declared: UNDECLARED })
      h.setCursor(MAIN_CHAT, INBOUND)
      h.recordInbound(MAIN_CHAT, INBOUND)
      if (rail === 'stream') h.streamSees(MAIN_CHAT, CURSOR, { text })
      else h.pollSees(MAIN_CHAT, [{ id: CURSOR, text }], INBOUND)
      h.advance(240_000)
      h.sweep()
      await settle()
      assert.equal(h.reminders.length, reminders, `${rail}: ${text}`)
    }
  }
})

test('F1: a text reply that times out after a landing mid send keeps the ordinary failure', async () => {
  const sendError = new FetchTimeoutError('POST send-message', 30_000)
  const h = harness({ declared: UNDECLARED, sendError })
  h.recordInbound(MAIN_CHAT, 501)
  h.duringNextSend(() => h.seeAssistantMessage(MAIN_CHAT, 9002))
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'The notes are ready.')), `Failed to send: ${sendError.message}`)
})

test('F2: a voice reply refused by a server error after a landing mid send is a failure, not probably delivered', async () => {
  const h = harness({ declared: UNDECLARED, sendError: (body) => (body.voice === true ? new Error('POST 500: Internal server error') : undefined) })
  h.recordInbound(MAIN_CHAT, 501)
  h.duringNextSend(() => h.seeAssistantMessage(MAIN_CHAT, 9002))
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(textOf(result), 'Failed to send: POST 500: Internal server error')
})

test('G1: a landing in another chat mid send does not count; the reminder comes 4 minutes after the timeout', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.recordInbound(MAIN_CHAT, 501)
  h.duringNextSend(() => h.seeAssistantMessage('33002', 9002))
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(textOf(result), VOICE_TIMEOUT)
  h.advance(240_000)
  h.sweep()
  await settle()
  assert.deepEqual(h.reminders, [{ chatId: MAIN_CHAT, messageId: '501' }])
})

test('G2: a landing seen in the millisecond the send started counts', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.recordInbound(MAIN_CHAT, 501)
  h.duringNextSend(() => h.seeAssistantMessage(MAIN_CHAT, 9002))
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })), VOICE_PROBABLY_DELIVERED)
})

const FAILED = 'Failed to send: timed out after 30000ms: POST send-message'

/** A chat with the cursor at CURSOR and the owner's message INBOUND pending, its voice send timing out. */
function landingChat(): Harness {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.setCursor(MAIN_CHAT, CURSOR)
  h.recordInbound(MAIN_CHAT, INBOUND)
  return h
}

test('L1: a row at the cursor id itself is not above it, and is not the landing', async () => {
  const h = landingChat()
  h.duringNextSend(() => h.streamSees(MAIN_CHAT, CURSOR, { text: 'The notes are ready.' }))
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })), FAILED)
})

test('L2: the floor is the cursor as the send starts, not as it times out (the stream moves it at once)', async () => {
  const h = landingChat()
  h.duringNextSend(() => {
    h.streamSees(MAIN_CHAT, CURSOR + 1, { text: 'The notes are ready.' })
    h.setCursor(MAIN_CHAT, CURSOR + 1)
  })
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })), VOICE_PROBABLY_DELIVERED)
})

test('L3: a reply whose backslashes were protected matches the stored row, which holds the protected words', async () => {
  const h = landingChat()
  const text = 'Saved as C:\\notes\\_draft.txt, ready.'
  const stored = protectBackslashesForMarkdown(text)
  assert.notEqual(stored, text, 'the fixture has a backslash the protect doubles')
  h.duringNextSend(() => h.streamSees(MAIN_CHAT, CURSOR + 1, { text: stored }))
  assert.equal(textOf(await h.reply(MAIN_CHAT, text, { voice: true })), VOICE_PROBABLY_DELIVERED)
})

test('L4: a row seen before the send started and read again during it is still not the landing', async () => {
  const h = landingChat()
  h.streamSees(MAIN_CHAT, CURSOR + 1, { text: 'The notes are ready.' })
  h.advance(1_000)
  h.duringNextSend(() => h.pollSees(MAIN_CHAT, [{ id: CURSOR + 1, text: 'The notes are ready.' }], CURSOR))
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })), FAILED)
})

test('L5: another agent row landing after the reply does not push the reply out', async () => {
  const h = landingChat()
  h.duringNextSend(() => {
    h.streamSees(MAIN_CHAT, CURSOR + 1, { text: 'The notes are ready.' })
    h.streamSees(MAIN_CHAT, CURSOR + 2, { text: 'Scheduled check: all systems normal.' })
  })
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })), VOICE_PROBABLY_DELIVERED)
})

test('L6: a first poll read (cursor 0) is history: its rows never land', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.recordInbound(MAIN_CHAT, INBOUND)
  h.duringNextSend(() => h.pollSees(MAIN_CHAT, [{ id: CURSOR + 1 }], 0))
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })), FAILED)
})

test('L7: stored words with a trailing newline still match', async () => {
  const h = landingChat()
  h.duringNextSend(() => h.streamSees(MAIN_CHAT, CURSOR + 1, { text: 'The notes are ready.\n' }))
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })), VOICE_PROBABLY_DELIVERED)
})

test('L8: sent words with spaces around them still match the trimmed row', async () => {
  const h = landingChat()
  h.duringNextSend(() => h.streamSees(MAIN_CHAT, CURSOR + 1, { text: 'The notes are ready.' }))
  assert.equal(textOf(await h.reply(MAIN_CHAT, '  The notes are ready.  ', { voice: true })), VOICE_PROBABLY_DELIVERED)
})

test('L9: a poll row with other words is not this reply', async () => {
  const h = landingChat()
  h.duringNextSend(() => h.pollSees(MAIN_CHAT, [{ id: CURSOR + 1, text: 'Scheduled check: all systems normal.' }], CURSOR))
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })), FAILED)
})

test('L10: with the cursor at 0, an older wordless row mid send is not the landing: the reminder still comes', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.recordInbound(MAIN_CHAT, INBOUND)
  h.advance(240_000)
  h.sweep()
  await settle()
  assert.equal(h.reminders.length, 1, 'the first reminder fired')
  // The floor is the message being answered at least, not the empty cursor.
  h.duringNextSend(() => h.streamSees(MAIN_CHAT, OLD_ROW))
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  h.advance(240_000)
  h.sweep()
  await settle()
  assert.equal(h.reminders.length, 2, 'the lost reply is reminded again')
  assert.equal(textOf(result), VOICE_TIMEOUT)
})

test('L11: a cursor above 0 but below the message answered (a live message before its read): an older wordless row is still no landing', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.setCursor(MAIN_CHAT, OLD_ROW - 50)
  h.recordInbound(MAIN_CHAT, INBOUND)
  h.advance(240_000)
  h.sweep()
  await settle()
  assert.equal(h.reminders.length, 1, 'the first reminder fired')
  h.duringNextSend(() => h.streamSees(MAIN_CHAT, OLD_ROW))
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  h.advance(240_000)
  h.sweep()
  await settle()
  assert.equal(h.reminders.length, 2, 'the lost reply is reminded again')
  assert.equal(textOf(result), VOICE_TIMEOUT)
})

test('L12: the reply landing at the first id after the message answered counts', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.setCursor(MAIN_CHAT, OLD_ROW)
  h.recordInbound(MAIN_CHAT, INBOUND)
  h.duringNextSend(() => h.streamSees(MAIN_CHAT, INBOUND + 1, { text: 'The notes are ready.' }))
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })), VOICE_PROBABLY_DELIVERED)
})

test('L13: after an "On it" text cleared the tracker, a stalled voice note seen landing is probably delivered, one copy', async () => {
  const h = landingChat()
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'On it, one minute.')), 'Sent (message_id: 9002) Delivered to the main chat 33001.')
  assert.equal(h.pendingInbounds.has(MAIN_CHAT), false, 'nothing tracks the chat at send start')
  h.duringNextSend(() => h.streamSees(MAIN_CHAT, CURSOR + 3, { text: 'The notes are ready.' }))
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })), VOICE_PROBABLY_DELIVERED)
  assert.equal(h.sent.length, 2, 'the text, then one voice send')
})

test('L14: a newer owner message mid send, after the reply landed, does not hide the landing', async () => {
  const h = landingChat()
  h.duringNextSend(() => {
    h.streamSees(MAIN_CHAT, CURSOR + 1, { text: 'The notes are ready.' })
    h.recordInbound(MAIN_CHAT, CURSOR + 5)
  })
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })), VOICE_PROBABLY_DELIVERED)
  assert.equal(h.pendingInbounds.get(MAIN_CHAT)?.messageId, CURSOR + 5, 'the newer message keeps its own tracker')
})

test('L15: ids compare as numbers: a landing at 10000 is above a cursor of 9999', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.setCursor(MAIN_CHAT, 9_999)
  h.recordInbound(MAIN_CHAT, 9_990)
  h.duringNextSend(() => h.streamSees(MAIN_CHAT, 10_000, { text: 'The notes are ready.' }))
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })), VOICE_PROBABLY_DELIVERED)
})

test('L16: a reply seen landing after the timeout, inside the 4 minutes, ends the re-armed reminder', async () => {
  const h = landingChat()
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })), VOICE_TIMEOUT)
  h.advance(100_000)
  h.streamSees(MAIN_CHAT, CURSOR + 1, { text: 'The notes are ready.' })
  assert.equal(h.pendingInbounds.has(MAIN_CHAT), false, 'the late landing answers the message')
  for (let i = 0; i < 4; i++) {
    h.advance(240_000)
    h.sweep()
  }
  await settle()
  assert.deepEqual(h.reminders, [], 'no reminder for a reply that arrived')
})

test('L17: the same late landing seen by the poll ends the re-armed reminder too, one copy', async () => {
  const h = landingChat()
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })), VOICE_TIMEOUT)
  h.advance(100_000)
  // The stream is down: one poll read returns the stored reply, above the cursor.
  h.pollSees(MAIN_CHAT, [{ id: CURSOR + 1, text: 'The notes are ready.' }], CURSOR)
  assert.equal(h.pendingInbounds.has(MAIN_CHAT), false, 'the late landing answers the message')
  for (let i = 0; i < 4; i++) {
    h.advance(240_000)
    h.sweep()
  }
  await settle()
  assert.deepEqual(h.reminders, [], 'no reminder for a reply that arrived')
  assert.equal(h.sent.length, 1, 'one copy')
})

test('the real deaf branch reads the re-armed clock: no liveness probe until two windows after the re-arm', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut, deaf: true })
  h.recordInbound(MAIN_CHAT, 501)
  // The session answers at 230 s and the voice send times out: re-armed then.
  h.advance(230_000)
  h.toolCall()
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })), VOICE_TIMEOUT)
  h.advance(240_000)
  h.sweep()
  await settle()
  assert.equal(h.reminders.length, 1, 'the reminder 4 minutes after the timeout')
  // 600 s after the message, 370 s after the re-arm: one window unacted, not two.
  h.advance(130_000)
  h.sweep()
  await settle()
  assert.equal(h.probes, 0, 'no probe a window after the re-armed reminder')
  h.advance(110_000)
  h.sweep()
  await settle()
  assert.equal(h.probes, 1, 'the probe two windows after the re-arm')
})

test('the stream and the poll run their reply boundary through the helpers these tests drive', () => {
  const stream = SERVER.match(/\} else if \(decision\.reason === 'assistant_authored'\) \{\n((?: *\/\/.*\n)*) *(.*)\n/)
  assert.ok(stream, 'the stream branch exists')
  assert.equal(stream[2].trim(), 'streamAssistantBoundary(chatId, cls, view)')
  assert.ok(
    SERVER.includes("    pollAssistantBoundary(chatId, ordered, (m) => pollStoredSenderOf(m) === 'assistant', lastSeen)\n"),
    'the poll runs the helper over every row it read',
  )
})

test('a re-armed reminder keeps the arrival time and says no reply is confirmed', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut })
  h.recordInbound(MAIN_CHAT, 501)
  h.advance(240_000)
  h.sweep()
  await settle()
  assert.match(h.reminderTexts[0], /arrived 240s ago and no reply has been sent yet\. /)

  h.advance(60_000)
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })), VOICE_TIMEOUT)
  assert.equal(h.pendingInbounds.get(MAIN_CHAT)?.ts, START, 'the arrival time is kept')
  h.advance(240_000)
  h.sweep()
  await settle()
  assert.equal(h.reminderTexts.length, 2)
  assert.match(h.reminderTexts[1], /arrived 540s ago and no reply is confirmed yet: a reply sent for it timed out\. /)
  assert.doesNotMatch(h.reminderTexts[1], /no reply has been sent yet/)
})

test('the real deaf branch: a re-arm never asks the liveness question a second time for the same message', async () => {
  const h = harness({ declared: UNDECLARED, sendError: voiceTimesOut, deaf: true })
  h.recordInbound(MAIN_CHAT, 501)
  h.advance(240_000)
  h.sweep()
  await settle()
  assert.equal(h.reminders.length, 1, 'the first reminder')
  h.advance(240_000)
  h.sweep()
  await settle()
  assert.equal(h.probes, 1, 'the reminder went unacted for a window: one liveness probe')

  // The session wakes, answers with a voice note, and the send times out.
  h.advance(10_000)
  h.toolCall()
  assert.equal(textOf(await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })), VOICE_TIMEOUT)
  h.advance(240_000)
  h.sweep()
  await settle()
  assert.equal(h.reminders.length, 2, 'the re-armed reminder')
  for (let i = 0; i < 4; i++) {
    h.advance(240_000)
    h.sweep()
  }
  await settle()
  assert.equal(h.probes, 1, 'this message was already probed once')
  assert.equal(h.reminders.length, 2)
})

test('P1: a voice reply the backend answers with HTTP 500 reads as a failure, not a timeout', async () => {
  const backend = await startBackend('error500')
  const h = harness({ declared: UNDECLARED, backend: backend.url })
  h.recordInbound(MAIN_CHAT, 501)
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(result.isError, true)
  assert.match(textOf(result), /^Failed to send: POST 500: /)
  assert.doesNotMatch(textOf(result), /timed out|may have been delivered/)
  assert.equal(backend.received.length, 1)
  assert.ok(h.pendingInbounds.has(MAIN_CHAT), 'the reminder stays armed')
})

test('a timeout after a voice POST that landed reads as the ordinary failure (the flag resets)', async () => {
  // The send landed; the chat refresh that follows for an unknown chat then
  // timed out. That is not a voice send timeout.
  const discoverError = new FetchTimeoutError('GET chats', 30_000)
  const h = harness({ declared: UNDECLARED, discoverError })
  const result = await h.reply('33099', 'The notes are ready.', { voice: true })
  assert.equal(h.sent.length, 1)
  assert.equal(textOf(result), `Failed to send: ${discoverError.message}`)
})

test('a voice send timeout keeps the reminder for a newer inbound', async () => {
  const sendError = new FetchTimeoutError('POST send-message', 30_000)
  const h = harness({ declared: UNDECLARED, sendError })
  h.pendingInbounds.set(MAIN_CHAT, { messageId: 1 })
  const reply = h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(h.sent.length, 1, 'the send is in flight')
  const newer = { messageId: 2 }
  h.pendingInbounds.set(MAIN_CHAT, newer)
  // The newer message owes its own reply and keeps its own clock.
  assert.equal(textOf(await reply), VOICE_TIMEOUT)
  assert.equal(h.pendingInbounds.get(MAIN_CHAT), newer)
  assert.deepEqual(newer, { messageId: 2 })
})

test('ordinary send and voice file upload timeouts keep the existing error', async () => {
  const sendError = new FetchTimeoutError('POST send-message', 30_000)
  const ordinary = harness({ declared: UNDECLARED, sendError })
  const text = 'The notes are ready.'
  ordinary.pendingInbounds.set(MAIN_CHAT, { messageId: 1 })
  assert.equal(textOf(await ordinary.reply(MAIN_CHAT, text)), `Failed to send: ${sendError.message}`)
  assert.ok(ordinary.pendingInbounds.has(MAIN_CHAT))

  const fileError = new FetchTimeoutError('PUT file', 30_000)
  const upload = harness({ declared: UNDECLARED, fileError })
  const result = await upload.reply(MAIN_CHAT, text, { voice: true, files: [{ path: 'notes.txt' }] })
  assert.equal(textOf(result), `Failed to send: ${fileError.message}`)
  assert.equal(upload.sent.length, 0)
})

test('a reply with a file and buttons still sends them with ordinary rendering', async () => {
  const h = harness({ declared: UNDECLARED })
  const result = await h.reply('33001', 'Review the notes?', {
    files: [{ path: 'notes.txt' }],
    buttons: [{ label: 'Review', value: 'review' }, { label: 'Later', value: 'later' }],
  })
  assert.ok(!result.isError, textOf(result))
  assert.equal(h.sent.length, 1)
  const body = JSON.parse(h.sent[0])
  assert.ok(!Object.hasOwn(body, 'voice'))
  assert.equal(body.hasAttachment, true)
  assert.deepEqual(body.files, [TEST_FILE])
  assert.deepEqual(body.options, [
    { text: 'Review', callbackData: 'u:review' },
    { text: 'Later', callbackData: 'u:later' },
  ])
  assert.equal(body.renderMode, 'inline')
})

test('an undeclared daemon never gets the line', async () => {
  const h = harness({ declared: UNDECLARED })
  for (const text of [EMAIL_DRAFT, TABLE, EMAIL_DRAFT]) {
    assert.equal(textOf(await h.reply('33001', text)), 'Sent (message_id: 9002) Delivered to the main chat 33001.')
    h.advance(31 * MINUTE)
  }
  assert.equal(h.sent.length, 3)
})

test('the sent message body is byte identical with or without the nudge', async () => {
  const nudged = harness({ declared: DECLARED })
  const plain = harness({ declared: UNDECLARED })

  const withLine = textOf(await nudged.reply('33001', EMAIL_DRAFT))
  const withoutLine = textOf(await plain.reply('33001', EMAIL_DRAFT))
  assert.ok(withLine.includes(LINE_START), 'the declared daemon was nudged')
  assert.ok(!withoutLine.includes(LINE_START), 'the undeclared daemon was not')

  assert.equal(nudged.sent.length, 1)
  assert.equal(plain.sent.length, 1)
  assert.equal(nudged.sent[0], plain.sent[0], 'the same bytes went to send-message')
  assert.equal(JSON.parse(nudged.sent[0]).text, EMAIL_DRAFT, 'the message is the agent text, untouched')
  assert.ok(!nudged.sent[0].includes(LINE_START), 'the line never reaches the message')

  // The throttled second send is the same bytes as the nudged first one too.
  await nudged.reply('33001', EMAIL_DRAFT)
  assert.equal(nudged.sent[1], nudged.sent[0])
})

test('a failed send is not nudged and reads as before', async () => {
  const h = harness({ declared: DECLARED, sendError: new Error('HTTP 500: Internal server error') })
  const result = await h.reply('33001', TABLE)
  assert.equal(result.isError, true)
  assert.equal(textOf(result), 'Failed to send: HTTP 500: Internal server error')
})

test('a reply into a peer side thread is never nudged (the reader is an agent)', async () => {
  const h = harness({ declared: DECLARED, peerChats: ['33017'] })
  assert.equal(textOf(await h.reply('33017', TABLE)), 'Sent (message_id: 9002) Delivered to the side thread 33017.')
  // And the side thread spent nothing: the owner's chat is still nudged.
  assert.ok(textOf(await h.reply('33001', TABLE)).includes(LINE_START))
})

test('an error deciding the nudge is swallowed and logged, the send result stands', async () => {
  const h = harness({
    declared: () => {
      throw new Error('declared list unreadable')
    },
  })
  assert.equal(textOf(await h.reply('33001', TABLE)), 'Sent (message_id: 9002) Delivered to the main chat 33001.')
  assert.equal(h.sent.length, 1)
  assert.ok(h.logs.some((line) => /declared list unreadable/.test(line)), h.logs.join('\n'))
})

test('a side thread this agent opened with send_to_peer is not nudged before the peer answers', async () => {
  const h = harness({ declared: DECLARED })
  const opened = await h.sendToPeer('33017', 77)
  assert.ok(!opened.isError, textOf(opened))
  // The peer has not answered yet: no inbound has named the conversation.
  assert.equal(textOf(await h.reply('33017', TABLE)), 'Sent (message_id: 9002) Delivered to the side thread 33017.')
  // And the side thread spent nothing: the owner's chat is still nudged.
  assert.ok(textOf(await h.reply('33001', TABLE)).includes(LINE_START))
})

test('send_to_peer into a closed side thread: a new conversation lifts the closed guard, the same one keeps it', async () => {
  // Recording the conversation at send time must not hide a reopen from the
  // inbound handlers, which lift the guard only for a conversation id the
  // chat did not already hold.
  const reopened = harness({ declared: DECLARED, peerChats: ['33017'], closedChats: ['33017'] })
  await reopened.sendToPeer('33017', 77)
  assert.equal(reopened.closedPeerChats.has('33017'), false, 'conversation 77 is a new one, the thread is live again')

  const same = harness({ declared: DECLARED, peerChats: ['33017'], closedChats: ['33017'] })
  await same.sendToPeer('33017', 76)
  assert.equal(same.closedPeerChats.has('33017'), true, 'the closed conversation 76 stays closed')
})
