/**
 * RESTARTFIX6 finding 2, held on the tree that has the provider brain: an agent that runs Claude Code
 * on a provider key (lib/claude-code-brain.mjs) and is started twice on the same provider records the
 * same account both times, so a Restart of it is done when it runs.
 *
 * The review of round 5 found the opposite after a merge with main: main's launcher hands a provider
 * claude the address and a random token of its own loopback relay, new at every start, round 5 hashed
 * both into the record as keys of the account, and so every Restart of a provider agent ended "it came
 * back, but not as it was started".
 *
 * The restart branch was cut before the provider brain landed. Until the two are merged that module is
 * not there and every test here skips, saying so. Merged, they run against main's own code: its names,
 * its environment for a provider (applyBrainEnv), and its launcher with a real relay on loopback.
 *
 * Run: npx tsx --test test/restart-provider-brain.test.ts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { superviseClaude } from '../bin/hoai-core.mjs'
import {
  BRAIN_APPLIED_FILE_NAME,
  BRIDGE_MODEL_NAMES,
  PROVIDER_BRIDGE_ENV,
  START_RECORD_FILE_NAME,
  accountIdentityOf,
  afterStartFindings,
  buildStartRecord,
  hasProviderBridge,
  parseStartRecord,
  providerOfBrainRecord,
  startEnvFromRecord,
} from '../lib/start-record.mjs'

const BRAIN_MODULE = fileURLToPath(new URL('../lib/claude-code-brain.mjs', import.meta.url))
const merged = existsSync(BRAIN_MODULE)
/** Main's module, loaded by a path worked out here so a tree without it still type checks and loads. */
const brain: any = merged ? await import(pathToFileURL(BRAIN_MODULE).href) : null
const skip = merged ? false : "lib/claude-code-brain.mjs is main's: these hold once the restart branch is merged with it"

const KEY = 'sk-or-v1-made-up-test-key-0000000000000000'
const HOME = '/home/example'
const STATE = `${HOME}/.bgos-agent/871`
const T0 = Date.parse('2026-12-16T20:00:00.000Z')

const OPENROUTER = {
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
const OTHER_MODEL = { ...OPENROUTER, modelId: 'vendor/another-model', modelName: 'Another', version: 4 }

const LAUNCH = { PATH: '/usr/bin', HOME, CLAUDE_CONFIG_DIR: '/accounts/own' }

/** What main's launcher hands its claude for this brain, through a relay of its own at `port`. */
function sessionEnvFor(which: unknown, port: number) {
  const env: Record<string, string | undefined> = { ...LAUNCH }
  brain.applyBrainEnv(env, which, { launchEnv: LAUNCH, local: { baseUrl: `http://127.0.0.1:${port}`, authToken: `hoai-local-${port}-${'a'.repeat(32)}` } })
  return env as Record<string, string>
}

function recordOf(sessionEnv: Record<string, string>, which: unknown, at = T0) {
  const noted = providerOfBrainRecord(brain.brainRecordBody(which, new Date(at).toISOString()))
  const built = buildStartRecord({
    assistantId: '871',
    pid: 4242,
    writtenAt: new Date(at).toISOString(),
    argv: ['/usr/bin/node', '/plugin/bin/hoai-core.mjs', '--keep-alive'],
    again: ['--keep-alive'],
    cwd: '/agents/871',
    node: '/usr/bin/node',
    claude: '/usr/bin/claude',
    path: LAUNCH.PATH,
    home: HOME,
    supervised: false,
    startedBy: 'person',
    logins: { off: false, credentialsPath: null },
    ownEnv: LAUNCH,
    sessionEnv,
    provider: noted ?? null,
  })
  const parsed = parseStartRecord(JSON.stringify(built), '871')
  assert.ok(parsed, 'the record reads back')
  return parsed!
}

test("the names the Helper reads are the ones main's launcher writes", { skip }, () => {
  assert.equal(BRAIN_APPLIED_FILE_NAME, brain.BRAIN_RECORD_FILE_NAME)
  assert.ok(brain.BRAIN_ENV_KEYS.includes(PROVIDER_BRIDGE_ENV), 'the mark of a bridge is one main sets')
  for (const env of [
    {},
    { HOAI_PROVIDER_BRIDGE: '1' },
    { HOAI_PROVIDER_BRIDGE: '0' },
    { HOAI_PROVIDER_BRIDGE: 'true' },
    { ANTHROPIC_AUTH_TOKEN: 'hoai-local-abc' },
    { ANTHROPIC_AUTH_TOKEN: 'sk-ant-of-a-gateway' },
    { ANTHROPIC_BASE_URL: 'http://127.0.0.1:41000' },
    sessionEnvFor(OPENROUTER, 41_001),
    sessionEnvFor({ source: 'account' }, 41_001),
  ] as Array<Record<string, string>>) {
    assert.equal(hasProviderBridge(env), brain.hasProviderBridge(env), JSON.stringify(Object.keys(env)))
  }
})

test("the launcher's own note of its provider reads the same on both sides", { skip }, () => {
  const at = new Date(T0).toISOString()
  assert.equal(providerOfBrainRecord(brain.brainRecordBody(OPENROUTER, at)), brain.brainFingerprint(OPENROUTER))
  assert.match(String(providerOfBrainRecord(brain.brainRecordBody(OPENROUTER, at))), /^provider:[0-9a-f]{32}$/)
  assert.equal(providerOfBrainRecord(brain.brainRecordBody({ source: 'account', version: 2 }, at)), null)
  assert.equal(providerOfBrainRecord(null), null)
  assert.equal(brain.readBrainRecord(null).source, 'account')
  // A new key for the same model is the same provider; another model is another one.
  assert.equal(providerOfBrainRecord(brain.brainRecordBody({ ...OPENROUTER, key: `${KEY}-rotated` }, at)), brain.brainFingerprint(OPENROUTER))
  assert.notEqual(providerOfBrainRecord(brain.brainRecordBody(OTHER_MODEL, at)), brain.brainFingerprint(OPENROUTER))
  // What main cannot read, the Helper does not read either: never a guess.
  for (const junk of ['{', '[]', '{"fingerprint":""}', JSON.stringify({ fingerprint: 'account', source: 'provider' }), JSON.stringify({ fingerprint: 'provider:0123', source: 'elsewhere' })]) {
    assert.equal(brain.readBrainRecord(junk), null, junk)
    assert.equal(providerOfBrainRecord(junk), undefined, junk)
  }
})

test('two starts on the same provider are one account, whatever relay each launcher runs', { skip }, () => {
  const first = sessionEnvFor(OPENROUTER, 41_001)
  const second = sessionEnvFor(OPENROUTER, 52_222)
  assert.notEqual(first.ANTHROPIC_BASE_URL, second.ANTHROPIC_BASE_URL)
  assert.notEqual(first.ANTHROPIC_AUTH_TOKEN, second.ANTHROPIC_AUTH_TOKEN)
  const fingerprint = brain.brainFingerprint(OPENROUTER)
  const a = accountIdentityOf(first, { provider: fingerprint })
  const b = accountIdentityOf(second, { provider: fingerprint })
  assert.deepEqual(a, b)
  assert.equal(a.provider, fingerprint)
  assert.deepEqual(a.keys.map((k) => k.name).filter((name) => name === 'ANTHROPIC_BASE_URL' || name === 'ANTHROPIC_AUTH_TOKEN'), [], 'the relay is nobody\'s account')

  // The Restart's own question after the start, over records as the launcher writes them.
  const before = recordOf(first, OPENROUTER)
  const after = recordOf(second, OPENROUTER, T0 + 60_000)
  const meant = { configDir: '/accounts/own', provider: fingerprint }
  assert.deepEqual(afterStartFindings({ before, after, sinceMs: T0 + 30_000, meant }), [])
  // The owner saved another model and pressed Restart: done on the one chosen, never on the old one.
  const otherPrint = brain.brainFingerprint(OTHER_MODEL)
  const moved = recordOf(sessionEnvFor(OTHER_MODEL, 53_333), OTHER_MODEL, T0 + 60_000)
  assert.deepEqual(afterStartFindings({ before, after: moved, sinceMs: T0 + 30_000, meant: { ...meant, provider: otherPrint } }), [])
  assert.deepEqual(afterStartFindings({ before, after, sinceMs: T0 + 30_000, meant: { ...meant, provider: otherPrint } }).map((f) => f.what), ['provider'])
  // It came back on the person's own Claude account although a provider is chosen: not done.
  const account = recordOf(sessionEnvFor({ source: 'account' }, 54_444), { source: 'account' }, T0 + 60_000)
  assert.equal(account.session.provider, null)
  assert.deepEqual(afterStartFindings({ before, after: account, sinceMs: T0 + 30_000, meant }).map((f) => f.what), ['provider'])
  // And the other way: the owner went back to the account, and it did.
  assert.deepEqual(afterStartFindings({ before, after: account, sinceMs: T0 + 30_000, meant: { configDir: '/accounts/own', provider: null } }), [])
})

test("a start by the Helper never hands on a bridge of its own: the agent's launcher makes its own", { skip }, () => {
  const record = recordOf(sessionEnvFor(OPENROUTER, 41_001), OPENROUTER)
  // The Helper itself was started from inside a provider agent's session.
  const helper = { ...sessionEnvFor(OPENROUTER, 60_001), PATH: '/usr/bin:/bin', HOME }
  const env = startEnvFromRecord({ record, env: helper })
  // Everything main's bridge set is gone, by main's own list: nothing of another agent's provider is left.
  for (const name of brain.BRAIN_ENV_KEYS as string[]) assert.equal(env[name], undefined, name)
  assert.equal(env.CLAUDE_CONFIG_DIR, '/accounts/own')
  assert.equal(brain.hasProviderBridge(env), false)
  // The model names this side drops are the ones main's bridge sets, each of them.
  const set = Object.keys(sessionEnvFor(OPENROUTER, 60_002)).filter((name) => !(name in LAUNCH) && !['HOAI_PROVIDER_BRIDGE', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'].includes(name))
  assert.deepEqual([...BRIDGE_MODEL_NAMES].sort(), set.sort())
})

// -- main's launcher itself ------------------------------------------------------------------------------

function fakeBackend(answer: () => unknown) {
  return async (url: string) => {
    const u = new URL(url)
    if (u.pathname.endsWith('/integrations/claude-code-brain')) return new Response(JSON.stringify(answer()), { status: 200, headers: { 'content-type': 'application/json' } })
    return new Response('{}', { status: 404 })
  }
}

/** One whole run of the launcher: it reads its brain, starts its relay, records its start, starts a claude that ends at once. */
async function launchOnce(files: Map<string, string>, answer: () => unknown, clock: { at: number }) {
  const seen: Array<Record<string, string | undefined>> = []
  files.set('/agents/871/.bgos-agent-id', '871')
  files.set(`${HOME}/.bgos-agent/credentials-871.json`, JSON.stringify({ assistantId: '871', pairingToken: 'pair-871', backendUrl: 'https://api.test.invalid' }))
  const code = await superviseClaude(['--dangerously-skip-permissions'], {
    platform: 'linux',
    env: { ...LAUNCH },
    home: HOME,
    cwd: '/agents/871',
    scriptDir: '/home/example/bgos-claude-plugin/bin',
    readFile: (p: string) => files.get(p) ?? null,
    listDir: () => [],
    spawnImpl: ((file: string, _args: readonly string[], opts: { env?: Record<string, string | undefined> }) => {
      if (file === 'claude') seen.push({ ...opts.env })
      const child = new EventEmitter() as EventEmitter & { kill: () => void; pid: number }
      child.pid = 7000 + seen.length
      child.kill = () => child.emit('exit', null, 'SIGTERM')
      setImmediate(() => child.emit('exit', 0, null))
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
    print: () => {},
    now: () => (clock.at += 1_000),
    hasExpect: false,
    stdinIsTTY: false,
    listProcesses: () => [],
    pidProcess: () => null,
    fetchImpl: fakeBackend(answer),
    brainRetryMs: 1,
    pollMs: 5,
  } as never)
  assert.equal(code, 0, 'the launcher ran its claude and ended with it')
  assert.equal(seen.length, 1, 'one claude was started')
  const record = parseStartRecord(files.get(`${STATE}/${START_RECORD_FILE_NAME}`), '871')
  assert.ok(record, 'the launcher recorded its start')
  return { record: record!, claudeEnv: seen[0]!, raw: files.get(`${STATE}/${START_RECORD_FILE_NAME}`)! }
}

test("main's launcher, started twice on the same provider, records the same account: a Restart of it is done", { skip }, async () => {
  const files = new Map<string, string>()
  const clock = { at: T0 }
  const first = await launchOnce(files, () => OPENROUTER, clock)
  const between = clock.at
  const second = await launchOnce(files, () => OPENROUTER, clock)

  // Each launcher ran a relay of its own: another address or another token, as the review saw.
  assert.equal(first.claudeEnv.HOAI_PROVIDER_BRIDGE, '1')
  assert.match(String(first.claudeEnv.ANTHROPIC_BASE_URL), /^http:\/\/127\.0\.0\.1:\d+/)
  assert.notEqual(`${first.claudeEnv.ANTHROPIC_BASE_URL} ${first.claudeEnv.ANTHROPIC_AUTH_TOKEN}`, `${second.claudeEnv.ANTHROPIC_BASE_URL} ${second.claudeEnv.ANTHROPIC_AUTH_TOKEN}`)

  const fingerprint = brain.brainFingerprint(OPENROUTER)
  assert.equal(first.record.session.provider, fingerprint, 'the record names the provider its launcher noted')
  assert.deepEqual(second.record.session, first.record.session, 'the same account at both starts')
  assert.deepEqual(second.record.own, first.record.own)
  assert.equal(first.record.own.provider, null, "a launcher's own account never has a provider")
  for (const raw of [first.raw, second.raw]) {
    assert.equal(raw.includes(KEY), false, "the provider's key is in the record")
    assert.equal(raw.includes('hoai-local-'), false, 'the relay token is in the record')
    assert.equal(raw.includes('127.0.0.1'), false, 'the relay address is in the record')
  }

  // What the Helper asks after a Restart, with what it reads off the agent's own files.
  const meant = { configDir: second.record.own.configDir, provider: providerOfBrainRecord(files.get(`${STATE}/${BRAIN_APPLIED_FILE_NAME}`)) }
  assert.equal(meant.provider, fingerprint)
  assert.deepEqual(afterStartFindings({ before: first.record, after: second.record, sinceMs: between, meant }), [])

  // The owner saves another model and presses Restart: the launcher that comes back runs on it, and
  // that is done; held to the old one it would not be.
  const mid = clock.at
  const third = await launchOnce(files, () => OTHER_MODEL, clock)
  const now = { configDir: third.record.own.configDir, provider: providerOfBrainRecord(files.get(`${STATE}/${BRAIN_APPLIED_FILE_NAME}`)) }
  assert.equal(now.provider, brain.brainFingerprint(OTHER_MODEL))
  assert.deepEqual(afterStartFindings({ before: second.record, after: third.record, sinceMs: mid, meant: now }), [])
  assert.deepEqual(afterStartFindings({ before: second.record, after: third.record, sinceMs: mid, meant }).map((f) => f.what), ['provider'])
})
