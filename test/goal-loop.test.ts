/**
 * Two open missions in one chat must not make the goal lane open copies of
 * them in a loop (1 Dec 2026).
 *
 * WHAT HAPPENED. A chat held two open missions, the second made with
 * `alongside: true` (the server allows up to 5 per chat), both with Keep
 * working on. From then on the session received "Goal set: <title>" for one
 * mission, then the other, and every one of those created ANOTHER open
 * mission with the same title and no goals, until the server's cap of 5 open
 * missions refused more. Setting the copies aside freed slots, and the loop
 * filled them again at once.
 *
 * THE PATH. A mission frame reaches applyMissionFrameToGoalLane, whose
 * judgement is goalCommandForMissionFrame: a Keep working mission the lane is
 * not holding a goal for is ARMED, so the frames of two Keep working missions
 * armed one, then the other, each typing `/goal <condition>` over the last
 * (the flip). The runtime answers each line with a set sentinel, and
 * attachGoalToMission binds the sentinel to the arm record only when the
 * conditions match. A sentinel for the mission that was just superseded
 * matched nothing, so resolveGoalMission asked the server for the chat's
 * active mission, which with several open missions answers 409
 * (MISSION_TARGET_AMBIGUOUS). The read threw, the catch fell through, and the
 * lane CREATED a derived mission titled with the condition, which the server
 * opened beside the others. The next sentinel found the arm record already
 * dropped and created another.
 *
 * This file drives the lane's own decisions (lib/goal-writes.ts, which
 * server.ts wires one to one; test/mission-ws-wiring.test.ts pins that
 * wiring) through a model of the daemon's state and of the server, and
 * asserts what the session and the server see.
 *
 * Red first: on the code before this fix, the six tests about two open
 * missions failed (the first created 'Ship the pricing page', 'Fix the login
 * redirect', 'Ship the pricing page' until the cap of five refused more) and
 * the three ONE open mission tests passed.
 *
 * Mutations these tests are proven against:
 *   - let a frame arm while another open mission holds the goal
 *       -> the never flips, frame order and held mission closes tests red
 *   - drop the typed arm binding            -> the late sentinel test red
 *   - create on an ambiguous read           -> the none of them names it test red
 *   - drop the 409 title match              -> the restart test red
 *   - drop the open mission registry match  -> the restart test red
 *   - let a closed occupant block           -> the agent completing it itself
 *                                              test red
 */

import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import type { MissionFrame } from '../lib/mission-events.ts'
import type { MissionSnapshot } from '../lib/missions.ts'
import {
  goalCommandForMissionFrame,
  goalConditionFor,
  goalMissionResolutionFor,
  goalOpenMissionOf,
  goalSentinelActionFor,
  goalSentinelBindingFor,
  goalTypedArmsAfterArm,
  goalTypedArmsAfterFrame,
  goalTypedArmsSettled,
  goalTypedLineFor,
  type GoalActiveRead,
  type GoalOpenMission,
  type GoalPendingArm,
  type GoalTypedArm,
} from '../lib/goal-writes.ts'

const CHAT = '5150'
const SERVER_OPEN_CAP = 5

const snapshot = (over: Partial<MissionSnapshot> & { id: number; title: string }): MissionSnapshot => ({
  status: 'active',
  miniGoals: [],
  doneWhen: null,
  keepWorking: true,
  turnCap: null,
  chatId: Number(CHAT),
  ...over,
})

/**
 * The daemon's goal lane state, as server.ts holds it, and the server's
 * missions for the chat. Every decision is the lib's; this is the wiring
 * server.ts does, written once more so a test can watch it.
 */
class LaneModel {
  // The server.
  missions = new Map<number, MissionSnapshot>()
  private nextId = 900
  creates: string[] = []
  refusedCreates = 0

  // The runtime: the condition it holds, and the lines typed into its composer.
  runtimeGoal: string | null = null
  typedLines: string[] = []
  private sentinels: string[] = []

  // The daemon.
  goalArm: (GoalTypedArm & { live?: never }) | null = null
  goalHeld: { missionId: number; condition: string } | null = null
  goalMissionId: number | null = null
  goalPendingArm: GoalPendingArm | null = null
  typedArms: GoalTypedArm[] = []
  openMissions = new Map<number, GoalOpenMission>()

  constructor(...open: MissionSnapshot[]) {
    for (const m of open) this.missions.set(m.id, m)
  }

  openOnServer(): MissionSnapshot[] {
    return [...this.missions.values()].filter((m) => m.status === 'active' || m.status === 'paused')
  }

  private armRecord() {
    if (this.goalArm === null) return null
    return {
      missionId: this.goalArm.missionId,
      condition: this.goalArm.condition,
      turnCap: this.goalArm.turnCap,
      turns: this.goalArm.turnsBefore,
      live: this.runtimeGoal === this.goalArm.condition,
    }
  }

  private reportRecord() {
    if (this.goalHeld === null) return null
    return {
      missionId: this.goalHeld.missionId,
      condition: this.goalHeld.condition,
      turnCap: null,
      turns: 0,
      live: this.runtimeGoal === this.goalHeld.condition,
    }
  }

  /** One mission frame, as handleMissionEvent hands it to the goal lane. */
  frame(frame: MissionFrame, missionId: number, selfAuthored = false): void {
    const mission = this.missions.get(missionId)!
    const open = goalOpenMissionOf(mission, CHAT)
    if (open === null) {
      this.openMissions.delete(mission.id)
    } else {
      this.openMissions.set(mission.id, open)
    }
    this.typedArms = goalTypedArmsAfterFrame(this.typedArms, { frame, mission, selfAuthored })
    const command = goalCommandForMissionFrame({
      frame,
      mission,
      selfAuthored,
      armed: this.armRecord(),
      reporting: this.reportRecord(),
      pending: this.goalPendingArm,
      stillOpen: (id: number) => this.openMissions.has(id),
    })
    if (command.kind === 'none') return
    if (command.kind === 'clear') {
      this.typedLines.push('/goal clear')
      this.runtimeGoal = null
      this.goalMissionId = null
      if (command.forget) {
        this.goalArm = null
        this.goalHeld = null
      }
      return
    }
    // armNativeGoal.
    if (this.goalPendingArm !== null && this.goalPendingArm.missionId === command.missionId) return
    const arm: GoalTypedArm = {
      missionId: command.missionId,
      condition: command.condition,
      turnCap: command.turnCap,
      keepWorking: mission.keepWorking === true,
      turnsBefore: command.turnsBefore,
    }
    this.goalPendingArm = { missionId: arm.missionId, condition: arm.condition }
    this.goalArm = arm
    this.goalHeld = { missionId: arm.missionId, condition: arm.condition }
    this.typedArms = goalTypedArmsAfterArm(this.typedArms, { ...arm }, 8)
    this.typedLines.push(`/goal ${arm.condition}`)
    this.sentinels.push(arm.condition)
  }

  /** The runtime reads the next typed line and writes `Goal set: <condition>`. */
  sentinel(): void {
    const condition = this.sentinels.shift()
    assert.ok(condition !== undefined, 'no goal line is waiting for its sentinel')
    this.runtimeGoal = condition
    this.attach(condition)
  }

  /** A set sentinel the daemon did not type (a replay after a restart, or a person). */
  foreignSentinel(condition: string): void {
    this.runtimeGoal = condition
    this.attach(condition)
  }

  drainSentinels(): void {
    while (this.sentinels.length > 0) this.sentinel()
  }

  /** attachGoalToMission, then resolveGoalMission. */
  private attach(condition: string): void {
    const pending = this.goalPendingArm
    this.goalPendingArm = null
    const action = goalSentinelActionFor({ condition, pending })
    if (action.kind === 'stop') {
      this.goalMissionId = null
      this.typedArms = goalTypedArmsSettled(
        this.typedArms,
        goalTypedLineFor(this.typedArms, condition, pending === null ? null : pending.missionId),
        'used',
      )
      return
    }
    const binding = goalSentinelBindingFor({
      condition,
      chatId: CHAT,
      armed: this.goalArm,
      typed: this.typedArms,
      open: [...this.openMissions.values()],
    })
    this.typedArms = goalTypedArmsSettled(
      this.typedArms,
      binding.kind === 'armed' || binding.kind === 'typed' || binding.kind === 'withheld' ? binding.line : null,
      binding.kind === 'withheld' ? 'used' : 'answered',
    )
    if (binding.kind === 'withheld') {
      // A line typed for a mission that closed (or was stopped while in the air): no mission, and a clear unless
      // a newer line is on its way. test/goal-lane-server.test.ts runs the real wiring of this.
      this.goalMissionId = null
      if (binding.newer) {
        this.goalPendingArm = pending
      } else {
        this.typedLines.push('/goal clear')
        this.runtimeGoal = null
      }
      return
    }
    if (binding.kind === 'armed') {
      this.goalMissionId = this.goalArm!.missionId
      this.goalHeld = { missionId: this.goalArm!.missionId, condition }
      return
    }
    if (binding.kind === 'typed') {
      this.goalArm = binding.arm
      this.goalMissionId = binding.arm.missionId
      this.goalHeld = { missionId: binding.arm.missionId, condition }
      return
    }
    if (binding.kind === 'open') {
      this.goalArm = null
      this.goalMissionId = binding.missionId
      this.goalHeld = { missionId: binding.missionId, condition }
      return
    }
    this.goalArm = null
    const resolution = goalMissionResolutionFor({ condition }, this.activeRead())
    if (resolution.kind === 'adopt') {
      this.goalMissionId = resolution.missionId
    } else if (resolution.kind === 'create') {
      this.goalMissionId = this.create(condition)
    } else {
      this.goalMissionId = null
    }
    this.goalHeld = this.goalMissionId === null ? null : { missionId: this.goalMissionId, condition }
  }

  /** GET .../missions/active?chatId= for a pairing caller (capability canon). */
  private activeRead(): GoalActiveRead {
    const open = this.openOnServer()
    if (open.length > 1) {
      return { kind: 'ambiguous', choices: open.map((m) => ({ id: m.id, title: m.title })) }
    }
    return { kind: 'missions', missions: open }
  }

  /** POST .../missions with the derived body: beside the others when several are open. */
  private create(condition: string): number | null {
    const open = this.openOnServer()
    if (open.length >= SERVER_OPEN_CAP) {
      this.refusedCreates += 1
      return null
    }
    if (open.length === 1) {
      // A create replaces the sole open mission (capability canon); the
      // backend emits its abandon before the create.
      const replaced = open[0]!
      this.missions.set(replaced.id, { ...replaced, status: 'abandoned' })
      this.frame('mission_abandoned', replaced.id)
    }
    const id = this.nextId++
    this.missions.set(id, snapshot({ id, title: condition, doneWhen: condition, keepWorking: false }))
    this.creates.push(condition)
    this.frame('mission_created', id, true)
    return id
  }
}

const A = snapshot({ id: 101, title: 'Ship the pricing page' })
const B = snapshot({ id: 102, title: 'Fix the login redirect' })

test('two open Keep working missions: the session goal never flips and no copy is ever created', () => {
  const lane = new LaneModel(A, B)
  // Forty rounds of what the server sends: each mission's progress writes and
  // Keep working turns emit mission_updated, and they interleave with the
  // runtime answering the lines already typed.
  for (let round = 0; round < 40; round++) {
    lane.frame('mission_updated', A.id)
    lane.frame('mission_updated', B.id)
    lane.drainSentinels()
  }
  assert.deepEqual(lane.creates, [], 'the goal lane created a mission for a goal it typed itself')
  assert.equal(lane.refusedCreates, 0)
  assert.equal(lane.openOnServer().length, 2)
  // One session holds one goal: the first mission to arm keeps it, and the
  // other is left to its own wakes.
  assert.deepEqual(lane.typedLines, [`/goal ${goalConditionFor(A)}`])
  assert.equal(lane.goalMissionId, A.id)
  assert.equal(lane.runtimeGoal, goalConditionFor(A))
})

test('the order of the frames picks the mission, and it then holds without flipping', () => {
  const lane = new LaneModel(A, B)
  lane.frame('mission_updated', B.id)
  lane.frame('mission_updated', A.id)
  lane.sentinel()
  for (let round = 0; round < 10; round++) {
    lane.frame('mission_updated', A.id)
    lane.frame('mission_updated', B.id)
    lane.drainSentinels()
  }
  assert.deepEqual(lane.typedLines, [`/goal ${goalConditionFor(B)}`])
  assert.equal(lane.goalMissionId, B.id)
  assert.deepEqual(lane.creates, [])
})

test('when the held mission closes, the next Keep working mission arms on its own frame', () => {
  const lane = new LaneModel(A, B)
  lane.frame('mission_updated', A.id)
  lane.sentinel()
  lane.frame('mission_updated', B.id)
  assert.deepEqual(lane.typedLines, [`/goal ${goalConditionFor(A)}`])
  // The owner sets A aside: its goal is cleared and forgotten.
  lane.missions.set(A.id, { ...A, status: 'abandoned' })
  lane.frame('mission_abandoned', A.id)
  // B's next frame (its Keep working wake moved it) takes the free goal.
  lane.frame('mission_updated', B.id)
  lane.sentinel()
  assert.deepEqual(lane.typedLines, [
    `/goal ${goalConditionFor(A)}`,
    '/goal clear',
    `/goal ${goalConditionFor(B)}`,
  ])
  assert.equal(lane.goalMissionId, B.id)
  assert.deepEqual(lane.creates, [])
})

test('a sentinel for an arm this lane typed binds to that mission even after a newer arm, and never creates', () => {
  // A goal set by the sync itself never creates a mission. The newer arm here
  // is a Resume of a paused mission, the one way a second mission may still
  // arm while the first's line is waiting for its sentinel.
  const lane = new LaneModel(A, B)
  lane.frame('mission_updated', A.id)
  // Before A's sentinel, a newer arm is typed for B (the owner paused A's
  // switch off and B was resumed; modelled directly on the records).
  const bArm: GoalTypedArm = {
    missionId: B.id, condition: goalConditionFor(B)!, turnCap: null, keepWorking: true, turnsBefore: 0,
  }
  lane.typedArms.push(bArm)
  lane.goalArm = bArm
  lane.goalPendingArm = { missionId: B.id, condition: bArm.condition }
  lane.sentinel() // A's line answers first.
  assert.equal(lane.goalMissionId, A.id)
  assert.deepEqual(lane.creates, [])
  // Bound by the arm it was typed with, so its Keep working switch and its cap
  // come back with it (the stall stop and the turn cap read them), not merely
  // the mission an open title happens to name.
  assert.equal(lane.goalArm?.missionId, A.id)
  assert.equal(lane.goalArm?.keepWorking, true)
})

test('a sentinel replayed after a restart binds to the open mission whose title it is, never a copy', () => {
  // A restarted daemon drops every record older than its own start
  // (GOAL_FLOOR_MS), so this is a line the old daemon typed that lands after
  // the restart: a `Goal set` it did not type in this process, with no arm record.
  const lane = new LaneModel(A, B)
  lane.frame('mission_updated', A.id) // seen, and armed
  lane.drainSentinels()
  const restarted = new LaneModel(A, B)
  restarted.foreignSentinel(goalConditionFor(B)!)
  assert.deepEqual(restarted.creates, [])
  assert.equal(restarted.goalMissionId, B.id, 'the 409 choices name B by its title')
  // And with the frames seen, the open mission answers before the server is
  // asked: here by its Done when line, which the 409's id and title choices
  // cannot name.
  const D = snapshot({ id: 105, title: 'Tidy the backlog', doneWhen: 'every backlog row has an owner' })
  const seen = new LaneModel(A, D)
  seen.openMissions.set(D.id, goalOpenMissionOf(D, CHAT)!)
  seen.foreignSentinel('every backlog row has an owner')
  assert.equal(seen.goalMissionId, D.id)
  assert.deepEqual(seen.creates, [])
})

test('several open missions and a goal none of them names: no mission is created beside them', () => {
  const lane = new LaneModel(A, B)
  lane.foreignSentinel('the docs build is green')
  assert.deepEqual(lane.creates, [])
  assert.equal(lane.goalMissionId, null)
})

test('ONE open mission behaves exactly as before: arm, hold, replace, and a typed goal gets its derived mission', () => {
  const lane = new LaneModel(A)
  lane.frame('mission_updated', A.id)
  lane.sentinel()
  lane.frame('mission_updated', A.id)
  assert.deepEqual(lane.typedLines, [`/goal ${goalConditionFor(A)}`])
  assert.equal(lane.goalMissionId, A.id)
  // A person types a goal of their own: it gets a derived mission, which
  // replaces the sole open one, as it always has.
  lane.foreignSentinel('the release notes are written')
  assert.deepEqual(lane.creates, ['the release notes are written'])
  assert.equal(lane.missions.get(A.id)!.status, 'abandoned')
  assert.equal(lane.openOnServer().length, 1)
})

test('ONE open mission: the agent completing it itself and starting another arms the new one at once', () => {
  // The completion is the agent's own write, so the lane types no clear and
  // the runtime still holds the old condition. The old mission is closed, so
  // it holds nothing the new one has to wait for.
  const lane = new LaneModel(A)
  lane.frame('mission_updated', A.id)
  lane.sentinel()
  lane.missions.set(A.id, { ...A, status: 'completed' })
  lane.frame('mission_completed', A.id, true)
  const C = snapshot({ id: 103, title: 'Write the launch email' })
  lane.missions.set(C.id, C)
  lane.frame('mission_created', C.id)
  lane.sentinel()
  assert.deepEqual(lane.typedLines, [`/goal ${goalConditionFor(A)}`, `/goal ${goalConditionFor(C)}`])
  assert.equal(lane.goalMissionId, C.id)
})

// ── The wiring in server.ts is the model above ───────────────────────────────

const server = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

/** One top level function of server.ts, from its declaration to its closing brace at column 0. */
function fnBody(name: string): string {
  const start = server.search(new RegExp(`\\n(?:async )?function ${name}\\(`))
  assert.ok(start >= 0, `server.ts has no function ${name}`)
  const end = server.indexOf('\n}\n', start)
  assert.ok(end > start)
  return server.slice(start, end)
}

test('the frame reader notes open missions and lets only an open mission hold the goal', () => {
  const body = fnBody('applyMissionFrameToGoalLane')
  const noted = body.indexOf('noteGoalOpenMission(event)')
  const decided = body.indexOf('goalCommandForMissionFrame(')
  assert.ok(noted > 0 && decided > noted, 'the registry is updated BEFORE the frame is judged')
  assert.match(body, /stillOpen: \(missionId\) => goalOpenMissions\.has\(missionId\)/)
  const note = fnBody('noteGoalOpenMission')
  assert.match(note, /goalOpenMissionOf\(event\.mission, event\.chatId\)/)
  assert.doesNotMatch(note, /goalTypedArms/, 'dropping a closed mission\'s lines sent a late one to a create')
  // Every frame settles the typed lines through the pure rule, before the frame is judged (0.91.9).
  const settled = body.indexOf(
    'goalTypedArms = goalTypedArmsAfterFrame(goalTypedArms, { frame: event.frame, mission: event.mission, selfAuthored })',
  )
  assert.ok(settled > noted && settled < decided, 'the lines in the air are marked before the frame is judged')
})

test('a line typed for a mission that then closed creates nothing, even after a newer arm took the record (0.91.9)', () => {
  // ONE open mission at a time: the owner replaces A with C while A's line is still queued.
  const lane = new LaneModel(A)
  lane.frame('mission_updated', A.id)
  lane.missions.set(A.id, { ...A, status: 'abandoned' })
  lane.frame('mission_abandoned', A.id)
  const C = snapshot({ id: 106, title: 'Plan the offsite' })
  lane.missions.set(C.id, C)
  lane.frame('mission_created', C.id)
  lane.drainSentinels() // A's line, then C's
  assert.deepEqual(lane.creates, [], 'A\'s own line created a mission that replaced C')
  assert.equal(lane.missions.get(C.id)!.status, 'active')
  assert.equal(lane.goalMissionId, C.id)
})

test('every arm this lane types is remembered BEFORE its keystrokes leave', () => {
  const body = fnBody('armNativeGoal')
  const remembered = body.indexOf('goalTypedArms = goalTypedArmsAfterArm(goalTypedArms, { ...goalArm, ...goal, turnsBefore: command.turnsBefore }, GOAL_TYPED_ARMS_MAX)')
  const typed = body.indexOf("await runGoalInjection((pane) => buildGoalSetInjectionSteps(pane, command.condition, rest)!, 'set the goal'")
  assert.ok(remembered > 0 && typed > remembered)
  // One entry per line (0.91.9); a line that was never typed takes its entry with it.
  assert.match(body, /goalTypedArms = goalTypedArmsSettled\(goalTypedArms, typedLine, 'used'\)/)
})

test('a late sentinel for a line typed before the owner rewrote the Done when line binds to the same mission', () => {
  const lane = new LaneModel(A, B)
  lane.frame('mission_updated', A.id)
  // Before the sentinel, the owner rewrites A's Done when line and its frame re-arms nothing yet (in flight);
  // once the first sentinel lands, the rewritten line is typed.
  const rewritten = 'the pricing page is live on the site'
  lane.sentinel()
  lane.missions.set(A.id, { ...A, doneWhen: rewritten })
  lane.frame('mission_updated', A.id)
  assert.equal(lane.typedLines.at(-1), `/goal ${rewritten}`)
  // A replay of the first line's sentinel (its old words) still binds to A, by the arm typed for it.
  lane.foreignSentinel(goalConditionFor(A)!)
  assert.equal(lane.goalMissionId, A.id)
  assert.deepEqual(lane.creates, [])
})

test('a set sentinel is placed by goalSentinelBindingFor before the server is asked, and created only by the pure rule', () => {
  const attach = fnBody('attachGoalToMission')
  const bound = attach.indexOf('goalSentinelBindingFor(')
  const resolved = attach.indexOf('resolveGoalMission(')
  assert.ok(bound > 0 && resolved > bound)
  assert.match(attach, /typed: goalTypedArms/)
  assert.match(attach, /open: \[\.\.\.goalOpenMissions\.values\(\)\]/)
  const resolve = fnBody('resolveGoalMission')
  const decided = resolve.indexOf('goalMissionResolutionFor(')
  const created = resolve.indexOf('buildGoalMissionCreateBody(')
  assert.ok(decided > 0 && created > decided, 'nothing is created before the resolution says create')
  assert.match(resolve, /resolution\.kind === 'none'/)
  // The 409 of several open missions is an answer, not an error that falls through to a create.
  const read = fnBody('readGoalActiveMissions')
  assert.match(read, /response\.status === 409 && body\?\.code === 'MISSION_TARGET_AMBIGUOUS'/)
})

test('ONE open mission: a replace by the owner arms the new mission, as before', () => {
  const lane = new LaneModel(A)
  lane.frame('mission_updated', A.id)
  lane.sentinel()
  // The backend emits the abandon of the replaced mission before the create.
  lane.missions.set(A.id, { ...A, status: 'abandoned' })
  lane.frame('mission_abandoned', A.id)
  const C = snapshot({ id: 104, title: 'Answer the support queue' })
  lane.missions.set(C.id, C)
  lane.frame('mission_created', C.id)
  lane.sentinel()
  assert.equal(lane.goalMissionId, C.id)
  assert.deepEqual(lane.creates, [])
})
