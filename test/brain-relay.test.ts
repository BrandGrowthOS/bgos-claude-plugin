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

// ---------------------------------------------------------------- N3: a key streamed in pieces

test('B2 relay: the key split across two text_delta events reaches claude as [key]', async () => {
  const { status, raw } = await throughRelay(
    claudeStream([open({ type: 'text', text: '' }), delta(`key ${KEY.slice(0, 20)}`), delta(`${KEY.slice(20)} end`), stop()]),
  )
  assert.equal(status, 200)
  assert.deepEqual(formsIn(claudeReads(raw)), [], `claude reads no form of the key: ${raw}`)
  assert.equal(assemble(raw).blocks.get(0)!.text, 'key [key] end')
  wellFormed(raw)
})

test('B3 relay: the key streamed four characters a delta, as a model streams, reaches claude as [key]', async () => {
  const parts = KEY.match(/.{1,4}/g)!
  const { raw } = await throughRelay(claudeStream([open({ type: 'text', text: '' }), delta('your key is '), ...parts.map((p) => delta(p)), delta('.'), stop()]))
  assert.deepEqual(formsIn(claudeReads(raw)), [], raw)
  assert.equal(assemble(raw).blocks.get(0)!.text, 'your key is [key].')
  wellFormed(raw)
})

test('B4 relay: a tool call whose arguments carry the key across two input_json_delta events reaches claude as [key]', async () => {
  const { raw } = await throughRelay(
    claudeStream([
      open({ type: 'tool_use', id: 'toolu_1', name: 'reply', input: {} }),
      jdelta(`{"text":"${KEY.slice(0, 15)}`),
      jdelta(`${KEY.slice(15)}"}`),
      stop(),
    ]),
  )
  assert.deepEqual(formsIn(claudeReads(raw)), [], raw)
  assert.deepEqual(JSON.parse(assemble(raw).blocks.get(0)!.json), { text: '[key]' }, 'the arguments still parse, the key as [key]')
  wellFormed(raw)
})

test('B8 relay: the key in base64 split across two text_delta events reaches claude as [key]', async () => {
  const form = b64(KEY)
  const { raw } = await throughRelay(claudeStream([open({ type: 'text', text: '' }), delta(form.slice(0, 25)), delta(form.slice(25)), stop()]))
  assert.deepEqual(formsIn(claudeReads(raw)), [], raw)
  assert.match(assemble(raw).blocks.get(0)!.text, /\[key\]/)
  wellFormed(raw)
})

test('N3 relay: a thinking block that streams the key in pieces reaches claude as [key]', async () => {
  const { raw } = await throughRelay(
    claudeStream([open({ type: 'thinking', thinking: '' }), thinking(`the key ${KEY.slice(0, 9)}`), thinking(`${KEY.slice(9)} again`), stop()]),
  )
  assert.deepEqual(formsIn(claudeReads(raw)), [], raw)
  assert.equal(assemble(raw).blocks.get(0)!.thinking, 'the key [key] again')
  wellFormed(raw)
})

test('N3 relay: two blocks each keep their own scrubber; a key prefix at a block end is sent before that block stops', async () => {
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
  const { blocks } = assemble(raw)
  assert.equal(blocks.get(0)!.text, `a ${KEY.slice(0, 6)}`, 'the start of a key alone is not the key: it goes through, before its stop')
  assert.equal(blocks.get(1)!.text, '[key] b')
  assert.deepEqual(formsIn(claudeReads(raw)), [], raw)
  wellFormed(raw)
})

test('N3 relay: a stream with no key goes through byte for byte, by event, even a delta that ends like the start of the key', async () => {
  const events = [open({ type: 'text', text: '' }), delta('Hello s'), delta('k and more'), delta(`, ${KEY.slice(0, 7)}`), stop()]
  const { raw } = await throughRelay(claudeStream(events))
  assert.equal(raw, MSG_START + events.join('') + MSG_END)
})

test('N3 relay: CRLF line endings and a ping between the pieces still give claude [key]', async () => {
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
  assert.equal(assemble(lf).blocks.get(0)!.text, 'k [key] z')
  wellFormed(lf)
})

test('N3 relay: tool arguments with only some characters of the key escaped, and a key in a block start, reach claude as [key]', async () => {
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
  assert.deepEqual(JSON.parse(assemble(raw).blocks.get(0)!.json), { text: '[key]' })
  wellFormed(raw)
})

// ---------------------------------------------------------------- B5, B6, T2, T6: JSON \u escapes

test('B5 relay: a plain JSON answer with the key written as JSON \\u escapes reaches claude as [key]', async () => {
  const { status, raw } = await throughRelay((_req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(`{"type":"message","role":"assistant","content":[{"type":"text","text":"key ${uesc(KEY)}"}]}`)
  }, false)
  assert.equal(status, 200)
  assert.deepEqual(formsIn(raw), [], raw)
  assert.deepEqual(formsIn(deepStrings(JSON.parse(raw)).join('\n')), [], raw)
  assert.equal(JSON.parse(raw).content[0].text, 'key [key]')
})

test('B6 relay: a stream text_delta with the key as JSON \\u escapes reaches claude as [key]', async () => {
  const escaped = `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${uesc(KEY)}"}}\n\n`
  const { raw } = await throughRelay(claudeStream([open({ type: 'text', text: '' }), escaped, stop()]))
  assert.deepEqual(formsIn(claudeReads(raw)), [], raw)
  assert.equal(assemble(raw).blocks.get(0)!.text, '[key]')
  wellFormed(raw)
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

test('T2 translator: a streamed tool call whose arguments carry the key as JSON \\u escapes reaches claude as [key]', async () => {
  const { status, raw } = await throughTranslator([
    { delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'reply', arguments: '' } }] } },
    { delta: { tool_calls: [{ index: 0, function: { arguments: `{"text":"${uesc(KEY)}"}` } }] } },
    { delta: {}, finish_reason: 'tool_calls' },
  ])
  assert.equal(status, 200)
  assert.deepEqual(formsIn(claudeReads(raw)), [], raw)
  assert.deepEqual(JSON.parse(assemble(raw).blocks.get(0)!.json), { text: '[key]' })
  wellFormed(raw)
})

test('T6 translator: a streamed tool call whose arguments carry the key in base64 as JSON \\u escapes reaches claude as [key]', async () => {
  const { raw } = await throughTranslator([
    { delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'reply', arguments: `{"text":"${uesc(b64(KEY).slice(0, 20))}` } }] } },
    { delta: { tool_calls: [{ index: 0, function: { arguments: `${uesc(b64(KEY).slice(20))}"}` } }] } },
    { delta: {}, finish_reason: 'tool_calls' },
  ])
  assert.deepEqual(formsIn(claudeReads(raw)), [], raw)
  assert.deepEqual(JSON.parse(assemble(raw).blocks.get(0)!.json), { text: '[key]' })
  wellFormed(raw)
})

test('translator: a streamed tool call with no key still streams its arguments as they came', async () => {
  const { raw } = await throughTranslator([
    { delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'reply', arguments: '{"chat_' } }] } },
    { delta: { tool_calls: [{ index: 0, function: { arguments: 'id":"7"}' } }] } },
    { delta: {}, finish_reason: 'tool_calls' },
  ])
  assert.deepEqual(JSON.parse(assemble(raw).blocks.get(0)!.json), { chat_id: '7' })
  assert.match(raw, /"partial_json":"\{\\"chat_"/)
  wellFormed(raw)
})

// ---------------------------------------------------------------- B7: a header NAME

test('B7 relay: a response header whose NAME carries the key never reaches claude; the other headers do', async () => {
  const { status, headers, raw } = await throughRelay((_req, res) => {
    res.setHeader(`x-${KEY}`, '1')
    res.setHeader(`x-echo-${FORMS.hex}`, '2')
    res.setHeader('x-request-id', 'req-6')
    res.setHeader('content-type', 'application/json')
    res.end('{"type":"message","content":[]}')
  }, false)
  assert.equal(status, 200)
  assert.deepEqual(formsIn(headers), [], headers)
  assert.match(headers, /x-request-id: req-6/)
  assert.equal(raw, '{"type":"message","content":[]}')
})
