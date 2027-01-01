/**
 * The goal lane's two stops, as a pure decision (stage 6 of the Mission
 * program).
 *
 * The owner turns Keep working on, with a turn cap or without one. From then the
 * DAEMON holds both stop rules and the server holds neither: the server never
 * declares a stop the daemon did not take, and this module is where the daemon
 * takes it. When one trips, the shell clears the native goal, posts the stop,
 * and the server turns the mission to Needs you carrying the reason.
 *
 *   turn cap    the checks since the goal was armed reached the owner's number,
 *               only when they chose one
 *   no progress three checks in a row found the same thing, with or without
 *               a cap: the same sentence, or the same finding in other words
 *               with nothing new done by the agent in between
 *
 * Pure: no clock, no I/O, no state of its own. The lane hands it what it has
 * counted and it answers with a stop or with null.
 *
 * Two things it deliberately does NOT do:
 *
 * 1. It never counts Stop hook events. A Stop fires with or without a goal
 *    check (the gate's own gated run shows one), so the count it is given is
 *    the number of non sentinel goal_status records, which ARE the checks and
 *    are what the runtime's own `iterations` counts when the goal closes.
 * 2. It never stops a goal nobody asked it to hold. Both rules are the owner's
 *    Keep working instruction, and a goal a person typed into their own
 *    terminal has no cap and no owner instruction behind it: that mission
 *    still shows its last check, its turns and its time, and this daemon
 *    leaves it alone.
 *
 * The two rules are gated SEPARATELY, and that is the point of the split. The
 * turn cap needs a number, so it runs only when the owner chose one. The stall
 * rule needs no number, so it runs whenever the owner's Keep working armed the
 * goal, cap or no cap. Keep working runs with no cap by default (KC,
 * 2026-09-28), and a stall rule that also waited for a cap would leave every
 * such goal free to loop forever on the same finding: it is the one stop that
 * still holds when there is no number to stop at.
 */

import { sameFindingReworded } from './goal-finding.ts'
import type { GoalDid } from './goal-status.ts'

/** Three checks in a row that found the same thing is a stall. */
export const GOAL_STALL_STREAK = 3

/** An agent waiting for a job of its own is left alone for this many checks.
 *  Not for ever: a dev server is such a job too, and never ends. */
export const GOAL_JOB_CHECKS = 10

/** What the agent did before the newest checks. */
export interface GoalQuiet {
  /** Checks in a row it did nothing new before, and had no excuse. */
  checks: number
  /** Those of them it did nothing at all before: not even look again. */
  idle: number
  /** Checks it did nothing new before but had a job of its own running, since it last did something new. */
  excused: number
}

export function goalQuietAfter(quiet: GoalQuiet, { did, job }: { did: GoalDid; job: boolean }): GoalQuiet {
  if (did === 'new') return { checks: 0, idle: 0, excused: 0 }
  if (job && quiet.excused < GOAL_JOB_CHECKS) return { checks: 0, idle: 0, excused: quiet.excused + 1 }
  return { ...quiet, checks: quiet.checks + 1, idle: did === 'nothing' ? quiet.idle + 1 : 0 }
}

export type GoalStopKind = 'turn_cap' | 'no_progress'

export interface GoalStop {
  kind: GoalStopKind
  /** The daemon's own sentence, which the owner reads as the reason. */
  text: string
}

export interface GoalCapInput {
  /** Is a goal armed on this session right now. */
  armed: boolean
  /** Has a terminal verdict already landed (met or impossible). */
  closed: boolean
  /** Non sentinel goal_status records since the goal was armed. */
  checks: number
  /** The owner's turn cap for this mission, null when they chose none or
   *  Keep working is off. */
  turnCap: number | null
  /** Did the owner's Keep working arm this goal. False for a goal a person
   *  typed into their own terminal, which this daemon never stops. */
  keepWorking: boolean
  /** The not met reasons since the goal was armed, oldest first. */
  reasons: readonly string[]
  /** The checks in a row, up to the newest, that the agent did nothing new before
   *  (goalQuietAfter). Omitted when nobody looked: the
   *  words then decide alone, and a changed word may be the news. */
  quietChecks?: number
  /** The same for doing nothing at all. An agent that looks again may see that something changed without it, so its
   *  findings are read more carefully. */
  idleChecks?: number
}

/**
 * The comparable form of a judge's reason: trimmed, whitespace collapsed,
 * lowercased. This answers for the same SENTENCE. A judge hardly ever writes
 * one twice, so the same FINDING in other words is lib/goal-finding.ts's.
 */
export function normalizeGoalReason(raw: string): string {
  return String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/** How many of the most recent reasons say the same thing, newest backwards. */
export function sameReasonStreak(reasons: readonly string[]): number {
  if (reasons.length === 0) return 0
  const last = normalizeGoalReason(reasons[reasons.length - 1]!)
  let streak = 0
  for (let i = reasons.length - 1; i >= 0; i--) {
    if (normalizeGoalReason(reasons[i]!) !== last) break
    streak++
  }
  return streak
}

/**
 * Did the last three checks find the same thing.
 *
 * The same sentence three times is a stall whatever the agent did. In other
 * words it is one only when the agent did nothing new between the three: a
 * finding that reads alike after real work is an agent still trying, and that
 * is never stopped.
 */
function stalled({ reasons, quietChecks, idleChecks = 0 }: GoalCapInput): boolean {
  if (sameReasonStreak(reasons) >= GOAL_STALL_STREAK) return true
  if (reasons.length < GOAL_STALL_STREAK) return false
  if (quietChecks !== undefined && quietChecks < GOAL_STALL_STREAK - 1) return false
  return sameFindingReworded(reasons.slice(-GOAL_STALL_STREAK), idleChecks >= GOAL_STALL_STREAK - 1)
}

const capOf = (value: number | null): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null

/**
 * The stop this daemon takes, or null to keep going.
 *
 * The cap is answered before the stall, because the cap is the number the
 * owner chose and it is the one they will recognise on the card.
 */
export function decideGoalStop(input: GoalCapInput): GoalStop | null {
  if (!input.armed || input.closed) return null
  const cap = capOf(input.turnCap)
  // Neither an owner instruction nor a number: a goal a person typed.
  if (cap === null && input.keepWorking !== true) return null
  if (cap !== null && input.checks >= cap) {
    return { kind: 'turn_cap', text: `Stopped at ${cap} ${cap === 1 ? 'turn' : 'turns'}, the limit you set` }
  }
  if (stalled(input)) {
    return {
      kind: 'no_progress',
      text: `Stopped after ${GOAL_STALL_STREAK} checks with no progress`,
    }
  }
  return null
}
