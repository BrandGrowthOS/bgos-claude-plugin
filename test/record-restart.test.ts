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

import { CHOSEN_BRAIN_ASK_MS, NODE_FLOOR, chosenBrainNow, nodeVersionRuns, otherClaudeInFolder, proveStartRecord, recipeLaunchCommand, startFromRecord } from '../lib/agent-restart.mjs'
import { brainFingerprint } from '../lib/claude-code-brain.mjs'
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
  // RESTARTFIX7: a pairing file the agent is pointed at names nobody to the launcher that keeps it
  // running (bin/hoai-core.mjs superviseAssistantId counts the pairing files of this computer, whatever
  // BGOS_CREDENTIALS_PATH says). The record hands that path on now, and it must not pass for a name:
  // neither the record's, nor one the Helper has itself.
  const pointed = recordOf({ logins: { off: false, pairingPath: '/pairings/912.json' } })
  /** The saved logins give its own login: this test is about the folder. */
  const ownLogin = { checkAccountStart: () => {} }
  const byRecord = noOf(await proveStartRecord(AGENT, pointed, { ...two.deps, ...ownLogin }), 'pointed at a pairing file by its record')
  assert.deepEqual([byRecord.failed, byRecord.base], ['unnamed', true])
  const byHelper = noOf(await proveStartRecord(AGENT, recordOf(), { ...two.deps, env: { ...HELPER, BGOS_CREDENTIALS_PATH: '/pairings/helper.json' } }), 'the Helper is pointed at one')
  assert.equal(byHelper.failed, 'unnamed')
  startOf(await proveStartRecord(AGENT, pointed, { ...world({ files: unnamed }).deps, ...ownLogin }))
  // The one agent paired here has to be this one: with none, or only another, what a launcher started
  // there takes itself for is not this agent.
  const none = noOf(await proveStartRecord(AGENT, pointed, { ...world({ files: { ...unnamed, [`${HOME}/.bgos-agent/credentials-912.json`]: null } }).deps, ...ownLogin }), 'no pairing file of its own')
  assert.deepEqual([none.failed, none.base], ['unnamed', true])
  assert.equal(none.why, 'its folder /agents/ava does not say which agent it is, and no agent has a pairing file of its own on this computer, so a new start there would not know it is this agent')
  const another = noOf(await proveStartRecord(AGENT, recordOf(), world({ files: { ...unnamed, [`${HOME}/.bgos-agent/credentials-912.json`]: null, [`${HOME}/.bgos-agent/credentials-913.json`]: '{}' } }).deps), 'only another agent is paired')
  assert.equal(another.failed, 'unnamed')
  assert.equal(another.why, 'its folder /agents/ava does not say which agent it is, and the one agent paired on this computer is another one (913), so a new start there would not know it is this agent')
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
  const processes: Array<{ pid: number; ppid: number; command: string; startedAtMs: number | null; uid?: number }> = [
    { pid: 400, ppid: 1, command: 'node /plugins/hoai/0.92.32/bin/hoai-core.mjs --keep-alive', startedAtMs: 1_000 },
    { pid: 500, ppid: 400, command: 'claude --resume 11111111-2222-4333-8444-555555555555', startedAtMs: 2_000 },
    { pid: 501, ppid: 500, command: 'claude --print sub', startedAtMs: 3_000 },
    { pid: 600, ppid: 1, command: 'claude', startedAtMs: 2_500 },
    { pid: 700, ppid: 1, command: '/usr/local/bin/claude --resume x', startedAtMs: 2_500 },
    { pid: 800, ppid: 1, command: 'tail -f /agents/ava/claude.log', startedAtMs: 2_500 },
    { pid: 900, ppid: 1, command: 'node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js', startedAtMs: 2_500 },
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
  // RESTARTFIX7 finding 4: "its own" is what the ending of its session would end, by the same rule
  // (ownClaudesBelow): a claude below its own that is older than its "parent" was not started by it
  // (the computer handed the number out again), and one whose start cannot be read proves nothing.
  // Either would be left running by the Restart, so either is a no.
  const without600 = processes.filter((p) => p.pid !== 600)
  assert.equal(await ask({ processes: without600.map((p) => (p.pid === 501 ? { ...p, startedAtMs: 1_500 } : p)) }), 501, 'older than the claude it sits under')
  assert.equal(await ask({ processes: without600.map((p) => (p.pid === 501 ? { ...p, startedAtMs: null } : p)) }), 501, 'its start was not read')
  // One level further down, through a shell: still its own.
  const deeper = [...without600, { pid: 510, ppid: 501, command: '/bin/zsh -c claude -p x', startedAtMs: 3_500 }, { pid: 511, ppid: 510, command: 'claude -p x', startedAtMs: 3_600 }]
  cwds[511] = '/agents/ava'
  assert.equal(await ask({ processes: deeper }), null)
  // RESTARTFIX8: through another supervisor it is that one's session, which no Restart of this agent ends.
  for (const script of ['hoai-core.mjs --keep-alive', 'hoai-lane.mjs run']) {
    assert.equal(await ask({ processes: deeper.map((p) => (p.pid === 510 ? { ...p, command: `node /plugins/hoai/0.92.38/bin/${script}` } : p)) }), 511, script)
  }
  delete cwds[511]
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

// -- RESTARTFIX7 ----------------------------------------------------------------------------------------

test('RESTARTFIX7 finding 3: the proof asks the saved logins what the next start would take, as a launcher started from the record would', async () => {
  // RESTARTFIX9: one question, whether that start can use its login at all (lib/helper-account-launch.mjs
  // checkAccountStart). That the login is there was a question of its own before.
  const asked: Array<Record<string, unknown>> = []
  const note = ({ home, env, assistantId, launchEnv }: any) => void asked.push({ home, env, assistantId, launchEnv })
  const refuses = (q: any) => {
    note(q)
    throw Object.assign(new Error('account_profile_unavailable'), { part: 'login', words: 'it is gone' })
  }
  const said = { off: false, pairingPath: null }
  // A login that can be used: proven, and the question is the launcher's own, about this agent.
  startOf(await proveStartRecord(AGENT, recordOf({ logins: said }), { ...world().deps, home: HOME, checkAccountStart: note }))
  assert.deepEqual(asked, [{ home: HOME, env: { CLAUDE_CONFIG_DIR: '/accounts/own' }, assistantId: '912', launchEnv: { CLAUDE_CONFIG_DIR: '/accounts/own' } }])
  // The pairing file it was pointed at is part of the question: a choice is for one pairing.
  asked.length = 0
  startOf(await proveStartRecord(AGENT, recordOf({ logins: { off: false, pairingPath: '/pairings/912.json' } }), { ...world().deps, home: HOME, checkAccountStart: note }))
  assert.deepEqual(asked.map((q) => q.env), [{ CLAUDE_CONFIG_DIR: '/accounts/own', BGOS_CREDENTIALS_PATH: '/pairings/912.json' }])
  // The chosen login is gone: a no, and no launcher is asked either, as every start of its claude would refuse.
  const w = world()
  const proof = noOf(await proveStartRecord(AGENT, recordOf({ logins: said }), { ...w.deps, home: HOME, checkAccountStart: refuses }), 'the login is gone')
  assert.deepEqual([proof.failed, proof.base, proof.names], ['login', false, []])
  assert.equal(proof.why, 'the Claude login chosen for it is not on this computer any more, so every new start of it would stop; choose a login for it in the app, then press Restart again')
  assert.deepEqual(w.spawns, [])
  // A launcher with the saved logins switched off never looks at them, and neither does its proof. Nor
  // for a record that says nothing of them (RESTARTFIX5).
  asked.length = 0
  startOf(await proveStartRecord(AGENT, recordOf({ logins: { off: true, pairingPath: null } }), { ...world().deps, home: HOME, checkAccountStart: refuses }))
  startOf(await proveStartRecord(AGENT, recordOf(), { ...world().deps, home: HOME, checkAccountStart: refuses }))
  assert.deepEqual(asked, [])
  // A no that a start by anybody meets comes before one that only the Helper's own start meets: with the
  // login gone AND a key the Helper does not hold, the launcher is not asked.
  const both = noOf(await proveStartRecord(AGENT, recordOf({ logins: said }), { ...world().deps, env: { PATH: '/usr/bin', HOME }, home: HOME, checkAccountStart: refuses }), 'both')
  assert.deepEqual([both.failed, both.base], ['login', false])
})

test('RESTARTFIX7 points 5 and 6: an agent on a provider is proven only when the server says which service it runs on', async () => {
  const FP = 'provider:0123456789abcdef0123456789abcdef'
  const NOTE = `${STATE}/brain-applied.json`
  const provider = `${JSON.stringify({ fingerprint: FP, source: 'provider', version: 3 })}\n`
  const account = `${JSON.stringify({ fingerprint: 'account', source: 'account', version: 1 })}\n`
  const down = { ok: false as const, reason: 'status-500', denied: false }
  const refused = { ok: false as const, reason: 'status-401', denied: true }
  const prove = (files: Record<string, string | null>, chosenBrain: unknown, recordOver: Record<string, unknown> = {}) => proveStartRecord(AGENT, recordOf(recordOver), { ...world({ files }).deps, chosenBrain: chosenBrain as any })
  // The server answers: proven, whichever service it names (which one is held to after the start).
  startOf(await prove({ [NOTE]: provider }, { ok: true, provider: FP }))
  startOf(await prove({ [NOTE]: provider }, { ok: true, provider: null }))
  // It does not: a launcher started now would start nothing. Its own live launcher holds its bridge and may still be asked.
  const silent = noOf(await prove({ [NOTE]: provider }, down), 'the server is down')
  assert.deepEqual([silent.failed, silent.base], ['provider', true])
  assert.equal(silent.why, 'the server did not say which service it runs on, and without that a new start of it would stop; press Restart again in a minute')
  // It refuses: that ends a live launcher's bridge as well, so nobody is asked.
  const no = noOf(await prove({ [NOTE]: provider }, refused), 'the server refuses')
  assert.deepEqual([no.failed, no.base], ['provider', false])
  assert.match(no.why, /^the server refuses to say which service it runs on/)
  // What makes it a provider agent: its launcher's note of the last start, or the record of the claude that runs.
  noOf(await prove({ [NOTE]: account }, down, { provider: FP, sessionEnv: { ...OWN, HOAI_PROVIDER_BRIDGE: '1', ANTHROPIC_AUTH_TOKEN: 'hoai-local-1', ANTHROPIC_BASE_URL: 'http://127.0.0.1:4001' } }), 'its claude runs on a provider')
  // An agent on its Claude account starts on that account whatever the server says, or does not say.
  for (const answer of [down, refused, null, undefined]) {
    startOf(await prove({ [NOTE]: account }, answer))
    startOf(await prove({}, answer))
  }
  // A note that is there and cannot be read stops every launcher, a live one too.
  for (const junk of ['{', JSON.stringify({ fingerprint: FP }), '']) {
    const unread = noOf(await prove({ [NOTE]: junk }, { ok: true, provider: FP }), `note ${junk}`)
    assert.deepEqual([unread.failed, unread.base], ['service_note', false], junk)
    assert.match(unread.why, /brain-applied\.json in its state folder\) cannot be read/)
  }
})

test("RESTARTFIX7 point 5: the question is the launcher's own, with the agent's own pairing, and only a fingerprint is kept of the answer", async () => {
  const KEY_OF_PROVIDER = 'sk-or-v1-the-key-of-the-provider-0123456789'
  const TOKEN = 'pairing-secret-of-agent-912'
  const brain = { source: 'provider', provider: 'openrouter', providerName: 'OpenRouter', baseUrl: 'https://openrouter.ai/api', format: 'anthropic', key: KEY_OF_PROVIDER, modelId: 'vendor/model-x', modelName: 'Model X', version: 3 }
  const creds = (id: number, token = TOKEN) => JSON.stringify({ assistantId: id, pairingToken: token, backendUrl: 'https://api.example.test' })
  const calls: Array<{ url: string; headers: Record<string, string>; redirect?: string }> = []
  const server = (status: number, body: unknown) => (async (url: string, init: any) => {
    calls.push({ url: String(url), headers: init.headers, redirect: init.redirect })
    return { status, ok: status >= 200 && status < 300, json: async () => body }
  }) as any
  const ask = (files: Record<string, string>, fetch: unknown, over: Record<string, unknown> = {}) => chosenBrainNow({ assistantId: '912', home: HOME, fs: memoryFs(files), fetch: fetch as any, env: {}, ...over })
  const own = { [`${HOME}/.bgos-agent/credentials-912.json`]: creds(912) }

  const named = await ask(own, server(200, brain))
  assert.deepEqual(named, { ok: true, provider: brainFingerprint(brain as any) })
  assert.match((named as any).provider, /^provider:[0-9a-f]{32}$/)
  assert.equal(JSON.stringify(named).includes(KEY_OF_PROVIDER), false, 'the key of the provider is kept nowhere')
  assert.deepEqual(calls, [{ url: 'https://api.example.test/api/v1/integrations/claude-code-brain?assistantId=912', headers: { 'X-BGOS-Pairing': TOKEN, Accept: 'application/json' }, redirect: 'error' }])
  // Its Claude account is an answer too.
  assert.deepEqual(await ask(own, server(200, { source: 'account', version: 1 })), { ok: true, provider: null })

  // Which pairing: the file its record says it was pointed at, and no other; else its own file, else the old shared one.
  calls.length = 0
  await ask({ ...own, '/pairings/912.json': creds(912, 'the-other-owners-pairing') }, server(200, brain), { pairingPath: '/pairings/912.json' })
  assert.equal(calls[0]!.headers['X-BGOS-Pairing'], 'the-other-owners-pairing')
  assert.deepEqual(await ask(own, server(200, brain), { pairingPath: '/pairings/gone.json' }), { ok: false, reason: 'no-pairing', denied: true }, 'never another pairing than the one it was started with')
  calls.length = 0
  await ask({ [`${HOME}/.bgos-agent/credentials.json`]: creds(912, 'the-shared-one') }, server(200, brain))
  assert.equal(calls[0]!.headers['X-BGOS-Pairing'], 'the-shared-one')
  // A pairing of another agent is nobody's to ask with.
  calls.length = 0
  assert.deepEqual(await ask({ [`${HOME}/.bgos-agent/credentials-912.json`]: creds(913) }, server(200, brain)), { ok: false, reason: 'no-pairing', denied: true })
  assert.deepEqual(calls, [])

  // No answer is no answer: a refusal is told apart from a server that is down, and nothing throws.
  assert.deepEqual(await ask(own, server(500, {})), { ok: false, reason: 'status-500', denied: false })
  assert.deepEqual(await ask(own, server(401, {})), { ok: false, reason: 'status-401', denied: true })
  assert.deepEqual(await ask(own, server(200, { source: 'provider' })), { ok: false, reason: 'malformed', denied: false })
  assert.deepEqual(await ask(own, async () => { throw new Error('offline') }), { ok: false, reason: 'unreachable', denied: false })
  assert.deepEqual(await ask(own, undefined, { fetch: null }), { ok: false, reason: 'no-fetch', denied: false })
  const throwing = { readFile: () => { throw new Error('EACCES') } }
  assert.deepEqual(await chosenBrainNow({ assistantId: '912', home: HOME, fs: throwing as any, fetch: server(200, brain), env: {} }), { ok: false, reason: 'no-pairing', denied: true })
  // The answer may take only as long as the caller has: a question asked late in a job is cut off in
  // time, and by default it gets the launcher's own wait.
  assert.equal(CHOSEN_BRAIN_ASK_MS, 5_000)
  const never = ((_url: string, init: any) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))))) as any
  const before = Date.now()
  assert.deepEqual(await ask(own, never, { timeoutMs: 30 }), { ok: false, reason: 'unreachable', denied: false })
  assert.ok(Date.now() - before < 2_000, `cut off after ${Date.now() - before} ms`)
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
