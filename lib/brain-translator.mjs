/**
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
 * Turn an OpenAI chat completion stream into Claude's stream events. Text
 * and each tool call get their own content block, in the order they arrive.
 */
async function pipeStream(upstream, res, model) {
  res.statusCode = 200
  res.setHeader('content-type', 'text/event-stream')
  res.setHeader('cache-control', 'no-cache')
  sse(res, 'message_start', {
    message: { id: messageId(), type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
  })
  let index = -1
  let open = null // 'text' | `tool:<n>`
  const toolBlocks = new Map()
  let finish = null
  let usage = { input_tokens: 0, output_tokens: 0 }
  const close = () => {
    if (open !== null) sse(res, 'content_block_stop', { index })
    open = null
  }
  const onChunk = (chunk) => {
    if (chunk?.usage) usage = { input_tokens: chunk.usage.prompt_tokens ?? 0, output_tokens: chunk.usage.completion_tokens ?? 0 }
    const choice = chunk?.choices?.[0]
    if (!choice) return
    const delta = choice.delta ?? {}
    if (typeof delta.content === 'string' && delta.content) {
      if (open !== 'text') {
        close()
        index += 1
        open = 'text'
        sse(res, 'content_block_start', { index, content_block: { type: 'text', text: '' } })
      }
      sse(res, 'content_block_delta', { index, delta: { type: 'text_delta', text: delta.content } })
    }
    for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const n = Number.isInteger(call.index) ? call.index : 0
      const tag = `tool:${n}`
      if (open !== tag) {
        if (!toolBlocks.has(n)) {
          close()
          index += 1
          toolBlocks.set(n, index)
          open = tag
          sse(res, 'content_block_start', {
            index,
            content_block: { type: 'tool_use', id: call.id || `toolu_${randomBytes(8).toString('hex')}`, name: call.function?.name ?? '', input: {} },
          })
        }
      }
      const args = call.function?.arguments
      if (typeof args === 'string' && args) {
        sse(res, 'content_block_delta', { index: toolBlocks.get(n), delta: { type: 'input_json_delta', partial_json: args } })
      }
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
  close()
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

/**
 * Start the translator. Resolves `{ url, localToken, close }`: the address
 * and token for this agent's claude (ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN).
 * It does not keep the launcher alive by itself (unref).
 */
export async function startBrainTranslator({ upstreamBase, upstreamKey, fetchImpl = globalThis.fetch, log = () => {} }) {
  const base = String(upstreamBase).replace(/\/+$/, '')
  const localToken = `hoai-local-${randomBytes(24).toString('hex')}`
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
      if (body.stream) return await pipeStream(upstream, res, body.model)
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(toClaudeMessage(await upstream.json(), body.model)))
    } catch (err) {
      log(`[hoai] brain translator: ${err?.message ?? err}`)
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
