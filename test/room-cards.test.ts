/**
 * An agent's card in a group or a channel, RUN against a stand in server that
 * counts the posts.
 *
 * The server refuses an agent's row in a group or a channel on POST /messages
 * (400, code `group_route_required`) and takes the same body on
 * POST /send-message. show_component and show_health_tracker only knew the
 * first route, so a card there failed and the agent wrote plain text instead.
 *
 * server.ts cannot be imported without booting a daemon, so the two tool cases
 * and the functions under them are lifted out of it and run with the daemon's
 * own HTTP client, as test/peer-403-loop.test.ts does. A name the lifted code
 * reads and this file does not hand it is an error, never a silent stub.
 *
 * Run with: npx tsx --test test/room-cards.test.ts
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import ts from 'typescript'

import { authHeaders } from '../lib/agent-credentials.ts'
import { boundedFetch } from '../lib/bounded-fetch.ts'
import { errorBodyText } from '../lib/error-body.ts'
import * as healthLog from '../lib/health-log.ts'
import * as callerHeader from '../lib/messages-caller-header.ts'
import * as peerRefusal from '../lib/peer-refusal.ts'
import * as renderables from '../lib/renderables.ts'

const SERVER = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

const GROUP = '70'
const MAIN = '20'
const SIDE_THREAD = '80'
const MEETING = '90'
const ROW_ID = 9002

const GROUP_WORDS = 'Agent messages into a group must use /send-message'
const SIDE_THREAD_WORDS = 'A2A messages must use /send-message'
const MEETING_WORDS = 'Caller assistant is not an active participant of this meeting.'

// ── the stand in server ─────────────────────────────────────────────────────

type Answer = { status: number; body: unknown } | 'never'
interface Post {
  route: string
  body: Record<string, unknown>
}
interface StandIn {
  url: string
  posts: Post[]
  routes(): string[]
  answers: { messages: Answer; 'send-message': Answer }
}

const OK_MESSAGES: Answer = { status: 201, body: { id: 9001, sender: 'assistant' } }
const OK_SEND: Answer = { status: 201, body: { message: { id: ROW_ID, sender: 'assistant' } } }

function refusal(status: number, message: string, code?: string): Answer {
  return { status, body: { statusCode: status, message, path: '/api/v1/messages', ...(code ? { code } : {}) } }
}

const servers: Server[] = []
after(async () => {
  await Promise.all(
    servers.map((server) => {
      server.closeAllConnections()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    }),
  )
})

async function standIn(answers: Partial<StandIn['answers']> = {}): Promise<StandIn> {
  const posts: Post[] = []
  const backend: StandIn = {
    url: '',
    posts,
    routes: () => posts.map((post) => post.route),
    answers: { messages: OK_MESSAGES, 'send-message': OK_SEND, ...answers },
  }
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const route = (req.url ?? '').replace('/api/v1/', '') as keyof StandIn['answers']
      posts.push({ route, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
      const answer = backend.answers[route]
      if (answer === 'never') return
      res.writeHead(answer.status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(answer.body))
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  backend.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`
  return backend
}

// ── the two tools, lifted out of server.ts ──────────────────────────────────

function lift(header: string): string {
  const start = SERVER.indexOf(`\n${header}`)
  assert.ok(start >= 0, `${header} exists in server.ts`)
  const end = SERVER.indexOf('\n}\n', start)
  assert.ok(end > start, `${header} ends on a bare closing brace`)
  return SERVER.slice(start + 1, end + 3)
}

/** The two card cases of the tool switch, wrapped in a function of their own. */
function liftCardCases(): string {
  const start = SERVER.indexOf("\n    case 'show_health_tracker': {")
  const end = SERVER.indexOf("\n    case 'email_draft':", start)
  assert.ok(start > 0 && end > start, 'the two card cases exist')
  return `async function cardTool(name, rawArgs) {\n  switch (name) {\n${SERVER.slice(start + 1, end)}\n  }\n}\n`
}

interface Result {
  content: Array<{ text: string }>
  isError?: boolean
}
interface Rig {
  card(chatId: string): Promise<Result>
  health(chatId: string): Promise<Result>
  healthAsComponent(chatId: string): Promise<Result>
  groupChatIds: Set<string>
  boundIds: unknown[]
  ownIds: unknown[]
}

const MANIFEST = {
  renderables: [
    ...renderables.BUNDLED_RENDERABLES_FALLBACK.renderables,
    { kind: 'mission_progress', category: 'missions', payloadSchema: { type: 'object', properties: { title: { type: 'string' } } } },
  ],
}

function rig(backend: StandIn, known: { groups?: string[]; meetings?: string[] } = {}): Rig {
  const source = [
    lift('class HttpError extends Error {'),
    lift('function bgosCall<T>('),
    lift('async function bgosPost('),
    lift('function createdMessageId('),
    lift('function refuseA2aToolPost('),
    lift('async function handleShowComponent('),
    ...[...SERVER.matchAll(/^const \w+ = createRefusedChats\([^\n]*\)$/gm)].map((m) => m[0]),
    liftCardCases(),
  ].join('\n')
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText

  const groupChatIds = new Set(known.groups ?? [])
  const boundIds: unknown[] = []
  const ownIds: unknown[] = []
  const names: Record<string, unknown> = {
    ...renderables,
    ...peerRefusal,
    ...healthLog,
    ...callerHeader,
    boundedFetch,
    authHeaders,
    noteAuthOutcome: () => undefined,
    isBackendUrl: () => false,
    noteBackendReach: () => undefined,
    errorBodyText,
    log: () => undefined,
    API_BASE: backend.url,
    AUTH: { mode: 'pairing', pairingToken: 'pair_test0000' },
    HTTP_TIMEOUT_MS: 400,
    ASSISTANT_ID: '5',
    groupChatIds,
    meetingChatIds: new Set(known.meetings ?? []),
    peerConvByChat: new Map<string, string>(),
    closedPeerChats: new Set<string>(),
    ownMessages: { noteCreate: (_path: string, answer: unknown) => ownIds.push(answer) },
    sessionBinder: { recordReplyMessageId: (id: unknown) => boundIds.push(id) },
    resolveAuthorizedChat: (id: string) => ({ ok: true, chatId: id }),
    bgosGetCachedOn304: async () => MANIFEST,
  }
  const scope = new Proxy(names, {
    has: (target, key) => typeof key === 'string' && (key in target || !(key in globalThis)),
    get: (target, key) => {
      if (typeof key === 'symbol') return undefined
      if (key in target) return target[key]
      throw new ReferenceError(`the lifted code reads ${key}, which this test does not hand it`)
    },
  })
  // eslint-disable-next-line no-new-func
  const tool = new Function('scope', `with (scope) {\n${js}\nreturn cardTool\n}`)(scope) as (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<Result>
  return {
    card: (chatId) =>
      tool('show_component', { kind: 'mission_progress', chat_id: chatId, payload: { title: 'Launch' } }),
    health: (chatId) => tool('show_health_tracker', { chat_id: chatId, note: 'On pace' }),
    healthAsComponent: (chatId) =>
      tool('show_component', { kind: 'health_tracker_card', chat_id: chatId, payload: { note: 'On pace' } }),
    groupChatIds,
    boundIds,
    ownIds,
  }
}

const textOf = (result: Result): string => result.content[0]?.text ?? ''

/** What the card looks like on the wire, whichever route carries it. */
const CARD_BODY = {
  chatId: Number(GROUP),
  assistantId: 5,
  sender: 'assistant',
  text: 'Mission progress',
  messageType: 'event',
  eventMeta: {
    source: 'agent',
    title: 'Mission progress',
    payload: { kind: 'mission_progress', title: 'Launch' },
  },
}

// ── 1. a chat known as a group ──────────────────────────────────────────────

test('1: a card in a known group is posted once, to send-message, with the body messages would get', async () => {
  const backend = await standIn()
  const result = await rig(backend, { groups: [GROUP] }).card(GROUP)
  assert.notEqual(result.isError, true, textOf(result))
  assert.deepEqual(backend.posts, [{ route: 'send-message', body: CARD_BODY }])
})

test('1: a card in the owner\'s own chat still goes to messages, once', async () => {
  const backend = await standIn()
  const result = await rig(backend, { groups: [GROUP] }).card(MAIN)
  assert.match(textOf(result), /^Component sent: /)
  assert.deepEqual(backend.posts, [{ route: 'messages', body: { ...CARD_BODY, chatId: Number(MAIN) } }])
})

// ── 2. a group this agent did not know yet ──────────────────────────────────

for (const [name, answer] of [
  ['the server\'s words alone', refusal(400, GROUP_WORDS)],
  ['the lower case code', refusal(400, 'Another wording.', 'group_route_required')],
  ['the upper case code', refusal(400, 'Another wording.', 'GROUP_ROUTE_REQUIRED')],
] as const) {
  test(`2: refused by ${name}, the same body goes once to send-message and the chat is remembered`, async () => {
    const backend = await standIn({ messages: answer })
    const r = rig(backend)
    const first = await r.card(GROUP)
    assert.notEqual(first.isError, true, textOf(first))
    assert.deepEqual(backend.posts, [
      { route: 'messages', body: CARD_BODY },
      { route: 'send-message', body: CARD_BODY },
    ])
    assert.equal(r.groupChatIds.has(GROUP), true, 'remembered as a group')
    await r.card(GROUP)
    assert.deepEqual(backend.routes(), ['messages', 'send-message', 'send-message'], 'the next card asks messages no more')
  })
}

test('2: send-message refusing too ends it, there is no third try', async () => {
  const backend = await standIn({
    messages: refusal(400, GROUP_WORDS, 'group_route_required'),
    'send-message': refusal(400, GROUP_WORDS, 'group_route_required'),
  })
  const result = await rig(backend).card(GROUP)
  assert.equal(result.isError, true)
  assert.match(textOf(result), /^Failed to send the component card: POST 400: /)
  assert.deepEqual(backend.routes(), ['messages', 'send-message'])
})

test('2: a timeout is not a refusal, so nothing is sent again', async () => {
  const slowMessages = await standIn({ messages: 'never' })
  const unknown = rig(slowMessages)
  assert.equal((await unknown.card(GROUP)).isError, true)
  assert.deepEqual(slowMessages.routes(), ['messages'])
  assert.equal(unknown.groupChatIds.has(GROUP), false, 'silence says nothing about the chat')

  const slowSend = await standIn({ 'send-message': 'never' })
  assert.equal((await rig(slowSend, { groups: [GROUP] }).card(GROUP)).isError, true)
  assert.deepEqual(slowSend.routes(), ['send-message'])
})

test('2: any other failure of messages is not sent again', async () => {
  for (const answer of [refusal(400, 'chatId is required'), refusal(403, GROUP_WORDS), refusal(500, GROUP_WORDS)]) {
    const backend = await standIn({ messages: answer })
    assert.equal((await rig(backend).card(GROUP)).isError, true)
    assert.deepEqual(backend.routes(), ['messages'])
  }
})

// ── 3. the id of the stored row ─────────────────────────────────────────────

test('3: the id is read from { message: row }, told to the agent and bound as a reply\'s is', async () => {
  const backend = await standIn()
  const r = rig(backend, { groups: [GROUP] })
  const result = await r.card(GROUP)
  assert.match(textOf(result), new RegExp(`^Sent \\(message_id: ${ROW_ID}\\) Delivered to the group chat ${GROUP}\\. `))
  assert.deepEqual(r.boundIds, [String(ROW_ID)])
  assert.equal(r.ownIds.length, 1, 'noted for edit_message once')
})

test('3: an answer without a stored row is told as unconfirmed, and not sent again', async () => {
  const backend = await standIn({ 'send-message': { status: 201, body: { message: null } } })
  const r = rig(backend, { groups: [GROUP] })
  const result = await r.card(GROUP)
  assert.equal(result.isError, true)
  assert.match(textOf(result), /^Delivery unconfirmed: /)
  assert.deepEqual(r.boundIds, [])
  assert.deepEqual(backend.routes(), ['send-message'])
})

// ── 4. a peer side thread and a meeting keep what they had ──────────────────

test('4: a peer side thread keeps its refusal: one post, never send-message, then answered without a post', async () => {
  const backend = await standIn({ messages: refusal(400, SIDE_THREAD_WORDS, 'a2a_wrong_route') })
  const r = rig(backend)
  const expected = peerRefusal.a2aRouteRequiredResult(SIDE_THREAD, 'this card')
  assert.deepEqual(await r.card(SIDE_THREAD), expected)
  assert.deepEqual(await r.card(SIDE_THREAD), expected)
  assert.deepEqual(backend.routes(), ['messages'])
  assert.equal(r.groupChatIds.has(SIDE_THREAD), false)
})

test('4: a meeting keeps the server\'s refusal: one post to messages, never send-message', async () => {
  const backend = await standIn({ messages: refusal(403, MEETING_WORDS) })
  const r = rig(backend, { meetings: [MEETING] })
  const result = await r.card(MEETING)
  assert.equal(result.isError, true)
  assert.match(textOf(result), /^Failed to send the component card: POST 403: /)
  assert.deepEqual(backend.routes(), ['messages'])
  assert.equal(r.groupChatIds.has(MEETING), false)
})

// ── 5. the owner's own health data ──────────────────────────────────────────

test('5: the health tracker is refused in a known group, by either tool, and nothing is posted', async () => {
  const backend = await standIn()
  const r = rig(backend, { groups: [GROUP] })
  for (const result of [await r.health(GROUP), await r.healthAsComponent(GROUP)]) {
    assert.equal(result.isError, true)
    assert.equal(
      textOf(result),
      'Error: The health tracker shows your owner\'s own health data, so it is not posted in a group or a channel; show it in your owner\'s own chat.',
    )
  }
  assert.deepEqual(backend.routes(), [])
})

test('5: a group learned from the refusal does not get the health tracker either', async () => {
  const backend = await standIn({ messages: refusal(400, GROUP_WORDS, 'group_route_required') })
  const r = rig(backend)
  const result = await r.health(GROUP)
  assert.equal(result.isError, true)
  assert.match(textOf(result), /not posted in a group or a channel/)
  assert.deepEqual(backend.routes(), ['messages'], 'refused there, so nobody read it, and not sent on')
  assert.equal(r.groupChatIds.has(GROUP), true)
  await r.health(GROUP)
  assert.deepEqual(backend.routes(), ['messages'])
})

test('5: the health tracker still reaches the owner\'s own chat', async () => {
  const backend = await standIn()
  const result = await rig(backend, { groups: [GROUP] }).health(MAIN)
  assert.match(textOf(result), /^Tracker card sent; /)
  assert.deepEqual(backend.routes(), ['messages'])
})

// ── 6. what the tools and the changelog say ─────────────────────────────────

/** One tool's declaration, its quoted pieces joined into the text an agent reads. */
function toolText(name: string): string {
  const start = SERVER.indexOf(`\n      name: '${name}',`)
  const end = SERVER.indexOf('\n      inputSchema:', start)
  assert.ok(start > 0 && end > start, `${name} is declared`)
  return SERVER.slice(start, end).replace(/["'] \+\n\s+["']/g, '')
}

test('6: both tool texts and the changelog say it', () => {
  assert.match(toolText('show_component'), /A card also works in a group or a channel you sit in, except the health tracker\./)
  assert.match(toolText('show_health_tracker'), /It is refused in a group or a channel, because it shows the owner\\?'s own health data\./)
  const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  assert.match(changelog, /card[^\n]*group[^\n]*channel[^\n]*health tracker/)
})
