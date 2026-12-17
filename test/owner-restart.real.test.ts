/**
 * RESTARTFIX1: the Helper's Restart really restarts an agent whose launcher ignores it, with REAL
 * processes (posix). Agent Cho, 15 Dec 2026: the plugin on disk was 0.92.30, its launcher was a 0.91.7
 * copy that stops reading restart markers after three in an hour, and the old daemon stayed alive, so
 * three presses of Restart wrote three markers and restarted nothing.
 *
 * RESTARTFIX5: the Restart works from the agent's own start record, so the launcher stand in writes one
 * as bin/hoai-core.mjs does, and one test runs a launcher that writes none.
 *
 * Every process here is a stand in, a small node script under a scratch folder: a launcher that claims
 * the agent and never reads a marker, a "claude" (node under that argv[0]) and its daemon. No real
 * claude, no real agent, and in the tests without tmux the start the watcher asks tmux for is run
 * directly, as the words tmux would run. The RESTARTFIX3 ones run a real tmux, on a server
 * of their own (TMUX_TMPDIR), never the one of this computer's user. A signal is delivered only to a
 * process of the scratch folder; any other one is recorded, not sent, and fails the test.
 *
 * Run: npx tsx --test test/owner-restart.real.test.ts
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'

import { runOwnerRestartJob } from '../lib/watcher-core.mjs'
import { buildLaunchRecipe, readBootClock } from '../lib/agent-inventory.mjs'
import { recordedTmuxTarget } from '../lib/agent-restart.mjs'
import { RESTART_NOTICE_FILE_NAME, parseRestartNotice } from '../lib/restart-notice.mjs'
import { buildStartRecord } from '../lib/start-record.mjs'
import { nodeExec, nodeFs, nodeSpawnDetached } from '../lib/watcher-bundle.mjs'
import { defaultExecSync } from '../lib/service-supervision.mjs'

const POSIX = process.platform !== 'win32'
const ID = '912'
// Its own in every run. The Helper knows an agent's claude by its session id, on the whole computer: with
// one fixed id, two copies of this file running at once (two lanes, or a reviewer beside the suite) each
// took the other's claude for its own agent's and ended it (the review of round 5, open point 8).
const SID = randomUUID()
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

/**
 * The launcher stand in: claims the agent, starts claude from its OWN folder, brings it back when it
 * ends, never reads a marker. `records`: it records its own start as bin/hoai-core.mjs does
 * (RESTARTFIX5), at its start and again with the number of each claude it starts; an older hoai does not.
 */
const launcherSource = (s: Scratch, version: string, answers: string, records: boolean) => `
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readBootClock } from ${JSON.stringify(new URL('../lib/agent-inventory.mjs', import.meta.url).href)}
import { buildStartRecord, startedByOf } from ${JSON.stringify(new URL('../lib/start-record.mjs', import.meta.url).href)}
const here = dirname(fileURLToPath(import.meta.url))
const boot = readBootClock()
// What it was started with, for the tests on whose account a new session runs.
writeFileSync(${JSON.stringify(s.startedWith)}, JSON.stringify(process.env))
writeFileSync(${JSON.stringify(s.claim)}, JSON.stringify({ pid: process.pid, capabilities: ['relaunch'], startedAt: new Date().toISOString(), ...(boot ? { boot } : {}) }))
const note = (childPid) => {
  if (!${JSON.stringify(records)}) return
  const record = buildStartRecord({
    assistantId: '${ID}', pid: process.pid, childPid, writtenAt: new Date().toISOString(), argv: process.argv, again: [], cwd: process.cwd(),
    node: process.execPath, claude: ${JSON.stringify(s.claude)}, path: process.env.PATH, home: process.env.HOME, supervised: false,
    startedBy: startedByOf(process.env), ownEnv: process.env, sessionEnv: process.env, logins: { off: false, pairingPath: null },
  })
  writeFileSync(${JSON.stringify(s.record)}, JSON.stringify(record), { mode: 0o600 })
}
note(null)
const start = () => {
  const child = spawn(process.execPath, [here + '/claude.mjs', here + '/server.mjs', ${JSON.stringify(s.stateDir)}, ${JSON.stringify(s.pluginState)}, ${JSON.stringify(version)}, ${JSON.stringify(answers)}, '--resume', '${SID}'], { argv0: 'claude', stdio: 'ignore' })
  note(child.pid)
  child.on('exit', () => setTimeout(start, 200))
}
start()
`

type Scratch = ReturnType<typeof scratch>

/** `configDir`: the Claude folder its launcher ran with, which a launcher notes in launch.json. */
function scratch(t: TestContext, configDir: string | null = null) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hoai-owner-restart-')))
  const home = join(root, 'home')
  const folder = join(home, 'hoai-agents', 'cho')
  const stateDir = join(home, '.bgos-agent', ID)
  const pluginRoot = (version: string) => join(home, '.claude', 'plugins', 'cache', 'hoai', 'hoai', version)
  const s = {
    root, home, folder, stateDir, pluginRoot, pluginState: join(home, '.bgos-plugin-state', ID), claim: join(stateDir, 'supervisor.json'),
    marker: join(stateDir, 'restart-requested.json'), startedWith: join(root, 'started-with.json'),
    record: join(stateDir, 'start-record.json'), claude: join(root, 'bin', 'claude'),
    /** What a launcher started by hand gets: this scratch home, and none of the account this test runs under. */
    env: { PATH: process.env.PATH, HOME: home } as Record<string, string | undefined>,
  }
  for (const dir of [folder, stateDir, dirname(s.claude)]) mkdirSync(dir, { recursive: true })
  // The Claude Code its start record names: the Restart runs it (--version) before it ends anything.
  writeFileSync(s.claude, '#!/bin/sh\necho "2.1.330 (Claude Code)"\n', { mode: 0o755 })
  writeFileSync(join(folder, '.bgos-agent-id'), `${ID}\n`)
  writeFileSync(join(home, '.bgos-agent', `credentials-${ID}.json`), '{}')
  writeFileSync(join(stateDir, 'session-id'), `${SID}\n`)
  writeFileSync(
    join(stateDir, 'launch.json'),
    JSON.stringify(buildLaunchRecipe({ assistantId: ID, cwd: folder, argv: ['--x'], installMethod: 'marketplace', pluginRoot: pluginRoot(OLD), node: process.execPath, claudeConfigDir: configDir, startedAt: new Date().toISOString(), pid: 1 })),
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
function pluginAt(s: Scratch, version: string, answers: 'yes' | 'no', records = true) {
  const bin = join(s.pluginRoot(version), 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(dirname(bin), 'package.json'), JSON.stringify({ name: 'claude-channel-bgos', version }))
  writeFileSync(join(bin, 'hoai-core.mjs'), launcherSource(s, version, answers, records))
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
    env: { ...s.env },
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
      // What tmux would run: the words after the folder, as they are, with the environment it was given.
      const [program, ...words] = args.slice(args.indexOf('-c') + 2)
      starts.push([program, ...words].join(' '))
      const child = spawn(program!, words, { cwd: opts.cwd, env: opts.env, detached: true, stdio: 'ignore' })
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
  const oldLauncher = spawn(process.execPath, [oldCore], { cwd: s.folder, stdio: 'ignore', env: s.env })
  await until(() => json(join(s.pluginState, 'agent-state.json'))?.runningVersion === OLD, 'the old daemon')
  await until(() => json(s.record)?.childPid, 'its start record')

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
  // Rule 4: what came back recorded its own start, by the Helper, in the same folder.
  assert.deepEqual([json(s.record).startedBy, json(s.record).cwd], ['helper', s.folder])
  assert.deepEqual(run.stray, [])
})

test("RESTARTFIX8 finding 1: another person's lane and another agent it started run on through a Restart, and a second claude of its own in its folder is ended", { skip: !POSIX, timeout: 90_000 }, async (t) => {
  const s = scratch(t)
  const oldCore = pluginAt(s, OLD, 'no')
  pluginAt(s, CURRENT, 'yes')
  const bin = dirname(oldCore)
  const [lane, other] = [join(s.home, '.bgos-agent', 'people', '7', 'work'), join(s.home, 'hoai-agents', 'bea')]
  for (const dir of [lane, other]) mkdirSync(dir, { recursive: true })
  const idle = join(bin, 'idle.mjs')
  writeFileSync(idle, 'setInterval(() => {}, 1000)\n')
  // A supervisor of its own, as hoai-lane.mjs and hoai-core.mjs are: it runs one claude where it is started.
  const supervisor = `import { spawn } from 'node:child_process'\nspawn(process.execPath, [${JSON.stringify(idle)}], { argv0: 'claude', stdio: 'ignore' })\nsetInterval(() => {}, 1000)\n`
  const [laneScript, otherScript] = [join(bin, 'hoai-lane.mjs'), join(s.root, 'bea-plugin', 'bin', 'hoai-core.mjs')]
  mkdirSync(dirname(otherScript), { recursive: true })
  writeFileSync(laneScript, supervisor)
  writeFileSync(otherScript, supervisor)
  // The connector starts the lane (server.ts); the agent's claude starts the other agent and a claude beside itself.
  writeFileSync(join(bin, 'server.mjs'), `import { spawn } from 'node:child_process'\n${DAEMON}\nspawn(process.execPath, [${JSON.stringify(laneScript)}], { cwd: ${JSON.stringify(lane)}, detached: true, stdio: 'ignore' }).unref()\n`)
  writeFileSync(join(bin, 'claude.mjs'), `${CLAUDE}\nspawn(process.execPath, [${JSON.stringify(otherScript)}], { cwd: ${JSON.stringify(other)}, detached: true, stdio: 'ignore' })\nspawn(process.execPath, [${JSON.stringify(idle)}, 'beside'], { argv0: 'claude', stdio: 'ignore' })\n`)
  spawn(process.execPath, [oldCore], { cwd: s.folder, stdio: 'ignore', env: s.env })
  await until(() => json(join(s.pluginState, 'agent-state.json'))?.runningVersion === OLD, 'the old daemon')
  await until(() => json(s.record)?.childPid, 'its start record')
  const pidsOf = (words: (command: string) => boolean) => ours(s.root).filter((p) => words(p.command)).map((p) => p.pid).sort()
  const beside = (command: string) => command.startsWith('claude ') && command.endsWith(' beside')
  const theirs = (command: string) => command.includes(laneScript) || command.includes(otherScript) || (command.startsWith('claude ') && command.endsWith(idle))
  const before = await until(() => { const pids = pidsOf(theirs); return pids.length === 4 && pidsOf(beside).length === 1 ? pids : null }, 'the lane, the other agent and the second claude')

  const run = context(s)
  await runOwnerRestartJob(run.ctx as any, 'rst-1', JOB)

  const terminal = run.posts.at(-1)
  assert.equal(terminal.state, 'done', `${JSON.stringify(terminal)}\n${run.logs.join('\n')}`)
  assert.equal(json(join(s.pluginState, 'agent-state.json')).runningVersion, CURRENT)
  // The old launcher brings its claude back once before it is ended, and that one starts its own set beside these.
  const after = pidsOf(theirs)
  assert.deepEqual(before.filter((pid) => !after.includes(pid)), [], `the lane and the other agent are the same processes still\n${run.logs.join('\n')}`)
  assert.deepEqual(pidsOf(beside), [], 'the second claude of its own in its folder is ended')
  assert.deepEqual(run.stray, [])
})

test('RESTARTFIX8 finding 2, RESTARTFIX9 finding 1: a login is chosen that a start cannot use (CLAUDE.md is a link, settings.json is broken, its .claude.json is damaged), and the agent runs on untouched', { skip: !POSIX, timeout: 180_000 }, async (t) => {
  // The real check on the real disk, through the whole job: nothing of it is handed in here.
  const breaks: Array<[string, (own: string, login: string) => void, RegExp, string]> = [
    ['.claude.json is cut short', (_own, login) => writeFileSync(join(login, '.claude.json'), '{ "oauthAccount": { "emailAddress": '), /^not back: the restart failed \(\S+\/helper-accounts\/\S+\/\.claude\.json cannot be read, so every new start/, 'login_files'],
    ['.claude.json is empty', (_own, login) => writeFileSync(join(login, '.claude.json'), ''), /^not back: the restart failed \(\S+\/helper-accounts\/\S+\/\.claude\.json cannot be read, so every new start/, 'login_files'],
    ['CLAUDE.md is a link', (own) => {
      writeFileSync(join(own, '..', 'dotfiles-CLAUDE.md'), '# my rules\n')
      symlinkSync(join(own, '..', 'dotfiles-CLAUDE.md'), join(own, 'CLAUDE.md'))
    }, /^not back: the restart failed \(\S+\/\.claude\/CLAUDE\.md is a link or a folder, not a plain file, so every new start/, 'login_instructions'],
    ['settings.json is broken', (own) => writeFileSync(join(own, 'settings.json'), '{ "permissions": '), /^not back: the restart failed \(\S+\/\.claude\/settings\.json cannot be read as settings, so every new start/, 'login_settings'],
  ]
  for (const [name, breakIt, message, what] of breaks) {
    const s = scratch(t)
    const core = pluginAt(s, CURRENT, 'yes')
    const own = join(s.home, '.claude')
    const id = randomUUID()
    const accounts = join(s.home, '.bgos-agent', 'helper-accounts')
    mkdirSync(join(accounts, id), { recursive: true, mode: 0o700 })
    mkdirSync(join(s.home, '.bgos-agent', 'watcher'), { recursive: true })
    const machine = { machineId: 'machine-12345', pairingId: 23, backendUrl: 'http://127.0.0.1:1' }
    writeFileSync(join(s.home, '.bgos-agent', 'watcher', 'credentials.json'), JSON.stringify(machine))
    writeFileSync(join(s.home, '.bgos-agent', `credentials-${ID}.json`), JSON.stringify({ assistantId: Number(ID), userId: 'owner', pairingId: 13, backendUrl: machine.backendUrl }))
    writeFileSync(join(accounts, 'registry.json'), JSON.stringify({ version: 1, ...machine, ownerUserId: 'owner', accounts: [{ id, label: 'Account A' }], targets: { [ID]: { pairingId: 13, choice: id } } }))
    breakIt(own, join(accounts, id))
    const login = () => readdirSync(join(accounts, id)).map((name) => [name, readFileSync(join(accounts, id, name), 'utf8')])
    const asItWas = login()
    const launcher = spawn(process.execPath, [core], { cwd: s.folder, stdio: 'ignore', env: s.env })
    await until(() => json(join(s.pluginState, 'agent-state.json'))?.runningVersion === CURRENT, 'the daemon')
    await until(() => json(s.record)?.childPid, 'its start record')
    const before = ours(s.root).map((p) => p.pid).sort()

    const run = context(s)
    await runOwnerRestartJob(run.ctx as any, 'rst-1', JOB)

    const terminal = run.posts.at(-1)
    const all = `${name}: ${JSON.stringify(terminal)}\n${run.logs.join('\n')}`
    assert.equal(terminal.state, 'failed', all)
    assert.match(terminal.message, message, all)
    assert.deepEqual(ours(s.root).map((p) => p.pid).sort(), before, `what ran still runs: ${all}`)
    assert.equal(launcher.exitCode === null && launcher.signalCode === null, true, all)
    assert.deepEqual([run.starts, existsSync(s.marker), login()], [[], false, asItWas], `nobody was asked, and nothing was written to the login: ${all}`)
    const notice = parseRestartNotice(readFileSync(join(s.stateDir, RESTART_NOTICE_FILE_NAME), 'utf8'))
    assert.deepEqual([notice?.reason, notice?.what], ['not_started', [what]], all)
    assert.deepEqual(run.stray, [])
  }
})

test('RESTARTFIX5: an agent whose launcher recorded no start is left running, exactly as it was, and the owner is told why', { skip: !POSIX, timeout: 90_000 }, async (t) => {
  const s = scratch(t)
  // An older hoai: it runs the agent and writes no start record.
  const oldCore = pluginAt(s, OLD, 'no', false)
  pluginAt(s, CURRENT, 'yes')
  const oldLauncher = spawn(process.execPath, [oldCore], { cwd: s.folder, stdio: 'ignore', env: s.env })
  await until(() => json(join(s.pluginState, 'agent-state.json'))?.runningVersion === OLD, 'the old daemon')
  const before = ours(s.root).map((p) => p.pid).sort()

  const run = context(s)
  const sent: string[] = []
  const kill = run.ctx.kill
  run.ctx.kill = (pid: number, signal: string) => {
    sent.push(`${signal} ${pid}`)
    return kill(pid, signal)
  }
  await runOwnerRestartJob(run.ctx as any, 'rst-1', JOB)

  const terminal = run.posts.at(-1)
  assert.equal(terminal.state, 'failed', `${JSON.stringify(terminal)}\n${run.logs.join('\n')}`)
  assert.equal(terminal.message, 'This agent started before the Helper could record how; restart it once by hand')
  assert.deepEqual(sent, [], 'no signal, not even a wake')
  assert.deepEqual(run.starts, [])
  assert.equal(existsSync(s.marker), false, 'its launcher was not asked')
  assert.deepEqual(ours(s.root).map((p) => p.pid).sort(), before, 'what ran still runs')
  assert.equal(oldLauncher.exitCode === null && oldLauncher.signalCode === null, true)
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

test("RESTARTFIX4 finding 1, under the start record: the agent comes back under its own account and key, never those of a tmux server that already runs or of the Helper", { skip: !HAS_TMUX, timeout: 180_000 }, async (t) => {
  const both = { CLAUDE_CONFIG_DIR: '/accounts/own', ANTHROPIC_API_KEY: 'key-of-the-agent', ANTHROPIC_BASE_URL: 'https://gateway.example.test/a b' }
  // `holds`: what the Helper's own environment holds of the agent's keys (its service was given them).
  const rows: Array<{ name: string; own: Record<string, string>; leftover: boolean; holds: Record<string, string>; back: boolean }> = [
    { name: 'it has neither', own: {}, leftover: false, holds: {}, back: true },
    { name: 'it has neither, and its old tmux session is left over', own: {}, leftover: true, holds: {}, back: true },
    { name: 'it has both, and the Helper holds the very same key and gateway', own: both, leftover: false, holds: { ANTHROPIC_BASE_URL: both.ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY: both.ANTHROPIC_API_KEY }, back: true },
    // RESTARTFIX5 finding 2: a key is never read out of the process list, so this one cannot be handed on.
    { name: 'it has both, and the Helper holds another key: it is left as it is', own: both, leftover: false, holds: {}, back: false },
  ]
  for (const row of rows) {
    await t.test(row.name, async (t) => {
      const s = scratch(t, row.own.CLAUDE_CONFIG_DIR ?? null)
      const oldCore = pluginAt(s, OLD, 'no')
      pluginAt(s, CURRENT, 'yes')
      const run = realTmux(t, s)
      // Somebody else's tmux server, started with their account and key, is there first.
      const theirs = { CLAUDE_CONFIG_DIR: '/accounts/B', ANTHROPIC_API_KEY: 'key-of-B', ANTHROPIC_AUTH_TOKEN: 'token-of-B' }
      assert.equal(spawnSync('tmux', ['new-session', '-d', '-s', 'theirs', 'sleep 300'], { env: { ...run.ctx.env, ...theirs } }).status, 0)
      if (row.leftover) {
        run.tmux('new-session', '-d', '-s', `hoai-${ID}`, '-c', s.folder, `env -u CLAUDE_CONFIG_DIR -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN '${process.execPath}' '${oldCore}'`)
        run.tmux('new-window', '-d', '-t', `=hoai-${ID}:`, 'sleep 300')
      } else spawn(process.execPath, [oldCore], { cwd: s.folder, stdio: 'ignore', env: { ...s.env, ...row.own } })
      await until(() => json(join(s.pluginState, 'agent-state.json'))?.runningVersion === OLD, 'the old daemon')
      await until(() => json(s.record)?.childPid, 'its start record')
      const pick = () => Object.fromEntries(ACCOUNT_KEYS.map((key) => [key, json(s.startedWith)?.[key] ?? null]))
      const before = pick()
      assert.equal(before.ANTHROPIC_API_KEY, row.own.ANTHROPIC_API_KEY ?? null, 'control: what the old session ran with')
      const ran = ours(s.root).map((p) => p.pid).sort()
      // The Helper itself runs with a third account.
      Object.assign(run.ctx.env, { CLAUDE_CONFIG_DIR: join(s.home, '.claude'), ANTHROPIC_API_KEY: 'key-of-the-helper', ...row.holds })

      await runOwnerRestartJob(run.ctx as any, 'rst-1', JOB)

      const terminal = run.posts.at(-1)
      const all = `${JSON.stringify(terminal)}\n${run.logs.join('\n')}`
      if (row.back) {
        assert.equal(terminal.state, 'done', all)
        assert.equal(json(join(s.pluginState, 'agent-state.json')).runningVersion, CURRENT)
        assert.equal(run.starts.length, 1, all)
      } else {
        assert.equal(terminal.state, 'failed', all)
        assert.match(terminal.message, /the Helper cannot start it as the account it runs as \(.*ANTHROPIC_API_KEY is missing.*\), so its old session was left as it is$/, all)
        assert.deepEqual(run.starts, [], all)
        assert.deepEqual(ours(s.root).map((p) => p.pid).sort(), ran, `what ran still runs: ${all}`)
      }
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
  const stamped = new Date(Date.now() - 20_000).toISOString()
  writeFileSync(s.claim, JSON.stringify({ pid: bystander.pid, capabilities: ['relaunch'], startedAt: stamped, ...(boot ? { boot: { ...boot, uptimeMs: boot.uptimeMs - 20_000 } } : {}) }))
  // And the start record this agent's own launcher wrote under that number, before the restart.
  writeFileSync(s.record, JSON.stringify(buildStartRecord({
    assistantId: ID, pid: bystander.pid, childPid: null, writtenAt: stamped, argv: [process.execPath, join(s.pluginRoot(CURRENT), 'bin', 'hoai-core.mjs')], again: [],
    cwd: s.folder, node: process.execPath, claude: s.claude, path: s.env.PATH, home: s.home, supervised: false, startedBy: 'person', ownEnv: s.env, sessionEnv: s.env,
  })))

  const run = context(s)
  await runOwnerRestartJob(run.ctx as any, 'rst-1', JOB)

  assert.equal(bystander.exitCode === null && bystander.signalCode === null, true, `the other agent's launcher still runs\n${run.logs.join('\n')}`)
  assert.equal(run.logs.some((line) => line.includes(`SIGTERM to launcher ${bystander.pid}`)), false)
  assert.deepEqual(run.starts, [], 'nothing started beside a launcher that could not be proven')
  const terminal = run.posts.at(-1)
  assert.equal(terminal.state, 'failed', `${JSON.stringify(terminal)}\n${run.logs.join('\n')}`)
  // That process is not proven to be this agent's launcher: unknown is not yes, so nothing is done.
  assert.equal(terminal.message, 'the Helper could not be sure which program is its launcher, so it did nothing')
  assert.equal(existsSync(s.marker), false, 'and the other launcher was not asked to restart either')
  assert.deepEqual(run.stray, [])
})
