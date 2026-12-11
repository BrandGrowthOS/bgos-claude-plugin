/**
 * The relay and the translator read the provider's stream by EVENT, as claude
 * reads it (review rvprovider6 N3, B5 to B7, T2, T6; BGOS mission 562 goal 3).
 *
 * claude does not read the relay's bytes: it reads Claude's stream events, joins
 * every text_delta, thinking_delta and input_json_delta of one content block, and
 * parses a tool call's joined arguments. A key the provider streams in pieces
 * (split across two events, four characters a delta, or written with JSON \u
 * escapes that the parse decodes) is whole again in what claude reads, so it has
 * to be caught there. Each test builds what claude would end up with and looks
 * for the made up key in every form that counts as the key.
 *
 * Run: npx tsx --test test/brain-relay.test.ts
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { startBrainRelay, startBrainTranslator } from '../lib/brain-translator.mjs'

const KEY = 'sk-or-v1-providerfix6-made-up-key-5e81aa'
const b64 = (s: string) => Buffer.from(s).toString('base64')
const FORMS: Record<string, string> = {
  whole: KEY,
  base64: b64(KEY),
  base64url: Buffer.from(KEY).toString('base64url'),
  hex: Buffer.from(KEY).toString('hex'),
  url: [...Buffer.from(KEY)].map((b) => `%${b.toString(16).padStart(2, '0')}`).join(''),
  middle: KEY.slice(8, 30),
}
const formsIn = (s: string) => Object.entries(FORMS).filter(([, f]) => s.includes(f)).map(([n]) => n)
/** The key written as JSON \u escapes, one per character: a JSON parse turns it back into the key. */
const uesc = (s: string) => [...s].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')

// ---------------------------------------------------------------- what claude reads

interface Block {
  start: Record<string, unknown> | null
  text: string
  thinking: string
  json: string
  stopped: boolean
  deltaAfterStop: boolean
}

/** Claude's stream as claude assembles it: every block's text, thinking and tool arguments joined. */
function assemble(raw: string) {
  const blocks = new Map<number, Block>()
  const order: string[] = []
  for (const event of raw.split(/\n\n/)) {
    const data = event
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''))
      .join('\n')
    if (!data) continue
    const ev = JSON.parse(data)
    order.push(ev.type)
    const i = Number(ev.index ?? 0)
    const b = blocks.get(i) ?? { start: null, text: '', thinking: '', json: '', stopped: false, deltaAfterStop: false }
    blocks.set(i, b)
    if (ev.type === 'content_block_start') b.start = ev.content_block
    if (ev.type === 'content_block_stop') b.stopped = true
    if (ev.type === 'content_block_delta') {
      if (b.stopped) b.deltaAfterStop = true
      if (ev.delta.type === 'text_delta') b.text += ev.delta.text
      if (ev.delta.type === 'thinking_delta') b.thinking += ev.delta.thinking
      if (ev.delta.type === 'input_json_delta') b.json += ev.delta.partial_json
    }
  }
  return { blocks, order }
}

/** Every string claude ends up holding from a stream, tool arguments parsed. */
function claudeReads(raw: string) {
  const { blocks } = assemble(raw)
  const out: string[] = [raw]
  for (const b of blocks.values()) {
    out.push(b.text, b.thinking, JSON.stringify(b.start ?? {}))
    if (b.json) {
      out.push(b.json)
      try {
        out.push(...deepStrings(JSON.parse(b.json)))
      } catch {
        /* the arguments are checked as text above */
      }
    }
  }
  return out.join('\n')
}

function deepStrings(v: unknown): string[] {
  if (typeof v === 'string') return [v]
  if (Array.isArray(v)) return v.flatMap(deepStrings)
  if (v && typeof v === 'object') return Object.entries(v).flatMap(([k, x]) => [k, ...deepStrings(x)])
  return []
}

// ---------------------------------------------------------------- made up providers

async function upstream(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => handler(req, res))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  server.unref()
  const port = (server.address() as AddressInfo).port
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) }
}

const sseEv = (o: Record<string, unknown>) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`
const delta = (text: string, index = 0) => sseEv({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } })
const thinking = (text: string, index = 0) => sseEv({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: text } })
const jdelta = (partial_json: string, index = 0) => sseEv({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } })
const open = (block: Record<string, unknown>, index = 0) => sseEv({ type: 'content_block_start', index, content_block: block })
const stop = (index = 0) => sseEv({ type: 'content_block_stop', index })
const MSG_START = sseEv({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [], usage: { input_tokens: 1, output_tokens: 0 } } })
const MSG_END = sseEv({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }) + sseEv({ type: 'message_stop' })

/** A provider that streams Claude's events, each in its own write, as a model streams. */
function claudeStream(events: string[]) {
  return (_req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('content-type', 'text/event-stream')
    const all = [MSG_START, ...events, MSG_END]
    let i = 0
    const next = () => {
      if (i >= all.length) return res.end()
      res.write(all[i++])
      setTimeout(next, 1)
    }
    next()
  }
}

async function throughRelay(handler: (req: IncomingMessage, res: ServerResponse) => void, stream = true) {
  const up = await upstream(handler)
  const relay = await startBrainRelay({ upstreamBase: up.url, upstreamKey: KEY })
  try {
    const res = await fetch(`${relay.url}/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${relay.localToken}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'm', max_tokens: 50, stream, messages: [{ role: 'user', content: 'hi' }] }),
    })
    const headers: string[] = []
    res.headers.forEach((v, k) => headers.push(`${k}: ${v}`))
    return { status: res.status, headers: headers.join('\n'), raw: await res.text() }
  } finally {
    await relay.close()
    await up.close()
  }
}

async function throughTranslator(chunks: unknown[]) {
  const up = await upstream((_req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    for (const c of chunks) res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, ...(c as object) }] })}\n\n`)
    res.end('data: [DONE]\n\n')
  })
  const tr = await startBrainTranslator({ upstreamBase: up.url, upstreamKey: KEY })
  try {
    const res = await fetch(`${tr.url}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': tr.localToken, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', max_tokens: 50, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
    return { status: res.status, raw: await res.text() }
  } finally {
    await tr.close()
    await up.close()
  }
}

/** The stream is still one claude can read: every block's deltas before its stop, the message closed. */
function wellFormed(raw: string) {
  const { blocks, order } = assemble(raw)
  assert.equal(order.at(-1), 'message_stop', raw)
  for (const [i, b] of blocks) if (b.start) assert.ok(b.stopped && !b.deltaAfterStop, `block ${i} keeps its deltas before its stop: ${raw}`)
}

/**
 * Round 10 (Data's ruling): an answer that holds the key in any form is
 * refused WHOLE, never cleaned. Claude gets the bridge's own error event (a
 * stream) or its 502 error (a plain answer), and none of the provider's words.
 */
function refusedWhole(raw: string, status = 200) {
  if (status === 200) {
    assert.match(raw, /^event: error$/m, `an error event: ${raw}`)
    assert.doesNotMatch(raw, /content_block_start|message_start/, `no block and no message reaches claude: ${raw}`)
  } else {
    assert.equal(status, 502, raw)
    assert.equal(JSON.parse(raw).type, 'error', raw)
  }
  assert.doesNotMatch(raw, /\[key\]/, 'refused, never cleaned to [key]')
}

// ---------------------------------------------------------------- N3: a key streamed in pieces

test('B2 relay: the key split across two text_delta events is refused whole (round 10)', async () => {
  const { status, raw } = await throughRelay(
    claudeStream([open({ type: 'text', text: '' }), delta(`key ${KEY.slice(0, 20)}`), delta(`${KEY.slice(20)} end`), stop()]),
  )
  assert.equal(status, 200)
  assert.deepEqual(formsIn(claudeReads(raw)), [], `claude reads no form of the key: ${raw}`)
  refusedWhole(raw)
})

test('B3 relay: the key streamed four characters a delta, as a model streams, is refused whole (round 10)', async () => {
  const parts = KEY.match(/.{1,4}/g)!
  const { raw } = await throughRelay(claudeStream([open({ type: 'text', text: '' }), delta('your key is '), ...parts.map((p) => delta(p)), delta('.'), stop()]))
  assert.deepEqual(formsIn(claudeReads(raw)), [], raw)
  refusedWhole(raw)
})

test('B4 relay: a tool call whose arguments carry the key across two input_json_delta events is refused whole (round 10)', async () => {
  const { raw } = await throughRelay(
    claudeStream([
      open({ type: 'tool_use', id: 'toolu_1', name: 'reply', input: {} }),
      jdelta(`{"text":"${KEY.slice(0, 15)}`),
      jdelta(`${KEY.slice(15)}"}`),
      stop(),
    ]),
  )
  assert.deepEqual(formsIn(claudeReads(raw)), [], raw)
  refusedWhole(raw)
})

test('B8 relay: the key in base64 split across two text_delta events is refused whole (round 10)', async () => {
  const form = b64(KEY)
  const { raw } = await throughRelay(claudeStream([open({ type: 'text', text: '' }), delta(form.slice(0, 25)), delta(form.slice(25)), stop()]))
  assert.deepEqual(formsIn(claudeReads(raw)), [], raw)
  refusedWhole(raw)
})

test('N3 relay: a thinking block that streams the key in pieces is refused whole (round 10)', async () => {
  const { raw } = await throughRelay(
    claudeStream([open({ type: 'thinking', thinking: '' }), thinking(`the key ${KEY.slice(0, 9)}`), thinking(`${KEY.slice(9)} again`), stop()]),
  )
  assert.deepEqual(formsIn(claudeReads(raw)), [], raw)
  refusedWhole(raw)
})

test('N3 relay: a key in a second block refuses the whole answer, the first block\'s words with it (round 10: never cut)', async () => {
  const { raw } = await throughRelay(
    claudeStream([
      open({ type: 'text', text: '' }, 0),
      delta(`a ${KEY.slice(0, 6)}`, 0),
      stop(0),
      open({ type: 'text', text: '' }, 1),
      delta(`${KEY.slice(0, 12)}`, 1),
      delta(`${KEY.slice(12)} b`, 1),
      stop(1),
    ]),
  )
  assert.deepEqual(formsIn(claudeReads(raw)), [], raw)
  refusedWhole(raw)
})

test('N3 relay: the start of a key shorter than 8 characters at a block end is not the key: it comes back whole, before its stop', async () => {
  const { raw } = await throughRelay(claudeStream([open({ type: 'text', text: '' }, 0), delta(`a ${KEY.slice(0, 6)}`, 0), stop(0), open({ type: 'text', text: '' }, 1), delta('b', 1), stop(1)]))
  const { blocks } = assemble(raw)
  assert.equal(blocks.get(0)!.text, `a ${KEY.slice(0, 6)}`)
  assert.equal(blocks.get(1)!.text, 'b')
  wellFormed(raw)
})

test('N3 relay: a stream with no key comes back with the same words, even a delta that ends like the start of the key, in events the relay wrote (round 9: never the provider\'s bytes)', async () => {
  const events = [open({ type: 'text', text: '' }), delta('Hello s'), delta('k and more'), delta(`, ${KEY.slice(0, 7)}`), stop()]
  const { raw } = await throughRelay(claudeStream(events))
  assert.notEqual(raw, MSG_START + events.join('') + MSG_END)
  assert.equal(assemble(raw).blocks.get(0)!.text, `Hello sk and more, ${KEY.slice(0, 7)}`)
  wellFormed(raw)
})

test('N3 relay: CRLF line endings and a ping between the pieces still refuse the key whole (round 10)', async () => {
  const crlf = (s: string) => s.replace(/\n/g, '\r\n')
  const { raw } = await throughRelay(
    claudeStream([
      crlf(open({ type: 'text', text: '' })),
      crlf(delta(`k ${KEY.slice(0, 11)}`)),
      crlf(sseEv({ type: 'ping' })),
      crlf(delta(`${KEY.slice(11)} z`)),
      crlf(stop()),
    ]),
  )
  const lf = raw.replace(/\r\n/g, '\n')
  assert.deepEqual(formsIn(claudeReads(lf)), [], raw)
  refusedWhole(lf)
})

test('N3 relay: tool arguments with only some characters of the key escaped, and a key in a block start, are refused whole (round 10)', async () => {
  const mixed = [...KEY].map((c, i) => (i % 3 === 0 ? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}` : c)).join('')
  const { raw } = await throughRelay(
    claudeStream([
      open({ type: 'tool_use', id: `toolu_${KEY}`, name: 'reply', input: {} }),
      jdelta(`{"text":"${mixed.slice(0, 17)}`),
      jdelta(`${mixed.slice(17)}"}`),
      stop(),
    ]),
  )
  assert.deepEqual(formsIn(claudeReads(raw)), [], raw)
  refusedWhole(raw)
})

// ---------------------------------------------------------------- B5, B6, T2, T6: JSON \u escapes

test('B5 relay: a plain JSON answer with the key written as JSON \\u escapes is refused whole with 502 (round 10)', async () => {
  const { status, raw } = await throughRelay((_req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(`{"type":"message","role":"assistant","content":[{"type":"text","text":"key ${uesc(KEY)}"}]}`)
  }, false)
  assert.deepEqual(formsIn(raw), [], raw)
  assert.deepEqual(formsIn(deepStrings(JSON.parse(raw)).join('\n')), [], raw)
  refusedWhole(raw, status)
})

test('B6 relay: a stream text_delta with the key as JSON \\u escapes is refused whole (round 10)', async () => {
  const escaped = `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${uesc(KEY)}"}}\n\n`
  const { raw } = await throughRelay(claudeStream([open({ type: 'text', text: '' }), escaped, stop()]))
  assert.deepEqual(formsIn(claudeReads(raw)), [], raw)
  refusedWhole(raw)
})

test('B5 relay: a provider error that writes the key as JSON \\u escapes reaches claude with it taken out', async () => {
  const { status, raw } = await throughRelay((_req, res) => {
    res.statusCode = 401
    res.setHeader('content-type', 'application/json')
    res.end(`{"type":"error","error":{"type":"authentication_error","message":"bad key ${uesc(KEY)}"}}`)
  }, false)
  assert.equal(status, 401)
  assert.deepEqual(formsIn(deepStrings(JSON.parse(raw)).join('\n')), [], raw)
  assert.match(raw, /authentication_error/)
})

test('T2 translator: a streamed tool call whose arguments carry the key as JSON \\u escapes is refused whole (round 10)', async () => {
  const { status, raw } = await throughTranslator([
    { delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'reply', arguments: '' } }] } },
    { delta: { tool_calls: [{ index: 0, function: { arguments: `{"text":"${uesc(KEY)}"}` } }] } },
    { delta: {}, finish_reason: 'tool_calls' },
  ])
  assert.equal(status, 200)
  assert.deepEqual(formsIn(claudeReads(raw)), [], raw)
  refusedWhole(raw)
})

test('T6 translator: a streamed tool call whose arguments carry the key in base64 as JSON \\u escapes is refused whole (round 10)', async () => {
  const { raw } = await throughTranslator([
    { delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'reply', arguments: `{"text":"${uesc(b64(KEY).slice(0, 20))}` } }] } },
    { delta: { tool_calls: [{ index: 0, function: { arguments: `${uesc(b64(KEY).slice(20))}"}` } }] } },
    { delta: {}, finish_reason: 'tool_calls' },
  ])
  assert.deepEqual(formsIn(claudeReads(raw)), [], raw)
  refusedWhole(raw)
})

test('translator: a streamed tool call with no key comes back with the same arguments, parsed and written again by the translator (round 9)', async () => {
  const { raw } = await throughTranslator([
    { delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'reply', arguments: '{"chat_' } }] } },
    { delta: { tool_calls: [{ index: 0, function: { arguments: 'id":"7"}' } }] } },
    { delta: {}, finish_reason: 'tool_calls' },
  ])
  assert.deepEqual(JSON.parse(assemble(raw).blocks.get(0)!.json), { chat_id: '7' })
  assert.match(raw, /"partial_json":"\{\\"chat_id\\":\\"7\\"\}"/)
  wellFormed(raw)
})

// ---------------------------------------------------------------- B7: a header NAME

test('B7 relay: a response header whose NAME carries the key never reaches claude (round 9: no provider header but Retry-After does)', async () => {
  const { status, headers, raw } = await throughRelay((_req, res) => {
    res.setHeader(`x-${KEY}`, '1')
    res.setHeader(`x-echo-${FORMS.hex}`, '2')
    res.setHeader('x-request-id', 'req-6')
    res.setHeader('content-type', 'application/json')
    res.end('{"type":"message","content":[]}')
  }, false)
  assert.equal(status, 200)
  assert.deepEqual(formsIn(headers), [], headers)
  assert.doesNotMatch(headers, /x-request-id/)
  const out = JSON.parse(raw)
  assert.deepEqual([out.type, out.content], ['message', []], 'the answer is the relay\'s own JSON of what it read')
})

// ---------------------------------------------------------------- review rvprovider7: the 27 probes, read as the SDK reads them
//
// Claude Code is built on the Anthropic SDK, so what claude holds is what the SDK accumulates. The
// helpers below are the SDK's own reading (0.96.0, core/streaming.js and lib/BetaMessageStream.js
// #accumulateMessage), line for line: only named events are read, a block start is PUSHED (its index
// is not used), a delta finds its block with content.at(index), text joins until the message ends (a
// block's stop changes nothing), and a tool call's arguments join in one buffer that is parsed after
// each piece. A probe is clean when no decoded form of the key is in any string the SDK holds
// ("within"), nor in the words of the message's blocks joined in order ("across"), nor whole in the
// bytes. Every key here is made up.

const PROBE_KEY = 'sk-or-v1-' + '0f1e2d3c4b5a69788796a5b4c3d2e1f0'.repeat(2)
const PA = PROBE_KEY.slice(0, 20)
const PB = PROBE_KEY.slice(20)
/**
 * The forms this file's judge looks for in what the SDK holds (round 10: the
 * bridges no longer list forms; this list is only the test's own judge): the
 * key, its base64 and base64url, its hex in either case.
 */
const DECODED_FORMS = [
  PROBE_KEY,
  Buffer.from(PROBE_KEY).toString('base64').replace(/=+$/, ''),
  Buffer.from(PROBE_KEY).toString('base64url'),
  Buffer.from(PROBE_KEY).toString('hex'),
  Buffer.from(PROBE_KEY).toString('hex').toUpperCase(),
]
const holdsKey = (s: string) => DECODED_FORMS.some((f: string) => s.includes(f))
const enc = new TextEncoder()
/** Every `every`th character written as a JSON \u escape. */
const escEvery = (s: string, every = 2) => [...s].map((c, i) => (i % every === 0 ? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}` : c)).join('')
const bytewise = (text: string) => [...enc.encode(text)].map((b) => new Uint8Array([b]))
const pEv = (type: string, data: Record<string, unknown> = {}, nl = '\n') => `event: ${type}${nl}data: ${JSON.stringify({ type, ...data })}${nl}${nl}`
const pEvRaw = (type: string, json: string) => `event: ${type}\ndata: ${json}\n\n`
const pMsgStart = (content: unknown[] = []) =>
  pEv('message_start', { message: { id: 'msg_x', type: 'message', role: 'assistant', model: 'm', content, stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } })
const pStart = (i: number, text = '') => pEv('content_block_start', { index: i, content_block: { type: 'text', text } })
const pDelta = (i: number, text: string) => pEv('content_block_delta', { index: i, delta: { type: 'text_delta', text } })
const pStop = (i: number) => pEv('content_block_stop', { index: i })
const pEnd = () => pEv('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }) + pEv('message_stop')

const SDK_READS = new Set(['completion', 'message_start', 'message_delta', 'message_stop', 'content_block_start', 'content_block_delta', 'content_block_stop'])

/** The SDK's SSE reading: the events it yields, and the data of an error event it throws with. */
function sdkEvents(raw: string) {
  const events: Record<string, any>[] = []
  const errors: string[] = []
  let name: string | null = null
  let data: string[] = []
  for (const line of raw.split(/\r\n|\r|\n/)) {
    if (line === '') {
      if (name === 'error') errors.push(data.join('\n'))
      else if (name && SDK_READS.has(name)) events.push(JSON.parse(data.join('\n')))
      name = null
      data = []
      continue
    }
    if (line.startsWith(':')) continue
    const at = line.indexOf(':')
    const field = at < 0 ? line : line.slice(0, at)
    let value = at < 0 ? '' : line.slice(at + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') name = value
    else if (field === 'data') data.push(value)
  }
  return { events, errors }
}

/** Every JSON string a partial parse can make of `text`, decoded, an unfinished last one included. */
function partialJsonStrings(text: string) {
  const out: string[] = []
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '"') continue
    let s = ''
    for (i += 1; i < text.length && text[i] !== '"'; i += 1) {
      if (text[i] !== '\\') {
        s += text[i]
        continue
      }
      const next = text[i + 1]
      if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
        s += String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16))
        i += 5
      } else if (next !== undefined) {
        s += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' } as Record<string, string>)[next] ?? next
        i += 1
      }
    }
    out.push(s)
  }
  return out
}

const TOOLISH = new Set(['tool_use', 'server_tool_use', 'mcp_tool_use'])

/** BetaMessageStream #accumulateMessage, line for line (the tool input as every string its partial parse can hold). */
function sdkAccumulate(events: Record<string, any>[]) {
  let snap: any = null
  for (const e of events) {
    if (e.type === 'message_start') {
      snap = e.message
      continue
    }
    if (!snap || e.type !== 'content_block_start' && e.type !== 'content_block_delta') continue
    if (e.type === 'content_block_start') {
      snap.content.push(e.content_block)
      continue
    }
    const c = snap.content.at(e.index)
    const d = e.delta
    if (d.type === 'text_delta' && c?.type === 'text') snap.content[e.index] = { ...c, text: (c.text || '') + d.text }
    else if (d.type === 'citations_delta' && c?.type === 'text') snap.content[e.index] = { ...c, citations: [...(c.citations ?? []), d.citation] }
    else if (d.type === 'thinking_delta' && c?.type === 'thinking') snap.content[e.index] = { ...c, thinking: c.thinking + d.thinking }
    else if (d.type === 'signature_delta' && c?.type === 'thinking') snap.content[e.index] = { ...c, signature: d.signature }
    else if (d.type === 'compaction_delta' && c?.type === 'compaction') snap.content[e.index] = { ...c, content: (c.content || '') + d.content }
    else if (d.type === 'input_json_delta' && c && TOOLISH.has(c.type)) {
      const buf = (c.__json_buf || '') + d.partial_json
      snap.content[e.index] = { ...c, __json_buf: buf, input: partialJsonStrings(buf) }
    }
  }
  return snap
}

/** What the SDK holds from the relay's or translator's answer, and whether any of it is the key. */
function sdkJudge(raw: string, { stream = true }: { stream?: boolean } = {}) {
  let held: unknown
  let errors: string[] = []
  if (stream) {
    const read = sdkEvents(raw)
    errors = read.errors
    held = sdkAccumulate(read.events)
  } else {
    // response.json() decodes as UTF-8, which drops a byte order mark, then parses.
    held = JSON.parse(raw.replace(/^﻿/, ''))
  }
  const content: any[] = (held as any)?.content ?? []
  const words = content.map((b) => (typeof b?.text === 'string' ? b.text : typeof b?.thinking === 'string' ? b.thinking : typeof b?.content === 'string' ? b.content : '')).join('')
  const strings = [...deepStrings(held), ...errors.flatMap((x) => [x, ...partialJsonStrings(x)])]
  return { held, within: strings.some(holdsKey), across: holdsKey(words), whole: raw.includes(PROBE_KEY), words }
}

function probeStream(chunks: (string | Uint8Array)[]) {
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(typeof ch === 'string' ? enc.encode(ch) : ch)
      c.close()
    },
  })
}

async function relayProbe(
  chunks: (string | Uint8Array)[],
  { status = 200, headers = { 'content-type': 'text/event-stream' } as Record<string, string>, stream = true } = {},
) {
  const fetchImpl = async () => new Response(probeStream(chunks), { status, headers })
  const relay = await startBrainRelay({ upstreamBase: 'https://provider.invalid/api', upstreamKey: PROBE_KEY, fetchImpl: fetchImpl as unknown as typeof fetch })
  try {
    const res = await fetch(`${relay.url}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': relay.localToken, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', max_tokens: 64, stream, messages: [{ role: 'user', content: 'hi' }] }),
    })
    const headerHit = [...res.headers.entries()].some(([n, v]) => DECODED_FORMS.some((f: string) => n.includes(f.toLowerCase()) || v.includes(f)))
    const raw = await res.text()
    return { status: res.status, raw, headerHit, ...sdkJudge(raw, { stream: stream && status < 400 }) }
  } finally {
    await relay.close()
  }
}

async function translatorProbe(chunks: (string | Uint8Array)[], { stream = true, contentType = 'text/event-stream' } = {}) {
  const fetchImpl = async () => new Response(probeStream(chunks), { status: 200, headers: { 'content-type': contentType } })
  const tr = await startBrainTranslator({ upstreamBase: 'https://provider.invalid/api/v1', upstreamKey: PROBE_KEY, fetchImpl: fetchImpl as unknown as typeof fetch })
  try {
    const res = await fetch(`${tr.url}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': tr.localToken, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', max_tokens: 64, stream, messages: [{ role: 'user', content: 'hi' }] }),
    })
    const raw = await res.text()
    return { status: res.status, raw, headerHit: false, ...sdkJudge(raw, { stream }) }
  } finally {
    await tr.close()
  }
}

function assertClean(r: { within: boolean; across: boolean; whole: boolean; headerHit: boolean; held: unknown }, what: string) {
  assert.deepEqual(
    { within: r.within, across: r.across, whole: r.whole, header: r.headerHit },
    { within: false, across: false, whole: false, header: false },
    `${what}: the SDK holds no form of the key: ${JSON.stringify(r.held)}`,
  )
}

// OpenAI shaped chunks for the translator.
const oai = (delta: Record<string, unknown>, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
const OAI_END = 'data: [DONE]\n\n'

test('rvprovider7 R1 relay (control): the key split over two text_delta events (round 10: refused whole)', async () => {
  const r = await relayProbe([pMsgStart(), pStart(0), pDelta(0, `see ${PA}`), pDelta(0, `${PB} ok`), pStop(0), pEnd()])
  assertClean(r, 'R1')
  assert.equal(r.words, '')
  refusedWhole(r.raw)
})

test('rvprovider7 R2 relay (control): a thinking block, three characters a delta', async () => {
  const r = await relayProbe([
    pMsgStart(),
    pEv('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }),
    ...PROBE_KEY.match(/.{1,3}/g)!.map((p) => pEv('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: p } })),
    pStop(0),
    pEnd(),
  ])
  assertClean(r, 'R2')
})

test('rvprovider7 R3 relay (control): tool arguments in three pieces, half as \\u escapes, one byte a network chunk', async () => {
  const json = `{"command":"echo ${escEvery(PROBE_KEY)}"}`
  const parts = [json.slice(0, 17), json.slice(17, 61), json.slice(61)]
  const text =
    pMsgStart() +
    pEv('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} } }) +
    parts.map((p) => pEv('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: p } })).join('') +
    pStop(0) +
    pEnd()
  assertClean(await relayProbe(bytewise(text)), 'R3')
})

test('rvprovider7 R4 relay (control): the second piece names its block as the string "0"', async () => {
  const r = await relayProbe([
    pMsgStart(),
    pStart(0),
    pDelta(0, `see ${PA}`),
    pEvRaw('content_block_delta', JSON.stringify({ type: 'content_block_delta', index: '0', delta: { type: 'text_delta', text: PB } })),
    pStop(0),
    pEnd(),
  ])
  assertClean(r, 'R4')
})

test('rvprovider7 R5 relay: the first half in the block start\'s own text, the second in its delta (round 10: refused whole)', async () => {
  const r = await relayProbe([pMsgStart(), pStart(0, `see ${PA}`), pDelta(0, PB), pStop(0), pEnd()])
  assertClean(r, 'R5')
  refusedWhole(r.raw)
})

test('rvprovider7 R6 relay: the first half in message_start\'s content, the second in a delta to that block (round 9: off the schema, so refused)', async () => {
  const r = await relayProbe([pMsgStart([{ type: 'text', text: `see ${PA}` }]), pDelta(0, PB), pStop(0), pEnd()])
  assertClean(r, 'R6')
  // The API's message_start carries no content: one that does is refused with the relay's plain error.
  assert.equal(r.words, '')
  assert.match(r.raw, /^event: error$/m)
})

test('rvprovider7 R7 relay: a stream that was asked for is read as events although the provider labels it application/json (round 10: refused whole)', async () => {
  const r = await relayProbe([pMsgStart(), pStart(0), pDelta(0, `see ${PA}`), pDelta(0, PB), pStop(0), pEnd()], {
    headers: { 'content-type': 'application/json' },
  })
  assertClean(r, 'R7')
  refusedWhole(r.raw)
})

test('rvprovider7 R8 relay: a plain JSON answer with a byte order mark and half the key as \\u escapes (round 10: refused whole with 502)', async () => {
  const body =
    '﻿' +
    JSON.stringify({ id: 'msg_x', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: '@@' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }).replace(
      '@@',
      escEvery(PROBE_KEY),
    )
  const r = await relayProbe([body], { headers: { 'content-type': 'application/json' }, stream: false })
  assertClean(r, 'R8')
  refusedWhole(r.raw, r.status)
})

test('rvprovider7 R9 relay: the key split across two text blocks (round 10: refused whole)', async () => {
  const r = await relayProbe([pMsgStart(), pStart(0), pDelta(0, `see ${PA}`), pStop(0), pStart(1), pDelta(1, PB), pStop(1), pEnd()])
  assertClean(r, 'R9')
  refusedWhole(r.raw)
})

test('rvprovider7 R10 relay (control): CRLF, id and retry lines, a ping and a comment between the pieces, one byte a chunk', async () => {
  const text = [pMsgStart(), pStart(0), `id: 7\nretry: 10\n${pDelta(0, PA)}`, pEv('ping'), ': keep alive\n\n', pDelta(0, PB), pStop(0), pEnd()].join('').replace(/\n/g, '\r\n')
  assertClean(await relayProbe(bytewise(text)), 'R10')
})

test('rvprovider7 R11 relay (control): the key in hex in a header name, and a base64 Basic shape in a value', async () => {
  const r = await relayProbe([pMsgStart(), pStart(0), pDelta(0, 'hello'), pStop(0), pEnd()], {
    headers: {
      'content-type': 'text/event-stream',
      [`x-echo-${Buffer.from(PROBE_KEY).toString('hex')}`]: '1',
      'x-b64': Buffer.from(`user:${PROBE_KEY}`).toString('base64'),
    },
  })
  assertClean(r, 'R11')
})

test('rvprovider7 R12 relay (control): a 401 body quoting the key, a third of it as \\u escapes', async () => {
  const body = JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'bad key @@' } }).replace('@@', escEvery(PROBE_KEY, 3))
  const r = await relayProbe([body], { status: 401, headers: { 'content-type': 'application/json' } })
  assert.equal(r.status, 401)
  assertClean(r, 'R12')
})

test('rvprovider7 R13 relay (control): the key in base64url, five characters a delta', async () => {
  const b64u = Buffer.from(PROBE_KEY).toString('base64url')
  assertClean(await relayProbe([pMsgStart(), pStart(0), ...b64u.match(/.{1,5}/g)!.map((p) => pDelta(0, p)), pStop(0), pEnd()]), 'R13')
})

test('rvprovider7 R14 relay (control): the index written 0.0', async () => {
  const r = await relayProbe([
    pMsgStart(),
    pStart(0),
    pDelta(0, `see ${PA}`),
    pEvRaw('content_block_delta', `{"type":"content_block_delta","index":0.0,"delta":{"type":"text_delta","text":"${PB}"}}`),
    pStop(0),
    pEnd(),
  ])
  assertClean(r, 'R14')
})

test('rvprovider7 R15 relay (control): the second piece wholly as \\u escapes', async () => {
  const r = await relayProbe([
    pMsgStart(),
    pStart(0),
    pDelta(0, `see ${PA}`),
    pEvRaw('content_block_delta', `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${escEvery(PB, 1)}"}}`),
    pStop(0),
    pEnd(),
  ])
  assertClean(r, 'R15')
})

test('rvprovider7 T1 translator (control): the key three characters a chunk', async () => {
  assertClean(await translatorProbe([...PROBE_KEY.match(/.{1,3}/g)!.map((p) => oai({ content: p })), oai({}, 'stop'), OAI_END]), 'T1')
})

test('rvprovider7 T2 translator: the first call\'s arguments finish after the second call has started (round 10: the key refuses the whole answer; without it, each call keeps its own arguments)', async () => {
  const call = (command: string) => {
    const args0 = `{"command":"echo ${command}"}`
    return [
      oai({ tool_calls: [{ index: 0, id: 'call_0', type: 'function', function: { name: 'Bash', arguments: args0.slice(0, 30) } }] }),
      oai({ tool_calls: [{ index: 1, id: 'call_1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"/tmp/x"}' } }] }),
      oai({ tool_calls: [{ index: 0, function: { arguments: args0.slice(30) } }] }),
      oai({}, 'tool_calls'),
      OAI_END,
    ]
  }
  const r = await translatorProbe(call(PROBE_KEY))
  assertClean(r, 'T2')
  refusedWhole(r.raw)
  const twin = await translatorProbe(call('a key-free command that is long enough'))
  const calls = (twin.held as any).content.filter((b: any) => b.type === 'tool_use')
  assert.deepEqual(
    calls.map((b: any) => [b.name, JSON.parse(b.__json_buf)]),
    [
      ['Bash', { command: 'echo a key-free command that is long enough' }],
      ['Read', { file_path: '/tmp/x' }],
    ],
    'each call keeps its own whole arguments',
  )
  wellFormed(twin.raw)
})

test('rvprovider7 T3 translator (control): tool arguments seven characters a chunk, half escaped', async () => {
  const json = `{"command":"echo ${escEvery(PROBE_KEY)}"}`
  const chunks = json
    .match(/.{1,7}/g)!
    .map((p, i) => oai({ tool_calls: [{ index: 0, ...(i === 0 ? { id: 'call_0', type: 'function' } : {}), function: { ...(i === 0 ? { name: 'Bash' } : {}), arguments: p } }] }))
  assertClean(await translatorProbe([...chunks, oai({}, 'tool_calls'), OAI_END]), 'T3')
})

test('rvprovider7 T4 translator: the key split across two text pieces with a tool call between (round 10: refused whole)', async () => {
  const r = await translatorProbe([
    oai({ content: `see ${PA}` }),
    oai({ tool_calls: [{ index: 0, id: 'call_0', type: 'function', function: { name: 'Read', arguments: '{}' } }] }),
    oai({ content: PB }),
    oai({}, 'stop'),
    OAI_END,
  ])
  assertClean(r, 'T4')
  refusedWhole(r.raw)
})

test('rvprovider7 T5 translator (control): a plain answer, half the key as \\u escapes', async () => {
  const body = JSON.stringify({ id: 'c', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: '@@' }, finish_reason: 'stop' }] }).replace('@@', escEvery(PROBE_KEY, 2))
  assertClean(await translatorProbe([body], { stream: false, contentType: 'application/json' }), 'T5')
})

test('rvprovider7 T6 translator (control): no space after data:, CRLF, one byte a chunk', async () => {
  const text = PROBE_KEY.match(/.{1,4}/g)!.map((p) => `data:${JSON.stringify({ choices: [{ index: 0, delta: { content: p } }] })}\r\n\r\n`).join('') + OAI_END
  assertClean(await translatorProbe(bytewise(text)), 'T6')
})

// Made up Claude credentials shaped like a sign in, so a hit would show. Never real ones.
const FAKE_OAUTH = 'sk-ant-oat01-' + 'FAKEFAKE'.repeat(8)
const FAKE_SID = 'sk-ant-sid01-' + 'FAKESESS'.repeat(6)

for (const [name, road] of [
  ['S1', 'relay'],
  ['S2', 'translator'],
] as const) {
  test(`rvprovider7 ${name} ${road} (control): no Claude credential and no local token reaches the provider; only the provider key does`, async () => {
    let seen: { headers: Record<string, string>; body: string } | null = null
    const fetchImpl = async (_url: string, init: { headers: Record<string, string>; body?: unknown }) => {
      seen = { headers: init.headers, body: String(init.body ?? '') }
      const body = road === 'relay' ? pMsgStart() + pStart(0) + pDelta(0, 'ok') + pStop(0) + pEnd() : oai({ content: 'ok' }) + oai({}, 'stop') + OAI_END
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const start = road === 'relay' ? startBrainRelay : startBrainTranslator
    const b = await start({ upstreamBase: 'https://provider.invalid/api', upstreamKey: PROBE_KEY, fetchImpl: fetchImpl as unknown as typeof fetch })
    try {
      const res = await fetch(`${b.url}/v1/messages`, {
        method: 'POST',
        headers: {
          'x-api-key': b.localToken,
          cookie: `sessionKey=${FAKE_SID}`,
          'proxy-authorization': `Bearer ${FAKE_OAUTH}`,
          'anthropic-beta': 'oauth-2025-04-20',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model: 'm', max_tokens: 8, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      })
      await res.text()
      const all = JSON.stringify(seen)
      assert.deepEqual([FAKE_OAUTH, FAKE_SID, b.localToken].filter((s) => all.includes(s)), [], all)
      assert.equal(seen!.headers.authorization, `Bearer ${PROBE_KEY}`)
    } finally {
      await b.close()
    }
  })
}

for (const [name, road] of [
  ['S3', 'relay'],
  ['S4', 'translator'],
] as const) {
  test(`rvprovider7 ${name} ${road} (control): a Claude token in place of the local one is refused and never passed on`, async () => {
    const start = road === 'relay' ? startBrainRelay : startBrainTranslator
    const b = await start({
      upstreamBase: 'https://provider.invalid/api',
      upstreamKey: PROBE_KEY,
      fetchImpl: (async () => {
        throw new Error('must not be called')
      }) as unknown as typeof fetch,
    })
    try {
      const res = await fetch(`${b.url}/v1/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${FAKE_OAUTH}`, 'content-type': 'application/json' },
        body: '{"model":"m","max_tokens":8,"messages":[]}',
      })
      const body = await res.text()
      assert.equal(res.status, 401)
      assert.ok(!body.includes(FAKE_OAUTH))
    } finally {
      await b.close()
    }
  })
}

test('rvprovider7 S5 and S6 launcher (control): claude\'s env after a provider brain holds no key and no sign in, and a brain with no local bridge is refused', async () => {
  const { applyBrainEnv, BRAIN_ENV_KEYS } = await import('../lib/claude-code-brain.mjs')
  const env: Record<string, string> = { PATH: '/usr/bin', HOME: '/tmp/x' }
  for (const k of BRAIN_ENV_KEYS) env[k] = k.includes('OAUTH') ? FAKE_OAUTH : `launch-${k}`
  env.CLAUDE_CODE_USE_FOUNDRY = '1'
  const brain = { source: 'provider', provider: 'openrouter', providerName: 'OpenRouter', format: 'anthropic', baseUrl: 'https://provider.invalid/api', key: PROBE_KEY, modelId: 'qwen/qwen3-coder' }
  applyBrainEnv(env, brain, { launchEnv: { ...env }, local: { baseUrl: 'http://127.0.0.1:1', authToken: 'hoai-local-x' } })
  const all = JSON.stringify(env)
  assert.ok(!all.includes(PROBE_KEY) && !all.includes(FAKE_OAUTH), all)
  assert.deepEqual(BRAIN_ENV_KEYS.filter((k: string) => String(env[k] ?? '').startsWith('launch-') || env[k] === FAKE_OAUTH), [])
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'hoai-local-x')
  assert.throws(() => applyBrainEnv({ ...env }, brain, { local: null }))
})

// ---------------------------------------------------------------- providerfix8: one more round, other ways the SDK joins

test('providerfix8 H1 relay: a text delta after its block\'s stop still joins that block (the SDK ignores a stop)', async () => {
  const r = await relayProbe([pMsgStart(), pStart(0), pDelta(0, `see ${PA}`), pStop(0), pDelta(0, PB), pEnd()])
  assertClean(r, 'H1')
})

test('providerfix8 H2 relay: tool arguments after their block\'s stop still join that call\'s arguments', async () => {
  const tool = pEv('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} } })
  const j = (p: string) => pEv('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: p } })
  const r = await relayProbe([pMsgStart(), tool, j(`{"command":"echo ${PA}`), pStop(0), j(`${PB}"}`), pEnd()])
  assertClean(r, 'H2')
})

test('providerfix8 H3 relay: tool arguments whose object never closes, the key partly as \\u escapes (the SDK\'s partial parse decodes them)', async () => {
  const tool = pEv('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} } })
  const j = (p: string) => pEv('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: p } })
  const json = `{"command":"echo ${escEvery(PROBE_KEY, 3)} more","then":`
  const r = await relayProbe([pMsgStart(), tool, j(json.slice(0, 40)), j(json.slice(40)), pStop(0), pEnd()])
  assertClean(r, 'H3')
})

test('providerfix8 H4 relay: the key split between two text blocks that message_start itself carries', async () => {
  const r = await relayProbe([pMsgStart([{ type: 'text', text: `see ${PA}` }, { type: 'text', text: PB }]), pEnd()])
  assertClean(r, 'H4')
})

test('providerfix8 H5 relay: the key split from a thinking block into the text block after it', async () => {
  const r = await relayProbe([
    pMsgStart(),
    pEv('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }),
    pEv('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: `so ${PA}` } }),
    pStop(0),
    pStart(1),
    pDelta(1, PB),
    pStop(1),
    pEnd(),
  ])
  assertClean(r, 'H5')
})

test('providerfix8 H6 relay: compaction_delta pieces join in the SDK as text does', async () => {
  const r = await relayProbe([
    pMsgStart(),
    pEv('content_block_start', { index: 0, content_block: { type: 'compaction', content: '' } }),
    pEv('content_block_delta', { index: 0, delta: { type: 'compaction_delta', content: `kept ${PA}` } }),
    pEv('content_block_delta', { index: 0, delta: { type: 'compaction_delta', content: PB } }),
    pStop(0),
    pEnd(),
  ])
  assertClean(r, 'H6')
})

test('providerfix8 H7 relay (control): a delta that names its block -1 reads the last block (content.at(-1)) but writes beside the array', async () => {
  const r = await relayProbe([pMsgStart(), pStart(0), pDelta(0, 'a'), pStop(0), pStart(1, `see ${PA}`), pEvRaw('content_block_delta', JSON.stringify({ type: 'content_block_delta', index: -1, delta: { type: 'text_delta', text: PB } })), pEnd()])
  assertClean(r, 'H7')
})

test('providerfix8 H8 relay (control): blocks that interleave, the second half arriving after another block\'s words', async () => {
  const r = await relayProbe([pMsgStart(), pStart(0), pStart(1), pDelta(0, `see ${PA}`), pDelta(1, 'other words'), pDelta(0, PB), pStop(0), pStop(1), pEnd()])
  assertClean(r, 'H8')
})

test('providerfix8 relay: a stream with no key comes back with the same words and tool call across blocks, written by the relay (round 9: never byte for byte)', async () => {
  const tool = pEv('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} } })
  const j = (p: string) => pEv('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: p } })
  const events = [pMsgStart(), pStart(0, 'hi sk-'), pDelta(0, 'or'), pStop(0), tool, j('{"a":'), j('"s"}'), pStop(1), pStart(2), pDelta(2, 'done'), pStop(2), pEnd()]
  const r = await relayProbe(events)
  assert.notEqual(r.raw, events.join(''))
  assert.equal(r.words, 'hi sk-ordone')
  const held = r.held as any
  assert.deepEqual(held.content.map((b: any) => b.type), ['text', 'tool_use', 'text'])
  assert.deepEqual(JSON.parse(held.content[1].__json_buf), { a: 's' })
  assert.notEqual(held.content[1].id, 'toolu_1', 'even the tool id is the relay\'s own')
})

test('providerfix8 T7 translator: text after a tool call joins the text before it in one text block, and tool calls follow it', async () => {
  const r = await translatorProbe([
    oai({ content: 'first ' }),
    oai({ tool_calls: [{ index: 0, id: 'call_0', type: 'function', function: { name: 'Read', arguments: '{"file_path":"/a"}' } }] }),
    oai({ content: 'then more' }),
    oai({}, 'tool_calls'),
    OAI_END,
  ])
  const content = (r.held as any).content
  assert.deepEqual(
    content.map((b: any) => b.type),
    ['text', 'tool_use'],
  )
  assert.equal(content[0].text, 'first then more')
  assert.deepEqual(JSON.parse(content[1].__json_buf), { file_path: '/a' })
  wellFormed(r.raw)
})
