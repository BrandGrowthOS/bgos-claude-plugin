/**
 * A Claude Code agent's brain (BGOS mission 562 goal 2, design A): the
 * person's Claude account, or a provider (OpenRouter, Venice, any address)
 * with a key from their vault and a model.
 *
 * The launcher keeps the provider's address and key in its local bridge.
 * These tests drive superviseClaude with fake agents and inspect what each
 * child receives, including a request through the real bridge on loopback.
 *
 * Run: npx tsx --test test/claude-code-brain.test.ts
 */

import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  agentDir,
  FOLDER_PIN_FILE,
  RESTART_MARKER_FILE_NAME,
  SESSION_ID_FILE_NAME,
  SUPERVISOR_FILE_NAME,
  superviseClaude,
  supervisorFileBody,
} from '../bin/hoai-core.mjs'
import {
  BRAIN_ENV_KEYS,
  BRAIN_RECORD_FILE_NAME,
  EXIT_BRAIN_UNREADABLE,
  applyBrainEnv,
  brainFingerprint,
  fetchClaudeCodeBrain,
  parseClaudeCodeBrain,
} from '../lib/claude-code-brain.mjs'
import * as brainModule from '../lib/claude-code-brain.mjs'
import * as bridge from '../lib/brain-translator.mjs'

const { startBrainTranslator } = bridge
// The relay for a provider that speaks Claude's format (OpenRouter, a Claude
// format Other address): read through the module so a build without it fails
// each relay test by name instead of failing the whole file at import.
const startBrainRelay = (opts: { upstreamBase: string; upstreamKey: string }) => {
  const start = (bridge as Record<string, unknown>).startBrainRelay as
    | ((o: typeof opts) => Promise<{ url: string; localToken: string; close: () => Promise<void> }>)
    | undefined
  assert.equal(typeof start, 'function', 'lib/brain-translator.mjs exports startBrainRelay')
  return start!(opts)
}

const KEY = 'sk-or-v1-made-up-test-key-0000000000000000'
const VENICE_KEY = 'venice-made-up-test-key-1111'
const HOME = '/home/example'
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

function exitingChild(work: Promise<void>) {
  const child = new EventEmitter() as EventEmitter & { kill: () => void }
  child.kill = () => child.emit('exit', null, 'SIGTERM')
  const exit = () => setImmediate(() => child.emit('exit', 0, null))
  void work.then(exit, exit)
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

function testPairing(id: string) {
  return JSON.stringify({ assistantId: id, pairingToken: `pair-${id}`, backendUrl: 'https://api.test.invalid' })
}

function launchAgent(
  id: string,
  files: Map<string, string>,
  fetchImpl: unknown,
  env: Record<string, string | undefined> = { PATH: '/usr/bin' },
  runClaude?: (env: Record<string, string | undefined>) => Promise<void>,
) {
  const spawns: Spawned[] = []
  const lines: string[] = []
  let work = Promise.resolve()
  const cwd = `/agents/${id}`
  files.set(`${cwd}/${FOLDER_PIN_FILE}`, id)
  files.set(
    `${HOME}/.bgos-agent/credentials-${id}.json`,
    testPairing(id),
  )
  const done = superviseClaude(['--dangerously-skip-permissions'], {
    platform: 'linux',
    env,
    home: HOME,
    cwd,
    scriptDir: '/home/example/bgos-claude-plugin/bin',
    readFile: (p: string) => files.get(p) ?? null,
    listDir: () => [],
    spawnImpl: ((file: string, args: readonly string[], opts: Spawned['opts']) => {
      const childEnv = { ...opts.env }
      spawns.push({ file, args: [...args], opts: { ...opts, env: childEnv } })
      if (file === 'claude' && runClaude) work = runClaude(childEnv)
      return exitingChild(work)
    }) as never,
    spawnGateHelper: () => ({ pid: 1 }),
    writeErr: () => {},
    exists: (p: string) => files.has(p),
    writeFile: (p: string, c: string) => {
      files.set(p, c)
      return true
    },
    removeFile: (p: string) => files.delete(p),
    print: (line: string) => lines.push(line),
    hasExpect: false,
    stdinIsTTY: false,
    listProcesses: () => [],
    pidProcess: () => null,
    fetchImpl,
    brainRetryMs: 1,
    pollMs: 5,
  } as never).then(async (code) => {
    // Let the launcher close the bridge before surfacing a failed child assertion.
    await work
    return code
  })
  return { spawns, lines, done }
}

const claudeOf = (spawns: Spawned[]) => {
  const c = spawns.find((s) => s.file === 'claude')
  assert.ok(c, 'claude was started')
  return c!
}

// ---------------------------------------------------------------- the S1 claim

// Review rvproviderfix3 P12 (mission 562 goal 3): the same OS
// user is the boundary, as it already is for Claude's own sign in. The key
// reaches only the agent's own pairing, and any process of that user can read
// the pairing file and ask for it. The docs say so plainly, never "no process
// can reach the key".
test('the S1 claim says the same OS user is the boundary, in the README and the changelog', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  const start = readme.indexOf("## An agent's brain")
  assert.ok(start >= 0, "the README has its brain section")
  const section = readme.slice(start, readme.indexOf('\n## ', start + 5))
  const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8')
  // The claim belongs to the release that shipped provider brains, 0.92.32. A later
  // release gets its own entry, so the test names that release, not the current version.
  const heading = '## 0.92.32'
  assert.ok(changelog.includes(heading), `the changelog has ${heading}`)
  const entry = changelog.slice(changelog.indexOf(heading), changelog.indexOf('\n## ', changelog.indexOf(heading) + 5))
  for (const [where, text] of [['README', section], [`CHANGELOG ${heading}`, entry]] as const) {
    const flat = text.replace(/\s+/g, ' ')
    assert.match(flat, /same OS user is the boundary/i, `${where} names the boundary`)
    assert.match(flat, /own pairing/i, `${where} says the key reaches the agent's own pairing`)
    assert.match(flat, /any process of (that|the same) user can read/i, `${where} says what that user's processes can read`)
    assert.match(flat, /Claude's own (sign in|login)/i, `${where} compares it with Claude's own sign in`)
  }
})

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

// S2 (review rvprovider1): the launcher records the version it applied, so
// the daemon can tell on its next connect that a newer brain was saved while
// this computer was away.
test('the applied record keeps the version the server answered, and only that; the account answer keeps its version too', () => {
  const mod = brainModule as Record<string, unknown>
  const body = (mod.brainRecordBody as (b: unknown, at: string) => string)
  const read = (mod.readBrainRecord as (t: string | null) => Record<string, unknown>)
  assert.deepEqual(parseClaudeCodeBrain({ source: 'account', version: 4 }), { source: 'account', version: 4 })
  const account = read(body(parseClaudeCodeBrain({ source: 'account', version: 4 }), '2026-12-08T10:00:00Z'))
  assert.equal(account.version, 4)
  const provider = read(body(parseClaudeCodeBrain(OPENROUTER_BRAIN), '2026-12-08T10:00:00Z'))
  assert.equal(provider.version, 3)
  assert.equal(provider.source, 'provider')
  // No version answered (an older server, or no pairing to ask with): none recorded, so nothing is compared.
  assert.equal(read(body({ source: 'account' }, '2026-12-08T10:00:00Z')).version, null)
  assert.equal(read(null).version, null)
  assert.equal(read('{"fingerprint":"account","source":"account"}').version, null, 'an older record has no version')
  assert.ok(!body(parseClaudeCodeBrain(OPENROUTER_BRAIN), 'x').includes(KEY))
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

test('applyBrainEnv: a provider sets the local relay\'s address and token and its model, and clears every other login; an account puts the launch back', () => {
  const launchEnv: Record<string, string> = {
    ANTHROPIC_API_KEY: 'sk-ant-from-the-shell',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth-from-the-shell',
    CLAUDE_CONFIG_DIR: '/home/example/.claude-work',
  }
  const env: Record<string, string | undefined> = { PATH: '/usr/bin', ...launchEnv }
  const local = { baseUrl: 'http://127.0.0.1:41000', authToken: 'hoai-local-0123' }
  const left = applyBrainEnv(env, parseClaudeCodeBrain(OPENROUTER_BRAIN)!, { launchEnv, local })
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:41000')
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'hoai-local-0123')
  for (const [name, value] of Object.entries(env)) {
    assert.ok(!String(value).includes(KEY), `${name} does not carry the provider key`)
    assert.ok(!String(value).includes('openrouter.ai'), `${name} does not name the provider's address`)
  }
  assert.equal(env.ANTHROPIC_MODEL, 'qwen/qwen3-coder')
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'qwen/qwen3-coder', 'the small model is the same model: no Claude model name reaches the provider')
  assert.equal(env.ANTHROPIC_API_KEY, undefined)
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined)
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.CLAUDE_CONFIG_DIR, '/home/example/.claude-work', 'the config folder is not the brain\'s')
  applyBrainEnv(env, { source: 'account' }, { launchEnv, previous: left })
  for (const key of BRAIN_ENV_KEYS) assert.equal(env[key], launchEnv[key], `${key} is back to what the launch carried`)
  // A saved login the Helper applied after the provider's start is not undone by the account brain.
  const env2: Record<string, string | undefined> = { PATH: '/usr/bin' }
  const left2 = applyBrainEnv(env2, parseClaudeCodeBrain(OPENROUTER_BRAIN)!, { local })
  delete env2.ANTHROPIC_BASE_URL
  env2.CLAUDE_CODE_OAUTH_TOKEN = 'oauth-of-the-saved-login'
  applyBrainEnv(env2, { source: 'account' }, { previous: left2 })
  assert.equal(env2.CLAUDE_CODE_OAUTH_TOKEN, 'oauth-of-the-saved-login')
  assert.equal(env2.ANTHROPIC_AUTH_TOKEN, undefined)
})

test('applyBrainEnv: a provider brain with no local relay is refused, so the key can never be handed to claude', () => {
  const env: Record<string, string | undefined> = { PATH: '/usr/bin' }
  assert.throws(() => applyBrainEnv(env, parseClaudeCodeBrain(OPENROUTER_BRAIN)!, {}), /local relay/)
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined)
  assert.equal(env.ANTHROPIC_BASE_URL, undefined)
})

test('fetchClaudeCodeBrain: its own pairing in one header, no redirect, and not found (404) is told apart from an answer', async () => {
  const calls: string[] = []
  const fetchImpl = fakeBackend({ '871': OPENROUTER_BRAIN }, calls)
  const ok = await fetchClaudeCodeBrain({ apiBase: 'https://api.test.invalid/api/v1', token: 'pair-871', assistantId: '871', fetchImpl })
  assert.equal(ok.ok, true)
  assert.equal(ok.ok && ok.brain?.source, 'provider')
  assert.equal(calls[0], 'https://api.test.invalid/api/v1/integrations/claude-code-brain?assistantId=871')
  const old = await fetchClaudeCodeBrain({ apiBase: 'https://api.test.invalid/api/v1', token: 'pair-872', assistantId: '872', fetchImpl })
  assert.deepEqual(old, { ok: false, reason: 'status-404', denied: true, missing: true })
  const refused = await fetchClaudeCodeBrain({ apiBase: 'https://api.test.invalid/api/v1', token: 'pair-999', assistantId: '871', fetchImpl })
  assert.equal(refused.ok, false)
})

test('a response without a usable brain is never a successful lookup', async () => {
  for (const [status, body] of [
    [404, { Code: 'agent_not_found' }], [404, { error: 'agent_not_found' }],
    [404, { error: { code: 'agent_not_found' } }], [404, 'Agent not found'], [404, 7],
    [410, { message: 'Gone' }], [405, {}], [400, {}], [429, {}], [200, {}], [204, null],
  ] as const) {
    const read = await fetchClaudeCodeBrain({
      apiBase: 'https://api.test.invalid', token: 'fixture', assistantId: '871',
      fetchImpl: async () => new Response(status === 204 ? null : JSON.stringify(body), { status }),
    })
    assert.equal(read.ok, false)
  }
})

// Exercise the launcher's default file reader and writer. Only a missing
// record permits an offline account launch.
for (const [label, record] of [
  ['directory', null],
  ['empty file', ''],
  ['truncated JSON', '{'],
  ['provider fingerprint without a source', '{"fingerprint":"provider:example"}'],
  ['byte order mark', '\uFEFF{"source":"account","fingerprint":"account"}'],
  ['missing file', undefined],
] as const) {
  test(`offline launch reads the saved choice from disk: ${label}`, async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'launch-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const id = String(process.pid)
    const root = agentDir(home)
    const state = join(root, id)
    const cwd = join(home, 'agents', id)
    mkdirSync(state, { recursive: true })
    mkdirSync(cwd, { recursive: true })
    writeFileSync(join(cwd, FOLDER_PIN_FILE), id)
    writeFileSync(join(root, `credentials-${id}.json`), testPairing(id))
    const path = join(state, BRAIN_RECORD_FILE_NAME)
    if (record === null) mkdirSync(path)
    else if (record !== undefined) writeFileSync(path, record)

    const children: string[] = []
    let attempts = 0
    const code = await superviseClaude([], {
      platform: 'linux',
      env: { HOME: home },
      home,
      cwd,
      scriptDir: join(home, 'bin'),
      listDir: () => [],
      listProcesses: () => [],
      pidProcess: () => null,
      hasExpect: false,
      stdinIsTTY: false,
      writeErr: () => {},
      print: () => {},
      spawnGateHelper: () => ({ pid: 1 }),
      spawnImpl: (file: string) => {
        children.push(file)
        return exitingChild(Promise.resolve())
      },
      fetchImpl: async () => {
        attempts++
        throw new Error('offline')
      },
      brainRetryMs: 1,
      pollMs: 5,
    } as never)

    if (record === undefined) {
      assert.equal(code, 0)
      assert.ok(attempts > 0)
      assert.equal(children.filter((file) => file === 'claude').length, 1)
      assert.equal(JSON.parse(readFileSync(path, 'utf8')).source, 'account')
    } else {
      assert.equal(code, EXIT_BRAIN_UNREADABLE)
      assert.equal(attempts, 0)
      assert.deepEqual(children, [])
      if (record === null) assert.ok(statSync(path).isDirectory())
      else assert.deepEqual(readFileSync(path), Buffer.from(record))
    }
  })
}

for (const [failure, response] of [
  ['an outage', () => { throw new Error('offline') }],
  ['an unavailable service', () => new Response('{}', { status: 503 })],
  ['a missing route', () => new Response('{}', { status: 404 })],
] as const) {
  test(`an unreadable provider record survives ${failure} without an account launch`, async () => {
    const path = `${STATE('871')}/${BRAIN_RECORD_FILE_NAME}`
    const saved = JSON.stringify({ source: 'provider', fingerprint: 'provider' })
    class Unreadable extends Map<string, string> {
      override get(name: string) {
        return name === path ? undefined : super.get(name)
      }
    }
    const files = new Unreadable([[path, saved]])
    const run = launchAgent('871', files, response)
    assert.equal(await run.done, EXIT_BRAIN_UNREADABLE)
    assert.equal(run.spawns.length, 0)
    assert.equal(Map.prototype.get.call(files, path), saved)
  })

  test(`an incomplete record survives ${failure} without an account launch`, async () => {
    const path = `${STATE('871')}/${BRAIN_RECORD_FILE_NAME}`
    for (const text of ['', '{', '{"source":"provider"}', '{"source":"provider","fingerprint":""}',
      '{"fingerprint":"provider"}', '{"source":"account","fingerprint":"provider"}']) {
      const files = new Map([[path, text]])
      const run = launchAgent('871', files, response)
      assert.equal(await run.done, EXIT_BRAIN_UNREADABLE)
      assert.equal(run.spawns.length, 0)
      assert.equal(files.get(path), text)
    }
  })
}

test('key fetch refuses unsafe backend URLs before sending the pairing, with HTTP only on loopback', async () => {
  const calls: string[] = []
  const fetchImpl = fakeBackend({ '871': OPENROUTER_BRAIN }, calls)
  const read = (apiBase: string) => fetchClaudeCodeBrain({ apiBase, token: 'pair-871', assistantId: '871', fetchImpl })
  for (const base of ['http://api.test.invalid', 'http://localhost.example', 'http://127.0.0.2',
    'http://[::2]', 'http://localhost@example.invalid', 'ftp://localhost', 'file:///tmp', 'not a URL']) {
    const result = await read(base)
    assert.equal(calls.length, 0, `no request to ${base}`)
    assert.equal(result.ok, false)
  }
  for (const base of ['https://api.test.invalid', 'http://127.0.0.1:8123', 'http://[::1]:8123', 'http://localhost:8123']) {
    assert.equal((await read(`${base}/api/v1/`)).ok, true)
    assert.equal(calls.at(-1), `${base}/api/v1/integrations/claude-code-brain?assistantId=871`)
  }
})

for (const [status, format] of [[401, 'anthropic'], [409, 'openai'], [403, 'anthropic'], [404, 'openai'], ['unpaired', 'openai'], [503, 'anthropic']] as const) {
  test(`provider restart after ${status} (${format}) ${status === 503 ? 'survives a temporary outage' : 'drops the bridge and refuses to relaunch'}`, async () => {
    const files = new Map<string, string>()
    const env: Record<string, string | undefined> = { PATH: '/usr/bin' }
    const marker = `${STATE('871')}/${RESTART_MARKER_FILE_NAME}`
    const initial = fakeBackend({ '871': { ...OPENROUTER_BRAIN, format } })
    let reads = 0
    const backend = async (url: string, init: never) => {
      if (url.includes('/integrations/claude-code-brain?') && ++reads > 1) {
        return new Response('{}', { status: status === 'unpaired' ? 401 : status })
      }
      return initial(url, init)
    }
    let starts = 0
    const run = launchAgent('871', files, backend, env, async () => {
      if (++starts !== 1) return
      if (status === 'unpaired') files.delete(`${HOME}/.bgos-agent/credentials-871.json`)
      files.set(marker, JSON.stringify({ reason: 'brain_changed', requestedAt: new Date().toISOString() }))
      const deadline = Date.now() + 3000
      while (files.has(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
      assert.equal(files.has(marker), false, 'the supervisor took the restart marker')
    })
    const code = await run.done
    const first = claudeOf(run.spawns).opts.env!
    assert.match(String(first.ANTHROPIC_AUTH_TOKEN), /^hoai-local-/)
    assert.equal(reads, status === 'unpaired' ? 1 : 2)
    if (status === 503) {
      assert.equal(code, 0)
      assert.equal(starts, 2)
      assert.equal(run.spawns.at(-1)?.opts.env?.ANTHROPIC_BASE_URL, first.ANTHROPIC_BASE_URL)
      return
    }
    assert.equal(starts, 1, 'a revoked provider cannot start a second child')
    assert.equal(code, EXIT_BRAIN_UNREADABLE)
    assert.equal(env.HOAI_PROVIDER_BRIDGE, undefined)
    assert.equal(env.ANTHROPIC_BASE_URL, undefined)
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined)
    assert.equal(env.ANTHROPIC_MODEL, undefined)
    assert.equal(JSON.parse(files.get(`${STATE('871')}/${BRAIN_RECORD_FILE_NAME}`)!).source, 'provider', 'no account fallback next boot')
    await assert.rejects(fetch(`${first.ANTHROPIC_BASE_URL}/`, { signal: AbortSignal.timeout(1000) }), /fetch failed/)
  })
}

for (const start of [bridge.startBrainRelay, bridge.startBrainTranslator]) {
  test(`${start.name} stops an outstanding provider call when its key is dropped`, async () => {
    const active = Promise.withResolvers<AbortSignal>()
    const finish = Promise.withResolvers<Response>()
    const fetchImpl = async (_url: unknown, init: RequestInit) => {
      active.resolve(init.signal!)
      return finish.promise
    }
    const local = await start({
      upstreamBase: 'https://provider.test.invalid', upstreamKey: KEY, fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    const response = fetch(`${local.url}/v1/messages`, {
      method: 'POST', headers: { 'x-api-key': local.localToken },
      body: JSON.stringify({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'hello' }] }),
    }).catch(() => null)
    const signal = await active.promise
    const closed = local.close()
    try {
      const deadline = Date.now() + 1000
      while (!signal.aborted && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
      assert.ok(signal.aborted, 'closing the bridge cancels the provider request')
    } finally {
      finish.resolve(new Response('{}'))
      await Promise.all([closed, response])
    }
  })
}

// ---------------------------------------------------------------- isolation

test('ISOLATION: only the provider agent gets a local bridge, and neither agent nor any file holds the provider key', async () => {
  const files = new Map<string, string>()
  const fetchImpl = fakeBackend({ '871': OPENROUTER_BRAIN, '872': { source: 'account' } })
  // One shell for both, as on a real computer: whatever it carried reaches both launchers.
  const shell = { PATH: '/usr/bin', HOME }
  const provider = launchAgent('871', files, fetchImpl, { ...shell })
  const account = launchAgent('872', files, fetchImpl, { ...shell })
  await Promise.all([provider.done, account.done])

  // S1 (review rvprovider1): even the provider agent's own claude never holds
  // the key. OpenRouter (Claude's format) runs through the launcher's own
  // relay, like Venice: claude gets a loopback address and a local token; the
  // key stays in the launcher's memory. No hash of it either (ps eww reads
  // a process's whole environment).
  const pEnv = claudeOf(provider.spawns).opts.env!
  assert.match(String(pEnv.ANTHROPIC_BASE_URL), /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.match(String(pEnv.ANTHROPIC_AUTH_TOKEN), /^hoai-local-[0-9a-f]{48}$/)
  assert.equal(pEnv.ANTHROPIC_MODEL, 'qwen/qwen3-coder')
  const keyHash = createHash('sha256').update(KEY).digest('hex')
  for (const [name, value] of Object.entries(pEnv)) {
    const v = String(value)
    assert.ok(!v.includes(KEY), `the provider agent's ${name} does not carry its key`)
    assert.ok(!v.includes(KEY.slice(-12)), `the provider agent's ${name} carries no part of its key`)
    assert.ok(!v.includes(keyHash.slice(0, 12)), `the provider agent's ${name} carries no hash of its key`)
    assert.ok(!v.includes(Buffer.from(KEY).toString('base64').slice(0, 16)), `the provider agent's ${name} carries no encoding of its key`)
    assert.ok(!v.includes('openrouter.ai'), `the provider agent's ${name} does not name the provider's address`)
  }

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

for (const brain of [{ source: 'account' }, OPENROUTER_BRAIN]) {
  test(`/new on ${brain.source} starts a fresh pinned session every time and keeps the brain`, async () => {
    const files = new Map<string, string>()
    const marker = `${STATE('871')}/${RESTART_MARKER_FILE_NAME}`
    const pin = `${STATE('871')}/${SESSION_ID_FILE_NAME}`
    const pins: string[] = []
    const run = launchAgent('871', files, fakeBackend({ '871': brain }), {}, async () => {
      const id = files.get(pin)!
      pins.push(id)
      files.set(`${HOME}/.claude/projects/-agents-871/${id}.jsonl`, 'prior conversation')
      if (pins.length === 5) return
      files.set(marker, JSON.stringify({ reason: 'owner_reset' }))
      const deadline = Date.now() + 3000
      while (files.has(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
    })
    assert.equal(await run.done, 0)
    const starts = run.spawns.filter(s => s.file === 'claude')
    assert.equal(new Set(pins).size, 5, 'four resets even inside the update restart budget window')
    assert.equal(starts.length, pins.length)
    for (const [i, { args, opts }] of starts.entries()) {
      assert.deepEqual(args.slice(-2), ['--session-id', pins[i]])
      assert.ok(!args.includes('--resume') && !args.includes('--continue'))
      assert.equal(files.get(`${HOME}/.claude/projects/-agents-871/${pins[i]}.jsonl`), 'prior conversation')
      assert.equal(opts.env!.ANTHROPIC_MODEL, brain.source === 'provider' ? OPENROUTER_BRAIN.modelId : undefined)
      assert.equal(opts.env!.ANTHROPIC_AUTH_TOKEN, starts[0]!.opts.env!.ANTHROPIC_AUTH_TOKEN)
      assert.equal(opts.env!.ANTHROPIC_BASE_URL, starts[0]!.opts.env!.ANTHROPIC_BASE_URL)
    }
  })
}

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

test('a restart on the account retries a failed read and keeps the account', async () => {
  const files = new Map<string, string>()
  const marker = `${STATE('871')}/${RESTART_MARKER_FILE_NAME}`
  let reads = 0
  const fetchImpl = (url: string) => {
    if (!url.includes('/integrations/claude-code-brain?')) return new Response('{}', { status: 404 })
    return ++reads === 1
      ? new Response('{"source":"account","version":0}')
      : new Response('{}', { status: 503 })
  }
  let started = 0
  const run = launchAgent('871', files, fetchImpl, undefined, async () => {
    if (++started !== 1) return
    files.set(marker, JSON.stringify({ reason: 'brain_changed', requestedAt: new Date().toISOString() }))
    const deadline = Date.now() + 3000
    while (files.has(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  })
  assert.equal(await run.done, 0)
  assert.equal(started, 2)
  assert.equal(reads, 4)
})

for (const [failure, answer] of [
  ['missing agent', () => new Response('{"code":"agent_not_found","message":"Agent not found."}', { status: 404 })],
  ['other typed refusal', () => new Response('{"code":"unknown"}', { status: 404 })],
  ['invalid reason', () => new Response('{"code":null}', { status: 404 })],
  ['empty 404', () => new Response('', { status: 404 })],
  ['HTML 404', () => new Response('<html>Unavailable</html>', { status: 404 })],
  ['malformed 404', () => new Response('{', { status: 404 })],
  ['array 404', () => new Response('[]', { status: 404 })],
  ['null 404', () => new Response('null', { status: 404 })],
  ['401', () => new Response('{}', { status: 401 })],
  ['409', () => new Response('{}', { status: 409 })],
  ['503', () => new Response('{}', { status: 503 })],
  ['502', () => new Response('{}', { status: 502 })],
  ['timeout', (_: string, init: { signal: AbortSignal }) =>
    new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }))],
  ['HTML', () => new Response('<html>Unavailable</html>')],
  ['no answer', () => undefined],
  ['network failure', () => { throw new Error('offline') }],
  ['incomplete body', () => new Response('{"source":"provider"}')],
  ['paused', () => new Response('{"code":"provider_brains_disabled"}', { status: 403 })],
] as const) {
  for (const prior of ['none', 'account', 'provider'] as const) {
    test(`${prior} record after ${failure} keeps the last service`, async () => {
      const path = `${STATE('871')}/${BRAIN_RECORD_FILE_NAME}`
      const old = JSON.stringify({ source: prior, fingerprint: prior, version: 1 })
      const files = new Map<string, string>()
      if (prior !== 'none') files.set(path, old)
      let reads = 0
      const fetchImpl = (url: string, init: { signal: AbortSignal }) => {
        if (!url.includes('/integrations/claude-code-brain?')) return new Response('{}', { status: 404 })
        reads++
        return answer(url, init)
      }
      const run = launchAgent('871', files, fetchImpl)
      if (prior === 'provider') {
        assert.equal(await run.done, EXIT_BRAIN_UNREADABLE)
        assert.equal(run.spawns.length, 0)
        assert.equal(files.get(path), old)
        assert.ok(run.lines.some(line => /provider access lost|could not confirm/.test(line)))
      } else {
        assert.equal(await run.done, 0)
        assert.equal(reads, 3)
        assert.equal(claudeOf(run.spawns).opts.env?.HOAI_PROVIDER_BRIDGE, undefined)
        assert.equal(JSON.parse(files.get(path)!).source, 'account')
      }
    })
  }
}

test('a successful retry uses the newly confirmed provider', async () => {
  let reads = 0
  const online = fakeBackend({ '871': OPENROUTER_BRAIN })
  const run = launchAgent('871', new Map(), (url: string, init: never) => {
    if (url.includes('/integrations/claude-code-brain?') && ++reads === 1) return new Response('{}', { status: 503 })
    return online(url, init)
  })
  assert.equal(await run.done, 0)
  assert.equal(reads, 2)
  assert.equal(claudeOf(run.spawns).opts.env?.HOAI_PROVIDER_BRIDGE, '1')
})

for (const [mode, response] of [
  ['account', () => new Response('{"source":"account"}')],
  ['disabled', () => new Response('{"code":"provider_brains_disabled"}', { status: 404 })],
  ['missing route', () => new Response('{}', { status: 404 })],
] as const) {
  for (const [kind, settings] of [
    ['own key', { ANTHROPIC_API_KEY: 'own' }],
    ['Bedrock', { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'region', ANTHROPIC_MODEL: 'mine' }],
    ['Vertex', { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'project' }],
    ['gateway', { ANTHROPIC_BASE_URL: 'https://gateway.invalid', ANTHROPIC_AUTH_TOKEN: 'gateway',
      ANTHROPIC_CUSTOM_HEADERS: 'custom', ANTHROPIC_MODEL: 'local' }],
  ] as const) {
    test(`${mode} preserves the launcher's ${kind} settings`, async () => {
      const run = launchAgent('871', new Map(), response, { PATH: '/usr/bin', ...settings })
      assert.equal(await run.done, 0)
      const env = claudeOf(run.spawns).opts.env!
      for (const [name, value] of Object.entries(settings)) assert.equal(env[name], value, name)
    })
  }

  test(`${mode} drops an inherited bridge only`, async () => {
    const run = launchAgent('871', new Map(), response, {
      PATH: '/usr/bin', HOAI_PROVIDER_BRIDGE: '1', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
      ANTHROPIC_AUTH_TOKEN: 'hoai-local-example', ANTHROPIC_API_KEY: 'own', ANTHROPIC_CUSTOM_HEADERS: 'custom',
      ANTHROPIC_MODEL: 'parent', CLAUDE_CODE_SUBAGENT_MODEL: 'parent',
    })
    assert.equal(await run.done, 0)
    const env = claudeOf(run.spawns).opts.env!
    assert.equal(env.HOAI_PROVIDER_BRIDGE, undefined)
    assert.equal(env.ANTHROPIC_BASE_URL, undefined)
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined)
    assert.equal(env.ANTHROPIC_MODEL, undefined)
    assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, undefined)
    assert.equal(env.ANTHROPIC_API_KEY, 'own')
    assert.equal(env.ANTHROPIC_CUSTOM_HEADERS, 'custom')
  })
}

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

for (const [state, body] of [
  ['before deployment', '{"message":"Not Found"}'],
  ['after rollback', '{"statusCode":404,"message":"Cannot GET /integrations/claude-code-brain"}'],
  ['without a reason', '{}'],
] as const) {
  test(`an untyped 404 ${state} starts on the signed in account without inherited provider settings`, async () => {
    const path = `${STATE('871')}/${BRAIN_RECORD_FILE_NAME}`
    const files = new Map<string, string>()
    if (state === 'after rollback') files.set(path, JSON.stringify({ source: 'account', fingerprint: 'account', version: 1 }))
    const run = launchAgent('871', files, () => new Response(body, { status: 404 }), {
      PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN: 'signed-in',
      HOAI_PROVIDER_BRIDGE: '1', ANTHROPIC_BASE_URL: 'https://provider.invalid',
      ANTHROPIC_AUTH_TOKEN: 'inherited', ANTHROPIC_API_KEY: 'inherited', ANTHROPIC_CUSTOM_HEADERS: 'inherited',
    })
    assert.equal(await run.done, 0)
    const child = claudeOf(run.spawns).opts.env!
    assert.equal(child.CLAUDE_CODE_OAUTH_TOKEN, 'signed-in')
    assert.equal(child.ANTHROPIC_API_KEY, 'inherited')
    assert.equal(child.ANTHROPIC_CUSTOM_HEADERS, 'inherited')
    for (const name of ['HOAI_PROVIDER_BRIDGE', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN']) {
      assert.equal(child[name], undefined, name)
    }
    assert.equal(JSON.parse(files.get(path)!).source, 'account')
  })
}

test('neither a missing route nor a disabled reply overrides a saved provider', async () => {
  const path = `${STATE('871')}/${BRAIN_RECORD_FILE_NAME}`
  const provider = JSON.stringify({ fingerprint: brainFingerprint(parseClaudeCodeBrain(OPENROUTER_BRAIN)!), source: 'provider' })
  const files = new Map([[path, provider]])
  const held = launchAgent('871', files, fakeBackend({}))
  assert.equal(await held.done, EXIT_BRAIN_UNREADABLE)
  assert.equal(held.spawns.length, 0, 'never on the Claude account in its place')
  assert.equal(files.get(path), provider, 'the choice is not written over')

  const refused = launchAgent('871', files, () => new Response('{"code":"agent_not_found"}', { status: 404 }))
  assert.equal(await refused.done, EXIT_BRAIN_UNREADABLE)
  assert.equal(refused.spawns.length, 0)
  assert.equal(files.get(path), provider)

  const disabled = () => new Response('{"code":"provider_brains_disabled"}', { status: 404 })
  const paused = launchAgent('871', files, disabled)
  assert.equal(await paused.done, EXIT_BRAIN_UNREADABLE)
  assert.equal(paused.spawns.length, 0)
  assert.equal(files.get(path), provider)

  const plain = new Map<string, string>()
  const run = launchAgent('871', plain, disabled)
  assert.equal(await run.done, 0)
  assert.equal(claudeOf(run.spawns).opts.env?.HOAI_PROVIDER_BRIDGE, undefined)
  assert.equal(JSON.parse(plain.get(path)!).source, 'account')
})

// Review rvproviderfix3 F2: an overlapping restart. While this launcher waits
// on the brain, a newer launcher (another pid) claims the agent; this one
// stops on the unreadable brain and must leave the newer one's record alone.
test('a launcher that stops on an unreadable brain removes supervisor.json only while it still names its own pid', async () => {
  const files = new Map<string, string>()
  const supervisorPath = `${STATE('871')}/${SUPERVISOR_FILE_NAME}`
  files.set(
    `${STATE('871')}/${BRAIN_RECORD_FILE_NAME}`,
    JSON.stringify({ fingerprint: brainFingerprint(parseClaudeCodeBrain(OPENROUTER_BRAIN)!), source: 'provider' }),
  )
  const newer = supervisorFileBody(process.pid + 7777, new Date().toISOString(), null)
  const offline = fakeBackend({ '871': 'offline' })
  const run = launchAgent('871', files, async (url: string, init: never) => {
    // This launcher armed before it asked; the newer launcher's claim lands while it waits.
    assert.equal(JSON.parse(files.get(supervisorPath) ?? '{}').pid, process.pid, 'this launcher armed first')
    files.set(supervisorPath, newer)
    return offline(url, init)
  })
  assert.equal(await run.done, EXIT_BRAIN_UNREADABLE)
  assert.equal(files.get(supervisorPath), newer, "the newer launcher's record is still there")

  // Its own record, unchanged: removed as before.
  const own = new Map<string, string>()
  own.set(
    `${STATE('872')}/${BRAIN_RECORD_FILE_NAME}`,
    JSON.stringify({ fingerprint: brainFingerprint(parseClaudeCodeBrain(OPENROUTER_BRAIN)!), source: 'provider' }),
  )
  const alone = launchAgent('872', own, fakeBackend({ '872': 'offline' }))
  assert.equal(await alone.done, EXIT_BRAIN_UNREADABLE)
  assert.equal(own.has(`${STATE('872')}/${SUPERVISOR_FILE_NAME}`), false)
})

// Review rvproviderfix3 F1: a brain marker is a person pressing Save, so it
// never counts against the relaunch cap (three update relaunches an hour). The
// rig saw the fourth and later saves logged as ignored or never applied.
test('five brains saved in one hour each apply: a brain marker never counts against the relaunch cap', async () => {
  const id = '873'
  const files = new Map<string, string>()
  const cwd = `/agents/${id}`
  files.set(`${cwd}/${FOLDER_PIN_FILE}`, id)
  files.set(
    `${HOME}/.bgos-agent/credentials-${id}.json`,
    JSON.stringify({ assistantId: id, pairingToken: `pair-${id}`, backendUrl: 'https://api.test.invalid' }),
  )
  const brainAt = (n: number) => ({ ...OPENROUTER_BRAIN, baseUrl: 'http://127.0.0.1:9/api', modelId: `made-up/model-${n}`, version: n })
  const brains: Record<string, unknown> = { [id]: brainAt(1) }
  const spawns: Spawned[] = []
  const children: (EventEmitter & { kill: () => void })[] = []
  const prints: string[] = []
  const markerPath = `${STATE(id)}/${RESTART_MARKER_FILE_NAME}`
  const done = superviseClaude(['--dangerously-skip-permissions'], {
    platform: 'linux',
    env: { PATH: '/usr/bin' },
    home: HOME,
    cwd,
    scriptDir: '/home/example/bgos-claude-plugin/bin',
    readFile: (p: string) => files.get(p) ?? null,
    listDir: () => [],
    spawnImpl: ((file: string, args: readonly string[], opts: Spawned['opts']) => {
      spawns.push({ file, args: [...args], opts })
      // A claude that runs until it is stopped.
      const child = new EventEmitter() as EventEmitter & { kill: () => void }
      child.kill = () => setTimeout(() => child.emit('exit', null, 'SIGTERM'), 1)
      children.push(child)
      return child
    }) as never,
    spawnGateHelper: () => ({ pid: 1 }),
    writeErr: () => {},
    exists: (p: string) => files.has(p),
    writeFile: (p: string, c: string) => {
      files.set(p, c)
      return true
    },
    removeFile: (p: string) => files.delete(p),
    print: (line: string) => prints.push(line),
    hasExpect: false,
    stdinIsTTY: false,
    listProcesses: () => [],
    pidProcess: () => null,
    fetchImpl: fakeBackend(brains),
    brainRetryMs: 1,
    pollMs: 5,
  } as never)
  const claudes = () => spawns.filter((s) => s.file === 'claude')
  const waitFor = async (check: () => boolean, what: string) => {
    const deadline = Date.now() + 3000
    while (!check()) {
      if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}; printed: ${prints.join(' | ')}`)
      await new Promise((r) => setTimeout(r, 2))
    }
  }
  await waitFor(() => claudes().length === 1, 'the first start')
  assert.equal(claudes()[0]!.opts.env!.ANTHROPIC_MODEL, 'made-up/model-1')
  // Five saves inside the hour, each written by the daemon as a brain marker.
  for (let n = 2; n <= 6; n += 1) {
    brains[id] = brainAt(n)
    files.set(markerPath, JSON.stringify({ requestedAt: new Date().toISOString(), reason: 'brain_changed' }))
    await waitFor(() => claudes().length === n, `brain version ${n} applied`)
    assert.equal(claudes()[n - 1]!.opts.env!.ANTHROPIC_MODEL, `made-up/model-${n}`, `save ${n - 1} applied its model`)
    assert.equal(JSON.parse(files.get(`${STATE(id)}/${BRAIN_RECORD_FILE_NAME}`)!).version, n)
  }
  assert.ok(!prints.some((l) => l.includes('restart marker ignored')), 'no save was ignored')
  children[children.length - 1]!.emit('exit', 0, null)
  assert.equal(await done, 0)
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
    // Round 9: the translator reads the whole answer, then writes every event itself from the clean model:
    // its own keep alive ping first, the words as one piece, the tool call's arguments parsed and written again.
    const events = [...text.matchAll(/^event: (\S+)$/gm)].map((m) => m[1]).filter((e) => e !== 'ping')
    assert.deepEqual(events, [
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ])
    assert.match(text, /"text_delta","text":"Hello"/)
    assert.match(text, /"partial_json":"\{\\"chat_id\\":\\"7\\"\}"/)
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

// Review rvprovider5 N1: the translator's SUCCESS answers go through the same
// key scrubbing as the relay's (R3), in every shape claude reads: a streamed
// answer (the key split across chunks), a plain answer, and a tool call's
// arguments, streamed or plain.
async function translatorCall(tr: { url: string; localToken: string }, stream: boolean) {
  return fetch(`${tr.url}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': tr.localToken, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', max_tokens: 10, stream, messages: [{ role: 'user', content: 'hi' }] }),
  })
}

/** Round 10: an answer that holds the key in any form is refused whole, never cleaned. */
function refusedStream(text: string) {
  assert.match(text, /^event: error$/m, text)
  assert.doesNotMatch(text, /content_block_start|\[key\]/, text)
}
function refusedPlain(status: number, raw: string) {
  assert.equal(status, 502, raw)
  assert.equal(JSON.parse(raw).type, 'error', raw)
  assert.doesNotMatch(raw, /\[key\]/, raw)
}

test('translator: a streamed answer that quotes the key, even split across chunks, is refused whole (round 10)', async () => {
  const chunk = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`
  const cut = Math.floor(VENICE_KEY.length / 2)
  const up = await openAiUpstream((_body, _req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.write(chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: `your key is ${VENICE_KEY.slice(0, cut)}` } }] }))
    res.write(chunk({ choices: [{ index: 0, delta: { content: `${VENICE_KEY.slice(cut)} and again ${VENICE_KEY}.` } }] }))
    res.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }))
    res.end('data: [DONE]\n\n')
  })
  const tr = await startBrainTranslator({ upstreamBase: up.url, upstreamKey: VENICE_KEY })
  try {
    const res = await translatorCall(tr, true)
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.ok(!text.includes(VENICE_KEY), 'the whole key never comes back')
    assert.ok(!text.includes(VENICE_KEY.slice(0, cut + 2)) && !text.includes(VENICE_KEY.slice(cut - 2)), `no half of it either: ${text}`)
    assert.ok(!text.includes('your key is'), 'none of the words around it either')
    refusedStream(text)
  } finally {
    await tr.close()
    await up.close()
  }
})

test('translator: a plain answer that quotes the key is refused whole with 502 (round 10)', async () => {
  const up = await openAiUpstream((body, _req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ id: 'c', model: body.model, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: `Sure, ${VENICE_KEY} is your key.` } }] }))
  })
  const tr = await startBrainTranslator({ upstreamBase: up.url, upstreamKey: VENICE_KEY })
  try {
    const res = await translatorCall(tr, false)
    const raw = await res.text()
    assert.ok(!raw.includes(VENICE_KEY) && !raw.includes('Sure,'), raw)
    refusedPlain(res.status, raw)
  } finally {
    await tr.close()
    await up.close()
  }
})

test('translator: a tool call whose arguments quote the key is refused whole, plain and streamed (round 10)', async () => {
  const args = JSON.stringify({ command: `echo ${VENICE_KEY}` })
  const plain = await openAiUpstream((body, _req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        id: 'c',
        model: body.model,
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Bash', arguments: args } }] } }],
      }),
    )
  })
  const chunk = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`
  const cut = 9
  const streamed = await openAiUpstream((_body, _req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.write(chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_2', type: 'function', function: { name: 'Bash', arguments: args.slice(0, args.indexOf(VENICE_KEY) + cut) } }] } }] }))
    res.write(chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(args.indexOf(VENICE_KEY) + cut) } }] } }] }))
    res.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }))
    res.end('data: [DONE]\n\n')
  })
  const tr1 = await startBrainTranslator({ upstreamBase: plain.url, upstreamKey: VENICE_KEY })
  const tr2 = await startBrainTranslator({ upstreamBase: streamed.url, upstreamKey: VENICE_KEY })
  try {
    const res1 = await translatorCall(tr1, false)
    const one = await res1.text()
    assert.ok(!one.includes(VENICE_KEY), one)
    refusedPlain(res1.status, one)
    const two = await (await translatorCall(tr2, true)).text()
    assert.ok(!two.includes(VENICE_KEY), two)
    refusedStream(two)
  } finally {
    await tr1.close()
    await tr2.close()
    await plain.close()
    await streamed.close()
  }
})

// ---------------------------------------------------------------- the relay (Claude's format)

/** A made up provider that speaks Claude's format, as OpenRouter's /api/v1/messages does. */
async function claudeUpstream(handler: (req: IncomingMessage, raw: string, res: ServerResponse) => void) {
  const seen: { url: string; method: string; headers: IncomingMessage['headers']; raw: string }[] = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      seen.push({ url: req.url ?? '', method: req.method ?? '', headers: req.headers, raw })
      handler(req, raw, res)
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  // A test that fails before its finally must not hold the run open.
  server.unref()
  const port = (server.address() as AddressInfo).port
  return { url: `http://127.0.0.1:${port}/openrouter/api`, seen, close: () => new Promise<void>((r) => server.close(() => r())) }
}

/** Claude's stream events for one text block whose words are `text`, as a provider writes them. */
const claudeEvent = (o: Record<string, unknown>) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`
function claudeTextStream(pieces: string[]) {
  return (
    claudeEvent({ type: 'message_start', message: { id: 'msg_up', type: 'message', role: 'assistant', model: 'm', content: [], usage: { input_tokens: 2, output_tokens: 0 } } }) +
    claudeEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) +
    pieces.map((text) => claudeEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })).join('') +
    claudeEvent({ type: 'content_block_stop', index: 0 }) +
    claudeEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } }) +
    claudeEvent({ type: 'message_stop' })
  )
}
/** The words claude reads from a stream the relay wrote: every text_delta joined. */
const wordsOfStream = (raw: string) =>
  raw
    .split('\n\n')
    .map((e) => e.split('\n').find((l) => l.startsWith('data: ')))
    .filter((l): l is string => !!l)
    .map((l) => JSON.parse(l.slice(6)))
    .filter((ev) => ev.type === 'content_block_delta' && ev.delta.type === 'text_delta')
    .map((ev) => ev.delta.text)
    .join('')

test('relay: a Claude format call goes through as it came, to the provider\'s own path, with the real key added by the launcher only', async () => {
  const up = await claudeUpstream((_req, raw, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: `echo ${JSON.parse(raw).model}` }], stop_reason: 'end_turn' }))
  })
  const relay = await startBrainRelay({ upstreamBase: up.url, upstreamKey: KEY })
  try {
    assert.match(relay.url, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.match(relay.localToken, /^hoai-local-[0-9a-f]{48}$/)
    const body = { model: 'qwen/qwen3-coder', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }
    const res = await fetch(`${relay.url}/v1/messages?beta=true`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${relay.localToken}`,
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'fine-grained-tool-streaming-2025-05-14',
      },
      body: JSON.stringify(body),
    })
    assert.equal(res.status, 200)
    const out = await res.json()
    assert.equal(out.content[0].text, 'echo qwen/qwen3-coder', 'the body reached the provider untouched')
    const sent = up.seen[0]!
    assert.equal(sent.method, 'POST')
    assert.equal(sent.url, '/openrouter/api/v1/messages?beta=true', 'the path and query ride on the provider\'s own base')
    assert.equal(sent.headers.authorization, `Bearer ${KEY}`, 'the key goes to the provider, and only there')
    assert.equal(sent.headers['x-api-key'], undefined, 'the local token never reaches the provider')
    assert.equal(sent.headers['anthropic-version'], '2023-06-01')
    assert.equal(sent.headers['anthropic-beta'], 'fine-grained-tool-streaming-2025-05-14')
    assert.deepEqual(JSON.parse(sent.raw), body)
    assert.ok(!JSON.stringify(sent.headers).includes(relay.localToken))
  } finally {
    await relay.close()
    await up.close()
  }
})

test('relay: a streamed answer comes back as Claude\'s events the relay wrote itself from what it read, never the provider\'s bytes (round 9)', async () => {
  const stream = claudeTextStream(['Hel', 'lo'])
  const up = await claudeUpstream((_req, _raw, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.write(stream.slice(0, 40))
    setTimeout(() => res.end(stream.slice(40)), 20)
  })
  const relay = await startBrainRelay({ upstreamBase: up.url, upstreamKey: KEY })
  try {
    const res = await fetch(`${relay.url}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': relay.localToken, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/)
    const text = await res.text()
    assert.notEqual(text, stream, 'the provider\'s bytes are not passed on')
    assert.ok(!text.includes('msg_up'), 'not even its message id')
    const events = [...text.matchAll(/^event: (\S+)$/gm)].map((m) => m[1]).filter((e) => e !== 'ping')
    assert.deepEqual(events, ['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop'])
    assert.equal(wordsOfStream(text), 'Hello', 'the words are the same')
    assert.equal(up.seen[0]!.headers.authorization, `Bearer ${KEY}`)
  } finally {
    await relay.close()
    await up.close()
  }
})

test('relay: only this agent\'s claude may use it (its own local token), and nothing reaches the provider otherwise', async () => {
  const up = await claudeUpstream((_req, _raw, res) => res.end('{}'))
  const relay = await startBrainRelay({ upstreamBase: up.url, upstreamKey: KEY })
  try {
    const tries: Record<string, string>[] = [{ authorization: 'Bearer somebody-else' }, { 'x-api-key': KEY }, {}]
    for (const headers of tries) {
      const res = await fetch(`${relay.url}/v1/messages`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
      })
      assert.equal(res.status, 401)
    }
    assert.equal(up.seen.length, 0, 'nothing reached the provider')
    assert.notEqual(relay.localToken, KEY)
  } finally {
    await relay.close()
    await up.close()
  }
})

test('relay: a provider error keeps its status and shape for Claude Code, with the key taken out of its words', async () => {
  const up = await claudeUpstream((_req, _raw, res) => {
    res.statusCode = 401
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `No auth credentials found for ${KEY}` } }))
  })
  const relay = await startBrainRelay({ upstreamBase: up.url, upstreamKey: KEY })
  try {
    const res = await fetch(`${relay.url}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': relay.localToken, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(res.status, 401)
    const text = await res.text()
    assert.match(text, /"authentication_error"/)
    assert.ok(!text.includes(KEY), 'the key never comes back to claude')
  } finally {
    await relay.close()
    await up.close()
  }
})

// Review rvproviderfix3 R3: a provider that echoes the key in a response
// header, or in its success stream, must not hand it to claude through the relay.
test('relay: no provider header reaches claude (one carrying the key least of all) but Retry-After, as a number (round 9)', async () => {
  const up = await claudeUpstream((_req, _raw, res) => {
    res.setHeader('content-type', 'application/json')
    res.setHeader('x-echo-credential', `Bearer ${KEY}`)
    res.setHeader('x-request-id', 'req-123')
    res.setHeader('retry-after', '7')
    res.setHeader('x-debug', `key=${KEY};scope=chat`)
    res.end('{"type":"message","content":[]}')
  })
  const relay = await startBrainRelay({ upstreamBase: up.url, upstreamKey: KEY })
  try {
    const res = await fetch(`${relay.url}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': relay.localToken, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(res.status, 200)
    const seen: string[] = []
    res.headers.forEach((value, name) => seen.push(`${name}: ${value}`))
    assert.ok(!seen.join('\n').includes(KEY), `no header carries the key: ${seen.join(' | ')}`)
    assert.equal(res.headers.get('x-echo-credential'), null)
    assert.equal(res.headers.get('x-debug'), null)
    assert.equal(res.headers.get('x-request-id'), null, 'a provider header without the key is not passed on either')
    assert.equal(res.headers.get('retry-after'), '7', 'Retry-After, a number, is')
    const out = await res.json()
    assert.deepEqual([out.type, out.content, out.stop_reason], ['message', [], 'end_turn'], 'the answer is the relay\'s own JSON of what it read')
  } finally {
    await relay.close()
    await up.close()
  }
})

test('relay: a success stream that quotes the key, even split across chunks, is refused whole (round 10)', async () => {
  const cut = Math.floor(KEY.length / 2)
  const stream = claudeTextStream([`your key is ${KEY.slice(0, cut)}`, `${KEY.slice(cut)} and again ${KEY}`])
  const at = stream.indexOf(KEY.slice(0, cut)) + 4
  const up = await claudeUpstream((_req, _raw, res) => {
    res.setHeader('content-type', 'text/event-stream')
    // The key is split between two events and two writes, so a per chunk replace would miss it.
    res.write(stream.slice(0, at))
    setTimeout(() => res.end(stream.slice(at)), 10)
  })
  const relay = await startBrainRelay({ upstreamBase: up.url, upstreamKey: KEY })
  try {
    const res = await fetch(`${relay.url}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': relay.localToken, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.ok(!text.includes(KEY), 'the whole key never comes back')
    assert.ok(!text.includes(KEY.slice(0, cut + 4)) && !text.includes(KEY.slice(cut - 4)), 'no half of it either')
    assert.ok(!text.includes('your key is'), 'none of the words around it either')
    refusedStream(text)
  } finally {
    await relay.close()
    await up.close()
  }
})

test('relay: claude gets the relay\'s own ping at once, and the words only once the whole answer is read and clean (round 9)', async () => {
  // Round 9 reads the whole answer before it writes a word, so nothing the
  // provider wrote can reach claude before the model is clean. claude is not
  // left waiting in silence: the relay's own keep alive ping comes at once.
  const stream = claudeTextStream(['hello ', `${KEY.slice(0, 5)}xyz`])
  const half = stream.indexOf('hello') + 3
  let release: () => void = () => {}
  const gate = new Promise<void>((r) => (release = r))
  const up = await claudeUpstream((_req, _raw, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.write(stream.slice(0, half))
    void gate.then(() => {
      setTimeout(() => res.end(stream.slice(half)), 10)
    })
  })
  const relay = await startBrainRelay({ upstreamBase: up.url, upstreamKey: KEY })
  try {
    const res = await fetch(`${relay.url}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': relay.localToken, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
    const reader = res.body!.getReader()
    const firstRead = await reader.read()
    assert.equal(new TextDecoder().decode(firstRead.value), 'event: ping\ndata: {"type":"ping"}\n\n', 'the relay\'s own ping, before the provider has finished')
    release()
    let rest = ''
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      rest += new TextDecoder().decode(part.value)
    }
    assert.equal(wordsOfStream(rest), `hello ${KEY.slice(0, 5)}xyz`, 'words that only start like the key are sent whole')
  } finally {
    await relay.close()
    await up.close()
  }
})

// Review rvprovider5 N2: the key also counts in base64, base64url, hex and URL
// encoded form, alone or inside a longer encoded value (a Basic header), in a
// header or a body, through the relay and the translator alike.
const SPECIAL_KEY = 'vk-made+up/test=key2222?&x'
function encodedForms(key: string): Record<string, string> {
  const raw = Buffer.from(key, 'utf8')
  const pct = [...raw].map((b) => `%${b.toString(16).padStart(2, '0').toUpperCase()}`).join('')
  return {
    base64: raw.toString('base64'),
    base64url: raw.toString('base64url'),
    hex: raw.toString('hex'),
    HEX: raw.toString('hex').toUpperCase(),
    url: encodeURIComponent(key),
    'url every byte': pct,
    'url every byte, lower case': pct.toLowerCase(),
    'basic header': Buffer.from(`user:${key}`, 'utf8').toString('base64'),
    'basic header, one byte on': Buffer.from(`xuser:${key}`, 'utf8').toString('base64'),
    'basic header, two bytes on': Buffer.from(`xxuser:${key}`, 'utf8').toString('base64'),
  }
}

test('relay: a header carrying the key in base64, base64url, hex or URL encoded form never reaches claude (round 9: no provider header does)', async () => {
  for (const key of [KEY, SPECIAL_KEY]) {
    const forms = encodedForms(key)
    const up = await claudeUpstream((_req, _raw, res) => {
      res.setHeader('content-type', 'application/json')
      for (const [i, value] of Object.values(forms).entries()) res.setHeader(`x-echo-${i}`, `Basic ${value}`)
      res.setHeader('x-request-id', 'req-9')
      res.end('{"type":"message","content":[]}')
    })
    const relay = await startBrainRelay({ upstreamBase: up.url, upstreamKey: key })
    try {
      const res = await fetch(`${relay.url}/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': relay.localToken, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
      })
      assert.equal(res.status, 200)
      for (const [i, name] of Object.keys(forms).entries()) assert.equal(res.headers.get(`x-echo-${i}`), null, `the ${name} form of ${key} is dropped`)
      assert.equal(res.headers.get('x-request-id'), null)
      await res.text()
    } finally {
      await relay.close()
      await up.close()
    }
  }
})

test('relay: a success stream carrying the key in an encoded form is refused whole, and an error body carrying it passes none of its words (round 10)', async () => {
  for (const key of [KEY, SPECIAL_KEY]) {
    for (const [name, form] of Object.entries(encodedForms(key))) {
      const cut = Math.floor(form.length / 2)
      const stream = claudeTextStream([`a ${form.slice(0, cut)}`, `${form.slice(cut)} b`])
      const at = stream.indexOf(`a ${form.slice(0, cut)}`) + 3
      const ok = await claudeUpstream((_req, _raw, res) => {
        res.setHeader('content-type', 'text/event-stream')
        res.write(stream.slice(0, at))
        setTimeout(() => res.end(stream.slice(at)), 5)
      })
      const bad = await claudeUpstream((_req, _raw, res) => {
        res.statusCode = 401
        res.end(`{"error":"bad ${form}"}`)
      })
      const r1 = await startBrainRelay({ upstreamBase: ok.url, upstreamKey: key })
      const r2 = await startBrainRelay({ upstreamBase: bad.url, upstreamKey: key })
      try {
        const call = (r: { url: string; localToken: string }) =>
          fetch(`${r.url}/v1/messages`, {
            method: 'POST',
            headers: { 'x-api-key': r.localToken, 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'm', max_tokens: 1, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
          })
        const streamed = await (await call(r1)).text()
        assert.ok(!streamed.includes(form), `the ${name} form never reaches claude: ${streamed}`)
        refusedStream(streamed)
        const error = await (await call(r2)).text()
        assert.ok(!error.includes(form), `the ${name} form is taken out of the error: ${error}`)
      } finally {
        await r1.close()
        await r2.close()
        await ok.close()
        await bad.close()
      }
    }
  }
})

test('translator: an answer carrying the key in an encoded form is refused whole, streamed and plain (round 10)', async () => {
  for (const key of [VENICE_KEY, SPECIAL_KEY]) {
    for (const [name, form] of Object.entries(encodedForms(key))) {
      const chunk = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`
      const cut = Math.floor(form.length / 2)
      const streamedUp = await openAiUpstream((_body, _req, res) => {
        res.setHeader('content-type', 'text/event-stream')
        res.write(chunk({ choices: [{ index: 0, delta: { content: `a ${form.slice(0, cut)}` } }] }))
        res.write(chunk({ choices: [{ index: 0, delta: { content: `${form.slice(cut)} b` } }] }))
        res.end('data: [DONE]\n\n')
      })
      const plainUp = await openAiUpstream((body, _req, res) => {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ model: body.model, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: `a ${form} b` } }] }))
      })
      const t1 = await startBrainTranslator({ upstreamBase: streamedUp.url, upstreamKey: key })
      const t2 = await startBrainTranslator({ upstreamBase: plainUp.url, upstreamKey: key })
      try {
        const streamed = await (await translatorCall(t1, true)).text()
        assert.ok(!streamed.includes(form), `the ${name} form never reaches claude: ${streamed}`)
        refusedStream(streamed)
        const res = await translatorCall(t2, false)
        const plain = await res.text()
        assert.ok(!plain.includes(form), `the ${name} form never reaches claude: ${plain}`)
        refusedPlain(res.status, plain)
      } finally {
        await t1.close()
        await t2.close()
        await streamedUp.close()
        await plainUp.close()
      }
    }
  }
})

// Exercise both formats for every provider the launcher accepts. The stand-in
// for claude must reach the real bridge using only its spawn environment.
for (const [provider, providerName, key] of [
  ['openrouter', 'OpenRouter', KEY],
  ['venice', 'Venice', VENICE_KEY],
  ['other', 'Custom', 'custom-made-up-test-key-2222'],
]) {
  for (const format of ['anthropic', 'openai']) {
    test(`launcher isolates ${providerName} (${format}) behind a loopback URL and local token`, async () => {
      const up = await claudeUpstream((_req, _raw, res) => {
        res.setHeader('content-type', 'application/json')
        const reply = format === 'anthropic'
          ? { type: 'message', content: [{ type: 'text', text: 'hello' }] }
          : { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'hello' } }] }
        res.end(JSON.stringify(reply))
      })
      try {
        const upstream = new URL(up.url).origin
        const baseUrl = `${upstream}/${provider}/api`
        const brain = { ...OPENROUTER_BRAIN, provider, providerName, key, format, baseUrl }
        const shell = { PATH: '/usr/bin', ANTHROPIC_API_KEY: key, ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_BASE_URL: baseUrl }
        const run = launchAgent('881', new Map(), fakeBackend({ '881': brain }), shell, async (env) => {
          const url = env.ANTHROPIC_BASE_URL
          const token = env.ANTHROPIC_AUTH_TOKEN
          assert.match(String(url), /^http:\/\/127\.0\.0\.1:\d+$/)
          assert.notEqual(url, upstream)
          assert.match(String(token), /^hoai-local-[0-9a-f]{48}$/)
          assert.equal(env.ANTHROPIC_API_KEY, undefined)
          assert.ok(!JSON.stringify(env).includes(key), 'no variable holds the provider key')
          const response = await fetch(`${url}/v1/messages`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ model: brain.modelId, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
          })
          assert.equal(response.status, 200)
          assert.equal((await response.json()).content[0].text, 'hello')
        })
        assert.equal(await run.done, 0)
        const env = claudeOf(run.spawns).opts.env!
        assert.equal(up.seen.length, 1)
        const sent = up.seen[0]!
        assert.equal(sent.url, `/${provider}/api/${format === 'anthropic' ? 'v1/messages' : 'chat/completions'}`)
        assert.equal(sent.headers.authorization, `Bearer ${key}`)
        assert.ok(!JSON.stringify(sent.headers).includes(env.ANTHROPIC_AUTH_TOKEN!))
      } finally {
        await up.close()
      }
    })
  }
}
