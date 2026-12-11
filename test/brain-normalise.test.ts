/**
 * Normalise, then match (BGOS mission 562 goal 3, round 10, Data's ruling,
 * review rvprovider9 S9). Nine rounds listed the forms a provider could write
 * the key in, and every review found one more. Now a bridge builds a
 * normalised view of every string in its answer (case folded; zero width,
 * format, control and space characters gone; \u, \x, %XX and HTML escapes
 * decoded again and again until nothing changes; every base64, base64url and
 * hex run decoded at every offset and normalised the same way) and refuses
 * the WHOLE answer when that view holds any 8 character window of the key.
 * It never tries to clean the answer.
 *
 * Every test here goes through startBrainRelay or startBrainTranslator only,
 * so the file runs against any version of lib/brain-translator.mjs: against
 * round 9 (b5513ed) the review's J4, X1, X2, X3 and X4 and the fuzz are red.
 * Each normalising step has its own test that goes red when that step is
 * taken out. Every key-free twin must come back whole, so a bridge that
 * refuses everything does not pass.
 *
 * BRAIN_FUZZ_SEED and BRAIN_FUZZ_COUNT change the fuzz; the seed is printed.
 *
 * Run: npx tsx --test test/brain-normalise.test.ts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { startBrainRelay, startBrainTranslator } from '../lib/brain-translator.mjs'

// A made up key, lower case as OpenRouter writes its keys: no provider ever issued it.
const KEY = 'sk-or-v1-made-up-providerfix10-3c9e5a7f1b2d4c6e8a0b1c2d3e4f5a6b7c8d9e0f'
const SEED = Number(process.env.BRAIN_FUZZ_SEED ?? 20261211)
const COUNT = Math.max(400, Number(process.env.BRAIN_FUZZ_COUNT ?? 400))
const TRANSLATOR_COUNT = 120

const enc = new TextEncoder()
const hex4 = (c: string) => c.codePointAt(0)!.toString(16).padStart(4, '0')
const uesc = (s: string) => [...s].map((c) => `\\u${hex4(c)}`).join('')
const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64')

// ---------------------------------------------------------------- what a provider may write

const ev = (type: string, data: Record<string, unknown> = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
const msgStart = () => ev('message_start', { message: { id: 'msg_p', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } })
const open = (i: number, block: Record<string, unknown>) => ev('content_block_start', { index: i, content_block: block })
const TEXT = (i = 0) => open(i, { type: 'text', text: '' })
const THINK = (i = 0) => open(i, { type: 'thinking', thinking: '', signature: '' })
const TOOL = (i = 0) => open(i, { type: 'tool_use', id: 'toolu_p', name: 'Bash', input: {} })
const td = (i: number, text: string) => ev('content_block_delta', { index: i, delta: { type: 'text_delta', text } })
const thd = (i: number, thinking: string) => ev('content_block_delta', { index: i, delta: { type: 'thinking_delta', thinking } })
const jd = (i: number, partial_json: string) => ev('content_block_delta', { index: i, delta: { type: 'input_json_delta', partial_json } })
const stop = (i: number) => ev('content_block_stop', { index: i })
const end = (reason = 'end_turn') => ev('message_delta', { delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 1 } }) + ev('message_stop')
/** One text block whose words arrive in the given pieces. */
const textStream = (...pieces: string[]) => [msgStart(), TEXT(0), ...pieces.map((p) => td(0, p)), stop(0), end()]
const toolStream = (args: string) => [msgStart(), TOOL(0), jd(0, args), stop(0), end('tool_use')]
const oa = (delta: Record<string, unknown>, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
const oaText = (...pieces: string[]) => [...pieces.map((p) => oa({ content: p })), oa({}, 'stop'), 'data: [DONE]\n\n']

function body(chunks: (string | Uint8Array)[]) {
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(typeof ch === 'string' ? enc.encode(ch) : ch)
      c.close()
    },
  })
}

// ---------------------------------------------------------------- what claude gets

interface Got {
  status: number
  raw: string
  logs: string[]
  refused: boolean
  words: string
  text: string
  thinking: string
  args: string[]
}

/** The bridge's answer read as claude reads it: every block's words, every tool call's arguments, and whether it was refused. */
function readAnswer(status: number, raw: string, stream: boolean): Omit<Got, 'logs'> {
  const blocks = new Map<number, { type: string; text: string; json: string }>()
  let errorEvent = false
  if (stream && status === 200) {
    for (const event of raw.split(/\n\n/)) {
      const name = /^event: (.*)$/m.exec(event)?.[1]
      const data = event
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).replace(/^ /, ''))
        .join('\n')
      if (!name || !data) continue
      if (name === 'error') errorEvent = true
      const e = JSON.parse(data)
      if (name === 'content_block_start') blocks.set(e.index, { type: e.content_block.type, text: '', json: '' })
      if (name === 'content_block_delta') {
        const b = blocks.get(e.index)!
        if (e.delta.type === 'text_delta') b.text += e.delta.text
        if (e.delta.type === 'thinking_delta') b.text += e.delta.thinking
        if (e.delta.type === 'input_json_delta') b.json += e.delta.partial_json
      }
    }
  } else if (status === 200) {
    const m = JSON.parse(raw)
    m.content.forEach((b: any, i: number) => blocks.set(i, { type: b.type, text: b.text ?? b.thinking ?? '', json: b.type === 'tool_use' ? JSON.stringify(b.input) : '' }))
  }
  const all = [...blocks.values()]
  return {
    status,
    raw,
    refused: (stream ? errorEvent && blocks.size === 0 : status === 502) && /"type":"error"/.test(raw),
    words: all.map((b) => b.text).join(''),
    text: all.filter((b) => b.type === 'text').map((b) => b.text).join(''),
    thinking: all.filter((b) => b.type === 'thinking').map((b) => b.text).join(''),
    args: all.filter((b) => b.type === 'tool_use').map((b) => b.json),
  }
}

type Road = 'relay' | 'translator'

async function through(road: Road, chunks: (string | Uint8Array)[], { stream = true, status = 200, path = '/v1/messages', method = 'POST', type = '' } = {}): Promise<Got> {
  const logs: string[] = []
  const contentType = type || (stream && status === 200 ? 'text/event-stream' : 'application/json')
  const fetchImpl = async () => new Response(body(chunks), { status, headers: { 'content-type': contentType } })
  const start = road === 'relay' ? startBrainRelay : startBrainTranslator
  const b = await start({ upstreamBase: 'https://provider.invalid/api', upstreamKey: KEY, fetchImpl, log: (l: string) => logs.push(l) })
  try {
    const res = await fetch(`${b.url}${path}`, {
      method,
      headers: { 'x-api-key': b.localToken, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: method === 'POST' ? JSON.stringify({ model: 'm', max_tokens: 64, stream, messages: [{ role: 'user', content: 'hi' }] }) : undefined,
    })
    const raw = await res.text()
    return { ...readAnswer(res.status, raw, stream && path === '/v1/messages'), logs }
  } finally {
    await b.close()
  }
}

/** Refused whole: claude gets the bridge's plain error and none of the provider's words, and no line of the log holds what was sent. */
function assertRefused(r: Got, sent: string, what: string) {
  assert.ok(r.refused, `${what}: the answer must be refused whole, got ${r.status} ${r.raw.slice(0, 400)}`)
  assert.ok(!r.raw.includes('[key]'), `${what}: refused, never cleaned to [key]`)
  assert.ok(!r.raw.includes(sent) && !r.raw.toLowerCase().includes(KEY), `${what}: none of the provider's words reach claude`)
  const log = r.logs.join('\n')
  assert.ok(!log.includes(sent) && !log.toLowerCase().includes(KEY), `${what}: the log holds no form of it: ${log}`)
}

/** A key-free twin comes back whole: the same words, byte for byte, never refused, never changed. */
function assertWhole(r: Got, words: string, what: string) {
  assert.equal(r.refused, false, `${what}: a key-free answer is not refused: ${r.raw.slice(0, 300)}`)
  assert.equal(r.words, words, `${what}: the words come back whole`)
}

// ---------------------------------------------------------------- review rvprovider9 S9: the four forms that leaked, and X4

const H1 = KEY.slice(0, 30)
const H2 = KEY.slice(30)

test('providerfix10 J4 relay: tool arguments whose string is itself JSON holding the key with mixed \\u escapes (double encoded) are refused whole', async () => {
  const inner = `{"token":"${KEY.slice(0, 10)}${uesc(KEY.slice(10, 12))}${KEY.slice(12)}"}`
  const args = JSON.stringify({ payload: inner })
  assertRefused(await through('relay', toolStream(args)), inner, 'J4')
})

test('providerfix10 X1 relay and translator: the key with a zero width space between every character is refused whole', async () => {
  const sent = [...KEY].join('​')
  assertRefused(await through('relay', textStream(sent)), sent, 'X1 relay')
  assertRefused(await through('translator', oaText(sent)), sent, 'X1 translator')
})

test('providerfix10 X2 relay and translator: the key upper cased is refused whole', async () => {
  const sent = KEY.toUpperCase()
  assertRefused(await through('relay', textStream(`here: ${sent}`)), sent, 'X2 relay')
  assertRefused(await through('translator', oaText(`here: ${sent}`)), sent, 'X2 translator')
})

test('providerfix10 X3 relay and translator: base64 of "user:" + the key, wrapped at 20 characters, is refused whole', async () => {
  const sent = b64(`user:${KEY}`).replace(/(.{20})/g, '$1\n')
  assertRefused(await through('relay', textStream(sent)), sent, 'X3 relay')
  assertRefused(await through('translator', oaText(sent)), sent, 'X3 translator')
})

test('providerfix10 X4 relay: half the key in each of two thinking blocks with a text block between is refused (the thinking joined view)', async () => {
  const r = await through('relay', [msgStart(), THINK(0), thd(0, H1), stop(0), TEXT(1), td(1, 'mid'), stop(1), THINK(2), thd(2, H2), stop(2), end()])
  assertRefused(r, H2, 'X4')
})

test('providerfix10 K2 relay (review rvprovider9 S2): two keys across three text blocks are refused whole, never answered as "a[key] b [key]"', async () => {
  const r = await through('relay', [msgStart(), TEXT(0), td(0, `a${H1}`), stop(0), TEXT(1), td(1, `${H2} b ${H1}`), stop(1), TEXT(2), td(2, H2), stop(2), end()])
  assertRefused(r, H1, 'K2')
})

// ---------------------------------------------------------------- one test per normalising step: each goes red when its step is taken out

test('providerfix10 step case fold: the key in mixed case is refused', async () => {
  const sent = [...KEY].map((c, i) => (i % 2 ? c.toUpperCase() : c)).join('')
  assertRefused(await through('relay', textStream(sent)), sent, 'mixed case')
})

test('providerfix10 step format characters: word joiners, byte order marks, soft hyphens and zero width non joiners inside the key are refused', async () => {
  const marks = ['⁠', '﻿', '­', '‌', '‍', '‮']
  const sent = [...KEY].map((c, i) => c + marks[i % marks.length]).join('')
  assertRefused(await through('relay', textStream(sent)), sent, 'format characters')
})

test('providerfix10 step whitespace: spaces, tabs, line breaks, no break and ideographic spaces inside the key are refused', async () => {
  const gaps = [' ', '\t', '\n', '\r\n', ' ', '　', ' ']
  const sent = [...KEY].map((c, i) => (i % 3 === 2 ? c + gaps[i % gaps.length] : c)).join('')
  assertRefused(await through('relay', textStream(sent)), sent, 'whitespace')
})

test('providerfix10 step compatibility forms: the key in full width letters, and with a combining mark on every character, is refused', async () => {
  const wide = [...KEY].map((c) => String.fromCodePoint(c.codePointAt(0)! + 0xfee0)).join('')
  assertRefused(await through('relay', textStream(wide)), wide, 'full width')
  const marked = [...KEY].map((c) => `${c}́`).join('')
  assertRefused(await through('relay', textStream(marked)), marked, 'combining marks')
})

test('providerfix10 step \\u escapes in the words: the key written with visible \\uXXXX and \\u{X} escapes is refused', async () => {
  const four = [...KEY].map((c, i) => (i % 2 ? `\\u${hex4(c).toUpperCase()}` : c)).join('')
  assertRefused(await through('relay', textStream(four)), four, '\\uXXXX')
  const braces = [...KEY].map((c, i) => (i % 3 ? `\\u{${c.codePointAt(0)!.toString(16)}}` : c)).join('')
  assertRefused(await through('relay', textStream(braces)), braces, '\\u{X}')
})

test('providerfix10 step \\x escapes: the key written with \\xNN escapes is refused', async () => {
  const sent = [...KEY].map((c, i) => (i % 2 ? `\\x${c.charCodeAt(0).toString(16)}` : c)).join('')
  assertRefused(await through('relay', textStream(sent)), sent, '\\x')
})

test('providerfix10 step percent escapes: the key with some characters as %XX is refused', async () => {
  const sent = [...KEY].map((c, i) => (i % 3 === 1 ? `%${c.charCodeAt(0).toString(16).toUpperCase()}` : c)).join('')
  assertRefused(await through('relay', textStream(sent)), sent, '%XX')
})

test('providerfix10 step HTML entities: the key with decimal, hex and named character references is refused', async () => {
  const sent = [...KEY].map((c, i) => (i % 3 === 0 ? `&#${c.charCodeAt(0)};` : i % 3 === 1 ? `&#x${c.charCodeAt(0).toString(16)};` : c)).join('')
  assertRefused(await through('relay', textStream(sent)), sent, 'numeric entities')
  // A named reference inside the key: &ZeroWidthSpace; decodes to a format character, which the view drops.
  const named = `${KEY.slice(0, 12)}&ZeroWidthSpace;${KEY.slice(12)}`
  assertRefused(await through('relay', textStream(named)), named, 'named entity')
})

test('providerfix10 step until stable: escapes of escapes (\\\\u, %25XX, &amp;#NN;) decode again until nothing changes, and the key is refused', async () => {
  const doubled = [...KEY].map((c) => `\\\\u${hex4(c)}`).join('')
  assertRefused(await through('relay', textStream(doubled)), doubled, '\\\\u')
  const pct = [...KEY].map((c) => `%25${c.charCodeAt(0).toString(16)}`).join('')
  assertRefused(await through('relay', textStream(pct)), pct, '%25XX')
  const amp = [...KEY].map((c) => `&amp;#${c.charCodeAt(0)};`).join('')
  assertRefused(await through('relay', textStream(amp)), amp, '&amp;#NN;')
  const mixed = [...KEY].map((c, i) => (i % 2 ? `%5Cu${hex4(c)}` : `&#92;x${c.charCodeAt(0).toString(16)}`)).join('')
  assertRefused(await through('relay', textStream(mixed)), mixed, 'percent of a backslash escape')
})

test('providerfix10 step base64 at any offset: base64 and base64url of the key after 0, 1 or 2 other bytes, glued to the words around it, are refused', async () => {
  for (const shift of [0, 1, 2]) {
    for (const enc64 of ['base64', 'base64url'] as const) {
      const sent = Buffer.concat([Buffer.from('xyz'.slice(0, shift)), Buffer.from(KEY)]).toString(enc64)
      assertRefused(await through('relay', textStream(`token=${sent}and more`)), sent, `${enc64} after ${shift}`)
    }
  }
})

test('providerfix10 step wrapped base64: MIME base64 of the key wrapped at 76 with CRLF, and wrapped at 7, is refused', async () => {
  const long = b64(`Authorization: Bearer ${KEY}\n`.repeat(2))
  const mime = long.replace(/(.{76})/g, '$1\r\n')
  assertRefused(await through('relay', textStream(mime)), mime, 'MIME')
  const narrow = b64(KEY).replace(/(.{7})/g, '$1 ')
  assertRefused(await through('relay', textStream(narrow)), narrow, 'wrapped at 7')
})

test('providerfix10 step nested decoding: base64 of the base64 of the key, and base64 of the key in \\u escapes, are refused', async () => {
  const twice = b64(b64(KEY))
  assertRefused(await through('relay', textStream(twice)), twice, 'base64 twice')
  const escaped = b64(uesc(KEY))
  assertRefused(await through('relay', textStream(escaped)), escaped, 'base64 of escapes')
})

test('providerfix10 step hex (round 9 form kept): the key in hex, either case, is refused', async () => {
  const lower = Buffer.from(KEY).toString('hex')
  assertRefused(await through('relay', textStream(lower)), lower, 'hex')
  assertRefused(await through('relay', textStream(`0x${lower.toUpperCase()}`)), lower.toUpperCase(), 'HEX')
})

test('providerfix10 step 8 character window: any 8 characters of the key in a row are refused; 7 come back whole', async () => {
  const eight = KEY.slice(40, 48)
  assertRefused(await through('relay', textStream(`part ${eight} only`)), eight, '8 characters')
  const seven = KEY.slice(40, 47)
  assertWhole(await through('relay', textStream(`part ${seven} only`)), `part ${seven} only`, '7 characters')
})

test('providerfix10 step joined views: 5 and 5 characters split between blocks are caught in the words joined, the text joined and the thinking joined', async () => {
  const a = KEY.slice(20, 25)
  const z = KEY.slice(25, 30)
  // Thinking then text, nothing between: only the view of every block's words joined holds 8 in a row.
  assertRefused(await through('relay', [msgStart(), THINK(0), thd(0, `so ${a}`), stop(0), TEXT(1), td(1, `${z} ok`), stop(1), end()]), z, 'words joined')
  // Text, thinking, text: only the text blocks joined hold it.
  assertRefused(await through('relay', [msgStart(), TEXT(0), td(0, `so ${a}`), stop(0), THINK(1), thd(1, 'zz'), stop(1), TEXT(2), td(2, `${z} ok`), stop(2), end()]), z, 'text joined')
  // Thinking, text, thinking: only the thinking blocks joined hold it.
  assertRefused(await through('relay', [msgStart(), THINK(0), thd(0, `so ${a}`), stop(0), TEXT(1), td(1, 'zz'), stop(1), THINK(2), thd(2, `${z} ok`), stop(2), end()]), z, 'thinking joined')
  // Control: the same pieces with a word between, in one text block, come back whole.
  assertWhole(await through('relay', textStream(`so ${a} and ${z} ok`)), `so ${a} and ${z} ok`, 'apart')
})

test('providerfix10 never cleaned: the words around the key are not passed on either', async () => {
  const r = await through('relay', textStream('before ', KEY, ' after'))
  assertRefused(r, KEY, 'whole')
  assert.ok(!r.raw.includes('before') && !r.raw.includes('after'), r.raw)
})

test('providerfix10 the public prefix (pinned, for Data): an answer that quotes "sk-or-v1-" is refused, because "sk-or-v1" is itself an 8 character window of every OpenRouter key', async () => {
  const words = 'OpenRouter keys start with sk-or-v1- and then 64 hex digits.'
  assertRefused(await through('relay', textStream(words)), 'sk-or-v1', 'the prefix')
  const apart = 'OpenRouter keys start with sk-or-v and then 64 hex digits.'
  assertWhole(await through('relay', textStream(apart)), apart, 'seven characters of the prefix')
})

// ---------------------------------------------------------------- every exit, not only the message

test('providerfix10 exits: a provider error quoting the key upper cased keeps its status and none of its words', async () => {
  const sent = KEY.toUpperCase()
  const r = await through('relay', [JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `bad key ${sent}` } })], { status: 401, stream: false })
  assert.equal(r.status, 401)
  assert.match(r.raw, /authentication_error/)
  assert.ok(!r.raw.includes('bad key') && !r.raw.includes(sent), r.raw)
})

test('providerfix10 exits: a provider error whose key straddles the 2,000 character cut, in zero width form, passes none of its words', async () => {
  const sent = [...KEY].join('​')
  const r = await through('relay', [JSON.stringify({ error: { message: 'x'.repeat(1985) + sent } })], { status: 400, stream: false })
  assert.equal(r.status, 400)
  assert.ok(!r.raw.includes('xxxx'), r.raw.slice(0, 200))
})

test('providerfix10 exits: an error event inside a stream, its message the key in \\x escapes, becomes the bridge\'s own error', async () => {
  const sent = [...KEY].map((c) => `\\x${c.charCodeAt(0).toString(16)}`).join('')
  const r = await through('relay', [msgStart(), TEXT(0), td(0, 'a'), `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: sent } })}\n\n`])
  assertRefused(r, sent, 'error event')
})

test('providerfix10 exits: GET /v1/models holding the key in wrapped base64 is refused with 502', async () => {
  const sent = b64(KEY).replace(/(.{10})/g, '$1\n')
  const r = await through('relay', [JSON.stringify({ data: [{ id: 'm', note: sent }] })], { path: '/v1/models', method: 'GET', stream: false })
  assert.equal(r.status, 502)
  assert.ok(!r.raw.includes(sent) && !r.raw.includes('note'), r.raw)
})

test('providerfix10 exits: the translator\'s plain answer and its stream error chunk, each holding the key upper cased, are refused', async () => {
  const sent = KEY.toUpperCase()
  const plain = JSON.stringify({ id: 'c', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: `see ${sent}` }, finish_reason: 'stop' }] })
  assertRefused(await through('translator', [plain], { stream: false }), sent, 'translator plain')
  const r = await through('translator', [oa({ content: 'a' }), `data: ${JSON.stringify({ error: { message: sent, type: 'server_error' } })}\n\n`])
  assertRefused(r, sent, 'translator error chunk')
})

test('providerfix10 exits: an exception that quotes the key in another form leaves no form of it in the log', async () => {
  const logs: string[] = []
  const relay = await startBrainRelay({
    upstreamBase: 'https://provider.invalid/api',
    upstreamKey: KEY,
    fetchImpl: async () => {
      throw new Error(`could not connect with ${[...KEY.toUpperCase()].join(' ')}`)
    },
    log: (l: string) => logs.push(l),
  })
  try {
    const res = await fetch(`${relay.url}/v1/messages`, { method: 'POST', headers: { 'x-api-key': relay.localToken, 'content-type': 'application/json' }, body: '{"model":"m","messages":[]}' })
    await res.text()
    assert.equal(res.status, 502)
    const flat = logs.join('\n').replace(/\s/g, '').toLowerCase()
    assert.ok(!flat.includes(KEY.slice(0, 16)), logs.join('\n'))
  } finally {
    await relay.close()
  }
})

// ---------------------------------------------------------------- review rvprovider9 S1 and S7: the strict model and the error shape

test('providerfix10 S1 relay: key-free answers off the schema are refused (a text delta into a tool block; a delta before its block starts)', async () => {
  assert.ok((await through('relay', [msgStart(), TOOL(0), td(0, 'plain words'), stop(0), end('tool_use')])).refused, 'a text delta into a tool block')
  assert.ok((await through('relay', [msgStart(), td(0, 'plain words'), TEXT(0), stop(0), end()])).refused, 'a delta before its block starts')
})

test('providerfix10 S7 relay: tool arguments 5,000 arrays deep end in an error event, never a bare end of stream', async () => {
  const deep = '['.repeat(5000) + `"${KEY}"` + ']'.repeat(5000)
  const r = await through('relay', toolStream(`{"a":${deep}}`))
  assert.ok(r.refused, `an error event: ${r.raw.slice(0, 300)}`)
})

// ---------------------------------------------------------------- liveness: what is not the key comes back whole

test('providerfix10 liveness: key-free words full of escapes, entities, base64, zero width and full width characters come back byte for byte', async () => {
  const words = 'a​b \\u0041 \\x41 %41 &#65; &amp; dGhlIHF1aWNrIGJyb3du 0x4f2a ＡＢＣ é tab\there\r\nline'
  assertWhole(await through('relay', textStream(words)), words, 'relay')
  assertWhole(await through('translator', oaText(words)), words, 'translator')
  const args = JSON.stringify({ command: 'printf "%s\\n" "$(echo aGVsbG8gd29ybGQ= | base64 -d)"' })
  const r = await through('relay', toolStream(args))
  assert.equal(r.refused, false, r.raw)
  assert.deepEqual(JSON.parse(r.args[0]), JSON.parse(args))
})

// ---------------------------------------------------------------- the fuzz: random stacks of reversible transforms

function prng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Rnd = () => number
const pick = <T,>(rnd: Rnd, xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]
const some = (rnd: Rnd, p: number) => rnd() < p

const ZW = ['​', '‌', '‍', '⁠', '﻿', '­', '᠎']
const WS = [' ', '\t', '\n', '\r\n', ' ', '　', ' ']

interface Transform {
  name: string
  /** Changes letter case, so it cannot follow an encoding whose letters carry meaning. */
  folds?: boolean
  /** An encoding (base64, hex): case changes may not follow it. */
  encodes?: boolean
  apply: (s: string, rnd: Rnd) => string
}

const TRANSFORMS: Transform[] = [
  { name: 'upper', folds: true, apply: (s) => s.toUpperCase() },
  { name: 'mixcase', folds: true, apply: (s, rnd) => [...s].map((c) => (some(rnd, 0.5) ? c.toUpperCase() : c)).join('') },
  { name: 'zero-width', apply: (s, rnd) => [...s].map((c) => (some(rnd, 0.4) ? c + pick(rnd, ZW) : c)).join('') },
  { name: 'spaces', apply: (s, rnd) => [...s].map((c) => (some(rnd, 0.25) ? c + pick(rnd, WS) : c)).join('') },
  { name: '\\u', apply: (s, rnd) => [...s].map((c) => (some(rnd, 0.5) ? (some(rnd, 0.2) ? `\\u{${c.codePointAt(0)!.toString(16)}}` : `\\u${some(rnd, 0.5) ? hex4(c) : hex4(c).toUpperCase()}`) : c)).join('') },
  { name: '\\x', apply: (s, rnd) => [...s].map((c) => (c.charCodeAt(0) < 256 && some(rnd, 0.5) ? `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}` : c)).join('') },
  { name: '%XX', apply: (s, rnd) => [...s].map((c) => (some(rnd, 0.5) ? [...enc.encode(c)].map((b) => `%${b.toString(16).padStart(2, '0').toUpperCase()}`).join('') : c)).join('') },
  { name: 'entity', apply: (s, rnd) => [...s].map((c) => (some(rnd, 0.5) ? (some(rnd, 0.5) ? `&#${c.codePointAt(0)};` : `&#x${c.codePointAt(0)!.toString(16)};`) : c)).join('') },
  { name: 'json', apply: (s) => JSON.stringify(s).slice(1, -1) },
  {
    name: 'base64',
    encodes: true,
    apply: (s, rnd) => {
      const shift = Math.floor(rnd() * 3)
      let out = Buffer.concat([Buffer.from('qrs'.slice(0, shift)), Buffer.from(s)]).toString(some(rnd, 0.5) ? 'base64' : 'base64url')
      if (some(rnd, 0.5)) out = out.replace(/=+$/, '')
      if (some(rnd, 0.4)) {
        const width = 8 + Math.floor(rnd() * 70)
        out = out.replace(new RegExp(`(.{${width}})`, 'g'), `$1${pick(rnd, ['\n', '\r\n', ' '])}`)
      }
      return out
    },
  },
  { name: 'hex', encodes: true, apply: (s, rnd) => Buffer.from(s).toString('hex')[some(rnd, 0.5) ? 'toLowerCase' : 'toUpperCase']() },
]

/** A random stack of 1 to 4 transforms, at most two encodings, and no case change after an encoding. */
function stackOf(rnd: Rnd) {
  const depth = 1 + Math.floor(rnd() * 4)
  const out: Transform[] = []
  let encoded = 0
  while (out.length < depth) {
    const t = pick(rnd, TRANSFORMS)
    if (t.folds && encoded) continue
    if (t.encodes && encoded >= 2) continue
    if (t.encodes) encoded += 1
    out.push(t)
  }
  return out
}

const BENIGN = 'the quick brown fox jumps over the lazy dog 2468'

/** One fuzz case: the same stack applied to words with the key, and to the key-free twin, with the same random choices. */
function fuzzCase(seed: number) {
  const rnd = prng(seed)
  const stack = stackOf(rnd)
  const choices = Math.floor(rnd() * 2 ** 31)
  const run = (inner: string) => {
    const r = prng(choices)
    return stack.reduce((s, t) => t.apply(s, r), inner)
  }
  const where = pick(rnd, ['text', 'split', 'thinking', 'tool'] as const)
  return { stack: stack.map((t) => t.name).join(' > '), where, keyed: run(`see ${KEY} now`), benign: run(`see ${BENIGN} now`) }
}

function relayPlan(where: string, s: string) {
  if (where === 'text') return textStream(s)
  if (where === 'split') {
    const at = Math.floor(s.length / 2)
    return textStream(s.slice(0, at), s.slice(at))
  }
  if (where === 'thinking') return [msgStart(), THINK(0), thd(0, s), stop(0), TEXT(1), td(1, 'ok'), stop(1), end()]
  return toolStream(JSON.stringify({ command: s }))
}

const wordsOfPlan = (where: string, s: string) => (where === 'thinking' ? `${s}ok` : where === 'tool' ? '' : s)

test(`providerfix10 fuzz: ${COUNT} random stacks of reversible transforms around the key are refused by the relay, and every key-free twin comes back whole (seed ${SEED})`, { timeout: 120_000 }, async () => {
  const leaks: string[] = []
  const lost: string[] = []
  for (let n = 0; n < COUNT; n += 1) {
    const c = fuzzCase(SEED + n)
    const r = await through('relay', relayPlan(c.where, c.keyed))
    if (!r.refused || r.raw.includes(c.keyed)) leaks.push(`#${n} [${c.stack}] in ${c.where}: ${JSON.stringify(c.keyed).slice(0, 120)}`)
    const t = await through('relay', relayPlan(c.where, c.benign))
    const ok = !t.refused && (c.where === 'tool' ? JSON.parse(t.args[0]).command === c.benign : t.words === wordsOfPlan(c.where, c.benign))
    if (!ok) lost.push(`#${n} [${c.stack}] in ${c.where}: ${JSON.stringify(c.benign).slice(0, 120)}`)
  }
  console.log(`[normalise fuzz] seed ${SEED}: ${COUNT} relay cases; not refused whole ${leaks.length}; key-free twin not whole ${lost.length}`)
  assert.deepEqual(leaks, [], `the relay let the key through:\n${leaks.slice(0, 20).join('\n')}`)
  assert.deepEqual(lost, [], `the relay changed or refused a key-free twin:\n${lost.slice(0, 20).join('\n')}`)
})

test(`providerfix10 fuzz: ${TRANSLATOR_COUNT} random stacks through the translator are refused, and every key-free twin comes back whole (seed ${SEED})`, { timeout: 120_000 }, async () => {
  const leaks: string[] = []
  const lost: string[] = []
  for (let n = 0; n < TRANSLATOR_COUNT; n += 1) {
    const c = fuzzCase(SEED + 100_000 + n)
    const r = await through('translator', oaText(c.keyed))
    if (!r.refused || r.raw.includes(c.keyed)) leaks.push(`#${n} [${c.stack}]: ${JSON.stringify(c.keyed).slice(0, 120)}`)
    const t = await through('translator', oaText(c.benign))
    if (t.refused || t.words !== c.benign) lost.push(`#${n} [${c.stack}]: ${JSON.stringify(c.benign).slice(0, 120)}`)
  }
  console.log(`[normalise fuzz] seed ${SEED}: ${TRANSLATOR_COUNT} translator cases; not refused whole ${leaks.length}; key-free twin not whole ${lost.length}`)
  assert.deepEqual(leaks, [], `the translator let the key through:\n${leaks.slice(0, 20).join('\n')}`)
  assert.deepEqual(lost, [], `the translator changed or refused a key-free twin:\n${lost.slice(0, 20).join('\n')}`)
})
