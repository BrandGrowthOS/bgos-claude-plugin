/**
 * The goal lane's pure mapper (stage 6 of the BGOS Mission program).
 *
 * Claude Code's own /goal is a session scoped Stop hook plus one piece of app
 * state, and the verdict it produces is in NO hook payload: the Stop input
 * schema carries hook_event_name, stop_hook_active, last_assistant_message,
 * background_tasks and session_crons and nothing else, and the goal checker
 * runs as a SECOND hook in the same Stop batch. The hook is a WAKE and the
 * session transcript is the SOURCE. This module is the reading half: a chunk
 * of transcript in, typed records out, then a small state machine that turns
 * those records into the effects the daemon shell writes onto the mission.
 *
 * Like ./hook-events.ts it is pure and total. No I/O, no clock, no network, no
 * chat id, and it NEVER throws: a transcript line is untrusted input arriving
 * from another process, and a mapper that throws takes the lane down with it.
 *
 * The five shapes, every one of them verbatim from the stage 6 gate (four
 * captured live, the fifth read out of the emitter in the binary):
 *
 *   set sentinel     { type:'goal_status', met:false, sentinel:true, condition }
 *   clear sentinel   { type:'goal_status', met:true,  sentinel:true, condition }
 *   check, not met   { type:'goal_status', met:false, condition, reason }
 *   terminal, met    { type:'goal_status', met:true,  condition, reason,
 *                      iterations, durationMs, tokens }
 *   terminal, failed { type:'goal_status', met:false, failed:true, condition,
 *                      reason, iterations, durationMs, tokens }
 *
 * `sentinel: true` marks a STATE TRANSITION, armed or released, never an
 * evaluation, and only a terminal row carries iterations, durationMs or
 * tokens. A not met check reports no turns and no time at all, which is why
 * the lane counts its own checks and why nothing here invents an elapsed time.
 *
 * Three rules this file exists to hold:
 *
 * 1. REDACT BEFORE YOU CLIP, the same rule ./hook-events.ts states at :22. A
 *    judge reason quotes the tool output it read, so a real key can land in
 *    one; clipping first can slice a token in half and hand the scanner a
 *    value its pattern no longer matches, which is how a secret ships.
 * 2. THE CONDITION IS THE LANE KEY, so it is capped and never redacted. A set
 *    is matched to its own checks by that exact text, and a masked condition
 *    would stop matching the goal it names. It is the owner's own words, the
 *    same trust level as a mission title.
 * 3. A VERDICT BELONGS TO THE GOAL THAT IS ARMED. A record whose condition is
 *    not the open lane's is ignored rather than adopted: adopting one would
 *    attach a verdict from a goal this daemon never armed to this owner's
 *    mission.
 *
 * Two more things are read beside those rows, because the lane has to act on
 * them and no goal_status row says them:
 *
 *   WORK. The agent's own tool calls between two checks. A finding that reads
 *   like the last one is a stall only when nothing was done in between
 *   (lib/goal-cap.ts).
 *   WHO CLEARED IT. A cleared sentinel looks the same whoever caused it. The
 *   CLI also clears a goal by itself, when the login fails, the context is
 *   full or the credit is spent, and it says so in an informational row right
 *   after the sentinel. A `/goal clear` typed while a turn runs, the only way
 *   a model can type one, leaves the bare sentinel and nothing more (both
 *   driven on 2.1.358). So a clear is a person's unless the CLI owns up to it.
 */

import { createHash } from 'node:crypto'

import { clipForWire, redactForWire } from './hook-events.ts'

/** The runtime's own cap on a /goal condition. */
export const GOAL_CONDITION_MAX = 4000

/**
 * What the lane types behind the owner's words. By it Claude Code's own judge ends the goal once every open mini goal
 * waits on somebody, so nothing has to be typed for that. The mission is named, or the marks of another one in the same
 * session count; and it "still has open" goals, or one with none left ends here too.
 */
export const goalRestWords = (missionId: number | string): string =>
  `, or stop when mission #${missionId} still has open mini goals and every one of them is marked as waiting on somebody`
const REST_RE = new RegExp(`${goalRestWords('\\d+')}$`)
/** A goal in the words its mission has it by. `rest`: the mission whose goalRestWords this lane typed behind them. */
export interface GoalWords {
  condition: string
  rest?: number
}
/** Its full line, as Claude Code has it. Two goals are the same one only when these are equal. */
export const goalTyped = ({ condition, rest }: GoalWords): string => condition + (rest === undefined ? '' : goalRestWords(rest))
/** The goal of a full line. The ending is taken off only where this lane typed it (`rests`): an owner can write it too. */
export const goalOwnWords = (typed: string, rests: readonly GoalWords[]): GoalWords =>
  rests.find((goal) => goalTyped(goal) === typed) ?? { condition: typed }
/** It ends like a line of this lane, whoever wrote it. */
export const goalEndsInRest = (typed: string): boolean => REST_RE.test(typed)

/** The backend's MissionVerdictInputDto.reason limit. */
export const GOAL_REASON_MAX = 240

/** The backend's MissionFeedEntryInputDto.text limit. The shell composes the
 *  feed line ("Not yet: <reason>") and clips it with this; the cap lives here
 *  so both halves of the lane read one number. */
export const GOAL_FEED_TEXT_MAX = 200

/** The longest finding compared with the one before it (lib/goal-cap.ts). A
 *  real one runs to 1200 characters, and the 240 of the card cut off the end,
 *  where two findings that start alike say what differs. */
export const GOAL_FINDING_MAX = 4000

/** Saying how things stand, or noting it down for later, is not work, however new the words. */
const TALK =
  /^(?:mcp__(?:.*_)?bgos__(?:edit_message|react|withdraw_ask|call_owner|channel_ack|set_status|set_goal_waiting)|PushNotification|ScheduleWakeup|TodoWrite|ToolSearch)$/

/** Talk that can be the work itself: briefing other agents, running a meeting, asking the owner one thing after another.
 *  It is new when it goes to somebody new or says something new; how it is sent is neither. */
const MESSAGE = /^mcp__(?:.*_)?bgos__(?:send_to_peer|meeting_reply|ask_user_input)$/
const HOW_SENT: ReadonlySet<string> = new Set([
  'parent_message_id', 'wait_for_reply', 'wait_seconds', 'timeout_seconds', 'turn_state', 'next_speaker_id', 'yield_only',
])

/** A reply is how an agent that waits says so, each time in new words. So only the chat it goes to counts, and not the
 *  first one of a goal. */
const REPLY = /^mcp__(?:.*_)?bgos__reply$/
const REPLY_MARK = 'reply to '

/** So many different calls of one goal are remembered; an older one made again reads as new. */
const CALLS_KEPT = 200

/** What of a call makes it this one: all it was given, but of a shell command not the line that describes it, which is
 *  written anew each time, and of a message only whom it goes to and what it says. */
function callInput(name: string, input: unknown): string {
  if (!isRecord(input)) return JSON.stringify(input) ?? ''
  if ((name === 'Bash' || name === 'PowerShell') && typeof input.command === 'string') return input.command
  if (REPLY.test(name)) return String(input.chat_id)
  if (!MESSAGE.test(name)) return JSON.stringify(input)
  // An id comes as a number or as text.
  const said = Object.entries(input).filter(([key]) => !HOW_SENT.has(key)).map(([key, value]) => [key, typeof value === 'number' ? String(value) : value])
  return JSON.stringify(said)
}

/** One call, short enough to keep: the same one gives the same mark. */
function callMark(name: string, input: unknown): string {
  const kind = REPLY.test(name) ? REPLY_MARK : ''
  return kind + createHash('sha256').update(`${kind || name}\n${callInput(name, input)}`).digest('base64').slice(0, 16)
}

export type GoalRecordKind = 'set' | 'cleared' | 'check' | 'met' | 'impossible'

export interface GoalStatusRecord {
  kind: GoalRecordKind
  /** The goal's full line, capped, never masked. See rule 2. */
  condition: string
  /** The judge's words, redacted then clipped. Null on both sentinels. */
  reason: string | null
  /** The same words, redacted and whole (to GOAL_FINDING_MAX). */
  finding: string | null
  /** The runtime's own turn count. Terminal rows only. */
  iterations: number | null
  /** The runtime's own elapsed time. Terminal rows only. */
  durationMs: number | null
  tokens: number | null
  /** The judge said that only the goal's own stop rule was met, and not its work. */
  byStopRule: boolean
  /** The transcript row's own timestamp, in epoch ms, or 0 when unreadable. */
  at: number
}

/** The agent's own tool calls on one transcript line. */
export interface GoalWorkRecord {
  kind: 'work'
  /** A mark for each (callMark), talk left out: none when it only talked. */
  calls: string[]
  at: number
}

/** The CLI said it cleared the goal itself, after an error it cannot get past. */
export interface GoalGivenUpRecord {
  kind: 'given_up'
  at: number
}

export type GoalLaneRecord = GoalStatusRecord | GoalWorkRecord | GoalGivenUpRecord

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const intOrNull = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null

/**
 * One transcript line in, one goal record or null out. NEVER throws.
 *
 * A row is read only when it is an `attachment` entry whose attachment type is
 * `goal_status` and which is not a sidechain row: a goal is a main loop Stop
 * hook, so a sidechain row carrying one would be a subagent's transcript
 * replayed into ours (./resting.ts:318 skips sidechain activity for the same
 * reason).
 */
export function parseGoalStatusLine(line: string): GoalStatusRecord | null {
  let entry: unknown
  try {
    entry = JSON.parse(String(line ?? '').trim())
  } catch {
    return null
  }
  if (!isRecord(entry)) return null
  if (entry.type !== 'attachment') return null
  if (entry.isSidechain === true) return null
  const attachment = entry.attachment
  if (!isRecord(attachment)) return null
  if (attachment.type !== 'goal_status') return null
  const rawCondition = attachment.condition
  if (typeof rawCondition !== 'string') return null

  const met = attachment.met === true
  const sentinel = attachment.sentinel === true
  const failed = attachment.failed === true
  const kind: GoalRecordKind = sentinel
    ? met
      ? 'cleared'
      : 'set'
    : failed
      ? 'impossible'
      : met
        ? 'met'
        : 'check'

  const rawReason = attachment.reason
  const masked = typeof rawReason === 'string' && rawReason !== '' ? redactForWire(rawReason) : null
  const reason = masked === null ? null : clipForWire(masked, GOAL_REASON_MAX)
  const finding = masked === null ? null : clipForWire(masked, GOAL_FINDING_MAX)

  const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) || 0 : 0

  return {
    kind,
    condition: clipForWire(rawCondition, GOAL_CONDITION_MAX),
    reason,
    finding,
    iterations: intOrNull(attachment.iterations),
    durationMs: intOrNull(attachment.durationMs),
    tokens: intOrNull(attachment.tokens),
    byStopRule: attachment.unfinished === true,
    at,
  }
}

const GIVEN_UP = 'Goal cleared after an unrecoverable error'

/** The other two rows the lane reads, or null. NEVER throws. */
function parseGoalSideLine(line: string): GoalWorkRecord | GoalGivenUpRecord | null {
  // Most of a transcript is neither, so the words are looked for first.
  const work = line.includes('"tool_use"')
  if (!work && !line.includes(GIVEN_UP)) return null
  let entry: unknown
  try {
    entry = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(entry) || entry.isSidechain === true) return null
  const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) || 0 : 0
  if (entry.type === 'system') {
    return entry.subtype === 'informational' && typeof entry.content === 'string' && entry.content.startsWith(GIVEN_UP)
      ? { kind: 'given_up', at }
      : null
  }
  if (entry.type !== 'assistant' || !isRecord(entry.message) || !Array.isArray(entry.message.content)) return null
  const made = entry.message.content.filter((block) => isRecord(block) && block.type === 'tool_use')
  if (made.length === 0) return null
  const calls = made.filter(({ name }) => !TALK.test(String(name))).map(({ name, input }) => callMark(String(name), input))
  return { kind: 'work', calls, at }
}

/**
 * Every goal record in a chunk of transcript, oldest first, with the agent's
 * work and the CLI giving up in their places between them.
 *
 * Unparsable lines are skipped, which is normal at a live file's tail, and a
 * record older than `sinceMs` is dropped. That floor is what makes a bounded
 * startup re-read safe: a resumed session replays its parent's rows with their
 * ORIGINAL timestamps, and completing a mission off a goal that closed
 * yesterday is exactly the failure this lane must not have. A row with no
 * readable timestamp reads as 0 and is therefore dropped by any real floor.
 */
export function extractGoalRecords(chunk: string, sinceMs: number): GoalLaneRecord[] {
  const out: GoalLaneRecord[] = []
  for (const line of String(chunk ?? '').split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const record = parseGoalStatusLine(trimmed) ?? parseGoalSideLine(trimmed)
    if (!record) continue
    if (record.at < sinceMs) continue
    out.push(record)
  }
  return out
}

// ── The lane ─────────────────────────────────────────────────────────────────

export type GoalVerdict = 'not_yet' | 'met' | 'impossible'

/** Before a check the agent made no call at all, only calls it had made for this goal before (or talk), or a new one. */
export type GoalDid = 'nothing' | 'again' | 'new'

export interface GoalLaneState {
  /** The goal that is armed, or null when none is. */
  condition: string | null
  rest?: number
  setAt: number | null
  /** Non sentinel records since the current set. The runtime does not report
   *  its own iterations until the goal closes, so this is the honest live
   *  "check n", and it is the number the cap is held against. */
  checks: number
  lastReason: string | null
  lastVerdict: GoalVerdict | null
  /** True once a terminal row landed: the goal is over but the condition is
   *  remembered, so a clear sentinel that follows it is not a second event. */
  closed: boolean
  /** The calls the agent made for this goal, each kept once. An agent that
   *  waits makes the same one again and again; one that works makes new ones. */
  calls: readonly string[]
  /** What it did since the last check, or since the set. */
  did: GoalDid
  /** The full line of the goal that was cleared last and none set since: the
   *  one the CLI means when it then says it gave up. */
  lastCleared: string | null
}

export function emptyGoalLane(): GoalLaneState {
  return {
    condition: null,
    setAt: null,
    checks: 0,
    lastReason: null,
    lastVerdict: null,
    closed: false,
    calls: [],
    did: 'nothing',
    lastCleared: null,
  }
}

interface GoalChecked {
  condition: string
  verdict: 'not_yet'
  reason: string
  /** The whole finding, for the comparison with the ones before it. */
  finding: string
  check: number
  /** What the agent did since the check before. */
  did: GoalDid
  at: number
}

export type GoalEffect = GoalWords & (
  /** `adopted`: no set was read, a check named the goal (applyGoalRecords' `adopt`). */
  | { kind: 'goal_set'; condition: string; at: number; adopted?: true }
  /** `own`: nobody else cleared it. The caller says so of a clear this daemon typed, from its own lines (lib/goal-hold.ts). */
  | { kind: 'goal_cleared'; condition: string; at: number; own?: boolean }
  | ({ kind: 'goal_check' } & GoalChecked)
  /** A check that ended the goal, because every open mini goal waits. It is not done. */
  | ({ kind: 'goal_rests' } & GoalChecked)
  | {
      kind: 'goal_met'
      condition: string
      reason: string
      check: number
      iterations: number | null
      durationMs: number | null
      tokens: number | null
      at: number
    }
  | {
      kind: 'goal_impossible'
      condition: string
      reason: string
      check: number
      iterations: number | null
      durationMs: number | null
      tokens: number | null
      at: number
    }
)

/** A goal the runtime let go of. `cli`: the CLI has just said the clear noted
 *  before was its own doing, so nobody typed it. */
export interface GoalClearNote {
  condition: string
  by: 'typed' | 'cli'
  /** It happened just before the effect at this place in the list. */
  before: number
}

const isOpen = (state: GoalLaneState): boolean => state.condition !== null && !state.closed

/**
 * Fold a batch of records into the lane, returning the new state and the
 * effects the shell writes onto the mission.
 *
 * The lane keys on the full line of a goal and never on a clear. A superseding goal
 * emits only a new set sentinel and no clear for the one it replaced (the
 * runtime records that as "superseded" in telemetry and appends nothing
 * else), so a state machine that waits for a cleared row before accepting a
 * new set hangs forever. A set with a different line closes the lane that
 * was open first, so the mission it owned stops collecting verdicts; a set
 * with the SAME line is that lane re-armed and closes nothing.
 *
 * The check ordinal on a terminal effect is the runtime's own `iterations`
 * when it reported one, and the lane's own count otherwise. Nothing here
 * derives a time: `durationMs` is the runtime's or it is null.
 *
 * `clears` are the goals that were let go of, for the caller to hold back
 * (lib/goal-hold.ts GoalHold). They are noted apart from the effects because
 * a clear counts also for a goal set before this daemon started, whose lane
 * was never open here.
 *
 * `adopt` is that same daemon's other half. It started in the middle of a
 * goal, the set is behind its floor, and without this every check after it is
 * ignored: no line on the card, no turn cap and no stall stop. A check is only
 * ever written for the goal the runtime holds, so the first one opens the lane.
 * Given a full line, only a check of that goal does.
 *
 * `waits`: every open mini goal of its mission waits, as its last frame said. A judge that forgets to say that only the
 * stop rule was met does not make a waiting mission done.
 * `rests`: the goals this lane typed with goalRestWords (goalOwnWords).
 */
export function applyGoalRecords(
  state: GoalLaneState,
  records: readonly GoalLaneRecord[],
  { adopt = false, waits = false, rests = [] }: { adopt?: boolean | string; waits?: boolean; rests?: readonly GoalWords[] } = {},
): { next: GoalLaneState; effects: GoalEffect[]; clears: GoalClearNote[] } {
  let next: GoalLaneState = { ...state }
  const effects: GoalEffect[] = []
  const clears: GoalClearNote[] = []
  const open = (goal: GoalWords, at: number): void => {
    next = { ...emptyGoalLane(), ...goal, setAt: at }
  }
  const held = (): GoalWords => ({ condition: next.condition!, ...(next.rest === undefined ? {} : { rest: next.rest }) })
  const isHeld = (line: string): boolean => next.condition !== null && goalTyped(held()) === line

  for (const record of records) {
    switch (record.kind) {
      case 'set': {
        const goal = goalOwnWords(record.condition, rests)
        if (isOpen(next) && !isHeld(record.condition)) {
          // The same words, now with our ending or now without it: nobody cleared them.
          const again = next.condition === goal.condition && (next.rest === undefined || goal.rest === undefined)
          effects.push({ kind: 'goal_cleared', ...held(), at: record.at, ...(again ? { own: true } : {}) })
        }
        open(goal, record.at)
        effects.push({ kind: 'goal_set', ...goal, at: record.at })
        break
      }

      case 'work': {
        const made = record.calls.filter((call) => !next.calls.includes(call))
        const isReply = (call: string) => call.startsWith(REPLY_MARK)
        const firstChat = next.calls.some(isReply) ? undefined : made.find(isReply)
        next = {
          ...next,
          did: next.did === 'new' || made.some((call) => call !== firstChat) ? 'new' : 'again',
          calls: [...next.calls, ...made].slice(-CALLS_KEPT),
        }
        break
      }

      case 'given_up': {
        if (next.lastCleared === null) break
        clears.push({ condition: goalOwnWords(next.lastCleared, rests).condition, by: 'cli', before: effects.length })
        next = { ...next, lastCleared: null }
        break
      }

      case 'cleared': {
        if (next.condition !== null && (next.closed || !isHeld(record.condition))) break
        const goal = goalOwnWords(record.condition, rests)
        clears.push({ condition: goal.condition, by: 'typed', before: effects.length })
        if (next.condition !== null) effects.push({ kind: 'goal_cleared', ...goal, at: record.at })
        next = { ...emptyGoalLane(), lastCleared: record.condition }
        break
      }

      case 'check': {
        // A verdict that was still out when its goal was cleared opens nothing, unless that goal is being set again.
        const mayAdopt = adopt === record.condition || (adopt === true && record.condition !== next.lastCleared)
        if (mayAdopt && next.condition === null) {
          const { calls, did } = next
          open(goalOwnWords(record.condition, rests), record.at)
          next = { ...next, calls, did }
          effects.push({ kind: 'goal_set', ...held(), at: record.at, adopted: true })
        }
        if (!isOpen(next) || !isHeld(record.condition)) break
        const checks = next.checks + 1
        const reason = record.reason ?? ''
        effects.push({
          kind: 'goal_check',
          ...held(),
          verdict: 'not_yet',
          reason,
          finding: record.finding ?? reason,
          check: checks,
          did: next.did,
          at: record.at,
        })
        next = { ...next, checks, lastReason: reason, lastVerdict: 'not_yet', did: 'nothing' }
        break
      }

      case 'met':
      case 'impossible': {
        if (!isOpen(next) || !isHeld(record.condition)) break
        const checks = next.checks + 1
        const check =
          record.iterations !== null && record.iterations > 0 ? record.iterations : checks
        const reason = record.reason ?? ''
        if (record.kind === 'met' && next.rest !== undefined && (record.byStopRule || waits)) {
          effects.push({
            kind: 'goal_rests', ...held(), verdict: 'not_yet', reason, finding: record.finding ?? reason,
            check: checks, did: next.did, at: record.at,
          })
          next = { ...next, checks, lastReason: reason, lastVerdict: 'not_yet', closed: true }
          break
        }
        effects.push({
          kind: record.kind === 'met' ? 'goal_met' : 'goal_impossible',
          ...held(),
          reason,
          check,
          iterations: record.iterations,
          durationMs: record.durationMs,
          tokens: record.tokens,
          at: record.at,
        })
        next = {
          ...next,
          checks,
          lastReason: reason,
          lastVerdict: record.kind === 'met' ? 'met' : 'impossible',
          closed: true,
        }
        break
      }
    }
  }

  return { next, effects, clears }
}
