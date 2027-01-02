/**
 * The account card against a server that is away, with REAL requests: a real server on this computer, the real fetch of the
 * runtime the test runs on, and the errors that one throws. The daemon runs on bun, so test/account-card-outage.bun.test.ts
 * runs every case there; test/account-card.test.ts runs the same cases on node. Only the clock is pretended.
 */
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createAccountCardIntake, findAccountCardRow, noticeArrived } from '../../lib/account-card.ts'
import { boundedFetch } from '../../lib/bounded-fetch.ts'
import { loginToken } from '../../lib/watcher-account.mjs'
import { LOGIN_B } from './account-screens.ts'
import { memoryFs } from './memory-fs.ts'

/** How a server can be away. The first three never get the request; of the others nobody here can know. */
export const AWAY = ['refused', 'unknown name', 'unknown name, https', 'answers 503', 'never answers', 'drops the connection'] as const
export type Away = (typeof AWAY)[number]
/** How a server that answers every read can fail a send: whether it took the message, nobody here can know. */
export const AWAY_ON_SEND = ['answers 503', 'never answers', 'drops the connection'] as const satisfies readonly Away[]
export type AwayOnSend = (typeof AWAY_ON_SEND)[number]

const USER = '7'
const CHAT = 12
const PID = 42
const MINUTE_MS = 60_000
/** As the daemon's own deadline, only shorter. */
const DEADLINE_MS = 60

type Row = { id: number; chatId: number; sender: string; text: string; answeredAt?: string; humanPrincipal?: boolean; answerPayload?: { callbackData: string } }
type Stored = { message: Row; messageOptions: { messageId: number; callbackData: string }[] }

class HttpStatus extends Error {
  constructor(readonly status: number) { super(`HTTP ${status}`) }
}

export async function outageRig() {
  const stored: Stored[] = []
  const state = {
    away: null as Away | null,
    /** The server answers every read, and fails so many sends this way. `stores`: it takes the message all the same. */
    sends: null as { how: AwayOnSend; stores: boolean; times: number } | null,
    /** The server stores the next message, and its answer never comes. */
    losesAnswer: false,
    outcome: 'answered', onCopy: (): void | Promise<void> => {}, now: Date.UTC(2026, 0, 2),
    /** Runs once, right after the server answered the look that comes before a card or a notice. */
    afterReach: null as (() => Promise<void>) | null,
    /** How many sends came to the server. */
    posts: 0,
  }
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const away = state.away ?? (req.method === 'POST' ? state.sends?.how : null)
    const store = () => {
      const sent = JSON.parse(body) as { text: string; options?: { callbackData: string }[] }
      const id = 201 + stored.length
      stored.push({ message: { id, chatId: CHAT, sender: 'assistant', text: sent.text }, messageOptions: (sent.options ?? []).map(({ callbackData }) => ({ messageId: id, callbackData })) })
      return id
    }
    if (req.method === 'POST') {
      state.posts++
      if (!state.away && state.sends?.stores) store()
      if (!state.away && state.sends && --state.sends.times <= 0) state.sends = null
    }
    if (away === 'drops the connection') return void res.destroy()
    if (away === 'never answers') return
    const json = (value: unknown, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' }).end(JSON.stringify(value))
    if (away) return json({}, 503)
    if (req.method === 'GET') {
      const url = new URL(req.url!, 'http://server')
      const after = Number(url.searchParams.get('afterId') ?? 0)
      const before = Number(url.searchParams.get('beforeId') ?? Number.MAX_SAFE_INTEGER)
      const limit = Number(url.searchParams.get('limit') ?? 50)
      // As the real one: the newest `limit` rows of what is asked for, oldest first.
      const rows = stored.filter(({ message }) => message.id > after && message.id < before)
      return json({ messages: rows.slice(-limit), hasMore: rows.length > limit })
    }
    const id = store()
    if (state.losesAnswer) {
      state.losesAnswer = false
      return void res.destroy()
    }
    return json({ message: { id } })
  }
  let server = createServer((req, res) => void handle(req, res).catch(() => res.destroy()))
  const listen = (port: number) => new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve())
  })
  await listen(0)
  const { port } = server.address() as AddressInfo
  const stop = () => new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  })
  const goAway = async (how: Away) => {
    if (how === 'refused') await stop()
    state.away = how
  }
  const comeBack = async () => {
    if (state.away === 'refused') {
      server = createServer((req, res) => void handle(req, res).catch(() => res.destroy()))
      await listen(port)
    }
    state.away = null
  }

  const call = (path: string, init?: RequestInit) => {
    const base = state.away === 'unknown name' ? 'http://no-such-server.invalid' : state.away === 'unknown name, https' ? 'https://no-such-server.invalid' : `http://127.0.0.1:${port}`
    return boundedFetch({ url: `${base}${path}`, init, timeoutMs: DEADLINE_MS * ((state.away ?? (init?.method === 'POST' ? state.sends?.how : null)) === 'never answers' ? 1 : 100), label: path }, async (response) => {
      if (!response.ok) throw new HttpStatus(response.status)
      return await response.json() as any
    })
  }
  const failures = new Set<string>()
  /** As sendAccountNotice in server.ts. */
  const send = async (_chat: string, text: string, button?: { text: string; callbackData: string }) => {
    try {
      const answer = await call('/send-message', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, ...(button ? { options: [button] } : {}) }) })
      return answer.message.id as number
    } catch (err) {
      failures.add(String((err as { code?: unknown }).code ?? ((err as Error).cause as { code?: unknown } | undefined)?.code ?? err))
      if ([400, 401, 403, 404, 422, 429].includes((err as HttpStatus).status)) return 'rejected' as const
      throw err
    }
  }
  const fs = memoryFs()
  const session = { sessionId: '0f6a3c2e-1b4d-4e8f-9a7b-5c6d7e8f9a0b', sessionGeneration: 'a'.repeat(32) }
  const ask = (over: Record<string, unknown> = {}) => fs.writeFile('/agent/account-stop.json', JSON.stringify({
    schemaVersion: 1, ...session, frame: 'f'.repeat(64), validFrom: 0, key: 'a'.repeat(32), actionable: true, login: loginToken(LOGIN_B), claudePid: PID, ...over,
  }))
  const copies: string[] = []
  const intake = () => createAccountCardIntake({
    dir: '/agent', fs, now: () => state.now, ownerId: USER, ownerChat: () => String(CHAT), agentName: () => 'Ava',
    login: () => LOGIN_B, claude: () => PID, session: () => session, log: () => {},
    reach: async () => {
      const { messages } = await call('/messages?limit=1') as { messages: Stored[] }
      const then = state.afterReach
      state.afterReach = null
      await then?.()
      return messages[0]?.message.id ?? 0
    },
    said: (_chat, text, after) => noticeArrived(text, after, async (before) => {
      const { messages, hasMore } = await call(`/messages?afterId=${after}${before === null ? '' : `&beforeId=${before}`}&limit=3`) as { messages: Stored[]; hasMore: boolean }
      return { rows: messages.map(({ message }) => message), mayHaveOlder: hasMore }
    }),
    post: send,
    notify: async (chat, text) => { if (await send(chat, text) === 'rejected') return 'rejected' },
    findCard: async (_chat, callbackData) => findAccountCardRow<Row>((await call('/messages?limit=100')).messages, callbackData),
    readMessage: async (_chat, id) => (await call(`/messages?afterId=${id - 1}&beforeId=${id + 1}&limit=1`)).messages[0]?.message ?? null,
    copy: async (key) => {
      copies.push(key)
      await state.onCopy()
      return { outcome: state.outcome }
    },
  })
  let daemon = intake()
  /** The daemon's own polls, one every ten seconds, for so many minutes. A tick that fails is logged there, and the next one comes. */
  const pass = async (minutes: number) => {
    for (const until = state.now + minutes * MINUTE_MS; state.now < until; state.now += 10_000) await daemon.tick().catch(() => {})
  }
  const cards = () => stored.filter(({ messageOptions }) => messageOptions.length)
  return {
    state, stored, copies, failures, goAway, comeBack, ask, pass, cards,
    notices: () => stored.filter(({ message, messageOptions }) => message.sender === 'assistant' && !messageOptions.length).map(({ message }) => message.text),
    /** So many messages of the owner. */
    chatter: (count: number) => {
      for (let i = 0; i < count; i++) stored.push({ message: { id: 201 + stored.length, chatId: CHAT, sender: 'user', text: 'Are you there?' }, messageOptions: [] })
    },
    restart: () => { daemon = intake() },
    tap: () => {
      const { message, messageOptions } = cards().at(-1)!
      Object.assign(message, { answeredAt: new Date(state.now).toISOString(), humanPrincipal: true, answerPayload: { answeredByUserId: USER, callbackData: messageOptions[0]!.callbackData } })
    },
    close: stop,
  }
}

type Rig = Awaited<ReturnType<typeof outageRig>>
const withRig = async (run: (h: Rig) => Promise<void>) => {
  const h = await outageRig()
  try {
    await run(h)
  } finally {
    await h.close().catch(() => {})
  }
}

/** Every case, by name: each is one test, on bun and on node. */
export const OUTAGE_CASES: Record<string, () => Promise<void>> = {}

for (const how of AWAY) {
  OUTAGE_CASES[`the server ${how === 'refused' ? 'refuses the connection' : `is away (${how})`} as the question comes up: one card once it is back, which still works`] = () => withRig(async (h) => {
    await h.goAway(how)
    h.ask()
    await h.pass(30)
    assert.deepEqual([h.cards().length, h.notices()], [0, []])
    h.restart()
    await h.pass(30)
    await h.comeBack()
    await h.pass(2)
    assert.equal(h.cards().length, 1, 'the card came within two minutes')
    await h.pass(60)
    h.restart()
    await h.pass(5)
    assert.deepEqual([h.cards().length, h.notices(), h.copies], [1, [], []], 'one card, nothing else, and no key by itself')
    h.tap()
    await h.pass(1)
    assert.deepEqual([h.copies.length, h.notices()], [1, []], 'the owner\'s own tap on it is taken')
  })
  OUTAGE_CASES[`the server goes away (${how}) before a notice that is owed: the owner hears it once, once it is back`] = () => withRig(async (h) => {
    h.ask()
    await h.pass(1)
    h.state.outcome = 'no_question'
    h.state.onCopy = () => h.goAway(how)
    h.tap()
    await h.pass(30)
    assert.deepEqual([h.copies.length, h.notices()], [1, []])
    h.restart()
    await h.pass(30)
    await h.comeBack()
    await h.pass(2)
    assert.equal(h.notices().length, 1)
    assert.match(h.notices()[0]!, /could not confirm.*Open the agent window/)
    await h.pass(60)
    assert.deepEqual([h.cards().length, h.notices().length, h.copies.length], [1, 1, 1])
  })
  OUTAGE_CASES[`the server is away (${how}) while the question cannot be offered as a card: the owner is told once, once it is back`] = () => withRig(async (h) => {
    await h.goAway(how)
    h.ask({ actionable: false })
    await h.pass(60)
    await h.comeBack()
    await h.pass(2)
    assert.equal(h.notices().length, 1)
    assert.match(h.notices()[0]!, /^Ava may be waiting on/)
    await h.pass(60)
    assert.deepEqual([h.cards().length, h.notices().length, h.copies], [0, 1, []])
  })
}

OUTAGE_CASES['the connection fails between the look at the server and the card: what never left is sent again, what may have arrived is not'] = async () => {
  for (const how of AWAY) {
    await withRig(async (h) => {
      // The server answers the look, and is away for the very next request.
      const never = how === 'refused' || how.startsWith('unknown name')
      h.state.afterReach = () => h.goAway(how)
      h.ask()
      await h.pass(30)
      assert.equal(h.failures.size, 1, `${how}: the card itself was tried`)
      await h.comeBack()
      await h.pass(60)
      assert.deepEqual([h.cards().length, h.notices().length, h.copies], [never ? 1 : 0, never ? 0 : 1, []], `${how}: ${[...h.failures]}`)
      if (!never) assert.match(h.notices()[0]!, /could not verify delivery.*Open the agent window/)
    })
  }
}

OUTAGE_CASES['the server took the card and its answer was lost: no second card, no notice, and the tap on it is taken'] = () => withRig(async (h) => {
  h.state.losesAnswer = true
  h.ask()
  await h.pass(30)
  h.restart()
  await h.pass(30)
  assert.deepEqual([h.cards().length, h.notices()], [1, []])
  h.tap()
  await h.pass(1)
  assert.deepEqual([h.copies.length, h.cards().length], [1, 1])
})

OUTAGE_CASES['the server took a notice and its answer was lost: it is not said twice'] = () => withRig(async (h) => {
  h.ask()
  await h.pass(1)
  h.state.outcome = 'no_question'
  h.state.onCopy = () => { h.state.losesAnswer = true }
  h.tap()
  await h.pass(60)
  h.restart()
  await h.pass(60)
  assert.deepEqual([h.notices().length, h.cards().length, h.copies.length], [1, 1, 1])
})

for (const how of AWAY_ON_SEND) {
  for (const stores of [false, true]) {
    OUTAGE_CASES[`the server answers every read and fails the sends (${how}${stores ? ', and takes them all the same' : ''}), once or for a while: the owner hears of the stop, once`] = async () => {
      // `actionable`: the card's own send fails first, and then the notice that says so. Without it the one notice there is.
      for (const actionable of [true, false]) {
        for (const times of [actionable ? 2 : 1, Infinity]) {
          await withRig(async (h) => {
            const what = JSON.stringify({ actionable, 'for a while': times === Infinity })
            h.state.sends = { how, stores, times }
            h.ask({ actionable })
            for (let minute = 0; minute < 12; minute++) {
              await h.pass(1)
              // The chat goes on meanwhile: what is looked for is not on the newest page.
              h.chatter(2)
              // A stop that cannot be offered is told after three minutes.
              if (minute >= 4 && minute % 3 === 0) h.restart()
            }
            assert.ok(h.state.posts >= 1, `${what}: a send was tried`)
            h.state.sends = null
            await h.pass(3)
            h.restart()
            await h.pass(12)
            // A card the server took is a card: then nothing else is said.
            const card = actionable && stores
            assert.deepEqual([h.cards().length, h.notices().length, h.copies], [card ? 1 : 0, card ? 0 : 1, []], what)
            if (!card) assert.match(h.notices()[0]!, actionable ? /could not verify delivery.*Open the agent window/ : /^Ava may be waiting on/)
          })
        }
      }
    }
  }
}
