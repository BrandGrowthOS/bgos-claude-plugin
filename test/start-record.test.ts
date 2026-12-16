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

import {
  ACCOUNT_KEY_NAMES,
  NO_START_RECORD,
  STARTED_FROM_RECORD_ENV,
  START_RECORD_FILE_NAME,
  accountDifferences,
  accountIdentityOf,
  afterStartDifferences,
  buildStartRecord,
  fingerprintFiles,
  parseStartRecord,
  startEnvFromRecord,
  startRecordGate,
  startedByOf,
} from '../lib/start-record.mjs'

const T0 = Date.parse('2026-12-16T20:00:00.000Z')
const KEY = 'sk-ant-key-of-the-agent-0123456789'
const OTHER = 'sk-ant-key-of-B-9876543210'

const own = { CLAUDE_CONFIG_DIR: '/accounts/own', ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: 'https://own.example.test', PATH: '/usr/bin:/bin', HOME: '/home/kc' }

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
  assert.deepEqual(accountIdentityOf({ PATH: '/usr/bin' }), { configDir: null, keys: [] })
  assert.deepEqual(accountIdentityOf({ CLAUDE_CONFIG_DIR: '  ', ANTHROPIC_API_KEY: '' }), { configDir: null, keys: [] })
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
  assert.deepEqual(accountIdentityOf(bare), { configDir: null, keys: [] })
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
  // Its own account kept, its claude signed in to something else (a saved login that was not there before).
  const session = recordOf({ pid: 7000, writtenAt: new Date(T0 + 30_000).toISOString(), sessionEnv: { CLAUDE_CONFIG_DIR: '/home/kc/.bgos-agent/helper-accounts/p1' } })
  assert.deepEqual(afterStartDifferences({ before, after: session, sinceMs: T0 }), ['its claude runs with: its Claude folder is /home/kc/.bgos-agent/helper-accounts/p1, not /accounts/own; ANTHROPIC_API_KEY is missing; ANTHROPIC_BASE_URL is missing'])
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
