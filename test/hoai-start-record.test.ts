/**
 * The agent records its own start (RESTARTFIX5, rule 1): bin/hoai-core.mjs writes
 * ~/.bgos-agent/<id>/start-record.json from inside its own process, at every start of its claude. What
 * the Helper's Restart does with that record is in test/start-record.test.ts and
 * test/owner-restart-record.test.ts; here only that the launcher writes it, whole and with no secret.
 *
 * Run: npx tsx --test test/hoai-start-record.test.ts
 */

import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

import { RESTART_MARKER_FILE_NAME, childEnvWithoutSupervision, resolveClaudePath, superviseClaude } from '../bin/hoai-core.mjs'
import { serviceMadeStart } from '../lib/agent-restart.mjs'
import { RESTART_NOTICE_FILE_NAME, buildRestartNotice } from '../lib/restart-notice.mjs'
import { STARTED_FROM_RECORD_ENV, START_RECORD_FILE_NAME, accountIdentityOf, parseStartRecord } from '../lib/start-record.mjs'

const HOME = '/home/kc'
const STATE = `${HOME}/.bgos-agent/871`
const RECORD = `${STATE}/${START_RECORD_FILE_NAME}`
const MARKER = `${STATE}/${RESTART_MARKER_FILE_NAME}`
const KEY = 'sk-ant-key-of-the-agent-0123456789'
const ARGS = ['--dangerously-skip-permissions', '--dangerously-load-development-channels', 'server:bgos']
const ARGV = ['/usr/bin/node', '/home/kc/bgos-claude-plugin/bin/hoai-core.mjs', '--keep-alive']

let nextPid = 6000
class FakeChild extends EventEmitter {
  pid = nextPid++
  kill() {
    setTimeout(() => this.emit('exit', null, 'SIGTERM'), 1)
    return true
  }
  exit(code: number) {
    this.emit('exit', code, null)
  }
}

function harness(env: Record<string, string>, over: Record<string, unknown> = {}) {
  const files = new Map<string, string>([['/usr/local/bin/claude', '']])
  const spawns: FakeChild[] = []
  /** The record as it was on disk when each claude was started. */
  const atSpawn: Array<string | undefined> = []
  let clock = Date.parse('2026-12-16T20:00:00.000Z')
  const run = () =>
    superviseClaude(ARGS, {
      platform: 'linux',
      env,
      home: HOME,
      cwd: '/agents/athena',
      scriptDir: '/home/kc/bgos-claude-plugin/bin',
      readFile: (p: string) => (p === '/agents/athena/.bgos-agent-id' ? '871' : files.get(p) ?? null),
      listDir: () => [],
      spawnImpl: (() => {
        atSpawn.push(files.get(RECORD))
        const child = new FakeChild()
        spawns.push(child)
        return child
      }) as never,
      writeErr: () => {},
      exists: (p: string) => files.has(p),
      writeFile: (p: string, content: string) => {
        files.set(p, content)
        return true
      },
      removeFile: (p: string) => files.delete(p),
      pollMs: 5,
      print: () => {},
      now: () => (clock += 1_000),
      setTimer: (() => 0) as never,
      clearTimer: () => {},
      hasExpect: false,
      keepAlive: true,
      launcherArgv: ARGV,
      sleep: async () => {},
      ...over,
    })
  const record = () => parseStartRecord(files.get(RECORD), '871')
  return { files, spawns, atSpawn, run, record }
}

async function until(check: () => boolean, what: string) {
  const deadline = Date.now() + 2_000
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

test('the launcher records its own start before it starts claude: argv, folder, node, claude and account, and no secret', async () => {
  const env = { PATH: '/opt/none:/usr/local/bin:/usr/bin', HOME, CLAUDE_CONFIG_DIR: '/accounts/own', ANTHROPIC_API_KEY: KEY }
  const controller = new AbortController()
  const h = harness(env, { signal: controller.signal })
  const done = h.run()
  await until(() => h.spawns.length === 1, 'the first claude')
  assert.notEqual(h.atSpawn[0], undefined, 'claude was started before the record was written')
  const record = h.record()!
  assert.ok(record, `no whole record: ${h.files.get(RECORD)}`)
  assert.equal(record.pid, process.pid)
  assert.deepEqual(record.argv, ARGV, 'the exact argv')
  assert.deepEqual(record.again, ['--keep-alive'])
  assert.equal(record.cwd, '/agents/athena')
  assert.equal(record.node, process.execPath)
  assert.equal(record.claude, '/usr/local/bin/claude', 'the claude its PATH finds')
  assert.equal(record.path, env.PATH)
  assert.equal(record.home, HOME)
  assert.equal(record.startedBy, 'person')
  assert.deepEqual(record.own, accountIdentityOf(env))
  assert.deepEqual(record.session, accountIdentityOf(env))
  assert.equal(h.files.get(RECORD)!.includes(KEY), false, 'the key is in the record')
  // What it started is noted once it is known: with the launcher gone, that proves whose claude runs.
  await until(() => h.record()?.childPid === h.spawns[0]!.pid, 'the child in the record')
  assert.equal(h.record()!.writtenAt, record.writtenAt, 'noting the child is not a new start')
  controller.abort()
  await done
})

test('the record is written again at every start of claude, with the account that claude gets', async () => {
  const env: Record<string, string> = { PATH: '/usr/local/bin', HOME, CLAUDE_CONFIG_DIR: '/accounts/own', ANTHROPIC_API_KEY: KEY }
  const controller = new AbortController()
  const h = harness(env, { keepAlive: false, launcherArgv: ARGV.slice(0, 2), signal: controller.signal })
  const done = h.run()
  await until(() => h.spawns.length === 1, 'the first claude')
  const first = h.record()!
  assert.deepEqual(first.again, [])
  // The owner moved the agent to another login meanwhile: the launcher's own account stays what it was
  // started with, and its next claude runs with the other one.
  env.CLAUDE_CONFIG_DIR = '/accounts/other'
  delete env.ANTHROPIC_API_KEY
  h.files.set(MARKER, '{}')
  await until(() => h.spawns.length === 2, 'the relaunch')
  const second = parseStartRecord(h.atSpawn[1], '871')!
  assert.ok(Date.parse(second.writtenAt) > Date.parse(first.writtenAt), 'the relaunch did not write a new record')
  assert.deepEqual(second.own, first.own)
  assert.deepEqual(second.session, accountIdentityOf({ CLAUDE_CONFIG_DIR: '/accounts/other' }))
  assert.deepEqual(second.session.keys, [])
  assert.equal(second.childPid, null, 'the child of the start before is not this one')
  controller.abort()
  await done
})

// -- RESTARTFIX6 --------------------------------------------------------------------------------------

test('RESTARTFIX6: the record says what a Restart needs beside the path of its node: the boot clock, and what the saved logins read', async () => {
  const BOOT = '5b1f6c0e-0000-4000-8000-00000000b007'
  const env = { PATH: '/usr/local/bin', HOME, CLAUDE_CONFIG_DIR: '/accounts/own' }
  const controller = new AbortController()
  const h = harness(env, { signal: controller.signal })
  h.files.set('/proc/sys/kernel/random/boot_id', `${BOOT}\n`)
  h.files.set('/proc/uptime', '3600.25 7000.00\n')
  const done = h.run()
  await until(() => h.spawns.length === 1, 'the first claude')
  const record = h.record()!
  // RESTARTFIX7: the version of its node is not noted. Nothing ever read it: a node that stands in is
  // held to the oldest the plugin runs on, not to the one that ran here.
  assert.equal(Object.hasOwn(record, 'nodeVersion'), false)
  assert.equal(JSON.parse(h.files.get(RECORD)!).nodeVersion, undefined, 'nor is it in the file')
  assert.deepEqual(record.boot, { id: BOOT, uptimeMs: 3_600_250 })
  assert.deepEqual(record.logins, { off: false, pairingPath: null })
  controller.abort()
  await done

  // Saved logins switched off for this launcher, and a pairing file it was pointed at: both are said.
  const stop = new AbortController()
  const off = harness({ ...env, HOAI_HELPER_ACCOUNTS: 'false', BGOS_CREDENTIALS_PATH: '/pairings/871.json', BGOS_ASSISTANT_ID: '871' }, { signal: stop.signal, platform: 'darwin' })
  off.files.set('/pairings/871.json', JSON.stringify({ assistantId: 871, pairingToken: 'p', backendUrl: 'https://x.example.test' }))
  const again = off.run()
  await until(() => off.spawns.length === 1, 'the first claude')
  assert.deepEqual(off.record()!.logins, { off: true, pairingPath: '/pairings/871.json' })
  assert.equal(off.record()!.boot, null, 'only Linux has that clock')
  stop.abort()
  await again
})

test('RESTARTFIX6: what its service starts from is read once, when the launcher starts: a file rewritten later is seen as changed', async () => {
  const env = { PATH: '/usr/local/bin', HOME, HOAI_SUPERVISED: '1', HOAI_SUPERVISED_ASSISTANT_ID: '871' }
  const controller = new AbortController()
  const h = harness(env, { hasExpect: true, keepAlive: true, signal: controller.signal })
  h.files.set(`${STATE}/run.sh`, '#!/usr/bin/env bash\nnode_bin=/usr/bin/node\n')
  const done = h.run()
  await until(() => h.spawns.length === 1, 'the first claude')
  const first = h.record()!
  const fs = { readFile: (p: string) => h.files.get(p) ?? null }
  const row = { service: { kind: 'launchd' } }
  assert.equal(serviceMadeStart(row, first, { fs }), true)
  // Its service is installed again as another account while it runs, and its claude is started again.
  h.files.set(`${STATE}/run.sh`, '#!/usr/bin/env bash\nexport CLAUDE_CONFIG_DIR=/accounts/B\nnode_bin=/usr/bin/node\n')
  h.files.set(MARKER, '{}')
  await until(() => h.spawns.length === 2, 'the relaunch')
  const second = parseStartRecord(h.atSpawn[1], '871')!
  assert.ok(Date.parse(second.writtenAt) > Date.parse(first.writtenAt))
  assert.deepEqual(second.service, first.service, 'the fingerprint of the service that made THIS launcher is not read again')
  assert.equal(serviceMadeStart(row, second, { fs }), false, 'the rewritten service passed for the one that made this start')
  controller.abort()
  await done
})

// A launcher that knows nothing of providers is handed a bridge here, the only way it can have one. On
// a tree with the provider brain (main's lib/claude-code-brain.mjs) the launcher makes its own bridge
// after asking its server, and never takes one it was handed: there this is held with the launcher's
// own relay, by test/restart-provider-brain.test.ts. Exactly one of the two runs on any tree.
const makesItsOwnBridge = existsSync(fileURLToPath(new URL('../lib/claude-code-brain.mjs', import.meta.url)))
const bridgeSkip = makesItsOwnBridge ? 'held by test/restart-provider-brain.test.ts on a tree with the provider brain' : false

test("RESTARTFIX6: a launcher's own bridge to a provider is not recorded as an account; the provider it notes is", { skip: bridgeSkip }, async () => {
  const FP = 'provider:0123456789abcdef0123456789abcdef'
  // A launcher that runs its claude on a provider hands it a mark, a loopback address and a token of its own.
  const env = { PATH: '/usr/local/bin', HOME, CLAUDE_CONFIG_DIR: '/accounts/own', HOAI_PROVIDER_BRIDGE: '1', ANTHROPIC_BASE_URL: 'http://127.0.0.1:41001', ANTHROPIC_AUTH_TOKEN: 'hoai-local-0123456789' }
  const controller = new AbortController()
  const h = harness(env, { signal: controller.signal })
  h.files.set(`${STATE}/brain-applied.json`, `${JSON.stringify({ fingerprint: FP, source: 'provider', provider: 'vendor', modelId: 'vendor/model-x', at: '2026-12-16T20:00:00.000Z' })}\n`)
  const done = h.run()
  await until(() => h.spawns.length === 1, 'the first claude')
  const record = h.record()!
  assert.deepEqual(record.session, { configDir: '/accounts/own', keys: [], provider: FP, covers: 3 })
  assert.equal(record.own.provider, null)
  assert.equal(h.files.get(RECORD)!.includes('hoai-local-'), false, 'the token of the bridge is in the record')
  assert.equal(h.files.get(RECORD)!.includes('41001'), false, 'the address of the bridge is in the record')
  controller.abort()
  await done
})

test('a start by its service says so, with what that service starts from; one by the Helper says that', async () => {
  const env = { PATH: '/usr/local/bin', HOME, HOAI_SUPERVISED: '1', HOAI_SUPERVISED_ASSISTANT_ID: '871' }
  const controller = new AbortController()
  const h = harness(env, { hasExpect: true, keepAlive: false, signal: controller.signal })
  h.files.set(`${STATE}/run.sh`, '#!/usr/bin/env bash\nnode_bin=/usr/bin/node\n')
  const done = h.run()
  await until(() => h.spawns.length === 1, 'the first claude')
  const record = h.record()!
  assert.equal(record.startedBy, 'service')
  assert.equal(record.supervised, true)
  assert.deepEqual(record.service!.files.map((f: any) => f.path), [`${STATE}/run.sh`])
  controller.abort()
  await done

  const stop = new AbortController()
  const byHelper = harness({ ...env, [STARTED_FROM_RECORD_ENV]: '1' }, { hasExpect: true, keepAlive: false, signal: stop.signal })
  const again = byHelper.run()
  await until(() => byHelper.spawns.length === 1, 'the first claude')
  assert.equal(byHelper.record()!.startedBy, 'helper')
  assert.equal(byHelper.record()!.service, null)
  stop.abort()
  await again
})

// -- RESTARTFIX7, the review's point 7: a start by hand answers the note of a Restart that failed ------

test('RESTARTFIX7 point 7: a start by hand takes the note of a failed Restart away before its daemon can say it', async () => {
  const NOTE = `${STATE}/${RESTART_NOTICE_FILE_NAME}`
  const at = Date.parse('2026-12-16T19:50:00.000Z')
  const noteOf = (reason: string, what: string[] = []) => `${JSON.stringify(buildRestartNotice({ key: 'rst-1', at, reason, what }))}\n`
  /** Is the note still there when the first claude of this start is started? */
  const startWith = async (env: Record<string, string>, note: string) => {
    const controller = new AbortController()
    // A launcher under a service runs its claude through a terminal of its own, as the tests above do.
    const h = harness({ PATH: '/usr/local/bin', HOME, ...env }, { signal: controller.signal, ...(env.HOAI_SUPERVISED ? { hasExpect: true } : {}) })
    h.files.set(NOTE, note)
    let there: boolean | null = null
    const done = h.run()
    await until(() => h.spawns.length === 1, 'the first claude')
    there = h.files.has(NOTE)
    controller.abort()
    await done
    return there
  }
  const BY_HELPER = { [STARTED_FROM_RECORD_ENV]: '1' }
  const BY_SERVICE = { HOAI_SUPERVISED: '1', HOAI_SUPERVISED_ASSISTANT_ID: '871' }
  // By hand: whatever the note says, this start is the answer to it. The owner did as told.
  for (const note of [noteOf('no_record'), noteOf('unsure'), noteOf('not_started', ['other_claude']), noteOf('not_as_started', ['login']), 'not a note at all']) {
    assert.equal(await startWith({}, note), false, `by hand: ${note.slice(0, 60)}`)
  }
  // "There is no record of my start" is answered by any start: each one writes a record.
  assert.equal(await startWith(BY_SERVICE, noteOf('no_record')), false)
  assert.equal(await startWith(BY_HELPER, noteOf('no_record')), false)
  // Any other note of a start the Helper or a service made may be about that very start: it stays, and is said.
  for (const by of [BY_HELPER, BY_SERVICE]) {
    assert.equal(await startWith(by, noteOf('not_started', ['account'])), true)
    assert.equal(await startWith(by, noteOf('not_as_started', ['login'])), true)
    assert.equal(await startWith(by, noteOf('unsure')), true)
  }
})

test('the mark of a start by the Helper stays with the launcher: its claude, and a hoai run inside it, never get it', () => {
  const child = childEnvWithoutSupervision({ PATH: '/usr/bin', [STARTED_FROM_RECORD_ENV]: '1', HOAI_SUPERVISED: '1' }, 'linux')
  assert.deepEqual(child, { PATH: '/usr/bin' })
})

test('resolveClaudePath: the first claude on the PATH, as the launcher would start it', () => {
  const on = (...paths: string[]) => (p: string) => paths.includes(p)
  assert.equal(resolveClaudePath({ env: { PATH: '/a:/b:/c' }, platform: 'linux', exists: on('/b/claude', '/c/claude') }), '/b/claude')
  assert.equal(resolveClaudePath({ env: { PATH: '/a' }, platform: 'linux', exists: on() }), null)
  assert.equal(resolveClaudePath({ env: {}, platform: 'linux', exists: on('/a/claude') }), null)
  assert.equal(resolveClaudePath({ env: { Path: 'C:\\a;C:\\b' }, platform: 'win32', exists: on('C:\\b\\claude.cmd', 'C:\\a\\claude.exe') }), 'C:\\a\\claude.exe')
  assert.equal(resolveClaudePath({ env: { Path: 'C:\\a;C:\\b' }, platform: 'win32', exists: on('C:\\b\\claude.cmd') }), 'C:\\b\\claude.cmd')
})

test('on disk the record is one file for its owner only', { skip: process.platform === 'win32' }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hoai-start-record-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const cwd = join(root, 'agent')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(cwd, '.bgos-agent-id'), '871\n')
  const spawns: FakeChild[] = []
  const controller = new AbortController()
  const done = superviseClaude(ARGS, {
    platform: process.platform,
    env: { PATH: '/usr/bin:/bin', HOME: home, ANTHROPIC_API_KEY: KEY },
    home,
    cwd,
    scriptDir: '/home/kc/bgos-claude-plugin/bin',
    spawnImpl: (() => {
      const child = new FakeChild()
      spawns.push(child)
      return child
    }) as never,
    writeErr: () => {},
    print: () => {},
    force: true,
    hasExpect: false,
    signal: controller.signal,
    launcherArgv: ARGV,
    idleRollback: null,
    probeIdentityFlag: () => 'unknown',
  })
  await until(() => spawns.length === 1, 'the first claude')
  const path = join(home, '.bgos-agent', '871', START_RECORD_FILE_NAME)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  const body = readFileSync(path, 'utf8')
  assert.ok(parseStartRecord(body, '871'), body)
  assert.equal(body.includes(KEY), false)
  controller.abort()
  await done
})
