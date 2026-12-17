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

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { NODE_FLOOR, nodeVersionRuns, otherClaudeInFolder, proveStartRecord, recipeLaunchCommand, startFromRecord } from '../lib/agent-restart.mjs'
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

function world(over: { files?: Record<string, string | null>; runs?: Record<string, number | null>; versions?: Record<string, string> } = {}) {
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
    return answer(code, over.versions?.[file] ?? (file.endsWith('node') ? 'v22.12.0\n' : '2.1.330 (Claude Code)\n'))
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

// -- RESTARTFIX6 --------------------------------------------------------------------------------------

const CELLAR = '/opt/homebrew/Cellar/node/26.0.0/bin/node'

test('RESTARTFIX6 finding 4: a node is proven by running it, not by the path in the record', async () => {
  // Homebrew upgraded node: the file the agent ran on is gone, and its PATH finds the new one.
  const upgraded = recordOf({ node: CELLAR, nodeVersion: 'v26.0.0' }, { ...OWN, PATH: '/agent/bin:/opt/homebrew/bin:/usr/bin' })
  const w = world({ files: { '/opt/homebrew/bin/node': '', '/usr/bin/node': null }, versions: { '/opt/homebrew/bin/node': 'v26.1.0\n' } })
  const start = startOf(await proveStartRecord(AGENT, upgraded, w.deps))
  assert.equal(start.nodePath, '/opt/homebrew/bin/node', 'the node its own PATH finds now, and that node is what starts it')
  assert.deepEqual(w.ran.map((r) => `${r.file} ${r.args.join(' ')}`), [`${CELLAR} --version`, '/opt/homebrew/bin/node --version', '/agent/bin/claude --version'])
  // Its PATH finds none: the Helper's own node, run the same way.
  const own = world({ files: { '/usr/bin/node': null, '/helper/node': '' } })
  assert.equal(startOf(await proveStartRecord(AGENT, upgraded, { ...own.deps, nodePath: '/helper/node' })).nodePath, '/helper/node')
  // The recorded node still runs: it is used, whatever else is there, and whatever version it is.
  const kept = world({ files: { [CELLAR]: '', '/opt/homebrew/bin/node': '' }, versions: { [CELLAR]: 'v20.1.0\n' } })
  assert.equal(startOf(await proveStartRecord(AGENT, upgraded, kept.deps)).nodePath, CELLAR)
  assert.deepEqual(kept.ran.map((r) => r.file), [CELLAR, '/agent/bin/claude'])
})

test('finding 4: a node that was not recorded stands in only when it runs and the plugin runs on its version', async () => {
  const upgraded = recordOf({ node: CELLAR, nodeVersion: 'v26.0.0' }, { ...OWN, PATH: '/agent/bin:/opt/homebrew/bin:/usr/bin' })
  for (const [name, over, helperNode] of [
    ['one too old for the plugin', { files: { '/opt/homebrew/bin/node': '', '/usr/bin/node': null }, versions: { '/opt/homebrew/bin/node': 'v18.19.0\n' } }, null],
    ['one that is there and does not start', { files: { '/opt/homebrew/bin/node': '', '/usr/bin/node': null }, runs: { '/opt/homebrew/bin/node': 134 } }, null],
    ['one that answers something that is no version', { files: { '/opt/homebrew/bin/node': '', '/usr/bin/node': null }, versions: { '/opt/homebrew/bin/node': 'node: bad option\n' } }, null],
    ['none anywhere', { files: { '/usr/bin/node': null } }, '/helper/gone/node'],
  ] as const) {
    const w = world(over as any)
    const proof = noOf(await proveStartRecord(AGENT, upgraded, { ...w.deps, nodePath: helperNode }), name)
    assert.equal(proof.failed, 'node', name)
    assert.equal(proof.base, false, `${name}: with no node that runs nothing is asked either`)
    assert.match(proof.why, /does not run any more, and no other node on this computer runs in its place/, name)
  }
  // The floor is the plugin's own (package.json engines), read here so the two cannot drift.
  const engines = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')).engines.node
  assert.equal(engines, `>=${NODE_FLOOR.join('.')}`)
  for (const [said, runs] of [['v22.12.0', true], ['v22.12.1\n', true], ['v22.13.0', true], ['v24.0.0', true], ['v26.0.0', true], ['v22.11.9', false], ['v21.99.99', false], ['v18.20.4', false], ['', false], ['2.1.330 (Claude Code)', false], [null, false]] as const) {
    assert.equal(nodeVersionRuns(said), runs, String(said))
  }
})

test('RESTARTFIX6 finding 3: a folder that names no agent passes only where a launcher started there could tell which one it is', async () => {
  const unnamed = { '/agents/ava/.bgos-agent-id': null, '/agents/ava/notes.md': 'x', [`${HOME}/.bgos-agent/credentials-912.json`]: '{}' }
  // One agent paired on the computer: a launcher there takes it, and so the start is proven.
  startOf(await proveStartRecord(AGENT, recordOf(), world({ files: unnamed }).deps))
  // Two: it cannot tell, and quits. Nothing may be ended for that start.
  const two = world({ files: { ...unnamed, [`${HOME}/.bgos-agent/credentials-913.json`]: '{}' } })
  const proof = noOf(await proveStartRecord(AGENT, recordOf(), two.deps), 'two agents')
  assert.equal(proof.failed, 'unnamed')
  assert.match(proof.why, /^its folder \/agents\/ava does not say which agent it is, and 2 agents are paired on this computer, so a new start there could not tell$/)
  assert.equal(proof.base, true, 'its own launcher knows which agent it is and can still be asked')
  // The Helper's own BGOS_ASSISTANT_ID is never what names it: it is not handed on at all.
  const helperNamed = noOf(await proveStartRecord(AGENT, recordOf(), { ...two.deps, env: { ...HELPER, BGOS_ASSISTANT_ID: '912' } }), 'named by the Helper')
  assert.equal(helperNamed.failed, 'unnamed')
  // Its .mcp.json names it as well as a pin does (a launcher reads both).
  const mcp = (id: string) => JSON.stringify({ mcpServers: { bgos: { command: 'node', args: ['server.ts'], env: { BGOS_ASSISTANT_ID: id } } } })
  startOf(await proveStartRecord(AGENT, recordOf(), world({ files: { ...unnamed, [`${HOME}/.bgos-agent/credentials-913.json`]: '{}', '/agents/ava/.mcp.json': mcp('912') } }).deps))
  const other = noOf(await proveStartRecord(AGENT, recordOf(), world({ files: { ...unnamed, '/agents/ava/.mcp.json': mcp('913') } }).deps), 'mcp names another')
  assert.deepEqual([other.failed, other.base], ['folder', false])
  assert.match(other.why, /belongs to agent 913 now/)
  const both = noOf(await proveStartRecord(AGENT, recordOf(), world({ files: { '/agents/ava/.mcp.json': mcp('913') } }).deps), 'pin and mcp disagree')
  assert.deepEqual([both.failed, both.base], ['folder', false])
  assert.match(both.why, /names two different agents/)
  // Windows: the hidden start is told which agent it starts, so its folder need not say.
  startOf(await proveStartRecord(AGENT, recordOf(), { ...two.deps, platform: 'win32' }))
})

test("RESTARTFIX6 finding 5: a claude in the agent's folder that is not its own is a no, and its own never is", async () => {
  const cwds: Record<number, string> = { 500: '/agents/ava', 501: '/agents/ava', 600: '/agents/ava', 700: '/somewhere/else', 800: '/agents/ava', 900: '/agents/ava' }
  const processes = [
    { pid: 400, ppid: 1, command: 'node /plugins/hoai/0.92.32/bin/hoai-core.mjs --keep-alive' },
    { pid: 500, ppid: 400, command: 'claude --resume 11111111-2222-4333-8444-555555555555' },
    { pid: 501, ppid: 500, command: 'claude --print sub' },
    { pid: 600, ppid: 1, command: 'claude' },
    { pid: 700, ppid: 1, command: '/usr/local/bin/claude --resume x' },
    { pid: 800, ppid: 1, command: 'tail -f /agents/ava/claude.log' },
    { pid: 900, ppid: 1, command: 'node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js' },
  ]
  const asked: string[] = []
  const exec = async (file: string, args: readonly string[]) => {
    asked.push(`${file} ${args.join(' ')}`)
    if (file === 'lsof') {
      const pids = String(args[args.indexOf('-p') + 1]).split(',').map(Number)
      return answer(0, pids.filter((pid) => cwds[pid]).map((pid) => `p${pid}\nfcwd\nn${cwds[pid]}\n`).join(''))
    }
    if (file === 'readlink') {
      const pid = Number(/\/proc\/(\d+)\/cwd/.exec(args[0]!)![1])
      return cwds[pid] ? answer(0, `${cwds[pid]}\n`) : answer(1)
    }
    return answer(null)
  }
  const ask = (over: Record<string, unknown> = {}) => otherClaudeInFolder({ processes, ownPids: [400, 500], cwd: '/agents/ava', platform: 'darwin', exec: exec as any, realpath: (p: string) => p, ...over })
  assert.equal(await ask(), 600, "the person's own claude in its folder")
  assert.equal(asked.at(-1), 'lsof -a -d cwd -p 600,700 -Fn', 'only claudes that are not its own are looked at: never a tail, never a node')
  assert.equal(await ask({ platform: 'linux' }), 600)
  // Its own: the ones named, and whatever runs below them. With its launcher named alone, all of it.
  assert.equal(await ask({ processes: processes.filter((p) => p.pid !== 600) }), null)
  assert.equal(await ask({ ownPids: [400], processes: processes.filter((p) => p.pid !== 600) }), null)
  assert.equal(await ask({ ownPids: [], processes: processes.filter((p) => p.pid !== 600) }), 500, 'nothing named as its own: its claude is a stranger too')
  // A claude somewhere else is nobody's business; one of another user is not looked at.
  assert.equal(await ask({ cwd: '/agents/bea' }), null)
  assert.equal(await ask({ uid: 501, processes: processes.map((p) => (p.pid === 600 ? { ...p, uid: 502 } : { ...p, uid: 501 })) }), null)
  // The folder through a link: compared by its real path too.
  assert.equal(await ask({ cwd: '/link/ava', realpath: (p: string) => (p === '/link/ava' ? '/agents/ava' : p) }), 600)
  // Unknown never blocks, as it does not block a launcher: no listing, a folder that cannot be read, Windows.
  assert.equal(await ask({ processes: null }), null)
  assert.equal(await otherClaudeInFolder({ processes, ownPids: [400, 500], cwd: '/agents/ava', platform: 'darwin', exec: (async () => answer(null)) as any }), null)
  assert.equal(await ask({ platform: 'win32' }), null)

  // In the proof: a no that still leaves its own launcher able to start its claude again.
  const w = world()
  const proof = noOf(await proveStartRecord(AGENT, recordOf(), { ...w.deps, exec: (async (file: string, args: readonly string[], opts: any) => (file === 'lsof' ? exec(file, args) : w.deps.exec(file, args, opts))) as any, processes, ownPids: [400, 500], realpath: (p: string) => p }), 'another claude')
  assert.deepEqual([proof.failed, proof.base], ['other_claude', true])
  assert.match(proof.why, /^another Claude Code is open in its folder, and a new start would wait for that one \(process 600\); close it and press Restart again$/)
})

test('RESTARTFIX6 finding 6: a provider setting the Helper does not hold is a difference, named, and nothing is started as another customer', async () => {
  const bedrock = { PATH: '/agent/bin:/usr/bin', HOME, CLAUDE_CONFIG_DIR: '/accounts/own', CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'client-a', AWS_REGION: 'us-east-1' }
  const helper = { PATH: '/usr/bin:/bin', HOME, CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'client-b', AWS_REGION: 'us-east-1' }
  const proof = noOf(await proveStartRecord(AGENT, recordOf({}, bedrock), { ...world().deps, env: helper }), 'another profile')
  assert.deepEqual([proof.failed, proof.base, proof.names], ['account', true, ['AWS_PROFILE']])
  assert.match(proof.why, /\(AWS_PROFILE is missing\)$/)
  assert.equal(proof.why.includes('client-'), false)
  const start = startOf(await proveStartRecord(AGENT, recordOf({}, bedrock), { ...world().deps, env: { ...helper, AWS_PROFILE: 'client-a' } }))
  assert.deepEqual([start.env.AWS_PROFILE, start.env.AWS_REGION, start.env.CLAUDE_CODE_USE_BEDROCK], ['client-a', 'us-east-1', '1'])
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
