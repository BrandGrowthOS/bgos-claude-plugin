/**
 * lib/agent-restart.mjs proveStartRecord and startFromRecord (RESTARTFIX5, rule 3): before an agent is
 * ended its start record is proven to work NOW, and the start that is then made is the one that was
 * proven. Over a fake computer: nothing is run, read or started for real. The whole Restart is in
 * test/owner-restart-record.test.ts, real processes in test/owner-restart.real.test.ts.
 *
 * Run: npx tsx --test test/record-restart.test.ts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { proveStartRecord, recipeLaunchCommand, startFromRecord } from '../lib/agent-restart.mjs'
import { STARTED_FROM_RECORD_ENV, accountIdentityOf, buildStartRecord } from '../lib/start-record.mjs'
import { memoryFs } from './helpers/memory-fs.ts'

const T0 = Date.parse('2026-12-16T20:00:00.000Z')
const HOME = '/home/kc'
const STATE = `${HOME}/.bgos-agent/912`
const ROOT = '/plugins/hoai/0.92.32'
const OLD_ROOT = '/plugins/hoai/0.91.7'
const KEY = 'sk-ant-key-of-the-agent-0123456789'
const AGENT = { assistantId: '912', stateDir: STATE, home: HOME, cwd: '/agents/ava' }
const OWN = { PATH: '/agent/bin:/usr/bin', HOME, CLAUDE_CONFIG_DIR: '/accounts/own', ANTHROPIC_API_KEY: KEY }
const HELPER = { PATH: '/usr/bin:/bin', HOME, LOGNAME: 'kc', ANTHROPIC_API_KEY: KEY, CLAUDE_CONFIG_DIR: '/accounts/helper' }

const recordOf = (over: Record<string, unknown> = {}, env: Record<string, string> = OWN) =>
  buildStartRecord({
    assistantId: '912', pid: 4242, writtenAt: new Date(T0).toISOString(),
    argv: ['/usr/bin/node', `${OLD_ROOT}/bin/hoai-core.mjs`, '--keep-alive'], again: ['--keep-alive'],
    cwd: '/agents/ava', node: '/usr/bin/node', claude: '/agent/bin/claude', path: env.PATH, home: HOME,
    supervised: false, startedBy: 'person', ownEnv: env, sessionEnv: env, ...over,
  })

const answer = (code: number | null, stdout = '') => ({ code, stdout, stderr: '', error: code === null ? 'spawn ENOENT' : null, timedOut: false })

function world(over: { files?: Record<string, string | null>; runs?: Record<string, number | null> } = {}) {
  const files: Record<string, string> = {
    '/agents/ava/.bgos-agent-id': '912\n',
    [`${ROOT}/bin/hoai-core.mjs`]: '',
    [`${OLD_ROOT}/bin/hoai-core.mjs`]: '',
    '/usr/bin/node': '',
    '/agent/bin/claude': '',
  }
  for (const [path, body] of Object.entries(over.files ?? {})) {
    if (body === null) delete files[path]
    else files[path] = body
  }
  const fs = memoryFs(files)
  const ran: Array<{ file: string; args: string[]; env: Record<string, string | undefined> | undefined }> = []
  const exec = async (file: string, args: readonly string[], opts: { env?: Record<string, string | undefined> } = {}) => {
    ran.push({ file, args: [...args], env: opts.env })
    const code = over.runs && file in over.runs ? over.runs[file]! : fs.exists(file) ? 0 : null
    return answer(code, file.endsWith('node') ? 'v22.12.0\n' : '2.1.330 (Claude Code)\n')
  }
  const spawns: Array<{ file: string; args: string[]; env: Record<string, string>; cwd: string }> = []
  const spawnDetached = (file: string, args: readonly string[], opts: any) => {
    spawns.push({ file, args: [...args], env: opts.env, cwd: opts.cwd })
    return { pid: 7000, exited: Promise.resolve(0) }
  }
  const deps = { platform: 'darwin', fs, exec, env: HELPER, pluginRoot: ROOT, hasTmux: true, hasScript: true, spawnDetached, now: () => T0 + 60_000 }
  return { fs, ran, spawns, deps }
}

type Proof = Awaited<ReturnType<typeof proveStartRecord>>
/** The start of a proof that said yes. */
function startOf(proof: Proof) {
  assert.equal(proof.ok, true, JSON.stringify(proof))
  return (proof as Extract<Proof, { ok: true }>).start
}
/** A proof that said no. */
function noOf(proof: Proof, name: string) {
  assert.equal(proof.ok, false, `${name}: ${JSON.stringify(proof)}`)
  assert.equal('start' in proof, false, name)
  return proof as Extract<Proof, { ok: false }>
}

test('a record that still works is proven by running its node and its claude, and by comparing the account', async () => {
  const w = world()
  const start = startOf(await proveStartRecord(AGENT, recordOf(), w.deps))
  assert.deepEqual(w.ran.map((r) => `${r.file} ${r.args.join(' ')}`), ['/usr/bin/node --version', '/agent/bin/claude --version'])
  assert.equal(start.cwd, '/agents/ava')
  assert.equal(start.nodePath, '/usr/bin/node')
  assert.equal(start.pluginRoot, ROOT, 'the plugin on the computer now, not the one it was started from')
  assert.deepEqual(start.args, ['--keep-alive'])
  // Compared, not assumed: the account of the very environment the start gets is the record's.
  assert.deepEqual(accountIdentityOf(start.env), recordOf().own)
  assert.equal(start.env.PATH, OWN.PATH)
})

test('any no leaves the agent as it is and says which one failed', async () => {
  const cases: Array<[string, Parameters<typeof world>[0], Record<string, unknown>, string, RegExp, Record<string, string>?]> = [
    ['its folder is gone', { files: { '/agents/ava/.bgos-agent-id': null } }, {}, 'folder', /its folder \/agents\/ava is not there any more/],
    ['its folder is another agent\'s now', { files: { '/agents/ava/.bgos-agent-id': '913\n' } }, {}, 'folder', /belongs to agent 913 now/],
    ['the plugin is off the disk', { files: { [`${ROOT}/bin/hoai-core.mjs`]: null, [`${OLD_ROOT}/bin/hoai-core.mjs`]: null } }, {}, 'plugin', /plugin it would start from is not on disk/],
    ['its node file is gone', { files: { '/usr/bin/node': null } }, {}, 'node', /node it runs on \(\/usr\/bin\/node\) does not run any more/],
    ['its node file is there and does not start', { runs: { '/usr/bin/node': 134 } }, {}, 'node', /does not run any more/],
    ['its claude was removed', { files: { '/agent/bin/claude': null } }, {}, 'claude', /Claude Code \(\/agent\/bin\/claude\) does not run any more/],
    ['its claude is there and does not start', { runs: { '/agent/bin/claude': 1 } }, {}, 'claude', /does not run any more/],
    ['its record names no claude', {}, { claude: null }, 'claude', /found no Claude Code/],
    ['it was started under another home folder', {}, { home: '/home/other' }, 'account', /another home folder/],
  ]
  for (const [name, over, recordOver, failed, why] of cases) {
    const w = world(over)
    const proof = noOf(await proveStartRecord(AGENT, recordOf(recordOver), w.deps), name)
    assert.equal(proof.failed, failed, `${name}: ${JSON.stringify(proof)}`)
    assert.match(proof.why, why, name)
  }
})

test('a key the Helper does not hold is a difference, named, and the start is not made with another', async () => {
  for (const [name, helper, expected] of [
    ['no key at all', { PATH: '/usr/bin', HOME }, /ANTHROPIC_API_KEY is missing/],
    ['another key under that name', { PATH: '/usr/bin', HOME, ANTHROPIC_API_KEY: 'sk-ant-key-of-B' }, /ANTHROPIC_API_KEY is missing/],
  ] as const) {
    const w = world()
    const proof = noOf(await proveStartRecord(AGENT, recordOf(), { ...w.deps, env: { ...helper } }), name)
    assert.equal(proof.failed, 'account', name)
    assert.match(proof.why, expected, name)
    assert.equal(proof.why.includes('sk-ant'), false, name)
    // Its folder, its node, its claude and the plugin are all there: a live launcher can still be asked.
    assert.equal(proof.base, true, name)
  }
})

test('with the plugin of the record still there and no newer one known, the record\'s own is what starts', async () => {
  const w = world({ files: { [`${ROOT}/bin/hoai-core.mjs`]: null } })
  const start = startOf(await proveStartRecord(AGENT, recordOf(), { ...w.deps, pluginRoot: null }))
  assert.equal(start.pluginRoot, OLD_ROOT)
})

test('nothing that can start it without a window is a no too', async () => {
  const w = world()
  const proof = noOf(await proveStartRecord(AGENT, recordOf(), { ...w.deps, hasTmux: false, hasScript: false }), 'no window')
  assert.equal(proof.failed, 'window')
  assert.equal(proof.base, true)
})

test('the start is made as it was proven: its node, its arguments, its folder, its account, each as a word of its own', async () => {
  const w = world()
  const record = recordOf()
  const out = await startFromRecord(AGENT, startOf(await proveStartRecord(AGENT, record, w.deps)), w.deps)
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(out.how, 'record-tmux')
  const [spawn] = w.spawns
  assert.equal(spawn!.file, 'tmux')
  // No shell between tmux and the launcher: a shell reads the person's start files, which can set an account.
  assert.deepEqual(spawn!.args.slice(-7), ['-s', 'hoai-912', '-c', '/agents/ava', '/usr/bin/node', `${ROOT}/bin/hoai-core.mjs`, '--keep-alive'])
  assert.equal(spawn!.cwd, '/agents/ava')
  assert.equal(spawn!.env.CLAUDE_CONFIG_DIR, '/accounts/own')
  assert.equal(spawn!.env.ANTHROPIC_API_KEY, KEY)
  assert.equal(spawn!.env[STARTED_FROM_RECORD_ENV], '1')
  assert.equal(JSON.stringify(out).includes(KEY), false, 'the key is in what is logged of the start')
  assert.equal(spawn!.args.join(' ').includes(KEY), false)
})

test('recipeLaunchCommand: tmux and the macOS script get the launcher as separate words; on Linux script runs it under /bin/sh, which reads no start file', () => {
  const base = { assistantId: '912', cwd: '/agents/a b', nodePath: '/usr/bin/node', pluginRoot: ROOT, args: ['--keep-alive'] }
  const tmux = recipeLaunchCommand({ ...base, platform: 'darwin', hasTmux: true, tmuxSocket: 'hoai-912-x' })!
  assert.deepEqual(tmux.args, ['-f', '/dev/null', '-L', 'hoai-912-x', 'new-session', '-d', '-s', 'hoai-912', '-c', '/agents/a b', '/usr/bin/node', `${ROOT}/bin/hoai-core.mjs`, '--keep-alive'])
  const mac = recipeLaunchCommand({ ...base, platform: 'darwin', hasScript: true })!
  assert.deepEqual(mac.args, ['-q', '/dev/null', '/usr/bin/node', `${ROOT}/bin/hoai-core.mjs`, '--keep-alive'])
  const linux = recipeLaunchCommand({ ...base, platform: 'linux', hasScript: true, shell: '/usr/bin/zsh' })!
  assert.deepEqual(linux.args, ['-qc', `SHELL='/usr/bin/zsh'; export SHELL; exec '/usr/bin/node' '${ROOT}/bin/hoai-core.mjs' '--keep-alive'`, '/dev/null'])
  assert.deepEqual(linux.env, { SHELL: '/bin/sh' })
  const bare = recipeLaunchCommand({ ...base, platform: 'linux', hasScript: true })!
  assert.match(bare.args[1]!, /^unset SHELL; exec /)
  const win = recipeLaunchCommand({ ...base, platform: 'win32', cwd: 'C:\\agents\\ava', nodePath: 'C:\\node\\node.exe', pluginRoot: 'C:\\plugin', stateDir: 'C:\\state' })!
  assert.match(win.files![0]!.content, /node\.exe/)
  assert.match(win.files![0]!.content, /--keep-alive/)
  assert.equal(recipeLaunchCommand({ ...base, platform: 'win32', cwd: 'C:\\a', nodePath: 'C:\\node.exe', pluginRoot: 'C:\\p', stateDir: 'C:\\s', args: ['50%'] }), null, 'an argument Windows would rewrite')
})
