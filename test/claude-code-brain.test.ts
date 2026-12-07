/**
 * A Claude Code agent's brain (BGOS mission 562 goal 2, design A): the
 * person's Claude account, or a provider (OpenRouter, Venice, any address)
 * with a key from their vault and a model.
 *
 * The promise is isolation: the provider's address and key reach ONLY that
 * agent's own claude, through the environment its launcher hands that one
 * child. Nothing machine wide, nothing in ~/.claude, nothing in a file. These
 * tests drive the real launcher (superviseClaude) for two agents on one
 * computer with every OS effect faked, and read what each child was given.
 *
 * Run: npx tsx --test test/claude-code-brain.test.ts
 */

import { EventEmitter } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { FOLDER_PIN_FILE, SESSION_ID_FILE_NAME, superviseClaude } from '../bin/hoai-core.mjs'
import {
  BRAIN_ENV_KEYS,
  BRAIN_RECORD_FILE_NAME,
  EXIT_BRAIN_UNREADABLE,
  applyBrainEnv,
  brainFingerprint,
  fetchClaudeCodeBrain,
  parseClaudeCodeBrain,
} from '../lib/claude-code-brain.mjs'
import { startBrainTranslator } from '../lib/brain-translator.mjs'

const KEY = 'sk-or-v1-made-up-test-key-0000000000000000'
const VENICE_KEY = 'venice-made-up-test-key-1111'
const HOME = '/home/kc'
const STATE = (id: string) => `${HOME}/.bgos-agent/${id}`

const OPENROUTER_BRAIN = {
  source: 'provider',
  provider: 'openrouter',
  providerName: 'OpenRouter',
  baseUrl: 'https://openrouter.ai/api',
  format: 'anthropic',
  key: KEY,
  modelId: 'qwen/qwen3-coder',
  modelName: 'Qwen3 Coder',
  version: 3,
}

interface Spawned {
  file: string
  args: string[]
  opts: { env?: Record<string, string | undefined> } & Record<string, unknown>
}

function exitingChild(code = 0) {
  const child = new EventEmitter() as EventEmitter & { kill: () => void }
  child.kill = () => child.emit('exit', null, 'SIGTERM')
  setImmediate(() => child.emit('exit', code, null))
  return child
}

/** Each agent's pairing token names it; the fake backend answers that agent's own brain only. */
function fakeBackend(brains: Record<string, unknown>, calls: string[] = []) {
  return async (url: string, init: { headers?: Record<string, string>; redirect?: string }) => {
    calls.push(url)
    assert.equal(init.redirect, 'error', 'a redirect is never followed with the pairing')
    const token = init.headers?.['X-BGOS-Pairing'] ?? ''
    const u = new URL(url)
    if (u.pathname.endsWith('/integrations/claude-code-brain')) {
      const id = u.searchParams.get('assistantId') ?? ''
      if (token !== `pair-${id}`) return new Response('{}', { status: 403 })
      if (!(id in brains)) return new Response('{"message":"Not Found"}', { status: 404 })
      const brain = brains[id]
      if (brain === 'offline') throw new Error('fetch failed')
      return new Response(JSON.stringify(brain), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('{}', { status: 404 })
  }
}

function launchAgent(
  id: string,
  files: Map<string, string>,
  fetchImpl: unknown,
  env: Record<string, string | undefined> = { PATH: '/usr/bin' },
) {
  const spawns: Spawned[] = []
  const cwd = `/agents/${id}`
  files.set(`${cwd}/${FOLDER_PIN_FILE}`, id)
  files.set(
    `${HOME}/.bgos-agent/credentials-${id}.json`,
    JSON.stringify({ assistantId: id, pairingToken: `pair-${id}`, backendUrl: 'https://api.test.invalid' }),
  )
  const done = superviseClaude(['--dangerously-skip-permissions'], {
    platform: 'linux',
    env,
    home: HOME,
    cwd,
    scriptDir: '/home/kc/bgos-claude-plugin/bin',
    readFile: (p: string) => files.get(p) ?? null,
    listDir: () => [],
    spawnImpl: ((file: string, args: readonly string[], opts: Spawned['opts']) => {
      spawns.push({ file, args: [...args], opts })
      return exitingChild(0)
    }) as never,
    spawnGateHelper: () => ({ pid: 1 }),
    writeErr: () => {},
    exists: (p: string) => files.has(p),
    writeFile: (p: string, c: string) => {
      files.set(p, c)
      return true
    },
    removeFile: (p: string) => files.delete(p),
    print: () => {},
    hasExpect: false,
    stdinIsTTY: false,
    listProcesses: () => [],
    pidProcess: () => null,
    fetchImpl,
    brainRetryMs: 1,
  } as never)
  return { spawns, done }
}

const claudeOf = (spawns: Spawned[]) => {
  const c = spawns.find((s) => s.file === 'claude')
  assert.ok(c, 'claude was started')
  return c!
}

// ---------------------------------------------------------------- parsing

test('parseClaudeCodeBrain: an account brain, a provider brain, and every shape that is refused', () => {
  assert.deepEqual(parseClaudeCodeBrain({ source: 'account' }), { source: 'account' })
  const p = parseClaudeCodeBrain(OPENROUTER_BRAIN)
  assert.equal(p?.source, 'provider')
  assert.equal(p?.baseUrl, 'https://openrouter.ai/api')
  // A plain http address is refused unless it is this computer (a local stand in).
  assert.equal(parseClaudeCodeBrain({ ...OPENROUTER_BRAIN, baseUrl: 'http://evil.example/api' }), null)
  assert.ok(parseClaudeCodeBrain({ ...OPENROUTER_BRAIN, baseUrl: 'http://127.0.0.1:4010/api' }))
  assert.equal(parseClaudeCodeBrain({ ...OPENROUTER_BRAIN, key: '' }), null)
  assert.equal(parseClaudeCodeBrain({ ...OPENROUTER_BRAIN, key: 'a\nb' }), null, 'no line break rides into a header')
  assert.equal(parseClaudeCodeBrain({ ...OPENROUTER_BRAIN, modelId: '' }), null)
  assert.equal(parseClaudeCodeBrain({ ...OPENROUTER_BRAIN, format: 'gemini' }), null)
  assert.equal(parseClaudeCodeBrain({ source: 'nope' }), null)
  assert.equal(parseClaudeCodeBrain(null), null)
})

test('brainFingerprint: never carries the key, and changes with the provider, the address or the model', () => {
  const fp = brainFingerprint(parseClaudeCodeBrain(OPENROUTER_BRAIN)!)
  assert.ok(!fp.includes(KEY) && !fp.includes(KEY.slice(-8)))
  assert.equal(brainFingerprint({ source: 'account' }), 'account')
  assert.notEqual(fp, brainFingerprint(parseClaudeCodeBrain({ ...OPENROUTER_BRAIN, modelId: 'moonshotai/kimi-k2' })!))
  assert.notEqual(fp, brainFingerprint(parseClaudeCodeBrain({ ...OPENROUTER_BRAIN, baseUrl: 'https://other.example/api' })!))
  // A new key for the same provider and model is the same conversation (no fresh session).
  assert.equal(fp, brainFingerprint(parseClaudeCodeBrain({ ...OPENROUTER_BRAIN, key: 'sk-or-v1-another' })!))
})

test('applyBrainEnv: a provider sets its own address, key and model and clears every other login; an account puts the launch back', () => {
  const launchEnv: Record<string, string> = {
    ANTHROPIC_API_KEY: 'sk-ant-from-the-shell',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth-from-the-shell',
    CLAUDE_CONFIG_DIR: '/home/kc/.claude-work',
  }
  const env: Record<string, string | undefined> = { PATH: '/usr/bin', ...launchEnv }
  const left = applyBrainEnv(env, parseClaudeCodeBrain(OPENROUTER_BRAIN)!, { launchEnv })
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://openrouter.ai/api')
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, KEY)
  assert.equal(env.ANTHROPIC_MODEL, 'qwen/qwen3-coder')
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'qwen/qwen3-coder', 'the small model is the same model: no Claude model name reaches the provider')
  assert.equal(env.ANTHROPIC_API_KEY, undefined)
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined)
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.CLAUDE_CONFIG_DIR, '/home/kc/.claude-work', 'the config folder is not the brain\'s')
  applyBrainEnv(env, { source: 'account' }, { launchEnv, previous: left })
  for (const key of BRAIN_ENV_KEYS) assert.equal(env[key], launchEnv[key], `${key} is back to what the launch carried`)
  // A saved login the Helper applied after the provider's start is not undone by the account brain.
  const env2: Record<string, string | undefined> = { PATH: '/usr/bin' }
  const left2 = applyBrainEnv(env2, parseClaudeCodeBrain(OPENROUTER_BRAIN)!, {})
  delete env2.ANTHROPIC_BASE_URL
  env2.CLAUDE_CODE_OAUTH_TOKEN = 'oauth-of-the-saved-login'
  applyBrainEnv(env2, { source: 'account' }, { previous: left2 })
  assert.equal(env2.CLAUDE_CODE_OAUTH_TOKEN, 'oauth-of-the-saved-login')
  assert.equal(env2.ANTHROPIC_AUTH_TOKEN, undefined)
})

test('fetchClaudeCodeBrain: its own pairing in one header, no redirect, and an older server (404) is the account', async () => {
  const calls: string[] = []
  const fetchImpl = fakeBackend({ '871': OPENROUTER_BRAIN }, calls)
  const ok = await fetchClaudeCodeBrain({ apiBase: 'https://api.test.invalid/api/v1', token: 'pair-871', assistantId: '871', fetchImpl })
  assert.equal(ok.ok, true)
  assert.equal(ok.ok && ok.brain?.source, 'provider')
  assert.equal(calls[0], 'https://api.test.invalid/api/v1/integrations/claude-code-brain?assistantId=871')
  const old = await fetchClaudeCodeBrain({ apiBase: 'https://api.test.invalid/api/v1', token: 'pair-872', assistantId: '872', fetchImpl })
  assert.deepEqual(old, { ok: true, brain: { source: 'account' } })
  const refused = await fetchClaudeCodeBrain({ apiBase: 'https://api.test.invalid/api/v1', token: 'pair-999', assistantId: '871', fetchImpl })
  assert.equal(refused.ok, false)
})

// ---------------------------------------------------------------- isolation

test('ISOLATION: two agents on one computer. The provider agent alone gets the address and key; the Claude account agent never sees either, and no file holds the key', async () => {
  const files = new Map<string, string>()
  const fetchImpl = fakeBackend({ '871': OPENROUTER_BRAIN, '872': { source: 'account' } })
  // One shell for both, as on a real computer: whatever it carried reaches both launchers.
  const shell = { PATH: '/usr/bin', HOME }
  const provider = launchAgent('871', files, fetchImpl, { ...shell })
  const account = launchAgent('872', files, fetchImpl, { ...shell })
  await Promise.all([provider.done, account.done])

  const pEnv = claudeOf(provider.spawns).opts.env!
  assert.equal(pEnv.ANTHROPIC_BASE_URL, 'https://openrouter.ai/api')
  assert.equal(pEnv.ANTHROPIC_AUTH_TOKEN, KEY)
  assert.equal(pEnv.ANTHROPIC_MODEL, 'qwen/qwen3-coder')

  const aEnv = claudeOf(account.spawns).opts.env!
  for (const key of BRAIN_ENV_KEYS) assert.equal(aEnv[key], undefined, `the account agent has no ${key}`)
  for (const [name, value] of Object.entries(aEnv)) {
    assert.ok(!String(value).includes(KEY), `the account agent's ${name} does not carry the provider key`)
    assert.ok(!String(value).includes('openrouter.ai'), `the account agent's ${name} does not name the provider`)
  }
  // Nothing on disk carries the key or the address: not ~/.claude, not either agent's folder, not the state dirs.
  for (const [path, body] of files) {
    assert.ok(!body.includes(KEY), `${path} does not hold the key`)
    assert.ok(!path.startsWith(`${HOME}/.claude`), `nothing is written under ~/.claude (${path})`)
  }
  // The shell the launchers came from is not changed for anyone else.
  assert.equal((shell as Record<string, string>).ANTHROPIC_BASE_URL, undefined)
})

test('ISOLATION: a key the shell carried is not handed to a provider agent, and an account agent keeps its own launch login', async () => {
  const files = new Map<string, string>()
  const fetchImpl = fakeBackend({ '871': OPENROUTER_BRAIN, '872': { source: 'account' } })
  const provider = launchAgent('871', files, fetchImpl, { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-ant-shell' })
  const account = launchAgent('872', files, fetchImpl, { PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-of-872' })
  await Promise.all([provider.done, account.done])
  assert.equal(claudeOf(provider.spawns).opts.env!.ANTHROPIC_API_KEY, undefined)
  assert.equal(claudeOf(account.spawns).opts.env!.CLAUDE_CODE_OAUTH_TOKEN, 'oauth-of-872')
})

// ---------------------------------------------------------------- a changed brain

test('a brain that changed since the last start starts a fresh Claude Code session in the same folder; the same brain resumes', async () => {
  const files = new Map<string, string>()
  const oldPin = '11111111-1111-4111-8111-111111111111'
  files.set(`${STATE('871')}/${SESSION_ID_FILE_NAME}`, oldPin)
  // The last start ran on the Claude account.
  files.set(`${STATE('871')}/${BRAIN_RECORD_FILE_NAME}`, JSON.stringify({ fingerprint: 'account' }))
  const run = launchAgent('871', files, fakeBackend({ '871': OPENROUTER_BRAIN }))
  await run.done
  const args = claudeOf(run.spawns).args
  assert.ok(!args.includes(oldPin), 'the old session is not resumed on another model')
  const newPin = files.get(`${STATE('871')}/${SESSION_ID_FILE_NAME}`)!
  assert.notEqual(newPin, oldPin)
  assert.ok(args.includes(newPin), 'the new conversation is pinned')
  const record = JSON.parse(files.get(`${STATE('871')}/${BRAIN_RECORD_FILE_NAME}`)!)
  assert.equal(record.fingerprint, brainFingerprint(parseClaudeCodeBrain(OPENROUTER_BRAIN)!))
  assert.ok(!JSON.stringify(record).includes(KEY))

  // Same brain again: the pinned session is kept.
  const again = launchAgent('871', files, fakeBackend({ '871': OPENROUTER_BRAIN }))
  await again.done
  assert.ok(claudeOf(again.spawns).args.includes(newPin))
})

test('the brain cannot be read at a cold start after a provider start: claude is not started on the Claude account by accident', async () => {
  const files = new Map<string, string>()
  files.set(
    `${STATE('871')}/${BRAIN_RECORD_FILE_NAME}`,
    JSON.stringify({ fingerprint: brainFingerprint(parseClaudeCodeBrain(OPENROUTER_BRAIN)!), source: 'provider' }),
  )
  const run = launchAgent('871', files, fakeBackend({ '871': 'offline' }))
  const code = await run.done
  assert.equal(code, EXIT_BRAIN_UNREADABLE)
  assert.equal(run.spawns.length, 0)
})

// ---------------------------------------------------------------- the translator

async function openAiUpstream(handler: (body: any, req: IncomingMessage, res: ServerResponse) => void) {
  const seen: { auth: string | undefined; body: any }[] = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null
      seen.push({ auth: req.headers.authorization, body })
      handler(body, req, res)
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port
  return { url: `http://127.0.0.1:${port}/api/v1`, seen, close: () => new Promise<void>((r) => server.close(() => r())) }
}

const TOOLS = [
  {
    name: 'mcp__plugin_claude-channel-bgos__reply',
    description: 'Reply in the chat',
    input_schema: { type: 'object', properties: { chat_id: { type: 'string' }, text: { type: 'string' } }, required: ['chat_id', 'text'] },
  },
]

test('translator: a Claude message call becomes an OpenAI chat call, and its tool call comes back as tool_use', async () => {
  const up = await openAiUpstream((body, _req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        id: 'chatcmpl-1',
        model: body.model,
        choices: [
          {
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: 'On it.',
              tool_calls: [{ id: 'call_1', type: 'function', function: { name: TOOLS[0].name, arguments: '{"chat_id":"7","text":"Hi"}' } }],
            },
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 5 },
      }),
    )
  })
  const tr = await startBrainTranslator({ upstreamBase: up.url, upstreamKey: VENICE_KEY })
  try {
    const res = await fetch(`${tr.url}/v1/messages?beta=true`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tr.localToken}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: 'qwen3-coder-480b',
        max_tokens: 512,
        system: [{ type: 'text', text: 'You are Nova.' }],
        tools: TOOLS,
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'hello' }] },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_0', name: 'Bash', input: { command: 'ls' } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_0', content: [{ type: 'text', text: 'a.txt' }] }] },
        ],
      }),
    })
    assert.equal(res.status, 200)
    const out = await res.json()
    assert.equal(out.type, 'message')
    assert.equal(out.stop_reason, 'tool_use')
    assert.deepEqual(out.content[0], { type: 'text', text: 'On it.' })
    assert.equal(out.content[1].type, 'tool_use')
    assert.equal(out.content[1].name, TOOLS[0].name)
    assert.deepEqual(out.content[1].input, { chat_id: '7', text: 'Hi' })
    assert.deepEqual(out.usage, { input_tokens: 12, output_tokens: 5 })

    const sent = up.seen[0]!
    assert.equal(sent.auth, `Bearer ${VENICE_KEY}`, 'the key goes to the provider, and only there')
    assert.equal(sent.body.model, 'qwen3-coder-480b')
    assert.deepEqual(sent.body.messages[0], { role: 'system', content: 'You are Nova.' })
    assert.equal(sent.body.messages[2].tool_calls[0].function.name, 'Bash')
    assert.deepEqual(sent.body.messages[3], { role: 'tool', tool_call_id: 'toolu_0', content: 'a.txt' })
    assert.equal(sent.body.tools[0].type, 'function')
    assert.equal(sent.body.tools[0].function.name, TOOLS[0].name)
  } finally {
    await tr.close()
    await up.close()
  }
})

test('translator: a streamed answer streams back in Claude\'s events, text then a tool call', async () => {
  const chunk = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`
  const up = await openAiUpstream((_body, _req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.write(chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Hel' } }] }))
    res.write(chunk({ choices: [{ index: 0, delta: { content: 'lo' } }] }))
    res.write(chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_9', type: 'function', function: { name: 'reply', arguments: '{"chat_' } }] } }] }))
    res.write(chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'id":"7"}' } }] } }] }))
    res.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 3, completion_tokens: 4 } }))
    res.end('data: [DONE]\n\n')
  })
  const tr = await startBrainTranslator({ upstreamBase: up.url, upstreamKey: VENICE_KEY })
  try {
    const res = await fetch(`${tr.url}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': tr.localToken, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/)
    const text = await res.text()
    const events = [...text.matchAll(/^event: (\S+)$/gm)].map((m) => m[1])
    assert.deepEqual(events, [
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ])
    assert.match(text, /"partial_json":"\{\\"chat_"/)
    assert.match(text, /"stop_reason":"tool_use"/)
    assert.equal(up.seen[0]!.body.stream, true)
  } finally {
    await tr.close()
    await up.close()
  }
})

test('translator: only this agent\'s claude may use it (its own local token), and it listens on this computer only', async () => {
  const up = await openAiUpstream((_b, _r, res) => res.end('{}'))
  const tr = await startBrainTranslator({ upstreamBase: up.url, upstreamKey: VENICE_KEY })
  try {
    assert.match(tr.url, /^http:\/\/127\.0\.0\.1:\d+$/)
    const res = await fetch(`${tr.url}/v1/messages`, {
      method: 'POST',
      headers: { authorization: 'Bearer somebody-else', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(res.status, 401)
    assert.equal(up.seen.length, 0, 'nothing reached the provider')
    assert.notEqual(tr.localToken, VENICE_KEY)
  } finally {
    await tr.close()
    await up.close()
  }
})

test('translator: a provider error comes back in Claude\'s error shape with its status, and the key is never in it', async () => {
  const up = await openAiUpstream((_b, _r, res) => {
    res.statusCode = 401
    res.end(JSON.stringify({ error: { message: `invalid key ${VENICE_KEY}` } }))
  })
  const tr = await startBrainTranslator({ upstreamBase: up.url, upstreamKey: VENICE_KEY })
  try {
    const res = await fetch(`${tr.url}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': tr.localToken, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(res.status, 401)
    const body = await res.text()
    assert.match(body, /"type":"error"/)
    assert.match(body, /"authentication_error"/)
    assert.ok(!body.includes(VENICE_KEY))
  } finally {
    await tr.close()
    await up.close()
  }
})
