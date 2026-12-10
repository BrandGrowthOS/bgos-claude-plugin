/**
 * The bridges beside a provider agent, in its launcher's own process, so the
 * provider's key never enters claude (review rvprovider1 S1): the relay
 * (startBrainRelay, below) for a provider that speaks Claude's own format
 * (OpenRouter), and the translator for one that speaks the OpenAI format
 * (Venice, most "Other" addresses).
 *
 * One bridge per agent, started by that agent's launcher, in the launcher's
 * own process, on 127.0.0.1 and a free port. It holds the provider's key in
 * memory only, and answers only a caller that presents the random local token
 * the launcher gave that agent's claude, so no other program on the computer
 * can spend the key through it. It stops with the launcher.
 *
 * What comes back to claude (BGOS mission 562 goal 3, round 9, Data's
 * ruling): a bridge never passes on the provider's bytes. Eight rounds took
 * the key out of the provider's bytes by modelling how the Anthropic SDK in
 * claude reads them, and every review found another place where the two
 * readings differed. Now both bridges READ the provider's answer into one
 * strict model of a message (its content blocks in order: text, thinking and
 * tool_use with its arguments parsed, last property wins; its stop reason; its
 * usage), take every form of the key out of that model, and SEND only events
 * and JSON they write themselves from the clean model. Anything off that
 * schema is dropped or the whole answer is refused with a plain error; it is
 * never passed on. Whatever the provider sends, what claude can hold is what
 * this file wrote.
 */

import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'

const MAX_BODY_BYTES = 32 * 1024 * 1024
/** While a bridge reads the provider's whole answer, it sends its own keep alive ping this often. */
const PING_MS = 5000
/** The clean words go to claude in pieces of at most this many characters. */
const TEXT_PIECE = 512
/** What stands where the key was. */
const KEY_MARK = '[key]'
/** The plain error claude gets for an answer that cannot be read safely. */
const REFUSED_MESSAGE = "The provider's answer could not be read safely, so this bridge did not pass it on."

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

// ---------------------------------------------------------------- the key

/** An encoded form counts only when it is long enough not to turn up by chance. */
const MIN_FORM_LENGTH = 8

/**
 * Every way the key can be written that counts as the key (review rvprovider5
 * N2): as it is, and in base64, base64url, hex (either case) and URL encoded
 * form, including every byte percent encoded. A base64 value that holds the
 * key inside something longer (a Basic header, `user:<key>`) does not hold
 * the key's own base64; it holds one of three cores, one per byte offset, so
 * those count too. Each is also counted written with JSON \u escapes (review
 * rvprovider6 B5, B6). Longest first, so a longer form is replaced before a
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
  for (const form of [...forms]) {
    const escaped = [...form].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')
    forms.add(escaped)
    forms.add(escaped.replace(/\\u([0-9a-f]{4})/g, (_m, hex) => `\\u${hex.toUpperCase()}`))
  }
  return [...forms].sort((a, b) => b.length - a.length)
}

/** One pass of every form as KEY_MARK, for a log line only: it never throws. */
export function scrubText(text, forms) {
  let out = String(text)
  for (const form of forms) if (form) out = out.split(form).join(KEY_MARK)
  return out
}

/** An answer this bridge will not pass on. Its message is the reason, for the log; claude gets REFUSED_MESSAGE. */
class Refused extends Error {}

function need(ok, why) {
  if (!ok) throw new Refused(why)
}

/**
 * One string with every form of the key taken out, again and again until no
 * form is left (no round cap, review rvprovider8 N11). Each pass that changes
 * the string makes it shorter, or the key cannot be taken out and the answer
 * is refused.
 */
function cleanString(text, forms) {
  let out = String(text)
  for (;;) {
    const next = scrubText(out, forms)
    if (next === out) return out
    need(next.length < out.length, 'the key cannot be taken out of a string')
    out = next
  }
}

/** Every string in a parsed value, its object keys too, cleaned. */
function cleanDeep(value, forms) {
  if (typeof value === 'string') return cleanString(value, forms)
  if (Array.isArray(value)) return value.map((v) => cleanDeep(v, forms))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      Object.defineProperty(out, cleanString(k, forms), { value: cleanDeep(v, forms), enumerable: true, writable: true, configurable: true })
    }
    return out
  }
  return value
}

function stringsOf(value, out = []) {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const v of value) stringsOf(v, out)
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k)
      stringsOf(v, out)
    }
  }
  return out
}

const holdsForm = (text, forms) => forms.some((form) => form && text.includes(form))

// ---------------------------------------------------------------- the strict model of one answer

const isStr = (v) => typeof v === 'string'
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isIndex = (v) => Number.isSafeInteger(v) && v >= 0

const STOP_REASONS = new Set(['end_turn', 'max_tokens', 'stop_sequence', 'tool_use', 'pause_turn', 'refusal', 'model_context_window_exceeded'])
const USAGE_FIELDS = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']
const ERROR_TYPES = new Set([
  'invalid_request_error',
  'authentication_error',
  'billing_error',
  'permission_error',
  'not_found_error',
  'request_too_large',
  'rate_limit_error',
  'api_error',
  'timeout_error',
  'overloaded_error',
])

/** A message as a bridge holds it: blocks in order, a stop reason, a stop sequence, usage counts. */
function newMessage() {
  return { model: null, blocks: [], stopReason: null, stopSequence: null, usage: {} }
}

function readUsage(u, into) {
  if (!isObj(u)) return
  for (const k of USAGE_FIELDS) if (isIndex(u[k])) into[k] = u[k]
}

/** Tool arguments as JSON text, parsed whole as claude would (a property written twice: the last wins). */
function argsOf(text) {
  if (text === '') return {}
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw new Refused('tool arguments that do not parse')
  }
  need(isObj(value), 'tool arguments that are not an object')
  return value
}

/** One content block of a whole answer, or null for a kind no bridge carries (left out). */
function blockOf(b) {
  need(isObj(b) && isStr(b.type), 'a content block that is not one')
  if (b.type === 'text') {
    need(isStr(b.text), 'a text block whose text is not a string')
    return { type: 'text', text: b.text }
  }
  if (b.type === 'thinking') {
    need(isStr(b.thinking) && (b.signature == null || isStr(b.signature)), 'a thinking block that is not one')
    return { type: 'thinking', thinking: b.thinking, signature: b.signature ?? '' }
  }
  if (b.type === 'redacted_thinking') {
    need(isStr(b.data), 'a redacted thinking block that is not one')
    return { type: 'redacted_thinking', data: b.data }
  }
  if (b.type === 'tool_use') {
    need(isStr(b.name) && b.name !== '' && isObj(b.input), 'a tool_use block that is not one')
    return { type: 'tool_use', name: b.name, input: b.input }
  }
  return null
}

/** A whole Claude format answer (JSON), read into the model. */
function readAnthropicJson(value) {
  need(isObj(value) && value.type === 'message' && Array.isArray(value.content), 'an answer that is not a message')
  const msg = newMessage()
  if (isStr(value.model)) msg.model = value.model
  for (const b of value.content) {
    const block = blockOf(b)
    if (block) msg.blocks.push(block)
  }
  msg.stopReason = STOP_REASONS.has(value.stop_reason) ? value.stop_reason : null
  need(value.stop_sequence == null || isStr(value.stop_sequence), 'a stop sequence that is not a string')
  msg.stopSequence = value.stop_sequence ?? null
  readUsage(value.usage, msg.usage)
  return msg
}

/**
 * Server sent events, read by the standard's own rules: `event:` names an
 * event, each `data:` line adds to it, a line starting with ':' is a comment,
 * and a blank line (\n, \r\n or \r) ends it. `onEvent(name, data)` gets each.
 */
function sseLines(onEvent) {
  let buffer = ''
  let name = ''
  let data = []
  let hasData = false
  const line = (l) => {
    if (l === '') {
      if (hasData) onEvent(name, data.join('\n'))
      name = ''
      data = []
      hasData = false
      return
    }
    if (l.startsWith(':')) return
    const colon = l.indexOf(':')
    const field = colon < 0 ? l : l.slice(0, colon)
    let value = colon < 0 ? '' : l.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') name = value
    else if (field === 'data') {
      data.push(value)
      hasData = true
    }
  }
  return {
    push(text) {
      buffer += text
      for (;;) {
        const m = /\r\n|\r|\n/.exec(buffer)
        if (!m) return
        // A \r at the very end may be the first half of \r\n: wait for the next piece.
        if (m[0] === '\r' && m.index === buffer.length - 1) return
        line(buffer.slice(0, m.index))
        buffer = buffer.slice(m.index + m[0].length)
      }
    },
    end() {
      if (buffer) line(buffer.replace(/\r$/, ''))
      buffer = ''
      line('')
    },
  }
}

/** The Claude stream event names this bridge reads; every other name (a ping, an unnamed event) is dropped. */
const CLAUDE_EVENTS = new Set(['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop', 'error'])

function providerErrorOf(error) {
  return { type: ERROR_TYPES.has(error?.type) ? error.type : 'api_error', message: isStr(error?.message) ? error.message : null }
}

/**
 * A Claude format stream, read event by event into the model as the
 * Anthropic API writes one: message_start first, with no content yet; then
 * each block started at the next index, its deltas to it alone and of its own
 * kind, its stop; then message_delta and message_stop. Events are known by
 * their `event:` name, whose data must say the same type. A block of a kind no
 * bridge carries is left out with its deltas. Anything else known but out of
 * that order or shape (an array where a string belongs, an index that is not
 * the open block's, a delta of another block's kind, a second message_start)
 * refuses the answer, and nothing after message_stop is read.
 */
function claudeStreamReader() {
  const msg = newMessage()
  let state = 'before'
  let open = null
  let nextIndex = 0
  let error = null
  const close = () => {
    if (open.block) {
      if (open.block.type === 'tool_use' && open.json !== null) open.block.input = argsOf(open.json)
      msg.blocks.push(open.block)
    }
    open = null
  }
  const apply = (name, data) => {
    if (state === 'done' || !CLAUDE_EVENTS.has(name)) return
    let ev
    try {
      ev = JSON.parse(data)
    } catch {
      throw new Refused(`a ${name} event whose data is not JSON`)
    }
    need(isObj(ev) && ev.type === name, `a ${name} event whose data says another type`)
    if (name === 'error') {
      error = providerErrorOf(ev.error)
      state = 'done'
      return
    }
    if (name === 'message_start') {
      need(state === 'before', 'a second message_start')
      need(isObj(ev.message), 'a message_start with no message')
      const m = ev.message
      need(m.content === undefined || (Array.isArray(m.content) && m.content.length === 0), 'a message_start that already carries content')
      if (isStr(m.model)) msg.model = m.model
      readUsage(m.usage, msg.usage)
      state = 'open'
      return
    }
    need(state === 'open', `a ${name} before message_start`)
    if (name === 'content_block_start') {
      need(open === null, 'a block that starts before the one before it stopped')
      need(ev.index === nextIndex, 'a block that starts at an index out of order')
      const cb = ev.content_block
      need(isObj(cb) && isStr(cb.type), 'a block start with no block')
      let block = null
      if (cb.type === 'text') {
        need(isStr(cb.text), 'a text block whose text is not a string')
        block = { type: 'text', text: cb.text }
      } else if (cb.type === 'thinking') {
        need(isStr(cb.thinking) && (cb.signature == null || isStr(cb.signature)), 'a thinking block that is not one')
        block = { type: 'thinking', thinking: cb.thinking, signature: cb.signature ?? '' }
      } else if (cb.type === 'redacted_thinking') {
        need(isStr(cb.data), 'a redacted thinking block that is not one')
        block = { type: 'redacted_thinking', data: cb.data }
      } else if (cb.type === 'tool_use') {
        need(isStr(cb.name) && cb.name !== '' && (cb.input === undefined || isObj(cb.input)), 'a tool_use block that is not one')
        block = { type: 'tool_use', name: cb.name, input: cb.input ?? {} }
      }
      open = { index: nextIndex, block, json: null }
      nextIndex += 1
      return
    }
    if (name === 'content_block_delta') {
      need(open !== null && ev.index === open.index, 'a delta to a block that is not the open one')
      const d = ev.delta
      need(isObj(d) && isStr(d.type), 'a delta that is not one')
      const b = open.block
      if (b === null) return
      if (d.type === 'text_delta') {
        need(b.type === 'text' && isStr(d.text), 'a text_delta that is not one, or to a block that is not text')
        b.text += d.text
      } else if (d.type === 'thinking_delta') {
        need(b.type === 'thinking' && isStr(d.thinking), 'a thinking_delta that is not one, or to a block that is not thinking')
        b.thinking += d.thinking
      } else if (d.type === 'signature_delta') {
        need(b.type === 'thinking' && isStr(d.signature), 'a signature_delta that is not one, or to a block that is not thinking')
        b.signature = d.signature
      } else if (d.type === 'input_json_delta') {
        need(b.type === 'tool_use' && isStr(d.partial_json), 'an input_json_delta that is not one, or to a block that is not a tool call')
        open.json = (open.json ?? '') + d.partial_json
      } else if (d.type === 'citations_delta') {
        need(b.type === 'text', 'a citations_delta to a block that is not text')
      }
      // A delta of a kind no bridge carries is left out.
      return
    }
    if (name === 'content_block_stop') {
      need(open !== null && ev.index === open.index, 'a stop for a block that is not the open one')
      close()
      return
    }
    if (name === 'message_delta') {
      need(open === null, 'a message_delta while a block is open')
      const d = ev.delta
      need(d === undefined || isObj(d), 'a message_delta that is not one')
      if (d && d.stop_reason != null) msg.stopReason = STOP_REASONS.has(d.stop_reason) ? d.stop_reason : null
      if (d && d.stop_sequence !== undefined) {
        need(d.stop_sequence === null || isStr(d.stop_sequence), 'a stop sequence that is not a string')
        msg.stopSequence = d.stop_sequence
      }
      readUsage(ev.usage, msg.usage)
      return
    }
    // message_stop
    need(open === null, 'a message_stop while a block is open')
    state = 'done'
  }
  const sse = sseLines(apply)
  return {
    push(text) {
      sse.push(text)
    },
    get done() {
      return state === 'done'
    },
    end() {
      if (state !== 'done') sse.end()
      if (error) return { error }
      need(state === 'done', 'an answer that ended before message_stop')
      return { message: msg }
    },
  }
}

/**
 * A Claude format answer: a stream of events, or (a provider that answered a
 * stream with one whole message, or a plain call) one JSON message, told
 * apart by its first character.
 */
function claudeAnswerReader() {
  let mode = null
  let text = ''
  const stream = claudeStreamReader()
  return {
    push(piece) {
      if (mode === null) {
        text += piece
        const first = text.replace(/^[\s﻿]+/, '')
        if (!first) return
        mode = first.startsWith('{') ? 'json' : 'sse'
        if (mode === 'sse') {
          stream.push(text)
          text = ''
        }
        return
      }
      if (mode === 'json') text += piece
      else stream.push(piece)
    },
    get done() {
      return mode === 'sse' && stream.done
    },
    end() {
      if (mode === 'sse') return stream.end()
      let value
      try {
        value = JSON.parse(text.replace(/^﻿/, ''))
      } catch {
        throw new Refused('an answer that is neither events nor JSON')
      }
      if (isObj(value) && value.type === 'error') return { error: providerErrorOf(value.error) }
      return { message: readAnthropicJson(value) }
    },
  }
}

function stopFromOpenAi(finish) {
  if (finish === 'tool_calls' || finish === 'function_call') return 'tool_use'
  if (finish === 'length') return 'max_tokens'
  if (finish === 'stop_sequence') return 'stop_sequence'
  return 'end_turn'
}

/**
 * An OpenAI format answer read into the same model: the first choice only
 * (index 0; another choice is a different answer and is left out), its words
 * as one text block, then one tool_use per tool call in the order calls first
 * came, each call's argument pieces joined (whatever order its pieces came
 * in, by its own index) and parsed whole.
 */
function openAiModel() {
  const msg = newMessage()
  let text = null
  const calls = new Map()
  let finish = null
  const choiceDelta = (choice) => {
    need(isObj(choice), 'a choice that is not one')
    const delta = choice.delta ?? choice.message
    if (delta == null) return
    need(isObj(delta), 'a delta that is not one')
    if (delta.content != null) {
      need(isStr(delta.content), 'content that is not a string')
      text = (text ?? '') + delta.content
    }
    if (delta.tool_calls != null) {
      need(Array.isArray(delta.tool_calls), 'tool calls that are not a list')
      delta.tool_calls.forEach((part, at) => {
        need(isObj(part), 'a tool call that is not one')
        const n = part.index ?? at
        need(isIndex(n), 'a tool call index that is not a whole number')
        if (!calls.has(n)) calls.set(n, { name: '', args: '' })
        const call = calls.get(n)
        need(part.id == null || isStr(part.id), 'a tool call id that is not a string')
        const fn = part.function
        if (fn == null) return
        need(isObj(fn), 'a tool call function that is not one')
        if (fn.name != null) {
          need(isStr(fn.name), 'a tool name that is not a string')
          if (!call.name) call.name = fn.name
        }
        if (fn.arguments != null) {
          need(isStr(fn.arguments), 'tool arguments that are not a string')
          call.args += fn.arguments
        }
      })
    }
    if (choice.finish_reason != null) {
      need(isStr(choice.finish_reason), 'a finish reason that is not a string')
      finish = choice.finish_reason
    }
  }
  return {
    chunk(value) {
      need(isObj(value), 'a chunk that is not one')
      if (value.error != null) return providerErrorOf(isObj(value.error) ? value.error : { message: value.error })
      if (isStr(value.model)) msg.model = value.model
      if (isObj(value.usage)) {
        if (isIndex(value.usage.prompt_tokens)) msg.usage.input_tokens = value.usage.prompt_tokens
        if (isIndex(value.usage.completion_tokens)) msg.usage.output_tokens = value.usage.completion_tokens
      }
      if (value.choices == null) return null
      need(Array.isArray(value.choices), 'choices that are not a list')
      value.choices.forEach((choice, at) => {
        if ((isObj(choice) ? choice.index ?? at : at) === 0) choiceDelta(choice)
      })
      return null
    },
    finish() {
      if (text) msg.blocks.push({ type: 'text', text })
      for (const call of calls.values()) {
        need(call.name !== '', 'a tool call with no name')
        msg.blocks.push({ type: 'tool_use', name: call.name, input: argsOf(call.args) })
      }
      msg.stopReason = stopFromOpenAi(finish)
      return msg
    },
  }
}

/** An OpenAI format stream (`data:` lines, `[DONE]` at the end), read into the model. */
function openAiStreamReader() {
  const model = openAiModel()
  let error = null
  let done = false
  const sse = sseLines((name, data) => {
    if (done || error) return
    // An OpenAI stream names no events; a named one is not part of the answer.
    if (name !== '' && name !== 'message') return
    if (data.trim() === '[DONE]') {
      done = true
      return
    }
    let value
    try {
      value = JSON.parse(data)
    } catch {
      throw new Refused('a chunk whose data is not JSON')
    }
    error = model.chunk(value)
  })
  return {
    push(text) {
      sse.push(text)
    },
    get done() {
      return done || error !== null
    },
    end() {
      if (!done && !error) sse.end()
      if (error) return { error }
      return { message: model.finish() }
    },
  }
}

/** A whole OpenAI chat completion, read into the model. */
function readOpenAiJson(value) {
  const model = openAiModel()
  const error = model.chunk(value)
  if (error) return { error }
  return { message: model.finish() }
}

// ---------------------------------------------------------------- the clean model

function messageId() {
  return `msg_${randomBytes(12).toString('hex')}`
}
function toolId() {
  return `toolu_${randomBytes(12).toString('hex')}`
}

const wordField = (b) => (b.type === 'text' ? 'text' : 'thinking')

/** Where the first form of the key stands in `text`, or null. */
function firstForm(text, forms) {
  let hit = null
  for (const form of forms) {
    const at = text.indexOf(form)
    if (at >= 0 && (hit === null || at < hit[0])) hit = [at, at + form.length]
  }
  return hit
}

/**
 * No form of the key in the message's words read the ways claude reads them:
 * each block alone, every block's words joined (text and thinking, in order),
 * and the text blocks joined (as getFinalText joins them). A form that spans
 * blocks is cut: the first block it touches carries KEY_MARK, the rest lose
 * their part. Again until no view holds a form, with no round cap: each cut
 * makes the words shorter, or the answer is refused.
 */
function cleanWords(blocks, forms) {
  const words = blocks.filter((b) => b.type === 'text' || b.type === 'thinking')
  for (const b of words) b[wordField(b)] = cleanString(b[wordField(b)], forms)
  const views = [words, words.filter((b) => b.type === 'text')]
  const total = () => words.reduce((n, b) => n + b[wordField(b)].length, 0)
  for (;;) {
    let cut = false
    for (const view of views) {
      const hit = firstForm(view.map((b) => b[wordField(b)]).join(''), forms)
      if (!hit) continue
      const [a, z] = hit
      const before = total()
      let at = 0
      let put = false
      for (const b of view) {
        const f = wordField(b)
        const s = b[f]
        const from = at
        at += s.length
        if (at <= a || from >= z) continue
        b[f] = s.slice(0, Math.max(a, from) - from) + (put ? '' : KEY_MARK) + s.slice(Math.min(z, at) - from)
        put = true
      }
      need(total() < before, 'the key cannot be taken out of the words')
      cut = true
      break
    }
    if (!cut) return
  }
}

/**
 * The model with every form of the key taken out, ready to send: its own
 * message id and tool ids, the provider's model name (or the one claude
 * asked for), a known stop reason, whole number usage. Then checked once
 * more, every string and every joined view: a model that still holds a form
 * is refused. Exported for tests.
 */
export function cleanMessage(msg, forms, askedModel = '') {
  const blocks = msg.blocks.map((b) => ({ ...b }))
  cleanWords(blocks, forms)
  for (const b of blocks) {
    if (b.type === 'thinking') b.signature = cleanString(b.signature, forms)
    if (b.type === 'redacted_thinking') b.data = cleanString(b.data, forms)
    if (b.type === 'tool_use') {
      b.id = toolId()
      b.name = cleanString(b.name, forms)
      b.input = cleanDeep(b.input, forms)
    }
  }
  const out = {
    id: messageId(),
    model: msg.model !== null ? cleanString(msg.model, forms) : cleanString(String(askedModel ?? ''), forms),
    blocks,
    stopReason: msg.stopReason ?? (blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn'),
    stopSequence: msg.stopSequence === null ? null : cleanString(msg.stopSequence, forms),
    usage: { input_tokens: msg.usage.input_tokens ?? 0, output_tokens: msg.usage.output_tokens ?? 0 },
  }
  for (const k of USAGE_FIELDS.slice(2)) if (msg.usage[k] !== undefined) out.usage[k] = msg.usage[k]
  need(!holdsForm(stringsOf(out).join('\n'), forms), 'a string still holds the key')
  const words = blocks.filter((b) => b.type === 'text' || b.type === 'thinking')
  need(!holdsForm(words.map((b) => b[wordField(b)]).join(''), forms), 'the words still hold the key')
  need(!holdsForm(words.filter((b) => b.type === 'text').map((b) => b.text).join(''), forms), 'the text still holds the key')
  return out
}

// ---------------------------------------------------------------- what the bridge writes

function sseEvent(type, data) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
}

const PING = sseEvent('ping', {})

/** Text in pieces of at most TEXT_PIECE characters, never splitting a character. */
function piecesOf(text) {
  const out = []
  let piece = ''
  for (const ch of text) {
    if (piece.length + ch.length > TEXT_PIECE) {
      out.push(piece)
      piece = ''
    }
    piece += ch
  }
  if (piece) out.push(piece)
  return out
}

/** The clean model as Claude's stream events, written here, in the standard shape. Exported for tests. */
export function messageEvents(m) {
  let out = sseEvent('message_start', {
    message: { id: m.id, type: 'message', role: 'assistant', model: m.model, content: [], stop_reason: null, stop_sequence: null, usage: { ...m.usage, output_tokens: 0 } },
  })
  m.blocks.forEach((b, index) => {
    if (b.type === 'text') {
      out += sseEvent('content_block_start', { index, content_block: { type: 'text', text: '' } })
      for (const text of piecesOf(b.text)) out += sseEvent('content_block_delta', { index, delta: { type: 'text_delta', text } })
    } else if (b.type === 'thinking') {
      out += sseEvent('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } })
      for (const thinking of piecesOf(b.thinking)) out += sseEvent('content_block_delta', { index, delta: { type: 'thinking_delta', thinking } })
      if (b.signature) out += sseEvent('content_block_delta', { index, delta: { type: 'signature_delta', signature: b.signature } })
    } else if (b.type === 'redacted_thinking') {
      out += sseEvent('content_block_start', { index, content_block: { type: 'redacted_thinking', data: b.data } })
    } else {
      out += sseEvent('content_block_start', { index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } })
      out += sseEvent('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } })
    }
    out += sseEvent('content_block_stop', { index })
  })
  out += sseEvent('message_delta', { delta: { stop_reason: m.stopReason, stop_sequence: m.stopSequence }, usage: m.usage })
  out += sseEvent('message_stop', {})
  return out
}

/** The clean model as Claude's plain answer, written here. Exported for tests. */
export function messageJson(m) {
  const content = m.blocks.map((b) => {
    if (b.type === 'text') return { type: 'text', text: b.text }
    if (b.type === 'thinking') return { type: 'thinking', thinking: b.thinking, signature: b.signature }
    if (b.type === 'redacted_thinking') return { type: 'redacted_thinking', data: b.data }
    return { type: 'tool_use', id: b.id, name: b.name, input: b.input }
  })
  return JSON.stringify({ id: m.id, type: 'message', role: 'assistant', model: m.model, content, stop_reason: m.stopReason, stop_sequence: m.stopSequence, usage: m.usage })
}

function errorType(status) {
  if (status === 401) return 'authentication_error'
  if (status === 402) return 'billing_error'
  if (status === 403) return 'permission_error'
  if (status === 404) return 'not_found_error'
  if (status === 413) return 'request_too_large'
  if (status === 429) return 'rate_limit_error'
  if (status === 400 || status === 422) return 'invalid_request_error'
  if (status === 529) return 'overloaded_error'
  return 'api_error'
}

/** Claude's error shape, written here: a known type, and a message that holds no form of the key. */
function errorJson(type, message, forms) {
  let words = REFUSED_MESSAGE
  try {
    words = message === null ? REFUSED_MESSAGE : cleanString(String(message).slice(0, 2000), forms)
  } catch {
    words = REFUSED_MESSAGE
  }
  return JSON.stringify({ type: 'error', error: { type: ERROR_TYPES.has(type) ? type : 'api_error', message: words } })
}

function sendError(res, status, message, forms = []) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json')
  res.end(errorJson(errorType(status), message, forms))
}

/** The provider's own error answer, read and written again: its status, a known type, its words with the key taken out. */
function providerErrorJson(text, status, forms) {
  let value = null
  try {
    value = JSON.parse(String(text).replace(/^﻿/, ''))
  } catch {
    value = null
  }
  const e = isObj(value) && isObj(value.error) ? value.error : isObj(value) && isStr(value.error) ? { message: value.error } : null
  const type = ERROR_TYPES.has(e?.type) ? e.type : errorType(status)
  return errorJson(type, isStr(e?.message) ? e.message : `The provider answered ${status}.`, forms)
}

/** A header the bridge may pass on: only Retry-After, as a whole number of seconds. */
function retryAfterOf(upstream) {
  const value = String(upstream.headers.get('retry-after') ?? '').trim()
  return /^\d{1,6}$/.test(value) ? value : null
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

async function readBody(req) {
  return JSON.parse((await readRaw(req)).toString('utf8') || '{}')
}

/** The provider's whole body through `reader`, bounded, stopping once the reader has its answer. */
async function readAnswer(body, reader) {
  const decoder = new TextDecoder()
  let size = 0
  for await (const part of body) {
    size += part.length
    need(size <= MAX_BODY_BYTES, 'an answer larger than a bridge reads')
    reader.push(decoder.decode(part, { stream: true }))
    if (reader.done) break
  }
  if (!reader.done) reader.push(decoder.decode())
  return reader.end()
}

/**
 * Answer claude from the provider's body: read it whole into the model,
 * clean it, and write it in the form claude asked for. A stream claude asked
 * for gets its headers and this bridge's own pings at once, so it waits as it
 * would for a model that thinks before it writes, then every event, written
 * here. An answer refused, or a provider error inside a stream, becomes
 * Claude's error shape, written here.
 */
async function answer(res, { body, reader, stream, forms, askedModel, log, road }) {
  let ping = null
  if (stream) {
    res.statusCode = 200
    res.setHeader('content-type', 'text/event-stream')
    res.setHeader('cache-control', 'no-cache')
    res.write(PING)
    ping = setInterval(() => res.write(PING), PING_MS)
    ping.unref?.()
  } else {
    res.setHeader('content-type', 'application/json')
  }
  try {
    let read
    try {
      read = await readAnswer(body, reader)
    } catch (err) {
      if (!(err instanceof Refused)) throw err
      log(`[hoai] brain ${road}: refused the provider's answer: ${err.message}`)
      read = { refused: true }
    }
    let out = null
    if (read.message) {
      try {
        const clean = cleanMessage(read.message, forms, askedModel)
        out = stream ? messageEvents(clean) : messageJson(clean)
        // What leaves the bridge is checked once more as bytes.
        need(!holdsForm(out, forms), 'the written answer holds the key')
      } catch (err) {
        if (!(err instanceof Refused)) throw err
        log(`[hoai] brain ${road}: refused the provider's answer: ${err.message}`)
        out = null
      }
    }
    if (out !== null) return res.end(out)
    const error = read.error ?? { type: 'api_error', message: null }
    if (read.error) log(`[hoai] brain ${road}: the provider sent an error in its answer`)
    if (stream) return res.end(`event: error\ndata: ${errorJson(error.type, error.message, forms)}\n\n`)
    res.statusCode = 502
    res.setHeader('content-type', 'application/json')
    return res.end(errorJson(error.type, error.message, forms))
  } finally {
    if (ping) clearInterval(ping)
  }
}

function newLocalToken() {
  return `hoai-local-${randomBytes(24).toString('hex')}`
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

/**
 * The relay beside one agent whose provider speaks Claude's own message
 * format (OpenRouter, a Claude format "Other" address). Review rvprovider1
 * S1: such a provider used to get its real key put straight into claude's
 * environment, where any process of the same user can read it (`ps eww`).
 * Now claude talks to this relay on 127.0.0.1 with a random local token, and
 * the relay, in the launcher's own process, passes each call to the provider
 * (path, query, body, the anthropic headers) with the real key added. The key
 * lives in the launcher's memory only.
 *
 * What comes back is never the provider's bytes or headers (round 9): a
 * message answer (POST /v1/messages) is read into the strict model, cleaned
 * and written here, as a stream when claude asked for one; a token count is
 * read as its one number; any other JSON answer is parsed, cleaned and
 * written again; an error keeps its status and is written here in Claude's
 * error shape, its words with the key taken out. The only provider header
 * passed on is Retry-After, as a number. Anything else is refused.
 *
 * Resolves `{ url, localToken, close }`, like the translator, and does not
 * keep the launcher alive by itself (unref).
 */
export async function startBrainRelay({ upstreamBase, upstreamKey, fetchImpl = globalThis.fetch, log = (_line) => {} }) {
  const base = String(upstreamBase).replace(/\/+$/, '')
  const localToken = newLocalToken()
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
      let request = null
      try {
        request = body !== undefined ? JSON.parse(body.toString('utf8')) : null
      } catch {
        request = null
      }
      const askedStream = request?.stream === true
      const upstream = await fetchImpl(`${base}${asked.pathname}${asked.search}`, {
        method,
        headers,
        body,
        redirect: 'error',
        signal: abort.signal,
      })
      const retryAfter = retryAfterOf(upstream)
      if (retryAfter) res.setHeader('retry-after', retryAfter)
      if (!upstream.ok) {
        // The provider's own words can quote the key back: read, cleaned and written here.
        const text = await upstream.text().catch(() => '')
        log(`[hoai] brain relay: the provider answered ${upstream.status}`)
        res.statusCode = upstream.status
        res.setHeader('content-type', 'application/json')
        return res.end(providerErrorJson(text, upstream.status, forms))
      }
      const path = asked.pathname.replace(/\/+$/, '')
      if (path === '/v1/messages' && method === 'POST') {
        if (!upstream.body) return sendError(res, 502, null)
        return await answer(res, { body: upstream.body, reader: claudeAnswerReader(), stream: askedStream, forms, askedModel: request?.model, log, road: 'relay' })
      }
      // Any other answer (a token count, a list): JSON only, parsed, cleaned and written again.
      let value
      try {
        value = JSON.parse((await upstream.text()).replace(/^﻿/, ''))
      } catch {
        log('[hoai] brain relay: refused an answer that is not JSON')
        return sendError(res, 502, null)
      }
      let out
      try {
        out = path === '/v1/messages/count_tokens' ? JSON.stringify({ input_tokens: isIndex(value?.input_tokens) ? value.input_tokens : 0 }) : JSON.stringify(cleanDeep(value, forms))
        need(!holdsForm(out, forms), 'the written answer holds the key')
      } catch (err) {
        if (!(err instanceof Refused)) throw err
        log(`[hoai] brain relay: refused the provider's answer: ${err.message}`)
        return sendError(res, 502, null)
      }
      res.statusCode = upstream.status
      res.setHeader('content-type', 'application/json')
      res.end(out)
    } catch (err) {
      log(`[hoai] brain relay: ${scrubText(err?.message ?? err, forms)}`)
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
 * The translator beside one agent whose provider speaks the OpenAI chat
 * format. Claude Code speaks Claude's message format to it on this computer;
 * it speaks the OpenAI format to the provider, streaming and tool calls
 * included, and reads the provider's answer into the same strict model as the
 * relay, cleans it and writes Claude's answer here (round 9).
 *
 * Resolves `{ url, localToken, close }`: the address and token for this
 * agent's claude (ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN). It does not keep
 * the launcher alive by itself (unref).
 */
export async function startBrainTranslator({ upstreamBase, upstreamKey, fetchImpl = globalThis.fetch, log = (_line) => {} }) {
  const base = String(upstreamBase).replace(/\/+$/, '')
  const localToken = newLocalToken()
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
      if (body.stream) {
        if (!upstream.body) return sendError(res, 502, null)
        return await answer(res, { body: upstream.body, reader: openAiStreamReader(), stream: true, forms, askedModel: body.model, log, road: 'translator' })
      }
      let read
      try {
        read = readOpenAiJson(await upstream.json())
      } catch {
        read = { refused: true }
      }
      if (read.message) {
        try {
          const out = messageJson(cleanMessage(read.message, forms, body.model))
          need(!holdsForm(out, forms), 'the written answer holds the key')
          res.setHeader('content-type', 'application/json')
          return res.end(out)
        } catch (err) {
          if (!(err instanceof Refused)) throw err
          log(`[hoai] brain translator: refused the provider's answer: ${err.message}`)
        }
      }
      return sendError(res, 502, read.error?.message ?? null, forms)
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
