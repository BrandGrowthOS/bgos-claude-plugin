/**
 * ONE TAP IN A GROUP, THREE ROUTES, ONE TURN IN THE GROUP'S LANE.
 *
 * A member's tap on a card in a group or channel can reach the daemon by the
 * socket's `inbound_click`, by the update stream's buttons_answered and by a
 * poll that reads the card's row. The two pushes carry the group's lane stamp
 * and no question; the row carries the question and no stamp. Whichever comes
 * first, the lane is told once, with the card's question and message id, and
 * the main session never.
 *
 * These run the shipping server.ts functions, transpiled in memory, with the
 * real lib/ modules, over a lane manager that only records what it is handed.
 * test/group-late-tap.e2e.test.ts runs the socket and the poll on the real
 * daemon; the update stream is off there, as it is for every stock install.
 *
 * No em or en dashes in this file.
 *
 * Run with: npx tsx --test test/group-tap-routes.test.ts
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { channelNotifyFor } from './helpers/channel-notify.ts'
import * as plan from '../lib/plan-card.ts'
import * as stream from '../lib/stream-apply.ts'
import * as text from '../lib/message-text.ts'
import * as permission from '../lib/permission-relay.ts'
import * as inbound from '../lib/inbound-channel.ts'
import * as card from '../lib/card-answer.ts'
import * as group from '../lib/group-delivery.ts'
import type { GroupDelivery } from '../lib/group-lanes.ts'
import { BUTTON_PROMPT_FAST_WINDOW_MS, isBrowserDownloadCard, selectClickTransitions } from '../lib/poll-core.ts'
import { ownerAnnounceRefused, ownerLaneVerdict } from '../lib/lane-core.mjs'
import { createPostedButtons, createPrivateTurnTracker, privateTapCard } from '../lib/private-turn.mjs'
import { readFailureStatus } from '../lib/open-cards.ts'
import { isHumanClick } from '../lib/skill-origins.ts'

const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
function declaration(name: string): string {
  const start = source.search(new RegExp(`\\n(?:async )?function ${name}\\(`))
  assert.ok(start >= 0, `missing ${name}`)
  return source.slice(start, source.indexOf('\n}\n', start) + 3)
}

const CHAT = '33600'
const OWNER = 'sample-owner'
const MEMBER = 'sample-member'
const CARDS = [{ id: 7001, question: 'Shall I book the room?' }, { id: 7002, question: 'Shall I cancel the order?' }] as const
type Card = (typeof CARDS)[number]
const STAMP = { lane: `group:${CHAT}`, groupThread: { chatId: Number(CHAT), title: 'Sample channel', level: 'talk', state: 'new', sessionId: null } }
const OPTIONS = [{ text: 'Yes', callbackData: 'u:yes' }, { text: 'No', callbackData: 'u:no' }]
const flush = async () => { for (let i = 0; i < 12; i++) await new Promise<void>((resolve) => setImmediate(resolve)) }

function row(c: Card, answered: boolean) {
  return {
    message: {
      id: c.id, chatId: Number(CHAT), sender: 'assistant', messageType: 'standard', text: c.question,
      answeredAt: answered ? new Date().toISOString() : null,
      answerPayload: answered ? { callbackData: 'u:yes', buttonText: 'Yes', answeredByUserId: MEMBER } : null,
      humanPrincipal: answered ? true : undefined,
    },
    messageOptions: OPTIONS,
  }
}

type Opts = { laneSession?: string | null; read?: (id: number) => unknown }
function rig(opts: Opts = {}) {
  const lane: GroupDelivery[] = []
  const seen = new Set<string>()
  const notes: Array<{ params: { content: string } }> = []
  const waits: Array<() => void> = []
  const reads: number[] = []
  const answered = new Set<number>()
  const postedButtons = createPostedButtons()
  const scope: Record<string, unknown> = {
    ...plan, ...stream, ...text, ...permission, ...inbound, ...card, ...group,
    BUTTON_PROMPT_FAST_WINDOW_MS, isBrowserDownloadCard, selectClickTransitions,
    USER_ID: OWNER, ASSISTANT_ID: '42', FORWARD_CACHE_MAX: 500,
    postedButtonCards: new Map(), announcedClickIds: new Set<number>(), recentButtonPrompts: new Map(),
    chatUnansweredButtons: new Map(), postedButtons, openPlansByChat: new Map(), groupRowTaps: new Map(),
    bgosGet: async (path: string) => {
      const id = Number(/afterId=(\d+)/.exec(path)![1]) + 1
      reads.push(id)
      if (opts.read) return opts.read(id)
      const c = CARDS.find((x) => x.id === id)
      return { messages: c ? [row(c, answered.has(id))] : [] }
    },
    updateDrainMode: false, lockHeld: true,
    humanMessageEdits: { isChatDeleted: () => false },
    lanesOnForThisAgent: false, chatOwnership: { isOthers: () => false }, groupChatIds: new Set([CHAT]), meetingChatIds: new Set<string>(),
    ownerAnnounceRefused, ownerLaneVerdict, noteLaneMisroute: () => {},
    groupLanesOn: () => true,
    groupLanes: {
      sessionOf: () => opts.laneSession ?? null,
      // The dedupe of lib/group-lanes.ts: one delivery per key.
      deliver: (d: GroupDelivery) => { if (seen.has(d.key)) return false; seen.add(d.key); lane.push(d); return true },
    },
    rememberForwarded: () => {},
    log: () => {}, trackMessageOperation: async (op: () => Promise<unknown>) => op(),
    mcp: { notification: async (note: (typeof notes)[number]) => { notes.push(note) } },
    privateTurns: createPrivateTurnTracker({ ownerUserId: OWNER }), privateTapCardNoting: privateTapCard, isHumanClick,
    settlePlan: () => {},
    loginMethodCard: null, loginController: { button: () => 'ignored' },
    streamAuthority: null, askTracker: { askIdOf: () => null, trackedMessageIds: () => new Set() },
    pendingLoginMethodCard: () => null, announceCompleteAsks: () => {},
    pendingPermissions: new Map(), senderUserIdOf: () => OWNER,
    openCardStore: { add: () => {}, remove: () => {}, flushIfDirty: () => false },
    OPEN_CARD_STALE_ANSWER_MS: 24 * 60 * 60 * 1000,
    readFailureStatus,
    buildUnreadableCardNotice: () => ({ content: '[card_unreadable]', meta: {} }),
    TAP_ROW_READ_WAITS_MS: [0, 1, 1, 1], GROUP_TAP_PUSH_WAIT_MS: 3_000,
    // The wait for the push ends when the test says so; the waits between reads end at once.
    sleepMs: (ms: number) => (ms === 3_000 ? new Promise<void>((resolve) => { waits.push(resolve) }) : Promise.resolve()),
  }
  scope.channelNotify = channelNotifyFor(() => scope.mcp as never)
  const pageStart = source.indexOf('    const prevUnanswered = chatUnansweredButtons.get(chatId)')
  const pageEndLine = '    chatUnansweredButtons.set(chatId, nextUnanswered)'
  const pageEnd = source.indexOf(pageEndLine, pageStart) + pageEndLine.length
  assert.ok(pageStart > 0 && pageEnd > pageStart)
  const js = ts.transpileModule([
    'holdButtonCard', 'announceTapFromRow', 'readCardText', 'notePostedButtonCard', 'settlePostedButtonCard',
    'readPostedButtonCard', 'announcePostedButtonAnswer', 'rememberAnnouncedClick',
    'foreignPlanTap', 'applyPlanAnswer', 'applyStreamButtonsAnswered', 'tapRefusedHere',
    'routeGroupDelivery', 'groupRowTapInput', 'routeGroupPollTaps', 'groupTakesRowTap', 'routeGroupStreamTap',
  ].map(declaration).join('\n') + `\nfunction pollPage(data) { const chatId = '${CHAT}'; const lastSeen = 102;\n${source.slice(pageStart, pageEnd)}\n}`,
  { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText
  const api = new Function(...Object.keys(scope), `${js}\nreturn { notePostedButtonCard, applyStreamButtonsAnswered, pollPage }`)(...Object.values(scope))
  const page = () => { api.pollPage({ messages: CARDS.map((c) => row(c, answered.has(c.id))) }) }
  const answer = { callbackData: 'u:yes', buttonText: 'Yes' }
  return {
    lane, notes, reads, page,
    tap: (c: Card) => { answered.add(c.id) },
    /** The reply tool posted both cards. */
    async post() {
      for (const c of CARDS) { postedButtons.note(c.id, OPTIONS, c.question); api.notePostedButtonCard(CHAT, c.id) }
      await flush()
      reads.length = 0
    },
    socket: (c: Card, stamp: Record<string, unknown> = STAMP) => api.applyStreamButtonsAnswered(stream.inboundClickUpdate({
      assistantId: 42, userId: MEMBER, humanPrincipal: true, chatId: Number(CHAT), messageId: c.id, answeredAt: new Date().toISOString(), ...answer, ...stamp,
    })),
    stream: (c: Card) => api.applyStreamButtonsAnswered({
      seq: 9, kind: 'buttons_answered', chatId: Number(CHAT), messageId: c.id,
      payload: { answeredAt: new Date().toISOString(), humanPrincipal: true, ...STAMP, answerPayload: { ...answer, answeredByUserId: MEMBER } },
    }),
    /** The wait for the push is over. */
    async waitOver() { for (const done of waits.splice(0)) done(); await flush() },
  }
}

const lineOf = (c: Card) => `[Button tap in this group] Someone pressed "Yes" on your message.\n(in reply to message_id=${c.id})\nOriginal question: ${c.question}`

const ORDERS = [
  ['socket', 'stream', 'poll'], ['socket', 'poll', 'stream'], ['stream', 'socket', 'poll'],
  ['stream', 'poll', 'socket'], ['poll', 'socket', 'stream'], ['poll', 'stream', 'socket'],
] as const

for (const posted of [true, false]) {
  for (const order of ORDERS) {
    test(`two open cards ${posted ? 'this daemon posted' : 'it did not post'}, ${order.join(' then ')}: the lane hears each tap once and knows its card, the main session hears none`, async () => {
      const h = rig()
      if (posted) await h.post()
      h.page()
      for (const c of CARDS) {
        h.tap(c)
        for (const route of order) {
          if (route === 'poll') h.page()
          else h[route](c)
          await flush()
        }
      }
      await h.waitOver()
      h.page()
      await flush()
      assert.deepEqual(h.lane.map((d) => d.text), CARDS.map(lineOf))
      assert.deepEqual(h.lane.map((d) => [d.chatId, d.messageId]), CARDS.map((c) => [CHAT, c.id]))
      assert.equal(h.notes.length, 0, 'nothing in the main session')
      if (posted) assert.deepEqual(h.reads, [], 'the question was known: no read')
    })
  }
}

test('no push came: the poll hands the tap to the lane this daemon runs for the group, and a late push adds nothing', async () => {
  const h = rig({ laneSession: '00000000-0000-4000-8000-000000000001' })
  await h.post()
  h.page()
  h.tap(CARDS[1])
  h.page()
  h.page()
  await flush()
  assert.equal(h.lane.length, 0, 'it waits for the push first')
  await h.waitOver()
  h.page()
  h.socket(CARDS[1])
  h.stream(CARDS[1])
  await h.waitOver()
  assert.deepEqual(h.lane.map((d) => d.text), [lineOf(CARDS[1])])
  assert.equal(h.lane[0]!.state, 'live', 'the lane keeps its session')
  assert.equal(h.lane[0]!.level, null, 'and its level')
  assert.equal(h.notes.length, 0)
})

for (const posted of [true, false]) {
  test(`no push came and no lane runs here for the group: the main session is told once, on a card ${posted ? 'this daemon posted' : 'it did not post'}`, async () => {
    const h = rig()
    if (posted) await h.post()
    h.page()
    h.tap(CARDS[0])
    h.page()
    await h.waitOver()
    h.page()
    h.socket(CARDS[0])
    await h.waitOver()
    assert.equal(h.lane.length, 0)
    assert.equal(h.notes.length, 1)
    assert.match(h.notes[0]!.params.content, /Clicked: Yes[^]*message_id=7001[^]*Original question: Shall I book the room\?/)
  })
}

test('a push with no lane stamp (a server that runs no group lanes) is the main session\'s at once, also while the poll waits', async () => {
  for (const pollFirst of [false, true]) {
    const h = rig({ laneSession: '00000000-0000-4000-8000-000000000001' })
    await h.post()
    h.page()
    h.tap(CARDS[0])
    if (pollFirst) h.page()
    h.socket(CARDS[0], {})
    await flush()
    assert.equal(h.notes.length, 1, 'told without a wait')
    await h.waitOver()
    h.page()
    assert.deepEqual([h.lane.length, h.notes.length], [0, 1])
  }
})

test('a card whose question cannot be read still reaches the lane once, with its message id', async () => {
  for (const [status, tries] of [[502, 3], [404, 1]] as const) {
    const h = rig({ read: () => { throw new Error(`GET ${status}: `) } })
    h.socket(CARDS[0])
    h.stream(CARDS[0])
    await flush()
    assert.deepEqual(h.lane.map((d) => d.text), ['[Button tap in this group] Someone pressed "Yes" on your message.\n(in reply to message_id=7001)'])
    assert.equal(h.reads.length, tries, `${status}: ${tries} read(s)`)
    assert.equal(h.notes.length, 0)
  }
})
