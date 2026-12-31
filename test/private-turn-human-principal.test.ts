/**
 * The owner's button tap opens a private turn only when a signed in person gave it.
 *
 * The backend stamps a tap's answeredByUserId with the account of the credential that posted it, and every credential
 * of the owner's account resolves to the owner: the agent's own pairing token, a sibling agent's pairing, the owner's
 * X-API-Key (an automation flow, for example). So the stamp names the account, never a person. What tells a person's
 * tap apart is the row's top level person flag, humanPrincipal, which the backend serves on machine reads beside the
 * answer payload (the poll row, and the update stream's hydrated buttons_answered payload), true only for a signed in
 * person. ownerTapOpens requires it to be exactly true, on every lane: false, absent and any other value (the string
 * 'true' included) open none, and a backend that sends no flag fails closed (no turn, as before the poll carried the
 * stream's proof).
 *
 * P1: a tap made with a machine credential of the owner's account (humanPrincipal false, owner stamped) on a stock
 * install. Before this fix the poll opened a private turn as the owner for it; now it opens none, on both poll sites
 * of server.ts and through the private turn host.
 * P7: the owner's tap as a person (humanPrincipal true) opens a private turn; false, absent or the string 'true' opens
 * none, on both poll sites and on the stream.
 *
 * Run with: npx tsx --test test/private-turn-human-principal.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { channelNotifyFor } from './helpers/channel-notify.ts'
import { PRIVATE_TURN_REFUSAL, PRIVATE_UNTRACKED_TAG, createPostedButtons, createPrivateTurnTracker, ownerTapOpens, privateTapCard } from '../lib/private-turn.mjs'
import { GATED, OWNER, actsFor, agentHost, assertOwnerTurn, type Host } from './helpers/private-turn-host.ts'
import * as plan from '../lib/plan-card.ts'
import * as stream from '../lib/stream-apply.ts'
import * as text from '../lib/message-text.ts'
import * as permission from '../lib/permission-relay.ts'
import * as inbound from '../lib/inbound-channel.ts'
import * as card from '../lib/card-answer.ts'
import { BUTTON_PROMPT_FAST_WINDOW_MS, isBrowserDownloadCard, selectClickTransitions } from '../lib/poll-core.ts'
import { ownerAnnounceRefused, ownerLaneVerdict } from '../lib/lane-core.mjs'
import { isHumanClick } from '../lib/skill-origins.ts'

const TOKEN = /<hoai-private-turn id="[a-f0-9-]{36}"\/>/
/** Every person flag that is not a signed in person: false, absent ({}), and a string that only looks like true. */
const NOT_A_PERSON: Array<Record<string, unknown>> = [{ humanPrincipal: false }, {}, { humanPrincipal: 'true' }]

/** Runs `body` with BGOS_UPDATE_STREAM as given (undefined: not set, a stock install), then puts it back. */
async function withStreamEnv<T>(value: string | undefined, body: () => Promise<T> | T): Promise<T> {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'BGOS_UPDATE_STREAM')
  const before = process.env.BGOS_UPDATE_STREAM
  if (value === undefined) delete process.env.BGOS_UPDATE_STREAM
  else process.env.BGOS_UPDATE_STREAM = value
  try {
    return await body()
  } finally {
    if (had) process.env.BGOS_UPDATE_STREAM = before
    else delete process.env.BGOS_UPDATE_STREAM
  }
}

async function assertGatedRefused(host: Host, label: string) {
  for (const name of GATED) assert.equal(await actsFor(host, name), `refused: ${PRIVATE_TURN_REFUSAL}`, `${label}: ${name}`)
  assert.equal(host.browser(), 'nobody', `${label}: the Agent Browser has no live context`)
}

// ── lib/private-turn.mjs ──

test('ownerTapOpens: only a person flag of exactly true opens, on the poll and the stream', () => {
  const now = Date.now()
  const base = { tapperUserId: OWNER, ownerUserId: OWNER, answeredAt: new Date(now).toISOString(), receivedAt: now, callbackData: 'yes', posted: true, pollProof: true }
  for (const lane of ['poll', 'stream']) {
    assert.equal(ownerTapOpens({ ...base, lane, humanPrincipal: true } as any), true, `${lane}: a person`)
    assert.equal(ownerTapOpens({ ...base, lane } as any), false, `${lane}: no flag`)
    for (const humanPrincipal of [false, undefined, null, 'true', 1, {}, [true]]) {
      assert.equal(ownerTapOpens({ ...base, lane, humanPrincipal } as any), false, `${lane}: ${JSON.stringify(humanPrincipal)}`)
    }
  }
  assert.equal(ownerTapOpens({ ...base, lane: 'boot', humanPrincipal: true } as any), false, 'the boot sweep still opens none')
})

test('privateTapCard hands the person flag to ownerTapOpens: false, absent or the string true is no turn, true is the owner\'s', () => {
  const tap = (humanPrincipal: unknown, messageId: number, omit = false) => privateTapCard({
    tracker: createPrivateTurnTracker({ ownerUserId: OWNER }), lane: 'poll', ownerUserId: OWNER, chatId: '700', messageId,
    tapperUserId: OWNER, answeredAt: new Date().toISOString(), receivedAt: Date.now(), callbackData: 'yes', posted: true,
    ...(omit ? {} : { humanPrincipal }), content: '[button_clicked] Clicked: Yes',
  } as any)
  return withStreamEnv(undefined, () => {
    assert.match(tap(true, 701), TOKEN, 'a person: a private turn')
    assert.doesNotMatch(tap(false, 702), TOKEN, 'false')
    assert.doesNotMatch(tap(undefined, 703, true), TOKEN, 'absent')
    assert.doesNotMatch(tap('true', 704), TOKEN, 'the string true')
  })
})

// ── the private turn host: what a machine tap's turn can do ──

test('P1 private turn host, stock install: a machine credential tap on the poll (person flag false or absent) runs no turn as the owner', async (t) => {
  await withStreamEnv(undefined, async () => {
    for (const humanPrincipal of [false, undefined, 'true']) {
      const host = agentHost(t)
      const card = host.laneTap({ lane: 'poll', tapperUserId: OWNER, humanPrincipal })
      assert.doesNotMatch(card, TOKEN, `${String(humanPrincipal)}: no private turn token`)
      host.submit(card)
      await assertGatedRefused(host, `poll, person flag ${String(humanPrincipal)}`)
    }
  })
})

test('P1 private turn host: the same machine tap on the stream runs no turn as the owner either', async (t) => {
  await withStreamEnv('true', async () => {
    for (const humanPrincipal of [false, undefined, 'true']) {
      const host = agentHost(t)
      const card = host.laneTap({ lane: 'stream', tapperUserId: OWNER, humanPrincipal })
      assert.doesNotMatch(card, TOKEN, `${String(humanPrincipal)}: no private turn token`)
      host.submit(card)
      await assertGatedRefused(host, `stream, person flag ${String(humanPrincipal)}`)
    }
  })
})

test('P7 private turn host: the owner\'s tap as a person still opens the owner\'s turn on the poll and the stream', async (t) => {
  await withStreamEnv(undefined, async () => {
    for (const lane of ['poll', 'stream'] as const) {
      const host = agentHost(t)
      host.submit(host.laneTap({ lane, tapperUserId: OWNER, humanPrincipal: true }))
      await assertOwnerTurn(host, `${lane}, a person`)
    }
  })
})

// ── server.ts: the shipping poll and stream code ──

const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

test('server.ts hands every tap site\'s person flag in (both poll sites, the stream, the boot sweep)', () => {
  const sites = [...source.matchAll(/privateTapCardNoting\(\{ tracker: privateTurns, lane: '(boot|poll|stream)', [^\n]*humanPrincipal: isHumanClick\((mm|view\.raw)\),/g)].map((m) => m[1])
  assert.deepEqual(sites.sort(), ['boot', 'poll', 'poll', 'stream'])
})

function declaration(name: string): string {
  const start = source.search(new RegExp(`\\n(?:async )?function ${name}\\(`))
  assert.ok(start >= 0, `missing ${name}`)
  return source.slice(start, source.indexOf('\n}\n', start) + 3)
}

const CHAT = '601'
const ID = 2002
const TAP_OWNER = 'user_tapowner1'
const QUESTION = 'Archive the launch card?'
const OPTIONS = [{ text: 'Archive it', callbackData: 'u:archive' }]
/** A poll row; `person` is spread at the top level of the message, beside the answer payload, as the backend serves it. */
function row(person: Record<string, unknown>, answeredAt: string | null = new Date().toISOString()) {
  return {
    lane: 'owner',
    message: {
      id: ID, chatId: Number(CHAT), sender: 'assistant', messageType: 'standard', text: QUESTION, answeredAt,
      answerPayload: { callbackData: 'u:archive', buttonText: 'Archive it', answeredByUserId: TAP_OWNER },
      ...person,
    },
    messageOptions: OPTIONS,
  }
}
/** The update stream's hydrated buttons_answered: a flat payload with humanPrincipal top level beside answerPayload. */
function streamUpdate(person: Record<string, unknown>) {
  return {
    seq: 18, kind: 'buttons_answered', chatId: Number(CHAT), messageId: ID,
    payload: {
      messageId: ID, chatId: Number(CHAT), sender: 'assistant', messageType: 'standard', text: QUESTION,
      answeredAt: new Date().toISOString(),
      answerPayload: { callbackData: 'u:archive', buttonText: 'Archive it', answeredByUserId: TAP_OWNER },
      ...person,
    },
  }
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

/** The real poll and stream tap sites of server.ts (announcePostedButtonAnswer, the history loop, applyStreamButtonsAnswered). */
function rig(read: (path: string, opts: unknown) => Promise<unknown>) {
  const notes: Array<{ params: { content: string; meta: Record<string, string> } }> = []
  const postedButtons = createPostedButtons()
  const scope: Record<string, unknown> = {
    ...plan, ...stream, ...text, ...permission, ...inbound, ...card,
    BUTTON_PROMPT_FAST_WINDOW_MS, isBrowserDownloadCard, selectClickTransitions,
    USER_ID: TAP_OWNER, ASSISTANT_ID: '42', FORWARD_CACHE_MAX: 500,
    postedButtonCards: new Map(), announcedClickIds: new Set<number>(), recentButtonPrompts: new Map(),
    chatUnansweredButtons: new Map(), postedButtons, openPlansByChat: new Map(),
    bgosGet: read, updateDrainMode: false, lockHeld: true,
    humanMessageEdits: { isChatDeleted: () => false },
    lanesOnForThisAgent: false, chatOwnership: { isOthers: () => false }, groupChatIds: new Set<string>(), meetingChatIds: new Set<string>(),
    ownerAnnounceRefused, ownerLaneVerdict, noteLaneMisroute: () => {},
    routeGroupStreamTap: () => false, routeGroupPollTaps: () => undefined, groupTakesRowTap: () => false,
    sleepMs: async () => {}, TAP_ROW_READ_WAITS_MS: [0, 1, 1, 1],
    log: () => {}, trackMessageOperation: (op: () => Promise<void>) => op(),
    mcp: { notification: async (note: (typeof notes)[number]) => { notes.push(note) } },
    privateTurns: createPrivateTurnTracker({ ownerUserId: TAP_OWNER }), privateTapCardNoting: privateTapCard, isHumanClick,
    settlePlan: () => {},
    loginMethodCard: null, loginController: { button: () => 'ignored' },
    streamAuthority: null, askTracker: { askIdOf: () => null, trackedMessageIds: () => new Set() },
    pendingLoginMethodCard: () => null, announceCompleteAsks: () => {},
    pendingPermissions: new Map(), senderUserIdOf: () => TAP_OWNER, PERMISSION_CLICK_RE: /^ea:/,
    openCardStore: { add: () => {}, remove: () => {}, flushIfDirty: () => false },
    OPEN_CARD_STALE_ANSWER_MS: 24 * 60 * 60 * 1000,
    readFailureStatus: () => null,
    buildUnreadableCardNotice: () => ({ content: '', meta: {} }),
  }
  scope.channelNotify = channelNotifyFor(() => scope.mcp as never)
  const pageStart = source.indexOf('    const prevUnanswered = chatUnansweredButtons.get(chatId)')
  const pageEndLine = '    chatUnansweredButtons.set(chatId, nextUnanswered)'
  const pageEnd = source.indexOf(pageEndLine, pageStart) + pageEndLine.length
  assert.ok(pageStart > 0 && pageEnd > pageStart)
  const js = ts.transpileModule([
    'holdButtonCard', 'announceTapFromRow', 'notePostedButtonCard', 'settlePostedButtonCard', 'hasPendingPostedButtonCard',
    'readPostedButtonCard', 'announcePostedButtonAnswer', 'rememberAnnouncedClick',
    'foreignPlanTap', 'applyPlanAnswer', 'applyStreamButtonsAnswered', 'tapRefusedHere',
  ].map(declaration).join('\n') + `\nfunction pollPage(data) { const chatId = '${CHAT}'; const lastSeen = 102;\n${source.slice(pageStart, pageEnd)}\n}`,
  { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText
  const api = new Function(...Object.keys(scope), `${js}\nreturn { notePostedButtonCard, applyStreamButtonsAnswered, pollPage }`)(...Object.values(scope))
  return {
    api, notes,
    /** The reply tool posted the card: its buttons as posted, and (with `receipt`) the open card the poll recovers. */
    post(receipt: boolean) {
      postedButtons.note(ID, OPTIONS, QUESTION)
      if (receipt) api.notePostedButtonCard(CHAT, ID)
    },
  }
}

const SITES = ['the open card read (announcePostedButtonAnswer)', 'the history transition loop', 'the update stream (applyStreamButtonsAnswered)'] as const
async function drive(site: (typeof SITES)[number], person: Record<string, unknown>) {
  if (site === 'the history transition loop') {
    const h = rig(async () => ({ messages: [] }))
    h.post(false)
    h.api.pollPage({ messages: [row(person, null)] })
    h.api.pollPage({ messages: [row(person)] })
    await flush()
    return h.notes
  }
  if (site === 'the update stream (applyStreamButtonsAnswered)') {
    const h = rig(async () => ({ messages: [] }))
    h.post(false)
    h.api.applyStreamButtonsAnswered(streamUpdate(person))
    await flush()
    return h.notes
  }
  const h = rig(async () => ({ messages: [row(person)] }))
  h.post(true)
  await flush()
  return h.notes
}

for (const site of SITES.slice(0, 2)) {
  test(`P1 server.ts, ${site}, stock install: an owner stamped machine credential tap (humanPrincipal false) opens no private turn`, async () => {
    await withStreamEnv(undefined, async () => {
      assert.equal(isHumanClick(row({ humanPrincipal: false }).message), false, 'the row says no person tapped')
      const notes = await drive(site, { humanPrincipal: false })
      assert.equal(notes.length, 1, 'announced once')
      assert.doesNotMatch(notes[0].params.content, TOKEN, 'no private turn token on a tap no person gave')
      assert.equal(notes[0].params.meta.user_id, TAP_OWNER, 'still the owner stamped tap it was')
    })
  })
}

for (const site of SITES) {
  test(`P7 server.ts, ${site}, stock install: the owner's tap as a person (humanPrincipal true) opens a private turn`, async () => {
    await withStreamEnv(undefined, async () => {
      const notes = await drive(site, { humanPrincipal: true })
      assert.equal(notes.length, 1, 'announced once')
      assert.match(notes[0].params.content, TOKEN, 'a private turn token')
      assert.ok(!notes[0].params.content.includes(PRIVATE_UNTRACKED_TAG), 'not noted as someone else\'s')
    })
  })

  test(`P7 server.ts, ${site}, stock install: a tap whose person flag is false, absent or the string 'true' opens none`, async () => {
    await withStreamEnv(undefined, async () => {
      for (const person of NOT_A_PERSON) {
        const notes = await drive(site, person)
        assert.equal(notes.length, 1, `${JSON.stringify(person)}: announced once`)
        assert.doesNotMatch(notes[0].params.content, TOKEN, `${JSON.stringify(person)}: no private turn`)
      }
    })
  })
}
