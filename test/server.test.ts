import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import ts from 'typescript'
import { AgentStatePublisher, hookTurnSignal, oldestOwnerWaitMs, type AgentState } from '../lib/agent-state.ts'
import * as bootHello from '../lib/boot-hello.ts'
import { decideSafeMoment, parseAgentState, QUIET_WINDOW_MS } from '../lib/keepalive-plan.mjs'
import { buildChatPollRequest, EtagCache, isNotModified, NOT_MODIFIED } from '../lib/poll-core.ts'
import { MessageActivityTracker, UPDATE_STALE_WORK_MS } from '../lib/self-update.ts'
import { liveThreadWork } from '../lib/thread-lanes.ts'

// Loading the whole server starts a daemon. Run its actual poll, tracker and
// publisher snapshot with a local 304 response and an in-memory state file.
const server = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
function section(start: string, end = '\n}\n') {
  const from = server.indexOf(start)
  const to = server.indexOf(end, from)
  assert.ok(from >= 0 && to > from, start)
  return server.slice(from, to + end.length)
}
const source = [
  section('async function trackMessageOperation'),
  section('async function pollChat('),
  section('async function pollAllChats('),
  section('function streamSchedulerTick('),
  section('async function streamWsDownCatchup('),
  section("realtimeSocket.on('update_state',", '\n    }))'),
  section('const PROBE_REQUEST_PATH = probeRequestPath(', '\n    }\n'),
  section('function updateDrainSnapshot('),
  section('const agentStatePublisher = new AgentStatePublisher(', '\n})\n'),
].join('\n')
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
const boot = Date.UTC(2026, 0, 1)

function idleServer(t: TestContext, bgosGet: () => Promise<unknown> = async () => NOT_MODIFIED) {
  let now = boot
  t.mock.method(Date, 'now', () => now)
  let state: AgentState
  let reads = 0
  let probe!: () => void
  let beacon!: (payload: unknown) => void
  const checks: string[] = []
  const lanes = { reads: 0, jobs: 0 }
  const chat = 'quiet'
  const deps = {
    lockHeld: true, updateDrainMode: false,
    messageActivity: new MessageActivityTracker(), UPDATE_STALE_WORK_MS,
    AgentStatePublisher: class extends AgentStatePublisher {
      constructor(options: ConstructorParameters<typeof AgentStatePublisher>[0]) {
        super({ ...options, write: (_, next) => { state = next; return true } })
      }
    },
    pathJoin: () => '', pathDirname: () => '', CURSOR_FILE_PATH: '', AGENT_STATE_FILE_NAME: '',
    ASSISTANT_ID: 1, USER_ID: '', DAEMON_START_MS: boot, RUNNING_VERSION: null,
    agentClaudePid: () => null, agentStatePendingRestart: () => null,
    hookTurnLive: false, hookTurn: { carried: new Set() }, hookTurnSignal,
    lastHookEventAtMs: boot, hookEndedSessionId: null, liveSessionId: null,
    pendingInbounds: new Map(), pendingPermissions: new Map(), oldestOwnerWaitMs,
    liveThreadWork, laneWork: { activeWork: () => lanes.reads + lanes.jobs }, asideForks: { size: () => 0 },
    threadLanes: { runningCount: () => lanes.jobs }, groupLanes: { activeWork: () => 0 },
    lastInboundAtMs: null, agentTranscript: () => ({}),
    monitoredChatIds: [chat], chatPollsInFlight: new Map(), chatsPolledSinceBoot: new Set([chat]),
    pendingLoginMethodCard: () => null, hasPendingPostedButtonCard: () => false,
    humanMessageEdits: { isChatDeleted: () => false, oldestInChat: () => undefined },
    roomAgentSettler: { beginRead: () => null }, chatReadFloor: new Map(), socketEpoch: 0,
    chatLastSeen: new Map([[chat, 1]]), chatUnansweredButtons: new Map(),
    buildChatPollRequest, isNotModified, bgosGet, bgosEtagCache: new EtagCache(),
    noteChatReadAtEpoch: () => { reads++ },
    UPDATE_STREAM_ENABLED: true, streamReconcileNeeded: true, streamLastBeaconAtMs: 0,
    streamAuthority: null, streamFeatureDetected: true,
    streamConsumer: {
      checkDeadlines: async () => { checks.push('deadlines') },
      onBeacon: async () => { checks.push('beacon') },
    },
    discoverChats: async () => { checks.push('discovery') },
    runStreamCatchup: async (_consumer: unknown, reason: string) => { checks.push(reason) },
    whenArmed: (_event: string, fn: () => void) => fn,
    realtimeSocket: { on: (_event: string, fn: typeof beacon) => { beacon = fn } },
    ...bootHello, homedir: () => '/unused', existsSync: () => true, readFileSync: () => '', unlinkSync: () => {},
    setInterval: (fn: () => void) => { probe = fn; return { unref() {} } },
    channelNotify: async () => { checks.push('probe') }, log: () => {},
  }
  const run = new Function(...Object.keys(deps), js + `
    return { agentStatePublisher, pollAllChats, updateDrainSnapshot, streamSchedulerTick, streamWsDownCatchup, trackMessageOperation }
  `)
  const api = run(...Object.values(deps))
  return {
    poll: (): Promise<void> => api.pollAllChats(),
    draining: (): number => api.updateDrainSnapshot().activeOperations,
    reads: () => reads,
    checks, lanes, probe, beacon,
    carried: deps.hookTurn.carried, messages: deps.pendingInbounds,
    tick: () => api.streamSchedulerTick(now),
    catchup: (): Promise<void> => api.streamWsDownCatchup(),
    work: (run: () => Promise<void>): Promise<void> => api.trackMessageOperation(run),
    publish(elapsed: number) {
      now = boot + elapsed
      assert.equal(api.agentStatePublisher.tick(), 'written')
      return state
    },
  }
}

test('one quiet housekeeping tick leaves lastActivityAt alone during and after a chat poll', async (t) => {
  const h = idleServer(t)
  const before = h.publish(0)
  assert.equal(before.lastActivityAt, new Date(boot).toISOString())
  h.publish(5 * 60_000 - 1_000)
  const poll = h.poll()
  assert.equal(h.draining(), 1, 'a restart must still drain the read')
  const during = h.publish(5 * 60_000)
  await poll
  assert.equal(h.reads(), 1, 'the poll processed a 304')
  assert.equal(h.draining(), 0)
  const after = h.publish(5 * 60_000 + 1_000)
  assert.deepEqual([during.activeOperations, after.activeOperations], [1, 0])
  assert.deepEqual([during.lastActivityAt, after.lastActivityAt], [before.lastActivityAt, before.lastActivityAt])

  const state = parseAgentState(JSON.stringify(h.publish(QUIET_WINDOW_MS)))
  assert.ok(state)
  assert.deepEqual(decideSafeMoment({
    now: boot + QUIET_WINDOW_MS, running: true, stateFresh: true, state,
    activityMs: [state.lastActivityAtMs], descendants: [],
  }), { safe: true, reason: 'idle' })
})

test('stream checks, a heartbeat and a liveness probe drain without renewing activity', async (t) => {
  const h = idleServer(t)
  const before = h.publish(0)
  h.tick()
  h.beacon({ seq: 1, streamEpoch: 1 })
  h.probe()
  const pending = h.catchup()
  assert.deepEqual(h.checks, ['deadlines', 'discovery', 'beacon', 'probe', 'ws_down_poll'])
  assert.equal(h.draining(), 5)
  assert.equal(h.publish(1_000).lastActivityAt, before.lastActivityAt)
  await pending
  assert.equal(h.draining(), 0)
  assert.equal(h.publish(2_000).lastActivityAt, before.lastActivityAt)
})

test('work that ends inside a slow poll counts immediately, even if the poll then fails', async (t) => {
  const read = Promise.withResolvers<unknown>()
  const h = idleServer(t, () => read.promise)
  h.publish(0)
  const poll = h.poll()
  const work = h.work(async () => {})
  assert.equal(h.draining(), 2)
  assert.equal(h.publish(1_000).lastActivityAt, new Date(boot + 1_000).toISOString())
  await work
  assert.equal(h.draining(), 1)
  const done = h.publish(2_000)
  assert.equal(done.lastActivityAt, new Date(boot + 2_000).toISOString())
  read.reject(new Error('offline'))
  await poll
  assert.equal(h.draining(), 0)
  assert.equal(h.publish(3_000).lastActivityAt, done.lastActivityAt)
})

test('a short job between ticks still counts and a later poll cannot replace its timestamp', async (t) => {
  const h = idleServer(t)
  h.publish(0)
  h.publish(60_000)
  await h.work(async () => {})
  const poll = h.poll()
  const ended = new Date(boot + 60_000).toISOString()
  assert.equal(h.publish(61_000).lastActivityAt, ended)
  await poll
  assert.equal(h.publish(62_000).lastActivityAt, ended)
})

test('turns, inbound messages and thread jobs count even during a pending thread lookup', (t) => {
  const h = idleServer(t)
  const before = h.publish(0)
  h.lanes.reads++
  assert.equal(h.publish(1_000).lastActivityAt, before.lastActivityAt)
  h.carried.add('turn')
  assert.equal(h.publish(2_000).lastActivityAt, new Date(boot + 2_000).toISOString())
  h.carried.clear()
  h.publish(3_000)
  h.messages.set('quiet', { ts: Date.now() })
  assert.equal(h.publish(4_000).lastActivityAt, new Date(boot + 4_000).toISOString())
  h.messages.clear()
  h.publish(5_000)
  h.lanes.jobs++
  assert.equal(h.publish(6_000).lastActivityAt, new Date(boot + 6_000).toISOString())
  h.lanes.jobs--
  const done = h.publish(7_000)
  assert.equal(done.lastActivityAt, new Date(boot + 7_000).toISOString())
  h.lanes.reads--
  assert.equal(h.publish(8_000).lastActivityAt, done.lastActivityAt)
})
