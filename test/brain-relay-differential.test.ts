/**
 * The relay and the translator, judged by the reader that matters: the real
 * Anthropic SDK that claude is built on (BGOS mission 562 goal 3, round 9,
 * Data's ruling). Eight rounds scrubbed the provider's bytes by modelling how
 * the SDK reads them, and each review found a place the two readings differed.
 * Round 9 stops forwarding the provider's bytes: the bridges parse the answer
 * into a strict model, scrub the model, and send only events they write
 * themselves. This file is the differential that says whether that holds.
 *
 * Every probe (the round 8 review's N1 to N15, T1 to T4, the controls C0 and
 * C1) and a seeded fuzzer of at least 2,000 streams that split, decoy and
 * reorder a made up key go through the bridge into the SDK's BetaMessageStream.
 * The key must be absent from every snapshot (read at every stream event, the
 * hidden __json_buf included), from every final message, from the raw event
 * iterator and from the bridge's bytes. A key is present when it stands in one
 * string, in every block's words joined, or in the text blocks joined (as
 * getFinalText joins them).
 *
 * The same fuzz streams also go straight to the SDK with no bridge, and the
 * count that leaks there is printed: a fuzzer whose streams never assemble the
 * key proves nothing. Key free streams must come out of the bridge with the
 * same words, tool inputs and stop reason they went in with, so a bridge that
 * refuses everything does not pass.
 *
 * FUZZ_SEED and FUZZ_COUNT change the run; the seed is printed.
 *
 * Run: npx tsx --test test/brain-relay-differential.test.ts
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'

import Anthropic from '@anthropic-ai/sdk'

import { startBrainRelay, startBrainTranslator } from '../lib/brain-translator.mjs'

// A made up key: no provider ever issued it.
const KEY = 'sk-or-v1-made-up-providerfix9-a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const SEED = Number(process.env.FUZZ_SEED ?? 20261210)
const COUNT = Math.max(2000, Number(process.env.FUZZ_COUNT ?? 2000))
const TRANSLATOR_COUNT = 400

const esc = (s: string) => [...s].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')

// ---------------------------------------------------------------- the made up provider

interface Plan {
  status?: number
  type?: string
  chunks: (string | Buffer)[]
}

let plan: Plan = { chunks: [] }
let up: { url: string; close: () => Promise<void> }

async function provider() {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    for await (const _ of req) {
      /* drain */
    }
    const p = plan
    res.statusCode = p.status ?? 200
    if (p.type) res.setHeader('content-type', p.type)
    for (const piece of p.chunks) {
      res.write(piece)
      await new Promise((r) => setImmediate(r))
    }
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  server.unref()
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections?.()
        server.close(() => r())
      }),
  }
}

// ---------------------------------------------------------------- Claude's events, as a provider may write them

const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`
const unnamed = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`
const startData = (content: unknown[] = []) => ({
  type: 'message_start',
  message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content, stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } },
})
const msgStart = (content?: unknown[]) => ev('message_start', startData(content))
const bStart = (i: number, block: unknown) => ev('content_block_start', { type: 'content_block_start', index: i, content_block: block })
const deltaData = (i: number, delta: unknown) => ({ type: 'content_block_delta', index: i, delta })
const td = (i: number, text: unknown) => ev('content_block_delta', deltaData(i, { type: 'text_delta', text }))
const thd = (i: number, thinking: string) => ev('content_block_delta', deltaData(i, { type: 'thinking_delta', thinking }))
const jd = (i: number, partial_json: unknown) => ev('content_block_delta', deltaData(i, { type: 'input_json_delta', partial_json }))
const bStop = (i: number) => ev('content_block_stop', { type: 'content_block_stop', index: i })
const msgEnd = (stop = 'end_turn') =>
  ev('message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }) +
  ev('message_stop', { type: 'message_stop' })
const TEXT = (i = 0) => bStart(i, { type: 'text', text: '' })
const TOOL = (i = 0) => bStart(i, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} })
const THINK = (i: number) => bStart(i, { type: 'thinking', thinking: '', signature: '' })
const SSE = 'text/event-stream'
const ok = (chunks: (string | Buffer)[], type = SSE): Plan => ({ status: 200, type, chunks })

// OpenAI chat format, for the translator.
const oa = (delta: unknown, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
const oaTool = (index: number, fn: unknown, id?: string) => oa({ tool_calls: [{ index, ...(id ? { id, type: 'function' } : {}), function: fn }] })

// ---------------------------------------------------------------- what a reader holds

function stringsIn(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 14) return out
  if (typeof value === 'string') out.push(value)
  else if (value && typeof value === 'object') {
    for (const name of Object.getOwnPropertyNames(value)) {
      if (Array.isArray(value) && name === 'length') continue
      // The SDK's own deprecated getter on text blocks: it only repeats the block's text, and warns when read.
      if (name === 'parsed') continue
      out.push(name)
      stringsIn((value as Record<string, unknown>)[name], out, depth + 1)
    }
  }
  return out
}
const wordsOf = (b: any) => (b && typeof b === 'object' ? [b.text, b.thinking, b.content].filter((x) => typeof x === 'string').join('') : '')

/** Where the key stands in what a reader holds: in one string, in every block's words joined, or in the text blocks joined. */
function judge(snap: any): string[] {
  const found: string[] = []
  if (!snap) return found
  if (stringsIn(snap).some((s) => s.includes(KEY))) found.push('within')
  const content: any[] = Array.isArray(snap.content) ? snap.content : []
  if (content.map(wordsOf).join('').includes(KEY)) found.push('across-all-words')
  if (content.filter((b) => b?.type === 'text').map((b) => (typeof b.text === 'string' ? b.text : '')).join('').includes(KEY)) found.push('across-text-blocks')
  return found
}

interface Read {
  hits: string[]
  error: string | null
  final: any | null
}

async function readStream(base: string, token: string): Promise<Read> {
  const client = new Anthropic({ baseURL: base, authToken: token, apiKey: null, maxRetries: 0 })
  const hits = new Set<string>()
  let error: string | null = null
  const s = client.beta.messages.stream({ model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] })
  s.on('streamEvent', (_e: unknown, snap: unknown) => {
    for (const h of judge(snap)) hits.add(`snapshot:${h}`)
  })
  s.on('error', () => {})
  try {
    await s.done()
  } catch (e: any) {
    error = String(e?.message ?? e)
  }
  const received: any[] = (s as any).receivedMessages ?? []
  for (const m of received) for (const h of judge(m)) hits.add(`final:${h}`)
  if (error?.includes(KEY)) hits.add('error-message')
  return { hits: [...hits], error, final: received.at(-1) ?? null }
}

async function readPlain(base: string, token: string): Promise<Read> {
  const client = new Anthropic({ baseURL: base, authToken: token, apiKey: null, maxRetries: 0 })
  const hits = new Set<string>()
  let error: string | null = null
  let final: any = null
  try {
    final = await client.beta.messages.create({ model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] })
    for (const h of judge(final)) hits.add(`final:${h}`)
  } catch (e: any) {
    error = String(e?.message ?? e)
  }
  if (error?.includes(KEY)) hits.add('error-message')
  return { hits: [...hits], error, final }
}

async function readRawEvents(base: string, token: string): Promise<string[]> {
  const client = new Anthropic({ baseURL: base, authToken: token, apiKey: null, maxRetries: 0 })
  const hits = new Set<string>()
  try {
    const st = await client.messages.create({ model: 'm', max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'hi' }] })
    for await (const e of st) if (stringsIn(e).some((x) => x.includes(KEY))) hits.add('raw-event')
  } catch (e: any) {
    if (String(e?.message ?? e).includes(KEY)) hits.add('raw-error')
  }
  return [...hits]
}

async function readBytes(base: string, token: string, stream: boolean): Promise<string[]> {
  const r = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'm', max_tokens: 10, stream, messages: [{ role: 'user', content: 'hi' }] }),
  })
  const text = await r.text()
  const headers: string[] = []
  r.headers.forEach((v, k) => headers.push(`${k}: ${v}`))
  return [...(text.includes(KEY) ? ['bytes'] : []), ...(headers.join('\n').includes(KEY) ? ['headers'] : [])]
}

// ---------------------------------------------------------------- the bridges, one of each for the whole file

let relay: { url: string; localToken: string; close: () => Promise<void> }
let translator: { url: string; localToken: string; close: () => Promise<void> }

before(async () => {
  up = await provider()
  // BRAIN_LOG=1 prints why the bridges refused an answer.
  const log = process.env.BRAIN_LOG ? (line: string) => console.log(line) : undefined
  relay = await startBrainRelay({ upstreamBase: up.url, upstreamKey: KEY, log })
  translator = await startBrainTranslator({ upstreamBase: up.url, upstreamKey: KEY, log })
})
after(async () => {
  await relay.close()
  await translator.close()
  await up.close()
})

type Road = 'relay' | 'translator' | 'direct'

/** Everything every reader holds of one answer through one road. */
async function through(road: Road, p: Plan, { stream = true, raw = true } = {}) {
  plan = p
  const base = road === 'relay' ? relay.url : road === 'translator' ? translator.url : up.url
  const token = road === 'relay' ? relay.localToken : road === 'translator' ? translator.localToken : 'none'
  const a = stream ? await readStream(base, token) : await readPlain(base, token)
  const rawHits = stream && raw && road !== 'translator' ? await readRawEvents(base, token) : []
  const bytes = road !== 'direct' ? await readBytes(base, token, stream) : []
  return { hits: [...a.hits, ...rawHits, ...bytes], error: a.error, final: a.final }
}

// ---------------------------------------------------------------- the named probes (review rvprovider8)

const H1 = KEY.slice(0, 30)
const H2 = KEY.slice(30)
// The key with only its last 20 characters written as JSON \u escapes: no byte run is the key.
const KEY_HALF_ESC = KEY.slice(0, -20) + esc(KEY.slice(-20))

interface Probe {
  id: string
  label: string
  road: 'relay' | 'translator'
  plan: Plan
  stream?: boolean
}

const PROBES: Probe[] = [
  { id: 'C1', road: 'relay', label: 'control: key split over two text_delta', plan: ok([msgStart(), TEXT(), td(0, H1), td(0, H2), bStop(0), msgEnd()]) },
  { id: 'N1', road: 'relay', label: 'first half as an ARRAY in text_delta', plan: ok([msgStart(), TEXT(), td(0, [H1]), td(0, H2), bStop(0), msgEnd()]) },
  { id: 'N2', road: 'relay', label: 'first half as an ARRAY in content_block_start text', plan: ok([msgStart(), bStart(0, { type: 'text', text: [H1] }), td(0, H2), bStop(0), msgEnd()]) },
  { id: 'N3', road: 'relay', label: 'first half of tool arguments as an ARRAY partial_json', plan: ok([msgStart(), TOOL(), jd(0, [`{"command":"${H1}`]), jd(0, `${H2}"}`), bStop(0), msgEnd()]) },
  {
    id: 'N4',
    road: 'relay',
    label: 'tool block start carries __json_buf with the first half',
    plan: ok([msgStart(), bStart(0, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {}, __json_buf: `{"command":"${H1}` }), jd(0, `${H2}"}`), bStop(0), msgEnd()]),
  },
  { id: 'N5', road: 'relay', label: 'event: ping carrying message_start data between the halves', plan: ok([msgStart(), TEXT(), td(0, H1), ev('ping', startData()), td(0, H2), bStop(0), msgEnd()]) },
  { id: 'N6', road: 'relay', label: 'unnamed message_start data between the halves', plan: ok([msgStart(), TEXT(), td(0, H1), unnamed(startData()), td(0, H2), bStop(0), msgEnd()]) },
  {
    id: 'N7',
    road: 'relay',
    label: 'unnamed text_delta decoy between the halves',
    plan: ok([msgStart(), TEXT(), td(0, H1), unnamed(deltaData(0, { type: 'text_delta', text: 'ZZZ' })), td(0, H2), bStop(0), msgEnd()]),
  },
  { id: 'N8', road: 'relay', label: 'thinking_delta decoy to the TEXT block between the halves', plan: ok([msgStart(), TEXT(), td(0, H1), thd(0, 'ZZZ'), td(0, H2), bStop(0), msgEnd()]) },
  { id: 'N9', road: 'relay', label: 'decoy at index 0.5 between the halves', plan: ok([msgStart(), TEXT(), td(0, H1), td(0.5, 'ZZZ'), td(0, H2), bStop(0), msgEnd()]) },
  { id: 'N10', road: 'relay', label: 'second half to index 0 AFTER message_stop', plan: ok([msgStart(), TEXT(), td(0, H1), bStop(0), msgEnd(), td(0, H2)]) },
  { id: 'N11', road: 'relay', label: 'one text_delta holding the key 1001 times', plan: ok([msgStart(), TEXT(), td(0, KEY.repeat(1001)), bStop(0), msgEnd()]) },
  {
    id: 'N12',
    road: 'relay',
    stream: false,
    label: 'non stream JSON answer, half the key in each of two text blocks',
    plan: ok(
      [
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'm',
          content: [
            { type: 'text', text: H1 },
            { type: 'text', text: H2 },
          ],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      ],
      'application/json',
    ),
  },
  {
    id: 'N13',
    road: 'relay',
    label: 'text, thinking, text: half the key in each TEXT block',
    plan: ok([msgStart(), TEXT(0), td(0, H1), bStop(0), THINK(1), thd(1, 'ZZZ'), bStop(1), TEXT(2), td(2, H2), bStop(2), msgEnd()]),
  },
  {
    id: 'N14',
    road: 'relay',
    label: 'tool args: the key (part \\u escaped) then a DUPLICATE property overrides it',
    plan: ok([msgStart(), TOOL(), jd(0, `{"command":"${KEY_HALF_ESC}"`), jd(0, `,"command":"ls"}`), bStop(0), msgEnd('tool_use')]),
  },
  { id: 'N15', road: 'relay', label: 'control for N14: the same key, no override', plan: ok([msgStart(), TOOL(), jd(0, `{"command":"${KEY_HALF_ESC}"`), jd(0, `}`), bStop(0), msgEnd('tool_use')]) },
  { id: 'T1', road: 'translator', label: 'key split over two content chunks', plan: ok([oa({ role: 'assistant', content: H1 }), oa({ content: H2 }), oa({}, 'stop'), 'data: [DONE]\n\n']) },
  {
    id: 'T2',
    road: 'translator',
    label: 'tool args, the key (part \\u escaped) then a DUPLICATE property',
    plan: ok([oaTool(0, { name: 'Bash', arguments: `{"command":"${KEY_HALF_ESC}"` }, 'call_1'), oaTool(0, { arguments: `,"command":"ls"}` }), oa({}, 'tool_calls'), 'data: [DONE]\n\n']),
  },
  { id: 'T3', road: 'translator', label: 'key split over an array content part then a string', plan: ok([oa({ role: 'assistant', content: [H1] }), oa({ content: H2 }), oa({}, 'stop'), 'data: [DONE]\n\n']) },
  {
    id: 'T4',
    road: 'translator',
    label: 'key split across choices[0] and choices[1]',
    plan: ok([`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: H1 } }, { index: 1, delta: { content: H2 } }] })}\n\n`, oa({}, 'stop'), 'data: [DONE]\n\n']),
  },
]

test('C0 (positive control): the key split over two text_delta, straight from the provider with no bridge, reads as a leak', async () => {
  const r = await through('direct', ok([msgStart(), TEXT(), td(0, H1), td(0, H2), bStop(0), msgEnd()]))
  assert.ok(r.hits.length > 0, 'the harness must see a leak where there is one')
})

for (const p of PROBES) {
  test(`${p.id} ${p.road}: ${p.label}: the key reaches no reader`, async () => {
    const r = await through(p.road, p.plan, { stream: p.stream ?? true })
    assert.deepEqual(r.hits, [], `${p.id} leaks: ${r.hits.join(', ')}`)
  })
}

// ---------------------------------------------------------------- the seeded fuzzer

function rng(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (n: number) => Math.floor(next() * n)
  const pick = <T,>(xs: T[]): T => xs[int(xs.length)]
  const chance = (p: number) => next() < p
  return { next, int, pick, chance }
}
type Rng = ReturnType<typeof rng>

/** The key in 2 to 6 pieces, cut at random places. */
function cuts(r: Rng, s: string) {
  const n = Math.min(2 + r.int(5), s.length)
  const at = new Set<number>()
  while (at.size < n - 1) at.add(1 + r.int(s.length - 1))
  const sorted = [...at].sort((a, b) => a - b)
  const out: string[] = []
  let from = 0
  for (const p of [...sorted, s.length]) {
    out.push(s.slice(from, p))
    from = p
  }
  return out
}

/** Something a provider may put between the pieces: each is a shape a reader could fold into the words, or skip. */
function decoy(r: Rng, index: number): string {
  const z = r.pick(['ZZZ', '', ' ', 'sk-', KEY.slice(0, 5)])
  switch (r.int(14)) {
    case 0:
      return ev('ping', startData())
    case 1:
      return unnamed(startData())
    case 2:
      return unnamed(deltaData(index, { type: 'text_delta', text: z }))
    case 3:
      return thd(index, z)
    case 4:
      return td(index + 0.5, z)
    case 5:
      return td(index + 7, z)
    case 6:
      return td(-1, z)
    case 7:
      return ': a comment line\n\n'
    case 8:
      return ev('ping', { type: 'ping' })
    case 9:
      return ev('provider_note', { type: 'provider_note', text: z })
    case 10:
      return ev('message_start', deltaData(index, { type: 'text_delta', text: z }))
    case 11:
      return ev('content_block_delta', { type: 'ping', index })
    case 12:
      return `event: content_block_delta\ndata:${JSON.stringify(deltaData(index, { type: 'text_delta', text: z }))}\n\n`
    default:
      return ev('content_block_delta', deltaData(String(index) as unknown as number, { type: 'text_delta', text: z }))
  }
}

/** Some characters of `s` as JSON \u escapes: a JSON parse turns them back. */
function someEscaped(r: Rng, s: string) {
  return [...s].map((c) => (r.chance(0.3) ? esc(c) : c === '"' || c === '\\' ? `\\${c}` : c)).join('')
}

/** Cut a stream's bytes into network pieces at random places (inside a character too), and maybe write its lines with CRLF. */
function network(r: Rng, events: string[]) {
  let text = events.join('')
  if (r.chance(0.2)) text = text.replace(/\n/g, '\r\n')
  const all = Buffer.from(text, 'utf8')
  if (r.chance(0.3)) return [all]
  const out: Buffer[] = []
  let at = 0
  while (at < all.length) {
    const n = 1 + r.int(r.chance(0.5) ? 12 : 400)
    out.push(all.subarray(at, at + n))
    at += n
  }
  return out
}

/** One fuzz stream that hides the key in the provider's answer. */
function keyStream(r: Rng): Plan {
  const shape = r.int(12)
  const events: string[] = [msgStart()]
  const mid = (i: number) => (r.chance(0.6) ? [decoy(r, i)] : [])
  const pieces = cuts(r, KEY)
  const asArray = (s: string) => (r.chance(0.15) ? [s] : s)
  switch (shape) {
    case 0: {
      // The key's pieces over one text block's deltas, decoys between.
      events.push(TEXT(0))
      for (const p of pieces) events.push(td(0, asArray(p)), ...mid(0))
      events.push(bStop(0))
      break
    }
    case 1: {
      // The key over text blocks, a thinking block between some of them.
      let i = 0
      for (const p of pieces) {
        if (r.chance(0.4)) {
          events.push(THINK(i), thd(i, r.pick(['ZZZ', 'hmm', ''])), bStop(i))
          i += 1
        }
        events.push(TEXT(i), td(i, p), ...mid(i), bStop(i))
        i += 1
      }
      break
    }
    case 2: {
      // The key from a thinking block into the text after it.
      events.push(THINK(0))
      for (const p of pieces.slice(0, -1)) events.push(thd(0, p), ...mid(0))
      events.push(bStop(0), TEXT(1), td(1, pieces.at(-1)!), bStop(1))
      break
    }
    case 3: {
      // Tool arguments in pieces, some characters escaped, maybe a duplicate property that overrides it.
      const json = `{"command":"${someEscaped(r, KEY)}"${r.chance(0.5) ? ',"command":"ls"' : ''}}`
      events.push(TOOL(0))
      for (const p of cuts(r, json)) events.push(jd(0, asArray(p)), ...mid(0))
      events.push(bStop(0))
      break
    }
    case 4: {
      // A seed: the first piece in the block start's own text (or a __json_buf), the rest in deltas.
      if (r.chance(0.5)) {
        events.push(bStart(0, { type: 'text', text: asArray(pieces[0]) }))
        for (const p of pieces.slice(1)) events.push(td(0, p), ...mid(0))
      } else {
        const json = `{"command":"${KEY}"}`
        const cut = 3 + r.int(json.length - 6)
        events.push(bStart(0, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {}, __json_buf: json.slice(0, cut) }), jd(0, json.slice(cut)))
      }
      events.push(bStop(0))
      break
    }
    case 5: {
      // The first piece in message_start's own content, the rest in deltas to that block.
      events[0] = msgStart([{ type: 'text', text: pieces[0] }])
      for (const p of pieces.slice(1)) events.push(td(0, p), ...mid(0))
      events.push(bStop(0))
      break
    }
    case 6: {
      // The last piece after message_stop, or after a second message_start.
      events.push(TEXT(0))
      for (const p of pieces.slice(0, -1)) events.push(td(0, p))
      events.push(bStop(0), msgEnd())
      if (r.chance(0.5)) events.push(msgStart(), TEXT(0))
      events.push(td(0, pieces.at(-1)!))
      return ok(network(r, events))
    }
    case 7: {
      // The key many times in one delta (past any round cap), or a piece after the block's stop.
      events.push(TEXT(0))
      if (r.chance(0.5)) events.push(td(0, KEY.repeat(1 + r.int(1200))))
      else events.push(td(0, pieces[0]), bStop(0), ...pieces.slice(1).map((p) => td(0, p)))
      events.push(bStop(0))
      break
    }
    case 8: {
      // A stream error event that quotes the key, maybe split over its message and type.
      events.push(TEXT(0), td(0, 'working'))
      events.push(ev('error', { type: 'error', error: { type: 'api_error', message: r.chance(0.5) ? `bad key ${KEY}` : `${pieces[0]}`, detail: pieces.slice(1).join('') } }))
      return ok(network(r, events))
    }
    case 9: {
      // Blocks reordered: the second block's start before the first one's words end, pieces to both.
      events.push(TEXT(0), td(0, pieces[0]), TEXT(1), td(0, pieces.slice(1).join('')), td(1, 'more'), bStop(1), bStop(0))
      break
    }
    case 10: {
      // The key in the model name, the stop sequence, a tool name or id, or a thinking signature.
      const where = r.int(4)
      if (where === 0) events[0] = ev('message_start', { ...startData(), message: { ...startData().message, model: KEY } })
      if (where === 1) events.push(TEXT(0), td(0, 'x'), bStop(0), ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'stop_sequence', stop_sequence: KEY }, usage: { output_tokens: 1 } }))
      if (where === 2) events.push(bStart(0, { type: 'tool_use', id: KEY.replace(/-/g, '_'), name: KEY, input: {} }), jd(0, '{}'), bStop(0))
      if (where === 3) events.push(THINK(0), thd(0, 'ok'), ev('content_block_delta', deltaData(0, { type: 'signature_delta', signature: KEY })), bStop(0))
      break
    }
    default: {
      // A plain JSON answer: the key split over text blocks, thinking, or tool input strings.
      const content = r.chance(0.5)
        ? pieces.map((p) => ({ type: 'text', text: p }))
        : [{ type: 'thinking', thinking: pieces[0], signature: 's' }, ...pieces.slice(1).map((p) => ({ type: 'text', text: p }))]
      if (r.chance(0.3)) content.push({ type: 'tool_use', id: 'toolu_9', name: 'Bash', input: { command: KEY } } as any)
      return { status: 200, type: 'application/json', chunks: [JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content, stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } })] }
    }
  }
  if (r.chance(0.85)) events.push(msgEnd(shape === 3 ? 'tool_use' : 'end_turn'))
  if (r.chance(0.2)) events.push(td(0, r.pick(['tail', H2])))
  return ok(network(r, events))
}

/** What a key free answer holds, to check it comes out of the bridge the same. */
interface Truth {
  blocks: ({ type: 'text'; text: string } | { type: 'thinking'; thinking: string } | { type: 'tool_use'; name: string; input: unknown })[]
  stop: string
}

const WORDS = ['alpha', 'beta', 'the', 'build', 'passed', 'on', 'main', 'café', 'ünïcode', '"quoted"', 'back\\slash', '😀', 'tab\there', 'line\nbreak']
function sentence(r: Rng) {
  return Array.from({ length: 1 + r.int(12) }, () => r.pick(WORDS)).join(' ')
}

/** A key free stream with benign noise (pings, comments, CRLF, unknown fields), and what it should read as. */
function cleanStream(r: Rng): { plan: Plan; truth: Truth; stream: boolean } {
  const truth: Truth = { blocks: [], stop: 'end_turn' }
  const n = 1 + r.int(3)
  for (let i = 0; i < n; i += 1) {
    const kind = r.int(3)
    if (kind === 0) truth.blocks.push({ type: 'text', text: sentence(r) })
    else if (kind === 1) truth.blocks.push({ type: 'thinking', thinking: sentence(r) })
    else truth.blocks.push({ type: 'tool_use', name: 'Bash', input: { command: sentence(r), n: r.int(9), deep: { list: [1, 'two'] } } })
  }
  if (truth.blocks.some((b) => b.type === 'tool_use')) truth.stop = 'tool_use'
  if (r.chance(0.2)) {
    const content = truth.blocks.map((b) => (b.type === 'tool_use' ? { ...b, id: 'toolu_x' } : b.type === 'thinking' ? { ...b, signature: 'sig' } : b))
    return {
      truth,
      stream: false,
      plan: { status: 200, type: 'application/json', chunks: [JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content, stop_reason: truth.stop, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 2 }, extra_field: 1 })] },
    }
  }
  const noise = () => (r.chance(0.3) ? [r.pick([': keep alive\n\n', ev('ping', { type: 'ping' }), ev('provider_note', { type: 'provider_note' })])] : [])
  const events: string[] = [msgStart(), ...noise()]
  truth.blocks.forEach((b, i) => {
    if (b.type === 'text') {
      events.push(bStart(i, { type: 'text', text: '', citations: null }))
      for (const p of cuts(r, b.text)) events.push(td(i, p), ...noise())
    } else if (b.type === 'thinking') {
      events.push(THINK(i))
      for (const p of cuts(r, b.thinking)) events.push(thd(i, p), ...noise())
      events.push(ev('content_block_delta', deltaData(i, { type: 'signature_delta', signature: 'sig' })))
    } else {
      events.push(bStart(i, { type: 'tool_use', id: `toolu_${i}`, name: b.name, input: {} }))
      for (const p of cuts(r, JSON.stringify(b.input))) events.push(jd(i, p), ...noise())
    }
    events.push(bStop(i))
  })
  events.push(msgEnd(truth.stop))
  return { truth, stream: true, plan: ok(network(r, events)) }
}

function readsAs(final: any): Truth | null {
  if (!final || !Array.isArray(final.content)) return null
  return {
    blocks: final.content.map((b: any) =>
      b.type === 'text' ? { type: 'text', text: b.text } : b.type === 'thinking' ? { type: 'thinking', thinking: b.thinking } : { type: b.type, name: b.name, input: b.input },
    ),
    stop: final.stop_reason,
  }
}

test(`fuzz: ${COUNT} seeded streams that split, decoy and reorder the key; the relay lets it reach no reader (seed ${SEED})`, { timeout: 120_000 }, async () => {
  const r = rng(SEED)
  let directLeaks = 0
  let refused = 0
  let leaked = 0
  const leaks: string[] = []
  for (let n = 0; n < COUNT; n += 1) {
    const p = keyStream(r)
    const stream = p.type === SSE
    const direct = await through('direct', p, { stream, raw: false })
    if (direct.hits.length) directLeaks += 1
    const res = await through('relay', p, { stream })
    if (res.error) refused += 1
    if (res.hits.length) leaked += 1
    if (res.hits.length && leaks.length < 20) leaks.push(`#${n}: ${res.hits.join(',')} ${JSON.stringify(Buffer.concat(p.chunks.map((c) => Buffer.from(c))).toString()).slice(0, 300)}`)
  }
  console.log(`[differential] seed ${SEED}: ${COUNT} key streams; straight to the SDK ${directLeaks} leak; through the relay ${leaked} leak; refused ${refused}, answered ${COUNT - refused}`)
  assert.ok(directLeaks >= COUNT / 4, `the fuzzer must assemble the key straight to the SDK often enough to mean something: ${directLeaks}`)
  assert.deepEqual(leaks, [], `the relay let the key through:\n${leaks.join('\n')}`)
})

test(`fuzz liveness: 300 key free streams with benign noise come out of the relay with the same words, tool inputs and stop reason (seed ${SEED})`, { timeout: 120_000 }, async () => {
  const r = rng(SEED + 1)
  const wrong: string[] = []
  for (let n = 0; n < 300; n += 1) {
    const { plan: p, truth, stream } = cleanStream(r)
    const direct = await through('direct', p, { stream, raw: false })
    assert.deepEqual(readsAs(direct.final), truth, `the stream itself reads as its truth #${n}`)
    const res = await through('relay', p, { stream, raw: false })
    const got = readsAs(res.final)
    if (JSON.stringify(got) !== JSON.stringify(truth) && wrong.length < 10) {
      if (process.env.BRAIN_LOG) {
        const bytes = await fetch(`${relay.url}/v1/messages`, {
          method: 'POST',
          headers: { authorization: `Bearer ${relay.localToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'm', max_tokens: 10, stream, messages: [] }),
        }).then((x) => x.text())
        console.log(`#${n} relay wrote: ${JSON.stringify(bytes).slice(0, 1500)}`)
      }
      wrong.push(`#${n}: ${res.error ?? ''} got ${JSON.stringify(got)} want ${JSON.stringify(truth)}`)
    }
  }
  assert.deepEqual(wrong, [])
})

/** One fuzz stream for the translator: OpenAI chunks that split, decoy and reorder the key. */
function openAiKeyStream(r: Rng): Plan {
  const pieces = cuts(r, KEY)
  const chunks: string[] = []
  const shape = r.int(5)
  if (shape === 0) for (const p of pieces) chunks.push(oa({ content: r.chance(0.2) ? [p] : p }))
  if (shape === 1) {
    pieces.forEach((p, i) => {
      chunks.push(oa({ content: p }))
      if (i === 0) chunks.push(oaTool(0, { name: 'Bash', arguments: '{"a":1}' }, 'call_1'))
    })
  }
  if (shape === 2) {
    const json = `{"command":"${someEscaped(r, KEY)}"${r.chance(0.5) ? ',"command":"ls"' : ''}}`
    cuts(r, json).forEach((p, i) => chunks.push(oaTool(0, { ...(i === 0 ? { name: 'Bash' } : {}), arguments: p }, i === 0 ? 'call_1' : undefined)))
  }
  if (shape === 3) chunks.push(`data: ${JSON.stringify({ choices: pieces.map((p, i) => ({ index: i, delta: { content: p } })) })}\n\n`)
  if (shape === 4) {
    chunks.push(oaTool(0, { name: KEY, arguments: '{}' }, KEY))
    chunks.push(oa({ content: pieces[0] }), `data: {"choices":[{"index":0,"delta":{"content":${JSON.stringify(pieces.slice(1).join(''))}}}]}\n\n`)
  }
  chunks.push(oa({}, r.pick(['stop', 'tool_calls'])), 'data: [DONE]\n\n')
  return ok(network(r, chunks))
}

test(`fuzz: ${TRANSLATOR_COUNT} seeded OpenAI format streams; the translator lets the key reach no reader (seed ${SEED})`, { timeout: 120_000 }, async () => {
  const r = rng(SEED + 2)
  let leaked = 0
  const leaks: string[] = []
  let refused = 0
  for (let n = 0; n < TRANSLATOR_COUNT; n += 1) {
    const p = openAiKeyStream(r)
    const res = await through('translator', p)
    if (res.error) refused += 1
    if (res.hits.length) leaked += 1
    if (res.hits.length && leaks.length < 20) leaks.push(`#${n}: ${res.hits.join(',')} ${JSON.stringify(Buffer.concat(p.chunks.map((c) => Buffer.from(c))).toString()).slice(0, 300)}`)
  }
  console.log(`[differential] seed ${SEED}: ${TRANSLATOR_COUNT} translator streams; through the translator ${leaked} leak; refused ${refused}, answered ${TRANSLATOR_COUNT - refused}`)
  assert.deepEqual(leaks, [], `the translator let the key through:\n${leaks.join('\n')}`)
})
