/**
 * When the goal lane leaves a Keep working goal alone.
 *
 * Every write to a mission sends a frame, and a frame that says "Keep working
 * is on" used to type the goal back whenever none was running. That is right
 * for a goal the runtime dropped and wrong in the two cases here:
 *
 *   IDLE. Every open goal of the mission waits on somebody. The agent has
 *   nothing to do, so a loop that asks "are you done" after every turn only
 *   burns turns: one such mission was asked 25 times in 44 minutes, others 144
 *   to 268 times a day. The server's own wakes go quiet by the same rule.
 *   A goal that runs when this begins is ended by Claude Code itself: the
 *   lane types it with that rule behind it (./goal-status.ts goalRestWords).
 *
 *   HELD. Somebody typed `/goal clear`, or this daemon just stopped the goal
 *   itself. The switch on the mission still reads on, because a typed clear
 *   never reaches the server and a stop needs a moment to, so the next frame
 *   undid both.
 *
 * Decisions are pure. What is kept is one small file: the typed clears, the
 * lines this daemon typed that are not answered yet, and what each mission
 * last said. Without it a restarted daemon forgets that somebody cleared the
 * goal, or takes its own clear for theirs, and then nothing works again.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { INJECTABLE_LITERALS, goalSetKeys } from './compact-inject.ts'
import { goalRestWords, goalTyped, type GoalWords } from './goal-status.ts'
import type { MissionFrame } from './mission-events.ts'
import type { MissionSnapshot } from './missions.ts'
import { agentStateDir } from './update-readiness.ts'

const isOpenMission = (mission: MissionSnapshot): boolean =>
  mission.status === 'active' || mission.status === 'paused'

/** Has open goals, and every one of them is marked as waiting on somebody. */
export function allGoalsWaiting(mission: Pick<MissionSnapshot, 'miniGoals'>): boolean {
  const open = (mission.miniGoals ?? []).filter((goal) => !goal.done)
  return open.length > 0 && open.every((goal) => goal.waiting != null)
}

// ── What the last frame of a mission said ────────────────────────────────────

export interface GoalMissionNote {
  keepWorking: boolean
  turnCap: number | null
  /** Its goals and which are done. A change is progress, whatever a checker
   *  says; a waiting mark is not in it, because marking is not progress. */
  done: string
  /** The open goals the owner said go for though all of them wait, or null. */
  goAnyway: string | null
  paused: boolean
}

interface MissionFrameFacts {
  frame: MissionFrame
  mission: MissionSnapshot
  selfAuthored: boolean
}

const moreTurns = (before: number | null, now: number | null): boolean =>
  now === null ? before !== null : before === null || now > before

/**
 * The note after one frame. A waiting mission runs all the same once its OWNER
 * acts: Resume, Keep working turned off and on, or more turns. That go lasts
 * while the same goals are open and waiting, or the frame of the very first
 * check would take it back.
 */
export function goalMissionNoteAfter(
  before: GoalMissionNote | null,
  { frame, mission, selfAuthored }: MissionFrameFacts,
): GoalMissionNote {
  const keepWorking = mission.keepWorking === true
  const turnCap = mission.turnCap ?? null
  const goals = mission.miniGoals ?? []
  const open = goals.filter((goal) => !goal.done).map((goal) => goal.id).join(' ')
  const acted =
    (frame === 'mission_resumed' && !selfAuthored) ||
    (before !== null && keepWorking && (!before.keepWorking || moreTurns(before.turnCap, turnCap)))
  const go = allGoalsWaiting(mission) && (acted || before?.goAnyway === open)
  return {
    keepWorking,
    turnCap,
    done: goals.map((goal) => `${goal.id}${goal.done ? ' done' : ''}`).join(', '),
    goAnyway: go ? open : null,
    paused: mission.status === 'paused',
  }
}

// ── The hold ─────────────────────────────────────────────────────────────────

export interface GoalHold {
  /** Null for a goal cleared before any frame named its mission. */
  missionId: number | null
  condition: string
  /** The turn limit when it was held; undefined when no frame had said. */
  turnCap?: number | null
  why: 'cleared' | 'stopped'
  /** A stop only: the server's own time of recording it. */
  asOf?: string
}

/** One session holds one goal, so this many missions held at once is plenty. */
export const GOAL_HOLDS_MAX = 16

export const goalHeldBack = (holds: readonly GoalHold[], missionId: number): boolean =>
  holds.some((hold) => hold.missionId === missionId)

const sameGoal = (a: GoalHold, b: GoalHold): boolean =>
  a.missionId === null || b.missionId === null ? a.condition === b.condition : a.missionId === b.missionId

export function goalHoldsWith(holds: readonly GoalHold[], hold: GoalHold): GoalHold[] {
  return [...holds.filter((other) => !sameGoal(other, hold)), hold].slice(-GOAL_HOLDS_MAX)
}

/** The holds without this one: a hold of the same goal for the other reason stays. */
export function goalHoldsWithout(holds: readonly GoalHold[], hold: GoalHold): GoalHold[] {
  return holds.filter((other) => other.why !== hold.why || !sameGoal(other, hold))
}

/**
 * The holds after one mission frame. A hold ends when the owner turns Keep
 * working on again, which reaches this daemon as a frame with the switch off
 * or with more turns, and when the mission changes: another Done when line, or
 * closed. A Resume does not end it: the owner's next message after a Stop
 * writes one too.
 */
export function goalHoldsAfterFrame(
  holds: readonly GoalHold[],
  { frame, mission, condition, capBefore }: {
    frame: MissionFrame
    mission: MissionSnapshot
    condition: string | null
    /** The turn limit the frame before this one said, also when an earlier daemon read it. */
    capBefore?: number | null
  },
): GoalHold[] {
  return holds.flatMap((hold): GoalHold[] => {
    if (hold.missionId === null) {
      if (hold.condition !== condition) return [hold]
      // The same words in a mission made since are somebody starting it.
      if (frame === 'mission_created') return []
    } else if (hold.missionId !== mission.id) return [hold]
    const turnCap = mission.turnCap ?? null
    if (!isOpenMission(mission) || mission.keepWorking !== true || hold.condition !== condition) return []
    const had = hold.turnCap === undefined ? capBefore : hold.turnCap
    if (had !== undefined && moreTurns(had, turnCap)) return []
    // The server recorded the stop, switch off, at `asOf`. On in a later write
    // is the owner turning it on, though the frame in between was missed.
    if (hold.why === 'stopped' && Date.parse(mission.updatedAt ?? '') > Date.parse(hold.asOf ?? '')) return []
    return [{ ...hold, missionId: mission.id, turnCap: hold.turnCap === undefined ? turnCap : hold.turnCap }]
  })
}

// ── The lines this daemon typed ──────────────────────────────────────────────

/**
 * One `/goal` line of this daemon that the transcript has not answered yet.
 * The CLI answers lines in the order they were typed, so the ones before an
 * answered line are over. That order is what tells this daemon's own clear
 * from a person's: a clear that finds no goal is never answered, and a line
 * can wait behind a turn for hours, so neither a count nor a clock can.
 */
/** `condition` is the goal it sets, or the one that ran when it was typed to clear it. */
export interface GoalOwnLine extends GoalWords {
  kind: 'set' | 'clear'
  /** A clear of the daemon's own stop. The switch goes off with it, so this one still counts after a restart. */
  stop?: true
  /** Typed before this daemon started. */
  earlier?: true
  /** It waits for its turn in the composer and is not typed yet, so nothing that is read can be its answer. */
  due?: true
}

const GOAL_LINES_MAX = 16

/** Two clears in a row find one goal, so they get one answer and are one line here. */
export function goalLinesWith(lines: readonly GoalOwnLine[], line: GoalOwnLine): GoalOwnLine[] {
  const last = lines.at(-1)
  if (line.kind !== 'clear' || last?.kind !== 'clear') return [...lines, line].slice(-GOAL_LINES_MAX)
  // One an earlier daemon typed may be gone, so this daemon waits for its own.
  return last.earlier === true ? [...lines.slice(0, -1), line] : [...lines]
}

/** After the set of this full line was read. Somebody else's says nothing about the lines of this daemon. Those of an
 *  earlier one end with it: they were typed at a goal that is gone now. */
export function goalLinesAfterSet(lines: readonly GoalOwnLine[], typed: string): GoalOwnLine[] {
  const at = lines.findIndex((line) => line.kind === 'set' && goalTyped(line) === typed && line.due !== true)
  return at >= 0 ? lines.slice(at + 1) : lines.filter((line) => line.earlier !== true)
}

/** After a clear was read: was it one of these, and what is left. */
export function goalLinesAfterClear(lines: readonly GoalOwnLine[]): { own: boolean; lines: GoalOwnLine[] } {
  const at = lines.findIndex((line) => line.kind === 'clear' && line.due !== true)
  return { own: at >= 0, lines: lines.filter((_, i) => i !== at) }
}

/** After a goal ended by itself: a clear typed for it meanwhile finds none. One behind a set of it still to come does. */
export function goalLinesAfterEnd(lines: readonly GoalOwnLine[], condition: string): GoalOwnLine[] {
  const again = lines.findIndex((line) => line.kind === 'set' && line.condition === condition)
  return lines.filter((line, i) => line.kind !== 'clear' || line.condition !== condition || (again >= 0 && i > again))
}

// ── The file ─────────────────────────────────────────────────────────────────

/** A folder of its own, for the reason lib/held-limit-store.ts gives. */
export function goalHoldFilePath(home: string, assistantId: string | number | null | undefined): string {
  return join(agentStateDir(home, assistantId) ?? join(home, '.bgos-agent', 'unknown'), 'goal-hold', 'goal-hold.json')
}

/** What outlives this daemon. */
export interface GoalKept {
  holds: readonly GoalHold[]
  lines: readonly GoalOwnLine[]
  /** The goals this lane types with goalRestWords, newest last. Nobody else's ending is taken off (goalOwnWords). */
  rests: readonly GoalWords[]
  /** What the last frame of each open mission said, newest last. */
  notes: ReadonlyArray<GoalMissionNote & { id: number }>
  /** The words that are typed and had no Enter yet. A restart can come in between, and the line that then stands in the
   *  composer is this daemon's own and nobody else's. */
  left: string | null
}

/** What is typed for a line, by the builder that types it, or null where it types nothing. Words on disk that are not
 *  exactly these are not ours: ours are deleted where they stand. */
const keysOf = ({ kind, condition, rest }: GoalOwnLine): string | null =>
  kind === 'clear' ? INJECTABLE_LITERALS.goalClear : goalSetKeys(condition, rest === undefined ? '' : goalRestWords(rest))

const isId = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0
const isText = (v: unknown): v is string => typeof v === 'string' && v !== ''
const isCap = (v: unknown): v is number | null => v === null || typeof v === 'number'

function readKept(path: string): GoalKept {
  let raw: Record<string, unknown> = {}
  try {
    raw = JSON.parse(readFileSync(path, 'utf8')) ?? {}
  } catch {
    /* none yet, or broken: nothing is held */
  }
  const each = <T>(key: string, read: (row: Record<string, unknown>) => T | null): T[] =>
    (Array.isArray(raw[key]) ? (raw[key] as unknown[]) : []).flatMap((row) => {
      const one = typeof row === 'object' && row !== null ? read(row as Record<string, unknown>) : null
      return one === null ? [] : [one]
    }).slice(-GOAL_HOLDS_MAX)
  const kept: GoalKept = {
    holds: each('holds', ({ missionId, condition, turnCap }): GoalHold | null =>
      isText(condition) && (missionId === null || isId(missionId))
        ? { missionId, condition, turnCap: isCap(turnCap) ? turnCap : undefined, why: 'cleared' } : null),
    lines: each('lines', ({ kind, condition, rest, stop }): GoalOwnLine | null => {
      if ((kind !== 'clear' && kind !== 'set') || !isText(condition)) return null
      const line: GoalOwnLine = { kind, condition, ...(isId(rest) ? { rest } : {}), ...(stop === true ? { stop } : {}), earlier: true }
      return keysOf(line) === null ? null : line
    }),
    rests: each('rests', ({ condition, rest }): GoalWords | null =>
      isText(condition) && isId(rest) && keysOf({ kind: 'set', condition, rest }) !== null ? { condition, rest } : null),
    notes: each('notes', ({ id, keepWorking, turnCap, done, goAnyway, paused }) =>
      isId(id) && isCap(turnCap) && typeof done === 'string'
        ? {
            id, keepWorking: keepWorking === true, turnCap, done,
            goAnyway: typeof goAnyway === 'string' ? goAnyway : null, paused: paused === true,
          } : null),
    left: null,
  }
  const { left } = raw
  return isText(left) && kept.lines.some((line) => keysOf(line) === left) ? { ...kept, left } : kept
}

export interface GoalHoldStore {
  current(): GoalKept
  move(next: Partial<GoalKept>): void
}

/** Open the store: the file is read now, once. Never throws. A stop is not
 *  written: the server has it a moment later. */
export function openGoalHoldStore(path: string): GoalHoldStore {
  let kept = readKept(path)
  const onDisk = ({ holds, lines, rests, notes, left }: GoalKept): string =>
    JSON.stringify({
      holds: holds.filter((hold) => hold.why === 'cleared'),
      lines: lines.map(({ kind, condition, rest, stop }) => ({ kind, condition, rest, stop })),
      rests,
      notes,
      left,
    })
  let written = onDisk(kept)
  return {
    current: () => kept,
    move(next) {
      kept = { ...kept, ...next }
      const text = onDisk(kept)
      if (text === written) return
      written = text
      try {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        writeFileSync(`${path}.tmp`, text, { mode: 0o600 })
        renameSync(`${path}.tmp`, path)
      } catch {
        /* held in memory all the same: a full disk must not break the lane */
      }
    },
  }
}
