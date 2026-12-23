/**
 * THE MODEL SERVER IS OFF (BGOS board row 47c4edd9).
 *
 * An agent whose model server was not running failed 38 turns in a row and nobody was told: the transcript said
 * "Connection refused ... (ECONNREFUSED)" each time, no Stop hook ran after any of them, and the app kept
 * "Thinking..." on the device that had asked. The daemon now reads that record (lib/model-unreachable.ts),
 * reports `model_unreachable` on the heartbeat until a real answer, and ends each failed turn with one
 * `agent_error` row in the chat that asked.
 *
 * The records below are the CLI's own, taken from Claude Code 2.1.357 run against a closed local port, a local
 * server that answers 529, one that answers 502 and one that drops the connection in the middle of an answer
 * (ids shortened). Every dash the CLI writes is spelled as an escape here.
 *
 * The daemon's own functions are run as server.ts has them, over real transcript files and the real binder.
 * Only what belongs to the rest of the daemon is stood in for: the server's answer to a POST, the heartbeat
 * and the turn effects.
 *
 * Run: npx tsx --test test/model-unreachable.test.ts
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import ts from 'typescript'

import { pickAccountAwareLastError } from '../lib/claude-login.ts'
import { markConnectionText } from '../lib/connection-texts.ts'
import { emptyTurn, type Effect } from '../lib/hook-events.ts'
import { buildInboundChannel } from '../lib/inbound-channel.ts'
import { limitTurnEnd } from '../lib/limit-wake.ts'
import { SessionTranscriptBinder } from '../lib/session-binding.ts'
import { mungeCwd } from '../lib/usage-report.ts'
import { KEYED_ASSISTANT_REFUSAL, threadReplyRefused } from './helpers/keyed-assistant-rule.ts'
import { renderChannel } from './helpers/private-turn-host.ts'
import { scratchDir } from './helpers/scratch-dirs.ts'

const mod = () => import('../lib/model-unreachable.ts')

const NOW = Date.parse('2026-12-23T08:00:00.000Z')
const ASSISTANT_ID = 901
const OWNER_CHAT = 1048
const GROUP_CHAT = 3821
const SHARED_CHAT = 2210
const SESSION = 'd239972a-2fe8-48ce-8a74-43c3777feb6b'
const iso = (at: number) => new Date(at).toISOString()

const REFUSED = 'API Error: Connection refused \u2014 a firewall or proxy may be blocking it (ECONNREFUSED)'
const OVERLOADED =
  'API Error: 529 Overloaded. This is a server-side issue, usually temporary \u2014 try again in a moment. ' +
  'If it persists, check your inference gateway (127.0.0.1:18529).'
const BAD_GATEWAY =
  'API Error: 502 ECONNREFUSED upstream. This is a server-side issue, usually temporary \u2014 try again in a moment.'

// ── the CLI's records ────────────────────────────────────────────────────────

/** The record Claude Code writes when a request finally failed (2.1.357). */
function failure(at: number, text: string = REFUSED, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    parentUuid: '094e69c0-4f84-46b7-88cd-32464174aef0',
    isSidechain: false,
    type: 'assistant',
    uuid: `failed-${at}`,
    timestamp: iso(at),
    message: {
      id: '1e78dd28-9990-4061-a80a-37f1535111a5',
      model: '<synthetic>',
      role: 'assistant',
      stop_reason: 'stop_sequence',
      stop_sequence: '',
      type: 'message',
      usage: { input_tokens: 0, output_tokens: 0 },
      content: [{ type: 'text', text }],
    },
    apiError: 'connection_failed',
    apiErrorParams: { connection: 'network', connection_code: 'ECONNREFUSED' },
    error: 'server_error',
    isApiErrorMessage: true,
    failedResponseHadNoToolCall: true,
    sessionId: SESSION,
    version: '2.1.357',
    ...extra,
  })
}

const overloaded = (at: number) =>
  failure(at, OVERLOADED, {
    apiError: undefined,
    apiErrorStatus: 529,
    apiErrorType: 'overloaded_error',
    apiErrorParams: { server_message: 'Overloaded' },
  })

const badGateway = (at: number) =>
  failure(at, BAD_GATEWAY, { apiError: undefined, apiErrorStatus: 502, apiErrorParams: { server_message: 'ECONNREFUSED upstream' } })

/** A real turn of the main loop. */
function answer(at: number, extra: Record<string, unknown> = {}, model = 'claude-opus-5-6'): string {
  return JSON.stringify({
    isSidechain: false,
    type: 'assistant',
    uuid: `answer-${at}`,
    timestamp: iso(at),
    message: { model, role: 'assistant', type: 'message', content: [{ type: 'text', text: 'Done.' }] },
    sessionId: SESSION,
    version: '2.1.357',
    ...extra,
  })
}

/** A prompt as the CLI records it: a delivered card is `isMeta` with a channel origin. */
function prompt(at: number, content: string, turnIndex: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    isSidechain: false,
    promptId: `prompt-${at}`,
    type: 'user',
    message: { role: 'user', content },
    isMeta: true,
    uuid: `user-${at}`,
    timestamp: iso(at),
    origin: { kind: 'channel', server: 'plugin:hoai:bgos' },
    promptSource: 'system',
    turnOrigin: 'peer',
    turnPosition: { promptIndex: 0, turnIndex },
    sessionId: SESSION,
    version: '2.1.357',
    ...extra,
  })
}

/** A card the CLI took in while a turn was running: no `user` record and no turnPosition (measured on 2.1.352 to 357). */
function takenIn(at: number, content: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    isSidechain: false,
    type: 'attachment',
    attachment: {
      type: 'queued_command',
      prompt: content,
      commandMode: 'prompt',
      isMeta: true,
      origin: { kind: 'channel', server: 'plugin:hoai:bgos' },
      timestamp: iso(at),
    },
    uuid: `taken-${at}`,
    timestamp: iso(at),
    sessionId: SESSION,
    version: '2.1.357',
    ...extra,
  })
}

/** What the `reply` tool gave back, as the CLI records it. */
function replied(at: number, text: string, extra: { is_error?: boolean } = {}): string {
  return JSON.stringify({
    isSidechain: false,
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${at}`, content: [{ type: 'text', text }], ...extra }] },
    uuid: `result-${at}`,
    timestamp: iso(at),
    sessionId: SESSION,
    version: '2.1.357',
  })
}

/** What the daemon delivers for one message, by its own builder, as the CLI wraps it. */
function card(chatId: number, opts: { senderType?: string; serverSender?: unknown; agentOrigin?: unknown } = {}): string {
  const built = buildInboundChannel({
    chatId,
    messageId: 555,
    userId: 'user_maya',
    assistantId: ASSISTANT_ID,
    transport: 'ws',
    timestamp: iso(NOW),
    text: 'Is the report ready?',
    senderType: opts.senderType ?? 'user',
    serverSender: opts.serverSender,
    agentOrigin: opts.agentOrigin as never,
  })
  return asInstalled(renderChannel(built.content, built.meta))
}

/** The helper names the bare server; an installed plugin's cards carry its full name (measured). */
const asInstalled = (tag: string) => tag.replace('source="bgos"', 'source="plugin:hoai:bgos"')

/** A card the daemon sends with an event type of its own. */
const eventCard = (chatId: number, meta: Record<string, string>) =>
  asInstalled(renderChannel('words', { chat_id: String(chatId), message_id: '556', ...meta }))

// ── the daemon's own functions ───────────────────────────────────────────────

const SERVER = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

function serverFunction(header: string): string {
  const start = SERVER.indexOf(`\n${header}`)
  assert.ok(start >= 0, `${header} exists in server.ts`)
  const stop = SERVER.indexOf('\n}\n', start)
  assert.ok(stop > start)
  return SERVER.slice(start + 1, stop + 3)
}

type Post = { path: string; body: Record<string, unknown> }

/** One daemon of the agent, on a home folder that a later daemon can be opened on. */
async function daemon(name: string, opts: { home?: string; claudeStartedAtMs?: number | null } = {}) {
  const lib = await mod()
  const home = opts.home ?? scratchDir(name)
  const workspace = join(home, 'workspace')
  const claudeHome = join(home, '.claude')
  const transcript = join(claudeHome, 'projects', mungeCwd(workspace), `${SESSION}.jsonl`)
  mkdirSync(dirname(transcript), { recursive: true })
  const binder = new SessionTranscriptBinder(workspace, { claudeHome, envSessionId: SESSION })
  const posts: Post[] = []
  const logs: string[] = []
  const ended: Array<{ effects: Effect[]; hookLineAt: unknown }> = []
  /** The `at` of the report on each beat sent at once, null for "works again". */
  const beats: Array<string | null> = []
  /** Rows the server took and beats, in the order they left: `row <chat>` and `beat <at>`. */
  const order: string[] = []
  let clock = NOW
  class FakeDate extends Date {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(clock)
      else super(...(args as [number]))
    }
    static now(): number {
      return clock
    }
  }
  const scope: Record<string, unknown> = {
    ...lib,
    modelUnreachable: lib.openModelUnreachable(lib.modelUnreachableFilePath(home, ASSISTANT_ID), ASSISTANT_ID),
    reportedModelAt: null,
    modelRowsPosting: false,
    sessionBinder: binder,
    agentClaudeStartedAtMs: () => (opts.claudeStartedAtMs === undefined ? null : opts.claudeStartedAtMs),
    lockHeld: true,
    channelArmed: true,
    updateDrainMode: false,
    ASSISTANT_ID: String(ASSISTANT_ID),
    markConnectionText,
    limitTurnEnd,
    hookTurn: emptyTurn(),
    liveSessionId: SESSION,
    hookLineAt: null,
    runHookEffects: (effects: Effect[]) => { ended.push({ effects, hookLineAt: scope.hookLineAt }) },
    agentStatePublisher: { tick: () => {} },
    versionHeartbeat: {
      sendNow: () => {
        const at = lifted.currentModelReport()?.at ?? null
        beats.push(at)
        order.push(`beat ${at}`)
      },
    },
    bgosPost: async (path: string, body: Record<string, unknown>) => {
      await new Promise((done) => setImmediate(done))
      // The server's own rule: a client key needs a proof this daemon does not hold.
      if (threadReplyRefused({}, body)) throw Object.assign(new Error(`POST 403: ${KEYED_ASSISTANT_REFUSAL}`), { status: 403 })
      posts.push({ path, body })
      order.push(`row ${String(body.chatId)}`)
      return {}
    },
    log: (line: string) => { logs.push(String(line)) },
    Date: FakeDate,
  }
  const js = ts.transpileModule(
    [
      serverFunction('async function sendConnectionNotice('),
      serverFunction('function endRefusedTurn('),
      serverFunction('function currentModelError('),
      serverFunction('function currentModelReport('),
      serverFunction('function reportModelError('),
      serverFunction('function sweepModelUnreachable('),
      serverFunction('async function postModelRows('),
    ].join('\n'),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
  ).outputText
  // eslint-disable-next-line no-new-func
  const lifted = new Function('scope', `with (scope) {\n${js}\nreturn { sweepModelUnreachable, currentModelError, currentModelReport }\n}`)(scope) as {
    sweepModelUnreachable: () => void
    currentModelError: () => { code: string; message: string; at: string } | null
    currentModelReport: () => { code: string; message: string; at: string } | null
  }
  return {
    home,
    scope,
    posts,
    logs,
    ended,
    beats,
    order,
    transcript,
    write: (...lines: string[]) => appendFileSync(transcript, lines.map((line) => `${line}\n`).join('')),
    at: (ms: number) => { clock = ms },
    prompted: (at: number) => (scope.modelUnreachable as { notePrompt(at: number): void }).notePrompt(at),
    /** The fault that stands, which holds the deaf check. */
    error: () => lifted.currentModelError(),
    /** What a beat of any kind would carry now. */
    report: () => lifted.currentModelReport(),
    /** One sweep, and the posts it started. */
    sweep: async () => {
      lifted.sweepModelUnreachable()
      for (let i = 0; i < 12; i++) await new Promise((done) => setImmediate(done))
    },
    rows: () => posts.filter((post) => post.body.messageType === 'agent_error'),
  }
}

// ── 1. detect: the real ECONNREFUSED line ────────────────────────────────────

test('the real ECONNREFUSED line is reported as model_unreachable, in the CLI\'s own words, with the record\'s time', async () => {
  const d = await daemon('model-off-refused')
  d.write(prompt(NOW - 9_000, card(OWNER_CHAT), 1), failure(NOW - 5_000))
  await d.sweep()
  assert.deepEqual(d.report(), { code: 'model_unreachable', message: REFUSED, at: iso(NOW - 5_000) })
  assert.deepEqual(d.beats, [iso(NOW - 5_000)], 'sent at once, not on the next 6 hourly beat')
  await d.sweep()
  assert.deepEqual(d.beats, [iso(NOW - 5_000)], 'and once for one failed turn')
})

test('each of the six connection codes is one, and a message is at most 300 characters on one line', async () => {
  const { modelUnreachableFailure } = await mod()
  for (const code of ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND']) {
    const seen = modelUnreachableFailure(JSON.parse(failure(NOW, `API Error: words (${code})`)))
    assert.deepEqual(seen, { code, text: `API Error: words (${code})`, atMs: NOW, uuid: `failed-${NOW}` })
  }
  const long = modelUnreachableFailure(JSON.parse(failure(NOW, `API Error: (ECONNREFUSED)\n${'x'.repeat(900)}`)))
  assert.equal(long?.text.length, 300)
  assert.doesNotMatch(long!.text, /\n/)
})

// ── 2. the 529 line must not match ───────────────────────────────────────────

test('the 529 overload line is not a model server that is off: no report and no row', async () => {
  const d = await daemon('model-off-529')
  d.write(prompt(NOW - 9_000, card(OWNER_CHAT), 1), overloaded(NOW - 5_000))
  await d.sweep()
  assert.equal(d.error(), null)
  assert.deepEqual(d.beats, [])
  assert.deepEqual(d.posts, [])
})

test('a server that answered with a status is reachable, even when its words name ECONNREFUSED', async () => {
  const d = await daemon('model-off-502')
  d.write(prompt(NOW - 9_000, card(OWNER_CHAT), 1), badGateway(NOW - 5_000))
  await d.sweep()
  assert.equal(d.error(), null)
  assert.deepEqual(d.posts, [])
})

test('server_error alone is not enough: the text must name one of the codes', async () => {
  const { modelUnreachableFailure } = await mod()
  for (const text of [
    'API Error: The response stopped arriving. The response above may be incomplete.',
    'API Error: Your computer went to sleep mid-response. The response above may be incomplete.',
    'API Error: 500',
  ]) assert.equal(modelUnreachableFailure(JSON.parse(failure(NOW, text))), null, text)
  // The same words as an ordinary answer of the model are the model talking about an error.
  assert.equal(modelUnreachableFailure(JSON.parse(answer(NOW, { message: { model: 'claude-opus-5-6', content: [{ type: 'text', text: REFUSED }] } }))), null)
})

// ── 3. a sidechain failure ───────────────────────────────────────────────────

test('a helper\'s own failure says nothing about the main loop', async () => {
  const d = await daemon('model-off-sidechain')
  d.write(prompt(NOW - 9_000, card(OWNER_CHAT), 1), failure(NOW - 5_000, REFUSED, { isSidechain: true }))
  await d.sweep()
  assert.equal(d.error(), null)
  assert.deepEqual(d.posts, [])
})

// ── 4. a boot in the middle of an outage ─────────────────────────────────────

test('a daemon that starts in the middle of an outage reports it from the transcript before its first beat', async () => {
  const d = await daemon('model-off-boot', { claudeStartedAtMs: NOW - 3_600_000 })
  d.write(answer(NOW - 1_900_000), prompt(NOW - 1_809_000, card(OWNER_CHAT), 1), failure(NOW - 1_800_000))
  // The boot sweep runs before the channel is armed.
  d.scope.channelArmed = false
  await d.sweep()
  assert.deepEqual(d.report(), { code: 'model_unreachable', message: REFUSED, at: iso(NOW - 1_800_000) })
  // The failed turn of half an hour ago was told, or is past telling: no row for history.
  d.scope.channelArmed = true
  await d.sweep()
  assert.deepEqual(d.rows(), [])
})

test('a restarted daemon still reports the outage when claude was restarted too and the record left the tail', async () => {
  const first = await daemon('model-off-restart')
  first.write(prompt(NOW - 9_000, card(OWNER_CHAT), 1), failure(NOW - 5_000))
  await first.sweep()
  // A new session after /clear: its transcript holds nothing of the outage.
  writeFileSync(first.transcript, '')
  const second = await daemon('model-off-restart', { home: first.home, claudeStartedAtMs: NOW + 60_000 })
  second.at(NOW + 90_000)
  const held = { code: 'model_unreachable', message: REFUSED, at: iso(NOW - 5_000) }
  assert.deepEqual(second.report(), held)
  await second.sweep()
  assert.deepEqual(second.report(), held)
})

test('an old failure of an earlier claude, never held, does not start an outage', async () => {
  const d = await daemon('model-off-history', { claudeStartedAtMs: NOW - 60_000 })
  d.write(prompt(NOW - 86_409_000, card(OWNER_CHAT), 1), failure(NOW - 86_400_000))
  await d.sweep()
  assert.equal(d.error(), null)
})

test('a resumed session\'s file that repeats answers from before the outage does not end it', async () => {
  const d = await daemon('model-off-replay')
  d.write(prompt(NOW - 60_000, card(OWNER_CHAT), 1), failure(NOW - 50_000))
  await d.sweep()
  writeFileSync(d.transcript, '')
  await d.sweep()
  d.write(answer(NOW - 70_000))
  await d.sweep()
  assert.equal(d.error()?.at, iso(NOW - 50_000))
})

test('server.ts looks once before the boot beat, and then on a timer', () => {
  const boot = SERVER.indexOf('versionHeartbeat = startVersionHeartbeat(')
  assert.ok(boot > 0)
  assert.match(SERVER.slice(0, boot), /\n\s*sweepModelUnreachable\(\)\n/)
  assert.match(SERVER, /setInterval\(sweepModelUnreachable, MODEL_UNREACHABLE_SWEEP_MS\)\.unref\(\)/)
})

// ── 5. clear on an answer, and on nothing else ───────────────────────────────

test('a real answer clears it at once; the next failure is a new outage with a time of its own', async () => {
  const d = await daemon('model-off-clear')
  d.write(prompt(NOW - 60_000, card(OWNER_CHAT), 1), failure(NOW - 50_000))
  await d.sweep()
  d.write(prompt(NOW - 40_000, card(OWNER_CHAT), 2), answer(NOW - 30_000))
  await d.sweep()
  assert.equal(d.error(), null)
  assert.deepEqual(d.beats, [iso(NOW - 50_000), null])
  d.write(prompt(NOW - 20_000, card(OWNER_CHAT), 3), failure(NOW - 10_000))
  await d.sweep()
  assert.equal(d.report()?.at, iso(NOW - 10_000))
  assert.deepEqual(d.beats, [iso(NOW - 50_000), null, iso(NOW - 10_000)])
  // And a daemon started after an answer reports nothing.
  d.write(answer(NOW - 5_000))
  await d.sweep()
  assert.equal((await daemon('model-off-clear', { home: d.home })).error(), null)
})

test('nothing but a real main loop answer clears it', async () => {
  const d = await daemon('model-off-hold')
  d.write(prompt(NOW - 60_000, card(OWNER_CHAT), 1), failure(NOW - 50_000))
  await d.sweep()
  d.write(
    answer(NOW - 40_000, { isSidechain: true }),
    answer(NOW - 39_000, {}, '<synthetic>'),
    // The server died in the middle of an answer: a partial record with a real model name, then the failure.
    answer(NOW - 38_000, { isApiErrorMessage: false, isAbortedMidStream: true }),
    overloaded(NOW - 37_000),
    prompt(NOW - 36_000, card(OWNER_CHAT), 2),
  )
  await d.sweep()
  assert.equal(d.report()?.at, iso(NOW - 50_000), 'the newest failed turn that never reached the server')
  assert.deepEqual(d.beats, [iso(NOW - 50_000)])
})

// ── the server's contract (BGOS PR #8309, round fix8309b) ────────────────────

test('contract 1 and 2: every failed turn of an outage is reported at once, with its own time', async () => {
  const d = await daemon('model-off-each')
  const times = [80_000, 60_000, 40_000].map((ago) => NOW - ago)
  for (const [i, at] of times.entries()) {
    d.write(prompt(at - 5_000, card(OWNER_CHAT), i + 1), failure(at))
    await d.sweep()
    assert.equal(d.report()?.at, iso(at), 'the newest failed turn, not the start of the outage')
  }
  await d.sweep()
  assert.deepEqual(d.beats, times.map(iso), 'one beat for each failed turn, none for a look that found nothing new')
  // A turn nobody opened failed too: it has no row, and is reported all the same.
  d.write(prompt(NOW - 30_000, card(OWNER_CHAT, { senderType: 'system' }), 4), failure(NOW - 20_000))
  await d.sweep()
  assert.equal(d.beats.at(-1), iso(NOW - 20_000))
})

test('contract 1: turns that failed between two looks are one beat, with the newest one\'s time', async () => {
  const d = await daemon('model-off-between')
  d.write(
    prompt(NOW - 9_000, card(OWNER_CHAT), 1), failure(NOW - 8_000),
    prompt(NOW - 7_000, card(OWNER_CHAT), 2), failure(NOW - 5_000),
  )
  await d.sweep()
  assert.deepEqual(d.order, [`row ${OWNER_CHAT}`, `row ${OWNER_CHAT}`, `beat ${iso(NOW - 5_000)}`])
})

test('contract 3: the row is posted before the report, for the first failed turn and the next', async () => {
  const d = await daemon('model-off-order')
  d.write(prompt(NOW - 60_000, card(OWNER_CHAT), 1), failure(NOW - 50_000))
  await d.sweep()
  d.write(prompt(NOW - 40_000, card(OWNER_CHAT), 2), failure(NOW - 30_000))
  await d.sweep()
  assert.deepEqual(d.order, [`row ${OWNER_CHAT}`, `beat ${iso(NOW - 50_000)}`, `row ${OWNER_CHAT}`, `beat ${iso(NOW - 30_000)}`])
})

test('contract 3: while a row waits, no beat of any kind carries its failed turn; the one before stands', async () => {
  const d = await daemon('model-off-waiting')
  const post = d.scope.bgosPost
  const offline = async () => { throw new Error('fetch failed') }
  d.scope.bgosPost = offline
  d.write(prompt(NOW - 60_000, card(OWNER_CHAT), 1), failure(NOW - 50_000))
  await d.sweep()
  assert.equal(d.report(), null, 'a 6 hourly beat now would make the server write a card beside the row')
  assert.equal(d.error()?.code, 'model_unreachable', 'the deaf check is held from the first look')
  d.scope.bgosPost = post
  await d.sweep()
  assert.deepEqual(d.order, [`row ${OWNER_CHAT}`, `beat ${iso(NOW - 50_000)}`])
  d.scope.bgosPost = offline
  d.write(prompt(NOW - 40_000, card(OWNER_CHAT), 2), failure(NOW - 30_000))
  await d.sweep()
  assert.equal(d.report()?.at, iso(NOW - 50_000), 'not null: that would read as "works again"')
  assert.equal(d.beats.length, 1)
  // A row the server refuses for good will never be there: the server's own card is what is left.
  d.scope.bgosPost = async () => { throw Object.assign(new Error('POST 403: no'), { status: 403 }) }
  await d.sweep()
  assert.equal(d.beats.at(-1), iso(NOW - 30_000))
})

test('contract 3: a daemon restarted before the row went out posts it first, and one restarted after it posts none', async () => {
  const first = await daemon('model-off-reboot')
  first.write(prompt(NOW - 60_000, card(OWNER_CHAT), 1), failure(NOW - 50_000))
  await first.sweep()
  first.scope.bgosPost = async () => { throw new Error('fetch failed') }
  first.write(prompt(NOW - 40_000, card(OWNER_CHAT), 2), failure(NOW - 30_000))
  await first.sweep()
  const second = await daemon('model-off-reboot', { home: first.home, claudeStartedAtMs: NOW - 3_600_000 })
  second.scope.channelArmed = false
  await second.sweep()
  assert.equal(second.report()?.at, iso(NOW - 50_000), 'the boot beat repeats what the server knows')
  second.scope.channelArmed = true
  await second.sweep()
  assert.equal(second.rows().length, 1, 'the first turn\'s row is not sent again')
  assert.deepEqual(second.order.slice(-2), [`row ${OWNER_CHAT}`, `beat ${iso(NOW - 30_000)}`])
  const third = await daemon('model-off-reboot', { home: first.home, claudeStartedAtMs: NOW - 3_600_000 })
  await third.sweep()
  assert.deepEqual(third.posts, [])
  assert.equal(third.report()?.at, iso(NOW - 30_000))
})

// ── a first read after the outage is over ────────────────────────────────────

test('a daemon that never saw a failure tells nobody of it once the model answered; a failure after that is told', async () => {
  const d = await daemon('model-off-over')
  d.write(
    prompt(NOW - 305_000, card(OWNER_CHAT), 1), failure(NOW - 300_000),
    prompt(NOW - 245_000, card(OWNER_CHAT), 2), answer(NOW - 240_000),
  )
  await d.sweep()
  assert.deepEqual(d.posts, [], 'the server is back: "cannot be reached" would be false')
  const later = await daemon('model-off-over-later')
  later.write(
    prompt(NOW - 305_000, card(OWNER_CHAT), 1), failure(NOW - 300_000),
    prompt(NOW - 245_000, card(OWNER_CHAT), 2), answer(NOW - 240_000),
    prompt(NOW - 65_000, card(GROUP_CHAT), 3), failure(NOW - 60_000),
  )
  await later.sweep()
  assert.deepEqual(later.rows().map((row) => row.body.chatId), [GROUP_CHAT])
})

test('a told turn is not told again after the outage, though the transcript read then no longer holds the answer', async () => {
  const first = await daemon('model-off-told')
  const failed = [prompt(NOW - 60_000, card(OWNER_CHAT), 1), failure(NOW - 50_000)]
  first.write(...failed)
  await first.sweep()
  first.write(prompt(NOW - 40_000, card(OWNER_CHAT), 2), answer(NOW - 30_000))
  await first.sweep()
  assert.equal(first.rows().length, 1)
  // The session went back to the failed turn: the same daemon reads the file from its start.
  writeFileSync(first.transcript, failed.map((line) => `${line}\n`).join(''))
  await first.sweep()
  assert.equal(first.rows().length, 1)
  assert.equal(first.error(), null, 'nor does the outage that is over begin again')
  // And so does a new one, which knows of it from the file alone.
  const second = await daemon('model-off-told', { home: first.home })
  await second.sweep()
  assert.deepEqual(second.posts, [])
  assert.equal(second.error(), null)
})

test('a daemon that stands down after the outage and takes the channel back does not tell the turn again', async () => {
  const d = await daemon('model-off-back')
  d.write(prompt(NOW - 60_000, card(OWNER_CHAT), 1), failure(NOW - 50_000))
  await d.sweep()
  d.write(prompt(NOW - 40_000, card(OWNER_CHAT), 2), answer(NOW - 30_000))
  await d.sweep()
  d.scope.lockHeld = false
  await d.sweep()
  d.scope.lockHeld = true
  await d.sweep()
  assert.equal(d.rows().length, 1)
  assert.deepEqual(d.beats, [iso(NOW - 50_000), null])
})

// ── 6. the row ───────────────────────────────────────────────────────────────

test('the row\'s words fit a model server that is off and a computer that is offline', async () => {
  const { modelUnreachableRowText } = await mod()
  for (const code of ['ECONNREFUSED', 'ENOTFOUND']) {
    const words = modelUnreachableRowText(code)
    assert.match(words, /model server/)
    assert.match(words, /server is running/)
    assert.match(words, /computer is online/)
    assert.ok(words.includes(`(${code})`))
  }
})

test('a message taken in while a turn runs is owed a row when that turn fails', async () => {
  const d = await daemon('model-off-taken-in')
  d.write(
    prompt(NOW - 60_000, card(OWNER_CHAT), 1), answer(NOW - 50_000),
    takenIn(NOW - 49_000, card(GROUP_CHAT)),
    takenIn(NOW - 48_000, card(SHARED_CHAT, { senderType: 'system' })),
    takenIn(NOW - 47_000, card(SHARED_CHAT), { isSidechain: true }),
    failure(NOW - 5_000),
  )
  await d.sweep()
  assert.deepEqual(d.rows().map((row) => row.body.chatId), [OWNER_CHAT, GROUP_CHAT], 'the turn\'s opener, and the person who joined it')
  // The turn is over: the next one owes that chat nothing.
  d.write(prompt(NOW - 4_000, card(OWNER_CHAT), 2), failure(NOW - 1_000))
  await d.sweep()
  assert.deepEqual(d.rows().slice(2).map((row) => row.body.chatId), [OWNER_CHAT])
})

test('a chat that got its reply in the failed turn gets no row; the other chat of that turn does', async () => {
  const d = await daemon('model-off-replied')
  d.write(
    prompt(NOW - 60_000, card(OWNER_CHAT), 1), prompt(NOW - 59_000, card(GROUP_CHAT), 1), answer(NOW - 50_000),
    replied(NOW - 49_000, `Sent (message_id: 777, 1 file(s), 2 button(s) (inline)) Delivered to the main chat ${OWNER_CHAT}.\nA note.`),
    failure(NOW - 5_000),
  )
  await d.sweep()
  assert.deepEqual(d.rows().map((row) => row.body.chatId), [GROUP_CHAT])
  assert.equal(d.report()?.at, iso(NOW - 5_000), 'the outage is reported all the same')
  // The words are the reply tool's own.
  assert.ok(SERVER.includes("`Sent (${parts.join(', ')}) Delivered to ${replyDestination}."))
})

test('a reply that did not go out, or went before the person wrote again, does not spare the row', async () => {
  for (const [why, ...lines] of [
    ['refused', replied(NOW - 49_000, 'Error: chat_id is required')],
    ['failed', replied(NOW - 49_000, `Sent (message_id: 777) Delivered to the main chat ${OWNER_CHAT}.`, { is_error: true })],
    ['wrote again', replied(NOW - 49_000, `Sent (message_id: 777) Delivered to the main chat ${OWNER_CHAT}.`), takenIn(NOW - 48_000, card(OWNER_CHAT))],
  ]) {
    const d = await daemon('model-off-unreplied')
    d.write(prompt(NOW - 60_000, card(OWNER_CHAT), 1), answer(NOW - 50_000), ...lines, failure(NOW - 5_000))
    await d.sweep()
    assert.deepEqual(d.rows().map((row) => row.body.chatId), [OWNER_CHAT], why)
  }
})

test('a failed turn ends with one agent_error row in the chat that asked, marked as the connection\'s own', async () => {
  const d = await daemon('model-off-row')
  d.write(prompt(NOW - 9_000, card(OWNER_CHAT), 1), failure(NOW - 5_000))
  await d.sweep()
  await d.sweep()
  assert.equal(d.posts.length, 1, 'one row, however often the daemon looks')
  const { path, body } = d.posts[0]!
  assert.equal(path, 'send-message')
  assert.equal(body.messageType, 'agent_error')
  assert.equal(body.postedBy, 'connection', 'without the mark it would count as the agent answering')
  assert.equal(body.sender, 'assistant')
  assert.equal(body.chatId, OWNER_CHAT)
  assert.equal(body.assistantId, ASSISTANT_ID)
  assert.equal('clientId' in body, false, 'the server answers 403 to a keyed row: this daemon holds no proof for a key')
  assert.match(String(body.text), /model server/)
  assert.match(String(body.text), /ECONNREFUSED/)
  assert.doesNotMatch(String(body.text), /[\u2013\u2014]/)
})

test('every failed turn of one outage ends with its own row, in a group and in a shared chat too', async () => {
  const d = await daemon('model-off-rows')
  d.write(
    prompt(NOW - 90_000, card(OWNER_CHAT), 1), failure(NOW - 80_000),
    prompt(NOW - 70_000, card(GROUP_CHAT), 2), failure(NOW - 60_000),
  )
  await d.sweep()
  d.write(
    prompt(NOW - 50_000, card(SHARED_CHAT, { serverSender: { senderRelationship: 'shared_recipient', isSharedRecipient: true, senderDisplayName: 'Maya' } }), 3),
    failure(NOW - 40_000),
    prompt(NOW - 30_000, card(OWNER_CHAT), 4), failure(NOW - 20_000),
  )
  await d.sweep()
  assert.deepEqual(d.rows().map((row) => row.body.chatId), [OWNER_CHAT, GROUP_CHAT, SHARED_CHAT, OWNER_CHAT])
})

test('a turn no person opened gets no row, though the outage is reported', async () => {
  const quiet: Array<[string, string]> = [
    ['a scheduler card', card(OWNER_CHAT, { senderType: 'system' })],
    ['another agent', card(OWNER_CHAT, { senderType: 'agent', agentOrigin: { sourceAssistantId: 77, sourceName: 'Data' } })],
    ['another agent in a group', card(GROUP_CHAT, { senderType: 'room_agent' })],
    ['an email', card(OWNER_CHAT, { senderType: 'external_email' })],
    ['the reply reminder', eventCard(OWNER_CHAT, { event_type: 'reply_overdue' })],
    ['the liveness probe', eventCard(OWNER_CHAT, { event_type: 'liveness_probe' })],
    ['a closed peer thread', eventCard(OWNER_CHAT, { event_type: 'peer_conversation_closed' })],
  ]
  for (const [why, content] of quiet) {
    const d = await daemon('model-off-quiet')
    d.write(prompt(NOW - 9_000, content, 1), failure(NOW - 5_000))
    await d.sweep()
    assert.deepEqual(d.posts, [], why)
    assert.equal(d.error()?.code, 'model_unreachable', why)
  }
  // Typed at the computer: a person, but no chat to end the turn in. A background task's own notice: nobody.
  for (const origin of [{ kind: 'human' }, { kind: 'task-notification' }]) {
    const d = await daemon('model-off-terminal')
    d.write(
      prompt(NOW - 60_000, card(OWNER_CHAT), 1), answer(NOW - 50_000),
      prompt(NOW - 9_000, 'hi there', 2, { isMeta: undefined, origin }), failure(NOW - 5_000),
    )
    await d.sweep()
    assert.deepEqual(d.posts, [], `${origin.kind}: the earlier chat did not open this turn`)
  }
})

test('a person\'s tap, answer, edit and command open a turn too', async () => {
  for (const [event, meta] of [
    ['button_clicked', {}], ['ask_answered', {}], ['slash_command', {}], ['message_edited', { sender_type: 'user' }],
  ] as const) {
    const d = await daemon(`model-off-${event}`)
    d.write(prompt(NOW - 9_000, eventCard(OWNER_CHAT, { event_type: event, ...meta }), 1), failure(NOW - 5_000))
    await d.sweep()
    assert.equal(d.rows().length, 1, event)
  }
})

test('prompts that queued up run as ONE turn: whoever asked in it gets the row, whatever card came last', async () => {
  const d = await daemon('model-off-batch')
  // Measured: queued prompts keep a promptId each and share turnPosition.turnIndex.
  d.write(
    prompt(NOW - 9_000, card(OWNER_CHAT), 7),
    prompt(NOW - 8_900, card(OWNER_CHAT), 7),
    prompt(NOW - 8_800, card(GROUP_CHAT), 7),
    prompt(NOW - 8_700, card(OWNER_CHAT, { senderType: 'system' }), 7),
    failure(NOW - 5_000),
  )
  await d.sweep()
  assert.deepEqual(d.rows().map((row) => row.body.chatId), [OWNER_CHAT, GROUP_CHAT], 'one row in each chat that asked')
})

test('one row for a turn that left two failure records', async () => {
  const d = await daemon('model-off-twice')
  d.write(prompt(NOW - 9_000, card(OWNER_CHAT), 1), failure(NOW - 5_000), failure(NOW - 4_000))
  await d.sweep()
  assert.equal(d.rows().length, 1)
})

test('the turn that asked is remembered across a long run of tool output', async () => {
  const d = await daemon('model-off-long')
  d.write(prompt(NOW - 60_000, card(OWNER_CHAT), 1), answer(NOW - 50_000))
  await d.sweep()
  const toolResult = JSON.stringify({ type: 'user', isSidechain: false, timestamp: iso(NOW - 40_000), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'y'.repeat(3_000_000) }] } })
  d.write(toolResult, failure(NOW - 5_000))
  await d.sweep()
  assert.deepEqual(d.rows().map((row) => row.body.chatId), [OWNER_CHAT])
})

test('another agent\'s card in the same folder gets no row from this one', async () => {
  const d = await daemon('model-off-foreign')
  d.write(prompt(NOW - 9_000, card(OWNER_CHAT).replace(`assistant_id="${ASSISTANT_ID}"`, 'assistant_id="902"'), 1), failure(NOW - 5_000))
  await d.sweep()
  assert.deepEqual(d.posts, [])
})

test('a row the server could not be handed is tried again; one it refused is not', async () => {
  const d = await daemon('model-off-retry')
  const tried: Array<Record<string, unknown>> = []
  let fail: unknown = new Error('fetch failed')
  d.scope.bgosPost = async (_path: string, body: Record<string, unknown>) => {
    tried.push(body)
    if (fail) throw fail
    return {}
  }
  d.write(prompt(NOW - 9_000, card(OWNER_CHAT), 1), failure(NOW - 5_000))
  await d.sweep()
  assert.equal(tried.length, 1)
  fail = null
  await d.sweep()
  await d.sweep()
  assert.equal(tried.length, 2, 'tried once more, and then it is done')
  assert.equal(tried[0]!.chatId, tried[1]!.chatId)
  fail = Object.assign(new Error('POST 403: no'), { status: 403 })
  d.write(prompt(NOW - 4_000, card(GROUP_CHAT), 2), failure(NOW - 3_000), prompt(NOW - 2_000, card(OWNER_CHAT), 3), failure(NOW - 1_000))
  await d.sweep()
  await d.sweep()
  assert.deepEqual(tried.slice(2).map((body) => body.chatId), [GROUP_CHAT, OWNER_CHAT], 'a refusal is final and does not hold up the next row')
})

// ── the turn no Stop ends ────────────────────────────────────────────────────

test('the failed turn is ended for the daemon, once, at the record\'s own time; a later prompt stands', async () => {
  const d = await daemon('model-off-turn-end')
  d.prompted(NOW - 9_000)
  d.write(prompt(NOW - 9_000, card(OWNER_CHAT), 1), failure(NOW - 5_000))
  await d.sweep()
  await d.sweep()
  assert.equal(d.ended.length, 1)
  assert.equal(d.ended[0]!.hookLineAt, NOW - 5_000)
  assert.equal(d.ended[0]!.effects.at(-1)?.kind, 'turn_end')
  // A prompt after the failure is a turn that runs.
  d.prompted(NOW - 4_000)
  await d.sweep()
  assert.equal(d.ended.length, 1)
  // Its own failure ends it, also when its hook line is drained after the sweep that saw the record.
  d.write(prompt(NOW - 4_000, card(OWNER_CHAT, { senderType: 'system' }), 2), failure(NOW - 1_000))
  await d.sweep()
  assert.equal(d.ended.length, 2, 'a turn nobody opened is over as well')
  d.prompted(NOW - 2_000)
  await d.sweep()
  assert.equal(d.ended.length, 3, 'the late line of a turn that already failed')
})

test('server.ts notes when each prompt began, for the turn end', () => {
  assert.match(SERVER, /\n\s*limitWake\.notePrompt\(lineAt\)\n\s*modelUnreachable\.notePrompt\(lineAt\)\n/)
})

test('a daemon that does not hold the channel ends no turn and posts nothing; the one that holds it does', async () => {
  const d = await daemon('model-off-passive')
  d.scope.lockHeld = false
  d.prompted(NOW - 9_000)
  d.write(prompt(NOW - 9_000, card(OWNER_CHAT), 1), failure(NOW - 5_000))
  await d.sweep()
  assert.deepEqual([d.posts.length, d.ended.length, d.beats.length], [0, 0, 0])
  d.scope.lockHeld = true
  d.scope.updateDrainMode = true
  await d.sweep()
  assert.deepEqual([d.posts.length, d.ended.length, d.beats.length], [0, 0, 0], 'draining for an update: the row waits, and the report behind it')
  d.scope.updateDrainMode = false
  await d.sweep()
  assert.deepEqual([d.posts.length, d.ended.length, d.beats.length], [1, 1, 1])
})

test('a daemon that takes the channel back reads what the other one left', async () => {
  const a = await daemon('model-off-handover')
  a.write(prompt(NOW - 60_000, card(OWNER_CHAT), 1), failure(NOW - 50_000))
  await a.sweep()
  a.scope.lockHeld = false
  await a.sweep()
  const b = await daemon('model-off-handover', { home: a.home })
  b.write(prompt(NOW - 40_000, card(OWNER_CHAT), 2), failure(NOW - 30_000))
  await b.sweep()
  // A new session: only the file still holds what the other daemon saw and told.
  writeFileSync(a.transcript, '')
  a.scope.lockHeld = true
  await a.sweep()
  assert.equal(a.error()?.at, iso(NOW - 30_000))
  assert.equal(a.report()?.at, iso(NOW - 30_000))
})

test('a daemon that stood down says what the one that holds the channel found, on every beat of its own', async () => {
  const a = await daemon('model-off-stood-down')
  a.write(prompt(NOW - 60_000, card(OWNER_CHAT), 1), failure(NOW - 50_000))
  await a.sweep()
  a.scope.lockHeld = false
  await a.sweep()
  assert.equal(a.report()?.at, iso(NOW - 50_000), 'not null while the outage stands: that would read as "works again"')
  const b = await daemon('model-off-stood-down', { home: a.home })
  b.write(prompt(NOW - 40_000, card(OWNER_CHAT), 2), answer(NOW - 30_000))
  await b.sweep()
  await a.sweep()
  assert.deepEqual([a.report(), a.error()], [null, null])
})

test('no row goes out once the lock is lost or an update drains, also between two rows', async () => {
  for (const [name, value] of [['lockHeld', false], ['updateDrainMode', true]] as const) {
    const d = await daemon(`model-off-between-rows-${name}`)
    const post = d.scope.bgosPost as (path: string, body: Record<string, unknown>) => Promise<unknown>
    d.scope.bgosPost = async (path: string, body: Record<string, unknown>) => {
      const answered = await post(path, body)
      d.scope[name] = value
      return answered
    }
    d.write(prompt(NOW - 9_000, card(OWNER_CHAT), 1), prompt(NOW - 8_000, card(GROUP_CHAT), 1), failure(NOW - 5_000))
    await d.sweep()
    assert.deepEqual(d.rows().map((row) => row.body.chatId), [OWNER_CHAT], name)
    assert.deepEqual(d.beats, [], 'and the report waits behind the row that did not go')
    d.scope[name] = !value
    await d.sweep()
    assert.equal(d.rows().at(-1)!.body.chatId, GROUP_CHAT, 'it goes when this daemon may post again')
  }
})

test('while an update drains, the clear is still reported at once', async () => {
  const d = await daemon('model-off-drain-clear')
  d.write(prompt(NOW - 60_000, card(OWNER_CHAT), 1), failure(NOW - 50_000))
  await d.sweep()
  d.scope.updateDrainMode = true
  d.write(answer(NOW - 40_000))
  await d.sweep()
  assert.deepEqual(d.beats, [iso(NOW - 50_000), null])
})

// ── the order of the one lastError ───────────────────────────────────────────

test('lastError order: refused credential, Claude account, model unreachable, deafness', () => {
  const fault = (code: string) => ({ code, message: 'm', at: 'x' })
  const [auth, account, model, deaf] = ['auth_rejected', 'claude_login_expired', 'model_unreachable', 'session_unresponsive'].map(fault)
  assert.equal(pickAccountAwareLastError(auth!, account!, model!, deaf!), auth)
  assert.equal(pickAccountAwareLastError(null, account!, model!, deaf!), account)
  assert.equal(pickAccountAwareLastError(null, null, model!, deaf!), model)
  assert.equal(pickAccountAwareLastError(null, null, null, deaf!), deaf)
  assert.equal(pickAccountAwareLastError(null, null, null, null), null)
  const beat = SERVER.slice(SERVER.indexOf('versionHeartbeat = startVersionHeartbeat('))
  assert.match(
    beat,
    /pickAccountAwareLastError\(\s*heartbeatLastError\(authRejection, now\),[\s\S]*?currentAccountError\(now\),[\s\S]*?currentModelReport\(\),[\s\S]*?currentUnresponsiveError\(now\),\s*\) \?\? idleUpdateError/,
  )
})
