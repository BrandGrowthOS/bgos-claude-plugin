/**
 * The watcher's account pass (lib/watcher-account.mjs): an agent that was RUNNING when the Claude login
 * on its computer changed stops on "This session belongs to another account" at its next message. The
 * pass finds the stop for the owner's card. Only a verified tap starts the guarded copy walk.
 *
 * Everything is a fake: an in memory HOME with agent 912, a fake clock, a pretend Claude that takes
 * keys and can repaint late (test/helpers/account-screens.ts), behind a fake tmux or a fake Windows
 * console helper. No tmux, no PowerShell, no real login and no real screen.
 *
 * Run: npx tsx --test test/watcher-account.test.ts
 */
import { PANE_PID, tmuxKey } from './helpers/tmux-key'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { agentServiceNamesFor, buildLaunchRecipe } from '../lib/agent-inventory.mjs'
import { createAccountCardIntake } from '../lib/account-card.ts'
import { createAccountSessionTracker } from '../lib/agent-state.ts'
import { ACCOUNT_ANSWER_FILE_NAME, ACCOUNT_WATCH_FILE_NAME, START_WINDOW_MS, accountQuestionStands, accountStopPending, copyAccountForOwner, decideAccountLook, dropEndedAccountStop, loginToken, runAccountPass, tendAccountStop } from '../lib/watcher-account.mjs'
import { holdsQuestion, recoveredChat } from '../lib/account-screen.mjs'
import { hookSpoolPathFor, transcriptPathFor } from '../lib/watcher-keepalive.mjs'
import { supervisorFileBody } from '../bin/hoai-core.mjs'
import { CHAT, LIVE_354, LOGIN_354, LOGIN_A, LOGIN_B, LOGIN_C, UNDER_BOX, accountScreen, chatUnder, confirmScreen, looks354, pretendClaude, pretendClock, shown } from './helpers/account-screens'
import { limitScreen } from './helpers/limit-screens'
import { memoryFs } from './helpers/memory-fs'

const MIN = 60_000
const T0 = Date.UTC(2026, 0, 2, 3, 0, 0)
const CLAUDE = 7001
const DAEMON = 7002
const LAUNCHER = 4242

type Opts = {
  platform?: 'linux' | 'darwin' | 'win32'
  claude?: Parameters<typeof pretendClaude>[1]
  /** The launcher's command line as the process table shows it. */
  command?: string
  ids?: string[]
  /** The claude ended and another process has its pid by the first key: alive by pid, with another start. */
  pidTaken?: boolean
  /** Its start cannot be read: no /proc file on Linux, no answer from ps on macOS, a watch that says so on Windows. */
  startUnreadable?: boolean
}

/** When the claude started: field 22 of its /proc stat on Linux, what ps says for lstart on macOS, a FILETIME count
 *  from the console helper on Windows. */
const STARTED = { linux: '777123', darwin: 'Mon Jan  1 00:00:00 2001', win32: '133790000000007001' }
const TAKEN = { linux: '901234', darwin: 'Mon Jan  1 00:00:01 2001', win32: '133790000000009999' }
const procStat = (start: string) => `${CLAUDE} (claude) S ${PANE_PID} ${CLAUDE} ${CLAUDE} 0 -1 4194560 100 0 0 0 5 1 0 0 20 0 9 0 ${start} 1000 50\n`

/** A screen as tmux hands it over: every row of the window, the empty ones too (200 by 50, as an agent's own), then the width row. */
const captured = (screen: string) => (/^hoai-pane-width:\d+$/m.test(screen) ? screen : [...screen.split('\n'), ...Array(Math.max(0, 50 - screen.split('\n').length)).fill(''), 'hoai-pane-width:200'].join('\n'))
/** The same screen in a window of so many rows: what is at the bottom of it. */
const inWindow = (screen: string, rows: number, width = 120) => {
  const all = screen.split('\n').filter((row) => !/^hoai-pane-width:/.test(row))
  return [...all, ...Array(Math.max(0, rows - all.length)).fill('')].slice(-rows).concat(`hoai-pane-width:${width}`).join('\n')
}

/** One computer with agent 912 on it, signed in to LOGIN_A. `pass()` is one round of the watcher, a minute later. */
function computer({ platform = 'linux', claude: pretend = { start: 'chat' }, command = '"C:\\node.exe" "C:\\p\\bin\\hoai-core.mjs" --keep-alive', ids = ['912'], pidTaken = false, startUnreadable = false }: Opts = {}) {
  const win = platform === 'win32'
  const sep = win ? '\\' : '/'
  const home = win ? 'C:\\Users\\owner' : platform === 'darwin' ? '/Users/owner' : '/home/owner'
  const at = (...parts: string[]) => [home, ...parts].join(sep)
  const cwd = win ? 'C:\\agents\\agent-one' : `${home}/agents/agent-one`
  const clock = pretendClock(T0)
  const claude = pretendClaude(clock, pretend)
  const recipe = buildLaunchRecipe({ assistantId: '912', cwd, argv: ['--x'], installMethod: 'marketplace', pluginRoot: at('.claude', 'plugins', 'cache', 'hoai', 'hoai', '1.0.0'), node: 'node', startedAt: 'x', pid: LAUNCHER })
  const fs = memoryFs(
    {
      [at('.bgos-agent', 'credentials-912.json')]: JSON.stringify({ pairingToken: 'x', backendUrl: 'x' }),
      [at('.bgos-agent', '912', 'launch.json')]: JSON.stringify(recipe),
      [at('.bgos-agent', '912', 'supervisor.json')]: supervisorFileBody(LAUNCHER, new Date(T0 - 60 * MIN).toISOString()),
      [`${cwd}${sep}.bgos-agent-id`]: '912\n',
    },
    [cwd],
  )
  const reads: string[] = []
  const readFile = fs.readFile
  let procReads = 0
  fs.readFile = (p: string) => {
    reads.push(p)
    assert.doesNotMatch(p, /credentials\.json$/, 'no credential file is read')
    if (p === `/proc/${CLAUDE}/stat` && platform === 'linux') {
      procReads += 1
      return startUnreadable ? null : procStat(pidTaken && procReads > 1 ? TAKEN.linux : STARTED.linux)
    }
    return readFile(p)
  }
  const signIn = (login: string) => fs.writeFile(at('.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: login } }))
  signIn(LOGIN_A)
  let state: Record<string, unknown> = {}
  const daemon = (over: Record<string, unknown> = {}) => {
    state = {
      schemaVersion: 1, assistantId: '912', pid: DAEMON, claudePid: CLAUDE, runningVersion: '1.0.0', pendingRestartVersion: null, turnInFlight: false, turnSignal: 'none',
      pendingMessages: 0, pendingPermissions: 0, activeOperations: 0, threadWork: 0, lastActivityAt: null, ownerWaitingSince: null, sessionId: SESSION, sessionGeneration: 'a'.repeat(32), ...state, ...over,
    }
  }
  daemon()
  const publish = () => fs.writeFile(at('.bgos-plugin-state', '912', 'agent-state.json'), JSON.stringify({ ...state, updatedAt: new Date(clock.now()).toISOString() }))
  const socket = win ? '' : agentServiceNamesFor('912', home, platform)!.current.tmuxSocket
  const execs: Array<{ file: string; args: string[] }> = []
  const keyOrder: string[] = []
  let shown = ''
  const press = (key: 'up' | 'down' | 'enter') => {
    keyOrder.push(key)
    claude.key(key)
  }
  const hash = (text: string) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
  const exec = async (file: string, args: string[], opts?: { env?: Record<string, string> }) => {
    execs.push({ file, args: [...args] })
    const out = (code: number, stdout = '') => ({ code, stdout, stderr: '', error: null, timedOut: false })
    if (win) {
      if (file !== SYSTEM32_POWERSHELL || !args.includes('press')) return out(1)
      const binding = JSON.parse(opts?.env?.HOAI_ACCOUNT_BINDING ?? 'null')
      if (!binding) return out(8)
      const state = JSON.parse(fs.readFile(binding.statePath)!)
      const stop = JSON.parse(fs.readFile(binding.stopPath)!)
      if (!state || state.sessionId !== binding.sessionId || state.sessionGeneration !== binding.sessionGeneration ||
          !stop?.actionable || stop.key !== binding.key || stop.frame !== binding.frame || stop.validFrom !== binding.validFrom) return out(8)
      if (args[args.indexOf('-ExpectHash') + 1] !== hash(claude.screen())) return out(7)
      // as bin/win32-account-screen.ps1, right before the key: the claude by its pid and its start
      const named = Number(args[args.indexOf('-ClaudePid') + 1])
      if (named !== CLAUDE || args[args.indexOf('-ClaudeStart') + 1] !== (pidTaken ? TAKEN.win32 : STARTED.win32)) return out(8)
      press(args[args.indexOf('-Key') + 1] as 'up')
      return out(0)
    }
    if (file === '/bin/ps' && args[1] === 'ppid=') return platform === 'darwin' && args.at(-1) === String(CLAUDE) ? out(0, `  ${PANE_PID}\n`) : out(1)
    if (file === '/bin/ps') {
      // as macOS's ps, the columns asked for, padded: the state and when the claude started
      procReads += 1
      if (platform !== 'darwin' || startUnreadable || args.at(-1) !== String(CLAUDE)) return out(1)
      const start = pidTaken && procReads > 1 ? TAKEN.darwin : STARTED.darwin
      const columns = args.filter((_arg, i) => args[i - 1] === '-o').map((arg) => (arg === 'stat=' ? 'Ss  ' : arg === 'lstart=' ? `${start}    ` : '?'))
      return out(0, `${columns.join(' ')}\n`)
    }
    if (args[1] !== socket) return out(1)
    if (args[2] === 'capture-pane') return out(0, `${(shown = captured(claude.screen()))}\n`)
    // Where the cursor is, is asked of the screen that was read last; a key meets the one that stands there now.
    const did = tmuxKey(args, args[2] === 'if-shell' ? claude.screen() : shown)
    if (!did) return out(1)
    if (did.pressed) press(did.key!.toLowerCase() as 'up')
    return out(0, did.stdout)
  }
  // Windows: the one hidden helper that watches a console, as a pretend process on the pretend clock.
  const watchers: Array<{ args: string[]; opts: any; killed: boolean }> = []
  const spawnImpl: any = (file: string, args: string[], opts: any) => {
    const child: any = new EventEmitter()
    const entry = { args: [...args], opts, killed: false }
    watchers.push(entry)
    execs.push({ file, args: [...args] })
    child.stdout = new EventEmitter()
    child.unref = () => {}
    const show = async () => {
      // first and once: when the claude it was told of started
      const named = Number(args[args.indexOf('-ClaudePid') + 1])
      child.stdout.emit('data', Buffer.from(named === CLAUDE && !startUnreadable ? `HOAI-CLAUDE ${STARTED.win32}\r\n` : 'HOAI-CLAUDE UNREADABLE\r\n'))
      for (let i = 0; i < 400 && !entry.killed; i++) {
        const text = claude.screen()
        const up = /This session belongs to another account|Started as another account|Copy this session to /.test(text)
        // as bin/win32-account-screen.ps1: no word of the chat, only that a session is up
        const window = captured(text).split('\n')
        const clear = recoveredChat(text) ? 'HOAI-SCREEN-CLEAR LIVE\r\n' : `HOAI-SCREEN-CLEAR ${window.length - 1}x${window.at(-1)!.split(':')[1]}\r\n`
        child.stdout.emit('data', Buffer.from(up ? `HOAI-SCREEN ${hash(text)} ${Buffer.from(text, 'utf8').toString('base64')}\r\n` : clear))
        await new Promise((resolve) => setImmediate(resolve))
        await clock.sleep(400)
      }
    }
    child.kill = () => (entry.killed = true)
    setImmediate(show)
    return child
  }
  const logs: string[] = []
  const tables: string[] = []
  const execSync = (file: string, args: string[]) => {
    if (win && args.join(' ').includes('Win32_Process')) {
      tables.push(args.join(' '))
      return { code: 0, stdout: JSON.stringify({ ProcessId: LAUNCHER, CommandLine: command, StartedAtMs: T0 - 60 * MIN - 2_000 }) }
    }
    return { code: 1, stdout: '' }
  }
  const context = (over: Record<string, unknown>) => ({
    home, env: win ? { SystemRoot: 'C:\\Windows' } : {}, platform, fs, exec, execSync, spawnImpl, now: clock.now, sleep: clock.sleep, log: (line: string) => logs.push(line),
    pidAlive: (pid: number) => [LAUNCHER, DAEMON, CLAUDE].includes(pid), uid: 501, assistantIds: ids, tmuxPath: '/usr/bin/tmux', helperDir: 'C:\\hoai\\bin', ...over,
  })
  const pass = async (over: Record<string, unknown> = {}, afterMs = MIN) => {
    await clock.sleep(afterMs)
    publish()
    return runAccountPass(context(over))
  }
  const json = (path: string) => JSON.parse(fs.files.get(path) ?? 'null')
  const stateDir = at('.bgos-agent', '912')
  // The handoff from the daemon after the owner tapped the posted card. The sweep alone never calls it.
  const copy = (key: string, over: Record<string, unknown> = {}) => copyAccountForOwner(
    { assistantId: '912', stateDir, launcherLive: true },
    { ...context(over), login: () => json(at('.claude.json')).oauthAccount.emailAddress,
      claude: () => JSON.parse(fs.readFile(at('.bgos-plugin-state', '912', 'agent-state.json'))!).claudePid },
    key,
  )
  const tap = async (over: Record<string, unknown> = {}) => {
    await pass(over)
    const key = json(at('.bgos-agent', '912', 'account-stop.json')).key
    return { agents: [{ id: '912', ...await copy(key, over) }] }
  }
  /** The daemon's own look at a stop that stands (server.ts, about once a minute), with no watcher around. */
  const tend = async (over: Record<string, unknown> = {}, afterMs = MIN) => {
    await clock.sleep(afterMs)
    publish()
    return tendAccountStop({ assistantId: '912', stateDir, launcherLive: true }, { ...context(over), claude: () => state.claudePid as number, ...over })
  }
  return {
    tend, stateDir, context, publish,
    session: () => json(at('.bgos-plugin-state', '912', 'agent-state.json')),
    fs, clock, claude, signIn, daemon, pass, tap, copy, execs, watchers, logs, reads, keyOrder, home, at, cwd,
    watchPath: at('.bgos-agent', 'watcher', ACCOUNT_WATCH_FILE_NAME),
    answerPath: at('.bgos-agent', '912', ACCOUNT_ANSWER_FILE_NAME),
    watch: () => json(at('.bgos-agent', 'watcher', ACCOUNT_WATCH_FILE_NAME))?.agents?.['912'] ?? null,
    answer: () => json(at('.bgos-agent', '912', ACCOUNT_ANSWER_FILE_NAME)),
    stop: () => json(at('.bgos-agent', '912', 'account-stop.json')),
    /** Rounds until the start up window of a newly seen session is over. */
    settle: async () => {
      for (let i = 0; i <= START_WINDOW_MS / MIN; i++) await pass()
    },
    looks: () => execs.filter((e) => e.args.includes('capture-pane') || e.args.includes('watch')).length,
  }
}
const SYSTEM32_POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const SESSION = '0f6a3c2e-1b4d-4e8f-9a7b-5c6d7e8f9a0b'
/** The login changes, then the question comes up with the next message: what a running agent does. */
const switched = (c: ReturnType<typeof computer>, login = LOGIN_B) => c.signIn(login)

// -- when to look ----------------------------------------------------------------------------------

test('an agent whose login did not change and who owes no message is never looked at', async () => {
  const c = computer()
  for (let i = 0; i < 30; i++) await c.pass()
  assert.equal(c.looks(), 0)
  assert.deepEqual(c.execs, [], 'no process at all')
})

test('the login changed under a running agent: its screen is looked at every round for a day, then every four minutes for as long as the login differs', async () => {
  const c = computer()
  await c.settle()
  switched(c)
  const at: number[] = []
  for (let i = 1; i <= 26 * 60; i++) {
    const before = c.looks()
    await c.pass()
    if (c.looks() > before) at.push(i)
  }
  const day = at.filter((minute) => minute <= 24 * 60)
  assert.deepEqual(day, Array.from({ length: 24 * 60 }, (_, i) => i + 1))
  const after = at.slice(day.length)
  assert.ok(after.at(-1)! > 26 * 60 - 5, `the last look was in minute ${after.at(-1)}`)
  // A look takes a second or two of its own, so a round can fall just short of the four minutes.
  for (let i = 1; i < after.length; i++) assert.ok(after[i]! - after[i - 1]! <= 4, `minute ${after[i - 1]} to ${after[i]}`)
})

test('a message that waits a minute is a reason to look whatever the login did; one that just came is not', async () => {
  const c = computer()
  await c.settle()
  c.daemon({ pendingMessages: 1, ownerWaitingSince: new Date(c.clock.now() + 30_000).toISOString() })
  await c.pass()
  assert.equal(c.looks(), 0, 'it has waited half a minute')
  await c.pass()
  assert.ok(c.looks() > 0)
  // A message from somebody else carries no time: its wait starts when the watcher first sees it.
  const peer = computer()
  await peer.settle()
  peer.daemon({ pendingMessages: 1 })
  await peer.pass()
  assert.equal(peer.looks(), 0)
  await peer.pass()
  assert.ok(peer.looks() > 0)
})

test('a stalled message gets one look, then one every four minutes while it stays so; a new one gets its own look', () => {
  const base = { session: 'claude:1', login: 'b', pending: 1 }
  let prev: any = { session: 'claude:1', login: 'b', sinceMs: 0, spell: '', spellSinceMs: 0, looks: 0, lastLookMs: null, pendingSinceMs: null }
  const at: number[] = []
  for (let minute = 101; minute <= 125; minute++) {
    const decided = decideAccountLook({ nowMs: minute * MIN, prev, ...base, waitingSinceMs: 100 * MIN })
    if (decided.look) at.push(minute)
    if (decided.look) assert.equal(decided.look, 'message_stalled')
    prev = decided.watch
  }
  assert.deepEqual(at, [101, 105, 109, 113, 117, 121, 125])
  assert.equal(decideAccountLook({ nowMs: 126 * MIN, prev, ...base, waitingSinceMs: 124 * MIN }).look, 'message_stalled', 'another message')
})

test('a login change in a session that is writing gets no look: the question would have stopped it; one still for a minute is looked at', () => {
  const prev = { session: 'claude:1', login: 'a', sinceMs: 0, spell: '', spellSinceMs: 0, looks: 0, lastLookMs: null, pendingSinceMs: null }
  const base = { session: 'claude:1', login: 'b', waitingSinceMs: null, pending: 0 }
  const busy = decideAccountLook({ nowMs: 100 * MIN, prev, ...base, progressMs: 100 * MIN - 30_000 })
  assert.equal(busy.look, null)
  assert.equal(busy.watch.login, 'a', 'the change is kept for when it stops')
  assert.equal(decideAccountLook({ nowMs: 101 * MIN, prev: busy.watch, ...base, progressMs: 100 * MIN - 30_000 }).look, 'login_changed')
})

test('a turn that runs long is no reason to look: the message waits, but the session writes its transcript or its hook events', async () => {
  for (const which of ['transcript', 'hooks', 'none'] as const) {
    const c = computer({ claude: { start: 'chat' } })
    await c.settle()
    c.daemon({ sessionId: SESSION, pendingMessages: 1, ownerWaitingSince: new Date(c.clock.now()).toISOString(), lastActivityAt: new Date(c.clock.now()).toISOString() })
    const path = which === 'transcript'
      ? transcriptPathFor({ configDir: c.at('.claude'), cwd: c.cwd, sessionId: SESSION })
      : hookSpoolPathFor({ env: {}, home: c.home, sessionId: SESSION })
    for (let minute = 0; minute < 20; minute++) {
      if (which !== 'none') {
        c.fs.writeFile(path, 'x')
        c.fs.touch(path, c.clock.now() + MIN - 10_000)
      }
      // its daemon goes on delivering, which is no sign of the session
      c.daemon({ lastActivityAt: new Date(c.clock.now() + MIN).toISOString() })
      await c.pass()
    }
    if (which === 'none') assert.ok(c.looks() > 0, 'a session that wrote nothing for a minute, with a message waiting, is looked at')
    else assert.equal(c.looks(), 0, `writing its ${which}`)
  }
})

test('a session the watcher has just met is left to the start up gate, so two hands never press at once', async () => {
  const c = computer({ claude: { start: 'account' } })
  await c.pass()
  switched(c)
  c.daemon({ pendingMessages: 1, ownerWaitingSince: new Date(T0).toISOString() })
  let minutes = 0
  while (c.looks() === 0 && minutes < 30) {
    await c.pass()
    minutes += 1
  }
  assert.ok(minutes * MIN >= START_WINDOW_MS, `first look after ${minutes} min`)
  // claude started again: a new session, and the wait starts over.
  const again = computer({ claude: { start: 'account' } })
  await again.settle()
  again.daemon({ claudePid: 7003 })
  switched(again)
  await again.pass({ pidAlive: () => true })
  assert.equal(again.looks(), 0)
})

test('a daemon that says nothing any more, and a login nobody can read, are no reason to look', async () => {
  const c = computer()
  await c.settle()
  switched(c)
  await c.pass({ pidAlive: () => false })
  assert.equal(c.looks(), 0)
  c.fs.writeFile(c.at('.claude.json'), '{"oauth')
  await c.pass()
  assert.equal(c.looks(), 0)
  switched(c)
  await c.pass()
  assert.ok(c.looks() > 0, 'read again: the change still stands')
})

test('only the agents the switch cleared, and nothing at all for none', async () => {
  for (const ids of [[], ['913']]) {
    const c = computer({ ids, claude: { start: 'account' } })
    await c.settle()
    switched(c)
    await c.pass()
    assert.equal(c.looks(), 0)
  }
})

test('the window at a start is one minute: a session met half a minute ago is not looked at, one met a minute ago is, and no look presses a key', async () => {
  // hoai's own watch at a start on Windows runs longer than this. Both only read the screen, so they may overlap.
  const c = computer({ claude: { start: 'account' } })
  await c.pass()
  switched(c)
  c.daemon({ pendingMessages: 1, ownerWaitingSince: new Date(T0).toISOString() })
  await c.pass({}, MIN / 2)
  assert.equal(c.watch().sinceMs, T0 + MIN)
  assert.equal(c.looks(), 0)
  await c.pass({}, MIN / 2)
  assert.ok(c.looks() > 0)
  assert.deepEqual(c.keyOrder, [])
})

for (const platform of ['linux', 'darwin', 'win32'] as const) {
  test(`${platform}: the background sweep never consents and keeps one key through both screens until the stop clears`, async () => {
    const c = computer({ platform, claude: { start: 'account' } })
    await c.settle()
    switched(c)
    await c.pass()
    assert.deepEqual(c.keyOrder, [], 'no owner tap')
    const stop = c.stop()
    assert.equal(stop.claudePid, CLAUDE)
    assert.equal(stop.login, loginToken(LOGIN_B))
    assert.ok(stop.key)
    assert.doesNotMatch(JSON.stringify(stop), /@|owner-|Next step/)
    c.claude.screen = () => confirmScreen()
    for (let i = 0; i < 12; i++) await c.pass()
    assert.equal(c.stop().key, stop.key)
    assert.deepEqual(c.keyOrder, [])
    assert.equal(c.answer(), null)
    c.claude.screen = () => CHAT
    await c.pass()
    assert.equal(c.stop(), null)
    c.daemon({ pendingMessages: 1, ownerWaitingSince: new Date(c.clock.now()).toISOString() })
    c.claude.screen = () => accountScreen()
    await c.pass()
    assert.ok(c.stop().key)
    assert.notEqual(c.stop().key, stop.key)
    assert.deepEqual(c.keyOrder, [])
  })
}

test('a failed screen read or temporarily unreadable stop cannot cause another owner card', async () => {
  const c = computer({ claude: { start: 'account' } })
  await c.settle()
  switched(c)
  await c.pass()
  const key = c.stop().key
  c.claude.screen = () => `${CHAT}\nThis session belongs to another account`
  await c.pass()
  assert.equal(c.stop().key, key, 'an old message box above a partial redraw is not a recovery')
  c.claude.screen = () => accountScreen()
  await c.pass({ exec: async () => ({ code: 1, stdout: '' }) })
  assert.equal(c.stop().key, key)
  const read = c.fs.readFile
  c.fs.readFile = p => p.endsWith('account-stop.json') ? null : read(p)
  await c.pass()
  c.fs.readFile = read
  assert.equal(c.stop().key, key)
  assert.deepEqual(c.keyOrder, [])
})

// -- answering -------------------------------------------------------------------------------------

for (const start of ['account', 'legacy', 'confirm'] as const) {
  test(`a running Mac agent at ${start}: from pane to one card, then the owner's tap and only the remaining choices`, async () => {
    const c = computer({ platform: 'darwin', claude: start === 'legacy'
      ? { start: 'account', account: { head: 'Started as another account', numbered: true } }
      : { start } })
    await c.settle()
    switched(c)
    const posts: Array<{ text: string; callbackData: string }> = []
    let tapped = false
    const card = createAccountCardIntake({ reach: async () => 0, said: async () => false,
      dir: c.at('.bgos-agent', '912'), fs: c.fs, now: c.clock.now, ownerId: '7', ownerChat: () => '12',
      agentName: () => 'Ava', login: () => LOGIN_B, claude: () => CLAUDE, session: c.session, log: line => c.logs.push(line),
      post: async (_chat, text, button) => { posts.push({ text, callbackData: button.callbackData }); return 200 },
      readMessage: async () => tapped ? {
        id: 200, chatId: 12, sender: 'assistant', text: posts[0]!.text, answeredAt: new Date(c.clock.now()).toISOString(),
        humanPrincipal: true, answerPayload: { answeredByUserId: '7', callbackData: posts[0]!.callbackData },
      } : null,
      findCard: async () => null, notify: async () => assert.fail(),
      copy: key => c.copy(key),
    })
    for (let i = 0; i < 3; i++) {
      await c.pass()
      await card.tick()
    }
    assert.equal(posts.length, 1)
    assert.doesNotMatch(posts[0]!.text, /@|owner-b/)
    assert.deepEqual(c.keyOrder, [])
    tapped = true
    await c.clock.sleep(MIN)
    await card.tick()
    await card.tick()
    assert.equal(posts.length, 1)
    assert.deepEqual(c.claude.picked, start === 'confirm' ? ['Continue'] : [`Copy to ${LOGIN_B} and continue`, 'Continue'])
    assert.equal(c.answer().outcome, 'answered')
  })
}

test('a changed source account or an earlier stop key cannot authorize any key', async () => {
  const c = computer({ claude: { start: 'account' } })
  await c.settle()
  switched(c)
  await c.pass()
  const first = c.stop().key
  c.claude.screen = () => accountScreen({ from: LOGIN_C })
  assert.equal((await c.copy(first)).why, 'source_changed')
  await c.pass()
  assert.notEqual(c.stop().key, first)
  assert.equal((await c.copy(first)).why, 'stop_changed')
  assert.deepEqual(c.keyOrder, [])
})

// Round 5 (B2): after Continue a REAL agent shows its banner and conversation above the box, not the
// helper's six rows. The recorded panes, as a plain tmux capture reads them.
const recordedLive = (() => {
  const plain = (text: string) => text.replace(/\x1b\[[0-9;:]*m/g, '')
  const fixture = (path: string) => readFileSync(new URL(`./fixtures/${path}`, import.meta.url), 'utf8')
  const trust = JSON.parse(fixture('trust-widths-2.1.353.json')).paints['trust-80-2.1.353']
  return {
    '2.1.310 dark-256 cleared': plain(fixture('claude-2.1.310-composer/dark-256-2b-cleared.ansi')),
    '2.1.310 light-tc pasted': plain(fixture('claude-2.1.310-composer/light-tc-4-pasted-multiline.ansi')),
    '2.1.319 launch line on the rule': plain(fixture('claude-2.1.319-composer/pane.ansi')),
    '2.1.353 at 80': shown(trust.screen + trust.down.join('') + trust.live, 80, 30),
    // rvplug533 (finding 2): the pane that really stands after Copy and Continue, the title in the box's top line
    '2.1.354 after the copy, titled': LIVE_354['after Copy and Continue, the title in the top line']!.pane,
    '2.1.354 in a turn': LIVE_354['in a turn']!.pane,
  }
})()

for (const platform of ['linux', 'darwin'] as const) {
  for (const [name, pane] of Object.entries(recordedLive)) {
    test(`round 5 B2 ${platform}: a tap that ends on a real recorded live pane (${name}) is answered and the stop is gone`, async () => {
      const c = computer({ platform, claude: { start: 'account', afterContinue: pane } })
      await c.settle()
      switched(c)
      const out: any = await c.tap()
      assert.deepEqual(c.keyOrder, ['down', 'down', 'enter', 'up', 'enter'])
      assert.deepEqual(c.claude.picked, [`Copy to ${LOGIN_B} and continue`, 'Continue'])
      assert.deepEqual(out.agents.map((a: any) => [a.id, a.outcome]), [['912', 'answered']])
      assert.equal(c.answer().outcome, 'answered')
      assert.equal(c.stop(), null, 'the stop file is removed')
      for (let i = 0; i < 5; i++) await c.pass()
      assert.equal(c.stop(), null)
      assert.equal(c.keyOrder.length, 5, 'no key after the answer')
    })
  }
}

for (const platform of ['linux', 'darwin', 'win32'] as const) {
  test(`${platform}: after the owner taps, the question is answered once, Copy then Continue, and the answer is on disk for its owner's line`, async () => {
    const c = computer({ platform, claude: { start: 'account', windows: platform === 'win32' } })
    await c.settle()
    assert.equal(c.looks(), 0)
    switched(c)
    const out: any = await c.tap()
    assert.deepEqual(c.keyOrder, ['down', 'down', 'enter', 'up', 'enter'])
    assert.deepEqual(c.claude.picked, [`Copy to ${LOGIN_B} and continue`, 'Continue'])
    assert.deepEqual(out.agents.map((a: any) => [a.id, a.outcome]), [['912', 'answered']])
    const answer = c.answer()
    assert.equal(answer.outcome, 'answered')
    assert.ok(Date.parse(answer.answeredAt) > 0)
    assert.equal(c.stop(), null)
    await c.pass() // update the login baseline after live recovery
    const before = c.looks()
    for (let i = 0; i < 30; i++) assert.deepEqual(await c.pass(), { agents: [] }, 'it is on the new login now: no reason to look')
    assert.equal(c.looks(), before)
    assert.equal(c.keyOrder.length, 5)
    assert.ok(c.watchers.every((w) => w.killed), 'the console helper it started is stopped')
    if (platform === 'win32') {
      // the console of the agent's own launcher, never the Helper's own
      const consoles = c.execs.filter((e) => e.args.includes('-ConsolePid')).map((e) => e.args[e.args.indexOf('-ConsolePid') + 1])
      assert.ok(consoles.length >= 6, 'the watch and five presses')
      assert.deepEqual([...new Set(consoles)], [String(LAUNCHER)])
    }
  })

  for (const lateMs of [1_500, 5_000]) {
    test(`${platform}: a screen that repaints ${lateMs} ms late gets the same five keys`, async () => {
      const c = computer({ platform, claude: { start: 'account', lateMs, windows: platform === 'win32' } })
      await c.settle()
      switched(c)
      await c.tap()
      assert.deepEqual(c.keyOrder, ['down', 'down', 'enter', 'up', 'enter'])
      assert.deepEqual(c.claude.picked, [`Copy to ${LOGIN_B} and continue`, 'Continue'])
    })
  }

  test(`${platform}: one try per event: a screen that never shows a key gets that one key, ever, until the login changes again`, async () => {
    const c = computer({ platform, claude: { start: 'account', deafTo: 1 } })
    await c.settle()
    switched(c)
    const out: any = await c.tap()
    assert.deepEqual(out.agents.map((a: any) => a.outcome), ['stuck'])
    c.daemon({ pendingMessages: 1, ownerWaitingSince: new Date(c.clock.now()).toISOString() })
    for (let i = 0; i < 40; i++) await c.pass()
    assert.deepEqual(c.keyOrder, ['down'])
    assert.equal(c.answer().outcome, 'stuck')
    assert.ok(c.logs.some((line) => /stuck account:key_not_seen/.test(line)), c.logs.join('\n'))
  })
}

test('right before each walk the same claude must still be there: one started again since the round began gets no key, and no try', async () => {
  const c = computer({ claude: { start: 'account' } })
  await c.settle()
  switched(c)
  const statePath = c.at('.bgos-plugin-state', '912', 'agent-state.json')
  const read = c.fs.readFile
  let reads = 0
  c.fs.readFile = (p: string) => {
    const text = read(p)
    if (p !== statePath || !text || reads++ === 0) return text
    return JSON.stringify({ ...JSON.parse(text), claudePid: 7003 })
  }
  const out: any = await c.pass({ pidAlive: () => true })
  assert.deepEqual(out.agents.map((a: any) => [a.outcome, a.why]), [['session_changed', 'claude_changed']])
  assert.deepEqual(c.keyOrder, [])
  assert.equal(c.answer(), null)
  assert.equal(c.looks(), 0, 'not even a look')
})

for (const platform of ['linux', 'darwin', 'win32'] as const) {
  test(`${platform}: a claude started again during the walk gets no further key: the walk ends at its next look, and the try stands`, async () => {
    const c = computer({ platform, claude: { start: 'account', windows: platform === 'win32' } })
    await c.settle()
    switched(c)
    const statePath = c.at('.bgos-plugin-state', '912', 'agent-state.json')
    let restarted = false
    const key = c.claude.key
    c.claude.key = (k) => {
      key(k)
      restarted = true
    }
    const read = c.fs.readFile
    c.fs.readFile = (p: string) => {
      const text = read(p)
      return p === statePath && text && restarted ? JSON.stringify({ ...JSON.parse(text), claudePid: 7003 }) : text
    }
    const out: any = await c.tap({ pidAlive: () => true })
    assert.deepEqual(c.keyOrder, ['down'])
    assert.deepEqual(out.agents.map((a: any) => [a.outcome, a.why]), [['ended', 'account:claude_changed']])
    assert.equal(c.answer().outcome, 'ended')
  })

  test(`${platform}: the claude is known by its pid and its start: one that ended and whose pid another process took gets no key, and that is no try`, async () => {
    // alive by pid all along (the agent state still names it), so only its start tells
    const c = computer({ platform, claude: { start: 'account', windows: platform === 'win32' }, pidTaken: true })
    await c.settle()
    switched(c)
    const out: any = await c.tap()
    assert.deepEqual(c.keyOrder, [])
    assert.deepEqual(out.agents.map((a: any) => [a.outcome, a.why]), [['ended', 'account:claude_changed']])
    assert.equal(c.answer(), null, 'no key went out: no try')
    assert.ok(c.logs.some((line) => /: ended account:claude_changed/.test(line)), c.logs.join('\n'))
    if (platform === 'win32') {
      const watch = c.execs.find((e) => e.args.includes('watch'))!
      assert.equal(watch.args[watch.args.indexOf('-ClaudePid') + 1], String(CLAUDE), 'the watch is told which claude')
    }
  })

  test(`${platform}: a claude whose start cannot be read gets no key, and that is no try`, async () => {
    const c = computer({ platform, claude: { start: 'account', windows: platform === 'win32' }, startUnreadable: true })
    await c.settle()
    switched(c)
    const out: any = await c.tap()
    assert.deepEqual(c.keyOrder, [])
    assert.deepEqual(out.agents.map((a: any) => [a.outcome, a.why]), [['unreadable', 'account:key_not_written']])
    assert.equal(c.answer(), null)
    assert.equal(c.execs.filter((e) => e.args.includes('press') || e.args.includes('if-shell')).length, 0, 'nothing that could send a key was started')
  })
}

test('one walk per console: while an earlier walk holds the console the Helper presses nothing and makes no try', async () => {
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    const c = computer({ platform, claude: { start: 'account', windows: platform === 'win32' } })
    await c.settle()
    switched(c)
    const held = c.at('.bgos-agent', '912', 'account-console', 'walk-4242-0123456789ab.json')
    c.fs.writeFile(held, JSON.stringify({ schemaVersion: 1, pid: LAUNCHER, untilMs: c.clock.now() + 10 * MIN, keyAtMs: null }))
    const out: any = await c.tap()
    assert.deepEqual(out.agents.map((a: any) => [a.outcome, a.why]), [['held', 'account:console_busy']], platform)
    assert.deepEqual(c.keyOrder, [])
    assert.equal(c.answer(), null, 'no try')
    c.fs.rm(held)
    await c.tap()
    assert.deepEqual(c.claude.picked, [`Copy to ${LOGIN_B} and continue`, 'Continue'], platform)
    assert.deepEqual(c.fs.listDir(c.at('.bgos-agent', '912', 'account-console')), [], 'and it let go of it')
  }
})

test('an arrow whose screen went away before it showed is a try all the same: written with how it ended, and no other key for that event', async () => {
  const c = computer({ claude: { start: 'account', lateMs: Number.POSITIVE_INFINITY } })
  await c.settle()
  switched(c)
  const key = c.claude.key
  c.claude.key = (k) => {
    key(k)
    // something else answered it, or its claude ended: the chat stands where the question was
    c.claude.screen = () => CHAT
  }
  const out: any = await c.tap()
  assert.deepEqual(c.keyOrder, ['down'])
  assert.deepEqual(out.agents.map((a: any) => [a.outcome, a.why]), [['none', 'screen_went_away']])
  assert.deepEqual([c.answer().outcome, c.answer().why], ['none', 'screen_went_away'])
  c.claude.screen = () => accountScreen({ at: 0 })
  c.daemon({ pendingMessages: 1, ownerWaitingSince: new Date(c.clock.now()).toISOString() })
  for (let i = 0; i < 30; i++) await c.pass()
  assert.deepEqual(c.keyOrder, ['down'])
})

test('the try is on disk before the first key', async () => {
  const c = computer({ claude: { start: 'account' } })
  await c.settle()
  switched(c)
  let atFirstKey: any = null
  const key = c.claude.key
  c.claude.key = (k) => {
    atFirstKey ??= c.answer()
    key(k)
  }
  await c.tap()
  assert.equal(atFirstKey?.outcome, 'trying')
  assert.ok(atFirstKey.event && atFirstKey.triedAt)
})

test('a try that cannot be written, or does not read back, presses nothing', async () => {
  for (const break_ of ['throws', 'loses'] as const) {
    const c = computer({ claude: { start: 'account' } })
    await c.settle()
    switched(c)
    const rename = c.fs.rename
    c.fs.rename = (from, to) => {
      if (!to.endsWith(ACCOUNT_ANSWER_FILE_NAME)) return rename(from, to)
      if (break_ === 'throws') throw new Error('no space left')
    }
    const out: any = await c.tap()
    assert.deepEqual(c.keyOrder, [], break_)
    assert.deepEqual(out.agents.map((a: any) => a.outcome), ['held'])
  }
})

test('a record of a try that cannot be read counts as a try: no key for that event', async () => {
  const c = computer({ claude: { start: 'account' } })
  await c.settle()
  c.fs.writeFile(c.answerPath, '{"event":"cla')
  switched(c)
  await c.tap()
  for (let i = 0; i < 20; i++) await c.pass()
  assert.deepEqual(c.keyOrder, [])
  assert.equal(c.answer().outcome, 'record_lost')
  // Locked for a moment, it only waits: nothing is started, and the record stays as it is.
  const locked = computer({ claude: { start: 'account' } })
  await locked.settle()
  const earlier = JSON.stringify({ schemaVersion: 1, event: 'claude:6001 login:0', outcome: 'answered' })
  locked.fs.writeFile(locked.answerPath, earlier)
  const read = locked.fs.readFile
  locked.fs.readFile = (p) => (p === locked.answerPath ? null : read(p))
  switched(locked)
  await locked.tap()
  assert.deepEqual(locked.keyOrder, [])
  assert.equal(locked.looks(), 1, 'the read-only sweep alone looked')
  locked.fs.readFile = read
  assert.equal(locked.fs.readFile(locked.answerPath), earlier)
  await locked.tap()
  assert.equal(locked.keyOrder.length, 5)
})

test('a tap cannot copy to another login than this computer uses now', async () => {
  const c = computer({ claude: { start: 'account', account: { now: LOGIN_C }, confirm: { to: LOGIN_C } } })
  await c.settle()
  switched(c)
  const out: any = await c.tap()
  assert.deepEqual(out.agents.map((a: any) => [a.outcome, a.why]), [['ended', 'session_changed']])
  assert.deepEqual(c.keyOrder, [])
  assert.equal(c.answer(), null, 'no key went out, so it was no try')
  assert.doesNotMatch(c.logs.join('\n'), /@/)
  // The owner switches to that login too: now it is the one on the screen.
  switched(c, LOGIN_C)
  await c.tap()
  assert.deepEqual(c.claude.picked, [`Copy to ${LOGIN_C} and continue`, 'Continue'])
})

test('a second switch in the same session is a new event', async () => {
  const c = computer({ claude: { start: 'account' } })
  await c.settle()
  switched(c)
  await c.tap()
  assert.equal(c.answer().outcome, 'answered')
  const first = c.answer().event
  switched(c, LOGIN_C)
  const before = c.looks()
  await c.pass()
  assert.ok(c.looks() > before)
  assert.equal(c.answer().event, first, 'looked at, nothing to answer')
})

test('"nothing was sent" is named and gets no key: the question opens with the next message', async () => {
  const c = computer({ claude: { start: '  This session belongs to another account, so nothing was sent. Send a message to choose which account to use.\n\n❯ ' as never } })
  await c.settle()
  switched(c)
  await c.pass()
  assert.deepEqual(c.keyOrder, [])
  assert.ok(c.logs.some((line) => /912: nothing_sent/.test(line)), c.logs.join('\n'))
})

// -- Windows: whose console ------------------------------------------------------------------------

test('Windows: only the console of this agent\'s own unattended launcher, proven by the process table read now', async () => {
  for (const [command, why] of [
    ['"C:\\Windows\\notepad.exe" x', 'another program has the pid'],
    ['"C:\\node.exe" "C:\\p\\bin\\hoai-core.mjs"', 'a person typed hoai: they are asked themselves'],
    ['', 'the command line cannot be read'],
  ] as const) {
    const c = computer({ platform: 'win32', command, claude: { start: 'account' } })
    await c.settle()
    switched(c)
    await c.pass()
    assert.equal(c.watchers.length, 0, why)
    assert.deepEqual(c.keyOrder, [], why)
  }
})

test('no login and no words reach a command line, on either kind of computer', async () => {
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    const c = computer({ platform, claude: { start: 'account' } })
    await c.settle()
    switched(c)
    await c.tap()
    assert.equal(c.claude.picked.length, 2)
    assert.doesNotMatch(JSON.stringify(c.execs), /@|owner-/)
    const files = [...c.fs.files].filter(([path]) => /account-(watch|answer)/.test(path)).map(([, text]) => text).join('\n')
    assert.ok(files)
    assert.doesNotMatch(files, /@|owner-/, 'nor a file')
  }
})

test('the token of a login is one way and tells two logins apart', () => {
  assert.match(loginToken(LOGIN_A) ?? '', /^login:[0-9a-f]{32}$/)
  assert.notEqual(loginToken(LOGIN_A), loginToken(LOGIN_B))
  assert.equal(loginToken(LOGIN_A.toUpperCase()), loginToken(LOGIN_A))
  assert.equal(loginToken(null), null)
})

// -- it never stops the watcher --------------------------------------------------------------------

test('a slow consent walk yields between reads, and one agent\'s failure is its own', async () => {
  const c = computer({ claude: { start: 'account', lateMs: 5_000 } })
  await c.settle()
  switched(c)
  let beats = 0
  await c.tap({ keepOnline: async () => void (beats += 1) })
  assert.ok(beats >= 10, `${beats} beats`)
  const broken = computer({ claude: { start: 'account' } })
  await broken.settle()
  switched(broken)
  const out: any = await broken.pass({ exec: async () => { throw new Error('boom owner@example.com') } })
  assert.deepEqual(out.agents.map((a: any) => a.outcome), ['error'])
  assert.doesNotMatch(broken.logs.join('\n'), /@/)
})

test('a watch file that cannot be read starts over: it only loses the reason to look, never a try', async () => {
  const c = computer({ claude: { start: 'account' } })
  await c.settle()
  c.fs.writeFile(c.watchPath, 'not json')
  await c.pass()
  assert.equal(c.watch().session, `claude:${CLAUDE}`)
  assert.equal(c.looks(), 0)
})

test('it holds no key of its own and no way to type', () => {
  const source = readFileSync(new URL('../lib/watcher-account.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /send-keys|SendKeys|'Enter'|'Down'|'Up'|taskkill|\.kill\(/)
})

test('account walk refusal logs only the outcome and reason even below the footer', async () => {
  const c = computer({ claude: { start: 'account' } })
  await c.settle()
  switched(c)
  await c.pass()
  c.claude.screen = () => accountScreen({ below: ['private-token-984'] })
  assert.equal((await c.copy(c.stop().key)).why, 'account:below_footer')
  assert.deepEqual(c.keyOrder, [])
  assert.match(c.logs.join('\n'), /refused account:below_footer/)
  assert.doesNotMatch(c.logs.join('\n'), /private-token|Exit Claude Code|@/)
})

test('a live recovery during the walk retires the stop before a same-PID recurrence', async () => {
  const c = computer({ claude: { start: 'account' } })
  await c.settle()
  switched(c)
  await c.pass()
  const first = c.stop().key
  const callbacks: string[] = []
  const card = createAccountCardIntake({ reach: async () => 0, said: async () => false,
    dir: c.at('.bgos-agent', '912'), fs: c.fs, now: c.clock.now, ownerId: '7', ownerChat: () => '12',
    agentName: () => 'Ava', login: () => LOGIN_B, claude: () => CLAUDE, session: c.session, log: () => {},
    post: async (_chat, _text, button) => callbacks.push(button.callbackData),
    findCard: async () => null, notify: async () => assert.fail(),
    readMessage: async () => null, copy: async () => assert.fail(),
  })
  await card.tick()
  assert.equal((await c.copy(first)).outcome, 'answered')
  c.claude.screen = () => accountScreen()
  await c.pass()
  await card.tick()
  assert.equal(new Set(callbacks).size, 2)
  assert.notEqual(c.stop().key, first)
  assert.equal((await c.copy(first)).why, 'stop_changed')
})

// -- rvplug533 -----------------------------------------------------------------------------------------------

/** The recorded 2.1.354 question, which takes its five recorded keys and then shows the pane recorded after them. */
function recorded354(c: ReturnType<typeof computer>) {
  const looks = looks354()
  const keys = ['down', 'down', 'enter', 'up', 'enter']
  let at = 0
  c.claude.screen = () => looks[at] ?? LIVE_354['after Copy and Continue, the title in the top line']!.pane
  c.claude.key = (key) => {
    assert.equal(key, keys[at], `key ${at}`)
    at += 1
  }
}
/** An agent on that question, its watcher's pass and its daemon's card. */
async function stopped354(over: { session?: () => any } = {}) {
  const c = computer()
  await c.settle()
  switched(c, LOGIN_354)
  recorded354(c)
  await c.pass()
  const posts: Array<{ text: string; callbackData: string }> = []
  const notices: string[] = []
  let answered = false
  const card = createAccountCardIntake({ reach: async () => 0, said: async () => false,
    dir: c.stateDir, fs: c.fs, now: c.clock.now, ownerId: '7', ownerChat: () => '12', agentName: () => 'Ava', login: () => LOGIN_354,
    claude: () => CLAUDE, session: over.session ?? c.session, log: () => {},
    post: async (_chat, text, button) => posts.push({ text, callbackData: button.callbackData }),
    readMessage: async (_chat, id) => answered ? {
      id, chatId: 12, sender: 'assistant', text: posts[id - 1]!.text, answeredAt: new Date(c.clock.now()).toISOString(),
      humanPrincipal: true, answerPayload: { answeredByUserId: '7', callbackData: posts[id - 1]!.callbackData },
    } as any : null,
    findCard: async () => null, notify: async (_chat, text) => { notices.push(text) }, copy: (key) => c.copy(key, over),
  })
  await card.tick()
  return { c, card, posts, notices, tap: async () => { answered = true; await c.clock.sleep(MIN); await card.tick() } }
}

test('rvplug533 2 and 3: the recorded 2.1.354 question gets one card, the tap picks Copy and Continue, and the titled chat after it is the answer', async () => {
  const { c, card, posts, notices, tap } = await stopped354()
  assert.equal(c.stop().actionable, true)
  assert.equal(c.stop().login, loginToken(LOGIN_354))
  assert.equal(c.stop().source, null, 'the screen names no login it started as')
  assert.equal(posts.length, 1)
  for (let i = 0; i < 20; i++) {
    await c.pass()
    await card.tick()
  }
  assert.deepEqual([posts.length, notices, c.keyOrder], [1, [], []], 'one card, no key without the tap')
  await tap()
  assert.deepEqual(c.keyOrder, ['down', 'down', 'enter', 'up', 'enter'])
  assert.equal(c.answer().outcome, 'answered')
  assert.equal(c.stop(), null)
  assert.deepEqual(notices, [])
  for (let i = 0; i < 20; i++) {
    await c.pass()
    await card.tick()
  }
  assert.deepEqual([c.stop(), posts.length, notices, c.keyOrder.length], [null, 1, [], 5])
})

test('rvplug533 3: the 2.1.352 question drawn with a ─ line gets its card as well', async () => {
  const { c, card, posts } = await stoppedAgent()
  const screen = c.claude.screen
  c.claude.screen = () => screen().replaceAll('▔', '─')
  await c.pass()
  await card.tick()
  assert.equal(c.stop().actionable, true)
  assert.equal(posts.length, 1)
})

test('rvplug533 5: the copy is a chat of its own: an id published right after Continue, by the same claude, still ends answered', async () => {
  for (const changed of [{ sessionId: '1f6a3c2e-1b4d-4e8f-9a7b-5c6d7e8f9a0b', sessionGeneration: 'c'.repeat(32) }, { sessionGeneration: 'c'.repeat(32) }]) {
    let live: any = { sessionId: SESSION, sessionGeneration: 'a'.repeat(32) }
    const { c, notices, tap } = await stopped354({ session: () => live })
    const key = c.claude.key
    c.claude.key = (k) => {
      key(k)
      if (c.keyOrder.length < 5) return
      live = { ...live, ...changed }
      const path = c.at('.bgos-plugin-state', '912', 'agent-state.json')
      c.fs.writeFile(path, JSON.stringify({ ...JSON.parse(c.fs.readFile(path)!), ...changed }))
    }
    await tap()
    assert.deepEqual(c.keyOrder, ['down', 'down', 'enter', 'up', 'enter'])
    assert.equal(c.answer().outcome, 'answered', c.answer().why)
    assert.deepEqual([c.stop(), notices], [null, []])
  }
})

test('rvplug533 5: another claude after Continue is still no answer, and the walk ends', async () => {
  const { c, notices, tap } = await stopped354()
  const key = c.claude.key
  c.claude.key = (k) => {
    key(k)
    if (c.keyOrder.length < 5) return
    const path = c.at('.bgos-plugin-state', '912', 'agent-state.json')
    c.fs.writeFile(path, JSON.stringify({ ...JSON.parse(c.fs.readFile(path)!), claudePid: 7009 }))
  }
  await tap()
  assert.deepEqual([c.answer().outcome, c.answer().why], ['ended', 'copy:claude_changed'])
  assert.equal(notices.length, 1)
})

test('rvplug533 4: with the watcher\'s pass off for this agent, its daemon keeps the stop while the question stands and drops it once the chat is back', async () => {
  const c = computer({ claude: { start: 'account' } })
  await c.settle()
  switched(c)
  await c.pass()
  const { key } = c.stop()
  for (let i = 0; i < 5; i++) {
    await c.tend()
    assert.equal(c.stop()?.key, key, 'the question still stands')
    assert.equal(accountStopPending(c.fs, c.stateDir, CLAUDE), true)
  }
  // the owner answers in the window; no pass runs any more
  c.claude.screen = () => LIVE_354['idle, the plain footer']!.pane
  await c.tend()
  assert.equal(c.stop(), null)
  assert.equal(accountStopPending(c.fs, c.stateDir, CLAUDE), false)
  assert.deepEqual(c.keyOrder, [], 'looking presses nothing')
  const looks = c.looks()
  await c.tend()
  assert.equal(c.looks(), looks, 'no stop, no look')
})

test('rvplug533 4: a stop with no session known, or a file nobody can read, is dropped by the live chat too, and by nothing less', async () => {
  for (const [what, write] of Object.entries({
    'no session': (c: ReturnType<typeof computer>) => c.fs.writeFile(c.at('.bgos-agent', '912', 'account-stop.json'), JSON.stringify({ schemaVersion: 1, key: 'd'.repeat(32), claudePid: CLAUDE, login: null, source: null, actionable: false, sessionId: null, sessionGeneration: null, frame: null, validFrom: 0 })),
    'not readable': (c: ReturnType<typeof computer>) => c.fs.writeFile(c.at('.bgos-agent', '912', 'account-stop.json'), '{}'),
  })) {
    const c = computer()
    await c.pass()
    if (what === 'no session') c.daemon({ sessionId: null, sessionGeneration: null })
    write(c)
    c.claude.screen = () => ''
    await c.tend()
    assert.ok(c.stop(), `${what}: a blank screen drops nothing`)
    c.claude.screen = () => CHAT
    await c.tend()
    assert.equal(c.stop(), null, what)
  }
})

test('rvplug533 4: a stop of a claude that ended holds nothing: not the daemon\'s keys, not the next pass, not the limit watch', async () => {
  const { c } = await stoppedAgent()
  const file = c.at('.bgos-agent', '912', 'account-stop.json')
  const stop = c.fs.readFile(file)!
  assert.equal(accountStopPending(c.fs, c.stateDir, 7009), false, 'claude started again')
  assert.equal(accountStopPending(c.fs, c.stateDir, CLAUDE), true)
  assert.equal(accountStopPending(c.fs, c.stateDir, null), true, 'a claude nobody can name proves nothing')
  // the daemon of the new claude
  c.daemon({ claudePid: 7009 })
  await c.tend({ pidAlive: () => true })
  assert.equal(c.stop(), null)
  // the watcher, by the published state of the new claude, inside that claude's start window
  c.fs.writeFile(file, stop)
  await c.pass({ pidAlive: () => true })
  assert.equal(c.stop(), null)
  // the limit watch: a stop whose claude is gone, nobody new known
  c.fs.writeFile(file, stop)
  c.daemon({ claudePid: CLAUDE })
  c.publish()
  const row = { assistantId: '912', stateDir: c.stateDir }
  assert.equal(dropEndedAccountStop(row, c.context({ pidAlive: (pid: number) => pid !== CLAUDE })), true)
  assert.equal(c.stop(), null)
  // the control: the same claude, alive
  c.fs.writeFile(file, stop)
  assert.equal(dropEndedAccountStop(row, c.context({ pidAlive: () => true })), false)
  c.fs.writeFile(file, '{}')
  assert.equal(dropEndedAccountStop(row, c.context({ pidAlive: () => false })), false, 'a file nobody can read names no claude')
  assert.ok(c.stop())
})

test('rvplug533 3: a stop with no session known keeps one key over the rounds, so its notice is said once', async () => {
  const c = computer({ claude: { start: 'account' } })
  c.daemon({ sessionId: null, sessionGeneration: null })
  await c.settle()
  switched(c)
  await c.pass()
  const { key } = c.stop()
  assert.equal(c.stop().actionable, false)
  for (let i = 0; i < 15; i++) await c.pass()
  assert.equal(c.stop().key, key)
})

test('rvplug533 1: a busy agent on a real 2.1.354 pane with a message waiting is no stop, whatever its footer', async () => {
  for (const [name, { pane }] of Object.entries(LIVE_354)) {
    const c = computer()
    await c.settle()
    switched(c)
    c.daemon({ pendingMessages: 1, ownerWaitingSince: new Date(c.clock.now() - 15 * MIN).toISOString() })
    c.claude.screen = () => pane
    for (let i = 0; i < 12; i++) await c.pass()
    assert.ok(c.looks() > 0)
    assert.equal(c.stop(), null, name)
  }
})

test('a compact account menu is diagnostic only and cannot request a card', async () => {
  const c = computer()
  await c.settle()
  switched(c)
  c.claude.screen = () => accountScreen({ options: ['Exit Claude Code / Change login / Copy to ' + LOGIN_B + ' and continue'] })
  assert.equal((await c.pass()).agents[0]?.outcome, 'account_screen')
  assert.equal(c.stop()?.actionable ?? (c.stop() !== null), false)
  assert.deepEqual(c.keyOrder, [])
})

async function stoppedAgent() {
  const c = computer({ claude: { start: 'account' } })
  await c.settle()
  switched(c)
  c.daemon({ ownerWaitingSince: new Date(c.clock.now() - 15 * MIN).toISOString() })
  await c.pass()
  const notices: string[] = []
  const posts: Array<{ text: string; callbackData: string }> = []
  let tapped = 0
  const card = createAccountCardIntake({ reach: async () => 0, said: async () => false,
    dir: c.at('.bgos-agent', '912'), fs: c.fs, now: c.clock.now, ownerId: '7', ownerChat: () => '12',
    agentName: () => 'Ava', login: () => LOGIN_B, claude: () => CLAUDE, session: c.session, log: () => {},
    post: async (_chat, text, button) => posts.push({ text, callbackData: button.callbackData }),
    readMessage: async (_chat, id) => tapped === id ? {
      id, chatId: 12, sender: 'assistant', text: posts[id - 1]!.text, answeredAt: new Date(c.clock.now()).toISOString(),
      humanPrincipal: true, answerPayload: { answeredByUserId: '7', callbackData: posts[id - 1]!.callbackData },
    } : null,
    findCard: async () => null, notify: async (_chat, text) => { notices.push(text) }, copy: key => c.copy(key),
  })
  await card.tick()
  assert.equal(posts.length, 1)
  return { c, card, posts, notices, tap: async () => { tapped = posts.length; await c.clock.sleep(MIN); await card.tick() } }
}

for (const liveReads of [4, 5]) {
  test('a tap expires on live chat before the first key with ' + liveReads + ' live reads', async () => {
    const { c, card, posts, tap } = await stoppedAgent()
    const screen = c.claude.screen
    let reads = 0
    c.claude.screen = () => ++reads <= liveReads ? CHAT : screen()
    await tap()
    assert.deepEqual(c.keyOrder, [])
    assert.equal(c.stop(), null)
    assert.equal(reads, 1)
    c.claude.screen = screen
    await c.pass()
    await card.tick()
    await card.tick()
    assert.equal(new Set(posts.map(p => p.callbackData)).size, 2)
    assert.deepEqual(c.keyOrder, [])
    await tap()
    assert.deepEqual(c.claude.picked, ['Copy to ' + LOGIN_B + ' and continue', 'Continue'])
  })
}

test('live chat on the final tmux reread cancels a tap even if the menu immediately returns', async () => {
  const { c, tap } = await stoppedAgent()
  const screen = c.claude.screen
  let recovered = false
  c.claude.screen = () => {
    if (!recovered && c.answer()?.outcome === 'trying') {
      recovered = true
      return CHAT
    }
    return screen()
  }
  await tap()
  assert.equal(recovered, true)
  assert.deepEqual(c.keyOrder, [])
  assert.equal(c.stop(), null)
})

test('a wrapped redraw over the old message box preserves the stop and the single card', async () => {
  const { c, card, posts } = await stoppedAgent()
  const key = c.stop().key
  for (const frame of [accountScreen().replace('to another', 'to\nanother'), confirmScreen().replace('session to', 'session\nto'), 'Copy this session']) {
    c.claude.screen = () => CHAT + '\n' + frame
    await c.pass()
    await card.tick()
    assert.equal(c.stop()?.key, key)
    assert.equal(c.stop().actionable, false)
    c.claude.screen = () => accountScreen()
    await c.pass()
    await card.tick()
    assert.equal(c.stop().actionable, true)
    assert.equal(posts.length, 1)
  }
  assert.deepEqual(c.keyOrder, [])
})

for (const platform of ['darwin', 'win32'] as const) {
  for (const changed of ['conversation', 'generation', 'end', 'late tap']) {
    test('round 4 ' + platform + ' a same PID ' + changed + ' invalidates the original card', async () => {
      const c = computer({ platform, claude: { start: 'account' } })
      c.daemon({ sessionId: SESSION, sessionGeneration: 'a'.repeat(32) })
      await c.settle()
      switched(c)
      await c.pass()
      const first = c.stop().key
      const posts: Array<{ text: string; callbackData: string }> = []
      let answeredAt = ''
      const card = createAccountCardIntake({ reach: async () => 0, said: async () => false,
        dir: c.at('.bgos-agent', '912'), fs: c.fs, now: c.clock.now, ownerId: '7', ownerChat: () => '12',
        agentName: () => 'Ava', login: () => LOGIN_B, claude: () => CLAUDE, session: c.session, log: () => {},
        post: async (_chat, text, button) => posts.push({ text, callbackData: button.callbackData }),
        readMessage: async () => ({
          id: 1, chatId: 12, sender: 'assistant', text: posts[0]!.text, answeredAt, humanPrincipal: true,
          answerPayload: { answeredByUserId: '7', callbackData: posts[0]!.callbackData },
        }),
        findCard: async () => null, notify: async () => {}, copy: key => c.copy(key),
      })
      await card.tick()
      assert.equal(posts.length, 1)
      answeredAt = new Date(c.clock.now()).toISOString()
      const menu = c.claude.screen
      c.claude.screen = () => CHAT
      await c.clock.sleep(5000)
      c.daemon(changed === 'generation' ? { sessionGeneration: 'b'.repeat(32) } :
        { sessionId: changed === 'end' ? null : '1' + SESSION.slice(1) })
      c.claude.screen = menu
      await c.pass({}, 8000)
      if (changed === 'late tap') answeredAt = new Date(c.clock.now()).toISOString()
      await card.tick()
      assert.deepEqual(c.keyOrder, [])
      assert.notEqual(c.answer()?.outcome, 'answered')
      // A conversation nobody can name now pauses the card, and another one is a stop of its own.
      if (changed === 'end') assert.deepEqual([c.stop().key, c.stop().actionable, c.stop().sessionId], [first, false, SESSION])
      else assert.notEqual(c.stop()?.key, first)
      assert.equal(posts.length, changed === 'end' ? 1 : 2)
      assert.notEqual((await c.copy(first)).outcome, 'answered')
      if (changed !== 'end') return
      c.daemon({ sessionId: '1' + SESSION.slice(1), sessionGeneration: 'b'.repeat(32) })
      await c.pass()
      assert.notEqual(c.stop().key, first, 'the conversation after it does not take the card over')
      assert.notEqual((await c.copy(first)).outcome, 'answered')
    })
  }
}

for (const change of ['split', 'missing', 'duplicate', 'confirmation', 'multiline draft', 'unknown frame', 'final read']) {
  test('round 4 an old tap stops at the first ' + change, async () => {
    const { c, tap, posts, card } = await stoppedAgent()
    const screen = c.claude.screen
    const row = '  Started as    ' + LOGIN_A
    let reads = 0
    c.claude.screen = () => {
      const menu = screen()
      if (change === 'final read') return c.answer()?.outcome === 'trying' && !reads++ ? '▔' : menu
      if (++reads > 3) return menu
      switch (change) {
        case 'split': return accountScreen({ from: LOGIN_C }).replace('Started as    ', 'Started as\n  ')
        case 'missing': return menu.replace(row, '')
        case 'duplicate': return menu.replace(row, row + '\n' + row)
        case 'confirmation': return confirmScreen()
        case 'multiline draft': return CHAT.replace('❯ ', '❯ typing\n  second line')
        default: return '▔'
      }
    }
    await tap()
    assert.deepEqual(c.keyOrder, [])
    assert.equal(reads, 1)
    if (change === 'multiline draft') {
      c.claude.screen = screen
      await c.pass()
      await card.tick()
      assert.equal(posts.length, 2)
    }
  })
}

for (const fragment of ['This sess', 'Copy thi', '▔', '未知']) {
  test('round 4 a redraw holds the card disabled for ' + fragment, async () => {
    const { c, posts, card } = await stoppedAgent()
    const key = c.stop().key
    const menu = c.claude.screen
    c.claude.screen = () => CHAT + '\n' + fragment
    await c.pass()
    await card.tick()
    assert.equal(c.stop()?.key, key)
    assert.equal(c.stop().actionable, false)
    c.claude.screen = menu
    await c.pass()
    await card.tick()
    assert.equal(posts.length, 1)
    assert.deepEqual(c.keyOrder, [])
  })
}

test('round 4 a tap delayed across a redraw expires even if the original menu comes back', async () => {
  const { c, posts } = await stoppedAgent()
  const answeredAt = new Date(c.clock.now()).toISOString()
  const card = createAccountCardIntake({ reach: async () => 0, said: async () => false,
    dir: c.at('.bgos-agent', '912'), fs: c.fs, now: c.clock.now, ownerId: '7', ownerChat: () => '12',
    agentName: () => 'Ava', login: () => LOGIN_B, claude: () => CLAUDE, session: c.session, log: () => {},
    post: async () => assert.fail('duplicate card'), findCard: async () => null, notify: async () => {},
    readMessage: async () => ({
      id: 1, chatId: 12, sender: 'assistant', text: posts[0]!.text, answeredAt, humanPrincipal: true,
      answerPayload: { answeredByUserId: '7', callbackData: posts[0]!.callbackData },
    }), copy: key => c.copy(key),
  })
  const menu = c.claude.screen
  c.claude.screen = () => CHAT + '\nThis session'
  await c.pass({}, 3000)
  c.claude.screen = menu
  await c.pass({}, 3000)
  await card.tick()
  assert.deepEqual(c.keyOrder, [])
  assert.equal(posts.length, 1)
})

test('round 4 no card can be acted on without both parts of the live identity', async () => {
  for (const missing of [{ sessionId: null }, { sessionGeneration: null }]) {
    const c = computer({ claude: { start: 'account' } })
    c.daemon({ sessionId: SESSION, sessionGeneration: 'a'.repeat(32), ...missing })
    await c.settle()
    switched(c)
    await c.pass()
    assert.equal(c.stop()?.actionable, false)
    await c.copy(c.stop().key)
    assert.deepEqual(c.keyOrder, [])
  }
})

test('round 4 a session change after Copy cannot reach Continue', async () => {
  const { c, tap } = await stoppedAgent()
  const key = c.claude.key
  c.claude.key = k => {
    key(k)
    if (k === 'enter') {
      const path = c.at('.bgos-plugin-state', '912', 'agent-state.json')
      c.fs.writeFile(path, JSON.stringify({ ...JSON.parse(c.fs.readFile(path)!), sessionGeneration: 'b'.repeat(32) }))
    }
  }
  await tap()
  assert.deepEqual(c.keyOrder, ['down', 'down', 'enter'])
  assert.notEqual(c.answer()?.outcome, 'answered')
})

// Round 5 (ACCTSCREEN5, W2): the daemon's own session check inside the walk. The daemon has seen the session
// move (a SessionStart, a resume) before it published the new generation: the tap ends with no key at all.
test('round 5 W2 the daemon\'s session moving before the published file ends the tap with session_changed and no key', async () => {
  const { c } = await stoppedAgent()
  const key = c.stop().key
  const moved = await c.copy(key, { session: () => ({ sessionId: SESSION, sessionGeneration: 'b'.repeat(32) }) })
  assert.deepEqual([moved.outcome, (moved as { why?: string }).why], ['ended', 'session_changed'])
  assert.deepEqual(c.keyOrder, [])
  const other = await c.copy(key, { session: () => ({ sessionId: '1f6a3c2e-1b4d-4e8f-9a7b-5c6d7e8f9a0b', sessionGeneration: 'a'.repeat(32) }) })
  assert.equal((other as { why?: string }).why, 'session_changed')
  assert.deepEqual(c.keyOrder, [])
  // the control: the same session as the stop answers with the five keys
  const same = await c.copy(key, { session: () => ({ sessionId: SESSION, sessionGeneration: 'a'.repeat(32) }) })
  assert.equal(same.outcome, 'answered')
  assert.deepEqual(c.keyOrder, ['down', 'down', 'enter', 'up', 'enter'])
})

test('round 4 every visible account prefix holds one disabled card and never sends a key', async () => {
  const { recordedLooks } = await import('./helpers/account-screens.ts')
  const { c, posts, card } = await stoppedAgent()
  const key = c.stop().key
  for (const frame of recordedLooks()) {
    const cells = Array.from(frame.trim())
    for (let i = 1; i < cells.length; ++i) {
      c.claude.screen = () => CHAT + '\n' + cells.slice(0, i).join('')
      await c.pass({ execSync: () => ({ code: 1, stdout: '' }) }, 10)
      await card.tick()
      assert.equal(c.stop()?.key, key, 'cut ' + i)
      assert.equal(c.stop().actionable, false)
      assert.equal(posts.length, 1)
    }
  }
  assert.deepEqual(c.keyOrder, [])
})

test('round 4 a new source needs a new offer even when the destination and PID stay put', async () => {
  const { c, card, posts } = await stoppedAgent()
  const first = c.stop().key
  c.claude.screen = () => accountScreen({ from: LOGIN_C })
  await c.pass()
  await card.tick()
  assert.notEqual(c.stop().key, first)
  assert.equal(posts.length, 2)
  assert.equal((await c.copy(first)).outcome, 'ended')
  assert.deepEqual(c.keyOrder, [])
})

test('round 4 the original approval cannot be handed to a reactivated stop', async () => {
  const { c } = await stoppedAgent()
  const approval = c.stop()
  const original = c.claude.screen
  c.claude.screen = () => '▔'
  await c.pass()
  c.claude.screen = original
  await c.pass()
  assert.equal(c.stop().key, approval.key)
  assert.equal((await c.copy(approval.key, { approval })).outcome, 'ended')
  assert.deepEqual(c.keyOrder, [])
})

/** The agent's own card intake over the stop on disk, as its daemon runs it. A daemon that starts again gets a new one. */
function ownCard(c: ReturnType<typeof computer>, posts: string[] = [], notices: string[] = []) {
  const card = createAccountCardIntake({ reach: async () => 0, said: async () => false,
    dir: c.stateDir, fs: c.fs, now: c.clock.now, ownerId: '7', ownerChat: () => '12', agentName: () => 'Ava', login: () => LOGIN_B, claude: () => CLAUDE,
    session: () => {
      const state = c.session()
      return state?.sessionId && state.sessionGeneration ? state : null
    },
    log: () => {},
    post: async (_chat, _text, button) => {
      posts.push(button.callbackData)
      return 200 + posts.length
    },
    readMessage: async () => null, findCard: async () => null, notify: async (_chat, text) => void notices.push(text), copy: key => c.copy(key),
  })
  return { card, posts, notices, again: () => ownCard(c, posts, notices).card }
}

test('one stop, one card: a look that finds no session known pauses the card and keeps its key, and the same session known again brings it back', async () => {
  const c = computer({ claude: { start: 'account' } })
  const { card, posts, notices } = ownCard(c)
  await c.settle()
  switched(c)
  for (let i = 0; i < 3; i++) { await c.pass(); await card.tick() }
  assert.equal(posts.length, 1)
  const offered = c.stop()
  const { sessionId, sessionGeneration } = c.session()
  c.daemon({ sessionId: null, sessionGeneration: null })
  await c.pass()
  await card.tick()
  assert.deepEqual([c.stop().key, c.stop().actionable, c.stop().sessionId], [offered.key, false, offered.sessionId], 'paused')
  assert.equal((await c.copy(offered.key)).outcome, 'ended', 'a paused card authorizes nothing')
  c.daemon({ sessionId, sessionGeneration })
  for (let i = 0; i < 3; i++) { await c.pass(); await card.tick() }
  assert.deepEqual([c.stop().key, c.stop().actionable], [offered.key, true])
  assert.deepEqual([posts.length, notices.length, c.keyOrder], [1, 0, []])
})

test('one stop, one card: a computer that slept for hours looks before its daemon has published again, and the card stays the same one', async () => {
  const c = computer({ claude: { start: 'account' } })
  const { card, posts } = ownCard(c)
  await c.settle()
  switched(c)
  for (let i = 0; i < 3; i++) { await c.pass(); await card.tick() }
  const { key } = c.stop()
  await c.clock.sleep(180 * MIN)
  const look = () => tendAccountStop({ assistantId: '912', stateDir: c.stateDir, launcherLive: true }, { ...c.context({}), claude: () => CLAUDE })
  await look()
  await card.tick()
  assert.deepEqual([c.stop().key, c.stop().actionable], [key, false])
  for (let i = 0; i < 3; i++) { await c.tend(); await card.tick() }
  assert.deepEqual([c.stop().key, c.stop().actionable, posts.length], [key, true, 1])
})

test('one stop, one card: a session that becomes known after a stop was first seen without one keeps that stop\'s key', async () => {
  const c = computer({ claude: { start: 'account' } })
  const { card, posts, notices } = ownCard(c)
  c.daemon({ sessionId: null, sessionGeneration: null })
  await c.settle()
  switched(c)
  await c.pass()
  await card.tick()
  const { key } = c.stop()
  c.daemon({ sessionId: SESSION, sessionGeneration: 'a'.repeat(32) })
  for (let i = 0; i < 3; i++) { await c.pass(); await card.tick() }
  assert.deepEqual([c.stop().key, c.stop().actionable, posts.length, notices.length], [key, true, 1, 0])
})

test('one stop, one card: the agent\'s daemon starts again under the same claude and the same conversation', async () => {
  const c = computer({ claude: { start: 'account' } })
  const { card, posts, again } = ownCard(c)
  let kept: { sessionId: string; sessionGeneration: string } | null = null
  const store = { read: () => kept, write: (session: typeof kept) => void (kept = session) }
  await c.settle()
  switched(c)
  c.daemon(createAccountSessionTracker(store).current(SESSION)!)
  for (let i = 0; i < 3; i++) { await c.pass(); await card.tick() }
  assert.equal(posts.length, 1)
  c.daemon(createAccountSessionTracker(store).current(SESSION)!)
  const second = again()
  for (let i = 0; i < 3; i++) { await c.pass(); await second.tick() }
  assert.equal(posts.length, 1)
})

for (const platform of ['linux', 'darwin', 'win32'] as const) {
  test(`an agent that started onto the question gets one card from its own daemon, and the tap answers it (${platform})`, async () => {
    // Every restart after a login change: the start presses nothing and leaves the question up. No watcher and no message.
    const c = computer({ platform, claude: { start: 'account' } })
    const { card, posts, notices } = ownCard(c)
    switched(c)
    const status = c.at('.bgos-agent', '912', 'launch-status')
    const line = '2026-08-25 11:58:00 outcome=gate-refused:account answered=[] compact=on\n'
    c.fs.writeFile(status, line)
    assert.equal((await c.tend({}, 0)).outcome, 'account_screen')
    await card.tick()
    assert.deepEqual([posts.length, notices.length, c.keyOrder], [1, 0, []], 'one card at the first look, and no key')
    for (let i = 0; i < 4; i++) { await c.tend(); await card.tick() }
    assert.equal(posts.length, 1)
    assert.equal(c.fs.readFile(status), line, 'the start is still waiting')
    assert.equal((await c.copy(c.stop().key)).outcome, 'answered')
    await c.tend()
    assert.equal(c.stop(), null)
    assert.equal(c.fs.readFile(status), line.replace('gate-refused:account', 'live'), 'nothing reads this start as unanswered any more')
    const looks = c.looks()
    for (let i = 0; i < 3; i++) assert.equal((await c.tend()).outcome, 'none')
    assert.equal(c.looks(), looks, 'and nobody looks again')
  })
}

test('a start that stands on the question is looked at only where a card can answer it, and its line is changed only by a live chat', async () => {
  const line = '2026-08-25 11:58:00 outcome=gate-refused:account why=other-login answered=[]\n'
  // a person's own window on Windows: they are sitting in front of the question
  const own = computer({ platform: 'win32', claude: { start: 'account' }, command: '"C:\\node.exe" "C:\\p\\bin\\hoai-core.mjs"' })
  own.fs.writeFile(own.at('.bgos-agent', '912', 'launch-status'), line)
  assert.equal((await own.tend()).outcome, 'no_key_path')
  assert.equal(own.stop(), null)
  // a screen that shows neither the question nor a chat
  const c = computer({ claude: { start: 'account' } })
  c.fs.writeFile(c.at('.bgos-agent', '912', 'launch-status'), line)
  c.claude.screen = () => ''
  await c.tend()
  assert.equal(c.fs.readFile(c.at('.bgos-agent', '912', 'launch-status')), line)
  // any other start is not looked at
  for (const outcome of ['live', 'gate-held:account', 'gate-refused:login', 'gate-unreadable:account']) {
    const other = computer({ claude: { start: 'account' } })
    other.fs.writeFile(other.at('.bgos-agent', '912', 'launch-status'), `2026-08-25 11:58:00 outcome=${outcome} answered=[]\n`)
    assert.equal((await other.tend()).outcome, 'none', outcome)
    assert.equal(other.looks(), 0, outcome)
  }
})

test('a start line about another claude holds nobody: one that began after it, by hand, is not asked about', async () => {
  const c = computer({ claude: { start: 'chat' } })
  await c.pass()
  const status = c.at('.bgos-agent', '912', 'launch-status')
  const line = '2026-08-25 11:58:00 outcome=gate-refused:account answered=[] compact=on\n'
  const row = { assistantId: '912', stateDir: c.at('.bgos-agent', '912') }
  const ctx = { fs: c.fs, home: c.at().replace(/\/$/, ''), env: {}, now: c.clock.now, pidAlive: () => true, claude: () => CLAUDE, log: () => {} }
  const stamp = (startedAt: number | null, pid = CLAUDE) => {
    const file = c.at('.bgos-plugin-state', '912', 'claude-stamp.json')
    if (startedAt === null) c.fs.rm(file)
    else c.fs.writeFile(file, JSON.stringify({ schemaVersion: 1, assistantId: '912', claudePid: pid, claudeStartedAtMs: startedAt }))
  }
  // No window to look into, so what the files say is all there is.
  c.daemon()
  for (const [startedAt, pid, stands] of [[null, CLAUDE, true], [T0 - MIN, CLAUDE, true], [T0 + MIN, CLAUDE + 1, true], [T0 + MIN, CLAUDE, false]] as const) {
    c.fs.writeFile(status, line)
    c.fs.touch(status, T0)
    stamp(startedAt, pid)
    const what = `${startedAt === null ? 'no stamp' : (startedAt - T0) / 1000} ${pid}`
    assert.equal(accountQuestionStands(row, ctx), stands, what)
    assert.equal((await tendAccountStop(row, { ...ctx, platform: 'linux', tmuxPath: null, exec: async () => ({ code: 1, stdout: '' }) })).outcome === 'none', !stands, what)
  }
})

for (const waits of [true, false]) {
  test(`the card comes within five minutes of the question, however long ago the login changed: ${waits ? 'with a message waiting' : 'opened by the agent\'s own work, nothing waiting'}`, async () => {
    for (const quietFor of [0, 6, 45, 25 * 60]) {
      const c = computer()
      const { card, posts } = ownCard(c)
      await c.settle()
      switched(c)
      for (let i = 0; i < quietFor; i++) await c.pass()
      c.claude.screen = () => accountScreen()
      if (waits) c.daemon({ pendingMessages: 1, ownerWaitingSince: new Date(c.clock.now()).toISOString() })
      const opened = c.clock.now()
      while (!posts.length && c.clock.now() - opened < 30 * MIN) { await c.pass(); await card.tick() }
      assert.equal(posts.length, 1)
      assert.ok(c.clock.now() - opened <= 5 * MIN, `${quietFor} quiet minutes, then ${(c.clock.now() - opened) / MIN} minutes to the card`)
    }
  })
}

test('a session the watcher met a moment ago gets its card within five minutes too, and a screen it cannot verify its notice', async () => {
  for (const verified of [true, false]) {
    const c = computer({ claude: { start: 'chat' } })
    const { card, posts, notices } = ownCard(c)
    await c.pass()
    switched(c)
    if (!verified) c.daemon({ sessionId: null, sessionGeneration: null })
    c.claude.screen = () => accountScreen()
    const opened = c.clock.now()
    while (!posts.length && !notices.length && c.clock.now() - opened < 30 * MIN) { await c.pass(); await card.tick() }
    assert.deepEqual([posts.length, notices.length], verified ? [1, 0] : [0, 1])
    assert.ok(c.clock.now() - opened <= 5 * MIN, `${(c.clock.now() - opened) / MIN} minutes`)
  }
})

// -- a stop ends with its question ----------------------------------------------------------------------------

/** Claude Code's login screen, as its recorded 2.1.346 paint reads (test/fixtures/gate-paints.json, login-2.1.346). */
const LOGIN_SCREEN = [' Claude Code can be used with your Claude subscription or billed based on API usage through your Console account.', '', ' Select login method:', '', ' ❯ 1. Claude account with subscription', '', '   2. Anthropic Console account'].join('\n')
const startLine = '2026-08-25 11:58:00 outcome=gate-refused:account answered=[] compact=on\n'

test('once the question is answered and another screen of Claude Code is up (the usage limit menu, the login screen), the next look ends the stop', async () => {
  for (const look of ['tend', 'pass'] as const) {
    for (const [what, screen] of Object.entries({
      'the limit menu at the foot of the pane': limitScreen('week-picker-far'), 'the limit menu in a full chat': limitScreen('five-picker-near'), 'the limit menu in a narrow pane': limitScreen('week-picker-narrow'),
      'the limit menu, its marker elsewhere': limitScreen('week-picker-near').replace('❯ 1.', '  1.').replace('  2. Wait', '❯ 2. Wait'),
      'the limit menu over an old box and its footer': `${limitScreen('week-picker-near').trimEnd()}\n${'─'.repeat(200)}\n❯\n${'─'.repeat(200)}\n  ⏵⏵ bypass permissions on (shift+tab to cycle)`,
      'the login screen': LOGIN_SCREEN, 'a limit that ends by itself': limitScreen('five-auto'), 'a chat over a status line': chatUnder(UNDER_BOX['a status line alone']!), 'a chat in plan mode': chatUnder(UNDER_BOX['plan mode']!),
      'a chat with a shell that runs': chatUnder(UNDER_BOX['one shell']!),
    })) {
      const { c } = await stoppedAgent()
      c.fs.writeFile(c.at('.bgos-agent', '912', 'launch-status'), startLine)
      c.claude.screen = () => screen
      await c[look]()
      assert.equal(c.stop(), null, `${what}, ${look}`)
      assert.match(c.fs.readFile(c.at('.bgos-agent', '912', 'launch-status'))!, / outcome=live /, `${what}: nor does its start still ask`)
      assert.deepEqual(c.keyOrder, [])
      // and it does not come back
      for (let i = 0; i < 3; i++) await c[look]()
      assert.equal(c.stop(), null, `${what}, ${look}, later`)
    }
  }
})

test('words of another screen do not end a stop whose question stands under them, or is being drawn there', async () => {
  const question = accountScreen({ above: ['▔'.repeat(120)] })
  for (const above of [limitScreen('week-picker-near'), LOGIN_SCREEN]) {
    for (const rows of [question, question.split('\n').slice(0, 2).join('\n'), '  This sess', '  Copy thi']) {
      const { c } = await stoppedAgent()
      c.claude.screen = () => `${above.trimEnd()}\n${rows}`
      await c.tend()
      assert.ok(c.stop(), JSON.stringify(rows.slice(0, 60)))
    }
  }
})

test('a question that has not been on the window for some minutes is gone, and its stop with it; one that comes back before is the same stop', async () => {
  for (const screen of ['', '  ● Working on it.', '$ ']) {
    for (const look of ['tend', 'pass'] as const) {
      const { c } = await stoppedAgent()
      const { key } = c.stop()
      const question = c.claude.screen
      c.claude.screen = () => screen
      for (let i = 0; i < 4; i++) await c[look]()
      assert.equal(c.stop()?.key, key, 'four minutes')
      // back for one look: the count starts again
      c.claude.screen = question
      await c[look]()
      assert.deepEqual([c.stop()?.key, c.stop()?.actionable], [key, true])
      c.claude.screen = () => screen
      for (let i = 0; i < 4; i++) await c[look]()
      assert.equal(c.stop()?.key, key)
      for (let i = 0; i < 3; i++) await c[look]()
      assert.equal(c.stop(), null, `${JSON.stringify(screen)}, ${look}`)
      assert.deepEqual(c.keyOrder, [])
    }
  }
})

test('a window too low for the whole question does not end its stop, however long: one stop, one card, and it is over only when something else shows', async () => {
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    for (const rows of [4, 6, 8, 11]) {
      const c = computer({ platform, claude: { start: 'account' } })
      await c.settle()
      switched(c)
      c.daemon({ ownerWaitingSince: new Date(c.clock.now() - 15 * MIN).toISOString() })
      await c.pass()
      const { key } = c.stop()
      const whole = c.claude.screen
      c.claude.screen = () => inWindow(whole(), rows)
      for (let i = 0; i < 20; i++) await c[i % 2 || platform === 'win32' ? 'pass' : 'tend']()
      assert.deepEqual([c.stop()?.key, c.stop()?.actionable], [key, false], `${platform}, ${rows} rows: it stands, and no key can go out`)
      // high again: the same question, so the same card
      c.claude.screen = whole
      await c.pass()
      assert.deepEqual([c.stop()?.key, c.stop()?.actionable], [key, true], `${platform}, ${rows} rows, high again`)
      // answered in the window while it is low: the chat is known by its box
      c.claude.screen = () => inWindow(CHAT, Math.max(rows, 6))
      await c.pass()
      assert.equal(c.stop(), null, `${platform}, ${rows} rows, the chat`)
      assert.deepEqual(c.keyOrder, [])
    }
  }
})

test('the owner taps the card while the window is too low to read: no key, and they are not told that the question is over', async () => {
  const { c, tap, notices } = await stoppedAgent()
  const whole = c.claude.screen
  c.claude.screen = () => inWindow(whole(), 8)
  for (let i = 0; i < 10; i++) await c.tend()
  await tap()
  assert.deepEqual(c.keyOrder, [])
  assert.equal(notices.length, 1)
  assert.doesNotMatch(notices[0]!, /is over/)
  assert.match(notices[0]!, /Open the agent window/)
})

test('how high a window must be is as high as the question can get at its width, with long logins too', () => {
  const long = (name: string) => `${name}${'x'.repeat(56)}@example.com`
  for (let width = 24; width <= 220; width++) {
    for (const look of [accountScreen({ above: [], from: long('a'), now: long('b') }), confirmScreen({ above: [], to: long('b') }), ...looks354()]) {
      const rows = look.replace(/\s*hoai-pane-width:\d+\s*$/, '').split('\n')
      const head = rows.map((row) => /another account$|^  Copy this session to/.test(row)).lastIndexOf(true)
      assert.ok(head >= 0)
      // as Claude Code wraps: whole words, the rest under the first word of an option, a word longer than the row cut
      const wrappedRows = (row: string) => {
        const lead = /^ *(?:❯ *)?/.exec(row)![0].length
        const room = width - lead
        let [count, used] = [1, 0]
        for (const word of row.slice(lead).split(' ')) {
          if (used && used + 1 + word.length > room) [count, used] = [count + 1, 0]
          const cells = used + (used ? 1 : 0) + word.length
          count += Math.max(0, Math.ceil(cells / room) - 1)
          used = cells % room || cells
        }
        return count
      }
      const high = rows.slice(head).reduce((sum, row) => sum + wrappedRows(row.trimEnd()), 0)
      if (holdsQuestion({ rows: high - 1, width })) assert.fail(`${width} wide: ${high} rows are needed, and ${high - 1} count as enough`)
    }
  }
  assert.equal(holdsQuestion({ rows: 24, width: 80 }), true, 'an ordinary terminal is high enough')
  assert.equal(holdsQuestion({ rows: 50, width: 200 }), true)
  assert.equal(holdsQuestion({ rows: 12, width: 200 }), false)
  assert.deepEqual([12, 21, 22].map((rows) => holdsQuestion({ rows, width: null })), [false, false, true], 'a width nobody told is an ordinary one')
})

test('a window nobody could read says nothing: no number of such looks ends a stop', async () => {
  const { c } = await stoppedAgent()
  for (let i = 0; i < 30; i++) await c.tend({ exec: async () => ({ code: 1, stdout: '' }) })
  assert.ok(c.stop())
  // nor does a computer that slept: one look before and one after it are two looks
  c.claude.screen = () => ''
  await c.tend()
  await c.tend({}, 8 * 60 * MIN)
  assert.ok(c.stop())
})

test('a stop that nobody can read, and a start that left the question up with no stop, end the same way', async () => {
  for (const stop of ['{}', null]) {
    const c = computer({ claude: { start: 'chat' } })
    await c.pass()
    const status = c.at('.bgos-agent', '912', 'launch-status')
    const file = c.at('.bgos-agent', '912', 'account-stop.json')
    c.fs.writeFile(status, startLine)
    if (stop) c.fs.writeFile(file, stop)
    c.claude.screen = () => ''
    for (let i = 0; i < 4; i++) await c.tend()
    assert.deepEqual([c.fs.exists(file), c.fs.readFile(status)], [stop !== null, startLine])
    for (let i = 0; i < 3; i++) await c.tend()
    assert.deepEqual([c.fs.exists(file), / outcome=live /.test(c.fs.readFile(status)!)], [false, true])
  }
})

for (const platform of ['linux', 'darwin', 'win32'] as const) {
  test(`the last look before a key: a stop, a login or a session that is not the card's any more gets none (${platform})`, async () => {
    const changes: Record<string, (c: ReturnType<typeof computer>) => void> = {
      'another login': (c) => c.signIn(LOGIN_C),
      'another stop': (c) => c.fs.writeFile(c.at('.bgos-agent', '912', 'account-stop.json'), JSON.stringify({ ...c.stop(), key: 'f'.repeat(32) })),
      'the stop is gone': (c) => c.fs.rm(c.at('.bgos-agent', '912', 'account-stop.json')),
      'another session': (c) => { c.daemon({ sessionGeneration: 'b'.repeat(32) }); c.publish() },
      nothing: () => {},
    }
    for (const [what, change] of Object.entries(changes)) {
      const c = computer({ platform, claude: { start: 'account' } })
      await c.settle()
      switched(c)
      c.daemon({ ownerWaitingSince: new Date(c.clock.now() - 15 * MIN).toISOString() })
      await c.pass()
      const { key } = c.stop()
      // In the middle of the key itself: tmux is asked where the cursor is, or the Windows helper is about to be started.
      let changed = false
      const once = () => { if (!changed) { changed = true; change(c) } }
      const { exec, fs } = c.context({})
      const write = fs.writeFile
      const over = platform === 'win32' ? {} : { exec: async (file: string, args: string[], opts: any) => {
        const out = await exec(file, args, opts)
        if (args.at(-1) === '#{cursor_x} #{cursor_y}') once()
        return out
      } }
      // On Windows nothing is asked between the walk's own look and the helper but the record of the try, where only the login is not
      // looked at once more by the walk; the helper itself compares the rest.
      if (platform === 'win32') fs.writeFile = (path: string, text: string, opts: any) => { write(path, text, opts); if (path.includes('account-answer.json')) once() }
      const out = await c.copy(key, over)
      fs.writeFile = write
      assert.ok(changed, what)
      if (what === 'nothing') assert.equal(out.outcome, 'answered')
      else assert.deepEqual([c.keyOrder, out.outcome !== 'answered'], [[], true], what)
    }
  })
}

test('a login that changes on the question in the very step of the key: the one step does not see it, and the chat is still not shared with that account', async () => {
  for (const platform of ['linux', 'darwin'] as const) {
    const c = computer({ platform, claude: { start: 'account', confirm: { to: LOGIN_C } } })
    await c.settle()
    switched(c)
    c.daemon({ ownerWaitingSince: new Date(c.clock.now() - 15 * MIN).toISOString() })
    await c.pass()
    const drawn = c.claude.screen
    const { exec } = c.context({})
    const out = await c.copy(c.stop().key, { exec: async (file: string, args: string[], opts: any) => {
      // tmux takes the step: in that moment the question names another login, as long as the one the owner was asked about
      if (args[2] === 'if-shell' && / Enter ; /.test(args.join(' '))) c.claude.screen = () => drawn().replaceAll(LOGIN_B, LOGIN_C)
      return exec(file, args, opts)
    } })
    assert.deepEqual(c.keyOrder, ['down', 'down', 'enter'], 'the key went out: logins stand for any sign in that step')
    assert.ok(!c.claude.picked.includes('Continue'), `${c.claude.picked}`)
    assert.deepEqual(out, { outcome: 'refused', why: 'copy:other_login' }, 'the confirmation is read anew, and its login is not the owner\'s choice')
    assert.ok(c.stop(), 'the question still stands')
    // why the step cannot look at the login: none may reach a command line, which everybody on the computer can read
    assert.doesNotMatch(JSON.stringify(c.execs), /owner-[abc]|@/)
  }
})

test('one try for a stop: the same card never walks the question twice, whatever became of the first time', async () => {
  const { c } = await stoppedAgent()
  const { key } = c.stop()
  // The first key goes out, and then the question is redrawn with another row: the walk ends there.
  const drawn = c.claude.screen
  const press = c.claude.key
  c.claude.key = (name) => { press(name); c.claude.screen = () => drawn().replace('Next step', 'Last step') }
  assert.notEqual((await c.copy(key)).outcome, 'answered')
  assert.deepEqual(c.keyOrder, ['down'])
  // It stands there as it was again, still the same stop.
  c.claude.screen = drawn
  c.claude.key = press
  press('up')
  await c.clock.sleep(MIN)
  assert.equal(c.stop().key, key)
  assert.deepEqual(await c.copy(key), { outcome: 'already_tried' })
  assert.deepEqual(c.keyOrder, ['down'])
})

test('a live chat ends only the stop of its own conversation: one that is another before and after the look removes nothing', async () => {
  const { c } = await stoppedAgent()
  const { key } = c.stop()
  c.claude.screen = () => CHAT
  const { exec } = c.context({})
  await c.tend({ exec: async (file: string, args: string[], opts: any) => {
    const out = await exec(file, args, opts)
    if (args[2] === 'capture-pane') { c.daemon({ sessionId: '1f6a3c2e-1b4d-4e8f-9a7b-5c6d7e8f9a0b', sessionGeneration: 'b'.repeat(32) }); c.publish() }
    return out
  } })
  assert.equal(c.stop()?.key, key, 'the session changed while the window was read')
  await c.tend()
  assert.equal(c.stop(), null, 'the control: the same one before and after')
})

test('whatever stands under the box of the chat that comes back, the stop ends there, and a tap that brought it back was an answer', async () => {
  for (const [what, under] of Object.entries(UNDER_BOX)) {
    for (const look of ['tend', 'pass'] as const) {
      const { c } = await stoppedAgent()
      c.claude.screen = () => chatUnder(under)
      await c[look]()
      assert.equal(c.stop(), null, `${what}, answered in the window, ${look}`)
    }
    const { c } = await stoppedAgent()
    const drawn = c.claude.screen
    c.claude.screen = () => (c.claude.picked.includes('Continue') ? chatUnder(under) : drawn())
    assert.equal((await c.copy(c.stop().key)).outcome, 'answered', `${what}, by tap`)
    await c.tend()
    assert.equal(c.stop(), null, `${what}, by tap, the next look`)
  }
})

test('no stop is made of a live chat with an unknown row under its box, or of the limit menu over an old box', async () => {
  for (const screen of [...Object.values(UNDER_BOX).map((under) => chatUnder(under)), `${chatUnder([])}\n${limitScreen('week-picker-near')}`]) {
    const c = computer()
    await c.settle()
    switched(c)
    c.daemon({ pendingMessages: 1, ownerWaitingSince: new Date(c.clock.now()).toISOString() })
    c.claude.screen = () => screen
    for (let i = 0; i < 6; i++) await c.pass()
    assert.ok(c.looks() > 0)
    assert.equal(c.stop(), null, screen.slice(-120))
  }
})

test('round 4 repaint above a retained box cannot retire and duplicate a card', async () => {
  const { c, card, posts } = await stoppedAgent()
  const key = c.stop().key
  const original = c.claude.screen
  for (const prefix of ['▔', 'This sess', 'Copy thi', '中', '> Continue']) {
    c.claude.screen = () => prefix + '\n' + CHAT
    await c.pass()
    await card.tick()
    assert.equal(c.stop()?.key, key, prefix)
    assert.equal(c.stop()?.actionable, false)
    c.claude.screen = original
    await c.pass()
    await card.tick()
    assert.equal(posts.length, 1)
  }
  assert.deepEqual(c.keyOrder, [])
})
