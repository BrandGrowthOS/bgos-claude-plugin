/**
 * The bridges beside a provider agent, in its launcher's own process, so the
 * provider's key never enters claude (review rvprovider1 S1): the relay
 * (startBrainRelay, below) for a provider that speaks Claude's own format
 * (OpenRouter), and the translator for one that speaks the OpenAI format.
 *
 * The small local translator beside one agent whose provider speaks the
 * OpenAI chat format (Venice, most "Other" addresses). Claude Code speaks
 * Claude's message format to it on this computer; it speaks the OpenAI
 * format to the provider, streaming and tool calls included.
 *
 * One translator per agent, started by that agent's launcher, in the
 * launcher's own process, on 127.0.0.1 and a free port. It holds the
 * provider's key in memory only, and answers only a caller that presents the
 * random local token the launcher gave that agent's claude, so no other
 * program on the computer can spend the key through it. It stops with the
 * launcher.
 */

import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'

const MAX_BODY_BYTES = 32 * 1024 * 1024

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

function imagePart(block) {
  const src = block?.source
  if (src?.type === 'base64' && typeof src.data === 'string') {
    return { type: 'image_url', image_url: { url: `data:${src.media_type || 'image/png'};base64,${src.data}` } }
  }
  if (src?.type === 'url' && typeof src.url === 'string') return { type: 'image_url', image_url: { url: src.url } }
  return null
}

/** Claude's request body to an OpenAI chat completions body. Exported for tests. */
export function toOpenAiRequest(body) {
  const messages = []
  const system = textOf(body.system)
  if (system) messages.push({ role: 'system', content: system })
  for (const m of Array.isArray(body.messages) ? body.messages : []) {
    if (typeof m.content === 'string') {
      messages.push({ role: m.role, content: m.content })
      continue
    }
    const blocks = Array.isArray(m.content) ? m.content : []
    if (m.role === 'assistant') {
      const text = textOf(blocks)
      const calls = blocks
        .filter((b) => b?.type === 'tool_use')
        .map((b) => ({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }))
      const out = { role: 'assistant', content: text || null }
      if (calls.length) out.tool_calls = calls
      messages.push(out)
      continue
    }
    // A user turn: tool results first (each its own tool message), then what the person said.
    for (const b of blocks) {
      if (b?.type !== 'tool_result') continue
      const content = typeof b.content === 'string' ? b.content : textOf(b.content)
      messages.push({ role: 'tool', tool_call_id: b.tool_use_id, content: b.is_error ? `Error: ${content}` : content })
    }
    const parts = []
    for (const b of blocks) {
      if (b?.type === 'text' && typeof b.text === 'string') parts.push({ type: 'text', text: b.text })
      else if (b?.type === 'image') {
        const img = imagePart(b)
        if (img) parts.push(img)
      }
    }
    if (!parts.length) continue
    messages.push({
      role: 'user',
      content: parts.every((p) => p.type === 'text') ? parts.map((p) => p.text).join('\n') : parts,
    })
  }
  const out = { model: body.model, messages, max_tokens: body.max_tokens }
  if (body.temperature !== undefined) out.temperature = body.temperature
  if (body.top_p !== undefined) out.top_p = body.top_p
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) out.stop = body.stop_sequences
  if (Array.isArray(body.tools) && body.tools.length) {
    out.tools = body.tools
      .filter((t) => t && typeof t.name === 'string' && t.input_schema)
      .map((t) => ({ type: 'function', function: { name: t.name, description: t.description ?? '', parameters: t.input_schema } }))
    const choice = body.tool_choice
    if (choice?.type === 'any') out.tool_choice = 'required'
    else if (choice?.type === 'tool' && choice.name) out.tool_choice = { type: 'function', function: { name: choice.name } }
    else if (choice?.type === 'none') out.tool_choice = 'none'
  }
  if (body.stream) {
    out.stream = true
    out.stream_options = { include_usage: true }
  }
  return out
}

function stopReason(finish) {
  if (finish === 'tool_calls' || finish === 'function_call') return 'tool_use'
  if (finish === 'length') return 'max_tokens'
  if (finish === 'stop_sequence') return 'stop_sequence'
  return 'end_turn'
}

function parseArgs(text) {
  try {
    const value = JSON.parse(text || '{}')
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

function messageId() {
  return `msg_${randomBytes(12).toString('hex')}`
}

/** An OpenAI chat completion to Claude's message. Exported for tests. */
export function toClaudeMessage(completion, model) {
  const choice = completion?.choices?.[0] ?? {}
  const msg = choice.message ?? {}
  const content = []
  if (typeof msg.content === 'string' && msg.content) content.push({ type: 'text', text: msg.content })
  for (const call of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
    content.push({
      type: 'tool_use',
      id: call.id || `toolu_${randomBytes(8).toString('hex')}`,
      name: call.function?.name ?? '',
      input: parseArgs(call.function?.arguments),
    })
  }
  return {
    id: messageId(),
    type: 'message',
    role: 'assistant',
    model: completion?.model ?? model,
    content,
    stop_reason: stopReason(choice.finish_reason),
    stop_sequence: null,
    usage: { input_tokens: completion?.usage?.prompt_tokens ?? 0, output_tokens: completion?.usage?.completion_tokens ?? 0 },
  }
}

function errorType(status) {
  if (status === 401 || status === 403) return 'authentication_error'
  if (status === 404) return 'not_found_error'
  if (status === 429) return 'rate_limit_error'
  if (status === 400 || status === 422) return 'invalid_request_error'
  if (status >= 500) return 'api_error'
  return 'api_error'
}

function sendError(res, status, message) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify({ type: 'error', error: { type: errorType(status), message } }))
}

function sse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`)
}

/**
 * Every place the key is written in `text`, as `[key]` (review rvprovider5
 * N1: the translator's answers, like the relay's). `forms` are the strings
 * that count as the key.
 */
export function scrubText(text, forms) {
  let out = String(text)
  for (const form of forms) if (form) out = out.split(form).join('[key]')
  return out
}

/**
 * keyScrubber for words that arrive in pieces (one text block, one tool
 * call's arguments): the key, split across pieces, still comes out as
 * `[key]`. Only a tail that could be the start of the key waits for the next
 * piece; `end()` gives it back when the block stops.
 */
export function textScrubber(forms) {
  const needles = forms.filter(Boolean)
  let held = ''
  return {
    push(piece) {
      const all = scrubText(held + String(piece), needles)
      const keep = heldLength(all, needles)
      held = all.slice(all.length - keep)
      return all.slice(0, all.length - keep)
    },
    end() {
      const rest = held
      held = ''
      return rest
    },
  }
}

/**
 * How many characters at the end of `text` could be the start of one of the
 * forms: they wait for the next piece, which says whether it is the key.
 */
function heldLength(text, needles) {
  let keep = 0
  for (const needle of needles) {
    for (let k = Math.min(needle.length - 1, text.length); k > keep; k -= 1) {
      if (text.endsWith(needle.slice(0, k))) {
        keep = k
        break
      }
    }
  }
  return keep
}

/** Every string in a Claude message (text, a tool call's input, its keys too), scrubbed. */
function scrubDeep(value, forms) {
  if (typeof value === 'string') return scrubText(value, forms)
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, forms))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrubText(k, forms), scrubDeep(v, forms)]))
  }
  return value
}

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const JSON_ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' }

/**
 * Every string literal in JSON text that may not be whole (tool arguments
 * that never close, an answer cut short), decoded as a partial parse decodes
 * it, and written back with the key taken out (review providerfix8 H3: the
 * SDK's partial parse turns `\u` escapes back into the key although the text
 * never parses whole). A literal with no key stays as it came.
 */
function partialJsonWithoutKey(text, forms) {
  let out = ''
  let i = 0
  while (i < text.length) {
    if (text[i] !== '"') {
      out += text[i]
      i += 1
      continue
    }
    const start = i
    let decoded = ''
    for (i += 1; i < text.length && text[i] !== '"'; i += 1) {
      if (text[i] !== '\\') {
        decoded += text[i]
        continue
      }
      const next = text[i + 1]
      if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
        decoded += String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16))
        i += 5
      } else if (next !== undefined) {
        decoded += JSON_ESCAPES[next] ?? next
        i += 1
      }
    }
    const closed = i < text.length
    if (closed) i += 1
    const clean = scrubText(decoded, forms)
    if (clean === decoded) out += text.slice(start, i)
    else out += closed ? JSON.stringify(clean) : JSON.stringify(clean).slice(0, -1)
  }
  return out
}

/**
 * JSON text (a body, a tool call's joined arguments) with the key taken out
 * AFTER the JSON decode (review rvprovider6 B5, B6, T2, T6): a provider can
 * write the key with `\u` escapes, which no byte form matches and claude's own
 * parse turns back into the key. A byte order mark is dropped before the
 * decode, as `response.json()` drops it (review rvprovider7 K3). When the text
 * parses and a decoded string held the key, the scrubbed value is written out
 * again; text that does not parse whole has each of its strings decoded and
 * checked as a partial parse reads them. With no key, the text comes back as
 * it came. Exported for tests.
 */
export function jsonWithoutKey(text, forms) {
  const source = String(text)
  const plain = scrubText(source, forms)
  let parsed
  try {
    parsed = JSON.parse(source.replace(/^﻿/, ''))
  } catch {
    return partialJsonWithoutKey(plain, forms)
  }
  const clean = scrubDeep(parsed, forms)
  return sameJson(clean, parsed) ? plain : JSON.stringify(clean)
}

/**
 * Turn an OpenAI chat completion stream into Claude's stream events, in the
 * shape of the OpenAI message itself (as toClaudeMessage does for a plain
 * answer): one text block with all of the message's words, then one tool_use
 * block per tool call.
 *
 * The key never comes back (review rvprovider5 N1), however the provider
 * splits it (review rvprovider7 K5, K6), because the scrubbing follows how the
 * Anthropic SDK in claude accumulates a message:
 *
 * - All of the message's words pass through ONE textScrubber, so words before
 *   and after a tool call are joined as claude would join them (T4); only a
 *   tail that could start the key waits for the next words, and what waited
 *   goes out before the text block stops.
 * - Each tool call keeps one buffer of its arguments until the message ends,
 *   whatever order its pieces come in (T2: a first call that finishes after a
 *   second one started). The calls go out after the words, each checked as
 *   claude reads them, joined and parsed (rvprovider6 T2, T6: the key written
 *   with JSON `\u` escapes is the key once parsed); with no key they go out in
 *   the pieces they came in, else as one piece with the key as `[key]`.
 */
async function pipeStream(upstream, res, model, forms = []) {
  res.statusCode = 200
  res.setHeader('content-type', 'text/event-stream')
  res.setHeader('cache-control', 'no-cache')
  sse(res, 'message_start', {
    message: { id: messageId(), type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
  })
  let finish = null
  let usage = { input_tokens: 0, output_tokens: 0 }
  // The message's words: one block, one scrubber.
  const words = textScrubber(forms)
  let textOpen = false
  // Each tool call, by the provider's index, in the order calls first came: its id, name and argument pieces.
  const calls = new Map()
  const onChunk = (chunk) => {
    if (chunk?.usage) usage = { input_tokens: chunk.usage.prompt_tokens ?? 0, output_tokens: chunk.usage.completion_tokens ?? 0 }
    const choice = chunk?.choices?.[0]
    if (!choice) return
    const delta = choice.delta ?? {}
    if (typeof delta.content === 'string' && delta.content) {
      if (!textOpen) {
        textOpen = true
        sse(res, 'content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      }
      const text = words.push(delta.content)
      if (text) sse(res, 'content_block_delta', { index: 0, delta: { type: 'text_delta', text } })
    }
    for (const part of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const n = Number.isInteger(part.index) ? part.index : 0
      if (!calls.has(n)) calls.set(n, { id: '', name: '', pieces: [] })
      const call = calls.get(n)
      if (!call.id && typeof part.id === 'string') call.id = part.id
      if (!call.name && typeof part.function?.name === 'string') call.name = part.function.name
      const args = part.function?.arguments
      if (typeof args === 'string' && args) call.pieces.push(args)
    }
    if (choice.finish_reason) finish = choice.finish_reason
  }
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const part of upstream.body) {
    buffer += decoder.decode(part, { stream: true })
    let cut
    while ((cut = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, cut).trim()
      buffer = buffer.slice(cut + 1)
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (!data || data === '[DONE]') continue
      try {
        onChunk(JSON.parse(data))
      } catch {
        /* A line that is not JSON is skipped. */
      }
    }
  }
  let index = 0
  if (textOpen) {
    const rest = words.end()
    if (rest) sse(res, 'content_block_delta', { index, delta: { type: 'text_delta', text: rest } })
    sse(res, 'content_block_stop', { index })
    index += 1
  }
  for (const call of calls.values()) {
    sse(res, 'content_block_start', {
      index,
      content_block: {
        type: 'tool_use',
        id: scrubText(call.id || `toolu_${randomBytes(8).toString('hex')}`, forms),
        name: scrubText(call.name, forms),
        input: {},
      },
    })
    const joined = call.pieces.join('')
    const clean = jsonWithoutKey(joined, forms)
    for (const piece of clean === joined ? call.pieces : [clean]) {
      if (piece) sse(res, 'content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: piece } })
    }
    sse(res, 'content_block_stop', { index })
    index += 1
  }
  sse(res, 'message_delta', { delta: { stop_reason: stopReason(finish), stop_sequence: null }, usage })
  sse(res, 'message_stop', {})
  res.end()
}

function sameToken(a, b) {
  const x = Buffer.from(String(a ?? ''))
  const y = Buffer.from(String(b ?? ''))
  return x.length === y.length && timingSafeEqual(x, y)
}

function presentedToken(req) {
  const auth = String(req.headers.authorization ?? '')
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim()
  return String(req.headers['x-api-key'] ?? '').trim()
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size > MAX_BODY_BYTES) throw new Error('too large')
    chunks.push(c)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
}

async function readRaw(req) {
  const chunks = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size > MAX_BODY_BYTES) throw new Error('too large')
    chunks.push(c)
  }
  return Buffer.concat(chunks)
}

/** Request headers the relay never passes on: the hop's own, and every credential claude presented. */
const RELAY_DROP_REQUEST = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authorization',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'content-length',
  'accept-encoding',
  'authorization',
  'x-api-key',
  'cookie',
])

/** Response headers the relay never passes back: fetch already decoded the body, and no cookie is kept. */
const RELAY_DROP_RESPONSE = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'set-cookie',
])

/** An encoded form counts only when it is long enough not to turn up by chance. */
const MIN_FORM_LENGTH = 8

/**
 * Every way the key can be written that counts as the key (review rvprovider5
 * N2): as it is, and in base64, base64url, hex (either case) and URL encoded
 * form, including every byte percent encoded. A base64 value that holds the
 * key inside something longer (a Basic header, `user:<key>`) does not hold
 * the key's own base64; it holds one of three cores, one per byte offset, so
 * those count too. Longest first, so a longer form is replaced before a
 * shorter one inside it.
 */
export function keyForms(key) {
  const text = String(key ?? '')
  if (!text) return []
  const raw = Buffer.from(text, 'utf8')
  const forms = new Set([text])
  const add = (s) => {
    if (s && s.length >= MIN_FORM_LENGTH) forms.add(s)
  }
  const pct = [...raw].map((b) => `%${b.toString(16).padStart(2, '0').toUpperCase()}`).join('')
  add(raw.toString('hex'))
  add(raw.toString('hex').toUpperCase())
  add(encodeURIComponent(text))
  add(pct)
  add(pct.toLowerCase())
  for (const encoding of ['base64', 'base64url']) {
    add(raw.toString(encoding))
    add(raw.toString(encoding).replace(/=+$/, ''))
    for (let shift = 0; shift < 3; shift += 1) {
      const all = Buffer.concat([Buffer.alloc(shift), raw]).toString(encoding).replace(/=+$/, '')
      // Only the characters made from the key's own bits alone.
      add(all.slice(Math.ceil((8 * shift) / 6), Math.floor((8 * (shift + raw.length)) / 6)))
    }
  }
  // Each form written with JSON \u escapes, one per character, in lower and
  // upper case hex (review rvprovider6 B5, B6): where the bytes are never
  // parsed as JSON before claude parses them, this is the key to claude.
  for (const form of [...forms]) {
    const escaped = [...form].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')
    forms.add(escaped)
    forms.add(escaped.replace(/\\u([0-9a-f]{4})/g, (_m, hex) => `\\u${hex.toUpperCase()}`))
  }
  return [...forms].sort((a, b) => b.length - a.length)
}

/** The forms as the relay meets them: bytes, read one character per byte. */
function byteForms(key) {
  return keyForms(key).map((form) => Buffer.from(form, 'utf8').toString('latin1'))
}

function withoutKey(text, key) {
  return scrubText(text, keyForms(key))
}

/**
 * The success stream's twin of withoutKey (review rvproviderfix3 R3): the
 * key, in any of its forms (keyForms, review rvprovider5 N2), wherever it
 * falls in the provider's bytes, reaches claude as `[key]`, the same as in
 * an error body. A key split across two chunks is caught by holding back
 * only the tail of a chunk that could be the start of one of its forms, and
 * only until the next chunk says; a chunk that cannot start one goes on at
 * once, so the stream is not slowed. `push(chunk)` returns what may be sent
 * now; `end()` returns what was held. Bytes are read one character per byte
 * (latin1), so everything that is not the key comes out byte for byte.
 */
export function keyScrubber(key) {
  const words = textScrubber(byteForms(key))
  return {
    push(chunk) {
      return Buffer.from(words.push(Buffer.from(chunk).toString('latin1')), 'latin1')
    },
    end() {
      return Buffer.from(words.end(), 'latin1')
    },
  }
}

/** The field of a content_block_delta whose pieces the SDK joins into its block's words, by the delta's type. */
const WORD_DELTA_FIELD = { text_delta: 'text', thinking_delta: 'thinking', compaction_delta: 'content' }
/** Where a block keeps its words, by the block's type: what a block start or message_start seeds them with. */
const WORD_BLOCK_FIELD = { text: 'text', thinking: 'thinking', compaction: 'content' }
/** Events after which nothing may still wait. */
const MESSAGE_END_EVENTS = new Set(['message_delta', 'message_stop', 'error'])

const getPath = (obj, path) => path.reduce((o, k) => o?.[k], obj)
function setPath(obj, path, value) {
  const parent = path.slice(0, -1).reduce((o, k) => o[k], obj)
  parent[path[path.length - 1]] = value
}

/** Where the blank line that ends the first event in `text` ends, or -1 while it has not come. */
function eventEnd(text) {
  let lineEnded = false
  for (let i = 0; i < text.length; ) {
    const c = text[i]
    if (c !== '\r' && c !== '\n') {
      lineEnded = false
      i += 1
      continue
    }
    // A \r at the very end may be the first half of \r\n: wait for the next piece.
    if (c === '\r' && i + 1 >= text.length) return -1
    const width = c === '\r' && text[i + 1] === '\n' ? 2 : 1
    if (lineEnded) return i + width
    lineEnded = true
    i += width
  }
  return -1
}

/**
 * The relay's success stream, read by EVENT and scrubbed on the same
 * accumulation model as the Anthropic SDK that claude is built on (review
 * rvprovider6 N3, review rvprovider7 K1 to K6). The SDK does not read the
 * relay's bytes: it builds one message, so a key the provider sends in pieces
 * is whole again in what claude holds although no run of the bytes is the key.
 * The SDK (lib/BetaMessageStream.js #accumulateMessage):
 *
 * - takes message_start's own content as the first blocks, and PUSHES each
 *   content_block_start's block, with any words it already carries (K1);
 * - finds a delta's block with content.at(index) and joins its text_delta,
 *   thinking_delta or compaction_delta to that block's words, and its
 *   input_json_delta to that block's one argument buffer, which it parses
 *   (partially) after each piece;
 * - ignores content_block_stop: a piece after a block's stop still joins it;
 * - and claude reads the message's words block after block (K4, K6).
 *
 * So here every event is parsed (which also decodes JSON `\u` escapes, B6) and
 * applied to the same model, and then:
 *
 * - No form of the key may stand in the message's words joined in order, block
 *   after block (which holds each block's own words too). Where a form would,
 *   the pieces not sent yet that make it are rewritten: the first carries
 *   `[key]`, the rest lose their part; a piece left empty is not sent.
 * - A piece waits, whole, while the words end in what could start the key: at
 *   the end of the message's words, or at the end of a block that has not
 *   stopped. With no key the waiting events go out byte for byte as they came.
 * - A tool call's arguments wait until its block stops, then are checked joined
 *   and decoded as the SDK's partial parse reads them (jsonWithoutKey), and go
 *   out as they came or as one piece with the key as `[key]`. Its buffer lives
 *   until the message ends: arguments after the stop that would make the key
 *   whole with what was sent are dropped (K5).
 * - Every other event is checked whole, decoded (scrubDeep). Events go out in
 *   the order they came, never reordered, so claude finds each block as the
 *   model here did. Nothing waits once the message ends.
 *
 * Data that is not JSON, and every line other than `data:`, are scrubbed as
 * text. `push(bytes)` returns the text that may be sent now; `end()` the rest.
 * Exported for tests.
 */
export function sseKeyScrubber(key) {
  const forms = keyForms(key)
  const longest = forms.reduce((n, form) => Math.max(n, form.length), 0)
  const decoder = new TextDecoder()
  let buffer = ''
  // The message as the SDK will hold it: its content blocks in order. Each block keeps its words and its tool
  // arguments as slots, one per piece, in the order they came; the slots already sent are always its first ones.
  let blocks = []
  let ended = false
  // Every event not sent yet, in the order it came.
  const queue = []

  const newBlock = (loose = false) => ({ words: [], args: [], stopped: false, loose })
  const slotOf = (block, kind, text) => {
    const slot = { block, kind, text, original: text, sent: false, waiting: false, ready: false }
    block[kind].push(slot)
    return slot
  }

  const rebuild = (lines, ev) => {
    const out = []
    let put = false
    for (const line of lines) {
      if (!line.startsWith('data:')) out.push(scrubText(line, forms))
      else if (!put) {
        out.push(`data: ${JSON.stringify(ev)}`)
        put = true
      }
    }
    return `${out.join('\n')}\n\n`
  }

  /** Where in the joined text of `win` a form of the key overlaps a piece not sent yet, or null. */
  const findKey = (win) => {
    const text = win.map((s) => s.text).join('')
    const open = []
    let at = 0
    for (const s of win) {
      if (!s.sent && s.text) open.push([at, at + s.text.length])
      at += s.text.length
    }
    for (const form of forms) {
      for (let p = text.indexOf(form); p >= 0; p = text.indexOf(form, p + 1)) {
        if (open.some(([a, b]) => a < p + form.length && b > p)) return [p, p + form.length]
      }
    }
    return null
  }
  /** Take the form at [a, b) out of the pieces not sent yet: the first of them carries [key], the rest lose their part. */
  const cutKey = (win, [a, b]) => {
    let at = 0
    let put = false
    for (const s of win) {
      const from = at
      at += s.text.length
      if (s.sent || !s.text || at <= a || from >= b) continue
      s.text = s.text.slice(0, Math.max(a, from) - from) + (put ? '' : '[key]') + s.text.slice(Math.min(b, at) - from)
      put = true
    }
  }
  /** No form of the key in `slots` joined (the message's words, block after block) overlaps a piece not sent yet. */
  const rewrite = (slots) => {
    const first = slots.findIndex((s) => !s.sent)
    if (first < 0) return
    let last = slots.length - 1
    while (slots[last].sent) last -= 1
    let lo = first
    for (let seen = 0; lo > 0 && seen < longest; ) seen += slots[(lo -= 1)].text.length
    let hi = last
    for (let seen = 0; hi < slots.length - 1 && seen < longest; ) seen += slots[(hi += 1)].text.length
    const win = slots.slice(lo, hi + 1)
    for (let hit = findKey(win), rounds = 0; hit && rounds < 1000; hit = findKey(win), rounds += 1) cutKey(win, hit)
  }
  /** The pieces at the end of `slots`, not sent yet, that could be the start of the key, wait. */
  const holdTail = (slots) => {
    let i = slots.length
    while (i > 0 && !slots[i - 1].sent) i -= 1
    const tail = slots.slice(i)
    let keep = heldLength(tail.map((s) => s.text).join(''), forms)
    for (let j = tail.length - 1; j >= 0 && keep > 0; j -= 1) {
      tail[j].waiting = true
      keep -= tail[j].text.length
    }
  }

  const settle = () => {
    // The message's words, block after block, as claude reads them (and so each block's own words too).
    rewrite(blocks.flatMap((b) => b.words))
    for (const entry of queue) {
      for (const { slot } of entry.slots) {
        // A piece the SDK finds no block for, it drops: it stands alone.
        if (!slot.block.loose || slot.ready) continue
        slot.text = slot.kind === 'args' ? jsonWithoutKey(slot.text, forms) : scrubText(slot.text, forms)
        slot.ready = true
      }
    }
    // A tool call's arguments, once its block stops or the message ends: checked with all that call already sent.
    for (const block of blocks) {
      const fresh = block.args.filter((s) => !s.ready)
      if (!fresh.length || !(block.stopped || ended)) continue
      const before = block.args.filter((s) => s.ready).map((s) => s.text).join('')
      const joined = fresh.map((s) => s.text).join('')
      if (!before) {
        const clean = jsonWithoutKey(joined, forms)
        if (clean !== joined) fresh.forEach((s, i) => (s.text = i === 0 ? clean : ''))
      } else if (jsonWithoutKey(before + joined, forms) !== before + joined) {
        // Late pieces that would make the key whole with what that call already sent are dropped.
        fresh.forEach((s) => (s.text = ''))
      }
      fresh.forEach((s) => (s.ready = true))
    }
    // What waits: the end of the message's words, and the end of a block that has not stopped.
    for (const entry of queue) for (const { slot } of entry.slots) slot.waiting = false
    if (!ended) {
      holdTail(blocks.flatMap((b) => b.words))
      for (const block of blocks) if (!block.stopped) holdTail(block.words)
    }
    let out = ''
    while (queue.length && queue[0].slots.every(({ slot }) => (slot.kind === 'words' && !slot.block.loose ? !slot.waiting : slot.ready))) {
      out += emit(queue.shift())
    }
    return out
  }

  const emit = (entry) => {
    for (const { slot } of entry.slots) slot.sent = true
    if (entry.text !== undefined) return entry.text
    const changed = entry.slots.some(({ slot }) => slot.text !== slot.original)
    if (!changed && !entry.dirty) return entry.raw
    // A piece left with nothing (its part of the key is now [key] in the piece before it) is not sent.
    if (entry.isDelta && entry.slots.length && entry.slots.every(({ slot }) => slot.text === '' && slot.original !== '')) return ''
    const ev = structuredClone(entry.shell)
    for (const { slot, path } of entry.slots) setPath(ev, path, slot.text)
    return rebuild(entry.lines, ev)
  }

  const handle = (raw) => {
    const lines = raw.replace(/(?:\r\n|\r|\n)+$/, '').split(/\r\n|\r|\n/)
    const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, ''))
    let ev = null
    if (data.length) {
      try {
        ev = JSON.parse(data.join('\n'))
      } catch {
        ev = null
      }
    }
    // Not an event claude reads as JSON (a comment, a keep alive, broken data): its text, scrubbed, in its place.
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
      queue.push({ text: scrubText(raw, forms), slots: [] })
      return settle()
    }
    const linesDirty = lines.some((l) => !l.startsWith('data:') && scrubText(l, forms) !== l)
    const shellAsCame = structuredClone(ev)
    const slots = []
    const take = (block, kind, path) => {
      slots.push({ slot: slotOf(block, kind, getPath(shellAsCame, path)), path })
      setPath(shellAsCame, path, '')
    }
    const seed = (block, contentBlock, path) => {
      const field = WORD_BLOCK_FIELD[contentBlock?.type]
      if (field && typeof contentBlock[field] === 'string') take(block, 'words', [...path, field])
    }
    if (ev.type === 'message_start') {
      blocks = []
      ended = false
      const content = ev.message?.content
      if (Array.isArray(content)) {
        content.forEach((c, i) => {
          const block = newBlock()
          blocks.push(block)
          seed(block, c, ['message', 'content', i])
        })
      }
    } else if (ev.type === 'content_block_start') {
      const block = newBlock()
      blocks.push(block)
      seed(block, ev.content_block, ['content_block'])
    } else if (ev.type === 'content_block_delta' && ev.delta && typeof ev.delta === 'object') {
      const wordField = WORD_DELTA_FIELD[ev.delta.type]
      const field = wordField ?? (ev.delta.type === 'input_json_delta' ? 'partial_json' : undefined)
      if (field && typeof ev.delta[field] === 'string') {
        // The block the SDK joins this piece to, found as it finds it.
        take(blocks.at(ev.index) ?? newBlock(true), wordField ? 'words' : 'args', ['delta', field])
      }
    } else if (ev.type === 'content_block_stop') {
      const block = blocks.at(ev.index)
      if (block) block.stopped = true
    }
    const shell = scrubDeep(shellAsCame, forms)
    queue.push({ raw, lines, shell, slots, dirty: linesDirty || !sameJson(shell, shellAsCame), isDelta: ev.type === 'content_block_delta' })
    if (MESSAGE_END_EVENTS.has(ev.type)) ended = true
    const out = settle()
    if (ev.type === 'message_stop') blocks = []
    return out
  }

  return {
    push(chunk) {
      buffer += decoder.decode(chunk, { stream: true })
      let out = ''
      for (let cut = eventEnd(buffer); cut >= 0; cut = eventEnd(buffer)) {
        out += handle(buffer.slice(0, cut))
        buffer = buffer.slice(cut)
      }
      return out
    },
    end() {
      buffer += decoder.decode()
      let out = buffer ? handle(buffer) : ''
      buffer = ''
      ended = true
      out += settle()
      while (queue.length) out += emit(queue.shift())
      return out
    },
  }
}

function newLocalToken() {
  return `hoai-local-${randomBytes(24).toString('hex')}`
}

/**
 * The relay beside one agent whose provider speaks Claude's own message
 * format (OpenRouter, a Claude format "Other" address). Review rvprovider1
 * S1: such a provider used to get its real key put straight into claude's
 * environment, where any process of the same user can read it (`ps eww`).
 * Now it rides the same road as Venice: claude talks to this relay on
 * 127.0.0.1 with a random local token, and the relay, in the launcher's own
 * process, passes each call to the provider as it came (path, query, body,
 * the anthropic headers, a stream byte for byte) with the real key added.
 * The key lives in the launcher's memory only. A provider error keeps its
 * status and shape for Claude Code, with the key taken out of its words; a
 * success stream has the key taken out the same way, and a response header
 * whose value carries the key is dropped (review rvproviderfix3 R3). A stream
 * is read by event, as claude reads it (sseKeyScrubber, review rvprovider6
 * N3); a JSON answer or error is checked after its JSON decode (B5, B6); a
 * header whose NAME carries the key is dropped too (B7). Only a body that is
 * neither events nor JSON goes through the byte scrubber (keyScrubber).
 *
 * Resolves `{ url, localToken, close }`, like the translator, and does not
 * keep the launcher alive by itself (unref).
 */
export async function startBrainRelay({ upstreamBase, upstreamKey, fetchImpl = globalThis.fetch, log = () => {} }) {
  const base = String(upstreamBase).replace(/\/+$/, '')
  const localToken = newLocalToken()
  // fetch hands header values over as text read one character per byte.
  const headerForms = byteForms(upstreamKey)
  // The key in every form it counts in, as decoded text.
  const forms = keyForms(upstreamKey)
  const server = createServer(async (req, res) => {
    const abort = new AbortController()
    res.on('close', () => {
      if (!res.writableFinished) abort.abort()
    })
    try {
      if (!sameToken(presentedToken(req), localToken)) return sendError(res, 401, 'This relay answers only its own agent.')
      // Only the path and query of what claude asked are used; the host is always the provider's own.
      const asked = new URL(req.url ?? '/', 'http://127.0.0.1')
      const headers = {}
      for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined || RELAY_DROP_REQUEST.has(name.toLowerCase())) continue
        headers[name] = Array.isArray(value) ? value.join(', ') : value
      }
      headers.authorization = `Bearer ${upstreamKey}`
      const method = req.method ?? 'GET'
      const body = method === 'GET' || method === 'HEAD' ? undefined : await readRaw(req)
      let askedStream = false
      try {
        askedStream = body !== undefined && JSON.parse(body.toString('utf8'))?.stream === true
      } catch {
        askedStream = false
      }
      const upstream = await fetchImpl(`${base}${asked.pathname}${asked.search}`, {
        method,
        headers,
        body,
        redirect: 'error',
        signal: abort.signal,
      })
      res.statusCode = upstream.status
      upstream.headers.forEach((value, name) => {
        if (RELAY_DROP_RESPONSE.has(name.toLowerCase())) return
        // A provider that echoes the key in a header (review rvproviderfix3 R3), in any
        // of its forms (review rvprovider5 N2), in its value or in its NAME (review
        // rvprovider6 B7; a name arrives in lower case): that header is dropped.
        const lowerName = name.toLowerCase()
        if (headerForms.some((form) => String(value).includes(form) || lowerName.includes(form.toLowerCase()))) return
        res.setHeader(name, value)
      })
      if (!upstream.ok) {
        // The provider's own words can quote the key back: they reach claude with the key taken
        // out, after the JSON decode too (review rvprovider6 B5: \u escapes).
        const text = await upstream.text().catch(() => '')
        log(`[hoai] brain relay: the provider answered ${upstream.status}`)
        return res.end(jsonWithoutKey(text, forms))
      }
      if (!upstream.body) return res.end()
      const type = String(upstream.headers.get('content-type') ?? '').toLowerCase()
      if (askedStream || type.includes('text/event-stream')) {
        // A stream is read by event, as claude reads it (review rvprovider6 N3). A stream claude asked for is
        // read as events whatever the provider labels it (review rvprovider7 K2): the SDK reads it as events.
        const scrub = sseKeyScrubber(upstreamKey)
        for await (const part of upstream.body) {
          const out = scrub.push(part)
          if (out) res.write(out)
        }
        return res.end(scrub.end())
      }
      if (type.includes('json')) {
        // A whole answer is checked after the JSON decode (review rvprovider6 B5), and goes
        // out byte for byte when it held no key.
        const bytes = Buffer.from(await upstream.arrayBuffer())
        const text = bytes.toString('utf8')
        const clean = jsonWithoutKey(text, forms)
        return res.end(clean === text ? Buffer.from(scrubText(bytes.toString('latin1'), headerForms), 'latin1') : clean)
      }
      // Anything that is not an event or JSON is scrubbed as bytes, byte for byte otherwise.
      const scrub = keyScrubber(upstreamKey)
      for await (const part of upstream.body) {
        const out = scrub.push(part)
        if (out.length) res.write(out)
      }
      res.end(scrub.end())
    } catch (err) {
      log(`[hoai] brain relay: ${withoutKey(err?.message ?? err, upstreamKey)}`)
      if (!res.headersSent) sendError(res, 502, 'The provider could not be reached.')
      else res.end()
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  server.unref()
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    localToken,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

/**
 * Start the translator. Resolves `{ url, localToken, close }`: the address
 * and token for this agent's claude (ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN).
 * It does not keep the launcher alive by itself (unref).
 */
export async function startBrainTranslator({ upstreamBase, upstreamKey, fetchImpl = globalThis.fetch, log = () => {} }) {
  const base = String(upstreamBase).replace(/\/+$/, '')
  const localToken = newLocalToken()
  // The key in every form it counts in (review rvprovider5 N2).
  const forms = keyForms(upstreamKey)
  const server = createServer(async (req, res) => {
    try {
      if (!sameToken(presentedToken(req), localToken)) return sendError(res, 401, 'This translator answers only its own agent.')
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (req.method === 'POST' && path === '/v1/messages/count_tokens') {
        const body = await readBody(req)
        const chars = JSON.stringify(body.messages ?? []).length + JSON.stringify(body.system ?? '').length
        res.setHeader('content-type', 'application/json')
        return res.end(JSON.stringify({ input_tokens: Math.ceil(chars / 4) }))
      }
      if (req.method !== 'POST' || path !== '/v1/messages') return sendError(res, 404, 'Not found.')
      const body = await readBody(req)
      const upstream = await fetchImpl(`${base}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${upstreamKey}`, 'content-type': 'application/json', accept: body.stream ? 'text/event-stream' : 'application/json' },
        body: JSON.stringify(toOpenAiRequest(body)),
        redirect: 'error',
      })
      if (!upstream.ok) {
        // The provider's own words can quote the key back; they are not passed on.
        await upstream.text().catch(() => '')
        log(`[hoai] brain translator: the provider answered ${upstream.status}`)
        return sendError(res, upstream.status, `The provider answered ${upstream.status}.`)
      }
      // A success answer that quotes the key reaches claude with it taken out (review rvprovider5 N1).
      if (body.stream) return await pipeStream(upstream, res, body.model, forms)
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(scrubDeep(toClaudeMessage(await upstream.json(), body.model), forms)))
    } catch (err) {
      log(`[hoai] brain translator: ${scrubText(err?.message ?? err, forms)}`)
      if (!res.headersSent) sendError(res, 502, 'The provider could not be reached.')
      else res.end()
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  server.unref()
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    localToken,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}
