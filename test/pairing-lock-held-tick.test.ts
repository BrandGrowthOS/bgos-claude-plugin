/**
 * A poll tick held by one long await must not make a live lock holder look stale.
 *
 * The holder refreshed its pairing lock only as the first step of its 2 s poll
 * tick, and the tick is rescheduled only once its awaits finish. One delivery
 * that waited for minutes stopped the refresh, and at 15 s a second daemon for
 * the same agent (a scheduled run's) read the lock as stale and took it, with
 * the folder and the hook spool. The lock now has its own beat beside the tick,
 * which refreshes only when the tick has not: in normal running every refresh
 * stays the tick's. The beacon, which only a delivering tick may touch, keeps a
 * rhythm of its own, so neither the lock's beat nor a refresh that falls on a
 * tick with nothing to poll can leave a healthy channel's beacon old.
 *
 * These cases RUN the daemon's own code. The lock refresh and what is set up
 * beside it, the poll tick, the lock recheck and shutdown are lifted out of
 * server.ts by their syntax (as test/stand-down-sites.test.ts does) and run on
 * a fake clock and fake timers, over a real lock file and a real beacon file in
 * a scratch folder.
 *
 * Run with: npx tsx --test test/pairing-lock-held-tick.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ts from 'typescript'

import { DEFAULT_DURATIONS } from '../lib/idle-update.mjs'
import { CHANNEL_BEACON_FRESH_MS } from '../lib/keepalive-plan.mjs'
import * as pairingLock from '../lib/pairing-lock.ts'
import { planPollCycle } from '../lib/poll-core.ts'

const SERVER = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const SF = ts.createSourceFile('server.ts', SERVER, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
const text = (n: ts.Node) => n.getText(SF)

function find(pred: (n: ts.Node) => boolean, root: ts.Node = SF): ts.Node[] {
  const out: ts.Node[] = []
  const walk = (n: ts.Node) => {
    if (pred(n)) out.push(n)
    ts.forEachChild(n, walk)
  }
  walk(root)
  return out
}

function one(pred: (n: ts.Node) => boolean, what: string, root: ts.Node = SF): ts.Node {
  const found = find(pred, root)
  assert.equal(found.length, 1, `${what}: expected exactly one in server.ts, found ${found.length}`)
  return found[0]
}

const varNamed = (name: string) => (n: ts.Node) =>
  ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name

/** The whole `const x = ...` or `let x = ...` statement that declares `name`. */
const statementOf = (name: string, root: ts.Node = SF) => text(one(varNamed(name), name, root).parent.parent)

/**
 * From armDelivery's first arm: the lock refresh (heartbeatPairingLock) and
 * every statement after it up to chat discovery, which is where the email
 * download keepalive's beat is set, and the lock's own beat beside it. Then the
 * poll tick, the recheck loop and shutdown, each whole.
 */
function liftedSource(): string {
  const armDelivery = (one(varNamed('armDelivery'), 'armDelivery') as ts.VariableDeclaration).initializer as ts.ArrowFunction
  const statements = (armDelivery.body as ts.Block).statements
  const from = statements.findIndex(
    (s) => ts.isVariableStatement(s) && s.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === 'heartbeatPairingLock'),
  )
  const to = statements.findIndex((s, i) => i > from && text(s).includes("phase('discover chats'"))
  assert.ok(from >= 0 && to > from, 'the first arm sets up the lock refresh before it discovers chats')
  return [
    ...statements.slice(from, to).map(text),
    statementOf('tick', armDelivery),
    statementOf('lockRecheck'),
    statementOf('resumeLockRecheck'),
    statementOf('shuttingDown'),
    statementOf('shutdown'),
  ].join('\n')
}

const LIFTED = (() => {
  const source = `function __rig(__scope) {\n with (__scope) {\n${liftedSource()}\n return { heartbeatPairingLock, tick, resumeLockRecheck, shutdown }\n }\n}`
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None, alwaysStrict: false },
  }).outputText
  return new Function(`${js}\nreturn __rig;`)() as (scope: unknown) => {
    heartbeatPairingLock: (now: number) => boolean
    tick: () => Promise<void>
    resumeLockRecheck: () => void
    shutdown: (cause: string, code: number) => void
  }
})()

const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

/** Timers on a fake clock. advance() fires each timer due on the way, in time order, and lets promises settle after each. */
function fakeTimers(clock: { now: number }) {
  let seq = 0
  const live = new Map<number, { at: number; ms: number; fire: () => void; every: boolean }>()
  const add = (fire: () => void, ms: number, every: boolean) => {
    const id = ++seq
    live.set(id, { at: clock.now + ms, ms, fire, every })
    return { id, unref() { return this } }
  }
  const clear = (handle: unknown) => {
    if (handle && typeof handle === 'object' && 'id' in handle) live.delete((handle as { id: number }).id)
  }
  return {
    setTimeout: (fire: () => void, ms = 0) => add(fire, ms, false),
    setInterval: (fire: () => void, ms: number) => add(fire, ms, true),
    clearTimeout: clear,
    clearInterval: clear,
    /** The period of every interval still running. */
    intervals: () => [...live.values()].filter((t) => t.every).map((t) => t.ms),
    /** `beforeEach` runs at each fire's instant, before it: the moments a lock is oldest. */
    async advance(ms: number, beforeEach?: () => void): Promise<void> {
      const until = clock.now + ms
      for (;;) {
        let next: [number, { at: number; ms: number; fire: () => void; every: boolean }] | null = null
        for (const entry of live) {
          if (entry[1].at > until) continue
          if (!next || entry[1].at < next[1].at || (entry[1].at === next[1].at && entry[0] < next[0])) next = entry
        }
        if (!next) break
        const [id, timer] = next
        clock.now = timer.at
        beforeEach?.()
        if (timer.every) timer.at += timer.ms
        else live.delete(id)
        timer.fire()
        await settle()
      }
      clock.now = until
    },
  }
}

/** One holder daemon: the lifted code in a scope of stubs, a real lock file, a real beacon file. */
function holder() {
  const dir = mkdtempSync(join(tmpdir(), 'held-tick-'))
  const lockPath = join(dir, 'credentials-1.json.lock')
  const beaconPath = join(dir, 'channel-beacon.json')
  const clock = { now: 50_000_000 }
  const timers = fakeTimers(clock)
  const refreshes: number[] = []
  const beatRefreshes: number[] = []
  const beacons: number[] = []
  const logs: string[] = []
  const exits: number[] = []
  const poll = { held: false, release: null as null | (() => void) }
  const threads = { stopping: null as null | Promise<void> }
  const counts = { armed: 0 }
  const scope: Record<string, unknown> = {
    // The lock and the beacon, real, over files in the scratch folder. The two
    // writers are wrapped only to note when each one ran.
    PAIRING_LOCK_PATH: lockPath,
    BEACON_HEARTBEAT_PATH: beaconPath,
    LOCK_HEARTBEAT_INTERVAL_MS: pairingLock.LOCK_HEARTBEAT_INTERVAL_MS,
    shouldHeartbeatNow: pairingLock.shouldHeartbeatNow,
    acquirePairingLock: pairingLock.acquirePairingLock,
    releasePairingLock: pairingLock.releasePairingLock,
    refreshPairingLockDetailed: (input: Parameters<typeof pairingLock.refreshPairingLockDetailed>[0]) => {
      refreshes.push(input.now)
      return pairingLock.refreshPairingLockDetailed(input)
    },
    touchBeaconHeartbeat: (input: Parameters<typeof pairingLock.touchBeaconHeartbeat>[0]) => {
      beacons.push(input.now)
      return pairingLock.touchBeaconHeartbeat(input)
    },
    // The real beat, on this clock and these timers. Looked up only when the
    // daemon's code calls it.
    createLockHeartbeat: (options: Parameters<typeof pairingLock.createLockHeartbeat>[0]) =>
      pairingLock.createLockHeartbeat({
        ...options,
        // Noted apart: the refreshes the beat made, not the tick.
        beat: (now: number) => {
          const before = refreshes.length
          const answer = options.beat(now)
          beatRefreshes.push(...refreshes.slice(before))
          return answer
        },
        now: () => clock.now,
        setTimer: (fire: () => void, ms: number) => timers.setInterval(fire, ms),
        clearTimer: (handle: unknown) => timers.clearInterval(handle),
      }),
    formatChannelTakeoverLine: pairingLock.formatChannelTakeoverLine,
    formatRouteTakeoverLine: pairingLock.formatRouteTakeoverLine,
    // The daemon's lock state, as the boot path leaves it after acquiring.
    lockHeartbeat: null,
    lockHeld: true,
    channelArmed: true,
    lastDeliveryHeartbeatAt: null,
    lockIoErrorWarned: false,
    firstArmInFlight: false,
    deliveryLoopsStarted: true,
    pollLoopKicked: true,
    connectedSince: 0,
    DAEMON_START_MS: clock.now,
    LOCK_ROUTE: 'env',
    channelPresence: () => ({ loaded: true, reason: 'server:bgos is on the claude command line' }),
    lockYieldReason: () => '',
    standDownIgnoredFrames: new Set<string>(),
    stopHookIntake: () => Promise.resolve(),
    reportStandDown: async () => {},
    refreshAskTracker: () => {},
    privateLockGained: () => {},
    armIdleUpdate: () => {},
    startLaneChecks: () => {},
    armDelivery: async () => {
      counts.armed++
    },
    emailDownloadHeartbeat: () => {},
    refreshPairingLockNow: () => {},
    // The tick's world: a full cycle every tick on a healthy socket, no meeting,
    // no pending card, the home step already done. pollAllChats is the await
    // a test can hold.
    POLL_INTERVAL_MS: 2_000,
    lastFullCycleAt: 0,
    streamSchedulerTick: () => {},
    watchOpenCards: () => {},
    fastScopeChatIds: () => [],
    meetingChatIds: [],
    pendingPermissionFastChatIds: () => [],
    pendingPermissions: new Map(),
    activeButtonPromptChatIds: () => [],
    recentButtonPrompts: [],
    pendingPlanFastChatIds: () => [],
    openPlansByChat: new Map(),
    PENDING_PLAN_FAST_MAX_MS: 30 * 60_000,
    duePlanVerifiers: () => [],
    planVerifiers: new Map(),
    onPlanVerifierExpired: () => {},
    planPollCycle: () => ({ kind: 'full' }),
    isWsHealthy: () => true,
    streamModeActive: () => false,
    STREAM_RECONCILE_INTERVAL_MS: 24 * 60 * 60_000,
    streamWsDownPollPreferred: () => false,
    streamWsDownCatchup: async () => {},
    discoverChats: async () => {},
    pollAllChats: () => (poll.held ? new Promise<void>((resolve) => (poll.release = resolve)) : Promise.resolve()),
    reportContextPct: () => {},
    pollChat: async () => {},
    beaconTouchedAtMs: null,
    homeStepDone: true,
    // Shutdown's world.
    describeShutdownCause: (cause: string) => `shutting down: ${cause}`,
    selfUpdater: null,
    idleUpdate: null,
    isCleanEnd: () => true,
    agentStatePublisher: { shutdown: () => {} },
    flushChatCursors: () => {},
    loginController: { dispose: () => {} },
    stopThreadChildren: () => threads.stopping,
    browserHost: null,
    // The clock, the timers and the process.
    Date: { now: () => clock.now },
    setTimeout: timers.setTimeout,
    setInterval: timers.setInterval,
    clearTimeout: timers.clearTimeout,
    clearInterval: timers.clearInterval,
    process: { pid: process.pid, exit: (code: number) => void exits.push(code) },
    log: (line: string) => void logs.push(String(line)),
  }
  const proxy = new Proxy(scope, {
    has: (target, key) => typeof key === 'string' && key in target,
    get: (target, key) => (target as Record<string | symbol, unknown>)[key],
    set: (target, key, value) => {
      ;(target as Record<string | symbol, unknown>)[key] = value
      return true
    },
  })
  let fns: ReturnType<typeof LIFTED> | null = null
  return {
    lockPath,
    clock,
    timers,
    scope,
    refreshes,
    beatRefreshes,
    beacons,
    logs,
    exits,
    poll,
    threads,
    counts,
    get fns() {
      assert.ok(fns, 'started')
      return fns
    },
    /** Boot as server.ts does: take the lock, run the first arm's set up, then (unless told not to) kick the tick. */
    start(options: { kick?: boolean } = {}) {
      const got = pairingLock.acquirePairingLock({ lockPath, selfPid: process.pid, now: clock.now, channelLoaded: true, route: 'env' })
      assert.equal(got.acquired, true)
      fns = LIFTED(proxy)
      if (options.kick !== false) timers.setTimeout(() => void fns!.tick(), 2_000)
    },
    /** The first arm's set up once more, as after a first arm that threw before the tick started. */
    rearmFirst() {
      fns = LIFTED(proxy)
    },
    heartbeatAge() {
      const record = pairingLock.parseLockRecord(readFileSync(lockPath, 'utf8'))
      assert.equal(record?.pid, process.pid, 'the lock is still this daemon\u2019s')
      return clock.now - record!.heartbeatAt
    },
    assertNoErrors() {
      const errors = logs.filter((line) => /Poll cycle error|recheck failed|Error/.test(line))
      assert.deepEqual(errors, [], 'the lifted code ran without a missing name or a throw')
    },
    close() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('a poll tick held for 20 s: the holder\u2019s heartbeat keeps advancing, so a rival still finds the lock fresh', async () => {
  const h = holder()
  try {
    h.start()
    h.poll.held = true
    await h.timers.advance(2_000)
    assert.ok(h.poll.release, 'the first tick refreshed, then sat in pollAllChats')
    const beaconsBefore = h.beacons.length
    // The heartbeat's age at every instant something could run, the oldest included.
    const ages: number[] = []
    await h.timers.advance(20_000, () => ages.push(h.heartbeatAge()))
    ages.push(h.heartbeatAge())
    const oldest = Math.max(...ages)
    // A rival reads 15 s as stale. The beat refreshes by 11 s, which leaves a
    // slow event loop 4 s before any rival could.
    assert.ok(oldest <= 11_000, `while the tick was held for 20 s the heartbeat reached ${oldest} ms old`)
    // A rival that cannot tell whether its channel is loaded (so the channel
    // rule cannot hold it back) still finds a fresh, live holder.
    const rival = pairingLock.acquirePairingLock({ lockPath: h.lockPath, selfPid: process.ppid, now: h.clock.now, channelLoaded: null })
    assert.equal(rival.acquired, false)
    assert.equal(rival.holderPid, process.pid)
    // A held tick is not a delivering one: the beat keeps the lock, never the beacon.
    assert.equal(h.beacons.length, beaconsBefore, 'no beacon while the tick is held')
    // The await ends: within a few ticks the tick refreshes again, and touches the beacon.
    h.poll.held = false
    h.poll.release!()
    await h.timers.advance(8_000)
    assert.ok(h.beacons.length > beaconsBefore, 'the tick touches the beacon again once it runs')
    h.assertNoErrors()
  } finally {
    h.close()
  }
})

test('in normal running every refresh is the tick\u2019s, and the beacon keeps its own rhythm', async () => {
  const h = holder()
  try {
    h.start()
    const firstTick = h.clock.now + 2_000
    await h.timers.advance(120_000)
    const fromFirstTick = h.refreshes.filter((at) => at >= firstTick)
    assert.ok(fromFirstTick.length >= 15, `about one refresh every 6 s (${fromFirstTick.length})`)
    assert.deepEqual(h.beatRefreshes.filter((at) => at >= firstTick), [], 'once the tick runs, the beat never takes a refresh from it')
    assert.ok(h.heartbeatAge() < pairingLock.LOCK_HEARTBEAT_INTERVAL_MS + 2_000)
    // The beacon: from the first tick on, once an interval, as soon as a tick comes by.
    assert.equal(h.beacons[0], firstTick, 'the first delivering tick touches the beacon')
    const gaps = [...h.beacons.slice(1), h.clock.now].map((at, i) => at - h.beacons[i])
    assert.ok(Math.max(...gaps) < pairingLock.LOCK_HEARTBEAT_INTERVAL_MS + 2_000, `beacon gaps: ${gaps}`)
    assert.ok(Math.min(...gaps.slice(0, -1)) >= pairingLock.LOCK_HEARTBEAT_INTERVAL_MS, `beacon gaps: ${gaps}`)
    h.assertNoErrors()
  } finally {
    h.close()
  }
})

// With the live socket down, polling is the delivery, and the agent is healthy
// for as long as its sweeps go on. Two things read the beacon's age: the
// watcher, which restarts an agent it takes for deaf, and a new build's check,
// which rolls the build back. 18.1 s is 18 s without the beat and the tick ever
// falling on the same instant.
const BEACON_LIMIT_MS = Math.min(CHANNEL_BEACON_FRESH_MS, DEFAULT_DURATIONS.beaconFreshMs)
for (const sweepMs of [6_000, 18_000, 18_100]) {
  test(`socket down, chat sweeps of ${sweepMs / 1000} s: the beacon is never older than its limit`, async () => {
    const h = holder()
    try {
      const sweeps: number[] = []
      h.scope.isWsHealthy = () => false
      h.scope.planPollCycle = planPollCycle
      h.scope.pollAllChats = () => {
        sweeps.push(h.clock.now)
        return new Promise<void>((resolve) => h.timers.setTimeout(resolve, sweepMs))
      }
      h.start()
      const started = h.clock.now
      let oldest = 0
      const look = () => {
        oldest = Math.max(oldest, h.clock.now - (h.beacons.at(-1) ?? started))
      }
      await h.timers.advance(30 * 60_000, look)
      look()
      assert.ok(sweeps.length >= 80, `the sweeps went on for the whole half hour (${sweeps.length})`)
      assert.ok(oldest <= BEACON_LIMIT_MS, `the beacon reached ${oldest} ms old, its limit is ${BEACON_LIMIT_MS}`)
      assert.deepEqual(h.beacons.filter((at) => !sweeps.includes(at)), [], 'a tick that polled nothing with the socket down never touches it')
      h.assertNoErrors()
    } finally {
      h.close()
    }
  })
}

test('the beat alone never keeps the process running', () => {
  // Node lists only the timers that hold the process open.
  const holding = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length
  const before = holding()
  const beat = pairingLock.createLockHeartbeat({ beat: () => {}, lastAt: () => Date.now() })
  beat.start()
  try {
    assert.equal(holding(), before, 'a daemon with nothing else left to do can end')
  } finally {
    beat.stop()
  }
  const plain = setInterval(() => {}, 1_000)
  try {
    assert.equal(holding(), before + 1, 'control: a plain interval is listed')
  } finally {
    clearInterval(plain)
  }
})

test('a rival found by the beat while the tick is held stands this daemon down, the beat stops, and a promotion starts it again', async () => {
  const h = holder()
  try {
    h.start()
    h.poll.held = true
    await h.timers.advance(2_000)
    // A live rival takes the lock over, as a channel or route takeover would.
    const rival = pairingLock.serializeLockRecord({ pid: process.ppid, heartbeatAt: h.clock.now, channelLoaded: true, route: 'pin' })
    writeFileSync(h.lockPath, rival)
    await h.timers.advance(12_000)
    assert.equal(h.scope.lockHeld, false, 'stood down while the tick is still held')
    assert.equal(h.scope.channelArmed, false)
    assert.ok(h.logs.some((line) => /standing down to passive/.test(line)), h.logs.join(' | '))
    assert.equal(readFileSync(h.lockPath, 'utf8'), rival, 'the rival\u2019s lock is never written over')
    assert.deepEqual(h.timers.intervals(), [pairingLock.LOCK_HEARTBEAT_INTERVAL_MS], 'only the recheck runs: the beat stopped with the stand down')
    // The rival exits and gives the lock back: the recheck takes it, and the
    // beat runs again, so the still held tick cannot let it go stale.
    unlinkSync(h.lockPath)
    await h.timers.advance(pairingLock.LOCK_HEARTBEAT_INTERVAL_MS)
    assert.equal(h.scope.lockHeld, true)
    assert.equal(h.counts.armed, 1)
    await h.timers.advance(25_000)
    const age = h.heartbeatAge()
    assert.ok(age < pairingLock.lockStalenessMs(), `25 s after the promotion, with the tick held, the heartbeat is ${age} ms old`)
    h.assertNoErrors()
  } finally {
    h.close()
  }
})

test('a first arm that runs again (its first try threw before the tick started) leaves one beat, which shutdown stops', async () => {
  const h = holder()
  try {
    h.start({ kick: false })
    // The promotion catch stops the beat (resumeLockRecheck), the next
    // promotion starts it again, and the first arm then runs once more.
    h.fns.resumeLockRecheck()
    h.scope.lockHeld = true
    ;(h.scope.lockHeartbeat as { start(): void }).start()
    h.rearmFirst()
    assert.deepEqual(h.timers.intervals().filter((ms) => ms !== pairingLock.LOCK_HEARTBEAT_INTERVAL_MS), [pairingLock.LOCK_BEAT_CHECK_MS], 'one beat')
    await h.timers.advance(12_000)
    let threadsDown!: () => void
    h.threads.stopping = new Promise<void>((resolve) => (threadsDown = resolve))
    h.fns.shutdown('SIGTERM', 143)
    await settle()
    await h.timers.advance(30_000)
    assert.equal(existsSync(h.lockPath), false, 'no beat left running writes the released lock back')
    threadsDown()
    await settle()
  } finally {
    h.close()
  }
})

test('shutdown stops the beat before it releases the lock, so no beat writes it back while thread lanes stop', async () => {
  const h = holder()
  try {
    // No tick: only the beat runs here (the tick is not part of this change).
    h.start({ kick: false })
    await h.timers.advance(12_000)
    let threadsDown!: () => void
    h.threads.stopping = new Promise<void>((resolve) => (threadsDown = resolve))
    h.fns.shutdown('SIGTERM', 143)
    await settle()
    assert.equal(existsSync(h.lockPath), false, 'released')
    await h.timers.advance(30_000)
    assert.equal(existsSync(h.lockPath), false, 'and not written back while the process waits for its thread lanes')
    // A late card, frame or tool call asks for the lock as it is now (stillHoldsPairingLock).
    ;(h.scope.refreshPairingLockNow as () => void)()
    assert.equal(existsSync(h.lockPath), false, 'nor by one that asks for the lock now')
    assert.equal(h.scope.lockHeld, false, 'which is told that this daemon gave it up')
    assert.deepEqual(h.exits, [])
    threadsDown()
    await settle()
    assert.deepEqual(h.exits, [143])
  } finally {
    h.close()
  }
})
