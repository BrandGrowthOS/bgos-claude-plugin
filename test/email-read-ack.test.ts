/**
 * An email the session was handed turns read for the owner by itself.
 *
 * The daemon tells the server once an email card is really written into the
 * live session (the transport.send wrapper in server.ts, after every hold and
 * gate, once the write resolved): POST integrations/messages/<id>/ack with an
 * empty body. What this pins:
 *   - an email card handed: one ack post naming that message id;
 *   - the same message handed again in this process: no second post;
 *   - any card that is not an email (an owner message, a peer, a reminder, a
 *     notification that is no card): no ack at all;
 *   - a failed or throwing post never throws into the send, and its log line
 *     carries no word of the email;
 *   - an id is remembered as acked only after a 2xx: a failed post is tried
 *     again after 2 s, 10 s and 30 s (timers unref'd), then given up; a 5xx
 *     then a 2xx posts twice and stops; a second hand of an id whose post is
 *     still in flight or waiting to retry posts nothing more;
 *   - server.ts calls it from the one place a card counts as handed;
 *   - run through that real wrapper and the real card hold: a poll card, a
 *     backlog card and a stream card of an email are each acked once their
 *     write resolved, and a card held, dropped by its builder or whose write
 *     failed is never acked.
 *
 * New exports are read lazily, so a build without them fails only here.
 *
 * Run with:  node --import tsx --test test/email-read-ack.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import ts from 'typescript'

import { buildInboundChannel } from '../lib/inbound-channel.ts'
import { cardMessage } from '../lib/delivery-proof.ts'
import { scratchDir } from './helpers/scratch-dirs.ts'
import { noteHandedEmail, openHandedEmailStore, type HandedEmailStore } from '../lib/handed-email-store.ts'
import { holdChannelCardsDuringGrantedRun } from '../lib/schedule-grant-run.mjs'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function ack(): Promise<Record<string, any>> {
  const path = '../lib/email-read-ack.ts'
  return import(path).catch(() => ({}))
}

const EMAIL_ID = 'b5c1e0b2-6f0e-4c1d-9a51-0c2f6a1e7d33'
const SECRET_WORDS = 'Invoice 2210 from mallory'

function emailCard(messageId: number) {
  const built = buildInboundChannel({
    chatId: '7001',
    messageId,
    userId: 'user_owner',
    assistantId: '900',
    timestamp: '2026-11-29T09:00:00.000Z',
    transport: 'ws',
    text: SECRET_WORDS,
    senderType: 'external_email',
    serverSender: { senderType: 'external_email', externalEmail: { emailId: EMAIL_ID } },
  } as never)
  return { method: 'notifications/claude/channel', params: built }
}

function ownerCard(messageId: number) {
  return {
    method: 'notifications/claude/channel',
    params: {
      content: 'ship it',
      meta: { chat_id: '7001', message_id: String(messageId), user: 'Owner', user_id: 'user_owner', assistant_id: '900', ts: '2026-11-29T09:00:00.000Z' },
    },
  }
}

function recorder(answer: (path: string) => Promise<unknown> = async () => ({ ok: true })) {
  const posts: Array<{ path: string; body: unknown }> = []
  const logs: string[] = []
  return {
    posts,
    logs,
    post: (path: string, body: Record<string, unknown>) => {
      posts.push({ path, body })
      return answer(path)
    },
    log: (line: string) => logs.push(line),
  }
}

test('an email card handed to the session is acked once, with its message id and an empty body', async () => {
  const m = await ack()
  assert.equal(typeof m.createEmailReadAck, 'function', 'lib/email-read-ack.ts exports createEmailReadAck')
  const r = recorder()
  const reader = m.createEmailReadAck({ post: r.post, log: r.log })
  await reader.handed(emailCard(9001))
  assert.deepEqual(r.posts, [{ path: 'integrations/messages/9001/ack', body: {} }])
})

test('the same email handed twice in this process is acked once', async () => {
  const m = await ack()
  const r = recorder()
  const reader = m.createEmailReadAck({ post: r.post, log: r.log })
  await reader.handed(emailCard(9002))
  await reader.handed(emailCard(9002))
  await reader.handed(emailCard(9003))
  assert.deepEqual(r.posts.map((p) => p.path), ['integrations/messages/9002/ack', 'integrations/messages/9003/ack'])
})

test('a card that is not an email is never acked', async () => {
  const m = await ack()
  const r = recorder()
  const reader = m.createEmailReadAck({ post: r.post, log: r.log })
  await reader.handed(ownerCard(9010))
  // A reminder that names an email is not its delivery.
  const reminder = emailCard(9011)
  ;(reminder.params.meta as Record<string, string>).event_type = 'reply_overdue'
  await reader.handed(reminder)
  // Not a channel card at all.
  await reader.handed({ method: 'notifications/message', params: emailCard(9012).params })
  await reader.handed({ jsonrpc: '2.0', id: 4, result: {} })
  await reader.handed(undefined)
  assert.deepEqual(r.posts, [])
})

test('the email is known by its meta: user_id external_email or sender_type external_email', async () => {
  const m = await ack()
  assert.equal(typeof m.emailReadAckMessageId, 'function', 'lib/email-read-ack.ts exports emailReadAckMessageId')
  assert.equal(m.emailReadAckMessageId(emailCard(9020)), 9020)
  const byUser = ownerCard(9021)
  ;(byUser.params.meta as Record<string, string>).user_id = 'external_email'
  assert.equal(m.emailReadAckMessageId(byUser), 9021)
  const byType = ownerCard(9022)
  ;(byType.params.meta as Record<string, string>).sender_type = 'external_email'
  assert.equal(m.emailReadAckMessageId(byType), 9022)
  assert.equal(m.emailReadAckMessageId(ownerCard(9023)), null)
})

test('a failed post never throws into the send, and its log carries no word of the email', async () => {
  const m = await ack()
  const noRetry = { retryDelaysMs: [] }
  const rejects = recorder(async () => {
    throw Object.assign(new Error(`POST 500: ${SECRET_WORDS}`), { status: 500 })
  })
  const reader = m.createEmailReadAck({ post: rejects.post, log: rejects.log, ...noRetry })
  await assert.doesNotReject(async () => reader.handed(emailCard(9030)))
  assert.equal(rejects.posts.length, 1)
  assert.equal(rejects.logs.length, 1)
  assert.ok(rejects.logs[0]!.includes('9030'), rejects.logs[0])
  assert.equal(rejects.logs[0]!.includes('Invoice'), false, rejects.logs[0])
  assert.equal(rejects.logs[0]!.includes('mallory'), false, rejects.logs[0])

  const throws = recorder()
  const syncThrow = m.createEmailReadAck({
    post: () => {
      throw new Error(SECRET_WORDS)
    },
    log: throws.log,
    ...noRetry,
  })
  assert.doesNotThrow(() => syncThrow.handed(emailCard(9031)))
  await syncThrow.handed(emailCard(9032))
  assert.equal(throws.logs.some((line) => line.includes('Invoice')), false)

  // A log that throws changes nothing either.
  const quiet = m.createEmailReadAck({ post: rejects.post, log: () => { throw new Error('log down') }, ...noRetry })
  await assert.doesNotReject(async () => quiet.handed(emailCard(9033)))
})

/** A clock the test moves by hand: each wait is recorded, and runs when the test says. */
function handClock() {
  const waits: Array<{ ms: number; run: () => void; unref: boolean }> = []
  return {
    waits,
    wait: (ms: number, run: () => void) => {
      const entry = { ms, run, unref: false }
      waits.push(entry)
      return { unref: () => { entry.unref = true } }
    },
    /** Run the oldest wait not yet run, then let its post settle. */
    async next() {
      const entry = waits.shift()
      assert.ok(entry, 'a retry is waiting')
      entry.run()
      await settle()
      return entry
    },
  }
}
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
const fails = (status: number) => Object.assign(new Error(`POST ${status}: ${SECRET_WORDS}`), { status })

test('a 5xx then a 2xx: posted twice, then the id is remembered and nothing more is posted', async () => {
  const m = await ack()
  const answers: Array<() => Promise<unknown>> = [async () => { throw fails(503) }, async () => ({ ok: true })]
  const r = recorder(() => answers.shift()!())
  const clock = handClock()
  const reader = m.createEmailReadAck({ post: r.post, log: r.log, setTimer: clock.wait })
  await reader.handed(emailCard(9040))
  assert.equal(r.posts.length, 1)
  assert.deepEqual(clock.waits.map((w) => [w.ms, w.unref]), [[2000, true]], 'one retry after 2 s, on an unref\'d timer')
  await clock.next()
  assert.equal(r.posts.length, 2)
  assert.deepEqual(r.posts.map((p) => p.path), ['integrations/messages/9040/ack', 'integrations/messages/9040/ack'])
  assert.equal(clock.waits.length, 0, 'no further retry after the 2xx')
  await reader.handed(emailCard(9040))
  assert.equal(r.posts.length, 2, 'acked: a later hand of the same id posts nothing')
  for (const line of r.logs) assert.equal(/Invoice|mallory/.test(line), false, line)
})

test('every try failing: tried again after 2 s, 10 s and 30 s, then given up, each log naming only the id and the status', async () => {
  const m = await ack()
  const r = recorder(async () => { throw fails(502) })
  const clock = handClock()
  const reader = m.createEmailReadAck({ post: r.post, log: r.log, setTimer: clock.wait })
  await reader.handed(emailCard(9041))
  const delays: number[] = []
  while (clock.waits.length > 0) {
    assert.equal(clock.waits[0]!.unref, true)
    delays.push((await clock.next()).ms)
  }
  assert.deepEqual(delays, [2000, 10000, 30000])
  assert.equal(r.posts.length, 4, 'the first try and three retries')
  assert.ok(r.logs.length >= 1)
  for (const line of r.logs) {
    assert.ok(line.includes('9041'), line)
    assert.equal(/Invoice|mallory/.test(line), false, line)
  }
  assert.ok(r.logs.some((line) => /502/.test(line)), 'the status is named')
  // Given up, not remembered as acked: a later delivery of the same email (the backlog) tries again.
  await reader.handed(emailCard(9041))
  assert.equal(r.posts.length, 5)
})

test('a second hand of an id whose post is in flight, or waiting to retry, posts nothing more', async () => {
  const m = await ack()
  let release: (value: unknown) => void = () => {}
  const answers: Array<() => Promise<unknown>> = [
    () => new Promise((resolve) => { release = resolve }).then(() => { throw fails(500) }),
    async () => ({ ok: true }),
  ]
  const r = recorder(() => answers.shift()!())
  const clock = handClock()
  const reader = m.createEmailReadAck({ post: r.post, log: r.log, setTimer: clock.wait })
  const first = reader.handed(emailCard(9042))
  await settle()
  assert.equal(r.posts.length, 1)
  await reader.handed(emailCard(9042))
  assert.equal(r.posts.length, 1, 'in flight: no second post')
  release(undefined)
  await first
  assert.equal(clock.waits.length, 1, 'the failure waits to retry')
  await reader.handed(emailCard(9042))
  assert.equal(r.posts.length, 1, 'waiting to retry: no second post')
  assert.equal(clock.waits.length, 1, 'and no second retry is queued')
  await clock.next()
  assert.equal(r.posts.length, 2)
})

test('the default retry timers are unref\'d, so a waiting retry never holds the process', () => {
  const src = readFileSync(new URL('../lib/email-read-ack.ts', import.meta.url), 'utf8')
  assert.match(src, /\.unref\?\.\(\)/)
  assert.match(src, /\[2_?000, 10_?000, 30_?000\]/)
})

test('server.ts acks from the one place a card counts as handed, after the write resolved', () => {
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const at = src.indexOf('The one place a card counts as handed to the session')
  assert.ok(at >= 0)
  const wrapper = src.slice(at, src.indexOf('await mcp.connect(transport)', at))
  const then = wrapper.indexOf('writeToClaudeCode(...args).then(')
  const acked = wrapper.indexOf('emailReadAck.handed(args[0]')
  assert.ok(then >= 0, 'the wrapper is found')
  assert.ok(acked > then, 'the ack is asked only once the write resolved')
  assert.match(src, /const emailReadAck = createEmailReadAck\(\{/)
  assert.match(src, /import \{ createEmailReadAck \} from '\.\/lib\/email-read-ack\.(?:ts|js)'/)
})

/** server.ts's own transport.send wrapper, run over a fake transport (the code between the bind and mcp.connect). */
function realWrapper(
  write: (message: unknown) => Promise<void>,
  emailReadAck: { handed: (n: unknown) => Promise<void> },
  handedEmails: HandedEmailStore = openHandedEmailStore(join(scratchDir('handed-email-'), 'handed-email.json')),
) {
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const from = src.indexOf('  const writeToClaudeCode = transport.send.bind(transport)')
  const to = src.indexOf('  await mcp.connect(transport)', from)
  assert.ok(from >= 0 && to > from, 'the wrapper is found')
  const js = ts.transpileModule(src.slice(from, to), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  const transport = { send: write }
  const handedProof: Array<[string, number]> = []
  const deliveryProof = { noteHanded: (chatId: string, messageId: number) => handedProof.push([chatId, messageId]) }
  // eslint-disable-next-line no-new-func
  new Function('transport', 'cardMessage', 'deliveryProof', 'emailReadAck', 'noteHandedEmail', 'handedEmails', js)(
    transport, cardMessage, deliveryProof, emailReadAck, noteHandedEmail, handedEmails,
  )
  return transport as { send: (message: unknown) => Promise<void> }
}

/** One email card built the way each lane builds it, as the params builder channelNotify hands the hold. */
function laneCard(messageId: number, lane: 'poll' | 'poll backlog' | 'stream') {
  // The machine history row, as the poll and the stream row shape carry it: externalEmail {emailId} on the message.
  const row = { id: messageId, text: SECRET_WORDS, sender: 'user', senderType: 'external_email', externalEmail: { emailId: EMAIL_ID } }
  const backlog = lane === 'poll backlog'
  return () => buildInboundChannel({
    chatId: '7001', messageId, userId: 'user_owner', assistantId: '900', timestamp: '2026-11-29T09:00:00.000Z',
    transport: lane === 'stream' ? 'stream' : 'poll', text: SECRET_WORDS, senderType: 'external_email', serverSender: row,
    backlog, backlogPrefix: backlog ? '[backlog - message arrived while you were offline; please respond]' : undefined,
  } as never)
}

const NOT_HELD = { holds: () => false, open: () => false }
const HELD = { holds: () => true, whenReleased: () => new Promise<void>(() => {}) }

test('run through server.ts\'s wrapper and the real hold: poll, backlog and stream email cards are acked once written, held, dropped or failed ones never', async () => {
  const m = await ack()
  const r = recorder()
  const reader = m.createEmailReadAck({ post: r.post, log: r.log })
  const pending: Array<Promise<void>> = []
  const tracked = { handed: (n: unknown) => { const p = reader.handed(n); pending.push(p); return p } }
  const written: unknown[] = []
  // The saved list restart recovery reads (lib/handed-email-store.ts), filled by the same wrapper.
  const handedEmails = openHandedEmailStore(join(scratchDir('handed-email-'), 'handed-email.json'))
  const ok = realWrapper(async (message) => { written.push(message) }, tracked, handedEmails)
  const sendOk = holdChannelCardsDuringGrantedRun(NOT_HELD as never, (n: unknown) => ok.send(n))

  await sendOk({ method: 'notifications/claude/channel', params: laneCard(9101, 'poll') })
  await sendOk({ method: 'notifications/claude/channel', params: laneCard(9102, 'poll backlog') })
  await sendOk({ method: 'notifications/claude/channel', params: laneCard(9103, 'stream') })
  await Promise.all(pending)
  assert.equal(written.length, 3)
  const backlogCard = written[1] as { params: { content: string; meta: Record<string, string> } }
  assert.equal(backlogCard.params.meta.backlog, 'true')
  assert.equal(backlogCard.params.meta.email_id, EMAIL_ID)
  assert.deepEqual(r.posts, [
    { path: 'integrations/messages/9101/ack', body: {} },
    { path: 'integrations/messages/9102/ack', body: {} },
    { path: 'integrations/messages/9103/ack', body: {} },
  ])

  // Held by the scheduled run hold: never written, never acked.
  const held = holdChannelCardsDuringGrantedRun(HELD as never, (n: unknown) => ok.send(n))
  void held({ method: 'notifications/claude/channel', params: laneCard(9104, 'poll backlog') })
  // Dropped: its builder returns null, so nothing is written.
  await sendOk({ method: 'notifications/claude/channel', params: () => null })
  // The write to the session fails: never acked, and the failure still reaches the caller.
  const failing = realWrapper(async () => { throw new Error('pipe closed') }, tracked, handedEmails)
  const sendFail = holdChannelCardsDuringGrantedRun(NOT_HELD as never, (n: unknown) => failing.send(n))
  await assert.rejects(sendFail({ method: 'notifications/claude/channel', params: laneCard(9105, 'poll') }), /pipe closed/)
  await new Promise((resolve) => setTimeout(resolve, 20))
  await Promise.all(pending)
  assert.equal(written.length, 3, 'nothing more reached the session')
  assert.equal(r.posts.length, 3, 'no ack for a held, dropped or failed card')
  // Only the three written cards are saved as handed, so a restart skips them
  // and offers the held (9104) and failed (9105) ones again (Data's review of #479).
  for (const id of [9101, 9102, 9103]) assert.equal(handedEmails.has('7001', id), true, `${id} was handed`)
  for (const id of [9104, 9105]) assert.equal(handedEmails.has('7001', id), false, `${id} was never handed`)
})
