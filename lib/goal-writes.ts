/**
 * The goal lane's judgement (stage 6 of the BGOS Mission program).
 *
 * The read half answers "what did the runtime's own checker say": the mapper
 * (./goal-status.ts) turns transcript rows into records and effects, the
 * tailer (./goal-tail.ts) feeds it, and the cap rule (./goal-cap.ts) says when
 * this daemon stops its own loop. This module is the write half's judgement,
 * and it holds the three decisions that would otherwise live as opinions
 * inside server.ts:
 *
 *   1. which mission write ONE goal effect deserves, and with what numbers;
 *   2. what the owner's own mission frames tell the lane to do with the
 *      native goal (arm it, clear it, remember it, forget it);
 *   3. what a goal a person typed into their own terminal gets a mission card
 *      from, when the lane armed nothing.
 *
 * Pure and total, like every other lib/ module the lane uses: no I/O, no
 * clock, no network, and it never throws. server.ts is left with the wiring,
 * and the wiring has no opinions of its own.
 *
 * Five rules are written into this file and tested:
 *
 * - TIME AND TURNS ONLY WHERE A RUNTIME COUNTED THEM. A not met check carries
 *   no iterations, no durationMs and no tokens at all, so a live check reports
 *   the check count and NO working time. The time arrives with the terminal
 *   record or it never arrives.
 * - THE TURNS ALREADY SPENT ARE CARRIED. "Give it 10 more turns" raises the
 *   cap and arms the same goal again, and the runtime starts its own count
 *   over at the new set sentinel. Reporting that raw count would drop the
 *   owner's card from "20 of 20" back to "1 of 30", which reads as work that
 *   never happened, so the lane adds what it already counted.
 * - THE VERDICT IS THE CHECKER'S. Every verdict this lane sends carries
 *   `by: 'checker'`, because Claude Code's goal check IS a separate judge: a
 *   session scoped Stop hook of type prompt, evaluated after the turn by
 *   something other than the agent. The server still coerces the claim down
 *   to 'agent' unless this daemon declared mission_goal_checks, which is the
 *   honest order: the daemon says what it knows and the server decides what
 *   it will vouch for.
 * - A CLEAR THIS DAEMON TYPED IS NOT AN EVENT. The cap, the stall rule, a
 *   pause and an abandon all clear the goal with the same keystrokes, and
 *   each already tells the owner what happened in its own words. The runtime
 *   answers every one of them with a clear sentinel, and narrating that too
 *   would read as two separate things happening.
 * - AN ARM ALREADY TYPED IS NOT A GOAL THE RUNTIME DROPPED. `live` is folded
 *   from the transcript, which says nothing about a goal until its set
 *   sentinel is read, and that can be minutes after the keystrokes left. So
 *   the lane carries a PENDING record for an arm it has typed and not yet had
 *   answered, and a frame for that mission decides nothing about arming while
 *   it stands. Without it, every mission_updated inside the window (the
 *   backend emits one on every progress write) typed a second /goal into the
 *   person's composer and started another confirmation watcher.
 * - A STOP THE OWNER PRESSED WINS OVER A SENTINEL THAT ARRIVES AFTER IT. The
 *   clear a Pause types can only reach a goal the runtime is already holding,
 *   and inside the arming window there is none: the goal arrives after the
 *   owner stopped the mission. So the stop is recorded ON the pending arm and
 *   settled when the sentinel lands, which is the first moment anything can
 *   act on it. Without that, the owner's Pause typed a clear into thin air
 *   and the sentinel then handed the runtime a mission they had just stopped.
 * - ONE SESSION, ONE GOAL, AND A GOAL THE LANE TYPED NEVER MAKES A MISSION
 *   (1 Dec). With several open missions the first Keep working goal to arm
 *   keeps the session and the others wait for their wakes; a set sentinel
 *   binds to the arm this lane typed for it, by mission id, or to an open
 *   mission whose goal or title it is; and a goal nothing names is never
 *   created beside several open missions. Two Keep working missions in one
 *   chat otherwise armed each other in turn and filled the chat with copies
 *   up to the server's cap of five.
 * - A CONTROL THE OWNER PRESSED REACHES THE GOAL THIS LANE IS REPORTING ON.
 *   Pause, Resume and Set aside are offered on every open mission of a daemon
 *   that said it can enforce them, and the enforcement IS clearing the native
 *   goal. So these frames are read against the mission this lane writes its
 *   checks onto, not only against the one the owner's switch armed: a goal a
 *   person typed in their own terminal gets a derived mission and the same
 *   three buttons, and reading the arm record alone left all three doing
 *   nothing while the runtime carried on looping.
 */

import { allGoalsWaiting } from './goal-hold.ts'
import { GOAL_CONDITION_MAX, GOAL_FEED_TEXT_MAX, goalTyped, type GoalEffect, type GoalWords } from './goal-status.ts'
import type { MissionFrame } from './mission-events.ts'
import { inMissionOrder, missionPlaceFields } from './mission-order.mjs'
import {
  MISSION_DONE_WHEN_MAX,
  MISSION_TITLE_MAX,
  buildMissionCompleteBody,
  buildMissionFailBody,
  buildMissionProgressBody,
  type MissionCompleteBody,
  type MissionFailBody,
  type MissionProgressBody,
  type MissionSnapshot,
} from './missions.ts'

/** The runtime's own cap on a /goal condition, re-exported so a caller that
 *  builds one reads the same number the mapper reads. */
export { GOAL_CONDITION_MAX }

/** The one line the owner reads when a person cleared the goal themselves. */
export const GOAL_CLEARED_FEED_TEXT = 'The goal was cleared, so no more checks will run.'

/** The lead-in on the feed line a not met check writes. */
export const GOAL_NOT_YET_PREFIX = 'Not yet: '

export type GoalWrite =
  | { route: 'none' }
  | { route: 'refused'; error: string }
  | { route: 'progress'; body: MissionProgressBody }
  | { route: 'complete'; body: MissionCompleteBody }
  | { route: 'fail'; body: MissionFailBody }

export interface GoalWriteContext {
  /** The owner's turn limit for this mission, null when nobody set one. */
  turnCap: number | null
  /** Checks counted for this mission BEFORE the current set sentinel. */
  turnsBefore: number
  /** True when this daemon typed the clear that produced the record. */
  selfCleared?: boolean
}

/**
 * One goal effect in, one mission write out.
 *
 * `none` means the effect is real and deserves no write: a set sentinel
 * ATTACHES a goal to a mission and reports nothing, and a clear this daemon
 * typed is already explained by whatever made it type. `refused` means the
 * body could not be built, which is a bug in this file rather than a thing
 * the owner should ever see, so the caller logs it and moves on.
 */
export function goalWriteFor(effect: GoalEffect, context: GoalWriteContext): GoalWrite {
  const turnCap = context.turnCap
  switch (effect.kind) {
    case 'goal_set':
      return { route: 'none' }

    case 'goal_cleared': {
      if (context.selfCleared === true) return { route: 'none' }
      return asProgress(
        buildMissionProgressBody({
          feedEntry: { kind: 'checked', text: GOAL_CLEARED_FEED_TEXT },
        }),
      )
    }

    case 'goal_rests':
    case 'goal_check': {
      const check = context.turnsBefore + effect.check
      return asProgress(
        buildMissionProgressBody({
          // Why a goal rests the judge writes for its owner, with what is left to do.
          feedEntry: { kind: 'checked', text: effect.kind === 'goal_rests' && effect.reason !== '' ? cut(effect.reason, GOAL_FEED_TEXT_MAX) : notYetLine(effect.reason) },
          verdict: { verdict: 'not_yet', reason: effect.reason, by: 'checker', check },
          // No workingMs: a not met check reports no elapsed time, and there
          // is nowhere honest to get one from.
          runReport: { turnsUsed: check, turnCap },
        }),
      )
    }

    case 'goal_met': {
      const check = context.turnsBefore + effect.check
      const built = buildMissionCompleteBody({
        summary: effect.reason,
        verdict: { verdict: 'met', reason: effect.reason, by: 'checker', check },
        runReport: { turnsUsed: check, turnCap, workingMs: effect.durationMs },
      })
      return built.ok ? { route: 'complete', body: built.body } : { route: 'refused', error: built.error }
    }

    case 'goal_impossible': {
      const check = context.turnsBefore + effect.check
      const built = buildMissionFailBody({
        summary: effect.reason,
        verdict: { verdict: 'impossible', reason: effect.reason, by: 'checker', check },
        runReport: { turnsUsed: check, turnCap, workingMs: effect.durationMs },
      })
      return built.ok ? { route: 'fail', body: built.body } : { route: 'refused', error: built.error }
    }
  }
}

/**
 * The feed line a not met check writes.
 *
 * Cut HERE, to the feed's own limit, and never by shortening the reason
 * first: the verdict carries the judge's words up to 240 characters and it is
 * what the owner reads as Last check, so trimming the sentence that matters to
 * fit the one that does not would lose the point of the check.
 */
function notYetLine(reason: string): string {
  return cut(`${GOAL_NOT_YET_PREFIX}${reason}`, GOAL_FEED_TEXT_MAX)
}

function asProgress(
  built: ReturnType<typeof buildMissionProgressBody>,
): GoalWrite {
  return built.ok ? { route: 'progress', body: built.body } : { route: 'refused', error: built.error }
}

/** Trim, cap, and never leave a lone high surrogate at the cut. */
function cut(raw: string, max: number): string {
  let trimmed = String(raw ?? '').trim().slice(0, max)
  const last = trimmed.charCodeAt(trimmed.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) trimmed = trimmed.slice(0, -1)
  return trimmed
}

/** One line of the owner's own words, whitespace collapsed. */
function oneLine(raw: unknown): string {
  return String(raw ?? '').replace(/\s+/g, ' ').trim()
}

/** The same as a goal: as it can be typed and found again on the screen. Signs that are not drawn are left out, with the
 *  box of a keycap, and two flags get the space between them that tmux shows there anyway. */
export function goalLine(raw: unknown): string {
  return oneLine(String(raw ?? '').replace(/[\p{Default_Ignorable_Code_Point}\u20e3]/gu, '').replace(/(\p{RI}{2})(?=\p{RI})/gu, '$1 '))
}

// ── The owner's own mission frames ───────────────────────────────────────────

/** What the OWNER'S Keep working armed, as the frame reader needs to see it. */
export interface GoalArmRecord {
  missionId: number
  condition: string
  turnCap: number | null
  /** Every check counted for this mission so far, across re arms. */
  turns: number
  /** Is the runtime holding this exact condition at this moment. */
  live: boolean
}

/**
 * The same shape, read for the goal this lane is REPORTING on rather than the
 * one the owner's switch armed.
 *
 * Every goal the lane writes checks for has one of these, and a goal a person
 * typed into their own terminal has ONLY this: it never went through the
 * owner's switch, so there is no arm record for it at all. It survives a
 * pause, because a Resume has to put the same condition back.
 */
export type GoalReportRecord = GoalArmRecord

/**
 * An arm this daemon has TYPED whose set sentinel has not come back yet.
 *
 * It is held per mission and not per condition, because the harm is a second
 * set of keystrokes for the same mission, whatever they would say. It is
 * taken before the keystrokes leave and released two ways: by the set
 * sentinel, which is the runtime answering, and by the confirmation giving
 * up, which is the lane admitting nothing was armed. Both are wired in
 * server.ts and guarded in test/mission-ws-wiring.test.ts, because a record
 * that is never released is a mission that can never arm again.
 */
export interface GoalPendingArm extends GoalWords {
  missionId: number
  /** The owner's stop, arriving while this arm was in flight and settled when
   *  its sentinel lands. `paused` keeps the goal for a Resume to put back;
   *  `cleared` is a mission that is closed, so nothing is kept. */
  stopped?: GoalPendingStop | null
}

/** Which stop the owner pressed, in the words the lane already uses: a pause
 *  REMEMBERS the goal and everything else forgets it. */
export type GoalPendingStop = 'paused' | 'cleared'

export type GoalCommand =
  | { kind: 'none' }
  | {
      kind: 'arm'
      missionId: number
      condition: string
      turnCap: number | null
      turnsBefore: number
    }
  | { kind: 'clear'; forget: boolean }

const NONE: GoalCommand = { kind: 'none' }

/**
 * The condition a mission's goal is armed with: the owner's own Done when
 * line, and the title when they did not write one.
 *
 * Done when first because that is the sentence the owner wrote as the test
 * for the whole mission, which is exactly what a goal condition is. A title
 * is a headline and makes a vaguer condition, but a vague condition the owner
 * wrote beats no goal at all. Null means there is nothing to arm with.
 */
export function goalConditionFor(mission: MissionSnapshot): string | null {
  const doneWhen = goalLine(mission.doneWhen)
  const condition = doneWhen !== '' ? doneWhen : goalLine(mission.title)
  if (condition === '') return null
  return cut(condition, GOAL_CONDITION_MAX)
}

/**
 * The goal condition a mission this agent creates with `title` is armed with: goalConditionFor of a new mission,
 * which has no Done when line yet, so its title. create_mission stamps it as written in the owner turn bound then
 * (lib/private-turn.mjs noteOwnWrite); the backend trims a title as buildMissionCreateBody does, so the frame's
 * goalConditionFor gives the same words. No agent tool writes a mission's title or Done when line after the create:
 * those are the owner's edits in the app, and they change the condition away from the stamp.
 */
export function goalConditionOfCreate(title: unknown): string | null {
  const condition = goalLine(title)
  return condition === '' ? null : cut(condition, GOAL_CONDITION_MAX)
}

const capOf = (mission: MissionSnapshot): number | null => {
  const raw = mission.turnCap
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : null
}

/**
 * What one mission frame tells the lane to do.
 *
 * The rules, and why each one is here:
 *
 *   an arm for THIS mission already typed and not yet answered
 *     nothing about arming, for either route. The set sentinel has not been
 *     read, so `live` is false for a goal that is arming exactly as it is for
 *     one the runtime dropped, and re arming on that reading is a second
 *     /goal in the person's composer and a second watcher behind it. A stop
 *     is not a second goal, so Pause and Set aside still reach it: making the
 *     owner wait out the window to stop a runtime that is looping would be
 *     the same defect wearing the other hat.
 *   created / resumed / updated with the switch ON and the mission ACTIVE
 *     arm it, unless the runtime is already holding this exact condition for
 *     this mission and the cap did not move. Every mission write emits a
 *     frame, so an unguarded re arm would type a fresh /goal into the
 *     person's composer on every tick.
 *   a cap the owner RAISED
 *     arm it again and carry the turns already spent, which is what makes
 *     "Give it 10 more turns" mean ten more rather than a whole new budget.
 *   held back: somebody typed /goal clear, or this daemon just stopped it
 *     nothing about arming, until the owner turns Keep working on again or the
 *     mission changes (lib/goal-hold.ts).
 *   every open goal of the mission waits on somebody
 *     nothing to arm, and a running goal is cleared and REMEMBERED: the agent
 *     has nothing to do, and every check would only find that again. The frame
 *     that says a goal waits no longer arms it, with its turns carried. The
 *     owner can still say go (`goAnyway`).
 *   paused
 *     clear the goal and REMEMBER it, because Resume has to arm the same one.
 *   resumed with the switch OFF, on a goal this lane is reporting on
 *     arm the remembered condition again. The switch is off on the mission a
 *     goal a person typed gets, and the owner's Pause cleared that goal, so
 *     without this their Resume would leave the runtime with nothing to work
 *     toward and the card still checking for a verdict that never comes.
 *   abandoned, completed or failed, and NOT this daemon's own write
 *     clear and forget: the person closed the mission the goal was for.
 *   this daemon's OWN completion
 *     nothing. A goal that met its condition closed itself in the runtime
 *     already, and typing a clear for it would put "No goal set" into the
 *     person's terminal for no reason.
 *   another OPEN mission's goal held or arming (1 Dec)
 *     nothing about arming. One session holds one /goal, so with several
 *     Keep working missions the first to arm keeps it and the others are
 *     left to their own wakes. Arming over it was a flip: each mission's
 *     next frame armed it back, and each superseded line's sentinel made a
 *     copy of its mission (test/goal-loop.test.ts). A goal for a mission
 *     that closed, one the runtime dropped, and an arm its owner stopped
 *     hold nothing, which is how a replace still arms at once.
 *   any frame about another mission
 *     nothing, ever. A goal belongs to the mission it is held for, and "this
 *     mission" means the one this lane holds a goal for whichever way it got
 *     one: the owner's switch armed some, a person's own /goal derived the
 *     rest, and both answer to the same buttons.
 */
export function goalCommandForMissionFrame(input: {
  frame: MissionFrame
  mission: MissionSnapshot
  selfAuthored: boolean
  armed: GoalArmRecord | null
  reporting?: GoalReportRecord | null
  /** An arm this daemon has typed for some mission and not yet had answered. */
  pending?: GoalPendingArm | null
  /**
   * Is this mission still open, as far as this daemon has seen. A goal held
   * for a mission that is closed holds nothing another mission must wait for.
   * Omitted, every mission is taken to be open.
   */
  stillOpen?: (missionId: number) => boolean
  /** This mission's goal is held back (lib/goal-hold.ts goalHeldBack). */
  heldBack?: boolean
  /** The owner said go though every open goal waits (goalMissionNoteAfter). */
  goAnyway?: boolean
}): GoalCommand {
  const { frame, mission, selfAuthored, armed } = input
  const reporting = input.reporting ?? null
  const pending = input.pending ?? null
  const stillOpen = input.stillOpen ?? (() => true)
  // The goal this lane holds FOR THIS MISSION, whoever typed it. The arm
  // record answers for a goal the owner's switch armed; the report record
  // answers for one a person typed in their own terminal, which has a derived
  // mission and no arm record at all.
  const held =
    armed !== null && armed.missionId === mission.id
      ? armed
      : reporting !== null && reporting.missionId === mission.id
        ? reporting
        : null
  const ours = held !== null

  switch (frame) {
    case 'mission_created':
    case 'mission_resumed':
    case 'mission_updated': {
      // An arm for this mission is in flight: already typed, not yet
      // answered. Both arming routes below read `live`, and `live` cannot
      // tell "arming" from "dropped", so neither may decide anything until
      // the record is released.
      if (pending !== null && pending.missionId === mission.id) return NONE
      if (mission.status !== 'active') return NONE
      // One session holds one /goal. While ANOTHER open mission's goal is
      // held or arming, this mission is left to its own wakes: arming it
      // would type over that goal, its frame would arm it back, and each
      // superseded line's sentinel used to make a copy of its mission.
      if (heldByAnother({ missionId: mission.id, armed, reporting, pending, stillOpen })) return NONE
      if (mission.keepWorking !== true) {
        // The switch is off, so the mission itself asks for no goal. A Resume
        // is the one exception: this lane cleared a goal it was reporting on
        // when the owner paused, and their Resume puts the same one back.
        if (frame !== 'mission_resumed' || held === null) return NONE
        if (held.condition === '' || held.live) return NONE
        return {
          kind: 'arm',
          missionId: mission.id,
          condition: goalLine(held.condition),
          turnCap: held.turnCap,
          turnsBefore: held.turns,
        }
      }
      if (input.heldBack === true) return NONE
      // One that runs ends by its own words (lib/goal-status.ts goalRestWords).
      if (allGoalsWaiting(mission) && input.goAnyway !== true) return NONE
      const condition = goalConditionFor(mission)
      if (condition === null) return NONE
      const turnCap = capOf(mission)
      if (held === null) {
        return { kind: 'arm', missionId: mission.id, condition, turnCap, turnsBefore: 0 }
      }
      const raised =
        turnCap !== null && (held.turnCap === null || turnCap > held.turnCap)
      const same = goalLine(held.condition) === condition
      if (held.live && same && !raised) return NONE
      return {
        kind: 'arm',
        missionId: mission.id,
        condition,
        turnCap,
        turnsBefore: held.turns,
      }
    }

    case 'mission_paused':
      return ours ? { kind: 'clear', forget: false } : NONE

    case 'mission_abandoned':
    case 'mission_completed':
    case 'mission_failed':
      if (!ours || selfAuthored) return NONE
      return { kind: 'clear', forget: true }

    default:
      return NONE
  }
}

/** A goal line that is not typed yet: does its mission, as a frame has it now, still ask for it, word for word and with
 *  the same turn limit. Any frame can say so, a tick too, which sets no goal by itself. One that was typed is not asked
 *  about here; its sentinel settles it. */
export function goalLineStillAsked(input: {
  mission: MissionSnapshot
  line: { condition: string; turnCap: number | null; keepWorking: boolean }
  heldBack: boolean
  goAnyway: boolean
}): boolean {
  const { mission, line } = input
  // A goal a person typed, put back by their Resume: its mission has the switch off and asks for none.
  if (!line.keepWorking) return mission.status === 'active' && mission.keepWorking !== true
  const asks = goalCommandForMissionFrame({ ...input, frame: 'mission_updated', selfAuthored: false, armed: null })
  return asks.kind === 'arm' && asks.condition === line.condition && asks.turnCap === line.turnCap
}

/**
 * Is the session's one goal taken by another mission that is still open: an
 * arm typed for it and not yet answered (and not stopped by its owner), or a
 * goal the runtime holds for it now.
 *
 * Only an OPEN occupant counts. A goal still held for a mission that closed
 * (the agent completed it itself, which types no clear) stands in nobody's
 * way, and neither does a mission an owner stopped mid arm: that is how a
 * replace, or the next mission after one closes, arms at once, exactly as
 * with one open mission before.
 */
function heldByAnother(input: {
  missionId: number
  armed: GoalArmRecord | null
  reporting: GoalReportRecord | null
  pending: GoalPendingArm | null
  stillOpen: (missionId: number) => boolean
}): boolean {
  const { missionId, armed, reporting, pending, stillOpen } = input
  const other = (id: number) => id !== missionId && stillOpen(id)
  if (pending !== null && (pending.stopped ?? null) === null && other(pending.missionId)) return true
  if (armed !== null && armed.live && other(armed.missionId)) return true
  if (reporting !== null && reporting.live && other(reporting.missionId)) return true
  return false
}

/**
 * Does this frame stop the arm that is in flight.
 *
 * It answers for the PENDING record only, and it is the same judgement the
 * clear above makes: a frame marks the record exactly when it asks for a
 * clear, with the same meaning of forget, which is pinned by a test rather
 * than left to two readers agreeing by eye. The reason it is a second answer
 * at all is that the clear has nowhere to land yet, and the record is the
 * only thing that outlives the window.
 */
export function goalPendingStopFor(input: {
  frame: MissionFrame
  mission: MissionSnapshot
  selfAuthored: boolean
  pending: GoalPendingArm | null
}): GoalPendingStop | null {
  const pending = input.pending
  if (pending === null || pending.missionId !== input.mission.id) return null
  return frameStop(input.frame, input.selfAuthored)
}

/** The owner's stop a frame is, for whatever line of its mission is still in the air. */
function frameStop(frame: MissionFrame, selfAuthored: boolean): GoalPendingStop | null {
  switch (frame) {
    case 'mission_paused':
      return 'paused'

    case 'mission_abandoned':
    case 'mission_completed':
    case 'mission_failed':
      // This daemon's own completion is not the owner stopping anything: a
      // goal that met its condition closed itself in the runtime already.
      return selfAuthored ? null : 'cleared'

    default:
      return null
  }
}

/** What a set sentinel is answering: the arm as it was typed, or an arm the
 *  owner stopped while it was in the air. */
export type GoalSentinelAction =
  | { kind: 'attach' }
  | { kind: 'stop'; stopped: GoalPendingStop }

/**
 * What the lane does with the goal a set sentinel just announced.
 *
 * `stop` is the owner's Pause or Set aside being enforced at the only moment
 * it can be: the goal exists as of this record and not before it, so this is
 * where the clear they asked for is finally typed and where the mission they
 * stopped is NOT taken back on. Everything else attaches, which is every
 * ordinary arm and every goal a person typed in their own terminal.
 *
 * Matched on the full line, because that is all a sentinel carries and it is
 * what says which arm this answers: a newer goal that superseded the stopped
 * one must not inherit its stop.
 */
export function goalSentinelActionFor(input: GoalWords & { pending: GoalPendingArm | null }): GoalSentinelAction {
  const pending = input.pending
  if (pending === null) return { kind: 'attach' }
  const stopped = pending.stopped ?? null
  if (stopped === null) return { kind: 'attach' }
  if (goalTyped(pending) !== goalTyped(input)) return { kind: 'attach' }
  return { kind: 'stop', stopped }
}

// ── Which mission a set sentinel belongs to ──────────────────────────────────

/** One `/goal` line this daemon TYPED, kept after a newer arm replaces the
 *  record so its own sentinel, arriving late, still finds the mission it was
 *  typed for. One entry per line: the runtime answers each typed line with
 *  one set sentinel, in the order they were typed. */
export interface GoalTypedArm extends GoalWords {
  missionId: number
  turnCap: number | null
  keepWorking: boolean
  turnsBefore: number
  /** Which line this is, unique among the entries kept (goalTypedArmsAfterArm numbers it). A frame copies an
   *  entry to mark it, so the line is found again by this number, not by the object. */
  seq?: number
  /** Its set sentinel has come back. An answered line is kept only so a replay of the same words binds to its
   *  open mission; it withholds nothing, and it is dropped when its mission closes. */
  answered?: boolean
  /** The mission closed while this line was still in the air: its sentinel takes no mission and creates none. */
  closed?: boolean
  /** The owner's stop that landed while this line was still in the air. Kept here as well as on the pending
   *  record, because a newer arm, a sentinel for an older line or the confirmation giving up can each drop that
   *  record (or never had it) before this line's own sentinel arrives. */
  stopped?: GoalPendingStop | null
}

/** Why a line this lane typed is withheld from its mission, or null when it is not. */
function withheldWhy(arm: GoalTypedArm): 'closed' | 'paused' | null {
  if (arm.closed === true || arm.stopped === 'cleared') return 'closed'
  if (arm.stopped === 'paused') return 'paused'
  return null
}

/**
 * The line a set sentinel with this full line answers: the OLDEST one this lane
 * typed so that no sentinel has answered yet, because the runtime
 * answers lines in the order they were typed. Null when none is in the air.
 */
export function goalTypedLineFor(
  typed: ReadonlyArray<GoalTypedArm>,
  words: string,
  /** Prefer this mission's line, when the caller knows whose line the sentinel answers (the pending record). */
  missionId: number | null = null,
): GoalTypedArm | null {
  const inAir = (arm: GoalTypedArm) => arm.answered !== true && goalTyped(arm) === words
  const own = missionId === null ? undefined : typed.find((arm) => inAir(arm) && arm.missionId === missionId)
  return own ?? typed.find(inAir) ?? null
}

/** Is this entry that line: the same number, or the very object for an entry that has none. */
const sameLine = (arm: GoalTypedArm, line: GoalTypedArm) =>
  arm === line || (line.seq !== undefined && arm.seq === line.seq)

/**
 * The typed lines after one more is typed. Every line keeps its own entry
 * until its sentinel answers it; an ANSWERED line of the same mission and
 * words is replaced, since the new line now answers any replay of them. Over
 * the cap, answered lines go first, oldest first.
 */
export function goalTypedArmsAfterArm(
  typed: ReadonlyArray<GoalTypedArm>,
  line: GoalTypedArm,
  max: number,
): GoalTypedArm[] {
  const seq = typed.reduce((top, arm) => Math.max(top, arm.seq ?? 0), 0) + 1
  const next = [
    ...typed.filter(
      (arm) => !(arm.answered === true && arm.missionId === line.missionId && arm.condition === line.condition),
    ),
    { ...line, seq },
  ]
  while (next.length > max) {
    const answered = next.findIndex((arm) => arm.answered === true)
    next.splice(answered >= 0 ? answered : 0, 1)
  }
  return next
}

/**
 * The typed lines after one mission frame. A closed mission's answered lines
 * are dropped (nothing more can answer for them) and the lines still in the
 * air for it are marked closed. An owner's stop (Pause, Set aside, Mark done)
 * marks every line of that mission still in the air, whether or not the
 * pending record still names it: after the confirmation gave up there is no
 * record, and the stop must still win when the line lands.
 *
 * A Resume lifts the pause from that mission's lines still in the air: a line
 * landing after Resume binds to the resumed mission, which is open again. A
 * line the runtime never answered can leave a later line looking in the air
 * for good (a sentinel takes the oldest line with its words), and a pause
 * kept on it would withhold the resumed goal from its mission, with no check
 * and no cap stop written onto the card. The pending record's own stop is not
 * touched, so a line whose record still holds the pause is cleared as before.
 */
export function goalTypedArmsAfterFrame(
  typed: ReadonlyArray<GoalTypedArm>,
  input: { frame: MissionFrame; mission: MissionSnapshot; selfAuthored: boolean },
): GoalTypedArm[] {
  const { mission } = input
  const closed = goalOpenMissionOf(mission, null) === null
  const stop = frameStop(input.frame, input.selfAuthored)
  if (!closed && stop === null) {
    if (input.frame !== 'mission_resumed') return [...typed]
    return typed.map((arm) =>
      arm.missionId === mission.id && arm.answered !== true && arm.stopped === 'paused' ? { ...arm, stopped: null } : arm,
    )
  }
  return typed.flatMap((arm) => {
    if (arm.missionId !== mission.id) return [arm]
    if (arm.answered === true) return closed ? [] : [arm]
    return [{ ...arm, ...(closed ? { closed: true } : {}), ...(stop !== null ? { stopped: stop } : {}) }]
  })
}

/**
 * The typed lines once a sentinel has settled `line`: an answered line that
 * bound to its mission is marked answered (a replay of its words still finds
 * it), and a line that was stopped or withheld is used up, so the same words
 * typed later by a person are theirs.
 */
export function goalTypedArmsSettled(
  typed: ReadonlyArray<GoalTypedArm>,
  line: GoalTypedArm | null,
  how: 'answered' | 'used',
): GoalTypedArm[] {
  if (line === null) return [...typed]
  if (how === 'used') return typed.filter((arm) => !sameLine(arm, line))
  return typed.map((arm) => (sameLine(arm, line) ? { ...arm, answered: true } : arm))
}

/** An open mission (active or paused) this daemon has seen a frame for. */
export interface GoalOpenMission extends Pick<MissionSnapshot, 'ownerOrder' | 'slot'> {
  id: number
  title: string
  /** goalConditionFor of the mission: its Done when line, else its title. */
  condition: string | null
  /** The mission's chat as a string id, or null when the frame named none. */
  chatId: string | null
}

/**
 * The open mission record of one snapshot, or null when the mission is closed
 * (completed, failed, abandoned) and so names no goal any more. The chat is
 * the snapshot's own, else the frame's envelope chat.
 */
export function goalOpenMissionOf(
  mission: MissionSnapshot,
  envelopeChatId: string | null,
): GoalOpenMission | null {
  if (!Number.isInteger(mission.id) || mission.id <= 0) return null
  if (mission.status !== 'active' && mission.status !== 'paused') return null
  const own = mission.chatId
  const chatId =
    typeof own === 'number' && Number.isInteger(own) && own > 0
      ? String(own)
      : typeof envelopeChatId === 'string' && /^[1-9]\d*$/.test(envelopeChatId)
        ? envelopeChatId
        : null
  return {
    id: mission.id,
    ...missionPlaceFields(mission),
    title: titleAsCondition(mission.title),
    condition: goalConditionFor(mission),
    chatId,
  }
}

export type GoalSentinelBinding =
  /** The arm record answers: today's ordinary arm. `line` is the typed line it answers, if one is in the air. */
  | { kind: 'armed'; line: GoalTypedArm | null }
  /** An arm this lane typed earlier answers. It binds by the mission id it was typed for. `line` is `arm` when
   *  the sentinel answers that line, and null when it is a replay of an answered line's words. */
  | { kind: 'typed'; arm: GoalTypedArm; line: GoalTypedArm | null }
  /** A line this lane typed for a mission that has since closed, or that its owner stopped while the line was
   *  in the air. It takes no mission and creates none. `newer`: a later line of this lane is still in the air
   *  and replaces this goal when it lands, so no clear is typed (it would land after that line and clear it). */
  | { kind: 'withheld'; missionId: number; why: 'closed' | 'paused'; line: GoalTypedArm; newer: boolean }
  /** An open mission in the chat already names this goal. */
  | { kind: 'open'; missionId: number }
  /** Nothing this daemon knows names the goal: ask the server. */
  | { kind: 'resolve' }

/**
 * Which mission a set sentinel's goal belongs to, from what this daemon knows
 * without asking the server.
 */
export function goalSentinelBindingFor(input: GoalWords & {
  chatId: string | null
  armed: { missionId: number; condition: string } | null
  typed: ReadonlyArray<GoalTypedArm>
  open: ReadonlyArray<GoalOpenMission>
}): GoalSentinelBinding {
  const { condition, rest, armed } = input
  // A goal set by the sync itself never creates a mission: the line this
  // sentinel answers names its mission by id. This is the sentinel that
  // arrives after a newer arm replaced the record, which before 1 Dec matched
  // nothing and made a copy of the mission it was typed for. A line whose
  // mission closed, or whose owner stopped it, while it was in the air is
  // withheld: before 0.91.9 a closed one fell through to the server and
  // created a mission, which could replace the owner's live one, and a paused
  // one was handed the goal (the arm record still named it once the
  // confirmation gave up, or the line answered after a newer arm).
  const line = goalTypedLineFor(input.typed, goalTyped(input))
  if (line !== null) {
    const why = withheldWhy(line)
    if (why !== null) {
      const at = input.typed.indexOf(line)
      const newer = input.typed.some((arm, i) => i > at && arm.answered !== true)
      return { kind: 'withheld', missionId: line.missionId, why, line, newer }
    }
    if (armed !== null && armed.condition === condition && armed.missionId === line.missionId) {
      return { kind: 'armed', line }
    }
    return { kind: 'typed', arm: line, line }
  }
  // Its ending names the mission, and another one with the same words has another goal.
  const names = (missionId: number) => rest === undefined || rest === missionId
  if (armed !== null && armed.condition === condition && names(armed.missionId)) return { kind: 'armed', line: null }
  // A replay of words a line of this lane already answered: the mission it was typed for, while it is open
  // (a closed mission's answered lines are dropped).
  const replay = newestAnswered(input.typed.filter((arm) => names(arm.missionId)), condition)
  if (replay !== null) return { kind: 'typed', arm: replay, line: null }
  // An open mission in this chat whose goal or title IS these words: a goal
  // typed again, or one a restarted daemon reads back from the transcript.
  const named = openMissionNaming(goalLine(condition), input.chatId, input.open.filter((open) => names(open.id)))
  if (named !== null) return { kind: 'open', missionId: named }
  return { kind: 'resolve' }
}

/** The newest answered line this lane typed with these words. */
function newestAnswered(typed: ReadonlyArray<GoalTypedArm>, condition: string): GoalTypedArm | null {
  for (let i = typed.length - 1; i >= 0; i--) {
    const arm = typed[i]!
    if (arm.answered === true && arm.condition === condition && withheldWhy(arm) === null) return arm
  }
  return null
}

/** The open mission in the chat whose goal condition, else whose title, is
 *  this condition, in the same order as the choices on an ambiguous read. */
function openMissionNaming(
  condition: string,
  chatId: string | null,
  open: ReadonlyArray<GoalOpenMission>,
): number | null {
  const inChat = inMissionOrder(
    open.filter((m) => chatId === null || m.chatId === null || m.chatId === chatId),
    (m) => m.id,
  )
  const byCondition = inChat.find((m) => m.condition === condition)
  if (byCondition !== undefined) return byCondition.id
  const byTitle = inChat.find((m) => m.title === condition)
  return byTitle === undefined ? null : byTitle.id
}

/** A mission title as a goal condition reads it: one line, cut to the runtime's cap. */
function titleAsCondition(title: unknown): string {
  return cut(goalLine(title), GOAL_CONDITION_MAX)
}

/** What the chat's active mission read answered, as the resolver needs it. */
export type GoalActiveRead =
  /** 200: the open missions of the chat, zero, one or (a person's view) several. */
  | { kind: 'missions'; missions: ReadonlyArray<MissionSnapshot> }
  /** 409 MISSION_TARGET_AMBIGUOUS: titles and places, no goal details. */
  | { kind: 'ambiguous'; choices: ReadonlyArray<Pick<MissionSnapshot, 'id' | 'title' | 'ownerOrder' | 'slot'>> }
  /** Anything else: no answer to judge by. */
  | { kind: 'failed' }

export type GoalMissionResolution =
  | { kind: 'adopt'; missionId: number; mission: MissionSnapshot | null }
  | { kind: 'create' }
  | { kind: 'none'; why: string }

/**
 * What a goal nothing local could place gets: an open mission that already
 * names it, a derived mission of its own, or nothing.
 */
export function goalMissionResolutionFor(
  { condition: words, rest }: GoalWords,
  read: GoalActiveRead,
): GoalMissionResolution {
  const condition = goalLine(words)
  const names = ({ id }: { id: number }) => rest === undefined || rest === id
  if (read.kind === 'missions') {
    const named =
      read.missions.find((m) => names(m) && goalConditionFor(m) === condition) ??
      read.missions.find((m) => names(m) && titleAsCondition(m.title) === condition)
    if (named !== undefined) return { kind: 'adopt', missionId: named.id, mission: named }
    // A create beside several open missions is the copy the loop was made of.
    if (read.missions.length > 1) return { kind: 'none', why: SEVERAL_OPEN }
    return { kind: 'create' }
  }
  if (read.kind === 'ambiguous') {
    const named = inMissionOrder(read.choices, (choice) => choice.id)
      .find((choice) => names(choice) && titleAsCondition(choice.title) === condition)
    if (named !== undefined) return { kind: 'adopt', missionId: named.id, mission: null }
    return { kind: 'none', why: SEVERAL_OPEN }
  }
  // No answer at all: as before, the goal gets its own mission.
  return { kind: 'create' }
}

const SEVERAL_OPEN =
  'the chat has several open missions and none of them names this goal, so no mission is created beside them'

// ── A goal a person typed gets a mission of its own ──────────────────────────

/** The create body for a goal nobody armed from the app. */
export interface GoalMissionCreateBody {
  title: string
  doneWhen: string
  origin: 'derived'
  /** Present ONLY when a chat was resolved. Never null: the backend runs
   *  whitelist: true, so a null is stripped in silence and the mission would
   *  land in the main chat with nothing to say it moved. */
  chatId?: number
}

export type GoalMissionCreateResult =
  | { ok: true; body: GoalMissionCreateBody }
  | { ok: false; error: string }

/**
 * The mission a goal a PERSON typed into their own terminal gets.
 *
 * It is `derived` because it came from the agent's own runtime and not from
 * the owner's Start form, which is the same word Codex's plan lane uses and
 * the word the server reads when it decides the owner cannot edit it. There
 * are no mini goals: the condition IS the whole test, and it rides `doneWhen`
 * so the card reads the way the owner's own Done when line reads. This is the
 * whole of the Windows story: no switch, and everything else.
 */
/**
 * The fragment of a PREVIOUS command still stuck to the front of this
 * condition, or null when the condition is the person's own words.
 *
 * THE DEFECT THIS EXISTS FOR, measured 2026-10-05. Four missions have ever been
 * created by this path and THREE of them are titled `clear/goal <something>`:
 * a driver or a paste sent `clear` and `/goal <condition>` with no newline
 * between them, and the TUI joined them into one line. The condition the
 * runtime then reported, and the title this function built from it, began with
 * the wreckage of the previous command.
 *
 * A scruffy title would be a cosmetic problem. THE REAL COST IS THAT CREATING A
 * MISSION SETS THE OPEN ONE ASIDE. On 2026-10-05 a mission sitting at 11 of 12,
 * about which the owner had been asked a direct question, went `abandoned` in
 * the same second one of these was created. A typo closed a live card and
 * answered his question for him.
 *
 * REFUSING is strictly better than stripping the prefix off. A refusal creates
 * nothing, so it sets no card aside, and the person sees an error instead of a
 * ruined card beside a destroyed one. A stripped condition would still be a
 * guess about what they meant.
 *
 * Deliberately NARROW, because a false positive here refuses a goal someone
 * meant. Two shapes only:
 *   - a leading `/`, which is a command and never a condition;
 *   - `<word>/goal `, letters with no space before this command's own name,
 *     which is the join this function keeps receiving and cannot occur in a
 *     sentence. `docs/goals are...` does not match (plural); neither does
 *     `report on the q3/goal split` (not at the start).
 */
function joinedCommandPrefix(clean: string): string | null {
  if (clean.startsWith('/')) return clean.slice(0, 24)
  const joined = /^([A-Za-z]{1,16}\/goal)\b/.exec(clean)
  return joined === null ? null : joined[1]
}

export function buildGoalMissionCreateBody(
  condition: string,
  chatId: string | number | null,
): GoalMissionCreateResult {
  const clean = oneLine(condition)
  if (clean === '') {
    return { ok: false, error: 'a goal needs a condition before it can have a mission.' }
  }
  const joined = joinedCommandPrefix(clean)
  if (joined !== null) {
    return {
      ok: false,
      error:
        `this goal's condition starts with "${joined}", which is two commands ` +
        'run together rather than a condition. Nothing was created. Send the ' +
        '/goal on its own line and try again.',
    }
  }
  const body: GoalMissionCreateBody = {
    title: cut(clean, MISSION_TITLE_MAX),
    doneWhen: cut(clean, MISSION_DONE_WHEN_MAX),
    origin: 'derived',
  }
  const numeric = Number(chatId)
  if (chatId != null && chatId !== '' && Number.isInteger(numeric) && numeric > 0) {
    body.chatId = numeric
  }
  return { ok: true, body }
}
