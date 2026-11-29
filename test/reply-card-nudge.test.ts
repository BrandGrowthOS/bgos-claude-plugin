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
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { FetchTimeoutError, isFetchTimeoutError } from '../lib/bounded-fetch.ts'
import { collidesWithReserved, escapeAgentButtonValue, getFileCategory, normalizeButtonStyle } from '../lib/message-text.ts'
import * as peerClosedReply from '../lib/peer-closed-reply.ts'

// Absent on code without the nudge, which is exactly what the red run needs.
const shapes: Record<string, unknown> = await import('../lib/reply-card-shape.ts').catch(() => ({}))

const SERVER = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

const START = Date.UTC(2026, 9, 25, 9, 0, 0)
const MINUTE = 60_000
const LINE_START = 'This reply would read better as a card'
const MAIN_CHAT = '33001'
const VOICE_REQUESTED = 'Voice note requested'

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
  return `async function replyTool(rawArgs) {\n  switch ('reply') {\n${SERVER.slice(start + 1, end)}\n  }\n}\n`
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
  pendingInbounds: Map<string, { messageId: number }>
  advance(ms: number): void
  /** Exact bytes of every send-message body, in order. */
  sent: string[]
  logs: string[]
}

function harness(opts: {
  declared: () => readonly string[]
  sendError?: Error
  fileError?: Error
  peerChats?: string[]
  closedChats?: string[]
}): Harness {
  const source = [
    liftIfPresent('function rememberPeerConvChat('),
    liftIfPresent('function notePeerConversationOpened('),
    liftReplyCase(),
    liftSendToPeerCase(),
  ].join('\n')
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
  const closedPeerChats = new Set<string>(opts.closedChats ?? [])
  const pendingInbounds = new Map<string, { messageId: number }>()
  const peerConvByChat = new Map((opts.peerChats ?? []).map((c) => [c, '76']))
  let peerSendResult: unknown = null
  const recorder: unknown = new Proxy(function () {}, {
    get: (_t, key) => (key === Symbol.toPrimitive ? () => '' : recorder),
    apply: () => undefined,
  })
  const Nudges = shapes.ReplyCardNudges as (new (o: { now: () => number }) => unknown) | undefined
  const known: Record<string, unknown> = {
    ...shapes,
    ...peerClosedReply,
    Date: FakeDate,
    log: (line: string) => logs.push(line),
    ASSISTANT_ID: '947',
    resolveAuthorizedChat: (id: string) => ({ ok: true, chatId: id, sessionHandle: undefined }),
    peerReplyRefusedChats: new Set<string>(),
    pendingInbounds,
    clearInbound: (chatId: string) => pendingInbounds.delete(chatId),
    meetingIdByChatId: new Map<string, number>(),
    peerConvByChat,
    peerSideThreadChats: new Set<string>(),
    mainChatIds: [MAIN_CHAT],
    groupChatIds: new Set<string>(),
    meetingChatIds: new Set<string>(),
    peerConvChats: new Map((opts.peerChats ?? []).map((c) => ['76', c])),
    closedPeerChats,
    bgosPeerPost: async () => peerSendResult,
    protectBackslashesForMarkdown: (text: string) => text,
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
    bgosPost: async (path: string, body: unknown) => {
      assert.equal(path, 'send-message')
      sent.push(JSON.stringify(body))
      if (opts.sendError) throw opts.sendError
      const chatId = String((body as { chatId: unknown }).chatId)
      return {
        message: { id: 9002 },
        ...(peerConvByChat.has(chatId) ? { peerDelivery: { state: 'forwarded' } } : {}),
      }
    },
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
  const factory = new Function('scope', `with (scope) {\n${js}\nreturn { replyTool, sendToPeerTool }\n}`)
  const lifted = factory(scope) as {
    replyTool(args: Record<string, unknown>): Promise<ToolResult>
    sendToPeerTool(args: Record<string, unknown>): Promise<ToolResult>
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
      'Replies with files or in a group, meeting or channel arrive as text.',
      'If speech fails, the same reply arrives as text. Send it only once.',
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

test('the tool result and send log say a voice note was requested for that reply', async () => {
  const h = harness({ declared: UNDECLARED })
  const text = 'The notes are ready.'
  const result = await h.reply(MAIN_CHAT, text, { voice: true })
  assert.ok(textOf(result).includes(VOICE_REQUESTED))
  const ordinary = await h.reply(MAIN_CHAT, text)
  assert.ok(!textOf(ordinary).includes(VOICE_REQUESTED))
  const sendLogs = h.logs.filter((line) => line.startsWith('reply sent to chat '))
  assert.equal(sendLogs.length, 2)
  assert.ok(sendLogs[0].includes(VOICE_REQUESTED))
  assert.ok(!sendLogs[1].includes(VOICE_REQUESTED))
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

test('a voice send timeout warns against a resend and clears its overdue reminder', async () => {
  const sendError = new FetchTimeoutError('POST send-message', 30_000)
  const h = harness({ declared: UNDECLARED, sendError })
  h.pendingInbounds.set(MAIN_CHAT, { messageId: 1 })
  const result = await h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(result.isError, true)
  assert.match(textOf(result), /timed out.*may have been delivered.*Do not send it again\./)
  assert.equal(h.sent.length, 1)
  assert.equal(h.pendingInbounds.has(MAIN_CHAT), false)
})

test('a voice send timeout keeps the reminder for a newer inbound', async () => {
  const sendError = new FetchTimeoutError('POST send-message', 30_000)
  const h = harness({ declared: UNDECLARED, sendError })
  h.pendingInbounds.set(MAIN_CHAT, { messageId: 1 })
  const reply = h.reply(MAIN_CHAT, 'The notes are ready.', { voice: true })
  assert.equal(h.sent.length, 1, 'the send is in flight')
  const newer = { messageId: 2 }
  h.pendingInbounds.set(MAIN_CHAT, newer)
  await reply
  assert.equal(h.pendingInbounds.get(MAIN_CHAT), newer)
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
