import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import ts from 'typescript'
import { AgentStatePublisher, hookTurnSignal, oldestOwnerWaitMs, type AgentState } from '../lib/agent-state.ts'
import { decideSafeMoment, parseAgentState, QUIET_WINDOW_MS } from '../lib/keepalive-plan.mjs'
import { buildChatPollRequest, isNotModified, NOT_MODIFIED } from '../lib/poll-core.ts'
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
  section('function updateDrainSnapshot('),
  section('const agentStatePublisher = new AgentStatePublisher(', '\n})\n'),
].join('\n')
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
const boot = Date.UTC(2026, 0, 1)

function idleServer(t: TestContext) {
  let now = boot
  t.mock.method(Date, 'now', () => now)
  let state: AgentState
  let reads = 0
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
    liveThreadWork, laneWork: { activeWork: () => 0 }, asideForks: { size: () => 0 },
    threadLanes: { runningCount: () => 0 }, groupLanes: { activeWork: () => 0 },
    lastInboundAtMs: null, agentTranscript: () => ({}),
    monitoredChatIds: [chat], chatPollsInFlight: new Map(), chatsPolledSinceBoot: new Set([chat]),
    pendingLoginMethodCard: () => null, hasPendingPostedButtonCard: () => false,
    humanMessageEdits: { isChatDeleted: () => false, oldestInChat: () => undefined },
    roomAgentSettler: { beginRead: () => null }, chatReadFloor: new Map(), socketEpoch: 0,
    chatLastSeen: new Map([[chat, 1]]), chatUnansweredButtons: new Map(),
    buildChatPollRequest, isNotModified, bgosGet: async () => NOT_MODIFIED,
    noteChatReadAtEpoch: () => { reads++ },
  }
  const run = new Function(...Object.keys(deps), js + '\nreturn { agentStatePublisher, pollAllChats, updateDrainSnapshot }')
  const api = run(...Object.values(deps))
  return {
    poll: (): Promise<void> => api.pollAllChats(),
    draining: (): number => api.updateDrainSnapshot().activeOperations,
    reads: () => reads,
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
  assert.deepEqual([during.lastActivityAt, after.lastActivityAt], [before.lastActivityAt, before.lastActivityAt])

  const state = parseAgentState(JSON.stringify(h.publish(QUIET_WINDOW_MS)))
  assert.ok(state)
  assert.deepEqual(decideSafeMoment({
    now: boot + QUIET_WINDOW_MS, running: true, stateFresh: true, state,
    activityMs: [state.lastActivityAtMs], descendants: [],
  }), { safe: true, reason: 'idle' })
})
