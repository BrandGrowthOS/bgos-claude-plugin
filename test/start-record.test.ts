/**
 * lib/start-record.mjs (RESTARTFIX5): the record an agent writes of its own start, and the three
 * questions the Helper's Restart asks of it: is it the record of what runs now, does the start the
 * Helper would make run as the same account, and did the agent come back as the record says.
 * Pure: nothing is read, started or signalled for real. The whole Restart over this record is in
 * test/owner-restart-record.test.ts.
 *
 * Run: npx tsx --test test/start-record.test.ts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

import {
  ACCOUNT_KEY_NAMES,
  BRAIN_APPLIED_FILE_NAME,
  BRIDGE_MODEL_NAMES,
  LOGINS_OFF_ENV,
  NO_START_RECORD,
  PAIRING_PATH_ENV,
  PROVIDER_SETTING_NAMES,
  PROVIDER_SWITCH_SETTINGS,
  providerSwitchOn,
  STARTED_FROM_RECORD_ENV,
  START_RECORD_FILE_NAME,
  accountDifferences,
  accountIdentityOf,
  afterStartDifferences,
  afterStartFindings,
  buildStartRecord,
  fingerprintFiles,
  hasProviderBridge,
  parseStartRecord,
  providerOfBrainRecord,
  startEnvFromRecord,
  startRecordGate,
  startedByOf,
} from '../lib/start-record.mjs'

const T0 = Date.parse('2026-12-16T20:00:00.000Z')
const KEY = 'sk-ant-key-of-the-agent-0123456789'
const OTHER = 'sk-ant-key-of-B-9876543210'

const own = { CLAUDE_CONFIG_DIR: '/accounts/own', ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: 'https://own.example.test', PATH: '/usr/bin:/bin', HOME: '/home/kc' }
/** The default account: no folder, no key, no provider. `covers` says how much of an environment was looked at. */
const NO_ACCOUNT = { configDir: null, keys: [], provider: null, covers: 3 }

function recordOf(over: Record<string, unknown> = {}, env: Record<string, string> = own) {
  return buildStartRecord({
    assistantId: '912',
    pid: 4242,
    writtenAt: new Date(T0).toISOString(),
    argv: ['/usr/bin/node', '/plugin/bin/hoai-core.mjs', '--keep-alive'],
    again: ['run', '--keep-alive'],
    cwd: '/agents/ava',
    node: '/usr/bin/node',
    claude: '/usr/local/bin/claude',
    path: env.PATH,
    home: '/home/kc',
    supervised: false,
    startedBy: 'person',
    ownEnv: env,
    sessionEnv: env,
    ...over,
  })
}

test('the record names the account by its folder and by a hash of each key, never by a value', () => {
  const record = recordOf()
  const text = JSON.stringify(record)
  assert.equal(text.includes(KEY), false, 'the key itself is in the record')
  assert.equal(text.includes('own.example.test'), false, 'the address is in the record')
  assert.equal(record.own.configDir, '/accounts/own')
  assert.deepEqual(record.own.keys.map((k: any) => k.name), ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'])
  for (const key of record.own.keys) assert.match(key.hash, /^[0-9a-f]{64}$/)
  // The same key gives the same hash, another key another one, and the name is part of it.
  assert.deepEqual(accountIdentityOf(own), record.own)
  assert.notDeepEqual(accountIdentityOf({ ...own, ANTHROPIC_API_KEY: OTHER }), record.own)
  assert.notEqual(accountIdentityOf({ ANTHROPIC_API_KEY: 'x' }).keys[0].hash, accountIdentityOf({ ANTHROPIC_AUTH_TOKEN: 'x' }).keys[0].hash)
  assert.equal(ACCOUNT_KEY_NAMES.includes('CLAUDE_CONFIG_DIR'), false)
  assert.equal(START_RECORD_FILE_NAME, 'start-record.json')
})

test('an account with no folder and no key is an account too: the default one', () => {
  assert.deepEqual(accountIdentityOf({ PATH: '/usr/bin' }), NO_ACCOUNT)
  assert.deepEqual(accountIdentityOf({ CLAUDE_CONFIG_DIR: '  ', ANTHROPIC_API_KEY: '' }), NO_ACCOUNT)
})

test('a record is read back whole, and anything else is no record', () => {
  const record = recordOf({ childPid: 4300 })
  assert.deepEqual(parseStartRecord(JSON.stringify(record), '912'), record)
  for (const [name, raw] of [
    ['nothing', null],
    ['junk', '{not json'],
    ['another agent', JSON.stringify({ ...record, assistantId: '913' })],
    ['a later format', JSON.stringify({ ...record, schemaVersion: 99 })],
    ['no folder', JSON.stringify({ ...record, cwd: '' })],
    ['no node', JSON.stringify({ ...record, node: null })],
    ['no account', JSON.stringify({ ...record, own: null })],
    ['an account with a value in place of a hash', JSON.stringify({ ...record, own: { configDir: null, keys: [{ name: 'ANTHROPIC_API_KEY', hash: KEY }] } })],
    ['no time', JSON.stringify({ ...record, writtenAt: 'yesterday' })],
    ['args that are not text', JSON.stringify({ ...record, again: [1] })],
  ] as const) {
    assert.equal(parseStartRecord(raw as any, '912'), null, name)
  }
})

test('who started it: the Helper says so itself, a service by its mark, anything else is a person', () => {
  assert.equal(startedByOf({}), 'person')
  assert.equal(startedByOf({ HOAI_SUPERVISED: '1' }), 'service')
  assert.equal(startedByOf({ HOAI_SUPERVISED: '1', [STARTED_FROM_RECORD_ENV]: '1' }), 'helper')
  assert.equal(startedByOf({ [STARTED_FROM_RECORD_ENV]: '1' }), 'helper')
})

// -- Rule 2: no record, or one older than the running agent ------------------------------------------

const launcherOf = (over: Record<string, unknown> = {}) => ({ pid: 4242, proven: true, startedAtMs: T0 - 5_000, ...over })

test('gate: no record, and nothing is done', () => {
  assert.equal(startRecordGate({ record: null, launcher: launcherOf(), claudes: [], daemonAlive: true, listed: true, recipe: null }), NO_START_RECORD)
  assert.match(NO_START_RECORD, /^This agent started before the Helper could record how; restart it once by hand$/)
})

test('gate: the record of the launcher that runs now passes', () => {
  assert.equal(startRecordGate({ record: recordOf(), launcher: launcherOf(), claudes: [{ pid: 4300, ppid: 4242, startedAtMs: T0 + 1_000 }], daemonAlive: true, listed: true, recipe: null }), null)
})

test('gate: a record older than the running agent is no record', () => {
  const record = recordOf()
  // Another launcher runs now: one that does not write a record took the agent over.
  assert.equal(startRecordGate({ record, launcher: launcherOf({ pid: 5151 }), claudes: [], daemonAlive: true, listed: true, recipe: null }), NO_START_RECORD)
  // The same number, but that process started after the record was written: the number was handed out again.
  assert.equal(startRecordGate({ record, launcher: launcherOf({ startedAtMs: T0 + 60_000 }), claudes: [], daemonAlive: true, listed: true, recipe: null }), NO_START_RECORD)
  // An older hoai started it since: its launch record is newer than this one.
  assert.equal(startRecordGate({ record, launcher: null, claudes: [], daemonAlive: false, listed: true, recipe: { pid: 6000, startedAt: new Date(T0 + 3_600_000).toISOString() } }), NO_START_RECORD)
})

test('gate: unknown never counts as yes', () => {
  const record = recordOf({ childPid: 4300 })
  // A launcher that cannot be proven, or whose start cannot be read.
  assert.match(startRecordGate({ record, launcher: launcherOf({ proven: false }), claudes: [], daemonAlive: true, listed: true, recipe: null })!, /could not be sure/)
  assert.match(startRecordGate({ record, launcher: launcherOf({ startedAtMs: null }), claudes: [], daemonAlive: true, listed: true, recipe: null })!, /could not be sure/)
  // Its launcher is gone and a claude runs that this record did not start.
  assert.equal(startRecordGate({ record, launcher: null, claudes: [{ pid: 9000, ppid: 1, startedAtMs: T0 + 5_000 }], daemonAlive: true, listed: true, recipe: null }), NO_START_RECORD)
  // Its launcher is gone, something of it still answers, and the process list cannot be read.
  assert.match(startRecordGate({ record, launcher: null, claudes: [], daemonAlive: true, listed: false, recipe: null })!, /could not be read/)
})

test('gate: with its launcher gone, the claude this record started is still the record\'s', () => {
  const record = recordOf({ childPid: 4300 })
  assert.equal(startRecordGate({ record, launcher: null, claudes: [{ pid: 4300, ppid: 1, startedAtMs: T0 + 1_000 }], daemonAlive: true, listed: true, recipe: null }), null)
  // Under expect, or the Windows shim: the claude is the child of what the launcher started.
  assert.equal(startRecordGate({ record, launcher: null, claudes: [{ pid: 4301, ppid: 4300, startedAtMs: T0 + 1_000 }], daemonAlive: true, listed: true, recipe: null }), null)
  // That number, held by a process that started before the record was written, is not it.
  assert.equal(startRecordGate({ record, launcher: null, claudes: [{ pid: 4300, ppid: 1, startedAtMs: T0 - 3_600_000 }], daemonAlive: true, listed: true, recipe: null }), NO_START_RECORD)
})

test('gate: an agent that is down is started from its last record', () => {
  const record = recordOf()
  assert.equal(startRecordGate({ record, launcher: null, claudes: [], daemonAlive: false, listed: true, recipe: { pid: 4242, startedAt: new Date(T0).toISOString() } }), null)
  assert.equal(startRecordGate({ record, launcher: null, claudes: [], daemonAlive: false, listed: true, recipe: null }), null)
})

// -- Rule 3: the account the restart will use is compared with the record ---------------------------

test('the start the Helper makes carries the folder of the record and only keys whose hash is the record\'s', () => {
  const record = recordOf()
  const helper = { PATH: '/helper/bin', HOME: '/home/kc', LANG: 'en_US.UTF-8', ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: 'https://own.example.test', CLAUDE_CONFIG_DIR: '/accounts/helper', TMUX: 'x', HOAI_SUPERVISED: '1' }
  const env = startEnvFromRecord({ record, env: helper })
  assert.equal(env.CLAUDE_CONFIG_DIR, '/accounts/own')
  assert.equal(env.ANTHROPIC_API_KEY, KEY)
  assert.equal(env.PATH, '/usr/bin:/bin', 'its own PATH, as recorded')
  assert.equal(env.LANG, 'en_US.UTF-8')
  assert.equal(env.TMUX, undefined)
  assert.equal(env.HOAI_SUPERVISED, undefined)
  assert.equal(env[STARTED_FROM_RECORD_ENV], '1')
  assert.deepEqual(accountDifferences(record.own, accountIdentityOf(env)), [])
})

test('a key the Helper does not hold, or holds another one of, is never handed on and is named as the difference', () => {
  const record = recordOf()
  const none = startEnvFromRecord({ record, env: { PATH: '/helper/bin', HOME: '/home/kc' } })
  assert.equal(none.ANTHROPIC_API_KEY, undefined)
  assert.deepEqual(accountDifferences(record.own, accountIdentityOf(none)), ['ANTHROPIC_API_KEY is missing', 'ANTHROPIC_BASE_URL is missing'])
  const wrong = startEnvFromRecord({ record, env: { PATH: '/helper/bin', HOME: '/home/kc', ANTHROPIC_API_KEY: OTHER, ANTHROPIC_BASE_URL: 'https://own.example.test' } })
  assert.equal(wrong.ANTHROPIC_API_KEY, undefined, "the Helper's own key went to the agent")
  assert.deepEqual(accountDifferences(record.own, accountIdentityOf(wrong)), ['ANTHROPIC_API_KEY is missing'])
  // The Helper's own keys never ride along to an agent whose record names none.
  const bare = startEnvFromRecord({ record: recordOf({}, { PATH: '/usr/bin', HOME: '/home/kc' }), env: { PATH: '/helper/bin', ANTHROPIC_API_KEY: OTHER, CLAUDE_CONFIG_DIR: '/accounts/helper', CLAUDE_CODE_OAUTH_TOKEN: 'tok' } })
  assert.deepEqual(accountIdentityOf(bare), NO_ACCOUNT)
})

test('what differs between two accounts is said in words, with folders and names and never a value', () => {
  const a = accountIdentityOf(own)
  assert.deepEqual(accountDifferences(a, a), [])
  assert.deepEqual(accountDifferences(a, accountIdentityOf({ ...own, CLAUDE_CONFIG_DIR: '/accounts/B' })), ['its Claude folder is /accounts/B, not /accounts/own'])
  assert.deepEqual(accountDifferences(a, accountIdentityOf({ ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: 'https://own.example.test' })), ['its Claude folder is the default one, not /accounts/own'])
  assert.deepEqual(accountDifferences(a, accountIdentityOf({ ...own, ANTHROPIC_API_KEY: OTHER })), ['ANTHROPIC_API_KEY is another one'])
  assert.deepEqual(accountDifferences(accountIdentityOf({}), accountIdentityOf({ ANTHROPIC_AUTH_TOKEN: 't' })), ['ANTHROPIC_AUTH_TOKEN was not there before'])
  const said = accountDifferences(a, accountIdentityOf({ ...own, ANTHROPIC_API_KEY: OTHER })).join(' ')
  assert.equal(said.includes(OTHER) || said.includes(KEY), false)
})

// -- Rule 4: done only when the new process reports the same account and folder ---------------------

test('after the start: the same folder and account, reported by a start made since, is the only yes', () => {
  const before = recordOf()
  const after = recordOf({ pid: 7000, writtenAt: new Date(T0 + 30_000).toISOString() })
  assert.deepEqual(afterStartDifferences({ before, after, sinceMs: T0 + 10_000 }), [])
  // Nothing reported since the restart began: an old launcher came up, or none did.
  assert.deepEqual(afterStartDifferences({ before, after: before, sinceMs: T0 + 10_000 }), ['it did not report how it was started'])
  assert.deepEqual(afterStartDifferences({ before, after: null, sinceMs: T0 + 10_000 }), ['it did not report how it was started'])
  // Another folder, another account for the launcher, another one for its claude.
  assert.deepEqual(afterStartDifferences({ before, after: { ...after, cwd: '/agents/other' }, sinceMs: T0 }), ['its folder is /agents/other, not /agents/ava'])
  const moved = recordOf({ pid: 7000, writtenAt: new Date(T0 + 30_000).toISOString() }, { ...own, CLAUDE_CONFIG_DIR: '/accounts/B', ANTHROPIC_API_KEY: OTHER })
  assert.deepEqual(afterStartDifferences({ before, after: moved, sinceMs: T0 }), ['its Claude folder is /accounts/B, not /accounts/own', 'ANTHROPIC_API_KEY is another one'])
  // Its own account kept, its claude signed in to something else, and nobody can say that was chosen.
  const session = recordOf({ pid: 7000, writtenAt: new Date(T0 + 30_000).toISOString(), sessionEnv: { CLAUDE_CONFIG_DIR: P1 } })
  assert.deepEqual(afterStartDifferences({ before, after: session, sinceMs: T0 }), [`its claude runs in the Claude folder ${P1}, not /accounts/own`])
})

// -- RESTARTFIX6, finding 1: the login it is MEANT to use now, not the one it had -------------------

const P1 = '/home/kc/.bgos-agent/helper-accounts/p1'
const LATER = { pid: 7000, writtenAt: new Date(T0 + 30_000).toISOString(), logins: { off: false, pairingPath: null } }

test('after the start: its claude is held to the login chosen for it now, whatever it ran on before', () => {
  const onOwn = recordOf()
  const onSaved = recordOf({ sessionEnv: { CLAUDE_CONFIG_DIR: P1, PATH: own.PATH, HOME: own.HOME } })
  const toSaved = recordOf({ ...LATER, sessionEnv: { CLAUDE_CONFIG_DIR: P1, PATH: own.PATH, HOME: own.HOME } })
  const toOwn = recordOf(LATER)
  // The owner chose a saved login, and it came back on it: done. So is the way back to its own.
  assert.deepEqual(afterStartDifferences({ before: onOwn, after: toSaved, sinceMs: T0, meant: { configDir: P1 } }), [])
  assert.deepEqual(afterStartDifferences({ before: onSaved, after: toOwn, sinceMs: T0, meant: { configDir: '/accounts/own' } }), [])
  // It came back on the login it had, and another one is chosen: not done, either way round.
  assert.deepEqual(afterStartDifferences({ before: onOwn, after: toOwn, sinceMs: T0, meant: { configDir: P1 } }), [`its claude runs in the Claude folder /accounts/own, not ${P1}, the login chosen for it`])
  assert.deepEqual(afterStartDifferences({ before: onSaved, after: toSaved, sinceMs: T0, meant: { configDir: '/accounts/own' } }), [`its claude runs in the Claude folder ${P1}, not /accounts/own, the login chosen for it`])
  // What is chosen cannot be read: it is held to what it had.
  assert.deepEqual(afterStartDifferences({ before: onOwn, after: toOwn, sinceMs: T0, meant: {} }), [])
  assert.deepEqual(afterStartDifferences({ before: onOwn, after: toSaved, sinceMs: T0, meant: {} }), [`its claude runs in the Claude folder ${P1}, not /accounts/own`])
  // A launcher older than RESTARTFIX6 does not say what the saved logins need of it: either passes.
  const old = { pid: 7000, writtenAt: new Date(T0 + 30_000).toISOString() }
  assert.deepEqual(afterStartDifferences({ before: onOwn, after: recordOf(old), sinceMs: T0, meant: { configDir: P1 } }), [])
  assert.deepEqual(afterStartDifferences({ before: onOwn, after: recordOf({ ...old, sessionEnv: { CLAUDE_CONFIG_DIR: P1 } }), sinceMs: T0, meant: { configDir: P1 } }), [])
  assert.deepEqual(afterStartDifferences({ before: onOwn, after: recordOf({ ...old, sessionEnv: { CLAUDE_CONFIG_DIR: '/accounts/B' } }), sinceMs: T0, meant: { configDir: P1 } }).length, 1)
})

test('after the start: a key its launcher does not have is never its claude\'s, on any login', () => {
  const before = recordOf()
  // On its own login its claude has every key its launcher has, and no other.
  const lost = recordOf({ ...LATER, sessionEnv: { CLAUDE_CONFIG_DIR: '/accounts/own', ANTHROPIC_BASE_URL: 'https://own.example.test' } })
  assert.deepEqual(afterStartDifferences({ before, after: lost, sinceMs: T0, meant: { configDir: '/accounts/own' } }), ['its claude runs with: ANTHROPIC_API_KEY is missing'])
  // On a saved login the launcher's keys are taken out, and one from somewhere else is a difference.
  const foreign = recordOf({ ...LATER, sessionEnv: { CLAUDE_CONFIG_DIR: P1, ANTHROPIC_API_KEY: OTHER } })
  assert.deepEqual(afterStartDifferences({ before, after: foreign, sinceMs: T0, meant: { configDir: P1 } }), ["its claude runs with: ANTHROPIC_API_KEY is not its launcher's"])
  const what = afterStartFindings({ before, after: foreign, sinceMs: T0, meant: { configDir: P1 } })
  assert.deepEqual(what.map((f: any) => [f.what, f.names]), [['keys', ['ANTHROPIC_API_KEY']]])
})

// -- RESTARTFIX6, finding 2: a provider agent ---------------------------------------------------------

const FP = 'provider:0123456789abcdef0123456789abcdef'
const bridgeEnv = (n: number) => ({ CLAUDE_CONFIG_DIR: '/accounts/own', PATH: own.PATH, HOME: own.HOME, HOAI_PROVIDER_BRIDGE: '1', ANTHROPIC_BASE_URL: `http://127.0.0.1:${4000 + n}`, ANTHROPIC_AUTH_TOKEN: `hoai-local-${n}` })

test("a launcher's own bridge to a provider is nobody's account: its address and token are left out, its provider is what is compared", () => {
  const a = accountIdentityOf(bridgeEnv(1), { provider: FP })
  const b = accountIdentityOf(bridgeEnv(2), { provider: FP })
  assert.deepEqual(a, { configDir: '/accounts/own', keys: [], provider: FP, covers: 3 })
  assert.deepEqual(accountDifferences(a, b), [], 'two launchers, two bridges, one provider: the same account')
  assert.equal(hasProviderBridge(bridgeEnv(1)), true)
  // An older launcher sets the token alone; a host can filter the mark out.
  assert.equal(hasProviderBridge({ ANTHROPIC_AUTH_TOKEN: 'hoai-local-x' }), true)
  assert.equal(hasProviderBridge({ ANTHROPIC_AUTH_TOKEN: 'sk-ant-x', ANTHROPIC_BASE_URL: 'https://gateway.example.test' }), false)
  // A gateway of the person's own is an account: address and token are compared as ever.
  assert.deepEqual(accountIdentityOf({ ANTHROPIC_AUTH_TOKEN: 'sk-ant-x', ANTHROPIC_BASE_URL: 'https://gateway.example.test' }).keys.map((k: any) => k.name), ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'])
  // Another provider, or none, is another account. One the launcher could not name is not the named one.
  assert.deepEqual(accountDifferences(a, accountIdentityOf(bridgeEnv(2), { provider: 'provider:ffff' })), ['its provider is another one'])
  assert.deepEqual(accountDifferences(a, accountIdentityOf({ CLAUDE_CONFIG_DIR: '/accounts/own' })), ['it does not run on its provider any more'])
  assert.deepEqual(accountDifferences(accountIdentityOf({ CLAUDE_CONFIG_DIR: '/accounts/own' }), a), ['it runs on a provider, which it did not before'])
  assert.equal(accountIdentityOf(bridgeEnv(1), { provider: null }).provider, 'provider:unnamed')
  // A launcher's OWN account never has a provider, whatever bridge it inherited: that is its claude's.
  assert.equal(accountIdentityOf(bridgeEnv(1)).provider, null)
  const record = recordOf({ provider: FP, sessionEnv: bridgeEnv(1) }, bridgeEnv(9) as any)
  assert.equal(record.own.provider, null)
  assert.equal(record.session.provider, FP)
  assert.equal(JSON.stringify(record).includes('hoai-local-'), false)
  // And the Helper never hands a bridge on to the start it makes.
  const next = startEnvFromRecord({ record, env: { ...bridgeEnv(5), BGOS_ASSISTANT_ID: '913' } })
  assert.deepEqual([next.HOAI_PROVIDER_BRIDGE, next.ANTHROPIC_AUTH_TOKEN, next.ANTHROPIC_BASE_URL, next.BGOS_ASSISTANT_ID], [undefined, undefined, undefined, undefined])
  // Nor the model names that bridge set: they are its provider's, and without the bridge they would
  // start this agent asking its own account for a model it does not have.
  const models = Object.fromEntries(BRIDGE_MODEL_NAMES.map((name) => [name, 'vendor/model-x']))
  const fromBridged = startEnvFromRecord({ record, env: { ...bridgeEnv(5), ...models } })
  assert.deepEqual(BRIDGE_MODEL_NAMES.filter((name) => fromBridged[name] !== undefined), [])
  const tokenOnly = startEnvFromRecord({ record, env: { PATH: own.PATH, HOME: own.HOME, ANTHROPIC_AUTH_TOKEN: 'hoai-local-9', ...models } })
  assert.deepEqual(BRIDGE_MODEL_NAMES.filter((name) => tokenOnly[name] !== undefined), [], 'an older launcher marks its bridge by the token alone')
  // With no bridge in the Helper's environment a model name is the person's own choice, and stays.
  const plain = startEnvFromRecord({ record, env: { PATH: own.PATH, HOME: own.HOME, ANTHROPIC_MODEL: 'claude-of-my-choice' } })
  assert.equal(plain.ANTHROPIC_MODEL, 'claude-of-my-choice')
})

test('after the start: a provider agent is held to the provider its launcher names, and to no Claude login', () => {
  const before = recordOf({ provider: FP, sessionEnv: bridgeEnv(1) }, { CLAUDE_CONFIG_DIR: '/accounts/own', PATH: own.PATH, HOME: own.HOME })
  const after = recordOf({ ...LATER, provider: FP, sessionEnv: bridgeEnv(2) }, { CLAUDE_CONFIG_DIR: '/accounts/own', PATH: own.PATH, HOME: own.HOME })
  assert.deepEqual(afterStartDifferences({ before, after, sinceMs: T0, meant: { provider: FP, configDir: '/accounts/own' } }), [])
  // No Claude login is compared for it: the folder its launcher happens to run it in decides nothing.
  assert.deepEqual(afterStartDifferences({ before, after, sinceMs: T0, meant: { provider: FP, configDir: P1 } }), [])
  // The owner chose another provider, and it came back on that one.
  const other = recordOf({ ...LATER, provider: 'provider:ffff', sessionEnv: bridgeEnv(2) }, { CLAUDE_CONFIG_DIR: '/accounts/own', PATH: own.PATH, HOME: own.HOME })
  assert.deepEqual(afterStartDifferences({ before, after: other, sinceMs: T0, meant: { provider: 'provider:ffff' } }), [])
  assert.deepEqual(afterStartDifferences({ before, after: other, sinceMs: T0, meant: { provider: FP } }), ['its claude runs on another provider than the one chosen for it'])
  assert.deepEqual(afterStartDifferences({ before, after: other, sinceMs: T0, meant: { provider: null } }), ['its claude runs on a provider, and none is chosen for it'])
  const onAccount = recordOf(LATER, { CLAUDE_CONFIG_DIR: '/accounts/own', PATH: own.PATH, HOME: own.HOME })
  assert.deepEqual(afterStartDifferences({ before, after: onAccount, sinceMs: T0, meant: { provider: FP } }), ['its claude does not run on the provider chosen for it'])
  // Back to the person's Claude account: then its login is compared again.
  assert.deepEqual(afterStartDifferences({ before, after: onAccount, sinceMs: T0, meant: { provider: null, configDir: '/accounts/own' } }), [])
  // What its launcher names cannot be read: it is held to the provider it had.
  assert.deepEqual(afterStartDifferences({ before, after, sinceMs: T0, meant: {} }), [])
  assert.deepEqual(afterStartDifferences({ before, after: other, sinceMs: T0, meant: {} }).length, 1)
})

test("the launcher's note of its provider is read as a fingerprint, the account, or not at all", () => {
  assert.equal(providerOfBrainRecord(null), null, 'no note: a launcher that keeps none runs on the account')
  assert.equal(providerOfBrainRecord(JSON.stringify({ fingerprint: 'account', source: 'account' })), null)
  assert.equal(providerOfBrainRecord(JSON.stringify({ fingerprint: 'account' })), null)
  assert.equal(providerOfBrainRecord(JSON.stringify({ fingerprint: FP, source: 'provider', provider: 'x', modelId: 'y' })), FP)
  for (const junk of ['{', '[]', JSON.stringify({ fingerprint: FP }), JSON.stringify({ fingerprint: 'account', source: 'provider' }), JSON.stringify({ fingerprint: 'sk-secret', source: 'provider' })]) {
    assert.equal(providerOfBrainRecord(junk), undefined, junk)
  }
  assert.equal(BRAIN_APPLIED_FILE_NAME, 'brain-applied.json')
})

// -- RESTARTFIX6, finding 6: provider settings, records of the round before, and the clock ------------

test('the settings that pick the account of a cloud provider are part of the account, by name and hash', () => {
  const a = { CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'client-a', AWS_REGION: 'us-east-1' }
  const b = { ...a, AWS_PROFILE: 'client-b' }
  assert.deepEqual(accountDifferences(accountIdentityOf(a), accountIdentityOf(b)), ['AWS_PROFILE is another one'])
  assert.equal(JSON.stringify(accountIdentityOf(a)).includes('client-a'), false)
  // Each setting under the switch of its own provider, and under that one alone.
  const SWITCH_OF: Record<string, string> = {
    AWS_ACCESS_KEY_ID: 'CLAUDE_CODE_USE_BEDROCK', AWS_SECRET_ACCESS_KEY: 'CLAUDE_CODE_USE_BEDROCK', AWS_SESSION_TOKEN: 'CLAUDE_CODE_USE_BEDROCK',
    AWS_BEARER_TOKEN_BEDROCK: 'CLAUDE_CODE_USE_BEDROCK', AWS_REGION: 'CLAUDE_CODE_USE_BEDROCK', AWS_PROFILE: 'CLAUDE_CODE_USE_BEDROCK',
    ANTHROPIC_FOUNDRY_API_KEY: 'CLAUDE_CODE_USE_FOUNDRY', AZURE_TENANT_ID: 'CLAUDE_CODE_USE_FOUNDRY',
    ANTHROPIC_VERTEX_PROJECT_ID: 'CLAUDE_CODE_USE_VERTEX', CLOUD_ML_REGION: 'CLAUDE_CODE_USE_VERTEX', GOOGLE_APPLICATION_CREDENTIALS: 'CLAUDE_CODE_USE_VERTEX', GOOGLE_CLOUD_PROJECT: 'CLAUDE_CODE_USE_VERTEX',
  }
  for (const [name, flag] of Object.entries(SWITCH_OF)) {
    assert.ok(PROVIDER_SETTING_NAMES.includes(name), name)
    assert.ok((PROVIDER_SWITCH_SETTINGS as Record<string, readonly string[]>)[flag]!.includes(name), `${name} under ${flag}`)
    assert.deepEqual(accountDifferences(accountIdentityOf({ [flag]: '1' }), accountIdentityOf({ [flag]: '1', [name]: 'x' })), [`${name} was not there before`])
    for (const other of Object.keys(PROVIDER_SWITCH_SETTINGS).filter((f) => f !== flag)) {
      assert.deepEqual(accountDifferences(accountIdentityOf({ [other]: '1' }), accountIdentityOf({ [other]: '1', [name]: 'x' })), [], `${name} under ${other}`)
    }
  }
  assert.deepEqual(PROVIDER_SETTING_NAMES.filter((name: string) => ACCOUNT_KEY_NAMES.includes(name)), [])
  assert.equal(new Set(PROVIDER_SETTING_NAMES).size, PROVIDER_SETTING_NAMES.length, 'no setting under two switches')
  // Handed on by the rule of the keys: only one the Helper itself holds, and never the Helper's own.
  const record = recordOf({}, { ...a, PATH: '/usr/bin', HOME: '/home/kc' })
  assert.equal(startEnvFromRecord({ record, env: { ...b, PATH: '/helper/bin' } }).AWS_PROFILE, undefined)
  assert.equal(startEnvFromRecord({ record, env: { ...a, PATH: '/helper/bin' } }).AWS_PROFILE, 'client-a')
  assert.deepEqual(accountDifferences(record.own, accountIdentityOf(startEnvFromRecord({ record, env: { ...b, PATH: '/helper/bin' } }))), ['AWS_PROFILE is missing'])
})

// -- RESTARTFIX7, finding 1: a cloud setting picks an account only with its provider switched on ------

test('RESTARTFIX7 finding 1: with no provider switched on, no cloud setting is part of the account', () => {
  const shell = { AWS_REGION: 'eu-west-1', AWS_PROFILE: 'work', GOOGLE_CLOUD_PROJECT: 'my-project', GOOGLE_APPLICATION_CREDENTIALS: '/home/kc/gcp.json', AZURE_TENANT_ID: 'tenant' }
  // What the review met: every one of these was "missing" for a Helper that runs without them.
  assert.deepEqual(accountIdentityOf({ ...own, ...shell }), accountIdentityOf(own))
  for (const name of PROVIDER_SETTING_NAMES) {
    assert.deepEqual(accountDifferences(accountIdentityOf({}), accountIdentityOf({ [name]: 'x' })), [], name)
    assert.deepEqual(accountDifferences(accountIdentityOf({ [name]: 'x' }), accountIdentityOf({})), [], name)
  }
  // A switch that is set to off is no switch: the same account as without it, and its settings count for nothing.
  for (const off of ['', '0', 'false', 'FALSE', 'no', 'off', ' 0 ']) {
    assert.equal(providerSwitchOn({ CLAUDE_CODE_USE_BEDROCK: off }, 'CLAUDE_CODE_USE_BEDROCK'), false, JSON.stringify(off))
    assert.deepEqual(accountIdentityOf({ ...own, ...shell, CLAUDE_CODE_USE_BEDROCK: off }), accountIdentityOf(own), JSON.stringify(off))
  }
  for (const on of ['1', 'true', 'yes', 'on', 'anything']) assert.equal(providerSwitchOn({ CLAUDE_CODE_USE_BEDROCK: on }, 'CLAUDE_CODE_USE_BEDROCK'), true, on)
  assert.equal(providerSwitchOn({}, 'CLAUDE_CODE_USE_BEDROCK'), false)
  // Switched on, the settings of THAT provider are the account, and the others of the same shell are not.
  const bedrock = accountIdentityOf({ ...shell, CLAUDE_CODE_USE_BEDROCK: '1' })
  assert.deepEqual(bedrock.keys.map((k: any) => k.name).sort(), ['AWS_PROFILE', 'AWS_REGION', 'CLAUDE_CODE_USE_BEDROCK'])
  const vertex = accountIdentityOf({ ...shell, CLAUDE_CODE_USE_VERTEX: 'true' })
  assert.deepEqual(vertex.keys.map((k: any) => k.name).sort(), ['CLAUDE_CODE_USE_VERTEX', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT'])
  // Switching a provider on, or off, is another account.
  assert.deepEqual(accountDifferences(accountIdentityOf(shell), bedrock).sort(), ['AWS_PROFILE was not there before', 'AWS_REGION was not there before', 'CLAUDE_CODE_USE_BEDROCK was not there before'])
})

test("RESTARTFIX7 finding 1: a start from the record of a normal Claude account leaves the Helper's cloud settings alone, and never needs the agent's", () => {
  const shell = { AWS_REGION: 'eu-west-1', AWS_PROFILE: 'work', GOOGLE_CLOUD_PROJECT: 'my-project' }
  const record = recordOf({}, { ...own, ...shell })
  // A Helper in the background has none of them: the start it would make is the same account.
  const bare = startEnvFromRecord({ record, env: { PATH: '/helper/bin', HOME: '/home/kc', ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: 'https://own.example.test' } })
  assert.deepEqual(accountDifferences(record.own, accountIdentityOf(bare)), [])
  // And one that has other ones keeps its own, as any other setting of its environment: they pick no account.
  const other = startEnvFromRecord({ record, env: { PATH: '/helper/bin', ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: 'https://own.example.test', AWS_REGION: 'us-east-1' } })
  assert.equal(other.AWS_REGION, 'us-east-1')
  assert.deepEqual(accountDifferences(record.own, accountIdentityOf(other)), [])
  // The Helper's own provider switch never rides along to an agent whose record has none.
  const switched = startEnvFromRecord({ record, env: { PATH: '/helper/bin', ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: 'https://own.example.test', CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'helper' } })
  assert.equal(switched.CLAUDE_CODE_USE_BEDROCK, undefined)
  assert.deepEqual(accountDifferences(record.own, accountIdentityOf(switched)), [])
  // On Bedrock the AWS settings go by the rule of the keys, and the Google ones stay ordinary.
  const onBedrock = recordOf({}, { PATH: '/usr/bin', HOME: '/home/kc', CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'client-a' })
  const next = startEnvFromRecord({ record: onBedrock, env: { PATH: '/helper/bin', CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'client-b', AWS_REGION: 'us-east-1', GOOGLE_CLOUD_PROJECT: 'helper-project' } })
  assert.deepEqual([next.AWS_PROFILE, next.AWS_REGION, next.GOOGLE_CLOUD_PROJECT], [undefined, undefined, 'helper-project'])
})

// -- RESTARTFIX7, finding 2: the saved logins switch and the pairing file path are handed on -----------

test('RESTARTFIX7 finding 2: a start from the record sets the saved logins switch and the pairing file from the record, never from the Helper', () => {
  const off = recordOf({ logins: { off: true, pairingPath: null } })
  const pointed = recordOf({ logins: { off: false, pairingPath: '/pairings/912.json' } })
  const plain = recordOf({ logins: { off: false, pairingPath: null } })
  const bare = { PATH: '/helper/bin', HOME: '/home/kc' }
  assert.equal(LOGINS_OFF_ENV, 'HOAI_HELPER_ACCOUNTS')
  assert.equal(PAIRING_PATH_ENV, 'BGOS_CREDENTIALS_PATH')
  // Recorded: handed on, whatever the Helper has.
  assert.equal(startEnvFromRecord({ record: off, env: bare }).HOAI_HELPER_ACCOUNTS, 'false')
  assert.equal(startEnvFromRecord({ record: pointed, env: bare }).BGOS_CREDENTIALS_PATH, '/pairings/912.json')
  assert.equal(startEnvFromRecord({ record: pointed, env: { ...bare, BGOS_CREDENTIALS_PATH: '/pairings/helper.json' } }).BGOS_CREDENTIALS_PATH, '/pairings/912.json')
  // Not recorded: the Helper's own are never the agent's.
  const fromHelper = startEnvFromRecord({ record: plain, env: { ...bare, HOAI_HELPER_ACCOUNTS: 'false', BGOS_CREDENTIALS_PATH: '/pairings/helper.json' } })
  assert.deepEqual([fromHelper.HOAI_HELPER_ACCOUNTS, fromHelper.BGOS_CREDENTIALS_PATH], [undefined, undefined])
  const lower = startEnvFromRecord({ record: plain, env: { ...bare, hoai_helper_accounts: 'false' } })
  assert.equal(Object.keys(lower).some((k) => k.toUpperCase() === 'HOAI_HELPER_ACCOUNTS'), false, 'Windows spells a name any way')
  // A record that says nothing of them (RESTARTFIX5) sets neither, and takes neither from the Helper.
  const r5 = JSON.parse(JSON.stringify(recordOf()))
  delete r5.logins
  const old = startEnvFromRecord({ record: parseStartRecord(JSON.stringify(r5), '912')!, env: { ...bare, HOAI_HELPER_ACCOUNTS: 'false' } })
  assert.deepEqual([old.HOAI_HELPER_ACCOUNTS, old.BGOS_CREDENTIALS_PATH], [undefined, undefined])
})

test('RESTARTFIX7 finding 2: after the start, a launcher that came back with another switch or another pairing file is not as it was started', () => {
  const was = (logins: unknown) => recordOf({ logins })
  const is = (logins: unknown) => recordOf({ ...LATER, logins })
  const ask = (before: unknown, after: unknown) => afterStartFindings({ before: was(before), after: is(after), sinceMs: T0, meant: { configDir: '/accounts/own' } }).map((f: any) => [f.what, f.words, f.names])
  const same = { off: false, pairingPath: null }
  assert.deepEqual(ask(same, same), [])
  assert.deepEqual(ask({ off: true, pairingPath: '/p/912.json' }, { off: true, pairingPath: '/p/912.json' }), [])
  assert.deepEqual(ask({ off: true, pairingPath: null }, same), [['logins', 'the saved logins are not switched off for it any more', ['HOAI_HELPER_ACCOUNTS']]])
  assert.deepEqual(ask(same, { off: true, pairingPath: null }), [['logins', 'the saved logins are switched off for it, which they were not before', ['HOAI_HELPER_ACCOUNTS']]])
  assert.deepEqual(ask({ off: false, pairingPath: '/p/912.json' }, same), [['logins', 'it is not pointed at its own pairing file any more', ['BGOS_CREDENTIALS_PATH']]])
  assert.deepEqual(ask({ off: false, pairingPath: '/p/912.json' }, { off: false, pairingPath: '/p/other.json' }), [['logins', 'it is pointed at another pairing file than before', ['BGOS_CREDENTIALS_PATH']]])
  assert.deepEqual(ask(same, { off: false, pairingPath: '/p/other.json' }), [['logins', 'it is pointed at a pairing file, which it was not before', ['BGOS_CREDENTIALS_PATH']]])
  // A side that says nothing of them (a launcher of RESTARTFIX5) is not compared.
  const silent = recordOf({ pid: 7000, writtenAt: new Date(T0 + 30_000).toISOString() })
  assert.deepEqual(afterStartFindings({ before: was({ off: true, pairingPath: null }), after: silent, sinceMs: T0, meant: {} }).filter((f: any) => f.what === 'logins'), [])
})

test('a record of the round before knows nothing of those settings: it is compared on the keys alone, and started as then', () => {
  // On Bedrock both times. Round 5 noted the switch, a key name of its own, and none of the AWS settings.
  const bedrock = { ...own, CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'client-a' }
  const now = recordOf({ ...LATER }, bedrock)
  const r5 = JSON.parse(JSON.stringify(recordOf({}, { ...own, CLAUDE_CODE_USE_BEDROCK: '1' })))
  for (const side of [r5.own, r5.session]) {
    delete side.provider
    delete side.covers
  }
  for (const field of ['boot', 'logins']) delete r5[field]
  const old = parseStartRecord(JSON.stringify(r5), '912')!
  assert.ok(old, 'a record RESTARTFIX5 wrote is still a record')
  assert.deepEqual([old.own.covers, old.own.provider, old.session.provider, old.logins, old.boot], [1, null, null, null, null])
  assert.deepEqual(accountDifferences(old.own, now.own), [], 'a setting the old record could not name is no difference')
  assert.deepEqual(accountDifferences(now.own, old.own), [])
  assert.deepEqual(accountDifferences(old.own, accountIdentityOf({ ...bedrock, ANTHROPIC_API_KEY: OTHER })), ['ANTHROPIC_API_KEY is another one'])
  // The Helper's own settings rode along then, and still do for such a record.
  assert.equal(startEnvFromRecord({ record: old, env: { PATH: '/helper/bin', AWS_PROFILE: 'helper' } }).AWS_PROFILE, 'helper')
  assert.equal(startEnvFromRecord({ record: now, env: { PATH: '/helper/bin', AWS_PROFILE: 'helper' } }).AWS_PROFILE, undefined)

})

test('RESTARTFIX7: a record of round 6, which noted every cloud setting, is read by the rule of now', () => {
  const hashOf = (name: string, value: string) => createHash('sha256').update(`${name}\n${value}`).digest('hex')
  /** The record round 6 wrote for this environment: every cloud setting in it, switch or no switch. */
  const round6 = (env: Record<string, string>) => {
    const raw = JSON.parse(JSON.stringify(recordOf({}, env)))
    for (const side of [raw.own, raw.session]) {
      side.covers = 2
      const names = new Set(side.keys.map((k: any) => k.name))
      for (const name of [...PROVIDER_SETTING_NAMES, ...Object.keys(PROVIDER_SWITCH_SETTINGS)]) {
        if (env[name] && !names.has(name)) side.keys.push({ name, hash: hashOf(name, env[name]!) })
      }
    }
    raw.nodeVersion = 'v22.20.0'
    return parseStartRecord(JSON.stringify(raw), '912')!
  }
  /** An identity with its keys in one order: which key comes first says nothing. */
  const inOrder = (identity: any) => ({ ...identity, keys: [...identity.keys].sort((x: any, y: any) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0)) })
  const helper = { PATH: '/helper/bin', HOME: '/home/kc', ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: 'https://own.example.test' }
  // The agent the review met: a normal Claude account, cloud settings in its shell, no switch.
  const plain = round6({ ...own, AWS_REGION: 'eu-west-1', AWS_PROFILE: 'work', GOOGLE_CLOUD_PROJECT: 'my-project' })
  assert.ok(plain, 'a record RESTARTFIX6 wrote is still a record')
  assert.equal(Object.hasOwn(plain, 'nodeVersion'), false, 'the version of its node is read no more')
  assert.deepEqual(inOrder(plain.own), inOrder(accountIdentityOf(own)), 'read as this round would have written it')
  assert.deepEqual(accountDifferences(plain.own, accountIdentityOf(startEnvFromRecord({ record: plain, env: helper }))), [], 'restarted without a start by hand first')
  // The same with a switch that was set to off, spelled any of the ways that mean off.
  for (const off of ['0', 'false', 'False', 'NO', 'off']) {
    assert.deepEqual(inOrder(round6({ ...own, AWS_REGION: 'eu-west-1', CLAUDE_CODE_USE_BEDROCK: off }).own), inOrder(accountIdentityOf(own)), off)
  }
  // One on Bedrock keeps its AWS settings, and is still never started as another customer.
  const bedrockEnv = { PATH: '/usr/bin', HOME: '/home/kc', CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'client-a', GOOGLE_CLOUD_PROJECT: 'my-project' }
  const bedrock = round6(bedrockEnv)
  assert.deepEqual(inOrder(bedrock.own), inOrder(accountIdentityOf(bedrockEnv)))
  assert.deepEqual(bedrock.own.keys.map((k: any) => k.name).sort(), ['AWS_PROFILE', 'CLAUDE_CODE_USE_BEDROCK'])
  const asOther = startEnvFromRecord({ record: bedrock, env: { PATH: '/helper/bin', CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'client-b' } })
  assert.deepEqual(accountDifferences(bedrock.own, accountIdentityOf(asOther)), ['AWS_PROFILE is missing'])
})

test('the gate on Linux: a clock set after the agent started does not make its own record older than it', () => {
  const BOOT = 'b0b0b0b0-0000-4000-8000-000000000001'
  const HOUR = 3_600_000
  // Written an hour after boot; the clock is then set three hours forward; it is asked two hours after the writing.
  const record = recordOf({ boot: { id: BOOT, uptimeMs: HOUR } })
  const nowMs = T0 + 2 * HOUR + 3 * HOUR
  const clock = { nowMs, boot: { id: BOOT, uptimeMs: 3 * HOUR } }
  // Every start reads off the clock of now: the launcher's is its true start plus the three hours.
  const launcher = { pid: 4242, proven: true, startedAtMs: T0 - 1_000 + 3 * HOUR }
  const base = { claudes: [], daemonAlive: false, listed: true, recipe: null }
  assert.equal(startRecordGate({ record, launcher, ...base }), NO_START_RECORD, 'without the boot clock this is the refusal the review met')
  assert.equal(startRecordGate({ record, launcher, ...base, clock }), null)
  // A launcher that really started after the record is still refused, on that same clock.
  assert.equal(startRecordGate({ record, launcher: { ...launcher, startedAtMs: T0 + 60_000 + 3 * HOUR }, ...base, clock }), NO_START_RECORD)
  // Its claude, with the launcher gone: the same.
  const child = { pid: 4300, ppid: 1, startedAtMs: T0 + 1_000 + 3 * HOUR }
  const withChild = recordOf({ boot: { id: BOOT, uptimeMs: HOUR }, childPid: 4300 })
  assert.equal(startRecordGate({ record: withChild, launcher: null, ...base, claudes: [child], clock }), null)
  // Set BACK three hours: without the boot clock its claude reads older than the record that started it.
  const back = { nowMs: T0 + 2 * HOUR - 3 * HOUR, boot: { id: BOOT, uptimeMs: 3 * HOUR } }
  const childBack = { ...child, startedAtMs: T0 + 1_000 - 3 * HOUR }
  assert.equal(startRecordGate({ record: withChild, launcher: null, ...base, claudes: [childBack] }), NO_START_RECORD)
  assert.equal(startRecordGate({ record: withChild, launcher: null, ...base, claudes: [childBack], clock: back }), null)
  // A record of another start of the computer describes nothing that runs now.
  const rebooted = { nowMs, boot: { id: 'another-boot', uptimeMs: 60_000 } }
  assert.equal(startRecordGate({ record, launcher: { ...launcher, startedAtMs: T0 - 5 * HOUR }, ...base, clock: rebooted }), NO_START_RECORD)
  assert.equal(startRecordGate({ record: withChild, launcher: null, ...base, claudes: [{ ...child, startedAtMs: T0 + 5 * HOUR }], clock: rebooted }), NO_START_RECORD)
  assert.equal(startRecordGate({ record, launcher: null, ...base, clock: rebooted }), null, 'nothing runs: its last record is what it is started from')
  // No boot clock on either side (a Mac, Windows, a record of the round before): the time of day, as before.
  assert.equal(startRecordGate({ record: recordOf(), launcher: { pid: 4242, proven: true, startedAtMs: T0 - 1_000 }, ...base, clock }), null)
  assert.equal(startRecordGate({ record, launcher: { pid: 4242, proven: true, startedAtMs: T0 - 1_000 }, ...base, clock: { nowMs, boot: null } }), null)
})

test('a service is the same one only while the files it starts from read the same', () => {
  const files: Record<string, string> = { '/s/run.sh': 'node_bin=/usr/bin/node\n', '/s/a.plist': '<plist/>' }
  const read = (path: string) => files[path] ?? null
  const before = fingerprintFiles(['/s/run.sh', '/s/a.plist', '/s/none'], read)
  assert.deepEqual(before.map((f: any) => f.path), ['/s/run.sh', '/s/a.plist'])
  assert.deepEqual(fingerprintFiles(before.map((f: any) => f.path), read), before)
  files['/s/a.plist'] = '<plist><key>CLAUDE_CONFIG_DIR</key><string>/accounts/B</string></plist>'
  assert.notDeepEqual(fingerprintFiles(before.map((f: any) => f.path), read), before)
})
