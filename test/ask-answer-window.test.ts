/**
 * The owner's answer to a question card names the message behind the card for 90 seconds (PRIVATE_TAP_WINDOW_MS)
 * counted from the ANSWER, as the backend stamped it (answeredAt), never from when this daemon read the row or built
 * the card. A late read, or a card held for a quiet turn, used to stretch the window by as long as it was late: the
 * ask lane dropped the row's answeredAt and counted from its own clock.
 *
 * server.ts cannot be imported (it boots a daemon), so readAskGroup and announceCompleteAsks are lifted out of it, as
 * test/ask-review-282.test.ts does, and run on a real AskTracker and a real private turn tracker.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ts from 'typescript'

import { AskTracker, askAnswerFromRow, buildAskAnsweredEvent } from '../lib/ask-tracker.ts'
import { PRIVATE_TAP_WINDOW_MS, privateContextPath, privateTapCard, readPrivateJson } from '../lib/private-turn.mjs'
import { isHumanClick } from '../lib/skill-origins.ts'
import { AGENT, OWN_CHAT, OWNER, admitCall, agentHost, ownerFrame, questionPosted } from './helpers/private-turn-host.ts'

const SERVER = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

/** A top level declaration through its closing brace on a line of its own. */
function lift(header: string): string {
  const start = SERVER.indexOf(`\n${header}`)
  assert.ok(start >= 0, `${header} exists in server.ts`)
  return SERVER.slice(start + 1, SERVER.indexOf('\n}\n', start) + 3)
}

const LIFTED = ts.transpileModule(
  [lift('async function readAskGroup('), lift('function announceCompleteAsks(')].join('\n'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
).outputText

/**
 * An agent whose owner typed a line, which asked `questions` questions in that turn and stopped. `answers` holds when
 * each question was answered, by its place. `deliver` reads the rows now, announces the group, and submits the card
 * `heldMs` later, as a quiet turn holds it.
 */
async function askedCard(t: TestContext, questions = 1) {
  const real = Date.now.bind(Date)
  let at = real()
  const clock = t.mock.method(Date, 'now', () => at)
  const host = agentHost(t)
  clock.mock.restore()

  const line = ownerFrame('Open my account')
  host.submit(host.card(line))
  const call = await admitCall(host, 'ask_user_input')
  assert.ok('questionTurn' in call)
  const askId = randomUUID()
  questionPosted(host, call.questionTurn, 'ask_user_input', askId)
  host.stop()

  const dir = mkdtempSync(join(tmpdir(), 'ask-window-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const filePath = join(dir, 'pending-asks.json')
  const tracker = new AskTracker({ filePath, now: () => at })
  const first = randomInt(1_000_000, 2_000_000)
  const ids = Array.from({ length: questions }, (_, i) => first + i)
  tracker.register({
    askId, chatId: String(OWN_CHAT),
    questions: ids.map((messageId) => ({ messageId, text: `Q${messageId}?`, options: [{ label: 'Yes', value: 'yes' }] })),
  })

  const answeredAt = new Map<number, string>()
  let build: (() => { content: string; meta: Record<string, string> }) | null = null
  const scope: Record<string, unknown> = {
    askTracker: tracker, askAnswerFromRow, buildAskAnsweredEvent, isHumanClick, privateTapCardNoting: privateTapCard,
    privateTurns: host.tracker, USER_ID: OWNER, ASSISTANT_ID: AGENT, ASK_READ_PAGE: 20,
    channelArmed: true, lockHeld: true, updateDrainMode: false, askDelivering: new Set<string>(),
    tapRefusedHere: () => false, noteLaneMisroute: () => {}, rememberAnnouncedClick: () => {}, log: () => {},
    isNotModified: () => false,
    trackMessageOperation: (op: () => Promise<unknown>) => op(),
    // The card is built when the channel sends it, which a quiet turn can hold.
    channelNotify: async (card: NonNullable<typeof build>) => { build = card },
    bgosGet: async () => ({
      messages: ids.map((id) => ({
        message: {
          id, answeredAt: answeredAt.get(id) ?? null, humanPrincipal: answeredAt.has(id),
          answerPayload: answeredAt.has(id) ? { optionId: id * 10, answeredByUserId: OWNER } : null,
        },
        messageOptions: [{ id: id * 10, text: 'Yes', callbackData: 'yes' }],
      })),
    }),
    Date: { now: () => at },
  }
  const { readAskGroup, announceCompleteAsks } = new Function(
    ...Object.keys(scope), `${LIFTED}\nreturn { readAskGroup, announceCompleteAsks }`,
  )(...Object.values(scope)) as { readAskGroup(ask: unknown): Promise<void>; announceCompleteAsks(via: string): void }

  return {
    start: at,
    at: (time: number) => { at = time },
    answer: (index: number, time: number) => { answeredAt.set(ids[index]!, new Date(time).toISOString()) },
    read: () => readAskGroup(tracker.get(askId)),
    file: () => readFileSync(filePath, 'utf8'),
    deliver: async (heldMs = 0) => {
      await readAskGroup(tracker.get(askId))
      announceCompleteAsks('test')
      assert.ok(build, 'the complete group is announced')
      at += heldMs
      const { content, meta } = build()
      assert.match(content, /<hoai-private-turn id=/, 'the owner\'s own answer')
      host.submit(host.raw(content, meta))
    },
    /** Whether the turn names the owner's line, on the browser's signed context and the vault's admission alike. */
    names: async (expected: boolean, why: string) => {
      assert.equal(host.browser(), 'owner')
      const signed = readPrivateJson(privateContextPath(host.root, AGENT)).context.basis
      const vault = await admitCall(host, 'vault_fill_prepare')
      assert.ok('privateCall' in vault)
      const basis = expected ? { kind: 'owner_message', id: String(line.messageId) } : null
      const bare = (value: any) => (value ? { kind: value.kind, id: value.id } : null)
      assert.deepEqual({ signed: bare(signed), vault: bare((vault.privateCall as { basis: unknown }).basis) }, { signed: basis, vault: basis }, why)
    },
  }
}

test('an answer read a minute late counts its 90 seconds from the answer, not from the read', async (t) => {
  const card = await askedCard(t)
  card.answer(0, card.start)
  card.at(card.start + 60_000)
  await card.deliver()
  card.at(card.start + PRIVATE_TAP_WINDOW_MS - 1000)
  await card.names(true, 'inside the window')
  card.at(card.start + PRIVATE_TAP_WINDOW_MS + 1000)
  await card.names(false, '91 s after the answer, 31 s after the read')
})

test('an answer read three minutes late names nothing', async (t) => {
  const card = await askedCard(t)
  card.answer(0, card.start)
  card.at(card.start + 3 * 60_000)
  await card.deliver()
  await card.names(false, 'the window ended before the read')
})

test('a card held for a quiet turn counts from the answer, not from when it was built', async (t) => {
  const card = await askedCard(t)
  card.answer(0, card.start)
  await card.deliver(3 * 60_000)
  await card.names(false, 'read at once, delivered three minutes later')
})

for (const last of [0, 1]) {
  test(`a card of two questions counts from the newest answer (question ${last + 1} answered last)`, async (t) => {
    const card = await askedCard(t, 2)
    card.answer(1 - last, card.start - 10 * 60_000)
    card.answer(last, card.start)
    card.at(card.start + 30_000)
    await card.deliver()
    card.at(card.start + PRIVATE_TAP_WINDOW_MS - 1000)
    await card.names(true, 'the older answer never ends the window early')
    card.at(card.start + PRIVATE_TAP_WINDOW_MS + 1000)
    await card.names(false, 'nor does the read stretch it')
  })
}

test('an answer stamped ahead of this computer\'s clock counts from its receipt, so a fast server clock never stretches it', async (t) => {
  const card = await askedCard(t)
  card.answer(0, card.start + 60_000)
  await card.deliver()
  card.at(card.start + PRIVATE_TAP_WINDOW_MS - 1000)
  await card.names(true, 'inside the window')
  card.at(card.start + PRIVATE_TAP_WINDOW_MS + 1000)
  await card.names(false, 'counted from the receipt')
})

test('the answer\'s time stays in this process: pending-asks.json never holds it', async (t) => {
  const card = await askedCard(t, 2)
  card.answer(0, card.start)
  await card.read()
  const [group] = JSON.parse(card.file()).pending
  assert.deepEqual(Object.values(group.answers), [{ optionValue: 'yes', optionLabel: 'Yes' }])
  assert.doesNotMatch(card.file(), /answeredAt/)
})
