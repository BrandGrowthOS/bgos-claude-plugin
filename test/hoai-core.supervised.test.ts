/**
 * hoai under HOAI_SUPERVISED=1: the launch bin/bgos-agent's run.sh v2 makes
 * (design section 4), where NOBODY is at the terminal.
 *
 * Every path that would wait for a person (a startup screen hoai will not
 * answer, a missing expect that leaves claude on its first screen, a folder
 * that does not say which agent it is, two agents and nothing to choose
 * between them, no identity at all so no pair code was ever given) instead
 * stops with a NAMED exit code and one line in ~/.bgos-agent/<id>/launch-status,
 * so run.sh counts it, `hoai-agent status` shows it, and the agent heals by
 * itself once the cause is fixed. A person-facing hoai is untouched: the same
 * screens still go to `interact` there.
 *
 * Also pinned: the supervised expect script holds a live session with
 * `expect eof` when there is no terminal (no tmux) and relays one with
 * `interact` inside tmux (where /compact is typed in, finding 8), carries the
 * compact state into launch-status, and reads run.sh's fail count for the
 * extra settle; and a supervised launch always resumes THIS agent's pin
 * (finding 7), using the service's own id when the folder declares none.
 *
 * Run: npx tsx --test test/hoai-core.supervised.test.ts
 */

import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { expectBin, tclshBin } from './helpers/gate-expect'
import {
  ACCOUNT_LAUNCH_FILE_NAME,
  EXIT_ALREADY_SUPERVISED,
  EXIT_CHANNEL_UNRESOLVED,
  EXIT_SUPERVISED_GATE,
  EXIT_SUPERVISED_IDENTITY_MISMATCH,
  EXIT_SUPERVISED_NO_EXPECT,
  EXIT_SUPERVISED_SIGNED_OUT,
  EXIT_SUPERVISED_STARTUP_EXIT,
  EXIT_UNATTENDED_NEEDS_PERSON,
  FOLDER_PIN_FILE,
  GATE_LOGIN_ENV,
  LAUNCH_STATUS_FILE_NAME,
  RESTART_MARKER_FILE_NAME,
  SESSION_ID_FILE_NAME,
  SUPERVISOR_FILE_NAME,
  buildGateAutoAcceptExpect,
  hostHasExpect,
  isSupervisedLaunch,
  main,
  readGateBlock,
  superviseClaude,
  supervisedServiceId,
} from '../bin/hoai-core.mjs'

const CLONE_SCRIPT_DIR = '/home/kc/bgos-claude-plugin/bin'
const SUPERVISED = { HOAI_SUPERVISED: '1', HOAI_SUPERVISED_ASSISTANT_ID: '900' }

test('isSupervisedLaunch and supervisedServiceId: exactly "1", and digits only', () => {
  assert.equal(isSupervisedLaunch({ HOAI_SUPERVISED: '1' }), true)
  for (const v of [undefined, '', '0', 'true', 'yes', ' 1x']) assert.equal(isSupervisedLaunch({ HOAI_SUPERVISED: v }), false, String(v))
  assert.equal(supervisedServiceId({ HOAI_SUPERVISED_ASSISTANT_ID: '900' }), '900')
  for (const v of [undefined, '', 'abc', '9 0', '-1', '../x']) assert.equal(supervisedServiceId({ HOAI_SUPERVISED_ASSISTANT_ID: v }), '', String(v))
})

// -- the supervised expect script --------------------------------------------

test('supervised expect script: fail-count settle first, then spawn, trap, the shared block VERBATIM, then a tail that names every failure and never waits for a person', () => {
  const block = readGateBlock()
  const script = buildGateAutoAcceptExpect({
    claudePath: 'claude',
    args: ['--dangerously-skip-permissions', '--resume', 'abc'],
    supervised: { stateDir: '/home/kc/.bgos-agent/900', interactive: false, compact: 'compact=off reason=no-tmux' },
  })
  assert.ok(script.includes(block), 'the shared block, byte for byte')
  const pre = script.slice(0, script.indexOf(block))
  const tail = script.slice(script.indexOf(block) + block.length)
  // run.sh's fail count drives the extra settle (a launch that lost the startup race waits longer next time).
  assert.match(pre, /set hoai_statedir "\/home\/kc\/\.bgos-agent\/900"/)
  assert.match(pre, /set hoai_extra_settle 0/)
  assert.match(pre, /open "\$hoai_statedir\/failcount"/)
  assert.match(pre, /\$hoai_fails >= 5 \? 10 : 2 \* \$hoai_fails/)
  const trapAt = pre.indexOf('trap {catch {exec kill [exp_pid]}')
  assert.ok(trapAt > 0 && pre.indexOf('spawn claude') < trapAt, 'trap after spawn, before the block')
  // The tail presses nothing, writes the measured outcome, and stops on every failure by name.
  assert.doesNotMatch(tail, /\bsend\b/)
  assert.match(tail, /open "\$hoai_statedir\/launch-status" w/)
  assert.match(tail, /append hoai_line \{ compact=off reason=no-tmux\}/)
  // gatefix1: an unanswered gate first gets its wait, then THAT claude is ended by its recorded pid
  // (and the pty closed) before the named exit.
  assert.match(tail, new RegExp(`string match "gate-\\*" \\$hoai_outcome\\]\\} \\{ exit ${EXIT_SUPERVISED_GATE} \\}`))
  const killAt = tail.indexOf('catch {exec kill $hoai_claude_pid}')
  assert.ok(killAt > tail.indexOf('hoai_wait_unanswered $hoai_gate_wait'), 'the wait comes first')
  assert.ok(tail.indexOf('catch {close}', killAt) > killAt && tail.indexOf('catch {close}', killAt) < tail.indexOf(`exit ${EXIT_SUPERVISED_GATE}`))
  assert.match(tail, new RegExp(`"exited-during-startup"\\} \\{ exit ${EXIT_SUPERVISED_STARTUP_EXIT} \\}`))
  assert.match(tail, new RegExp(`"live-but-not-signed-in"\\} \\{ catch \\{close\\}; exit ${EXIT_SUPERVISED_SIGNED_OUT} \\}`))
  // With no terminal (no tmux) the live session is HELD, never interacted with: interact on
  // /dev/null reads EOF and would end the agent the moment it came up.
  assert.ok(tail.trimEnd().endsWith('expect eof'), tail)
  assert.doesNotMatch(tail, /interact/)
  assert.doesNotMatch(tail, /Nothing was pressed/, 'the person-facing handoff is not in the supervised script')
})

test('supervised expect script: inside tmux the live session is relayed with interact (what /compact is typed into), and the compact state is on', () => {
  const script = buildGateAutoAcceptExpect({
    claudePath: 'claude',
    args: [],
    supervised: { stateDir: '/s', interactive: true, compact: 'compact=on' },
  })
  const tail = script.slice(script.indexOf(readGateBlock()) + readGateBlock().length)
  assert.ok(tail.trimEnd().endsWith('interact'), tail)
  assert.match(tail, /append hoai_line \{ compact=on\}/)
})

test('supervised expect script: a state dir with Tcl specials is quoted, never evaluated', () => {
  const script = buildGateAutoAcceptExpect({
    claudePath: 'claude',
    args: [],
    gateBlock: '# block',
    supervised: { stateDir: '/Users/a b/[exec rm]/$x/"q"\\', interactive: false, compact: 'compact=on' },
  })
  assert.ok(script.includes('set hoai_statedir "/Users/a b/\\[exec rm\\]/\\$x/\\"q\\"\\\\"'), script.split('\n')[0])
})

test('the person-facing script is unchanged: no launch-status, no supervised exits, interact at the end', () => {
  const script = buildGateAutoAcceptExpect({ claudePath: 'claude', args: [] })
  assert.doesNotMatch(script, /launch-status|hoai_statedir/)
  assert.ok(script.trimEnd().endsWith('interact'))
})

test('the signed out wait: a person\'s hoai sets the 3 s it always had before the block; a supervised start waits 20 s by default, or what it is given; the block alone waits 20 s', () => {
  const block = readGateBlock()
  const wait = /^set hoai_signed_out_wait (\d+)$/m
  const person = buildGateAutoAcceptExpect({ claudePath: 'claude', args: [] }).split(block)
  assert.equal(person.length, 2)
  assert.equal(wait.exec(person[0]!)?.[1], '3', 'set before the block, which keeps a value it is given')
  assert.doesNotMatch(person[1]!, wait)
  const supervised = (more = {}) => buildGateAutoAcceptExpect({ claudePath: 'claude', args: [], supervised: { stateDir: '/s', interactive: false, compact: 'compact=on', ...more } }).split(block)[0]!
  assert.equal(wait.exec(supervised())?.[1], '20')
  assert.equal(wait.exec(supervised({ signedOutWaitSeconds: 5 }))?.[1], '5')
  for (const bad of [-1, 2.5, '9', null]) assert.equal(wait.exec(supervised({ signedOutWaitSeconds: bad }))?.[1], '20', String(bad))
  assert.match(block, /^if \{!\[info exists hoai_signed_out_wait\]\} \{ set hoai_signed_out_wait 20 \}$/m)
})

test('person script: after arrows hoai could not read back, it says the selection moved and no Enter went out; every other screen it will not answer, that nothing was pressed on it (Copy may have been, on the one before)', () => {
  const block = readGateBlock()
  const tail = buildGateAutoAcceptExpect({ claudePath: 'claude', args: [] }).split(block)[1]!
  const stuck = tail.indexOf('if {[string match "gate-selection-stuck:*" $hoai_outcome]} {')
  assert.ok(stuck > 0, tail)
  const moved = tail.indexOf('hoai moved the selection with the arrow keys and pressed no Enter on this screen: check which line is marked before you press Enter.')
  const nothing = tail.indexOf('Nothing was pressed on this screen.')
  const other = tail.indexOf('} else {', stuck)
  assert.ok(stuck < moved && moved < other && other < nothing, tail)
  assert.ok(nothing < tail.indexOf('interact'), tail)
})

test('expect script: the login reaches the block through the environment, taken out of it before claude starts, so no address is in the script', () => {
  const block = readGateBlock()
  for (const supervised of [{ stateDir: '/s', interactive: false, compact: 'compact=on' }, null]) {
    const script = buildGateAutoAcceptExpect({ claudePath: 'claude', args: [], supervised })
    const take = script.indexOf(`if {[info exists env(${GATE_LOGIN_ENV})]} {`)
    assert.ok(take >= 0, script.slice(0, 400))
    const lines = script.slice(take, script.indexOf('\nspawn claude'))
    assert.match(lines, new RegExp(`set hoai_login_email \\$env\\(${GATE_LOGIN_ENV}\\)`))
    assert.match(lines, new RegExp(`unset env\\(${GATE_LOGIN_ENV}\\)`), 'claude never inherits it')
    assert.ok(take < script.indexOf('\nspawn claude') && script.indexOf('\nspawn claude') < script.indexOf(block))
  }
})

test('expect script: the word that HOAI chose the folder is a line of the script, only when the launcher says so', () => {
  const block = readGateBlock()
  for (const supervised of [{ stateDir: '/s', interactive: false, compact: 'compact=on' }, null]) {
    const before = (savedAccount?: unknown) => buildGateAutoAcceptExpect({ claudePath: 'claude', args: [], supervised, savedAccount } as never).split(block)[0]!
    const chosen = before(true)
    assert.ok(chosen.indexOf(SAVED_LINE) > 0 && chosen.indexOf(SAVED_LINE) < chosen.indexOf('\nspawn claude'), chosen)
    for (const not of [undefined, false, '1', 1, 'true']) assert.doesNotMatch(before(not), /hoai_saved_account/, String(not))
  }
})

test('expect script: run for real, nothing in the environment can say that HOAI chose the folder', (t) => {
  const tcl = expectBin ?? tclshBin
  if (!tcl) {
    assert.notEqual(process.env.HOAI_REQUIRE_EXPECT, '1', 'HOAI_REQUIRE_EXPECT=1 but expect is not installed')
    return t.skip('no expect and no tclsh on this machine')
  }
  const dir = mkdtempSync(join(tmpdir(), 'hoai-saved-env-'))
  try {
    const block = readGateBlock()
    const defaults = block.split('\n').filter((line) => /^if \{!\[info exists hoai_(?:login_email|saved_account)\]\}/.test(line))
    assert.equal(defaults.length, 2, 'the block gives both a default')
    const run = (savedAccount: boolean) => {
      const file = join(dir, `${savedAccount}.tcl`)
      const script = buildGateAutoAcceptExpect({ claudePath: 'claude', args: [], savedAccount })
      writeFileSync(file, [script.slice(0, script.indexOf('\nspawn claude')), ...defaults, 'puts "<$hoai_saved_account>"'].join('\n'))
      const env = { ...process.env, hoai_saved_account: '1', HOAI_SAVED_ACCOUNT: '1', HOAI_GATE_SAVED_ACCOUNT: '1', [GATE_LOGIN_ENV]: 'x}; set hoai_saved_account 1; #' }
      return spawnSync(tcl, expectBin ? ['-f', file] : [file], { encoding: 'utf8', env }).stdout.trim()
    }
    assert.equal(run(false), '<0>')
    assert.equal(run(true), '<1>')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('expect script: run for real, its first lines take the login from the environment as data and leave none there', (t) => {
  const tcl = expectBin ?? tclshBin
  if (!tcl) {
    assert.notEqual(process.env.HOAI_REQUIRE_EXPECT, '1', 'HOAI_REQUIRE_EXPECT=1 but expect is not installed')
    return t.skip('no expect and no tclsh on this machine')
  }
  const dir = mkdtempSync(join(tmpdir(), 'hoai-login-env-'))
  try {
    const script = buildGateAutoAcceptExpect({ claudePath: 'claude', args: [] })
    const file = join(dir, 'login.tcl')
    writeFileSync(file, script.slice(0, script.indexOf('\nspawn claude')) + `\nputs "[expr {[info exists hoai_login_email] ? $hoai_login_email : "none"}] [info exists env(${GATE_LOGIN_ENV})]"\n`)
    const run = (login?: string) => {
      const env = { ...process.env, ...(login === undefined ? {} : { [GATE_LOGIN_ENV]: login }) }
      return spawnSync(tcl, expectBin ? ['-f', file] : [file], { encoding: 'utf8', env }).stdout.trim()
    }
    assert.equal(run('owner-b@example.com'), 'owner-b@example.com 0')
    // Tcl specials in an address are words, never code
    assert.equal(run('a$b@[exit].com'), 'a$b@[exit].com 0')
    assert.equal(run(), 'none 0')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// -- main() and the loop under HOAI_SUPERVISED ---------------------------------

interface Spawn {
  file: string
  args: string[]
  env?: Record<string, string | undefined>
}

function childExiting(code: number) {
  const child = new EventEmitter() as EventEmitter & { kill: () => void }
  child.kill = () => child.emit('exit', null, 'SIGTERM')
  setImmediate(() => child.emit('exit', code, null))
  return child
}

function sandbox() {
  const home = mkdtempSync(join(tmpdir(), 'hoai-sup-home-'))
  const cwd = mkdtempSync(join(tmpdir(), 'hoai-sup-agent-'))
  const statusOf = (id: string) => {
    const path = join(home, '.bgos-agent', id, LAUNCH_STATUS_FILE_NAME)
    return existsSync(path) ? readFileSync(path, 'utf8') : ''
  }
  const cleanup = () => {
    rmSync(home, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  }
  return { home, cwd, statusOf, cleanup }
}

async function runMain(
  sb: ReturnType<typeof sandbox>,
  { env = SUPERVISED as Record<string, string>, codes = [0], scriptDir = CLONE_SCRIPT_DIR, extra = {} }: { env?: Record<string, string>, codes?: number[], scriptDir?: string, extra?: Record<string, unknown> } = {},
) {
  const spawns: Spawn[] = []
  const prints: string[] = []
  let n = 0
  // The env object main() is handed. In production that is process.env, which claude (and so
  // the daemon claude starts) inherits, so what main() adds to it is what the launch carries.
  const launchEnv: Record<string, string | undefined> = { ...env }
  const code = await main([], {
    platform: 'linux',
    env: launchEnv,
    home: sb.home,
    cwd: sb.cwd,
    scriptDir,
    listProcesses: () => [],
    print: (l: string) => prints.push(l),
    healthyMs: 60_000,
    // This pretend Linux host has expect. Left to the real one, the answer was the HOST's:
    // yes on macOS and Ubuntu, no on a Windows runner, where every launch stopped with exit 8.
    hasExpect: true,
    spawnImpl: ((file: string, args: readonly string[], opts?: { env?: Record<string, string | undefined> }) => {
      spawns.push({ file, args: [...args], env: opts?.env })
      return childExiting(codes[n++] ?? 0)
    }) as never,
    ...extra,
  } as never)
  return { code, spawns, prints, launchEnv }
}

test('supervised: a pinless folder on a MULTI-agent host launches as the SERVICE agent, on its own pin, and hands the daemon BGOS_ASSISTANT_ID', async () => {
  // The service names its agent (HOAI_SUPERVISED_ASSISTANT_ID). buildRunPlan used to refuse
  // this folder as identity-ambiguous (exit 6) before that id was ever consulted, so run.sh
  // lapped forever on a folder it was installed for. The daemon inside the session needs the id
  // too: on a host with two paired agents and no pin it refuses to boot without one.
  const sb = sandbox()
  try {
    mkdirSync(join(sb.home, '.bgos-agent'), { recursive: true })
    writeFileSync(join(sb.home, '.bgos-agent', 'credentials-7.json'), '{}')
    writeFileSync(join(sb.home, '.bgos-agent', 'credentials-900.json'), '{}')
    const r = await runMain(sb)
    assert.equal(r.code, 0, r.prints.join('\n'))
    assert.equal(r.spawns.length, 1)
    assert.equal(r.launchEnv.BGOS_ASSISTANT_ID, '900', 'the daemon is told which agent it is')
    const pin = readFileSync(join(sb.home, '.bgos-agent', '900', SESSION_ID_FILE_NAME), 'utf8').trim()
    assert.match(r.spawns[0]!.args[1] ?? '', new RegExp(`\\{--session-id\\} \\{${pin}\\}`), 'the SERVICE agent\'s pin')
    assert.equal(existsSync(join(sb.home, '.bgos-agent', '7', SESSION_ID_FILE_NAME)), false, 'never the other agent\'s')
    assert.doesNotMatch(sb.statusOf('900'), /identity-ambiguous/)
  } finally {
    sb.cleanup()
  }
})

/** The launcher's own line in the expect script: HOAI itself chose the folder of this start. */
const SAVED_LINE = 'set hoai_saved_account 1'
const SAVED_ID = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a'
/** Does this launch tell the gate that HOAI chose the folder? */
const saysSaved = (spawned: Spawn) => spawned.args.join('\n').split(readGateBlock())[0]!.includes(SAVED_LINE)
/** This computer's saved accounts, as the app's press leaves them: `choice` for agent 900 (a saved
 *  account, or null: its own login), or `computer`, the default for new starts. Returns its folder. */
function saveAccount(sb: ReturnType<typeof sandbox>, { choice, computer, login }: { choice?: string | null; computer?: string; login?: string }) {
  const agents = join(sb.home, '.bgos-agent')
  const root = join(agents, 'helper-accounts')
  const folder = join(root, SAVED_ID)
  mkdirSync(folder, { recursive: true })
  mkdirSync(join(agents, 'watcher'), { recursive: true })
  const backendUrl = 'http://127.0.0.1:1'
  writeFileSync(join(agents, 'credentials-900.json'), JSON.stringify({ assistantId: 900, userId: 'owner', pairingId: 13, backendUrl }))
  writeFileSync(join(agents, 'watcher', 'credentials.json'), JSON.stringify({ machineId: 'machine-12345', pairingId: 23, backendUrl }))
  writeFileSync(join(root, 'registry.json'), JSON.stringify({
    version: 1, machineId: 'machine-12345', pairingId: 23, backendUrl, ownerUserId: 'owner', accounts: [{ id: SAVED_ID, label: 'Studio' }],
    targets: { ...(choice === undefined ? {} : { 900: { assistantId: 900, pairingId: 13, choice } }), ...(computer ? { computer: { choice: computer } } : {}) },
  }))
  if (login) writeFileSync(join(folder, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: login } }))
  return folder
}

test('supervised: an agent HOAI starts on the saved account its owner picked tells the gate so, login known or not, for this agent or as the default for new starts', async () => {
  for (const { pick, login } of [{ pick: { choice: SAVED_ID }, login: undefined }, { pick: { choice: SAVED_ID }, login: 'owner-b@example.com' }, { pick: { computer: SAVED_ID }, login: undefined }]) {
    const sb = sandbox()
    try {
      const folder = saveAccount(sb, { ...pick, login })
      // a key the service carries is put away for a saved account, so it stays that folder's login
      const r = await runMain(sb, { env: { ...SUPERVISED, ANTHROPIC_API_KEY: 'sk-test-not-a-key' } })
      assert.equal(r.code, 0, r.prints.join('\n'))
      assert.equal(r.spawns[0]!.env?.CLAUDE_CONFIG_DIR, folder)
      assert.equal(saysSaved(r.spawns[0]!), true)
      assert.equal(r.spawns[0]!.env?.[GATE_LOGIN_ENV], login)
      assert.doesNotMatch(commandLine(r.spawns[0]!), ADDRESS)
      // claude is told nothing of it
      assert.doesNotMatch(Object.keys(r.spawns[0]!.env ?? {}).join(' '), /saved/i)
    } finally {
      sb.cleanup()
    }
  }
})

test('spoof: an environment that claims it, another config folder, the saved folder itself with the accounts turned off, the agent back on its own login, or another way of signing in: the gate is told nothing', async () => {
  const claims = { hoai_saved_account: '1', HOAI_SAVED_ACCOUNT: '1', HOAI_GATE_SAVED_ACCOUNT: '1' }
  const token = JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'not-a-token' } })
  const cases: { name: string; env: (folder: string, sb: ReturnType<typeof sandbox>) => Record<string, string>; choice?: string | null }[] = [
    { name: 'claims only', env: () => claims },
    { name: 'another folder', env: (_folder, sb) => ({ ...claims, CLAUDE_CONFIG_DIR: join(sb.home, 'own') }) },
    { name: 'the saved folder, accounts off', env: (folder) => ({ ...claims, CLAUDE_CONFIG_DIR: folder, HOAI_HELPER_ACCOUNTS: 'false' }), choice: SAVED_ID },
    { name: 'back on its own login', env: (_folder, sb) => ({ ...claims, CLAUDE_CONFIG_DIR: join(sb.home, 'own') }), choice: null },
    // a sign in HOAI does not put away: the folder's login is not the one claude uses
    { name: 'another sign in', env: () => ({ ...claims, CLAUDE_CODE_GATEWAY_TOKEN: 'not-a-token' }), choice: SAVED_ID },
    { name: 'a profile', env: () => ({ ...claims, ANTHROPIC_PROFILE: 'work' }), choice: SAVED_ID },
    { name: 'a stored profile', choice: SAVED_ID, env: (_folder, sb) => (mkdirSync(join(sb.home, '.config', 'anthropic'), { recursive: true }), claims) },
    // the agent's own settings file, and the saved folder's, carry a token
    { name: 'a token in the agent folder', choice: SAVED_ID, env: (_folder, sb) => {
      mkdirSync(join(sb.cwd, '.claude'), { recursive: true })
      writeFileSync(join(sb.cwd, '.claude', 'settings.local.json'), token)
      return claims
    } },
    { name: 'a token in the saved folder', choice: SAVED_ID, env: (folder) => (writeFileSync(join(folder, 'settings.json'), token), claims) },
  ]
  for (const { name, env, choice } of cases) {
    const sb = sandbox()
    try {
      const folder = saveAccount(sb, { choice })
      const r = await runMain(sb, { env: { ...SUPERVISED, ...env(folder, sb) } })
      assert.equal(r.code, 0, `${name}: ${r.prints.join('\n')}`)
      assert.equal(r.spawns[0]!.file, 'expect', name)
      assert.equal(saysSaved(r.spawns[0]!), false, name)
    } finally {
      sb.cleanup()
    }
  }
})

test('each start is told by its own answer: a person\'s hoai never, the app\'s restart onto the saved account yes, the next one, back on its own login, no', async () => {
  // Its own login with no folder named, and one in a folder set by hand: that one signs in with the
  // folder's account too, so only this start's own answer can say that HOAI did not choose it.
  for (const ownFolder of [false, true]) {
    const sb = sandbox()
    try {
      const own = ownFolder ? join(sb.home, 'own-claude') : undefined
      const folder = saveAccount(sb, { choice: SAVED_ID })
      const launches: Spawn[] = []
      const restart = () => writeFileSync(join(sb.home, '.bgos-agent', '900', RESTART_MARKER_FILE_NAME), '{}')
      const r = await runMain(sb, {
        env: own ? { CLAUDE_CONFIG_DIR: own } : {},
        extra: {
          stdinIsTTY: true,
          pollMs: 5,
          spawnImpl: ((file: string, args: readonly string[], opts?: { env?: Record<string, string | undefined> }) => {
            launches.push({ file, args: [...args], env: opts?.env })
            const child = new EventEmitter() as EventEmitter & { kill: () => void }
            child.kill = () => setImmediate(() => child.emit('exit', null, 'SIGTERM'))
            if (launches.length === 1) setImmediate(restart)
            else if (launches.length === 2) setImmediate(() => (saveAccount(sb, { choice: null }), restart()))
            else setImmediate(() => child.emit('exit', 0, null))
            return child
          }) as never,
        },
      })
      assert.equal(r.code, 0, r.prints.join('\n'))
      assert.deepEqual(launches.map((l) => [l.env?.CLAUDE_CONFIG_DIR, saysSaved(l)]), [[folder, false], [folder, true], [own, false]], own ? 'own folder' : 'no folder')
    } finally {
      sb.cleanup()
    }
  }
})

/** What a process list shows: the started command, every argument of it. */
const commandLine = (spawned: Spawn) => [spawned.file, ...spawned.args].join(' ')
const ADDRESS = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]/

test('supervised: the launch hands the agent\'s login, from its own .claude.json, to the gate through the environment, never in the started command, and not when a key is in its environment', async () => {
  const sb = sandbox()
  try {
    mkdirSync(join(sb.home, '.bgos-agent'), { recursive: true })
    writeFileSync(join(sb.home, '.bgos-agent', 'credentials-900.json'), '{}')
    writeFileSync(join(sb.home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'owner-b@example.com' } }))
    const r = await runMain(sb)
    assert.equal(r.code, 0, r.prints.join('\n'))
    assert.equal(r.spawns[0]!.file, 'expect')
    assert.equal(r.spawns[0]!.env?.[GATE_LOGIN_ENV], 'owner-b@example.com')
    assert.doesNotMatch(commandLine(r.spawns[0]!), ADDRESS)
    assert.doesNotMatch(commandLine(r.spawns[0]!), /owner-b|example\.com/)
    // a key signs claude in, so the file's login is not its login: and one left in the environment is not passed on
    const keyed = await runMain(sb, { env: { ...SUPERVISED, ANTHROPIC_API_KEY: 'sk-test-not-a-key', [GATE_LOGIN_ENV]: 'owner-c@example.com' } })
    assert.equal(keyed.code, 0, keyed.prints.join('\n'))
    assert.equal(keyed.spawns[0]!.env?.[GATE_LOGIN_ENV], undefined)
  } finally {
    sb.cleanup()
  }
})

test('a person who types hoai in a terminal gets no login for the gate, so the account question is left to them', async () => {
  const sb = sandbox()
  try {
    mkdirSync(join(sb.home, '.bgos-agent'), { recursive: true })
    writeFileSync(join(sb.home, '.bgos-agent', 'credentials-900.json'), '{}')
    writeFileSync(join(sb.home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'owner-b@example.com' } }))
    const r = await runMain(sb, { env: {}, extra: { stdinIsTTY: true } })
    assert.equal(r.code, 0, r.prints.join('\n'))
    assert.equal(r.spawns[0]!.file, 'expect', 'the gates are still answered for them')
    assert.equal(r.spawns[0]!.env?.[GATE_LOGIN_ENV], undefined)
    assert.doesNotMatch(commandLine(r.spawns[0]!), ADDRESS)
  } finally {
    sb.cleanup()
  }
})

test('a hoai a person typed answers the account question only for the restarts asked for through it: the app or an update wrote the marker', async () => {
  const sb = sandbox()
  try {
    mkdirSync(join(sb.home, '.bgos-agent'), { recursive: true })
    writeFileSync(join(sb.home, '.bgos-agent', 'credentials-900.json'), '{}')
    writeFileSync(join(sb.home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'owner-b@example.com' } }))
    const launches: Spawn[] = []
    const r = await runMain(sb, {
      env: {},
      extra: {
        stdinIsTTY: true,
        pollMs: 5,
        spawnImpl: ((file: string, args: readonly string[], opts?: { env?: Record<string, string | undefined> }) => {
          launches.push({ file, args: [...args], env: opts?.env })
          const child = new EventEmitter() as EventEmitter & { kill: () => void }
          child.kill = () => setImmediate(() => child.emit('exit', null, 'SIGTERM'))
          // the first claude stays up until the marker ends it; the second exits
          if (launches.length === 1) setImmediate(() => writeFileSync(join(sb.home, '.bgos-agent', '900', RESTART_MARKER_FILE_NAME), '{}'))
          else setImmediate(() => child.emit('exit', 0, null))
          return child
        }) as never,
      },
    })
    assert.equal(r.code, 0, r.prints.join('\n'))
    assert.deepEqual(launches.map((l) => [l.file, l.env?.[GATE_LOGIN_ENV]]), [['expect', undefined], ['expect', 'owner-b@example.com']])
    for (const launch of launches) assert.doesNotMatch(commandLine(launch), ADDRESS)
    // such a launch writes no launch-status, so it records the answered screen for the owner's notice itself
    assert.ok(launches[1]!.args[1]!.includes(`${ACCOUNT_LAUNCH_FILE_NAME}" w]`), launches[1]!.args[1]!.slice(-900))
    assert.equal(sb.statusOf('900'), '')
  } finally {
    sb.cleanup()
  }
})

test('a hoai a person typed that starts claude again by itself, with no marker, still leaves the account question to them', async () => {
  const sb = sandbox()
  try {
    writeFileSync(join(sb.cwd, FOLDER_PIN_FILE), '900\n')
    writeFileSync(join(sb.home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'owner-b@example.com' } }))
    const pin = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    mkdirSync(join(sb.home, '.bgos-agent', '900'), { recursive: true })
    writeFileSync(join(sb.home, '.bgos-agent', '900', SESSION_ID_FILE_NAME), pin)
    const projects = join(sb.home, '.claude', 'projects', sb.cwd.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(projects, { recursive: true })
    writeFileSync(join(projects, `${pin}.jsonl`), '{}\n')
    const r = await runMain(sb, { env: {}, codes: [1, 0], extra: { stdinIsTTY: true } })
    assert.deepEqual(r.spawns.map((s) => [s.file, s.env?.[GATE_LOGIN_ENV]]), [['expect', undefined], ['expect', undefined]])
  } finally {
    sb.cleanup()
  }
})

test('person script: run for real, a copied chat is recorded only when Continue was pressed and the session came up, and a supervised launch never writes that file', (t) => {
  const tcl = expectBin ?? tclshBin
  if (!tcl) {
    assert.notEqual(process.env.HOAI_REQUIRE_EXPECT, '1', 'HOAI_REQUIRE_EXPECT=1 but expect is not installed')
    return t.skip('no expect and no tclsh on this machine')
  }
  const block = readGateBlock()
  const dir = mkdtempSync(join(tmpdir(), 'hoai [exit] $x '))
  try {
    const tail = buildGateAutoAcceptExpect({ claudePath: 'claude', args: [], copiedDir: dir.replace(/\\/g, '/') }).split(block)[1]!
    const record = tail.slice(tail.indexOf('if {[lsearch -exact $hoai_answered copy] >= 0'), tail.lastIndexOf('set timeout -1'))
    assert.ok(tail.indexOf(record) + record.length < tail.lastIndexOf('interact'), tail)
    const procs = block.slice(block.indexOf('set hoai_gap '), block.indexOf('\nhoai_quiet_tty\n'))
    const path = join(dir, ACCOUNT_LAUNCH_FILE_NAME)
    // As escapes: Tcl reads a script's own CR LF as one LF, and its other bytes in the system's encoding.
    const word = (s: string) => `[subst -nocommands -novariables {${s.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}}]`
    const recorded = (outcome: string, answered: string, pending: string, screen = '') => {
      rmSync(path, { force: true })
      const file = join(dir, 'record.tcl')
      writeFileSync(file, `${procs}\nset hoai_outcome ${outcome}\nset hoai_answered {${answered}}\nset hoai_pending ${word(pending)}\nset hoai_account_raw ${word(screen)}\n${record}`)
      const run = spawnSync(tcl, expectBin ? ['-f', file] : [file], { encoding: 'utf8' })
      assert.equal(run.status, 0, run.stderr)
      return existsSync(path) ? readFileSync(path, 'utf8').trim().replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d /, '') : ''
    }
    assert.equal(recorded('live', 'channels account copy', ''), 'outcome=live answered=[channels account copy]')
    assert.equal(recorded('no-live-marker', 'account copy', 'shift+tab to cycle'), 'outcome=no-live-marker answered=[account copy]')
    // claude drew nothing after Continue, or a question: the chat may not be copied
    assert.equal(recorded('no-live-marker', 'account copy', ''), '')
    assert.equal(recorded('no-live-marker', 'account copy', 'Copy this session to owner-b@example.com? Enter to confirm'), '')
    // only the rows of a confirm screen still up
    const confirm = 'Copy this session to owner-b@example.com?\r\n  \u276f Continue\r\n    Go Back\r\n'
    assert.equal(recorded('no-live-marker', 'account copy', '\u001b[2;1H  \u276f Continue', confirm), '')
    assert.equal(recorded('gate-selection-stuck:copy', 'account', 'x'), '')
    assert.equal(recorded('live', 'account', ''), '')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  assert.doesNotMatch(buildGateAutoAcceptExpect({ claudePath: 'claude', args: [] }), new RegExp(ACCOUNT_LAUNCH_FILE_NAME))
  const supervised = buildGateAutoAcceptExpect({ claudePath: 'claude', args: [], supervised: { stateDir: '/s', interactive: false, compact: 'compact=on' } })
  assert.doesNotMatch(supervised, new RegExp(ACCOUNT_LAUNCH_FILE_NAME))
})

test('unattended with NO service id (two paired agents and nothing saying which) still stops with exit 6 instead of guessing', async () => {
  const sb = sandbox()
  try {
    mkdirSync(join(sb.home, '.bgos-agent'), { recursive: true })
    writeFileSync(join(sb.home, '.bgos-agent', 'credentials-7.json'), '{}')
    writeFileSync(join(sb.home, '.bgos-agent', 'credentials-8.json'), '{}')
    const r = await runMain(sb, { env: { HOAI_SUPERVISED: '1' } })
    assert.equal(r.code, EXIT_UNATTENDED_NEEDS_PERSON)
    assert.equal(r.spawns.length, 0)
    assert.equal(r.launchEnv.BGOS_ASSISTANT_ID, undefined)
  } finally {
    sb.cleanup()
  }
})

test('supervised: an undetermined channel stops with EXIT_CHANNEL_UNRESOLVED and says so in launch-status', async () => {
  const sb = sandbox()
  try {
    writeFileSync(join(sb.cwd, FOLDER_PIN_FILE), '900\n')
    const npx = join(sb.home, '.npm', '_npx', 'c00bcfc5e22688dd', 'node_modules', 'claude-channel-bgos', 'bin')
    const r = await runMain(sb, { scriptDir: npx })
    assert.equal(r.code, EXIT_CHANNEL_UNRESOLVED)
    assert.equal(r.spawns.length, 0)
    assert.match(sb.statusOf('900'), /outcome=channel-unresolved detail="/)
  } finally {
    sb.cleanup()
  }
})

test('supervised: a folder pinned to ANOTHER agent than the service is refused (exit 7), never launched as either', async () => {
  const sb = sandbox()
  try {
    writeFileSync(join(sb.cwd, FOLDER_PIN_FILE), '871\n')
    const r = await runMain(sb)
    assert.equal(r.code, EXIT_SUPERVISED_IDENTITY_MISMATCH)
    assert.equal(r.spawns.length, 0)
    assert.match(sb.statusOf('900'), /outcome=identity-mismatch folder=871 service=900/)
    assert.equal(r.launchEnv.BGOS_ASSISTANT_ID, undefined, 'the service id never overrides what the folder declares')
    assert.equal(existsSync(join(sb.home, '.bgos-agent', '871', SUPERVISOR_FILE_NAME)), false)
  } finally {
    sb.cleanup()
  }
})

test('supervised: no identity anywhere (never paired, so no pair code was ever given) stops with exit 6 instead of a fresh unpinned session', async () => {
  const sb = sandbox()
  try {
    const r = await runMain(sb, { env: { HOAI_SUPERVISED: '1' } })
    assert.equal(r.code, EXIT_UNATTENDED_NEEDS_PERSON)
    assert.equal(r.spawns.length, 0)
    assert.ok(r.prints.some((l) => /identity-unknown/.test(l)), r.prints.join('\n'))
  } finally {
    sb.cleanup()
  }
})

test('supervised: a folder that declares no id launches as the SERVICE agent, on that agent\'s own pinned session', async () => {
  const sb = sandbox()
  try {
    const r = await runMain(sb)
    assert.equal(r.code, 0)
    assert.equal(r.spawns.length, 1)
    const pin = readFileSync(join(sb.home, '.bgos-agent', '900', SESSION_ID_FILE_NAME), 'utf8').trim()
    assert.match(pin, /^[0-9a-f-]{36}$/)
    assert.equal(r.spawns[0]!.file, 'expect', 'always under expect: nobody can answer a gate')
    assert.match(r.spawns[0]!.args[1] ?? '', new RegExp(`\\{--session-id\\} \\{${pin}\\}`))
  } finally {
    sb.cleanup()
  }
})

test('supervised: the spawned script is the SUPERVISED one (launch-status, named exits, expect eof without a terminal)', async () => {
  const sb = sandbox()
  try {
    writeFileSync(join(sb.cwd, FOLDER_PIN_FILE), '900\n')
    const r = await runMain(sb)
    const script = r.spawns[0]?.args[1] ?? ''
    // The sandbox is a real temp dir, so the separator is the host's (a backslash on Windows).
    assert.match(script, /set hoai_statedir ".*[\\/]+\.bgos-agent[\\/]+900"/)
    assert.match(script, new RegExp(`exit ${EXIT_SUPERVISED_GATE} \\}`))
    assert.match(script, /append hoai_line \{ compact=off reason=no-tmux\}/, 'no BGOS_TMUX_SESSION in this env')
    // The test runner has no terminal on stdin, exactly like a launchd job without tmux.
    if (!process.stdin.isTTY) assert.ok(script.trimEnd().endsWith('expect eof'))
  } finally {
    sb.cleanup()
  }
})

test('supervised: inside tmux (BGOS_TMUX_SESSION set) the status line says compact=on', async () => {
  const sb = sandbox()
  try {
    writeFileSync(join(sb.cwd, FOLDER_PIN_FILE), '900\n')
    const r = await runMain(sb, { env: { ...SUPERVISED, BGOS_TMUX_SESSION: 'hoai-900', BGOS_TMUX_SOCKET: 'hoai-900' } })
    assert.match(r.spawns[0]?.args[1] ?? '', /append hoai_line \{ compact=on\}/)
  } finally {
    sb.cleanup()
  }
})

test('supervised: the gate is answered under expect even when detection says "unknown" (a workspace .mcp.json run from an npx root)', async () => {
  for (const [env, viaExpect] of [
    [SUPERVISED, true],
    [{}, false], // a person-facing launch keeps today's behaviour
  ] as const) {
    const sb = sandbox()
    try {
      writeFileSync(
        join(sb.cwd, '.mcp.json'),
        JSON.stringify({ mcpServers: { bgos: { command: 'bun', args: ['w.mjs'], env: { BGOS_ASSISTANT_ID: '900' } } } }),
      )
      const npx = join(sb.home, '.npm', '_npx', 'c00bcfc5e22688dd', 'node_modules', 'claude-channel-bgos', 'bin')
      const r = await runMain(sb, { env, scriptDir: npx })
      assert.equal(r.code, 0, r.prints.join('\n'))
      assert.equal(r.spawns[0]?.file, viaExpect ? 'expect' : 'claude', JSON.stringify(env))
    } finally {
      sb.cleanup()
    }
  }
})

test('supervised: a gate nobody can answer (exit 9) on a RESUME is not retried fresh; a resume that dies during startup (exit 10) still gets the one-shot fresh fallback', async () => {
  for (const [first, expectSpawns, expectCode] of [
    [EXIT_SUPERVISED_GATE, 1, EXIT_SUPERVISED_GATE],
    [EXIT_SUPERVISED_SIGNED_OUT, 1, EXIT_SUPERVISED_SIGNED_OUT],
    [EXIT_SUPERVISED_STARTUP_EXIT, 2, 0],
  ] as const) {
    const sb = sandbox()
    try {
      writeFileSync(join(sb.cwd, FOLDER_PIN_FILE), '900\n')
      const pin = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
      mkdirSync(join(sb.home, '.bgos-agent', '900'), { recursive: true })
      writeFileSync(join(sb.home, '.bgos-agent', '900', SESSION_ID_FILE_NAME), pin)
      const projects = join(sb.home, '.claude', 'projects', sb.cwd.replace(/[^a-zA-Z0-9]/g, '-'))
      mkdirSync(projects, { recursive: true })
      writeFileSync(join(projects, `${pin}.jsonl`), '{}\n')
      const r = await runMain(sb, { codes: [first, 0] })
      assert.match(r.spawns[0]?.args[1] ?? '', /\{--resume\}/)
      assert.equal(r.spawns.length, expectSpawns, `exit ${first}`)
      assert.equal(r.code, expectCode, `exit ${first}`)
    } finally {
      sb.cleanup()
    }
  }
})

test('supervised: with no expect on a posix host the launch is refused (exit 8), because claude would sit on its first screen forever', async () => {
  const sb = sandbox()
  try {
    writeFileSync(join(sb.cwd, FOLDER_PIN_FILE), '900\n')
    let spawned = 0
    const code = await superviseClaude(['--dangerously-skip-permissions'], {
      platform: 'linux',
      env: { ...SUPERVISED },
      home: sb.home,
      cwd: sb.cwd,
      scriptDir: CLONE_SCRIPT_DIR,
      listProcesses: () => [],
      print: () => {},
      writeErr: () => {},
      hasExpect: false,
      spawnImpl: (() => {
        spawned += 1
        return childExiting(0)
      }) as never,
    })
    assert.equal(code, EXIT_SUPERVISED_NO_EXPECT)
    assert.equal(spawned, 0)
    assert.match(sb.statusOf('900'), /outcome=expect-missing/)
  } finally {
    sb.cleanup()
  }
})

test('main() hands its expect answer to the launch: hasExpect false, or an expectExists that finds none, stops it with exit 8', async () => {
  // main() used to drop both, so the launch asked the HOST: a test of a pretend Linux host
  // passed on macOS and Ubuntu (a real /usr/bin/expect) and failed on a Windows runner.
  for (const extra of [{ hasExpect: false }, { hasExpect: undefined, expectExists: () => false }]) {
    const sb = sandbox()
    try {
      writeFileSync(join(sb.cwd, FOLDER_PIN_FILE), '900\n')
      const r = await runMain(sb, { env: { ...SUPERVISED, PATH: '' }, extra })
      assert.equal(r.code, EXIT_SUPERVISED_NO_EXPECT, JSON.stringify(Object.keys(extra)))
      assert.equal(r.spawns.length, 0)
      assert.match(sb.statusOf('900'), /outcome=expect-missing/)
    } finally {
      sb.cleanup()
    }
  }
})

test('hostHasExpect: the well-known paths AND every PATH directory, because the installer only required `command -v expect` and baked its directory into the service PATH', () => {
  const only = (paths: string[]) => (p: string) => paths.includes(p)
  assert.equal(hostHasExpect({ platform: 'darwin', env: { PATH: '' }, exists: only(['/usr/bin/expect']) }), true)
  // A Nix or Linuxbrew expect, found only through PATH: refusing it as "expect-missing" would
  // keep an agent down on a host where the installer had just found it.
  assert.equal(
    hostHasExpect({ platform: 'linux', env: { PATH: '/home/kc/.nix-profile/bin:/usr/bin' }, exists: only(['/home/kc/.nix-profile/bin/expect']) }),
    true,
  )
  assert.equal(hostHasExpect({ platform: 'linux', env: { PATH: '/a:/b' }, exists: only([]) }), false)
  assert.equal(hostHasExpect({ platform: 'win32', env: { PATH: 'C:\\x' }, exists: () => true }), false, 'never on Windows')
})

test('supervised: the launch finds expect through ITS OWN PATH (the service PATH), and refuses only when that PATH has none either', async () => {
  for (const [path, spawnedVia, code] of [
    ['/opt/nix/bin:/usr/bin', 'expect', 0],
    ['/usr/bin', null, EXIT_SUPERVISED_NO_EXPECT],
  ] as const) {
    const sb = sandbox()
    try {
      writeFileSync(join(sb.cwd, FOLDER_PIN_FILE), '900\n')
      const spawns: string[] = []
      const got = await superviseClaude(['--dangerously-skip-permissions'], {
        platform: 'linux',
        env: { ...SUPERVISED, PATH: path },
        home: sb.home,
        cwd: sb.cwd,
        scriptDir: CLONE_SCRIPT_DIR,
        listProcesses: () => [],
        print: () => {},
        writeErr: () => {},
        // Only the Nix expect exists on this pretend host.
        expectExists: (p: string) => p === '/opt/nix/bin/expect',
        spawnImpl: ((file: string) => {
          spawns.push(file)
          return childExiting(0)
        }) as never,
      } as never)
      assert.equal(got, code, path)
      assert.deepEqual(spawns, spawnedVia ? [spawnedVia] : [], path)
    } finally {
      sb.cleanup()
    }
  }
})

test('supervised: a live launcher already owning the agent is a named outcome in launch-status, not a silent exit', async () => {
  const sb = sandbox()
  try {
    writeFileSync(join(sb.cwd, FOLDER_PIN_FILE), '900\n')
    mkdirSync(join(sb.home, '.bgos-agent', '900'), { recursive: true })
    // The parent of this test process is alive and is not us: a live owner, once its command
    // line says it runs hoai (the pid identity check; the real parent is the test runner).
    writeFileSync(join(sb.home, '.bgos-agent', '900', SUPERVISOR_FILE_NAME), JSON.stringify({ pid: process.ppid, capabilities: ['relaunch'] }))
    const r = await runMain(sb, { extra: { pidProcess: (pid: number) => (pid === process.ppid ? { command: '/usr/local/bin/node /p/bin/hoai-core.mjs', startedAtMs: null } : null) } })
    assert.equal(r.code, EXIT_ALREADY_SUPERVISED)
    assert.equal(r.spawns.length, 0)
    assert.match(sb.statusOf('900'), new RegExp(`outcome=already-supervised owner=${process.ppid}`))
  } finally {
    sb.cleanup()
  }
})

test('NOT supervised: the same refusals stay exactly as they were (exit 1, no launch-status written)', async () => {
  const sb = sandbox()
  try {
    mkdirSync(join(sb.home, '.bgos-agent'), { recursive: true })
    writeFileSync(join(sb.home, '.bgos-agent', 'credentials-7.json'), '{}')
    writeFileSync(join(sb.home, '.bgos-agent', 'credentials-8.json'), '{}')
    const r = await runMain(sb, { env: {} })
    assert.equal(r.code, 1)
    assert.equal(sb.statusOf('7') + sb.statusOf('8') + sb.statusOf('900'), '')
  } finally {
    sb.cleanup()
  }
})
