/**
 * The REAL goal lane block of server.ts (from `const GOAL_FLOOR_MS` to
 * `function handleMissionEvent(`), run against a fake runtime and a fake
 * server. test/goal-loop.test.ts drives the lib's decisions through a model of
 * the wiring; this file runs the wiring itself, including the `goal_cleared`
 * effect applyGoalRecords emits before a replacing set, which the model leaves
 * out.
 *
 * The fake runtime takes each typed line in order: `/goal <words>` writes a set
 * sentinel and `/goal clear` a cleared sentinel, as real transcript lines read
 * through the real extractGoalRecords. The fake server answers the chat's
 * active mission read with 200 for zero or one open missions and 409
 * MISSION_TARGET_AMBIGUOUS (id and title only) for several. A derived create
 * abandons the sole open mission, opens beside several, and is refused at 5.
 *
 * What it holds:
 *   - a line this lane typed for a mission that has since closed never creates
 *     a mission, and never abandons the owner's live one (the replace while the
 *     old line is queued, the other mission arming first, a line that lands
 *     after the 4 minute confirmation gave up);
 *   - a pause that lands while a mission's goal is arming is kept: the paused
 *     mission is not handed the goal and gets no feed line, whether another
 *     mission armed meanwhile or the confirmation gave up first;
 *   - one open mission, the owner rewrites the Done when line: the turns
 *     already used are carried into the new goal (0.91.9 declares it);
 *   - after a line the runtime never answered and a re-arm, a Pause and
 *     Resume leave the resumed goal attached: its checks and its cap stop
 *     report reach the card, on every later Pause and Resume too.
 *
 * Red first: on 0.90.43 merged with main (0.91.7), eight tests were red: the
 * closed mission tests created a mission (the replace abandoned the owner's
 * mission B), the pause tests handed paused mission 11 the goal, two lines
 * with the same words created a mission, and a closed line's clear landed
 * after a newer line. Green there and kept as guards: the two real block
 * tests, the carried turn count, and the answered line after its mission
 * closed (it guards a person's own goal with the same words). The two Pause
 * and Resume tests after a dropped line were red on the first 0.91.9 head
 * (the resumed goal stayed unattached); the dropped line test with no pause
 * was green there and is kept as their control.
 *
 * Run with: node --import tsx --test test/goal-lane-server.test.ts
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import ts from 'typescript'

import * as goalWrites from '../lib/goal-writes.ts'
import { missionPlaceFields } from '../lib/mission-order.mjs'
import * as goalStatus from '../lib/goal-status.ts'
import * as goalCap from '../lib/goal-cap.ts'
import * as missions from '../lib/missions.ts'
import { askGate, type GateSubject, OWNER_STOP } from '../lib/session-gate.ts'

const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const START = 'const GOAL_FLOOR_MS = Date.now()'
const END = 'function handleMissionEvent('

function laneSlice(): string {
  const a = source.indexOf(START)
  const b = source.indexOf(END)
  assert.ok(a > 0 && b > a, 'server.ts still has the goal lane block between its two anchors')
  return source.slice(a, b)
}

const CHAT = '5150'
const WORDS: GateSubject = { asked: () => {} }
const SERVER_OPEN_CAP = 5
const CLOCK_START = Date.UTC(2026, 11, 2, 9, 0, 0)

type Snapshot = Record<string, any> & { id: number; title: string; status: string }

function snapshot(over: Partial<Snapshot> & { id: number; title: string }): Snapshot {
  return {
    status: 'active',
    miniGoals: [],
    doneWhen: null,
    keepWorking: true,
    turnCap: null,
    chatId: Number(CHAT),
    createdByAssistant: false,
    ...over,
  }
}

const A = () => snapshot({ id: 11, title: 'Ship the pricing page', doneWhen: 'Pricing page live on prod' })
const B = () => snapshot({ id: 12, title: 'Fix the login redirect', doneWhen: 'Login lands on home' })
const A_LINE = '/goal Pricing page live on prod'
const B_LINE = '/goal Login lands on home'

const settle = async (n = 8) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve))
}

/** The block, compiled once per world so every world starts from a fresh daemon. */
function compileLane(): (env: Record<string, unknown>) => any {
  const js = ts.transpileModule(laneSlice(), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  const tail = `
return {
  applyMissionFrameToGoalLane,
  pollGoalStatus,
  state: () => ({ goalArm, goalHeld, goalMissionId, goalPendingArm, goalTurnsBefore, goalTurnsUsed, goalTurnCap,
    goalKeepWorking, goalLane, goalTypedArms }),
}`
  return (env) => {
    const names = Object.keys(env)
    return new Function(...names, `${js}\n${tail}`)(...names.map((name) => env[name]))
  }
}

function makeWorld() {
  const world = {
    clock: CLOCK_START,
    missions: new Map<number, Snapshot>(),
    nextId: 900,
    creates: [] as string[],
    refusedCreates: 0,
    writes: [] as Array<{ path: string; body: any }>,
    typedLines: [] as string[],
    inbox: [] as Array<{ kind: 'set'; condition: string } | { kind: 'clear' }>,
    transcript: '',
    runtimeGoal: null as string | null,
    logs: [] as string[],
    notices: [] as string[],
    sleepers: [] as Array<() => void>,
    serverFrames: [] as Array<[string, number, boolean]>,
    /** What the private turn tracker was told of the goals read. */
    goalsRead: [] as string[],
    /** Set to a promise, the server answers a progress write only once it resolves. */
    held: undefined as Promise<void> | undefined,
    /** The runtime drops the next typed line: it is typed, but never read and never answered. */
    dropNext: false,
    /** A fresh session is starting: the gate lets only a Stop through. */
    starting: false,
    refused: [] as GateSubject[],
  }
  const response = (status: number, body: unknown) => ({
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  })
  const openOnServer = () => [...world.missions.values()].filter((m) => m.status === 'active' || m.status === 'paused')
  const activeAnswer = () => {
    const open = openOnServer()
    if (open.length > 1) {
      return response(409, {
        statusCode: 409,
        code: 'MISSION_TARGET_AMBIGUOUS',
        missions: open.map(({ id, title, ownerOrder, slot }) => ({ id, title, ownerOrder, slot })),
      })
    }
    return response(200, { mission: open[0] ?? null, missions: open })
  }
  const transcriptLine = (condition: string, sentinel: boolean, met: boolean, reason: string | null = null) => {
    world.clock += 1000
    world.transcript +=
      JSON.stringify({
        type: 'attachment',
        timestamp: new Date(world.clock).toISOString(),
        attachment: { type: 'goal_status', condition, sentinel, met, ...(reason === null ? {} : { reason }) },
      }) + '\n'
  }

  const env: Record<string, unknown> = {
    Date: { now: () => world.clock },
    GoalTail: class {
      read() {
        const chunk = world.transcript
        world.transcript = ''
        return chunk
      }
    },
    extractGoalRecords: goalStatus.extractGoalRecords,
    applyGoalRecords: goalStatus.applyGoalRecords,
    emptyGoalLane: goalStatus.emptyGoalLane,
    decideGoalStop: goalCap.decideGoalStop,
    goalCommandForMissionFrame: goalWrites.goalCommandForMissionFrame,
    goalConditionOfCreate: goalWrites.goalConditionOfCreate,
    goalMissionResolutionFor: goalWrites.goalMissionResolutionFor,
    missionPlaceFields,
    goalOpenMissionOf: goalWrites.goalOpenMissionOf,
    goalPendingStopFor: goalWrites.goalPendingStopFor,
    goalSentinelActionFor: goalWrites.goalSentinelActionFor,
    goalSentinelBindingFor: goalWrites.goalSentinelBindingFor,
    goalTypedArmsAfterArm: goalWrites.goalTypedArmsAfterArm,
    goalTypedArmsAfterFrame: goalWrites.goalTypedArmsAfterFrame,
    goalTypedArmsSettled: goalWrites.goalTypedArmsSettled,
    goalTypedLineFor: goalWrites.goalTypedLineFor,
    goalWriteFor: goalWrites.goalWriteFor,
    buildGoalMissionCreateBody: goalWrites.buildGoalMissionCreateBody,
    buildMissionActivePath: missions.buildMissionActivePath,
    buildMissionCreatePath: missions.buildMissionCreatePath,
    buildMissionProgressPath: missions.buildMissionProgressPath,
    buildMissionCompletePath: missions.buildMissionCompletePath,
    buildMissionFailPath: missions.buildMissionFailPath,
    sessionBinder: { provenTranscriptPath: () => '/nonexistent/transcript.jsonl' },
    privateTurns: {
      noteOwnGoal: () => false, noteOwnGoalClear: () => {},
      noteGoalRead: ({ kind, condition }: { kind: string; condition: string }) => { world.goalsRead.push(`${kind} ${condition}`) },
    },
    teachWindows: { closeAll: () => {} },
    modelEffortControl: { busy: false, whenIdle: async () => {} },
    steerGate: { pressDone: async () => {} },
    // A confirmation watcher parks here until a test lets its sleeps return.
    sleepMs: () => new Promise<void>((resolve) => world.sleepers.push(resolve)),
    // The gate, as server.ts asks it (test/session-gate.test.ts has the rule itself).
    OWNER_STOP,
    mayType: (whose: GateSubject) => {
      const may = askGate(whose, { starting: world.starting, settled: () => false }) === 'go'
      if (!may) world.refused.push(whose)
      return may
    },
    typeIntoSession: async (steps: Array<{ argv: string[] }>, whose: GateSubject) => {
      if (!(env.mayType as (whose: GateSubject) => boolean)(whose)) return false
      for (const { argv: [, kind, condition] } of steps) {
        world.typedLines.push(kind === 'SET' ? `/goal ${condition}` : '/goal clear')
        if (world.dropNext) world.dropNext = false
        else world.inbox.push(kind === 'SET' ? { kind: 'set', condition: condition! } : { kind: 'clear' })
      }
      return true
    },
    buildInjectionSteps: () => [{ argv: ['fake', 'CLEAR'], delayMsBefore: 0 }],
    buildGoalSetInjectionSteps: (_target: unknown, condition: string) => [
      { argv: ['fake', 'SET', condition], delayMsBefore: 0 },
    ],
    goalSetPrompts: (condition: string) => [`/goal ${condition}`],
    sendConnectionNotice: async (_chatId: string, text: string) => {
      world.notices.push(text)
    },
    log: (line: string) => {
      world.logs.push(line)
    },
    resolveMissionToolChat: () => ({ ok: true, chatId: CHAT }),
    ASSISTANT_ID: '7',
    API_BASE: 'https://api.test/api/v1',
    authHeaders: () => ({}),
    AUTH: {},
    HTTP_TIMEOUT_MS: 1000,
    bgosCall: async (call: { url: string }, consume: (r: unknown) => Promise<unknown>) => {
      if (call.url.includes('/missions/active')) return consume(activeAnswer())
      throw new Error(`unexpected call ${call.url}`)
    },
    bgosPost: async (path: string, body: any) => {
      if (/missions$/.test(path)) {
        const open = openOnServer()
        if (open.length >= SERVER_OPEN_CAP) {
          world.refusedCreates++
          throw new Error('POST 409: the chat already has 5 open missions')
        }
        const mission = snapshot({
          id: world.nextId++, title: body.title, doneWhen: body.doneWhen ?? null, keepWorking: false,
        })
        world.creates.push(mission.title)
        if (open.length === 1 && body.alongside !== true) {
          open[0]!.status = 'abandoned'
          world.serverFrames.push(['mission_abandoned', open[0]!.id, false])
        }
        world.missions.set(mission.id, mission)
        world.serverFrames.push(['mission_created', mission.id, true])
        return { mission: { ...mission } }
      }
      world.writes.push({ path: `POST ${path}`, body })
      return {}
    },
    bgosPatch: async (path: string, body: any) => {
      world.writes.push({ path: path.replace(/^integrations\/assistants\/7\//, ''), body })
      await world.held
      return {}
    },
    rememberMissionSelfWrite: () => {},
    noteMissionPendingSelfWrite: () => {},
    missionChatId: (m: Snapshot) => (m.chatId == null ? CHAT : String(m.chatId)),
    compactTarget: { session: 'fake' },
    goalInjectionsInFlight: 0,
  }
  const lane = compileLane()(env)

  const api = {
    world,
    lane,
    async createMission(rawArgs: Record<string, unknown>) {
      const start = source.indexOf("    case 'create_mission': {")
      const end = source.indexOf("    case 'tick_mini_goal': {", start)
      assert.ok(start >= 0 && end > start)
      const handler = `async function create(rawArgs) { switch ('create_mission') { ${source.slice(start, end)} } }`
      const js = ts.transpileModule(handler, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
      const bindings = {
        ...env,
        privateCall: { headers: {} },
        buildMissionCreateBody: missions.buildMissionCreateBody,
        formatMissionSummary: missions.formatMissionSummary,
        noteOwnMissionCreate: () => () => {},
      }
      const create = new Function(...Object.keys(bindings), `${js}\nreturn create`)(...Object.values(bindings))
      const result = await create(rawArgs)
      assert.ok(result && !result.isError, JSON.stringify(result))
    },
    state: () => lane.state(),
    add(mission: Snapshot) {
      world.missions.set(mission.id, mission)
      return mission
    },
    /** One mission frame, as handleMissionEvent hands it to the goal lane. */
    async frame(frame: string, id: number, selfAuthored = false) {
      const m = world.missions.get(id)!
      if (frame === 'mission_paused') m.status = 'paused'
      if (frame === 'mission_resumed') m.status = 'active'
      if (frame === 'mission_abandoned') m.status = 'abandoned'
      if (frame === 'mission_completed') m.status = 'completed'
      lane.applyMissionFrameToGoalLane(
        { frame, mission: { ...m, miniGoals: [...(m.miniGoals ?? [])] }, assistantId: '7', userId: 'u', chatId: CHAT },
        selfAuthored,
        false,
        WORDS,
      )
      await settle()
    },
    async flushServerFrames() {
      const queued = world.serverFrames.splice(0)
      for (const [frame, id, self] of queued) await api.frame(frame, id, self)
    },
    /** The runtime reads the next typed line and writes its sentinel; the lane polls. */
    async step(): Promise<boolean> {
      const line = world.inbox.shift()
      if (line === undefined) return false
      if (line.kind === 'set') {
        world.runtimeGoal = line.condition
        transcriptLine(line.condition, true, false)
      } else if (world.runtimeGoal !== null) {
        transcriptLine(world.runtimeGoal, true, true)
        world.runtimeGoal = null
      }
      await lane.pollGoalStatus()
      await settle()
      await api.flushServerFrames()
      return true
    },
    async drain() {
      let n = 0
      while (await api.step()) assert.ok(++n < 100, 'the runtime is not fed lines for ever')
    },
    /** A set sentinel this daemon did not type: a person's own /goal. */
    async foreignSet(condition: string) {
      world.inbox.push({ kind: 'set', condition })
      await api.step()
    },
    /** One not met check from the runtime's checker, for the goal it holds. */
    async check(reason: string) {
      assert.notEqual(world.runtimeGoal, null)
      transcriptLine(world.runtimeGoal!, false, false, reason)
      await lane.pollGoalStatus()
      await settle()
      await api.flushServerFrames()
    },
    /** The confirmation watchers give up: their sleeps return with the clock past the 4 minute deadline. */
    async confirmationsGiveUp() {
      world.clock += 5 * 60_000
      for (const wake of world.sleepers.splice(0)) wake()
      await settle(20)
    },
  }
  return api
}

const writesOn = (w: ReturnType<typeof makeWorld>, id: number) =>
  w.world.writes.filter((write) => write.path.includes(`missions/${id}/`))

test('409 resolves matching titles in owner order and still refuses an unrelated goal', async () => {
  const w = makeWorld()
  w.add(snapshot({ id: 11, title: 'Publish', slot: 1, ownerOrder: 3 }))
  w.add(snapshot({ id: 13, title: 'Prepare', slot: 3, ownerOrder: 1 }))
  w.add(snapshot({ id: 12, title: 'Publish', slot: 2, ownerOrder: 2 }))
  await w.foreignSet('Publish')
  assert.equal(w.state().goalMissionId, 12)
  await w.foreignSet('Review')
  assert.equal(w.state().goalMissionId, null)
  assert.deepEqual(w.world.creates, [])
})

for (const alongside of [false, true]) {
  test(`a second create_mission ${alongside ? 'with alongside keeps' : 'without alongside sets aside'} the first card`, async () => {
    const w = makeWorld()
    const mini_goals = [{ name: 'Draft', done_when: 'Draft exists' }, { name: 'Publish', done_when: 'Page is live' }]
    await w.createMission({ title: 'Newsletter', mini_goals })
    await w.createMission({ title: 'Website', mini_goals, ...(alongside ? { alongside: true } : {}) })
    assert.deepEqual([...w.world.missions.values()].map(({ title, status }) => [title, status]), [
      ['Newsletter', alongside ? 'active' : 'abandoned'],
      ['Website', 'active'],
    ])
  })
}

// ── The block runs, and the loop fix holds on the real wiring ────────────────

test('real block: two open Keep working missions type one goal and create nothing', async () => {
  const w = makeWorld()
  w.add(A())
  w.add(B())
  for (let round = 0; round < 4; round++) {
    await w.frame('mission_updated', 11)
    await w.step()
    await w.frame('mission_updated', 12)
    await w.step()
  }
  await w.drain()
  assert.deepEqual(w.world.creates, [])
  assert.deepEqual(w.world.typedLines, [A_LINE])
  assert.equal(w.state().goalMissionId, 11)
})

test('real block: one open mission arms, and its checks are written onto it', async () => {
  const w = makeWorld()
  w.add(snapshot({ id: 21, title: 'Ship it', doneWhen: 'Shipped', turnCap: 10 }))
  await w.frame('mission_created', 21)
  await w.drain()
  await w.check('not yet')
  assert.deepEqual(w.world.typedLines, ['/goal Shipped'])
  assert.equal(w.state().goalMissionId, 21)
  const progress = writesOn(w, 21)
  assert.equal(progress.length, 1)
  assert.equal(progress[0]!.body.runReport.turnsUsed, 1)
})

test('real block: the private turn tracker is told when a goal is read as set and as ended, with its words', async () => {
  const w = makeWorld()
  w.add(A())
  await w.frame('mission_created', 11)
  await w.drain()
  assert.deepEqual(w.world.goalsRead, ['goal_set Pricing page live on prod'])
  await w.frame('mission_paused', 11) // the owner's pause types /goal clear
  await w.drain()
  assert.deepEqual(w.world.goalsRead.slice(1), ['goal_cleared Pricing page live on prod'])
})

test('real block: while a write still waits for the server, the next poll reads the transcript and tells the tracker at once; the writes keep their order', async () => {
  const w = makeWorld()
  w.add(A())
  await w.frame('mission_created', 11)
  await w.drain()
  let answer!: () => void
  w.world.held = new Promise<void>((resolve) => { answer = resolve })
  const first = w.check('n1')
  await settle()
  assert.deepEqual(w.world.goalsRead.slice(1), ['goal_check Pricing page live on prod'])
  const second = w.check('n2')
  assert.deepEqual(w.world.goalsRead.slice(1), ['goal_check Pricing page live on prod', 'goal_check Pricing page live on prod'], 'read in the same step as the call')
  await second
  assert.equal(writesOn(w, 11).length, 1, 'its write waits behind the first')
  answer()
  await first
  await settle()
  const checks = writesOn(w, 11).filter((write) => write.body?.runReport)
  assert.deepEqual(checks.map((write) => write.body.runReport.turnsUsed), [1, 2])
  assert.equal(w.state().goalTurnsUsed, 2)
})

// ── F1: a line typed for a mission that has since closed ─────────────────────

test('one open mission: the owner replaces A with B while A\'s line is queued; nothing is created and B stays', async () => {
  const w = makeWorld()
  w.add(A())
  await w.frame('mission_created', 11) // A's line is typed; the turn is busy, so it queues
  // The owner starts B without alongside: the server abandons A, then creates B (mission.service.ts order).
  w.world.missions.get(11)!.status = 'abandoned'
  w.add(B())
  await w.frame('mission_abandoned', 11)
  await w.frame('mission_created', 12) // a stopped arm holds nothing: B's line is typed at once
  assert.deepEqual(w.world.typedLines, [A_LINE, B_LINE])
  await w.step() // A's line lands first
  assert.deepEqual(w.world.creates, [], 'the line typed for A creates no mission')
  // A frame for B between the two sentinels: B's line is still in flight, so nothing is typed again.
  await w.frame('mission_updated', 12)
  await w.drain() // then B's
  assert.deepEqual(w.world.creates, [])
  assert.equal(w.world.missions.get(12)!.status, 'active', 'the owner\'s new mission B is not set aside')
  assert.deepEqual(w.world.typedLines, [A_LINE, B_LINE], 'no clear (B\'s line replaces A\'s) and no second B line')
  assert.equal(w.state().goalMissionId, 12)
  assert.equal(w.world.runtimeGoal, 'Login lands on home')
})

test('two open missions: A is set aside mid arm and B arms before A\'s sentinel; nothing is created', async () => {
  const w = makeWorld()
  w.add(A())
  w.add(B())
  await w.frame('mission_updated', 11) // types A
  await w.frame('mission_abandoned', 11) // the owner sets A aside before its sentinel
  await w.frame('mission_updated', 12) // a stopped arm blocks nobody: types B
  await w.drain() // A's sentinel, then B's
  assert.deepEqual(w.world.creates, [])
  assert.deepEqual(w.world.typedLines, [A_LINE, B_LINE])
  assert.equal(w.state().goalMissionId, 12)
  assert.equal(w.world.missions.get(12)!.status, 'active')
})

test('one open mission: the confirmation gives up, the owner closes it, the line lands late; it is cleared, not a mission', async () => {
  const w = makeWorld()
  w.add(A())
  await w.frame('mission_updated', 11)
  await w.confirmationsGiveUp()
  assert.equal(w.state().goalPendingArm, null, 'the 4 minute confirmation released the record')
  await w.frame('mission_abandoned', 11)
  await w.drain() // the queued line lands now
  assert.deepEqual(w.world.creates, [], 'a line this daemon typed creates no mission')
  assert.deepEqual(w.world.typedLines, [A_LINE, '/goal clear'], 'nothing newer is in flight, so its goal is cleared')
  assert.equal(w.world.runtimeGoal, null)
  assert.equal(w.state().goalMissionId, null)
  // The closed line's own sentinel was its one answer: the same words typed later by a person are theirs, and a goal
  // a person types with no open mission gets its own mission, as it always has.
  await w.foreignSet('Pricing page live on prod')
  assert.deepEqual(w.world.creates, ['Pricing page live on prod'])
})

// ── F2: a pause that lands mid arm ───────────────────────────────────────────

test('two open missions: A is paused mid arm and B arms before A\'s sentinel; paused A gets no goal and no feed line', async () => {
  const w = makeWorld()
  w.add(A())
  w.add(B())
  await w.frame('mission_updated', 11) // types A
  await w.frame('mission_paused', 11) // the owner pauses A before its sentinel
  await w.frame('mission_updated', 12) // a stopped arm blocks nobody: types B
  await w.step() // A's line lands first
  assert.notEqual(w.state().goalMissionId, 11, 'the paused mission is not handed the goal')
  await w.drain()
  assert.deepEqual(w.world.creates, [])
  assert.deepEqual(writesOn(w, 11), [], 'nothing is written onto the paused mission\'s card')
  assert.deepEqual(w.world.typedLines, [A_LINE, B_LINE])
  assert.equal(w.state().goalMissionId, 12)
})

test('one open mission: A is paused mid arm and the confirmation gives up first; the late line is cleared, and Resume arms it again', async () => {
  const w = makeWorld()
  w.add(snapshot({ id: 11, title: 'Ship the pricing page', doneWhen: 'Pricing page live on prod', turnCap: 10 }))
  await w.frame('mission_updated', 11) // types A
  await w.frame('mission_paused', 11) // the owner pauses A before its sentinel
  await w.confirmationsGiveUp()
  assert.equal(w.state().goalPendingArm, null)
  await w.drain() // the line lands late
  assert.equal(w.state().goalMissionId, null, 'the paused mission is not handed the goal')
  assert.deepEqual(w.world.typedLines, [A_LINE, '/goal clear'])
  assert.equal(w.world.runtimeGoal, null)
  assert.deepEqual(writesOn(w, 11), [])
  // The pause remembered the goal: Resume puts the same one back, with its cap.
  await w.frame('mission_resumed', 11)
  await w.drain()
  assert.deepEqual(w.world.typedLines, [A_LINE, '/goal clear', A_LINE])
  assert.equal(w.state().goalMissionId, 11)
  assert.equal(w.state().goalTurnCap, 10)
  await w.check('not yet')
  assert.equal(writesOn(w, 11).length, 1)
})

// ── Each typed line is its own entry, answered once ──────────────────────────

test('a line already answered withholds nothing after its mission closes: a person\'s own goal with the same words survives', async () => {
  const w = makeWorld()
  w.add(A())
  await w.frame('mission_updated', 11)
  await w.drain() // answered: the goal is A's
  assert.equal(w.state().goalMissionId, 11)
  await w.frame('mission_abandoned', 11) // the owner sets A aside: its goal is cleared and forgotten
  await w.drain()
  assert.deepEqual(w.world.typedLines, [A_LINE, '/goal clear'])
  // A person types the same words in their own terminal, with no open mission: their goal, their own mission.
  await w.foreignSet('Pricing page live on prod')
  assert.deepEqual(w.world.typedLines, [A_LINE, '/goal clear'], 'no clear is typed over the person\'s goal')
  assert.equal(w.world.runtimeGoal, 'Pricing page live on prod')
  assert.deepEqual(w.world.creates, ['Pricing page live on prod'])
})

test('two lines with the same words, then the mission closes: neither reaches a create', async () => {
  const w = makeWorld()
  w.add(A())
  await w.frame('mission_updated', 11) // line 1 queues behind a busy turn
  await w.confirmationsGiveUp() // its record is released while it is still queued
  await w.frame('mission_updated', 11) // A's next frame types line 2, the same words
  assert.deepEqual(w.world.typedLines, [A_LINE, A_LINE])
  await w.frame('mission_abandoned', 11) // the owner sets A aside before either lands
  await w.drain()
  assert.deepEqual(w.world.creates, [], 'the second line found no entry and created a mission')
  assert.equal(w.world.runtimeGoal, null)
  assert.equal(w.state().goalMissionId, null)
  assert.deepEqual(writesOn(w, 11), [])
})

test('a closed line whose newer line lost its pending record does not clear that newer line', async () => {
  const w = makeWorld()
  w.add(A())
  await w.frame('mission_created', 11) // A's line queues
  w.world.missions.get(11)!.status = 'abandoned'
  w.add(B())
  await w.frame('mission_abandoned', 11)
  await w.frame('mission_created', 12) // B's line is typed behind it
  await w.confirmationsGiveUp() // B's 4 minute confirmation gives up while both lines are queued
  assert.equal(w.state().goalPendingArm, null)
  await w.drain()
  assert.deepEqual(w.world.typedLines, [A_LINE, B_LINE], 'no clear lands after B\'s line')
  assert.equal(w.world.runtimeGoal, 'Login lands on home')
  assert.equal(w.state().goalMissionId, 12)
  assert.deepEqual(w.world.creates, [])
})

test('one open mission: a pause AFTER the confirmation gave up is kept too', async () => {
  const w = makeWorld()
  w.add(A())
  await w.frame('mission_updated', 11)
  await w.confirmationsGiveUp() // no pending record any more
  await w.frame('mission_paused', 11) // the owner pauses A; its line is still queued
  await w.drain()
  assert.equal(w.state().goalMissionId, null, 'the paused mission is not handed the goal')
  assert.deepEqual(w.world.typedLines, [A_LINE, '/goal clear'])
  assert.equal(w.world.runtimeGoal, null)
  assert.deepEqual(writesOn(w, 11), [])
  await w.frame('mission_resumed', 11)
  await w.drain()
  assert.equal(w.state().goalMissionId, 11, 'Resume arms it again')
  assert.equal(w.world.runtimeGoal, 'Pricing page live on prod')
})

// ── R1: a line the runtime never answered, then Pause and Resume ─────────────

/**
 * One open mission with a cap of 3. The runtime drops line 1, the
 * confirmation gives up, and the next frame types line 2 with the same words.
 * Line 2's sentinel is taken by line 1 (the oldest line in the air with those
 * words), so line 2 stays in the air with no answer to come.
 */
async function armAfterADroppedLine() {
  const w = makeWorld()
  w.add(snapshot({ id: 11, title: 'Ship the pricing page', doneWhen: 'Pricing page live on prod', turnCap: 3 }))
  w.world.dropNext = true
  await w.frame('mission_updated', 11) // line 1, never answered
  await w.confirmationsGiveUp()
  await w.frame('mission_updated', 11) // line 2, the same words
  await w.drain()
  assert.deepEqual(w.world.typedLines, [A_LINE, A_LINE])
  assert.equal(w.state().goalMissionId, 11, 'the re-arm attaches the goal')
  return w
}

const checksAndStopOn = (w: ReturnType<typeof makeWorld>, id: number) =>
  writesOn(w, id).map((write) => (write.body?.runReport ? `check ${write.body.runReport.turnsUsed}` : write.path))

test('one open mission, a dropped line and a re-arm, no pause: the checks and the cap stop are written onto it', async () => {
  const w = await armAfterADroppedLine()
  for (let i = 1; i <= 3; i++) await w.check(`n${i}`)
  assert.equal(w.state().goalMissionId, 11)
  const written = checksAndStopOn(w, 11)
  assert.deepEqual(written.slice(0, 3), ['check 1', 'check 2', 'check 3'])
  assert.ok(written.some((path) => path.endsWith('missions/11/stopped')), 'the cap stop report reaches the card')
})

test('one open mission, a dropped line and a re-arm, then Pause and Resume: the resumed goal is attached and its checks and cap stop reach the card', async () => {
  const w = await armAfterADroppedLine()
  await w.frame('mission_paused', 11)
  await w.drain()
  assert.equal(w.state().goalMissionId, null)
  assert.equal(w.world.runtimeGoal, null)
  await w.frame('mission_resumed', 11) // line 3
  await w.drain()
  await w.confirmationsGiveUp()
  assert.deepEqual(w.world.typedLines, [A_LINE, A_LINE, '/goal clear', A_LINE])
  assert.equal(w.world.runtimeGoal, 'Pricing page live on prod')
  assert.equal(w.state().goalMissionId, 11, 'the resumed goal is attached to its mission')
  const mark = writesOn(w, 11).length
  for (let i = 1; i <= 3; i++) await w.check(`n${i}`)
  const written = checksAndStopOn(w, 11).slice(mark)
  assert.deepEqual(written.slice(0, 3), ['check 1', 'check 2', 'check 3'], 'the resumed goal\'s checks are written onto it')
  assert.ok(written.some((path) => path.endsWith('missions/11/stopped')), 'the cap stop report reaches the card')
})

test('one open mission, a dropped line and a re-arm: a second Pause and Resume attaches the goal again', async () => {
  const w = await armAfterADroppedLine()
  for (let round = 0; round < 2; round++) {
    await w.frame('mission_paused', 11)
    await w.drain()
    await w.frame('mission_resumed', 11)
    await w.drain()
    await w.confirmationsGiveUp()
    assert.equal(w.state().goalMissionId, 11, `Resume ${round + 1} attaches the goal`)
  }
  const mark = writesOn(w, 11).length
  await w.check('n1')
  assert.deepEqual(checksAndStopOn(w, 11).slice(mark), ['check 1'])
  assert.deepEqual(w.world.creates, [])
})

// ── F3: one open mission, the owner rewrites the Done when line ──────────────

test('one open mission: a rewritten Done when line carries the turns already used into the new goal (declared in 0.91.9)', async () => {
  const w = makeWorld()
  const mission = w.add(snapshot({ id: 21, title: 'Ship it', doneWhen: 'Shipped', turnCap: 10 }))
  await w.frame('mission_created', 21)
  await w.drain()
  await w.check('n1')
  await w.check('n2')
  mission.doneWhen = 'Shipped and announced'
  await w.frame('mission_updated', 21)
  await w.drain()
  await w.check('n3')
  assert.deepEqual(w.world.typedLines, ['/goal Shipped', '/goal Shipped and announced'])
  assert.deepEqual(w.world.creates, [])
  const s = w.state()
  assert.equal(s.goalMissionId, 21)
  assert.equal(s.goalTurnsBefore, 2, 'the two checks of the old words are carried')
  assert.equal(s.goalTurnsUsed, 3)
  assert.equal(s.goalTurnCap, 10)
  const checks = writesOn(w, 21).filter((write) => write.body?.runReport)
  assert.deepEqual(checks.map((write) => write.body.runReport.turnsUsed), [1, 2, 3], 'the cap counts on, not from zero')
})

// ── while a fresh session starts (rvplugincmds6, finding 2) ─────────────────

test('a goal the owner arms while a fresh session starts is not typed, and leaves nothing behind that keeps it from being armed later', async () => {
  const w = makeWorld()
  w.add(A())
  const before = w.state()
  w.world.starting = true
  await w.frame('mission_created', 11)
  assert.deepEqual(w.world.typedLines, [])
  assert.deepEqual(w.world.refused, [WORDS], 'whoever armed it is answered once')
  assert.deepEqual(w.state(), before)
  // The /new was called off, and the owner sends it again.
  w.world.starting = false
  await w.frame('mission_updated', 11)
  await w.drain()
  assert.deepEqual(w.world.typedLines, [A_LINE])
  assert.equal(w.state().goalMissionId, 11)
})

test('a Pause while a fresh session starts still clears the goal of the session that runs', async () => {
  const w = makeWorld()
  w.add(A())
  await w.frame('mission_created', 11)
  await w.drain()
  w.world.starting = true
  await w.frame('mission_paused', 11)
  assert.deepEqual(w.world.typedLines, [A_LINE, '/goal clear'])
  await w.frame('mission_resumed', 11)
  assert.deepEqual(w.world.typedLines, [A_LINE, '/goal clear'], 'a Resume asks for more work, so it is not typed')
  assert.deepEqual(w.world.refused, [WORDS])
})
