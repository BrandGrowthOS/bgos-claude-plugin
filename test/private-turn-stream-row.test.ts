/**
 * H1 (review rvtapstream3): the owner's in person tap on the update stream opens a private turn again, judged on the
 * card's own row, never on the stream's payload.
 *
 * The backend's hydrated buttons_answered payload is `{ ...aux, answeredAt, humanPrincipal, answerPayload }`, written
 * with no aux, so it never carries the card's text (and no envelope: no messageId, chatId or sender in the payload).
 * Since the G2 rule (a blank text is a rewrite), the stream's view of that text is always '', never the text posted, so
 * with BGOS_UPDATE_STREAM=true every real owner tap the stream claimed first opened no private turn, and the poll then
 * skipped the claimed id. Every stream fixture in the lane's tests carried `text`, which is why nothing caught it.
 *
 * The fix: a stream tap on a card this daemon posted and noted (notePostedButtonCard) is not announced from the stream
 * payload, nor is one on any other card when the payload has no text to quote. The stream hands the id to the open card path's own read (readPostedButtonCard, one GET by id), which
 * judges the row's own text, person flag and stamp, with the 90 s window counted from the row's answeredAt, and the
 * shared claim set keeps one announce per tap. Only when that read keeps failing (and the card is still open and unclaimed) is
 * the tap announced from the stream payload, and then never as a private turn.
 *
 * These run the shipping server.ts slices (readPostedButtonCard, announcePostedButtonAnswer, the history page and
 * applyStreamButtonsAnswered), transpiled in memory, with the real lib/ modules and the real private turn tracker.
 *
 * Run with: npx tsx --test test/private-turn-stream-row.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { channelNotifyFor } from './helpers/channel-notify.ts'
import { PRIVATE_UNTRACKED_TAG, createPostedButtons, createPrivateTurnTracker, privateTapCard } from '../lib/private-turn.mjs'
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
const CHAT = '601'
const ID = 2002
const OWNER = 'user_streamrow1'
const QUESTION = 'Archive the launch card?'
const OPTIONS = [{ text: 'Archive it', callbackData: 'u:archive' }]

/** Runs `body` with BGOS_UPDATE_STREAM as given (the stream is on only for exactly 'true'), then puts it back. */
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

const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
function declaration(name: string): string {
  const start = source.search(new RegExp(`\\n(?:async )?function ${name}\\(`))
  assert.ok(start >= 0, `missing ${name}`)
  return source.slice(start, source.indexOf('\n}\n', start) + 3)
}

type RowOpts = { answeredAt?: string | null, tapper?: string, text?: string | null, noText?: boolean }
/** The card's row as the backend serves it on a GET by id: the person flag top level, beside the answer payload. */
function row(person: Record<string, unknown>, o: RowOpts = {}) {
  const message: Record<string, unknown> = {
    id: ID, chatId: Number(CHAT), sender: 'assistant', messageType: 'standard',
    answeredAt: o.answeredAt === undefined ? new Date().toISOString() : o.answeredAt,
    answerPayload: { callbackData: 'u:archive', buttonText: 'Archive it', answeredByUserId: o.tapper ?? OWNER },
    ...person,
  }
  if (!o.noText) message.text = 'text' in o ? o.text : QUESTION
  return { lane: 'owner', message, messageOptions: OPTIONS }
}
/**
 * The update stream's buttons_answered exactly as the backend writes it (agent-update-hydration, message.service):
 * `{ answeredAt, humanPrincipal, answerPayload }` and nothing else. No card text, no envelope.
 */
function realStreamUpdate(person: Record<string, unknown>, answeredAt = new Date().toISOString()) {
  return {
    seq: 19, kind: 'buttons_answered', chatId: Number(CHAT), messageId: ID,
    payload: { answeredAt, ...person, answerPayload: { callbackData: 'u:archive', buttonText: 'Archive it', answeredByUserId: OWNER } },
  }
}
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise<void>((resolve) => setImmediate(resolve)) }

/**
 * The real tap sites of server.ts. `state.row` is what the card's GET by id returns now (null: the card is gone),
 * `state.fail` makes that read throw, and `state.reads` counts the reads.
 */
function rig() {
  const notes: Array<{ params: { content: string; meta: Record<string, string> } }> = []
  const postedButtons = createPostedButtons()
  const state: { row: unknown, fail: Error | null, failTimes: number, reads: number } = { row: row({ humanPrincipal: true }, { answeredAt: null }), fail: null, failTimes: 0, reads: 0 }
  const scope: Record<string, unknown> = {
    ...plan, ...stream, ...text, ...permission, ...inbound, ...card,
    BUTTON_PROMPT_FAST_WINDOW_MS, isBrowserDownloadCard, selectClickTransitions,
    USER_ID: OWNER, ASSISTANT_ID: '42', FORWARD_CACHE_MAX: 500,
    postedButtonCards: new Map(), announcedClickIds: new Set<number>(), recentButtonPrompts: new Map(),
    chatUnansweredButtons: new Map(), postedButtons, openPlansByChat: new Map(),
    bgosGet: async () => {
      state.reads++
      if (state.fail) throw state.fail
      if (state.failTimes-- > 0) throw new Error('GET 502: ')
      return { messages: state.row ? [state.row] : [] }
    },
    updateDrainMode: false, lockHeld: true,
    humanMessageEdits: { isChatDeleted: () => false },
    lanesOnForThisAgent: false, chatOwnership: { isOthers: () => false }, groupChatIds: new Set<string>(), meetingChatIds: new Set<string>(),
    ownerAnnounceRefused, ownerLaneVerdict, noteLaneMisroute: () => {},
    routeGroupStreamTap: () => false, routeGroupPollTaps: () => undefined, groupTakesRowTap: () => false,
    sleepMs: async () => {}, TAP_ROW_READ_WAITS_MS: [0, 1, 1, 1],
    log: () => {}, trackMessageOperation: (op: () => Promise<void>) => op(),
    mcp: { notification: async (note: (typeof notes)[number]) => { notes.push(note) } },
    privateTurns: createPrivateTurnTracker({ ownerUserId: OWNER }), privateTapCardNoting: privateTapCard, isHumanClick,
    settlePlan: () => {},
    loginMethodCard: null, loginController: { button: () => 'ignored' },
    streamAuthority: null, askTracker: { askIdOf: () => null, trackedMessageIds: () => new Set() },
    pendingLoginMethodCard: () => null, announceCompleteAsks: () => {},
    pendingPermissions: new Map(), senderUserIdOf: () => OWNER, PERMISSION_CLICK_RE: /^ea:/,
    openCardStore: { add: () => {}, remove: () => {}, flushIfDirty: () => false },
    OPEN_CARD_STALE_ANSWER_MS: 24 * 60 * 60 * 1000,
    readFailureStatus: (err: unknown) => (err as { status?: number }).status ?? null,
    buildUnreadableCardNotice: () => ({ content: '[card_unreadable]', meta: {} }),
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
    api, notes, state, scope,
    /** The reply tool posted the card: its buttons as posted, and (with `receipt`) notePostedButtonCard, as server.ts does. */
    async post(receipt = true) {
      postedButtons.note(ID, OPTIONS, QUESTION)
      if (receipt) api.notePostedButtonCard(CHAT, ID)
      await flush()
      assert.equal(notes.length, 0, 'the read at post time finds the card open and announces nothing')
    },
  }
}

test('H1 the owner\'s in person stream tap, as the backend sends it (no text, no envelope), on a card posted and noted here: one announce, a private turn, judged on the row', async () => {
  await withStreamEnv('true', async () => {
    const h = rig()
    await h.post()
    const readsBefore = h.state.reads
    h.state.row = row({ humanPrincipal: true })
    h.api.applyStreamButtonsAnswered(realStreamUpdate({ humanPrincipal: true }))
    await flush()
    assert.equal(h.notes.length, 1, 'announced once')
    assert.match(h.notes[0].params.content, TOKEN, 'a private turn token: the owner\'s own tap in person opens a turn')
    assert.ok(!h.notes[0].params.content.includes(PRIVATE_UNTRACKED_TAG), 'not noted as someone else\'s')
    assert.match(h.notes[0].params.content, /Original question: Archive the launch card\?/, 'announced off the row, which has the card text')
    assert.equal(h.state.reads - readsBefore, 1, 'one GET by id for the tap')
  })
})

test('H1 a card rewritten or blanked after it was posted still opens none on the stream: the row\'s own text is judged', async () => {
  await withStreamEnv('true', async () => {
    const rewrites: RowOpts[] = [{ text: 'Archive every card?' }, { text: '' }, { text: '   ' }, { text: null }, { noText: true }, { text: `${QUESTION} ` }]
    for (const rewrite of rewrites) {
      const h = rig()
      await h.post()
      h.state.row = row({ humanPrincipal: true }, rewrite)
      h.api.applyStreamButtonsAnswered(realStreamUpdate({ humanPrincipal: true }))
      await flush()
      assert.equal(h.notes.length, 1, `${JSON.stringify(rewrite)}: announced once`)
      assert.doesNotMatch(h.notes[0].params.content, TOKEN, `${JSON.stringify(rewrite)}: no private turn`)
    }
  })
})

test('H1 a machine credential\'s stream tap still opens none: the row\'s person flag decides, whatever the stream payload says', async () => {
  await withStreamEnv('true', async () => {
    for (const rowPerson of [{ humanPrincipal: false }, {}, { humanPrincipal: 'true' }]) {
      for (const wirePerson of [rowPerson, { humanPrincipal: true }]) {
        const h = rig()
        await h.post()
        h.state.row = row(rowPerson)
        h.api.applyStreamButtonsAnswered(realStreamUpdate(wirePerson))
        await flush()
        const label = `row ${JSON.stringify(rowPerson)}, stream ${JSON.stringify(wirePerson)}`
        assert.equal(h.notes.length, 1, `${label}: announced once`)
        assert.doesNotMatch(h.notes[0].params.content, TOKEN, `${label}: no private turn`)
        assert.equal(h.notes[0].params.meta.user_id, OWNER, `${label}: still the owner stamped tap it was`)
      }
    }
  })
})

test('H1 a tap the backend stamped for someone else opens none on the stream, judged on the row', async () => {
  await withStreamEnv('true', async () => {
    const h = rig()
    await h.post()
    h.state.row = row({ humanPrincipal: true }, { tapper: 'user_someoneelse' })
    h.api.applyStreamButtonsAnswered(realStreamUpdate({ humanPrincipal: true }))
    await flush()
    assert.equal(h.notes.length, 1, 'announced once')
    assert.doesNotMatch(h.notes[0].params.content, TOKEN, 'no private turn')
  })
})

test('H1 the 90 s window counts from the row\'s answeredAt: 89 s late opens, 91 s late is announced with no turn', async () => {
  await withStreamEnv('true', async () => {
    for (const [lateMs, opens] of [[89_000, true], [91_000, false]] as const) {
      const h = rig()
      await h.post()
      const answeredAt = new Date(Date.now() - lateMs).toISOString()
      h.state.row = row({ humanPrincipal: true }, { answeredAt })
      h.api.applyStreamButtonsAnswered(realStreamUpdate({ humanPrincipal: true }, answeredAt))
      await flush()
      assert.equal(h.notes.length, 1, `${lateMs} ms: announced once`)
      assert.equal(TOKEN.test(h.notes[0].params.content), opens, `${lateMs} ms late: ${opens ? 'a turn' : 'no turn'}`)
    }
  })
})

test('H1 one tap, one announce: the stream twice and the poll page after, or the poll first and the stream after, give one announce and at most one turn', async () => {
  await withStreamEnv('true', async () => {
    const h = rig()
    await h.post()
    h.state.row = row({ humanPrincipal: true })
    h.api.applyStreamButtonsAnswered(realStreamUpdate({ humanPrincipal: true }))
    h.api.applyStreamButtonsAnswered(realStreamUpdate({ humanPrincipal: true }))
    await flush()
    h.api.pollPage({ messages: [row({ humanPrincipal: true })] })
    h.api.applyStreamButtonsAnswered(realStreamUpdate({ humanPrincipal: true }))
    await flush()
    assert.equal(h.notes.length, 1, 'stream first: one announce')
    assert.equal(h.notes.filter((n) => TOKEN.test(n.params.content)).length, 1, 'stream first: one turn')

    const p = rig()
    await p.post()
    p.api.pollPage({ messages: [row({ humanPrincipal: true }, { answeredAt: null })] })
    p.api.pollPage({ messages: [row({ humanPrincipal: true })] })
    await flush()
    p.state.row = row({ humanPrincipal: true })
    p.api.applyStreamButtonsAnswered(realStreamUpdate({ humanPrincipal: true }))
    await flush()
    assert.equal(p.notes.length, 1, 'poll first: one announce')
    assert.equal(p.notes.filter((n) => TOKEN.test(n.params.content)).length, 1, 'poll first: one turn')
  })
})

test('H1 the row read fails: the tap is still announced once, from the stream, and never as a private turn', async () => {
  await withStreamEnv('true', async () => {
    const h = rig()
    await h.post()
    h.state.fail = new Error('socket hang up')
    h.api.applyStreamButtonsAnswered(realStreamUpdate({ humanPrincipal: true }))
    await flush()
    assert.equal(h.notes.length, 1, 'announced once though the read failed')
    assert.doesNotMatch(h.notes[0].params.content, TOKEN, 'no private turn on a tap no row was read for')
    h.state.fail = null
    h.state.row = row({ humanPrincipal: true })
    h.api.pollPage({ messages: [row({ humanPrincipal: true })] })
    h.api.applyStreamButtonsAnswered(realStreamUpdate({ humanPrincipal: true }))
    await flush()
    assert.equal(h.notes.length, 1, 'the poll and a stream replay after it announce nothing more')

    // Even a payload that did carry the card's text as posted (a backend that adds it one day) is not judged on the
    // wire when the row read failed: no turn.
    const w = rig()
    await w.post()
    w.state.fail = new Error('socket hang up')
    const update = realStreamUpdate({ humanPrincipal: true })
    w.api.applyStreamButtonsAnswered({ ...update, payload: { ...update.payload, text: QUESTION } })
    await flush()
    assert.equal(w.notes.length, 1, 'text on the wire, read failed: announced once')
    assert.doesNotMatch(w.notes[0].params.content, TOKEN, 'text on the wire, read failed: no private turn')
  })
})

test('a pushed tap whose row read fails once is announced from the row: with its question, and still the owner\'s private turn', async () => {
  await withStreamEnv('true', async () => {
    const h = rig()
    await h.post()
    h.state.row = row({ humanPrincipal: true })
    h.state.failTimes = 1
    h.api.applyStreamButtonsAnswered(realStreamUpdate({ humanPrincipal: true }))
    await flush()
    assert.equal(h.notes.length, 1, 'announced once')
    assert.match(h.notes[0].params.content, /Original question: Archive the launch card\?/)
    assert.match(h.notes[0].params.content, TOKEN, 'a failed read does not cost the owner their turn')
  })
})

test('a pushed tap whose row reads as unanswered is not lost: read again, then announced from the push with the question as posted', async () => {
  await withStreamEnv('true', async () => {
    const h = rig()
    await h.post()
    const readsBefore = h.state.reads
    h.api.applyStreamButtonsAnswered(realStreamUpdate({ humanPrincipal: true }))
    await flush()
    assert.equal(h.state.reads - readsBefore, 4, 'every read was tried')
    assert.equal(h.notes.length, 1, 'announced once')
    assert.match(h.notes[0].params.content, /Original question: Archive the launch card\?/, 'the question this daemon posted')
    assert.doesNotMatch(h.notes[0].params.content, TOKEN, 'no private turn on a tap no row shows')
  })
})

test('H1 the card is gone or not this daemon\'s to read (403, 404, 410): the pushed tap is announced at once, and opens no turn', async () => {
  await withStreamEnv('true', async () => {
    for (const status of [403, 404, 410]) {
      const h = rig()
      await h.post()
      h.state.fail = Object.assign(new Error(`HTTP ${status}`), { status })
      h.api.applyStreamButtonsAnswered(realStreamUpdate({ humanPrincipal: true }))
      await flush()
      assert.equal(h.notes.length, 1, `${status}: one line`)
      assert.match(h.notes[0].params.content, /\[button_clicked\] Clicked: Archive it/, `${status}: the tap itself, not that it cannot be read`)
      assert.ok(h.notes.every((n) => !TOKEN.test(n.params.content)), `${status}: no private turn`)
    }
  })
})

test('a pushed tap on a card this daemon did not post is read by its id too: announced once, with its question, and no turn', async () => {
  await withStreamEnv('true', async () => {
    const h = rig()
    h.state.row = row({ humanPrincipal: true })
    h.api.applyStreamButtonsAnswered(realStreamUpdate({ humanPrincipal: true }))
    await flush()
    assert.equal(h.state.reads, 1, 'one GET by id')
    h.api.pollPage({ messages: [row({ humanPrincipal: true })] })
    h.api.applyStreamButtonsAnswered(realStreamUpdate({ humanPrincipal: true }))
    await flush()
    assert.equal(h.notes.length, 1, 'announced once')
    assert.match(h.notes[0].params.content, /Original question: Archive the launch card\?/)
    assert.doesNotMatch(h.notes[0].params.content, TOKEN, 'no turn: nobody here posted this card')
  })
})

test('a pushed tap whose row says it is a question of ask_user_input, or a browser download card, is no button click', async () => {
  await withStreamEnv('true', async () => {
    for (const kind of [{ messageType: 'ask_user_input' }, { messageType: 'approval_request', approvalMeta: { tool: 'browser_gate', browser_gate: { kind: 'download' } } }]) {
      const h = rig()
      const r = row({ humanPrincipal: true })
      Object.assign(r.message, kind)
      h.state.row = r
      h.api.applyStreamButtonsAnswered(realStreamUpdate({ humanPrincipal: true }))
      await flush()
      h.api.applyStreamButtonsAnswered(realStreamUpdate({ humanPrincipal: true }))
      await flush()
      assert.equal(h.state.reads, 1, `${kind.messageType}: its row was read, once`)
      assert.equal(h.notes.length, 0, `${kind.messageType}: never announced as a click`)
    }
  })
})
