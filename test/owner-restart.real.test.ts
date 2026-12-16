/**
 * RESTARTFIX1: the Helper's Restart really restarts an agent whose launcher ignores it, with REAL
 * processes (posix). Agent Cho, 15 Dec 2026: the plugin on disk was 0.92.30, its launcher was a 0.91.7
 * copy that stops reading restart markers after three in an hour, and the old daemon stayed alive, so
 * three presses of Restart wrote three markers and restarted nothing.
 *
 * Every process here is a stand in, a small node script under a scratch folder: a launcher that claims
 * the agent and never reads a marker, a "claude" (node under that argv[0]) and its daemon. No real
 * claude, no real agent, and in the first two tests no tmux: the start the watcher asks tmux for runs
 * there through `sh -c`, the command tmux would run. The RESTARTFIX3 ones run a real tmux, on a server
 * of their own (TMUX_TMPDIR), never the one of this computer's user. A signal is delivered only to a
 * process of the scratch folder; any other one is recorded, not sent, and fails the test.
 *
 * Run: npx tsx --test test/owner-restart.real.test.ts
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'

import { runOwnerRestartJob } from '../lib/watcher-core.mjs'
import { buildLaunchRecipe, readBootClock } from '../lib/agent-inventory.mjs'
import { recordedTmuxTarget } from '../lib/agent-restart.mjs'
import { nodeExec, nodeFs, nodeSpawnDetached } from '../lib/watcher-bundle.mjs'
import { defaultExecSync } from '../lib/service-supervision.mjs'

const POSIX = process.platform !== 'win32'
const ID = '912'
const SID = '8c1f0000-0000-4000-8000-0000000000c0'
const OLD = '0.91.7'
const CURRENT = '0.92.30'

/** The daemon stand in: publishes its state, answers the Helper's question only when it is told to, ends with its claude. */
const DAEMON = `
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
const [stateDir, pluginState, version, answers] = process.argv.slice(2)
const bootedAt = new Date().toISOString()
mkdirSync(pluginState, { recursive: true })
const tick = () => {
  const at = new Date().toISOString()
  writeFileSync(pluginState + '/agent-state.json', JSON.stringify({ schemaVersion: 1, assistantId: '${ID}', pid: process.pid, claudePid: process.ppid, runningVersion: version, pendingRestartVersion: null, turnInFlight: false, pendingMessages: 0, pendingPermissions: 0, activeOperations: 0, lastActivityAt: at, sessionId: '${SID}', updatedAt: at, turnSignal: 'hooks' }))
  if (answers === 'yes' && existsSync(stateDir + '/probe-requested.json')) {
    unlinkSync(stateDir + '/probe-requested.json')
    writeFileSync(pluginState + '/channel-live.json', JSON.stringify({ firstLiveAt: at, lastLiveAt: at, bootedAt }))
  }
}
tick()
setInterval(tick, 100)
process.stdin.on('end', () => process.exit(0)).resume()
`

/** The claude stand in: starts its daemon and runs until it is ended. */
const CLAUDE = `
import { spawn } from 'node:child_process'
const [daemon, stateDir, pluginState, version, answers] = process.argv.slice(2)
spawn(process.execPath, [daemon, stateDir, pluginState, version, answers], { stdio: ['pipe', 'ignore', 'ignore'] })
setInterval(() => {}, 1000)
`

/** The launcher stand in: claims the agent, starts claude from its OWN folder, brings it back when it ends, never reads a marker. */
const launcherSource = (s: Scratch, version: string, answers: string) => `
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readBootClock } from ${JSON.stringify(new URL('../lib/agent-inventory.mjs', import.meta.url).href)}
const here = dirname(fileURLToPath(import.meta.url))
const boot = readBootClock()
// What it was started with, for the tests on whose account a new session runs.
writeFileSync(${JSON.stringify(s.startedWith)}, JSON.stringify(process.env))
writeFileSync(${JSON.stringify(s.claim)}, JSON.stringify({ pid: process.pid, capabilities: ['relaunch'], startedAt: new Date().toISOString(), ...(boot ? { boot } : {}) }))
const start = () => {
  const child = spawn(process.execPath, [here + '/claude.mjs', here + '/server.mjs', ${JSON.stringify(s.stateDir)}, ${JSON.stringify(s.pluginState)}, ${JSON.stringify(version)}, ${JSON.stringify(answers)}, '--resume', '${SID}'], { argv0: 'claude', stdio: 'ignore' })
  child.on('exit', () => setTimeout(start, 200))
}
start()
`

type Scratch = ReturnType<typeof scratch>

function scratch(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hoai-owner-restart-')))
  const home = join(root, 'home')
  const folder = join(home, 'hoai-agents', 'cho')
  const stateDir = join(home, '.bgos-agent', ID)
  const pluginRoot = (version: string) => join(home, '.claude', 'plugins', 'cache', 'hoai', 'hoai', version)
  const s = { root, home, folder, stateDir, pluginRoot, pluginState: join(home, '.bgos-plugin-state', ID), claim: join(stateDir, 'supervisor.json'), marker: join(stateDir, 'restart-requested.json'), startedWith: join(root, 'started-with.json') }
  for (const dir of [folder, stateDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(folder, '.bgos-agent-id'), `${ID}\n`)
  writeFileSync(join(home, '.bgos-agent', `credentials-${ID}.json`), '{}')
  writeFileSync(join(stateDir, 'session-id'), `${SID}\n`)
  writeFileSync(
    join(stateDir, 'launch.json'),
    JSON.stringify(buildLaunchRecipe({ assistantId: ID, cwd: folder, argv: ['--x'], installMethod: 'marketplace', pluginRoot: pluginRoot(OLD), node: process.execPath, startedAt: new Date().toISOString(), pid: 1 })),
  )
  t.after(async () => {
    // Only this scratch folder's own processes, launchers first (they bring claude back).
    for (let lap = 0; lap < 20; lap++) {
      const left = ours(root).sort((a, b) => Number(b.command.includes('hoai-core.mjs')) - Number(a.command.includes('hoai-core.mjs')))
      if (left.length === 0) break
      for (const { pid } of left) endPid(pid)
      await wait(50)
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  })
  return s
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** This scratch folder's own processes, by the folder on their command line. */
function ours(root: string) {
  return execFileSync('ps', ['-A', '-ww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null && m[2]!.includes(root))
    .map((m) => ({ pid: Number(m[1]), command: m[2]! }))
}

function endPid(pid: number) {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // already gone
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function until<T>(read: () => T | null | undefined | false, what: string, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = read()
    if (value) return value
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`)
    await wait(50)
  }
}

const json = (path: string) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** A plugin root whose launcher, claude and daemon are the stand ins. */
function pluginAt(s: Scratch, version: string, answers: 'yes' | 'no') {
  const bin = join(s.pluginRoot(version), 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(dirname(bin), 'package.json'), JSON.stringify({ name: 'claude-channel-bgos', version }))
  writeFileSync(join(bin, 'hoai-core.mjs'), launcherSource(s, version, answers))
  writeFileSync(join(bin, 'claude.mjs'), CLAUDE)
  writeFileSync(join(bin, 'server.mjs'), DAEMON)
  return join(bin, 'hoai-core.mjs')
}

/** The context the watcher hands the job: the real file system, `ps`, clock and signals, the last three fenced. */
function context(s: Scratch) {
  const posts: any[] = []
  const logs: string[] = []
  const stray: string[] = []
  const starts: string[] = []
  const ctx = {
    client: { progress: async (_rpcId: string, body: any) => void posts.push(body), get: async () => ({ ok: false, status: 404, json: null }) },
    log: (line: string) => void logs.push(line),
    now: Date.now,
    sleep: wait,
    fs: nodeFs(),
    exec: nodeExec(),
    // Only ps: no launchctl or systemctl question about the computer this runs on.
    execSync: (file: string, args: string[]) => (file === 'ps' ? defaultExecSync(file, args) : { code: 1, stdout: '' }),
    env: { PATH: process.env.PATH, HOME: s.home },
    home: s.home,
    platform: process.platform,
    uid: process.getuid!(),
    nodePath: process.execPath,
    hasTmux: true,
    hasScript: false,
    pidAlive: alive,
    kill: (pid: number, signal: string) => {
      if (!ours(s.root).some((p) => p.pid === pid)) {
        // A stand in that ended while ps ran (the daemon ends with its claude) is gone, not somebody else's.
        if (alive(pid)) stray.push(`${signal} ${pid} ${defaultExecSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)]).stdout.trim()}`)
        throw Object.assign(new Error('not a stand in'), { code: 'ESRCH' })
      }
      return process.kill(pid, signal as NodeJS.Signals)
    },
    spawnDetached: (file: string, args: readonly string[], opts: any) => {
      assert.equal(file, 'tmux')
      const command = args.at(-1)!
      starts.push(command)
      const child = spawn('/bin/sh', ['-c', command], { cwd: opts.cwd, detached: true, stdio: 'ignore' })
      child.unref()
      return { pid: child.pid ?? null }
    },
    modules: {
      observeMarketplaceInstall: async () => ({ marketplaceRegistered: true, marketplaceLatest: { version: CURRENT }, installed: { present: true, version: CURRENT, installPath: s.pluginRoot(CURRENT) }, enabled: true }),
    },
    manifest: { pluginRoot: s.pluginRoot(CURRENT) },
    // The same steps as on a computer, in seconds.
    ownerRestartDeadlineMs: 60_000,
    ownerRestartFirstVerifyMs: 4_000,
    sessionEndGraceMs: 1_500,
  }
  return { ctx, posts, logs, stray, starts }
}

const JOB = { op: 'restart_agent', requestedBy: 'owner', targets: [{ assistantId: Number(ID) }] }

test('an old launcher that ignores the marker and keeps the old version up is ended, and the agent starts again from the current plugin', { skip: !POSIX, timeout: 90_000 }, async (t) => {
  const s = scratch(t)
  const oldCore = pluginAt(s, OLD, 'no')
  const newCore = pluginAt(s, CURRENT, 'yes')
  const oldLauncher = spawn(process.execPath, [oldCore], { cwd: s.folder, stdio: 'ignore' })
  await until(() => json(join(s.pluginState, 'agent-state.json'))?.runningVersion === OLD, 'the old daemon')

  const run = context(s)
  const outcome = await runOwnerRestartJob(run.ctx as any, 'rst-1', JOB)

  const terminal = run.posts.at(-1)
  assert.equal(terminal.state, 'done', `${JSON.stringify(terminal)}\n${run.logs.join('\n')}`)
  assert.equal(outcome.state, 'done')
  assert.equal(alive(oldLauncher.pid!) && oldLauncher.exitCode === null && oldLauncher.signalCode === null, false, 'the old launcher is gone')
  assert.deepEqual(ours(s.root).filter((p) => p.command.includes(s.pluginRoot(OLD))), [], 'nothing of the old version runs')
  assert.equal(run.starts.length, 1, 'one start')
  assert.ok(run.starts[0]!.includes(newCore), run.starts[0])
  assert.equal(json(join(s.pluginState, 'agent-state.json')).runningVersion, CURRENT)
  assert.equal(ours(s.root).filter((p) => p.command.startsWith('claude ')).length, 1, 'one session, never two')
  assert.equal(existsSync(s.marker), false, 'no marker left for the new launcher')
  assert.deepEqual(run.stray, [])
})

const HAS_TMUX = POSIX && spawnSync('tmux', ['-V']).status === 0

/** A tmux server of this test's own, with the scratch home's ~/.tmux.conf, and the context that starts through it. */
function realTmux(t: TestContext, s: Scratch, conf = '') {
  // Short: a socket path has about 100 characters.
  const dir = mkdtempSync('/tmp/hoai-tmux-')
  writeFileSync(join(s.home, '.tmux.conf'), conf)
  const run = context(s)
  const env = { ...run.ctx.env, TMUX_TMPDIR: dir }
  const tmux = (...args: string[]) => {
    const out = spawnSync('tmux', args, { env, cwd: s.folder, encoding: 'utf8' })
    return out.status === 0 ? out.stdout.trim().split('\n').filter(Boolean) : []
  }
  t.after(() => {
    tmux('kill-server')
    rmSync(dir, { recursive: true, force: true })
  })
  const spawnReal = nodeSpawnDetached()
  Object.assign(run.ctx, {
    env,
    spawnDetached: (file: string, args: readonly string[], opts: any) => {
      run.starts.push(`${file} ${args.join(' ')}`)
      return spawnReal(file, args, opts)
    },
  })
  return { ...run, tmux, startOld: (core: string) => tmux('new-session', '-d', '-s', `hoai-${ID}`, '-c', s.folder, `'${process.execPath}' '${core}'`) }
}

/** Exactly one session of the agent runs, on the current plugin, in the tmux session its viewer looks for (lib/agent-windows.mjs). */
function assertBackInTmux(s: Scratch, run: ReturnType<typeof realTmux>, newCore: string) {
  const target = recordedTmuxTarget({ assistantId: ID, stateDir: s.stateDir }, nodeFs())!
  assert.equal(target?.session, `hoai-${ID}`)
  const terminal = run.posts.at(-1)
  assert.equal(terminal.state, 'done', `${JSON.stringify(terminal)}\n${run.logs.join('\n')}`)
  assert.equal(json(join(s.pluginState, 'agent-state.json')).runningVersion, CURRENT)
  assert.equal(ours(s.root).filter((p) => p.command.startsWith('claude ')).length, 1, 'one session, never two')
  assert.ok(run.tmux('-L', target.socket, 'list-panes', '-s', '-t', `=${target.session}`, '-F', '#{pane_start_command}').join('\n').includes(newCore))
  assert.deepEqual(run.stray, [])
}

test('RESTARTFIX3 finding 2: what else runs in the old tmux session does not block the start, and is left running', { skip: !HAS_TMUX, timeout: 90_000 }, async (t) => {
  const s = scratch(t)
  const oldCore = pluginAt(s, OLD, 'no')
  const newCore = pluginAt(s, CURRENT, 'yes')
  const run = realTmux(t, s)
  run.startOld(oldCore)
  run.tmux('new-window', '-d', '-t', `=hoai-${ID}:`, 'sleep 300')
  const job = Number(run.tmux('list-panes', '-s', '-t', `=hoai-${ID}`, '-F', '#{pane_pid} #{pane_start_command}').find((line) => line.includes('sleep'))!.split(' ')[0])
  await until(() => json(join(s.pluginState, 'agent-state.json'))?.runningVersion === OLD, 'the old daemon')

  await runOwnerRestartJob(run.ctx as any, 'rst-1', JOB)

  assertBackInTmux(s, run, newCore)
  assert.equal(alive(job), true, 'the other window is a job of the agent, or a person')
  assert.deepEqual(run.tmux('list-sessions', '-F', '#{session_name}'), [`hoai-${ID}`], 'where it was, under the name it had')
})

test('RESTARTFIX3 finding 2: an old tmux session that only holds its dead pane (remain-on-exit) does not block the start',{ skip: !HAS_TMUX, timeout: 90_000 }, async (t) => {
  const s = scratch(t)
  const oldCore = pluginAt(s, OLD, 'no')
  const newCore = pluginAt(s, CURRENT, 'yes')
  const run = realTmux(t, s, 'set -g remain-on-exit on\n')
  run.startOld(oldCore)
  await until(() => json(join(s.pluginState, 'agent-state.json'))?.runningVersion === OLD, 'the old daemon')

  await runOwnerRestartJob(run.ctx as any, 'rst-1', JOB)

  assertBackInTmux(s, run, newCore)
})

const ACCOUNT_KEYS = ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'] as const

test("RESTARTFIX4 finding 1: the agent comes back under its own account and key, never those of a tmux server that already runs or of the Helper", { skip: !HAS_TMUX, timeout: 180_000 }, async (t) => {
  const rows: Array<{ name: string; record: string | null; own: Record<string, string>; leftover: boolean }> = [
    { name: 'it has neither', record: null, own: {}, leftover: false },
    { name: 'it has neither, and its old tmux session is left over', record: null, own: {}, leftover: true },
    { name: 'it has both', record: '/accounts/own', own: { CLAUDE_CONFIG_DIR: '/accounts/own', ANTHROPIC_API_KEY: 'key-of-the-agent', ANTHROPIC_BASE_URL: 'https://gateway.example.test/a b' }, leftover: false },
  ]
  for (const row of rows) {
    await t.test(row.name, async (t) => {
      const s = scratch(t)
      const oldCore = pluginAt(s, OLD, 'no')
      pluginAt(s, CURRENT, 'yes')
      const launch = join(s.stateDir, 'launch.json')
      writeFileSync(launch, JSON.stringify({ ...json(launch), claudeConfigDir: row.record }))
      const run = realTmux(t, s)
      // Somebody else's tmux server, started with their account and key, is there first.
      const theirs = { CLAUDE_CONFIG_DIR: '/accounts/B', ANTHROPIC_API_KEY: 'key-of-B', ANTHROPIC_AUTH_TOKEN: 'token-of-B' }
      assert.equal(spawnSync('tmux', ['new-session', '-d', '-s', 'theirs', 'sleep 300'], { env: { ...run.ctx.env, ...theirs } }).status, 0)
      if (row.leftover) {
        run.tmux('new-session', '-d', '-s', `hoai-${ID}`, '-c', s.folder, `env -u CLAUDE_CONFIG_DIR -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN '${process.execPath}' '${oldCore}'`)
        run.tmux('new-window', '-d', '-t', `=hoai-${ID}:`, 'sleep 300')
      } else spawn(process.execPath, [oldCore], { cwd: s.folder, stdio: 'ignore', env: { PATH: process.env.PATH, HOME: s.home, ...row.own } })
      await until(() => json(join(s.pluginState, 'agent-state.json'))?.runningVersion === OLD, 'the old daemon')
      const pick = () => Object.fromEntries(ACCOUNT_KEYS.map((key) => [key, json(s.startedWith)?.[key] ?? null]))
      const before = pick()
      assert.equal(before.ANTHROPIC_API_KEY, row.own.ANTHROPIC_API_KEY ?? null, 'control: what the old session ran with')
      // The Helper itself runs with a third account.
      Object.assign(run.ctx.env, { CLAUDE_CONFIG_DIR: join(s.home, '.claude'), ANTHROPIC_API_KEY: 'key-of-the-helper' })

      await runOwnerRestartJob(run.ctx as any, 'rst-1', JOB)

      assert.equal(run.posts.at(-1).state, 'done', `${JSON.stringify(run.posts.at(-1))}\n${run.logs.join('\n')}`)
      assert.equal(json(join(s.pluginState, 'agent-state.json')).runningVersion, CURRENT)
      assert.deepEqual(pick(), before)
      assert.equal(ours(s.root).filter((p) => p.command.startsWith('claude ')).length, 1, 'one session, never two')
      // A key is handed over in memory only: not on a command line, in a log line or in what the app is sent.
      const told = [...run.starts, ...run.logs, JSON.stringify(run.posts), ...ours(s.root).map((p) => p.command)].join('\n')
      for (const key of ['key-of-the-agent', 'key-of-B', 'key-of-the-helper']) assert.equal(told.includes(key), false, key)
      assert.deepEqual(run.stray, [])
    })
  }
})

test('RESTARTFIX4 finding 4: a second tmux window that only mentions hoai-core.mjs does not stop the new start', { skip: !HAS_TMUX, timeout: 90_000 }, async (t) => {
  const s = scratch(t)
  const oldCore = pluginAt(s, OLD, 'no')
  const newCore = pluginAt(s, CURRENT, 'yes')
  const run = realTmux(t, s)
  run.startOld(oldCore)
  run.tmux('new-window', '-d', '-t', `=hoai-${ID}:`, `tail -f '${newCore}'`)
  const job = Number(run.tmux('list-panes', '-s', '-t', `=hoai-${ID}`, '-F', '#{pane_pid} #{pane_start_command}').find((line) => line.includes('tail'))!.split(' ')[0])
  await until(() => json(join(s.pluginState, 'agent-state.json'))?.runningVersion === OLD, 'the old daemon')

  await runOwnerRestartJob(run.ctx as any, 'rst-1', JOB)

  assertBackInTmux(s, run, newCore)
  assert.equal(alive(job), true, 'the other window is left running')
})

test("another agent's launcher on this agent's old process number is never signalled, and the owner is told why nothing came back", { skip: !POSIX, timeout: 90_000 }, async (t) => {
  const s = scratch(t)
  pluginAt(s, CURRENT, 'yes')
  // Another agent's launcher, for real a hoai-core.mjs, holding the number this agent's supervisor.json
  // names: the computer restarted and the numbers were handed out again. It started 20 s after that file
  // was stamped, inside the minute of slack the restart's own choice of the marker allows.
  const other = join(s.root, 'other-agent', 'bin', 'hoai-core.mjs')
  mkdirSync(dirname(other), { recursive: true })
  writeFileSync(other, 'setInterval(() => {}, 1000)\n')
  const bystander = spawn(process.execPath, [other], { cwd: s.root, stdio: 'ignore' })
  await until(() => ours(s.root).some((p) => p.pid === bystander.pid), 'the other launcher')
  const boot = readBootClock()
  writeFileSync(s.claim, JSON.stringify({ pid: bystander.pid, capabilities: ['relaunch'], startedAt: new Date(Date.now() - 20_000).toISOString(), ...(boot ? { boot: { ...boot, uptimeMs: boot.uptimeMs - 20_000 } } : {}) }))

  const run = context(s)
  await runOwnerRestartJob(run.ctx as any, 'rst-1', JOB)

  assert.equal(bystander.exitCode === null && bystander.signalCode === null, true, `the other agent's launcher still runs\n${run.logs.join('\n')}`)
  assert.equal(run.logs.some((line) => line.includes(`SIGTERM to launcher ${bystander.pid}`)), false)
  assert.deepEqual(run.starts, [], 'nothing started beside a launcher that could not be proven')
  const terminal = run.posts.at(-1)
  assert.equal(terminal.state, 'failed')
  assert.match(terminal.message, /^not back: restarted via marker, /)
  assert.match(terminal.message, /could not be sure/)
})
