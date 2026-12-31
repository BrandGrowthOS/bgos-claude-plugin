/**
 * The account question at a start on Windows: after the Claude login on this computer changed, an agent
 * that starts again stops on "This session belongs to another account". On macOS and Linux the start up
 * gate answers it under expect; on Windows hoai starts one watch beside the dev-channels helper
 * (lib/account-keys.mjs) and writes what came of it in launch-status, in the gate's own words.
 *
 * Every effect is a fake: claude, both helpers, the files and the clock. The walk itself is
 * test/account-keys.test.ts; the real console is test/win32-account-screen.console.test.ts.
 *
 * Run: npx tsx --test test/hoai-core.account-win.test.ts
 */
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ACCOUNT_LAUNCH_FILE_NAME, CHANNEL_HEARTBEAT_WAIT_MS, FOLDER_PIN_FILE, LAUNCH_STATUS_FILE_NAME, RESTART_MARKER_FILE_NAME, accountLaunchStatus, launchStatusLine, sessionTranscriptPath, superviseClaude } from '../bin/hoai-core.mjs'
import { answeredAccountLaunch } from '../lib/account-notice.ts'

const HOME = 'C:\\Users\\owner'
const CWD = 'C:\\agents\\42'
const PLUGIN_DIR = `${HOME}\\.claude\\plugins\\cache\\hoai\\hoai\\1.0.0\\bin`
const STATE_DIR = `${HOME}\\.bgos-agent\\42`
const STATUS = `${STATE_DIR}\\${LAUNCH_STATUS_FILE_NAME}`
const MARKER = `${STATE_DIR}\\${RESTART_MARKER_FILE_NAME}`
const BEACON = `${HOME}\\.bgos-plugin-state\\42\\channel-beacon.json`
const LOGIN = 'owner-b@example.com'
const ARGS = ['--dangerously-skip-permissions', '--dangerously-load-development-channels', 'plugin:hoai@hoai']
const WORDS = 'This session belongs to another account Started as <login> Logged in as <login>'

class FakeClaude extends EventEmitter {
  exitCode: number | null = null
  constructor(readonly pid: number, readonly args: string[], readonly spawnfile = 'claude') {
    super()
    this.on('exit', (code: number | null) => (this.exitCode = code ?? 1))
  }
  kill() {
    setImmediate(() => this.emit('exit', null, 'SIGTERM'))
    return true
  }
}

type Watch = { opts: any; stopped: boolean; finish: (result: any) => void; claudeAtStart: number | null }

/**
 * `npm`: Claude Code installed by npm, so claude.cmd only. Node reports the bare `claude` missing as its spawn does for
 * ENOENT: a child with no pid now, its 'error' a moment later; hoai then starts `cmd.exe /c claude.cmd`.
 * `shimClaude`: hoai's look for the claude under that shim (lib/account-keys.mjs win32ShimClaude).
 */
function harness({ keepAlive = true, env = {} as Record<string, string>, platform = 'win32', scriptDir = PLUGIN_DIR, watch = true, files: more = {} as Record<string, string>, npm = false, shimClaude = undefined as undefined | ((pid: number, still: () => boolean) => Promise<number | null>) } = {}) {
  const files = new Map<string, string>([[`${HOME}\\.claude.json`, JSON.stringify({ oauthAccount: { emailAddress: LOGIN } })], ...Object.entries(more)])
  const claudes: FakeClaude[] = []
  const watches: Watch[] = []
  const started: string[][] = []
  const prints: string[] = []
  const clears: number[] = []
  const timers: Array<{ fn: () => void; ms: number; at: number; done: boolean }> = []
  const clock = { now: Date.UTC(2026, 0, 2, 3, 4, 5) }
  const stop = new AbortController()
  const done = superviseClaude(ARGS, {
    platform,
    env,
    home: HOME,
    cwd: CWD,
    scriptDir,
    readFile: (p: string) => (p === `${CWD}\\${FOLDER_PIN_FILE}` ? '42' : files.get(p) ?? null),
    listDir: () => [],
    spawnImpl: ((file: string, args: readonly string[]) => {
      started.push([file, ...args])
      if (npm && file === 'claude') {
        const missing = new FakeClaude(undefined as never, [...args], file)
        setImmediate(() => missing.emit('error', Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' })))
        return missing
      }
      const child = new FakeClaude(5000 + claudes.length, [...args], file)
      claudes.push(child)
      return child
    }) as never,
    ...(shimClaude ? { shimClaude } : {}),
    spawnGateHelper: () => Object.assign(new EventEmitter(), { pid: 1 }),
    ...(watch
      ? {
          watchAccountScreen: (opts: any) => {
            let finish: (result: any) => void = () => {}
            // the real watch reads its claude once, as it is built, for the helper it starts (watchConsoleAccount)
            const entry: Watch = { opts, stopped: false, finish: (result) => finish(result), claudeAtStart: opts.claude() }
            const result = new Promise((resolve) => (finish = resolve))
            watches.push(entry)
            return { done: result, stop: () => (entry.stopped = true) }
          },
        }
      : {}),
    clearConsole: () => clears.push(claudes.length),
    writeErr: () => {},
    exists: (p: string) => files.has(p),
    writeFile: (p: string, text: string) => {
      files.set(p, text)
      return true
    },
    removeFile: (p: string) => files.delete(p),
    print: (line: string) => prints.push(line),
    now: () => clock.now,
    setTimer: ((fn: () => void, ms: number) => {
      const timer = { fn, ms, at: clock.now, done: false }
      timers.push(timer)
      return timer
    }) as never,
    clearTimer: ((timer: { done: boolean } | null) => {
      if (timer) timer.done = true
    }) as never,
    sleep: async () => {},
    pollMs: 5,
    keepAlive,
    signal: stop.signal,
    listProcesses: () => [],
    pidProcess: () => null,
    pidAlive: () => false,
    generateId: () => '42424242-4242-4242-8242-424242424242',
  } as never)
  const fireHeartbeatCheck = () => {
    const timer = timers.filter((t) => t.ms === CHANNEL_HEARTBEAT_WAIT_MS && !t.done).at(-1)
    assert.ok(timer, 'a heartbeat check is armed')
    clock.now = timer.at + timer.ms
    timer.done = true
    timer.fn()
  }
  const end = async () => {
    stop.abort()
    await done
  }
  return { files, claudes, watches, started, prints, clears, clock, fireHeartbeatCheck, end, status: () => files.get(STATUS) ?? '' }
}

async function until(check: () => boolean, what: string) {
  const deadline = Date.now() + 2000
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}
async function settle() {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 3))
}
const result = (outcome: string, gate: string | null, why: string, answered: string[] = [], words = WORDS) => ({ outcome, gate, why, answered, words, keySent: answered.length > 0 })

test('an unattended start on Windows gets one watch on its own console; the login is read when asked, and no command line holds it', async () => {
  const h = harness()
  await until(() => h.watches.length === 1, 'the watch')
  assert.equal(h.claudes.length, 1)
  assert.equal(h.watches[0]!.opts.consolePid, process.pid)
  assert.equal(h.watches[0]!.opts.login(), LOGIN)
  h.files.set(`${HOME}\\.claude.json`, JSON.stringify({ oauthAccount: { emailAddress: 'owner-c@example.com' } }))
  assert.equal(h.watches[0]!.opts.login(), 'owner-c@example.com', 'a second switch is seen')
  assert.doesNotMatch(JSON.stringify(h.started), /@example/)
  const { login, enough, ...plain } = h.watches[0]!.opts
  assert.doesNotMatch(JSON.stringify(plain), /@/)
  await h.end()
})

test('the login is the one of this agent: its own config folder, and none when a key signs it in', async () => {
  const own = harness({ env: { CLAUDE_CONFIG_DIR: 'D:\\work' } })
  own.files.set('D:\\work\\.claude.json', JSON.stringify({ oauthAccount: { emailAddress: 'work@example.com' } }))
  await until(() => own.watches.length === 1, 'the watch')
  assert.equal(own.watches[0]!.opts.login(), 'work@example.com')
  await own.end()
  const keyed = harness({ env: { ANTHROPIC_API_KEY: 'not-a-real-key' } })
  await until(() => keyed.watches.length === 1, 'the watch')
  assert.equal(keyed.watches[0]!.opts.login(), null)
  await keyed.end()
})

test('a person who typed hoai is asked themselves: no watch, also when hoai starts claude again by itself', async () => {
  const h = harness({ keepAlive: false })
  await until(() => h.claudes.length === 1, 'claude')
  await settle()
  assert.equal(h.watches.length, 0)
  assert.equal(h.status(), '')
  await h.end()
  // A resume that dies at once is retried by hoai: still the person's own launch.
  const PIN = '42424242-4242-4242-8242-424242424242'
  const retried = harness({ keepAlive: false, files: { [sessionTranscriptPath(HOME, CWD, PIN)]: '{}', [`${STATE_DIR}\\session-id`]: `${PIN}\n` } })
  await until(() => retried.claudes.length === 1, 'claude')
  retried.claudes[0]!.emit('exit', 1, null)
  await until(() => retried.claudes.length === 2, 'the fresh retry')
  await settle()
  assert.equal(retried.watches.length, 0)
  await retried.end()
})

test('a restart asked of a person\'s hoai (the app, an update) is HOAI\'s: it gets the watch, and what it copied goes to account-launch, never to launch-status', async () => {
  const h = harness({ keepAlive: false })
  await until(() => h.claudes.length === 1, 'claude')
  h.files.set(MARKER, '{}')
  await until(() => h.watches.length === 1, 'the relaunch and its watch')
  assert.equal(h.claudes.length, 2)
  h.watches[0]!.finish(result('answered', null, 'answered', ['account', 'copy']))
  const copied = `${STATE_DIR}\\${ACCOUNT_LAUNCH_FILE_NAME}`
  await until(() => h.files.has(copied), 'the record')
  assert.ok(answeredAccountLaunch(h.files.get(copied)!), h.files.get(copied))
  assert.equal(h.status(), '')
  await h.end()
  // Refused: the person reads it on the screen; nothing is recorded as copied.
  const refused = harness({ keepAlive: false })
  await until(() => refused.claudes.length === 1, 'claude')
  refused.files.set(MARKER, '{}')
  await until(() => refused.watches.length === 1, 'the watch')
  refused.watches[0]!.finish(result('refused', 'account', 'other_login'))
  await until(() => refused.prints.some((line) => line.includes('gate-refused:account')), 'the line')
  assert.equal(refused.files.has(copied), false)
  assert.equal(refused.status(), '')
  await refused.end()
})

test('on macOS and Linux the gate does it under expect: no watch', async () => {
  const h = harness({ platform: 'linux', env: {} })
  await until(() => h.claudes.length === 1, 'claude')
  await settle()
  assert.equal(h.watches.length, 0)
  await h.end()
})

test('answered: launch-status reads as the gate writes it, so the agent tells its owner once in the same words', async () => {
  const h = harness()
  await until(() => h.watches.length === 1, 'the watch')
  h.watches[0]!.finish(result('answered', null, 'answered', ['account', 'copy']))
  await until(() => h.status() !== '', 'the status')
  assert.match(h.status(), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d outcome=live answered=\[account copy\]\n$/)
  assert.ok(answeredAccountLaunch(h.status()), 'the notice reads it as copied')
  await h.end()
})

test('refused: named with the screen, claude is left up, and the heartbeat check neither restarts it nor writes over the name', async () => {
  const h = harness()
  await until(() => h.watches.length === 1, 'the watch')
  h.watches[0]!.finish(result('refused', 'account', 'other_login'))
  await until(() => h.status() !== '', 'the status')
  const named = h.status()
  assert.match(named, /outcome=gate-refused:account why=other-login answered=\[\] screen="This session belongs to another account /)
  assert.equal(answeredAccountLaunch(named), null)
  for (let i = 0; i < 3; i++) {
    h.fireHeartbeatCheck()
    await settle()
  }
  assert.equal(h.claudes.length, 1, 'not restarted: the same question would come again')
  assert.equal(h.status(), named)
  await h.end()
})

test('with an owner\'s own longer MCP_TIMEOUT hoai names its first look early, but never over a question left to a person', async () => {
  const h = harness({ env: { MCP_TIMEOUT: '600000' } })
  await until(() => h.watches.length === 1, 'the watch')
  h.watches[0]!.finish(result('refused', 'account', 'other_login'))
  await until(() => h.status() !== '', 'the status')
  const named = h.status()
  h.fireHeartbeatCheck()
  await settle()
  assert.equal(h.status(), named)
  await h.end()
  const plain = harness({ env: { MCP_TIMEOUT: '600000' } })
  await until(() => plain.claudes.length === 1, 'the launch')
  plain.fireHeartbeatCheck()
  assert.match(plain.status(), /outcome=no-channel-heartbeat .*next=/, 'with nothing else to say it is named')
  await plain.end()
})

test('once the channel does come up after a refusal, a person answered: the next launch is judged as ever', async () => {
  const h = harness()
  await until(() => h.watches.length === 1, 'the watch')
  h.watches[0]!.finish(result('refused', 'account', 'login_unknown'))
  await until(() => h.status() !== '', 'the status')
  h.claudes[0]!.emit('exit', 1, null)
  await until(() => h.claudes.length === 2, 'the next launch')
  h.fireHeartbeatCheck()
  await until(() => h.claudes.length === 3, 'the one relaunch for a channel that never came up')
  await h.end()
})

test('every end of the watch has one status, in the words of the gate on macOS and Linux', () => {
  const status = (r: any) => {
    const s = accountLaunchStatus(r)
    return s && launchStatusLine({ ...s, at: new Date(2026, 0, 2, 3, 4, 5) }).slice(20)
  }
  assert.equal(status(result('answered', null, 'answered', ['account', 'copy'])), 'outcome=live answered=[account copy]')
  assert.equal(status(result('refused', 'copy', 'other_login', ['account'], 'x y')), 'outcome=gate-refused:copy why=other-login answered=[account] screen="x y"')
  assert.equal(status(result('stuck', 'account', 'key_not_seen', [], 'x y')), 'outcome=gate-selection-stuck:account why=key-not-seen answered=[] screen="x y"')
  assert.equal(status(result('stuck', 'copy', 'no_confirm_screen', ['account'], 'x y')), 'outcome=gate-selection-stuck:copy why=no-confirm-screen answered=[account] screen="x y"')
  assert.equal(status(result('unreadable', 'account', 'key_not_written', [], 'x y')), 'outcome=gate-unreadable:account why=key-not-written answered=[] screen="x y"')
  // Continue went in and no session was seen: not "live"
  assert.equal(status(result('stuck', 'copy', 'session_not_seen', ['account'], 'x y')), 'outcome=gate-selection-stuck:copy why=session-not-seen answered=[account] screen="x y"')
  // another walk kept the console: the question is up, and nobody here answered it
  assert.equal(status(result('held', 'account', 'console_busy', [], 'x y')), 'outcome=gate-selection-stuck:account why=console-busy answered=[] screen="x y"')
  assert.equal(status(result('ended', 'account', 'screen_unreadable', [], 'x y')), 'outcome=gate-unreadable:account why=screen-unreadable answered=[] screen="x y"')
  // No account screen was ever seen: the launch is judged as before, by its channel.
  assert.equal(status(result('none', null, 'no_account_screen')), null)
  assert.equal(status(result('ended', null, 'helper_blocked')), null)
  assert.equal(status(result('ended', null, 'closed')), null)
})

test('no account screen, or a helper this computer blocks: nothing is written, and the launch is judged by its channel as before', async () => {
  for (const r of [result('none', null, 'no_account_screen'), result('ended', null, 'helper_blocked')]) {
    const h = harness()
    await until(() => h.watches.length === 1, 'the watch')
    h.watches[0]!.finish(r)
    await settle()
    assert.equal(h.status(), '')
    h.fireHeartbeatCheck()
    await until(() => h.claudes.length === 2, 'the one relaunch')
    await h.end()
  }
})

test('a watch belongs to its launch: it is stopped when claude ends, what it says later is not written, and the next launch has its own', async () => {
  const h = harness()
  await until(() => h.watches.length === 1, 'the watch')
  h.claudes[0]!.emit('exit', 1, null)
  await until(() => h.watches.length === 2, 'the next watch')
  assert.equal(h.watches[0]!.stopped, true)
  assert.equal(h.watches[1]!.stopped, false)
  const before = h.status()
  h.watches[0]!.finish(result('answered', null, 'answered', ['account', 'copy']))
  await settle()
  assert.equal(h.status(), before)
  await h.end()
  assert.equal(h.watches[1]!.stopped, true, 'and at the end')
})

test('the watch may end once the channel has been up for half a minute, not before', async () => {
  const h = harness()
  await until(() => h.watches.length === 1, 'the watch')
  const { enough } = h.watches[0]!.opts
  assert.equal(enough(), false, 'no heartbeat')
  h.clock.now += 5_000
  const beat = () => h.files.set(BEACON, JSON.stringify({ beaconAt: h.clock.now, pid: 77 }))
  beat()
  assert.equal(enough(), false)
  h.clock.now += 29_000
  beat()
  assert.equal(enough(), false)
  h.clock.now += 1_000
  assert.equal(enough(), true)
  await h.end()
})

test('a relaunch starts on a clean console whenever a watch will read it: the old claude\'s last screen is never answered', async () => {
  const mcp = JSON.stringify({ mcpServers: { hoai: { command: 'node', env: { BGOS_ASSISTANT_ID: '42' } } } })
  for (const opts of [
    {},
    // hoai through npx, the channel in the folder's own .mcp.json: no dev-channels helper, so its relaunch was not cleared before.
    { scriptDir: `${HOME}\\AppData\\Local\\npm-cache\\_npx\\0a1b\\node_modules\\claude-code-bgos-channel\\bin`, files: { [`${CWD}\\.mcp.json`]: mcp } },
  ]) {
    const h = harness(opts)
    await until(() => h.watches.length === 1, 'the watch')
    assert.deepEqual(h.clears, [], 'never before the first launch')
    h.files.set(MARKER, '{}')
    await until(() => h.watches.length === 2, 'the relaunch')
    assert.deepEqual(h.clears, [1], 'cleared once, after the old claude ended and before the new one started')
    await h.end()
  }
})

test('the watch answers only this launch\'s claude: its pid while it runs, none once hoai was asked to start it again or it ended', async () => {
  const h = harness()
  await until(() => h.watches.length === 1, 'the watch')
  const first = h.watches[0]!.opts.claude
  assert.equal(first(), 5000)
  // a restart asked for: no key from the moment hoai says so, before claude has even ended
  let killed = false
  h.claudes[0]!.kill = () => ((killed = true), true)
  h.files.set(MARKER, '{}')
  await until(() => killed, 'the restart')
  assert.equal(first(), null)
  h.claudes[0]!.emit('exit', null, 'SIGTERM')
  await until(() => h.watches.length === 2, 'the relaunch')
  const second = h.watches[1]!.opts.claude
  assert.equal(second(), 5001)
  h.claudes[1]!.emit('exit', 1, null)
  await until(() => h.watches.length === 3, 'the next launch')
  assert.equal(second(), null, 'ended')
  await h.end()
})

test('the watch holds the console in the agent\'s own folder, the one the Helper uses, through hoai\'s own files', async () => {
  const h = harness()
  await until(() => h.watches.length === 1, 'the watch')
  const lease = h.watches[0]!.opts.claim()
  assert.ok(lease, 'free')
  const held = [...h.files.keys()].filter((path) => path.includes('account-console'))
  assert.equal(held.length, 1)
  assert.match(held[0]!, /^C:\\Users\\owner\\\.bgos-agent\\42\\account-console\\walk-\d+-[0-9a-f]{12}\.json$/)
  assert.deepEqual(Object.keys(JSON.parse(h.files.get(held[0]!)!)), ['schemaVersion', 'pid', 'untilMs', 'keyAtMs'])
  lease.release(null)
  assert.equal([...h.files.keys()].filter((path) => path.includes('account-console')).length, 0)
  await h.end()
})

test('an npm install (claude.cmd only): the watch begins once the claude.cmd child runs, and guards the claude under the shim, not cmd.exe', async () => {
  const asked: number[] = []
  const h = harness({ npm: true, shimClaude: async (pid) => (asked.push(pid), 7100) })
  await until(() => h.watches.length === 1, 'the watch')
  assert.deepEqual(h.started.map((s) => s.slice(0, 3)), [['claude', ...ARGS.slice(0, 2)], ['cmd.exe', '/c', 'claude.cmd']])
  assert.deepEqual(asked, [5000], 'looked for under the cmd.exe hoai started')
  const watch = h.watches[0]!
  assert.equal(watch.claudeAtStart, 7100, 'the claude the watch is built for: node under the shim')
  assert.equal(watch.opts.claude(), 7100)
  await settle()
  assert.equal(h.watches.length, 1, 'one watch for the launch')
  // the shim ends with its claude: no key from then on, and the next launch has its own watch
  h.claudes[0]!.emit('exit', 1, null)
  assert.equal(watch.opts.claude(), null)
  await h.end()
})

test('an npm install whose claude cannot be found under the shim: no watch, no key, and hoai says so', async () => {
  const h = harness({ npm: true, shimClaude: async () => null })
  await until(() => h.claudes.length === 1, 'cmd.exe /c claude.cmd')
  await until(() => h.prints.some((line) => /could not watch this console for Claude Code's account question \(no_claude\)/.test(line)), 'the line')
  await settle()
  assert.equal(h.watches.length, 0)
  await h.end()
})

test('the claude under the shim is looked for only while its launch runs: none for a launch that ended or was asked to start again, and a native claude asks for no look', async () => {
  const looks: Array<{ pid: number; still: () => boolean; found: (pid: number | null) => void }> = []
  const h = harness({ npm: true, shimClaude: (pid, still) => new Promise((found) => looks.push({ pid, still, found })) })
  await until(() => looks.length === 1, 'the look under cmd.exe /c claude.cmd')
  assert.equal(looks[0]!.still(), true)
  h.claudes[0]!.emit('exit', 1, null)
  assert.equal(looks[0]!.still(), false, 'the look is told its claude ended')
  looks[0]!.found(7100)
  await settle()
  assert.equal(h.watches.length, 0, 'no watch for the claude of an ended launch')
  await h.end()
  const native = harness({ shimClaude: async () => assert.fail('a native claude.exe is its own claude') })
  await until(() => native.watches.length === 1, 'the watch')
  assert.equal(native.watches[0]!.claudeAtStart, 5000)
  await native.end()
})

test('a caller with its own spawn gets no real helper', async () => {
  const h = harness({ watch: false })
  await until(() => h.claudes.length === 1, 'claude')
  await settle()
  assert.ok(h.started.every(([file]) => !/powershell/i.test(file!)), JSON.stringify(h.started))
  await h.end()
})
