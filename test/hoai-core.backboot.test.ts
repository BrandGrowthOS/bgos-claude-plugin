/**
 * Every HOAI agent on a computer comes back by itself after a restart, even
 * when the first plugin start is slow.
 *
 * What happened on a Windows PC: right after a boot the first agent's plugin
 * took longer than Claude Code's 30 s connect limit. Claude Code remembered the
 * failure for 15 minutes in a file every session on the computer shares, so a
 * second agent came up without ever trying the plugin, and hoai's one relaunch
 * and the owner's Restart fell inside those 15 minutes too. Both sat deaf.
 *
 * The claude here is a model of what the real one was measured to do (2.1.353):
 * it reads the shared file when it reaches the plugin, skips the plugin while a
 * failure under 15 minutes old is in it, gives the plugin MCP_TIMEOUT (30 s
 * without it), writes the failure when that runs out, and takes the entry away
 * when it connects. The clock is the test's; every OS effect is a fake.
 *
 * Run: npx tsx --test test/hoai-core.backboot.test.ts
 */
import { EventEmitter } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import * as core from '../bin/hoai-core.mjs'
import { CONNECT_FAILURE_KEY } from '../lib/claude-preseed.mjs'
import { CHANNEL_CORE_FILES } from '../lib/keepalive-plan.mjs'
import { createMarkerTakeover } from '../lib/marker-takeover.mjs'

const { FOLDER_PIN_FILE, LAUNCH_ENV, LAUNCH_STATUS_FILE_NAME, RESTART_MARKER_FILE_NAME, superviseClaude } = core

const SEC = 1_000
const MIN = 60 * SEC
const HOUR = 60 * MIN
const T0 = Date.UTC(2026, 10, 21, 18, 55, 0)
const ARGS = ['--dangerously-skip-permissions', '--dangerously-load-development-channels', 'plugin:hoai@hoai']
const PATHS = {
  win32: { home: 'C:\\Users\\owner', sep: '\\', scriptDir: 'C:\\plug\\bin' },
  darwin: { home: '/Users/owner', sep: '/', scriptDir: '/plug/bin' },
} as const
type Platform = keyof typeof PATHS

/** One computer: a clock, its files, and what every session on it shares. */
function computer(platform: Platform = 'win32') {
  const { home, sep, scriptDir } = PATHS[platform]
  const at = (...parts: string[]) => [home, ...parts].join(sep)
  const cachePath = at('.claude', 'mcp-needs-auth-cache.json')
  const files = new Map<string, string>()
  const queue: Array<{ at: number; fn: () => void; off: boolean }> = []
  const clock = { now: T0 }
  const stops: Array<() => Promise<void>> = []
  /** Set to make the shared file impossible to replace (another program holds it open). */
  const held = { until: 0 }
  /** When somebody last typed in a session here: the time its transcript was last written. */
  const typed = { at: null as number | null }
  const setTimer = (fn: () => void, ms: number) => {
    const timer = { at: clock.now + ms, fn, off: false }
    queue.push(timer)
    return timer
  }
  const clearTimer = (timer: { off: boolean } | null) => { if (timer) timer.off = true }
  const settle = async () => { for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r)) }
  /** Moves the clock on, everything due on the way in its own order. */
  const run = async (ms: number) => {
    const end = clock.now + ms
    for (;;) {
      await settle()
      const next = queue.filter((t) => !t.off && t.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!next) break
      clock.now = Math.max(clock.now, next.at)
      next.off = true
      next.fn()
    }
    clock.now = end
    await settle()
  }
  const cached = () => (files.has(cachePath) ? JSON.parse(files.get(cachePath)!) : {})
  const connectCacheFs = {
    readFile: (p: string) => files.get(p) ?? null,
    writeFile: (p: string, t: string) => { files.set(p, t) },
    rename: (from: string, to: string) => {
      if (clock.now < held.until) throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      files.set(to, files.get(from)!)
      files.delete(from)
    },
    rm: (p: string) => { files.delete(p) },
  }
  return { platform, home, sep, scriptDir, at, cachePath, files, clock, held, typed, setTimer, clearTimer, run, settle, cached, connectCacheFs, stops, end: async () => { for (const stop of stops) await stop() } }
}

/** The claude of one launch: what the real one does between its start and its channel. */
class ModelClaude extends EventEmitter {
  pid: number
  args: string[]
  env: Record<string, string>
  startedAt: number
  endedAt: number | null = null
  connectedAt: number | null = null
  tried = false
  constructor(pid: number, args: readonly string[], env: Record<string, string>, startedAt: number) {
    super()
    Object.assign(this, { pid, args: [...args], env, startedAt })
    this.pid = pid
    this.args = [...args]
    this.env = env
    this.startedAt = startedAt
  }
  end(now: number) {
    if (this.endedAt !== null) return
    this.endedAt = now
    setImmediate(() => this.emit('exit', null, 'SIGTERM'))
  }
}

/** How far the number of what claude runs under is from claude's own. */
const OVER = 10_000

interface AgentOpts {
  id?: string
  /** How long the plugin takes to answer, by the time it is started. */
  plugin?: (at: number) => number
  /** From its connect to its first heartbeat: the plugin holds the agent's lock meanwhile. */
  sweepFor?: number
  /** From claude's start to its first look at the plugin. */
  dialAfter?: number
  route?: 'task' | 'service' | 'terminal'
  /** What hoai starts in claude's place, with a number of its own: claude runs under it. */
  under?: 'expect' | 'cmd.exe'
  env?: Record<string, string>
  more?: Record<string, unknown>
}

function agent(pc: ReturnType<typeof computer>, { id = '888', plugin = () => 2 * SEC, sweepFor = 0, dialAfter = 5 * SEC, route = pc.platform === 'win32' ? 'task' : 'service', under, env = {}, more = {} }: AgentOpts = {}) {
  const cwd = pc.at('agents', id)
  const stateDir = pc.at('.bgos-agent', id)
  const beaconPath = pc.at('.bgos-plugin-state', id, 'channel-beacon.json')
  const claudes: ModelClaude[] = []
  const prints: string[] = []
  const stop = new AbortController()
  const live = () => claudes.filter((c) => c.endedAt === null)
  const start = (args: readonly string[], childEnv: Record<string, string>) => {
    assert.equal(live().length, 0, `agent ${id}: a second claude was started beside a running one`)
    const claude = new ModelClaude(4000 + Number(id) * 100 + claudes.length, args, childEnv, pc.clock.now)
    claudes.push(claude)
    const alive = () => claude.endedAt === null
    pc.setTimer(() => {
      if (!alive()) return
      const failure = pc.cached()[CONNECT_FAILURE_KEY]
      if (failure && pc.clock.now - failure.timestamp < 15 * MIN) return
      claude.tried = true
      const limit = Number(childEnv.MCP_TIMEOUT) || 30 * SEC
      const takes = plugin(pc.clock.now)
      pc.setTimer(() => {
        if (!alive()) return
        const { [CONNECT_FAILURE_KEY]: _mine, ...rest } = pc.cached()
        if (takes > limit) {
          pc.files.set(pc.cachePath, JSON.stringify({ ...rest, [CONNECT_FAILURE_KEY]: { timestamp: pc.clock.now, id: 'f00d' } }))
          return
        }
        pc.files.set(pc.cachePath, JSON.stringify(rest))
        claude.connectedAt = pc.clock.now
        const beat = () => {
          if (!alive()) return
          pc.files.set(pc.at('.bgos-agent', `credentials-${id}.json.lock`), JSON.stringify({ pid: claude.pid + 50, heartbeatAt: pc.clock.now }))
          if (pc.clock.now - claude.connectedAt! < sweepFor) return void pc.setTimer(beat, 5 * SEC)
          pc.files.set(beaconPath, JSON.stringify({ beaconAt: pc.clock.now, pid: claude.pid + 50 }))
        }
        beat()
      }, Math.min(takes, limit))
    }, dialAfter)
    const kill = () => { claude.end(pc.clock.now); return true }
    if (!under) return Object.assign(claude, { kill })
    const over = Object.assign(new EventEmitter(), { pid: claude.pid + OVER, spawnfile: under, kill })
    claude.on('exit', (code, signal) => over.emit('exit', code, signal))
    return over
  }
  const supervised = route === 'terminal' ? {} : { HOAI_SUPERVISED: '1', HOAI_SUPERVISED_ASSISTANT_ID: id }
  const done = superviseClaude(ARGS, {
    platform: pc.platform,
    // As main() hands it on: the launch's own additions under what the environment already says.
    env: { ...LAUNCH_ENV, PATH: '/usr/bin', ...supervised, ...env },
    home: pc.home,
    cwd,
    scriptDir: pc.scriptDir,
    keepAlive: route === 'task',
    hasExpect: true,
    stdinIsTTY: route === 'terminal',
    signal: stop.signal,
    readFile: (p: string) => (p === [cwd, FOLDER_PIN_FILE].join(pc.sep) ? id : pc.files.get(p) ?? null),
    exists: (p: string) => pc.files.has(p),
    writeFile: (p: string, t: string) => { pc.files.set(p, t); return true },
    removeFile: (p: string) => pc.files.delete(p),
    connectCacheFs: pc.connectCacheFs,
    listDir: () => [],
    spawnImpl: ((_file: string, args: readonly string[], o: { env: Record<string, string> }) => start(args, o.env)) as never,
    spawnGateHelper: () => new EventEmitter(),
    writeErr: () => {},
    print: (line: string) => prints.push(line),
    now: () => pc.clock.now,
    setTimer: pc.setTimer as never,
    clearTimer: pc.clearTimer as never,
    sleep: async () => {},
    pollMs: 1,
    listProcesses: () => [],
    pidProcess: () => null,
    pidAlive: () => false,
    claudeLoginFailure: () => null,
    generateId: () => `${id.padStart(8, '0')}-8888-4888-8888-888888888888`,
    mtimeMs: (p: string) => (p.endsWith('.jsonl') ? pc.typed.at : null),
    ...more,
  } as never)
  pc.stops.push(async () => { stop.abort(); await done })
  return {
    claudes,
    prints,
    beaconPath,
    markerPath: [stateDir, RESTART_MARKER_FILE_NAME].join(pc.sep),
    status: () => pc.files.get([stateDir, LAUNCH_STATUS_FILE_NAME].join(pc.sep)) ?? '',
    /** The running claude's channel is up. */
    hears: () => (live()[0]?.connectedAt ?? null) !== null,
  }
}

/** Waits real time for what the launcher's own marker poll does. */
async function until(check: () => boolean, what: string) {
  const deadline = Date.now() + 2_000
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 2))
  }
}

const ROUTES = [
  ['the Windows task', 'win32', 'task'],
  ['launchd', 'darwin', 'service'],
] as const

test('without a longer limit the model does what the PC did: a 70 s first start fails and is remembered (the control)', async () => {
  const pc = computer()
  const a = agent(pc, { plugin: () => 70 * SEC, env: { MCP_TIMEOUT: '30000' } })
  await pc.run(2 * MIN)
  assert.equal(a.hears(), false)
  assert.ok(pc.cached()[CONNECT_FAILURE_KEY])
  await pc.end()
})

for (const [name, platform, route] of [...ROUTES, ['a terminal', 'darwin', 'terminal'], ['a Windows terminal', 'win32', 'terminal']] as const) {
  test(`a 70 s first plugin start after a boot connects in the first claude: ${name}`, async () => {
    const pc = computer(platform)
    const a = agent(pc, { route, plugin: () => 70 * SEC, dialAfter: 50 * SEC })
    await pc.run(2 * HOUR)
    assert.equal(a.claudes.length, 1, 'nothing had to be started again')
    assert.equal(a.hears(), true)
    await pc.end()
  })
}

for (const [name, platform, route] of ROUTES) {
  test(`two agents starting together, the first too slow even for the longer limit: both come back within minutes: ${name}`, async () => {
    const pc = computer(platform)
    const boot = pc.clock.now
    // The disk is busy for the first 2 minutes after the boot: a plugin started in them takes 200 s.
    const plugin = (at: number) => (at - boot < 2 * MIN ? 200 * SEC : 2 * SEC)
    const first = agent(pc, { id: '101', route, plugin, dialAfter: 10 * SEC })
    await pc.run(100 * SEC)
    // Started before the first one failed, reaches the plugin after: it meets the remembered failure.
    const second = agent(pc, { id: '102', route, plugin, dialAfter: 40 * SEC })
    await pc.run(50 * SEC)
    assert.equal(second.claudes[0]!.tried, false, 'the second claude never tried the plugin')
    await pc.run(10 * MIN)
    for (const a of [first, second]) {
      assert.equal(a.hears(), true)
      assert.equal(a.claudes.length, 2, 'one more start each')
    }
    await pc.end()
  })
}

for (const [name, platform, route] of [...ROUTES, ['a terminal', 'win32', 'terminal']] as const) {
  test(`an agent started while another one's failure is remembered comes up hearing at once: ${name}`, async () => {
    const pc = computer(platform)
    pc.files.set(pc.cachePath, JSON.stringify({ 'claude.ai Mail': { timestamp: T0, id: 'aa' }, [CONNECT_FAILURE_KEY]: { timestamp: T0 - MIN, id: 'f00d' } }))
    const a = agent(pc, { route })
    await pc.run(MIN)
    assert.equal(a.hears(), true)
    assert.equal(a.claudes.length, 1)
    assert.deepEqual(pc.cached(), { 'claude.ai Mail': { timestamp: T0, id: 'aa' } }, 'the other server keeps its entry')
    await pc.end()
  })
}

test('a first start too slow even for 2 minutes is started again once its own connect must be over (3 minutes), not at the end of the full wait', async () => {
  const pc = computer()
  const a = agent(pc, { plugin: (at) => (at < T0 + 2 * MIN ? 10 * MIN : 2 * SEC) })
  await pc.run(3 * MIN + 10 * SEC)
  assert.equal(a.claudes.length, 2)
  assert.equal(a.claudes[0]!.endedAt, T0 + 3 * MIN)
  assert.notEqual(a.claudes[1]!.connectedAt, null)
  await pc.end()
})

test('two agents starting together: the failed connect of one never ends the other while its own connect may still be running', async () => {
  const pc = computer()
  // This one reaches its plugin 40 s after its start and connects at 2 min 35 s.
  const late = agent(pc, { id: '882', dialAfter: 40 * SEC, plugin: () => 115 * SEC })
  await pc.run(20 * SEC)
  // This one's connect runs out at 2 min 25 s, while the other's is still running.
  const slow = agent(pc, { id: '881', plugin: (at) => (at < T0 + MIN ? 10 * HOUR : 2 * SEC) })
  await pc.run(10 * MIN)
  assert.equal(late.claudes.length, 1, 'never ended')
  assert.notEqual(late.claudes[0]!.connectedAt, null)
  assert.equal(slow.claudes.length, 2)
  assert.equal(slow.hears(), true)
  await pc.end()
})

test('a failure noted before this start could have run out of time is another session\'s: this start keeps its full wait', async () => {
  const pc = computer()
  // It reaches its plugin at 65 s and connects at 3 min 3 s, so it is still connecting at the early look.
  const a = agent(pc, { dialAfter: 65 * SEC, plugin: () => 118 * SEC })
  await pc.run(70 * SEC)
  pc.files.set(pc.cachePath, JSON.stringify({ [CONNECT_FAILURE_KEY]: { timestamp: pc.clock.now, id: 'f00d' } }))
  await pc.run(HOUR)
  assert.equal(a.claudes.length, 1)
  assert.notEqual(a.claudes[0]!.connectedAt, null)
  await pc.end()
})

test('a remembered failure that cannot be taken away: hoai waits it out and starts the agent again when it ends, and that costs no try', async () => {
  const pc = computer()
  pc.files.set(pc.cachePath, JSON.stringify({ [CONNECT_FAILURE_KEY]: { timestamp: T0 - MIN, id: 'f00d' } }))
  pc.held.until = T0 + HOUR
  const a = agent(pc)
  await pc.run(13 * MIN)
  assert.equal(a.claudes.length, 1, 'a start that could only meet the same failure is not made')
  assert.ok(a.prints.some((l) => /skipping the HOAI plugin/i.test(l) && /19:09/.test(l)), a.prints.join('\n'))
  await pc.run(2 * MIN)
  assert.equal(a.claudes.length, 2)
  assert.equal(a.hears(), true)
  await pc.end()
})

test('a remembered failure with a time no clock can show, in a file that cannot be replaced: the agent still starts, and is started again once the file can be', async () => {
  const pc = computer()
  pc.files.set(pc.cachePath, JSON.stringify({ [CONNECT_FAILURE_KEY]: { timestamp: 8.64e15, id: 'f00d' } }))
  pc.held.until = T0 + HOUR
  const a = agent(pc)
  await pc.run(MIN)
  assert.equal(a.claudes.length, 1, a.prints.join('\n'))
  assert.ok(a.prints.some((l) => l.includes('skipping the HOAI plugin until 2026-11-21T19:10:00.000Z')), a.prints.join('\n'))
  await pc.run(HOUR + 10 * MIN)
  assert.equal(a.hears(), true)
  await pc.end()
})

test('a deaf start is never the last one: tries further apart, at most about an hour, at most 3 in any hour, until the plugin answers', async () => {
  const pc = computer()
  const healed = T0 + 7 * HOUR
  const a = agent(pc, { plugin: (at) => (at < healed ? 10 * HOUR : 2 * SEC) })
  await pc.run(7 * HOUR)
  const starts = a.claudes.map((c) => c.startedAt)
  assert.deepEqual(starts.slice(0, 5).map((t) => (t - T0) / MIN), [0, 3, 16, 39, 82], 'at the early look, then 10, 20 and 40 minutes after the look')
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i]! - starts[i - 1]! <= 65 * MIN)
  for (const t of starts.slice(1)) assert.ok(starts.slice(1).filter((s) => s >= t && s - t < HOUR).length <= 3)
  assert.match(a.status(), /outcome=(no-channel-heartbeat|health-relaunch)/)
  await pc.run(70 * MIN)
  assert.equal(a.hears(), true)
  const upTo = a.claudes.length
  await pc.run(24 * HOUR)
  assert.equal(a.claudes.length, upTo, 'and once it hears it is left alone')
  await pc.end()
})

test('past its third relaunch a deaf session somebody types in is not ended: it is started again once nobody has typed for 30 minutes', async () => {
  const pc = computer('darwin')
  // Someone attached to its tmux session types in it every minute for 5 hours; its channel never comes up.
  const lastWord = T0 + 5 * HOUR
  const type = () => {
    pc.typed.at = pc.clock.now
    if (pc.clock.now < lastWord) pc.setTimer(type, MIN)
  }
  type()
  const a = agent(pc, { plugin: () => 10 * HOUR })
  await pc.run(5 * HOUR)
  assert.deepEqual(a.claudes.map((c) => (c.startedAt - T0) / MIN), [0, 3, 16, 39], 'the three a deaf session gets whatever it does, then none while it is used')
  assert.ok(a.prints.some((l) => /was written to during the last 30 minutes/.test(l)), a.prints.join('\n'))
  await pc.run(HOUR)
  assert.equal((a.claudes[4]!.startedAt - lastWord) / MIN, 30, 'once it has been quiet for 30 minutes')
  await pc.end()
})

test('the time hoai names for its next try is the one it keeps, also while it waits for a session in use (the Helper goes by it)', async () => {
  const pc = computer('darwin')
  const lastWord = T0 + 4 * HOUR
  const type = () => {
    pc.typed.at = pc.clock.now
    if (pc.clock.now < lastWord) pc.setTimer(type, MIN)
  }
  type()
  const a = agent(pc, { plugin: () => 10 * HOUR })
  await pc.run(20 * MIN)
  for (let look = 0; look < 60; look++) {
    await pc.run(5 * MIN)
    const status = a.status()
    const named = Date.parse(/(?:^|\s)next=(\S+)/.exec(status)?.[1] ?? '')
    const at = `at ${(pc.clock.now - T0) / MIN} min: ${status}`
    // Its next try; right after a relaunch, its first look at the claude it started.
    assert.ok(named >= pc.clock.now - 5 * MIN, at)
    if (pc.clock.now === T0 + 2 * HOUR) assert.match(status, /held=session-in-use/, at)
  }
  assert.deepEqual(a.claudes.map((c) => (c.startedAt - T0) / MIN), [0, 3, 16, 39, 270])
  await pc.end()
})

test('a time named, then written over by another word, is named again once that word no longer stands', async () => {
  const pc = computer('darwin')
  const login = { failedAt: null as number | null, backAt: null as number | null }
  const a = agent(pc, {
    plugin: () => 10 * HOUR,
    more: {
      claudeLoginFailure: () => (login.failedAt !== null && login.backAt === null ? { at: login.failedAt, text: 'x' } : null),
      claudeLoginBackSince: (at: number) => login.backAt !== null && login.backAt >= at,
    },
  })
  await pc.run(45 * MIN)
  const named = () => Date.parse(/(?:^|\s)next=(\S+)/.exec(a.status())?.[1] ?? '')
  assert.equal(named(), T0 + 82 * MIN, a.status())
  login.failedAt = pc.clock.now
  await pc.run(10 * MIN)
  assert.match(a.status(), /outcome=claude-login-expired/)
  login.backAt = pc.clock.now
  await pc.run(10 * MIN)
  assert.match(a.status(), /outcome=no-channel-heartbeat/)
  assert.equal(named(), T0 + 82 * MIN, 'the same time, named again')
  await pc.end()
})

test('a launch whose plugin files are missing is started again the three times any deaf one is, then not again until they are back', async () => {
  const pc = computer('darwin')
  for (const rel of CHANNEL_CORE_FILES) pc.files.set(['/plug', ...rel.split('/')].join('/'), '// x\n')
  pc.files.delete('/plug/bin/bgos-launch.mjs')
  const a = agent(pc, { plugin: () => 10 * HOUR })
  await pc.run(6 * HOUR)
  assert.deepEqual(a.claudes.map((c) => (c.startedAt - T0) / MIN), [0, 3, 16, 39], 'the old code went on every hour')
  const told = a.prints.filter((l) => /bin\/bgos-launch\.mjs/.test(l))
  assert.equal(told.length, 1, a.prints.join('\n'))
  assert.match(told[0]!, /missing/)
  assert.match(a.status(), /held=plugin-files-missing/)
  pc.files.set('/plug/bin/bgos-launch.mjs', '// x\n')
  await pc.run(HOUR)
  assert.equal(a.claudes.length, 5, 'once the file is back it is started again')
  await pc.end()
})

test('stopped for missing files, hoai says at every look when it looks again: the Helper sees that it is still in hand', async () => {
  const pc = computer('darwin')
  for (const rel of CHANNEL_CORE_FILES) pc.files.set(['/plug', ...rel.split('/')].join('/'), '// x\n')
  pc.files.delete('/plug/bin/bgos-launch.mjs')
  const a = agent(pc, { plugin: () => 10 * HOUR })
  await pc.run(HOUR)
  for (let look = 0; look < 40; look++) {
    await pc.run(5 * MIN)
    const status = a.status()
    const named = Date.parse(/(?:^|\s)next=(\S+)/.exec(status)?.[1] ?? '')
    assert.match(status, /held=plugin-files-missing/)
    assert.ok(named > pc.clock.now && named <= pc.clock.now + 4 * MIN, `at ${(pc.clock.now - T0) / MIN} min: ${status}`)
  }
  assert.equal(a.claudes.length, 4)
  await pc.end()
})

/** A marketplace install: each version in a folder of its own, and the one Claude Code loads named in installed_plugins.json. */
function marketplace(pc: ReturnType<typeof computer>) {
  const root = (version: string) => pc.at('.claude', 'plugins', 'cache', 'hoai', 'hoai', version)
  const path = (version: string, rel: string) => [root(version), ...rel.split('/')].join(pc.sep)
  return {
    binDir: (version: string) => path(version, 'bin'),
    path,
    lay: (version: string) => { for (const rel of [...CHANNEL_CORE_FILES, 'bin/hoai-core.mjs']) pc.files.set(path(version, rel), '// x\n') },
    install: (version: string) => pc.files.set(pc.at('.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'hoai@hoai': [{ scope: 'user', version, installPath: root(version), lastUpdated: '2026-11-20T06:00:00.000Z' }] } })),
  }
}

for (const platform of ['win32', 'darwin'] as const) {
  test(`plugin files missing, then a newer version installed into its own folder: the launcher, still running from the old one, starts the agent again: ${platform}`, async () => {
    const pc = computer(platform)
    const plugin = marketplace(pc)
    plugin.lay('0.92.70')
    plugin.install('0.92.70')
    pc.files.delete(plugin.path('0.92.70', 'bin/bgos-launch.mjs'))
    const back = T0 + 2 * HOUR
    const a = agent(pc, { plugin: (at) => (at < back ? 10 * HOUR : 2 * SEC), more: { scriptDir: plugin.binDir('0.92.70') } })
    await pc.run(2 * HOUR)
    assert.deepEqual(a.claudes.map((c) => Math.round((c.startedAt - T0) / MIN)), [0, 3, 16, 39])
    assert.match(a.status(), /held=plugin-files-missing/)
    plugin.lay('0.92.71')
    plugin.install('0.92.71')
    await pc.run(10 * MIN)
    assert.equal(a.claudes.length, 5, `the old folder stays broken, and nothing is loaded from it any more: ${a.status()}`)
    assert.equal(a.hears(), true)
    await pc.end()
  })

  test(`plugin files missing from the installed version, not from the older folder the launcher runs from: it stops after three all the same, and names them: ${platform}`, async () => {
    const pc = computer(platform)
    const plugin = marketplace(pc)
    plugin.lay('0.92.70')
    plugin.lay('0.92.71')
    plugin.install('0.92.71')
    pc.files.delete(plugin.path('0.92.71', 'bin/bgos-launch.mjs'))
    const a = agent(pc, { plugin: () => 10 * HOUR, more: { scriptDir: plugin.binDir('0.92.70') } })
    await pc.run(6 * HOUR)
    assert.deepEqual(a.claudes.map((c) => Math.round((c.startedAt - T0) / MIN)), [0, 3, 16, 39])
    assert.match(a.status(), /held=plugin-files-missing/)
    assert.equal(a.prints.filter((l) => /missing: bin\/bgos-launch\.mjs/.test(l)).length, 1, a.prints.join('\n'))
    await pc.end()
  })
}

test('a launcher that runs from a clone goes by the clone, whatever plugin version is installed beside it', async () => {
  const pc = computer('darwin')
  const plugin = marketplace(pc)
  plugin.lay('0.92.70')
  plugin.install('0.92.70')
  for (const rel of [...CHANNEL_CORE_FILES, 'bin/hoai-core.mjs']) pc.files.set(['/plug', ...rel.split('/')].join('/'), '// x\n')
  pc.files.delete('/plug/bin/bgos-launch.mjs')
  const a = agent(pc, { plugin: () => 10 * HOUR })
  await pc.run(4 * HOUR)
  assert.equal(a.claudes.length, 4)
  assert.match(a.status(), /held=plugin-files-missing/)
  await pc.end()
})

test('a record of the installed plugin that cannot be read leaves the launcher with its own folder', async () => {
  const pc = computer('darwin')
  const plugin = marketplace(pc)
  plugin.lay('0.92.70')
  pc.files.set(pc.at('.claude', 'plugins', 'installed_plugins.json'), '{"version":2,"plug')
  pc.files.delete(plugin.path('0.92.70', 'bin/bgos-launch.mjs'))
  const a = agent(pc, { plugin: () => 10 * HOUR, more: { scriptDir: plugin.binDir('0.92.70') } })
  await pc.run(4 * HOUR)
  assert.equal(a.claudes.length, 4)
  assert.match(a.status(), /held=plugin-files-missing/)
  await pc.end()
})

/** Every file directly in a folder, by the files a test made. */
const listing = (paths: () => string[], sep: string) => (dir: string) => paths().filter((p) => p.startsWith(dir + sep) && !p.slice(dir.length + 1).includes(sep)).map((p) => p.slice(dir.length + 1))

for (const [what, names] of [['Claude Code says which session it runs', true], ['an older Claude Code that does not say', false]] as const) {
  test(`/clear in a deaf session moves it to a new transcript, and no daemon moves the pin: somebody typing on in it is not cut off past the third relaunch: ${what}`, async () => {
    const pc = computer('darwin')
    const PIN = '00000888-8888-4888-8888-888888888888'
    const CLEARED = 'aaaaaaaa-0000-4000-8000-000000000001'
    const cwd = pc.at('agents', '888')
    const written = new Map<string, number>()
    const a = agent(pc, { plugin: () => 10 * HOUR, more: { mtimeMs: (p: string) => written.get(p) ?? null, listDir: listing(() => [...pc.files.keys(), ...written.keys()], '/') } })
    let lastWord = 0
    await pc.settle()
    for (let minute = 0; minute < 4 * 60; minute++) {
      const claude = a.claudes.at(-1)!
      const session = minute < 45 ? PIN : CLEARED
      if (names) {
        for (const old of a.claudes) pc.files.delete(pc.at('.claude', 'sessions', `${old.pid}.json`))
        pc.files.set(pc.at('.claude', 'sessions', `${claude.pid}.json`), JSON.stringify({ pid: claude.pid, sessionId: session, cwd, startedAt: claude.startedAt + 485, version: '2.1.355', kind: 'interactive', entrypoint: 'cli' }))
      }
      lastWord = pc.clock.now
      written.set(core.sessionTranscriptPath(pc.home, cwd, session), lastWord)
      await pc.run(MIN)
    }
    assert.deepEqual(a.claudes.map((c) => (c.startedAt - T0) / MIN), [0, 3, 16, 39], 'the old code ended it at 82, 145 and 208 min too')
    await pc.run(HOUR)
    assert.equal((a.claudes[4]!.startedAt - lastWord) / MIN, 30, 'once it has been quiet for 30 minutes')
    await pc.end()
  })
}

/**
 * `/cd`, and `/resume` of a chat another worktree has, as a real Claude Code does them (measured: 2.1.358, `/cd` also with
 * 2.1.353): the chat goes on in the other folder's store, and `sessions/<pid>.json` names that folder and that chat.
 * `/cd` takes the file along, with its id. Beside it another agent of the computer works all the time, started later.
 */
const ELSEWHERE = [
  ['/cd', '00000888-8888-4888-8888-888888888888'],
  ['/clear and then /cd', 'aaaaaaaa-0000-4000-8000-000000000001'],
  ['/resume of a chat another worktree has', 'cccccccc-0000-4000-8000-000000000001'],
] as const
const RUNS = [
  ['its service on a Mac, which runs claude under expect', 'darwin', 'service', 'expect'],
  ['a task that starts claude itself', 'darwin', 'task', undefined],
  ['its Windows task', 'win32', 'task', undefined],
  ['its Windows task, with a claude installed by npm, which runs under cmd.exe', 'win32', 'task', 'cmd.exe'],
] as const

function movedChat([platform, route, under]: readonly [Platform, 'task' | 'service', 'expect' | 'cmd.exe' | undefined], more: Record<string, unknown> = {}) {
  const pc = computer(platform)
  const own = pc.at('agents', '888')
  const other = pc.at('worktrees', '888-two')
  const written = new Map<string, number>()
  const a = agent(pc, { plugin: () => 10 * HOUR, route, under, more: {
    mtimeMs: (p: string) => written.get(p) ?? null,
    listDir: (dir: string) => [...new Set([...pc.files.keys(), ...written.keys()].filter((p) => p.startsWith(dir + pc.sep)).map((p) => p.slice(dir.length + 1).split(pc.sep)[0]!))],
    // The process table: read on a Mac, never on Windows, where that takes a PowerShell. There hoai knows the claude under the shim from its start.
    holderChildren: (pid: number) => (platform === 'win32' ? assert.fail('no process list on Windows') : a.claudes.filter((c) => c.endedAt === null && c.pid + OVER === pid).map((c) => ({ pid: c.pid, zombie: false, name: 'claude', startedAtMs: null }))),
    shimClaude: async (pid: number) => pid - OVER,
    watchAccountScreen: () => ({ done: new Promise(() => {}), stop: () => {} }),
    ...more,
  } })
  // An old copy of that chat lies in the agent's own folder: the folder Claude Code names is the one it is written in.
  written.set(core.sessionTranscriptPath(pc.home, own, 'cccccccc-0000-4000-8000-000000000001'), T0 - HOUR)
  const at = (pid: number) => pc.at('.claude', 'sessions', `${pid}.json`)
  /** One minute: which chat the agent's claude is in, and whether somebody types in it. The other agent always works. */
  const minute = async (session: string, typing: boolean) => {
    const claude = a.claudes.at(-1)!
    for (const old of a.claudes) pc.files.delete(at(old.pid))
    pc.files.set(at(claude.pid), JSON.stringify({ pid: claude.pid, sessionId: session, cwd: other, startedAt: claude.startedAt + 485 }))
    // Left by an earlier claude, under the number that what hoai started has now.
    if (under) pc.files.set(at(claude.pid + OVER), JSON.stringify({ pid: claude.pid + OVER, sessionId: 'eeeeeeee-0000-4000-8000-000000000001', cwd: own, startedAt: T0 - HOUR }))
    pc.files.set(at(77), JSON.stringify({ pid: 77, sessionId: 'dddddddd-0000-4000-8000-000000000001', cwd: pc.at('agents', '999'), startedAt: claude.startedAt + 200 }))
    written.set(core.sessionTranscriptPath(pc.home, pc.at('agents', '999'), 'dddddddd-0000-4000-8000-000000000001'), pc.clock.now)
    const chat = core.sessionTranscriptPath(pc.home, other, session)
    if (typing || !written.has(chat)) written.set(chat, pc.clock.now)
    await pc.run(MIN)
  }
  /** After /cd and a relaunch: the agent is back in its folder with an empty chat, and its owner works on in the old one, in a terminal over there. */
  const elsewhereMinute = async () => {
    const claude = a.claudes.at(-1)!
    const session = '00000888-8888-4888-8888-888888888888'
    for (const old of a.claudes) pc.files.delete(at(old.pid))
    pc.files.set(at(claude.pid), JSON.stringify({ pid: claude.pid, sessionId: session, cwd: own, startedAt: claude.startedAt + 485 }))
    pc.files.set(at(78), JSON.stringify({ pid: 78, sessionId: session, cwd: other, startedAt: T0 - MIN }))
    written.set(core.sessionTranscriptPath(pc.home, other, session), pc.clock.now)
    await pc.run(MIN)
  }
  return { pc, a, minute, elsewhereMinute, startedAt: () => a.claudes.map((c) => (c.startedAt - T0) / MIN) }
}

for (const [who, ...run] of RUNS) for (const [what, session] of ELSEWHERE) {
  test(`somebody types on in a deaf session after ${what}: it is not cut off past the third relaunch, and is started again once it is quiet: ${who}`, async () => {
    const { pc, minute, startedAt } = movedChat(run)
    await pc.settle()
    for (let i = 0; i < 6 * 60; i++) await minute(session, true)
    const lastWord = pc.clock.now - MIN
    assert.deepEqual(startedAt(), [0, 3, 16, 39], 'the old code ended it at 82, 145, 208, 271 and 334 min too')
    for (let i = 0; i < 40; i++) await minute(session, false)
    assert.equal(startedAt()[4]! * MIN + T0 - lastWord, 30 * MIN, 'once it has been quiet for 30 minutes')
    await pc.end()
  })
}

test('the claude under the Windows shim could not be found when it started: the agent\'s own chat is still followed through /cd, and no process list is read for it', async () => {
  // Also with a second claude its owner opened in the agent's folder, and left: the first there since the start, so it is taken for the agent's.
  for (const second of [false, true]) {
    const { pc, a, minute, startedAt } = movedChat(['win32', 'task', 'cmd.exe'], { shimClaude: async () => null })
    await pc.settle()
    for (let i = 0; i < 4 * 60; i++) {
      if (second) pc.files.set(pc.at('.claude', 'sessions', '79.json'), JSON.stringify({ pid: 79, sessionId: 'ffffffff-0000-4000-8000-000000000001', cwd: pc.at('agents', '888'), startedAt: a.claudes.at(-1)!.startedAt + MIN }))
      await minute('00000888-8888-4888-8888-888888888888', true)
    }
    assert.deepEqual(startedAt(), [0, 3, 16, 39], String(second))
    await pc.end()
  }
})

for (const [who, ...run] of RUNS) test(`a deaf session left in another folder, with nobody typing in it: started again about hourly, however busy another agent of the computer is: ${who}`, async () => {
  const { pc, minute, startedAt } = movedChat(run)
  await pc.settle()
  for (let i = 0; i < 6 * 60; i++) await minute('00000888-8888-4888-8888-888888888888', false)
  assert.deepEqual(startedAt(), [0, 3, 16, 39, 82, 145, 208, 271, 334])
  await pc.end()
})

for (const [who, ...run] of RUNS) {
  test(`somebody works on, in a terminal of their own, in the chat /cd took along: the deaf agent, back in its folder, is still started again about hourly: ${who}`, async () => {
    const { pc, elsewhereMinute, startedAt } = movedChat(run)
    await pc.settle()
    for (let i = 0; i < 6 * 60; i++) await elsewhereMinute()
    assert.deepEqual(startedAt(), [0, 3, 16, 39, 82, 145, 208, 271, 334])
    await pc.end()
  })
}

test('a process list that cannot be read once claude was found is no sign that nobody types', async () => {
  const lists: number[] = []
  const { pc, a, minute, startedAt } = movedChat(['darwin', 'service', 'expect'], {
    holderChildren: (pid: number) => {
      const claude = a.claudes.at(-1)!
      lists.push(claude.startedAt)
      return pc.clock.now - claude.startedAt < 10 * MIN ? [{ pid: pid - OVER, zombie: false, name: 'claude', startedAtMs: null }] : null
    },
  })
  await pc.settle()
  for (let i = 0; i < 4 * 60; i++) await minute('cccccccc-0000-4000-8000-000000000001', true)
  assert.deepEqual(startedAt(), [0, 3, 16, 39])
  assert.equal(lists.filter((at) => at === a.claudes.at(-1)!.startedAt).length, 1, 'and it is read once for each start')
  await pc.end()
})

test('a scheduled claude -p in the agent\'s folder is nobody typing: the deaf session beside it is still started again', async () => {
  const pc = computer('darwin')
  const cwd = pc.at('agents', '888')
  const written = new Map<string, number>()
  const a = agent(pc, { plugin: () => 10 * HOUR, more: { mtimeMs: (p: string) => written.get(p) ?? null, listDir: listing(() => [...pc.files.keys(), ...written.keys()], '/') } })
  await pc.settle()
  for (let turn = 0; turn < 22; turn++) {
    const claude = a.claudes.at(-1)!
    for (const old of a.claudes) pc.files.delete(pc.at('.claude', 'sessions', `${old.pid}.json`))
    pc.files.set(pc.at('.claude', 'sessions', `${claude.pid}.json`), JSON.stringify({ pid: claude.pid, sessionId: '00000888-8888-4888-8888-888888888888', cwd, startedAt: claude.startedAt + 485 }))
    written.set(core.sessionTranscriptPath(pc.home, cwd, `bbbbbbbb-0000-4000-8000-0000000000${turn + 10}`), pc.clock.now)
    await pc.run(10 * MIN)
  }
  assert.deepEqual(a.claudes.map((c) => (c.startedAt - T0) / MIN), [0, 3, 16, 39, 82, 145, 208])
  await pc.end()
})

test('an owner\'s own longer MCP_TIMEOUT: hoai names its first look while the plugin may still connect, so nobody else ends that claude', async () => {
  const pc = computer('darwin')
  const a = agent(pc, { plugin: () => 8 * MIN, env: { MCP_TIMEOUT: String(10 * MIN) } })
  await pc.run(5 * MIN)
  assert.match(a.status(), /outcome=no-channel-heartbeat/)
  assert.equal(Date.parse(/(?:^|\s)next=(\S+)/.exec(a.status())?.[1] ?? ''), T0 + 12 * MIN, a.status())
  await pc.run(HOUR)
  assert.equal(a.claudes.length, 1)
  assert.equal(a.hears(), true)
  const quick = agent(pc, { id: '889', plugin: () => SEC, env: { MCP_TIMEOUT: String(10 * MIN) } })
  await pc.run(20 * MIN)
  assert.equal(quick.status(), '', 'one that hears has nothing to say')
  await pc.end()
})

test('an owner\'s own longer MCP_TIMEOUT and a plugin that never answers: started again once that time must be over, no later', async () => {
  const pc = computer('darwin')
  const a = agent(pc, { plugin: () => 10 * HOUR, env: { MCP_TIMEOUT: String(10 * MIN) } })
  await pc.run(12 * MIN)
  assert.deepEqual(a.claudes.map((c) => (c.startedAt - T0) / MIN), [0, 11])
  await pc.end()
})

test('with hoai\'s own limit nothing is said before the first look: a slow start is no alarm', async () => {
  const pc = computer('darwin')
  const a = agent(pc, { plugin: () => 100 * SEC })
  await pc.run(HOUR)
  assert.equal(a.status(), '')
  assert.equal(a.hears(), true)
  await pc.end()
})

test('a launch-status that could not be written is written at the next look: the Helper does not go by an old one', async () => {
  const pc = computer('darwin')
  const a = agent(pc, {
    plugin: () => 10 * HOUR,
    more: { writeFile: (p: string, t: string) => { if (p.endsWith(LAUNCH_STATUS_FILE_NAME) && pc.clock.now >= T0 + 41 * MIN && pc.clock.now < T0 + 43 * MIN) return false; pc.files.set(p, t); return true } },
  })
  await pc.run(47 * MIN)
  assert.equal(Date.parse(/(?:^|\s)next=(\S+)/.exec(a.status())?.[1] ?? ''), T0 + 82 * MIN, a.status())
  await pc.end()
})

test('a file is gone only when the disk says so: one that cannot be looked at is there', (t) => {
  const fileThere = (core as any).fileThere
  assert.equal(typeof fileThere, 'function')
  const dir = mkdtempSync(join(tmpdir(), 'hoai-there-'))
  try {
    mkdirSync(join(dir, 'closed'))
    writeFileSync(join(dir, 'closed', 'f'), '')
    assert.equal(fileThere(join(dir, 'closed', 'f')), true)
    assert.equal(fileThere(join(dir, 'closed', 'g')), false)
    assert.equal(fileThere(join(dir, 'nowhere', 'g')), false)
    for (const code of ['EACCES', 'EPERM', 'EBUSY', 'EIO']) {
      assert.equal(fileThere('x', () => { throw Object.assign(new Error(code), { code }) }), true, code)
    }
    if (process.platform === 'win32' || process.getuid?.() === 0) return void t.diagnostic('no folder can be closed to this user here')
    chmodSync(join(dir, 'closed'), 0)
    assert.equal(fileThere(join(dir, 'closed', 'g')), true, 'on the real disk, behind a folder nobody may open')
  } finally {
    chmodSync(join(dir, 'closed'), 0o700)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a claude whose channel spoke once since its start is never touched, however quiet it is later', async () => {
  const pc = computer()
  const a = agent(pc, { plugin: () => SEC })
  await pc.run(3 * MIN)
  pc.files.set(pc.cachePath, JSON.stringify({ [CONNECT_FAILURE_KEY]: { timestamp: pc.clock.now, id: 'f00d' } }))
  await pc.run(12 * HOUR)
  assert.equal(a.claudes.length, 1)
  await pc.end()
})

test('a channel that speaks while hoai is still deciding keeps its claude', async () => {
  const pc = computer()
  let answer: ((v: null) => void) | null = null
  const a = agent(pc, { plugin: () => 10 * HOUR, more: { idleRollback: () => new Promise((r) => { answer = r }) } })
  await pc.run(4 * MIN)
  assert.ok(answer, 'the look is waiting for the way back')
  pc.files.set(a.beaconPath, JSON.stringify({ beaconAt: pc.clock.now, pid: 77 }))
  ;(answer as (v: null) => void)(null)
  await pc.run(3 * HOUR)
  assert.equal(a.claudes.length, 1)
  await pc.end()
})

test('a plugin that connected and is still starting up is not cut off, however long after the first look its first heartbeat comes', async () => {
  const pc = computer()
  const a = agent(pc, { sweepFor: 11 * MIN })
  await pc.run(3 * HOUR)
  assert.equal(a.claudes.length, 1)
  assert.ok(pc.files.has(a.beaconPath))
  await pc.end()
})

test('one that stays like that cannot be reached: after 15 minutes it is started again like any other', async () => {
  const pc = computer()
  const a = agent(pc, { sweepFor: 100 * HOUR })
  await pc.run(14 * MIN)
  assert.equal(a.claudes.length, 1)
  await pc.run(6 * MIN)
  assert.equal(a.claudes.length, 2)
  await pc.end()
})

test('the way back of an update is asked once per launch, not at every look', async () => {
  const pc = computer()
  let asked = 0
  const a = agent(pc, { plugin: () => 10 * HOUR, more: { idleRollback: async () => { asked += 1; return null } } })
  await pc.run(3 * HOUR)
  assert.ok(a.claudes.length >= 4)
  assert.ok(asked <= a.claudes.length, `asked ${asked} times for ${a.claudes.length} launches`)
  await pc.end()
})

test('no double start: a restart asked for at the moment hoai starts the agent again is that same start', async () => {
  const pc = computer()
  // Its connect runs out at 2 min 5 s; hoai relaunches it at its early look, 3 minutes after the start.
  const a = agent(pc, { plugin: (at) => (at < T0 + 2 * MIN ? 10 * HOUR : 2 * SEC) })
  await pc.run(3 * MIN - 1)
  assert.equal(a.claudes.length, 1)
  // The Helper's (or the owner's) marker lands while the old claude is ending.
  a.claudes[0]!.once('exit', () => pc.files.set(a.markerPath, '{}'))
  await pc.run(1)
  await until(() => a.claudes.length === 2, 'the relaunch')
  await new Promise((r) => setTimeout(r, 60))
  await pc.run(HOUR)
  assert.equal(a.claudes.length, 2)
  assert.equal(pc.files.has(a.markerPath), false)
  assert.equal(a.hears(), true)
  await pc.end()
})

test('a new brain saved at that moment is still picked up: its marker is never taken as served', async () => {
  const pc = computer()
  // Its connect runs out at 2 min 5 s; hoai relaunches it at its early look, 3 minutes after the start.
  const a = agent(pc, { plugin: (at) => (at < T0 + 2 * MIN ? 10 * HOUR : 2 * SEC) })
  await pc.run(3 * MIN - 1)
  a.claudes[0]!.once('exit', () => pc.files.set(a.markerPath, '{"reason":"brain_changed"}'))
  await pc.run(1)
  await until(() => a.claudes.length === 3, 'the restart onto the new brain')
  await pc.end()
})

test('a restart asked for while the remembered failure cannot be taken away waits until it ends: the claude that hears is not ended into it', async () => {
  const pc = computer()
  const a = agent(pc, { plugin: () => SEC })
  await pc.run(MIN)
  assert.equal(a.hears(), true)
  pc.held.until = T0 + HOUR
  pc.files.set(pc.cachePath, JSON.stringify({ [CONNECT_FAILURE_KEY]: { timestamp: pc.clock.now, id: 'f00d' } }))
  pc.files.set(a.markerPath, '{}')
  const said = () => a.prints.filter((l) => /the restart waits until then/.test(l)).length
  for (let look = 0; look < 3; look++) await new Promise((r) => setTimeout(r, 40))
  assert.equal(said(), 1, 'said once, not at every poll')
  await pc.run(14 * MIN)
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(a.claudes.length, 1, 'a restart now would only come up without its channel')
  assert.equal(a.hears(), true)
  assert.equal(said(), 1, 'and not again while it waits')
  await pc.run(MIN + 5 * SEC)
  await until(() => a.claudes.length === 2, 'the restart once the failure has run out')
  await pc.run(MIN)
  assert.equal(a.hears(), true)
  await pc.end()
})

test('a held restart comes as soon as the note is gone: another session on the computer connected', async () => {
  const pc = computer()
  const a = agent(pc, { plugin: () => SEC })
  await pc.run(MIN)
  pc.held.until = T0 + HOUR
  pc.files.set(pc.cachePath, JSON.stringify({ [CONNECT_FAILURE_KEY]: { timestamp: pc.clock.now, id: 'f00d' } }))
  pc.files.set(a.markerPath, '{}')
  await pc.run(4 * MIN)
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(a.claudes.length, 1)
  pc.files.set(pc.cachePath, '{}')
  await until(() => a.claudes.length === 2, 'the restart once nothing stands in the way')
  await pc.run(MIN)
  assert.equal(a.hears(), true)
  await pc.end()
})

test('a held restart whose note names a time still to come is tried again after 15 minutes, not held for good', async () => {
  const pc = computer()
  const a = agent(pc, { plugin: () => SEC })
  await pc.run(MIN)
  pc.held.until = T0 + 20 * MIN
  pc.files.set(pc.cachePath, JSON.stringify({ [CONNECT_FAILURE_KEY]: { timestamp: T0 + 1_000 * HOUR, id: 'f00d' } }))
  pc.files.set(a.markerPath, '{}')
  for (let minute = 0; minute < 28; minute++) {
    await new Promise((r) => setTimeout(r, 5))
    await pc.run(MIN)
  }
  assert.equal(a.claudes.length, 1)
  await pc.run(3 * MIN)
  await until(() => a.claudes.length === 2, 'the restart once the note can be taken away')
  await pc.end()
})

// -- the launcher's hold and the daemon's takeover, together (Windows) ------------------------------------
//
// On Windows the live daemon takes over a restart its launcher leaves unanswered (lib/marker-takeover.mjs): 15 s
// after it first saw the marker, its helper ends claude. Here the REAL launcher and the REAL takeover share one
// disk, one clock and one note; only the helper's kill is modelled.

/** The daemon of the claude that runs now, asking at every step as the real one does. */
function daemonOf(pc: ReturnType<typeof computer>, a: ReturnType<typeof agent>) {
  const claude = a.claudes.at(-1)!
  const acted: number[] = []
  const logs: string[] = []
  let markerAt = 0
  const takeover = createMarkerTakeover({
    platform: 'win32', assistantId: '888', stateDir: a.markerPath.slice(0, a.markerPath.lastIndexOf('\\')), configDir: pc.at('.claude'),
    bootAtMs: claude.connectedAt!, now: () => pc.clock.now, ownPid: claude.pid + 50, active: () => claude.endedAt === null, claudePid: () => claude.pid,
    fs: {
      stat: (p: string) => (pc.files.has(p) ? { mtimeMs: p === a.markerPath ? markerAt : T0 } : null),
      readFile: (p: string) => pc.files.get(p) ?? null,
      rename: (from: string, to: string) => { if (!pc.files.has(from)) return 'gone'; pc.files.set(to, pc.files.get(from)!); pc.files.delete(from); return 'ok' },
    },
    pidAlive: (pid: number) => pid === process.pid, setInterval: () => 0, clearInterval: () => {}, setTimeout: () => ({}), watch: () => ({}),
    spawnHelper: () => { acted.push(pc.clock.now); pc.files.delete(a.markerPath); claude.end(pc.clock.now); return { pid: 77 } },
    helperParams: () => ({}), helperEnv: () => ({}), log: (l: string) => logs.push(l),
  } as never)
  return {
    acted, logs,
    ask: () => { markerAt = pc.clock.now; pc.files.set(a.markerPath, '{}') },
    /** Both halves over that long: a look of the daemon and the launcher's own polls every 2 seconds. */
    run: async (ms: number) => {
      for (const end = pc.clock.now + ms; pc.clock.now < end; ) {
        if (claude.endedAt === null) takeover.tick('poll')
        await new Promise((r) => setTimeout(r, 4))
        await pc.run(2 * SEC)
      }
    },
  }
}
/** A hearing agent on Windows, and a note that cannot be taken away for an hour, from another session's slow start. */
async function heldOnWindows() {
  const pc = computer('win32')
  const a = agent(pc, { plugin: () => SEC })
  await pc.run(5 * MIN)
  assert.equal(a.hears(), true)
  pc.files.set(pc.cachePath, JSON.stringify({ [CONNECT_FAILURE_KEY]: { timestamp: pc.clock.now, id: 'f00d' } }))
  pc.held.until = pc.clock.now + HOUR
  const daemon = daemonOf(pc, a)
  daemon.ask()
  return { pc, a, daemon }
}

test('launcher and daemon on Windows, a restart held because it would come up deaf: neither ends the claude that hears, and the launcher makes it when the note runs out', async () => {
  const { pc, a, daemon } = await heldOnWindows()
  await daemon.run(15 * MIN - 4 * SEC)
  assert.equal(a.claudes.length, 1, daemon.logs.join('\n'))
  assert.equal(a.hears(), true)
  await daemon.run(10 * SEC)
  assert.equal(a.claudes.length, 2, 'made once')
  await pc.run(5 * MIN)
  assert.equal(a.hears(), true, 'and it hears')
  assert.equal(a.claudes.length, 2)
  assert.deepEqual(daemon.acted, [], 'the takeover had nothing to do')
  await pc.end()
})

test('launcher and daemon on Windows, the note taken away early by another session: one restart, by the launcher', async () => {
  const { pc, a, daemon } = await heldOnWindows()
  await daemon.run(4 * MIN)
  assert.equal(a.claudes.length, 1, daemon.logs.join('\n'))
  pc.files.set(pc.cachePath, '{}')
  await daemon.run(30 * SEC)
  assert.equal(a.claudes.length, 2)
  assert.deepEqual(daemon.acted, [])
  await pc.run(5 * MIN)
  assert.equal(a.hears(), true)
  await pc.end()
})

test('launcher and daemon on Windows, the request taken back while it was held: nobody restarts anything when the note runs out', async () => {
  const { pc, a, daemon } = await heldOnWindows()
  await daemon.run(3.5 * MIN)
  pc.files.delete(a.markerPath)
  await daemon.run(15 * MIN)
  assert.equal(a.claudes.length, 1, daemon.logs.join('\n'))
  assert.equal(a.hears(), true)
  await pc.end()
})

test('restarts asked for again and again, each meeting a failure noted as its claude ends: never more than 3 in an hour, as before', async () => {
  const pc = computer()
  const a = agent(pc, { plugin: () => SEC })
  await pc.run(MIN)
  for (let n = 0; n < 10; n++) {
    // Another session notes a failed connect as this claude ends, and the file is held at that moment: the start meets it.
    a.claudes.at(-1)!.once('exit', () => {
      pc.files.set(pc.cachePath, JSON.stringify({ [CONNECT_FAILURE_KEY]: { timestamp: pc.clock.now, id: 'f00d' } }))
      pc.held.until = pc.clock.now + 1
    })
    pc.files.set(a.markerPath, '{}')
    await new Promise((r) => setTimeout(r, 40))
    await pc.run(30 * SEC)
  }
  const restarts = a.prints.filter((l) => l.includes('restarting claude to pick up the update')).length
  assert.equal(restarts, 3, a.prints.join('\n'))
  assert.ok(a.prints.some((l) => l.includes('restart marker ignored')))
  await pc.end()
})

test('a terminal launch into a remembered failure that cannot be taken away is told what to do: nothing starts it again', async () => {
  const pc = computer('darwin')
  pc.held.until = T0 + HOUR
  pc.files.set(pc.cachePath, JSON.stringify({ [CONNECT_FAILURE_KEY]: { timestamp: T0 - MIN, id: 'f00d' } }))
  const a = agent(pc, { route: 'terminal' })
  await pc.run(2 * HOUR)
  assert.equal(a.claudes.length, 1)
  assert.ok(a.prints.some((l) => /skipping the HOAI plugin/i.test(l) && /type hoai again after that/.test(l)), a.prints.join('\n'))
  await pc.end()
})
