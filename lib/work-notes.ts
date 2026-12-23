/**
 * THE LIVE WORK LINE, CLAUDE CODE SIDE (5 Dec 2026).
 *
 * While the agent works on what a person asked, BGOS draws ONE live line under
 * the chat with the real step it is on, in place of "{name} is working" or the
 * rotating "I'm still on it", and the answer replaces it. The server half is
 * BGOS #4658 (POST .../work-note, gated by the owner's level in Behavior), and
 * its controller names this plugin as a caller of the user scoped route. Hermes
 * (hermes_channel_bgos/work_notes.py) and Gobot (src/work-notes.ts) post notes
 * for their agent from tool activity; this daemon posted none, so a Claude Code
 * agent's asked work read as plain waiting. This file is the narrator, a port
 * of Gobot's with the same rules; lib/work-note-rail.ts decides which turns it
 * speaks for, and the hook rail in server.ts feeds it.
 *
 * What it promises, before the server's own gate even sees a note:
 *
 *   - ONLY A REAL STEP. A tool is mapped to a step kind (reading, writing the
 *     changes, running the tests, ...). A tool it cannot name honestly is no
 *     step, the same kind twice in a row is one step, and the sentence never
 *     echoes the tool's arguments (no file names, no commands, no secrets).
 *   - THE OWNER'S LEVEL, learned from the server's answer to every post. Once
 *     Off is known no note leaves; the level is learned with an EMPTY clear,
 *     which carries no words, and a learned Off is kept an hour, so Off sends
 *     at most one empty request an hour, not one per asked turn.
 *     Quieter (the default): only the big steps
 *     (writing, testing, building, installing, the web), at most one note a
 *     minute. More detail: every step, at most one every 10 seconds.
 *   - THE FLOOR, measured from the last note in this chat whatever the turn,
 *     with the first note held about 8 seconds into a turn so a quick answer
 *     gets none, and at most 12 notes a turn.
 *   - THE TURN ID on every note and on the clear, fresh per turn.
 *   - NO NOTE AFTER THE ANSWER. `endTurn` closes the turn, waits for a note in
 *     flight and then clears the line. The rail calls it when the reply tool
 *     posts to the turn's chat, and again (a no op by then) at Stop.
 *   - THE SAME CONTRACT AS GOBOT AND HERMES, pinned by
 *     test/fixtures/work-note-contract.json; CLAUDE_CODE_WORK_NOTE_EXTRAS
 *     names what this side adds.
 *
 * Best effort throughout: a failed post is logged and dropped, never retried,
 * never reaches the model and never blocks a turn.
 *
 * No em dashes or en dashes: these sentences reach the owner's screen.
 */

import { baseToolName } from './hook-events.ts'

export type NarrationLevel = 'off' | 'quiet' | 'detail'

const LEVELS: readonly NarrationLevel[] = ['off', 'quiet', 'detail']

export function isNarrationLevel(value: unknown): value is NarrationLevel {
  return typeof value === 'string' && (LEVELS as readonly string[]).includes(value)
}

/** The server's answer to a post or a clear (BGOS #4658). */
export interface WorkNoteAnswer {
  posted: boolean
  reason?: string
  level?: NarrationLevel | string
}

export interface WorkNotePost {
  assistantId: number
  chatId: number
  /** One sentence, or "" for the turn end clear. */
  text: string
  turnId: string
}

export type WorkNotePoster = (input: WorkNotePost) => Promise<WorkNoteAnswer>

/** Least time between two notes in one turn, per level (the server's own). */
export const WORK_NOTE_FLOOR_MS: Readonly<Record<'quiet' | 'detail', number>> = {
  quiet: 60_000,
  detail: 10_000,
}
/** Least time between the last note of one turn and the first of the next. */
export const WORK_NOTE_NEW_TURN_FLOOR_MS = 10_000
/** How far into a turn the first note waits, so a quick answer gets none. */
export const WORK_NOTE_FIRST_NOTE_MS = 8_000
/** At most this many notes a turn (the server's cap). */
export const WORK_NOTE_TURN_CAP = 12
/** How long a learned level is trusted before the next post learns it again. */
export const WORK_NOTE_LEVEL_TTL_MS = 5 * 60_000
/**
 * How long a learned Off is kept.
 * Learning a level costs an empty request, and under Off that request is the
 * only thing that leaves: one per asked turn would still tell the server when
 * each asked turn ran. Once Off is learned it is kept until a settings change
 * reaches the daemon; no such signal reaches this daemon today (it never reads
 * the agent row, and no socket event carries the level), so the hour bound
 * stands alone: an owner who turns the line back on sees it within the hour.
 * A Claude Code extra (Gobot and Hermes relearn Off like any level).
 */
export const WORK_NOTE_OFF_TTL_MS = 60 * 60_000
/** A chat that refused a note (403, no seat or no line) is left alone this long. */
export const WORK_NOTE_REFUSED_MS = 10 * 60_000
/** A server without the route (404) is left alone this long. */
export const WORK_NOTE_UNSUPPORTED_MS = 60 * 60_000
/**
 * After any other failure (a 500, a 429, no connection) no step is posted for
 * this long. Until the level is known every step asks the server for it, so a
 * failing server got one request per tool call. A Claude Code extra.
 */
export const WORK_NOTE_FAILED_MS = 60_000
/** The longest turn id the server stores. */
export const WORK_NOTE_MAX_TURN_ID = 64

export type WorkStepKind =
  | 'read'
  | 'search'
  | 'plan'
  | 'run'
  | 'edit'
  | 'test'
  | 'build'
  | 'install'
  | 'web'
  | 'browser'
  | 'data'
  | 'delegate'

/** One plain sentence per step kind: what the agent is doing, never the tool. Gobot's words, word for word. */
export const WORK_STEP_SENTENCE: Readonly<Record<WorkStepKind, string>> = {
  read: 'Reading through the files.',
  search: 'Searching for the relevant parts.',
  plan: 'Planning the steps.',
  run: 'Running a command.',
  edit: 'Writing the changes.',
  test: 'Running the tests.',
  build: 'Building the project.',
  install: 'Installing what the job needs.',
  web: 'Looking things up on the web.',
  browser: 'Working in the browser.',
  data: 'Checking the data.',
  delegate: 'Handing part of the work to a helper.',
}

/** The small steps Quieter leaves out: only the big turns of a job show. */
export const MINOR_WORK_STEPS: ReadonlySet<WorkStepKind> = new Set<WorkStepKind>(['read', 'search', 'plan', 'run'])

const SHELL_TOOLS = new Set(['bash', 'powershell', 'terminal', 'shell', 'exec', 'execute_code', 'run_command', 'process'])
const EDIT_TOOLS = new Set([
  'edit',
  'write',
  'multiedit',
  'notebookedit',
  'write_file',
  'edit_file',
  'patch',
  'apply_patch',
  'str_replace',
  'str_replace_editor',
])
const READ_TOOLS = new Set(['read', 'read_file', 'view', 'notebookread', 'cat'])
const SEARCH_TOOLS = new Set(['grep', 'glob', 'search', 'search_files', 'find', 'ls', 'list_files', 'list_directory'])
const WEB_TOOLS = new Set(['webfetch', 'websearch', 'web_fetch', 'web_search', 'web_extract', 'fetch'])
const PLAN_TOOLS = new Set(['todowrite', 'todo_write', 'todo', 'exitplanmode', 'taskcreate', 'taskupdate'])
const DELEGATE_TOOLS = new Set(['task', 'agent', 'delegate_task'])

// Match only the program and its leading arguments, never words in later
// arguments or shell fragments. The same patterns as Gobot and Hermes,
// pinned by test/work-note-contract.test.ts.
const TEST_RE =
  /^(?:(?:pytest|vitest|jest|mocha|unittest|tox|nox|phpunit|rspec)|(?:npx\s+(?:vitest|jest|mocha))|(?:python3?\s+-m\s+(?:pytest|unittest))|(?:(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?test(?::[^\s]+)?)|(?:(?:go|cargo|dotnet|mix|deno|make)\s+test))(?:\s|$)/
const INSTALL_RE =
  /^(?:(?:npm|yarn|pnpm|bun)\s+(?:install|i|add|ci)|pip3?\s+install|uv\s+(?:add|sync|pip\s+install)|poetry\s+(?:add|install)|apt(?:-get)?\s+install|brew\s+install|cargo\s+add|go\s+get)(?:\s|$)/
const BUILD_RE =
  /^(?:(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?build(?::[^\s]+)?|tsc|(?:cargo|go|docker)\s+build|(?:\.\/)?gradlew?|make)(?:\s|$)/
const DATA_RE = /^(?:psql|mysql|sqlite3|mongosh|redis-cli)(?:\s|$)/
const DATA_TOOL_RE = /(^|_)(sql|psql|postgres|db|database)(_|$)/

/**
 * The tool names and patterns the classifier reads, exported only so the
 * pinned contract (test/fixtures/work-note-contract.json) can compare them to
 * Gobot's and Hermes's. A change here fails that test until the fixture, Gobot
 * and Hermes move with it, or the name is listed below as a Claude Code extra.
 */
export const WORK_NOTE_TOOL_SETS: Readonly<Record<string, ReadonlySet<string>>> = {
  SHELL_TOOLS,
  EDIT_TOOLS,
  READ_TOOLS,
  SEARCH_TOOLS,
  WEB_TOOLS,
  PLAN_TOOLS,
  DELEGATE_TOOLS,
}
export const WORK_NOTE_PATTERNS: Readonly<Record<string, RegExp>> = {
  TEST_RE,
  INSTALL_RE,
  BUILD_RE,
  DATA_RE,
  DATA_TOOL_RE,
}

/**
 * What this plugin does on top of the shared contract, by name.
 * Everything else matches Gobot and Hermes word for word.
 *   - tools: Claude Code's own tool names (PowerShell on Windows, the task
 *     list tools), which the other channels never see;
 *   - mcp-prefix-read-off: an `mcp__<server>__` tool is read by its own name;
 *   - held-first-step: a step seen before the first note may go out is posted
 *     at that moment if the turn is still open (Gobot and Hermes drop it);
 *   - turn-ends-at-reply: the reply tool ends the turn on its chat
 *     (lib/work-note-rail.ts replied), where Gobot ends it at finalizeTurn;
 *   - off-kept-an-hour: WORK_NOTE_OFF_TTL_MS;
 *   - pause-after-a-failure: WORK_NOTE_FAILED_MS.
 */
export const CLAUDE_CODE_WORK_NOTE_EXTRAS = {
  tools: {
    SHELL_TOOLS: ['powershell'],
    PLAN_TOOLS: ['taskcreate', 'taskupdate'],
  },
  constants: {
    WORK_NOTE_OFF_TTL_MS,
    WORK_NOTE_FAILED_MS,
  },
  behaviors: ['mcp-prefix-read-off', 'held-first-step', 'turn-ends-at-reply', 'off-kept-an-hour', 'pause-after-a-failure'],
} as const

/**
 * The step a tool stands for, or null when it is not one this plugin can name
 * honestly (an unknown MCP tool, the daemon's own reply tools, an empty name).
 * An MCP tool is read by its own name, the `mcp__<server>__` prefix taken off.
 * `args` is read only to tell a test run, an install or a build from any other
 * command; it never reaches the sentence.
 */
export function classifyWorkStep(toolName: string, args?: string | null): WorkStepKind | null {
  const t = baseToolName(typeof toolName === 'string' ? toolName : '').trim().toLowerCase()
  if (t === '') return null
  const a = (typeof args === 'string' ? args : '').trim()
  if (SHELL_TOOLS.has(t) || t.startsWith('exec')) {
    if (TEST_RE.test(a)) return 'test'
    if (INSTALL_RE.test(a)) return 'install'
    if (BUILD_RE.test(a)) return 'build'
    if (DATA_RE.test(a)) return 'data'
    return 'run'
  }
  if (EDIT_TOOLS.has(t)) return 'edit'
  if (READ_TOOLS.has(t)) return 'read'
  if (SEARCH_TOOLS.has(t) || t.startsWith('search')) return 'search'
  if (WEB_TOOLS.has(t) || t.startsWith('web')) return 'web'
  if (t.startsWith('browser')) return 'browser'
  if (PLAN_TOOLS.has(t)) return 'plan'
  if (DELEGATE_TOOLS.has(t)) return 'delegate'
  if (DATA_TOOL_RE.test(t)) return 'data'
  return null
}

/** What `step` did, for logs and tests. Only "posted" put words on the line. */
export type WorkStepOutcome =
  | 'posted'
  | 'dropped'
  | 'failed'
  | 'no_turn'
  | 'not_a_step'
  | 'same_step'
  | 'too_early'
  | 'turn_cap'
  | 'too_soon'
  | 'off'
  | 'quiet_skips_small_steps'
  | 'refused'
  | 'unsupported'
  | 'paused'
  | 'busy'

export interface WorkNoteTurn {
  readonly assistantId: number
  readonly chatId: number
  id: string
  open: boolean
  /** Did this turn end without a Stop (Escape)? Asked when a held step is due. */
  readonly isOver: () => boolean
  startedAt: number
  posted: number
  /** A note of this turn reached the line, so the turn end must clear it. */
  notePosted: boolean
  lastKind: WorkStepKind | null
  /** When this turn last sent a note (reserved before the post goes out). */
  lastSentAt: number | null
  inflight: Promise<unknown> | null
  /**
   * The step seen before the first note may go out, shown at that moment if
   * the turn is still open (a 15 second test run that starts at 5 seconds
   * would otherwise never reach the line).
   */
  held: WorkStepKind | null
  /** Cancels the timer that posts `held`. */
  cancelHold: (() => void) | null
}

/** Runs `fn` after `ms`; returns a cancel. */
export type WorkNoteSchedule = (fn: () => void, ms: number) => () => void

const realSchedule: WorkNoteSchedule = (fn, ms) => {
  const timer = setTimeout(fn, ms)
  timer.unref?.()
  return () => clearTimeout(timer)
}

export interface WorkNoteNarratorOptions {
  /** Injectable clock, epoch ms. */
  now?: () => number
  /** Injectable timer for the held first step. */
  schedule?: WorkNoteSchedule
  /** Where a failed post is logged. */
  warn?: (message: string) => void
}

function statusOf(err: unknown): number | null {
  const e = err as { status?: unknown; response?: { status?: unknown } } | null
  const status = e?.status ?? e?.response?.status
  return typeof status === 'number' ? status : null
}

function key(chatId: number, assistantId: number): string {
  return `${chatId}:${assistantId}`
}

/**
 * One narrator per daemon. Each turn is an object its caller owns. The floor
 * and refusals are kept per chat AND agent; the level per agent (it is the
 * agent's setting).
 */
export class WorkNoteNarrator {
  private readonly post: WorkNotePoster
  private readonly now: () => number
  private readonly schedule: WorkNoteSchedule
  private readonly warn: (message: string) => void
  private readonly turns = new Set<WorkNoteTurn>()
  private readonly lastSentAt = new Map<string, number>()
  private readonly refusedUntil = new Map<string, number>()
  private readonly levels = new Map<number, { level: NarrationLevel; at: number }>()
  private readonly pending = new Set<Promise<unknown>>()
  private unsupportedUntil = 0
  private pausedUntil = 0
  private seq = 0

  constructor(post: WorkNotePoster, options: WorkNoteNarratorOptions = {}) {
    this.post = post
    this.now = options.now ?? (() => Date.now())
    this.schedule = options.schedule ?? realSchedule
    this.warn = options.warn ?? (() => {})
  }

  /** Remember the owner's level for an agent (also learned from answers). */
  setLevel(assistantId: number, level: NarrationLevel): void {
    this.levels.set(assistantId, { level, at: this.now() })
  }

  /**
   * A new asked turn starts. Returns the object owned by its caller. `isOver`
   * is asked once, when a held step is due: a turn stopped with Escape ends
   * without a word to this daemon. It must not throw.
   */
  beginTurn(assistantId: number, chatId: number, isOver: () => boolean = () => false): WorkNoteTurn {
    this.seq += 1
    const id = `claude-${chatId}-${this.seq}-${Math.random().toString(36).slice(2, 8)}`.slice(0, WORK_NOTE_MAX_TURN_ID)
    const turn: WorkNoteTurn = {
      assistantId,
      chatId,
      id,
      open: true,
      isOver,
      startedAt: this.now(),
      posted: 0,
      notePosted: false,
      lastKind: null,
      lastSentAt: null,
      inflight: null,
      held: null,
      cancelHold: null,
    }
    this.turns.add(turn)
    return turn
  }

  /**
   * A tool started in this turn. Decides whether it is a real step the owner
   * should see now and, when it is, posts one sentence. Never throws.
   */
  async step(turn: WorkNoteTurn, toolName: string, args?: string | null): Promise<WorkStepOutcome> {
    if (!turn.open) return 'no_turn'
    const { assistantId, chatId } = turn
    const k = key(chatId, assistantId)
    const now = this.now()
    if (now < this.unsupportedUntil) return 'unsupported'
    if (now < (this.refusedUntil.get(k) ?? 0)) return 'refused'
    const kind = classifyWorkStep(toolName, args)
    if (kind === null) return 'not_a_step'
    if (kind === turn.lastKind) return 'same_step'
    if (now - turn.startedAt < WORK_NOTE_FIRST_NOTE_MS) {
      this.hold(turn, kind, turn.startedAt + WORK_NOTE_FIRST_NOTE_MS - now)
      return 'too_early'
    }
    this.dropHold(turn)
    if (turn.posted >= WORK_NOTE_TURN_CAP) return 'turn_cap'
    if (turn.inflight) return 'busy'
    const run = this.decideAndPost(assistantId, chatId, k, turn, kind)
    this.track(turn, run)
    return run
  }

  /**
   * Keep the latest early step for the moment the first note may go out. A
   * small step does not replace a held big one: under Quieter it would put
   * nothing on the line, and the big step is the work the owner waits on.
   */
  private hold(turn: WorkNoteTurn, kind: WorkStepKind, ms: number): void {
    if (!(turn.held && MINOR_WORK_STEPS.has(kind) && !MINOR_WORK_STEPS.has(turn.held))) turn.held = kind
    if (turn.cancelHold) return
    turn.cancelHold = this.schedule(() => {
      turn.cancelHold = null
      const held = turn.held
      turn.held = null
      if (!held || !turn.open || turn.posted > 0 || turn.inflight) return
      if (turn.isOver()) {
        void this.endTurn(turn)
        return
      }
      const run = this.decideAndPost(turn.assistantId, turn.chatId, key(turn.chatId, turn.assistantId), turn, held)
      this.track(turn, run)
    }, ms)
  }

  private dropHold(turn: WorkNoteTurn): void {
    turn.held = null
    turn.cancelHold?.()
    turn.cancelHold = null
  }

  /**
   * The turn ended (the answer went out, or a new prompt replaced it). Closes
   * the turn so no later step posts, waits for a note in flight, then clears
   * the line when this turn put a note on it. Never throws.
   */
  async endTurn(turn: WorkNoteTurn): Promise<void> {
    if (!turn.open) return
    const { assistantId, chatId } = turn
    const k = key(chatId, assistantId)
    this.turns.delete(turn)
    turn.open = false
    this.dropHold(turn)
    if (turn.inflight) await turn.inflight.catch(() => undefined)
    if (!turn.notePosted) return
    const clear = this.send(assistantId, chatId, k, '', turn.id).then(() => undefined)
    this.pending.add(clear)
    void clear.finally(() => this.pending.delete(clear))
    await clear
  }

  /** Resolves when every post this narrator started has settled. */
  async settled(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending])
    }
  }

  /** Stand down: forget every turn. Nothing is sent. */
  dispose(): void {
    for (const turn of this.turns) {
      turn.open = false
      this.dropHold(turn)
    }
    this.turns.clear()
  }

  private track(turn: WorkNoteTurn, run: Promise<unknown>): void {
    turn.inflight = run
    this.pending.add(run)
    void run.finally(() => {
      this.pending.delete(run)
      if (turn.inflight === run) turn.inflight = null
    })
  }

  private freshLevel(assistantId: number): NarrationLevel | null {
    const known = this.levels.get(assistantId)
    if (!known) return null
    const ttl = known.level === 'off' ? WORK_NOTE_OFF_TTL_MS : WORK_NOTE_LEVEL_TTL_MS
    return this.now() - known.at < ttl ? known.level : null
  }

  private async decideAndPost(
    assistantId: number,
    chatId: number,
    k: string,
    turn: WorkNoteTurn,
    kind: WorkStepKind,
  ): Promise<WorkStepOutcome> {
    // Checked here, where a held step comes through too, and not when the step is held: the pause can be over by then.
    if (this.now() < this.pausedUntil) return 'paused'
    let level = this.freshLevel(assistantId)
    if (level === null) {
      // A note on the line keeps its level: its own answer refreshes it.
      // Otherwise learn the level with an EMPTY clear, which carries no words
      // and emits nothing when there is no note, so Off never sees a sentence.
      if (turn.notePosted) {
        level = this.levels.get(assistantId)?.level ?? 'quiet'
      } else {
        const probe = await this.send(assistantId, chatId, k, '', turn.id)
        if (probe !== 'ok') return probe
        level = this.levels.get(assistantId)?.level ?? 'quiet'
      }
    }
    if (level === 'off') return 'off'
    if (!turn.open) return 'no_turn'
    if (level === 'quiet' && MINOR_WORK_STEPS.has(kind)) return 'quiet_skips_small_steps'

    const now = this.now()
    if (turn.lastSentAt !== null) {
      if (now - turn.lastSentAt < WORK_NOTE_FLOOR_MS[level]) return 'too_soon'
    } else {
      const last = this.lastSentAt.get(k)
      const floor = Math.min(WORK_NOTE_FLOOR_MS[level], WORK_NOTE_NEW_TURN_FLOOR_MS)
      if (last !== undefined && now - last < floor) return 'too_soon'
    }

    // Reserve the slot before the post goes out: a dropped or failed note
    // still holds the floor, so nothing is retried early.
    turn.lastSentAt = now
    this.lastSentAt.set(k, now)
    let answer: WorkNoteAnswer | null = null
    const outcome = await this.send(assistantId, chatId, k, WORK_STEP_SENTENCE[kind], turn.id, (a) => {
      answer = a
    })
    if (outcome !== 'ok') return outcome
    const posted = (answer as WorkNoteAnswer | null)?.posted === true
    if (!posted) return 'dropped'
    turn.posted += 1
    turn.notePosted = true
    turn.lastKind = kind
    return 'posted'
  }

  /** One POST. Learns the level from the answer; maps errors to outcomes. */
  private async send(
    assistantId: number,
    chatId: number,
    k: string,
    text: string,
    turnId: string,
    onAnswer?: (answer: WorkNoteAnswer) => void,
  ): Promise<'ok' | 'failed'> {
    try {
      const answer = await this.post({ assistantId, chatId, text, turnId })
      if (isNarrationLevel(answer?.level)) this.setLevel(assistantId, answer.level)
      onAnswer?.(answer)
      return 'ok'
    } catch (err) {
      const status = statusOf(err)
      if (status === 403) {
        this.refusedUntil.set(k, this.now() + WORK_NOTE_REFUSED_MS)
      } else if (status === 404) {
        this.unsupportedUntil = this.now() + WORK_NOTE_UNSUPPORTED_MS
      } else {
        this.pausedUntil = this.now() + WORK_NOTE_FAILED_MS
      }
      this.warn(
        `work note post failed chat=${chatId} assistant=${assistantId} status=${status ?? 'none'} ` +
          `err=${err instanceof Error ? err.message : String(err)}`,
      )
      return 'failed'
    }
  }
}
