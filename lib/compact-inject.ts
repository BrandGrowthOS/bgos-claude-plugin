// ── Remote /compact injection (supervisor tmux path) ─────────────────────────
//
// The daemon is an MCP stdio child of the claude CLI process, so it cannot
// type into its parent's composer. When that CLI runs inside a tmux pane,
// `tmux send-keys` CAN type into the composer from the outside. This module
// is the ONLY place injection argv vectors are built, and it is structurally
// incapable of injecting anything except the fixed literals below:
//
//   - the injected command text comes exclusively from the frozen
//     INJECTABLE_LITERALS map, looked up by a TypeScript-narrowed key;
//     free strings (chat content, user input, backend payloads) can never
//     reach send-keys because no parameter accepts them
//   - the only other keys ever sent are the literal key names 'Enter' and,
//     for /steer, 'Escape' (buildInterruptSteps): fixed key names, never
//     text, so a steer's words go to the session as a channel message and
//     never through tmux
//
// SAFETY INVARIANT (tested in test/compact-inject.test.ts): EXACTLY ONE
// parameter carries chat-derived text into a key sequence, it is the owner's
// goal condition, and it is validated HERE and nowhere else. Stage 6 of the
// Mission program added it deliberately rather than by relaxing the rule: the
// owner's Keep working switch has to put `/goal <condition>` into the
// composer, and a native goal is the only thing on this channel that makes an
// agent keep working until a condition holds. Every other injected string is
// still a fixed literal looked up by a TypeScript-narrowed key, and no second
// parameter may be added. The owner's model and effort control (Route A) adds
// none: set_model and set_effort type only entries of the frozen MODEL_LITERALS,
// EXACT_MODEL_LITERALS and EFFORT_LITERALS tables, looked up by an exact own key, and anything else
// builds no argv at all. buildGoalSetInjectionSteps refuses (returns null,
// never throws) a condition that is empty, is more than one line, carries any
// control character, is longer than the runtime's own 4000 character cap, or
// begins with '/', because a condition beginning with a slash would type a
// DIFFERENT slash command into the composer. Target and socket identifiers
// come only from supervisor-set environment variables and are validated
// against strict character sets as defense in depth (argv exec means no shell
// is ever involved).
//
// Capability contract (documented for supervisors):
//   BGOS_TMUX_SESSION  tmux session (or any -t target spec) that hosts the
//                      claude CLI. Set by the supervisor that launches
//                      claude inside tmux. Presence turns the capability ON.
//   BGOS_TMUX_SOCKET   optional tmux socket NAME (tmux -L). Omit for the
//                      default socket.
//   auto-detect        when BGOS_TMUX_SESSION is absent but the daemon
//                      inherited TMUX + TMUX_PANE (claude itself runs in a
//                      tmux pane), the exact pane is targeted via the socket
//                      path from $TMUX. Zero supervisor changes needed.
//   BGOS_REMOTE_COMPACT=off  hard opt-out, wins over everything.

import { composerOf, noQuestionUnder, plainComposer,TITLED_RULE_RE, topsBox, withoutLooseRows } from './account-screen.mjs'
import { GOAL_CONDITION_MAX } from './goal-status.ts'

/** The runtime's own cap on a /goal condition, shared with the lane's mapper
 *  so both halves read one number. Re-exported because this file is where a
 *  caller building an injection asks about it. */
export { GOAL_CONDITION_MAX }

export const INJECTABLE_LITERALS = Object.freeze({
  compact: '/compact',
  /** Stops a native goal. FIXED, no parameter: clearing is the same keystroke
   *  whatever the goal was, so the cap, the stall rule, a pause and an
   *  abandon all send this one constant. */
  goalClear: '/goal clear',
} as const)

export type InjectableCommand = keyof typeof INJECTABLE_LITERALS

// ── Owner model and effort control (Route A, KC 2026-10-23) ──────────────────
//
// Two typed operations only, set_model and set_effort, and each can type
// nothing but one of the fixed literals below. The value on the wire is a
// LOOKUP KEY into a frozen table, never text: an own key of the table builds
// its literal, anything else builds no argv at all. So these add no chat
// derived parameter to the one this file allows (the goal condition), and no
// slash command or free text can reach the composer through them.
//
// The model table is the four approved family aliases; another family is a
// deliberate change here, after the host's own help names it. The effort table
// is the five ordinary levels. Ultra Code has no literal: no session native
// report this daemon can read tells it apart from xhigh, so it cannot be
// confirmed, and a setting that cannot be confirmed is not typed.

export const MODEL_LITERALS = Object.freeze({
  opus: '/model opus',
  sonnet: '/model sonnet',
  haiku: '/model haiku',
  fable: '/model fable',
} as const)

/** Exact ids supported by Claude Code 2.1.319 and later (see EXACT_MODEL_SINCE). No request text is interpolated. */
export const EXACT_MODEL_LITERALS = Object.freeze({
  'claude-fable-5-2': '/model claude-fable-5-2',
  'claude-fable-5-1': '/model claude-fable-5-1',
  'claude-fable-5': '/model claude-fable-5',
  'claude-opus-5-5': '/model claude-opus-5-5',
  'claude-opus-5': '/model claude-opus-5',
  'claude-opus-4-8': '/model claude-opus-4-8',
  'claude-opus-4-7': '/model claude-opus-4-7',
  'claude-opus-4-6': '/model claude-opus-4-6',
  'claude-opus-4-5': '/model claude-opus-4-5',
  'claude-opus-4-1': '/model claude-opus-4-1',
  'claude-opus-4-0': '/model claude-opus-4-0',
  'claude-sonnet-5-5': '/model claude-sonnet-5-5',
  'claude-sonnet-5': '/model claude-sonnet-5',
  'claude-sonnet-4-6': '/model claude-sonnet-4-6',
  'claude-sonnet-4-5': '/model claude-sonnet-4-5',
  'claude-sonnet-4-0': '/model claude-sonnet-4-0',
  'claude-3-7-sonnet': '/model claude-3-7-sonnet',
  'claude-3-5-sonnet': '/model claude-3-5-sonnet',
  'claude-haiku-5-5': '/model claude-haiku-5-5',
  'claude-haiku-4-5': '/model claude-haiku-4-5',
  'claude-3-5-haiku': '/model claude-3-5-haiku',
  'claude-mythos-5-1': '/model claude-mythos-5-1',
  'claude-mythos-5': '/model claude-mythos-5',
} as const)

/** Display names copied from the same installed CLI model registry. */
export const EXACT_MODEL_LABELS = Object.freeze({
  'claude-fable-5-2': 'Fable 5.2',
  'claude-fable-5-1': 'Fable 5.1',
  'claude-fable-5': 'Fable 5',
  'claude-opus-5-5': 'Opus 5.5',
  'claude-opus-5': 'Opus 5',
  'claude-opus-4-8': 'Opus 4.8',
  'claude-opus-4-7': 'Opus 4.7',
  'claude-opus-4-6': 'Opus 4.6',
  'claude-opus-4-5': 'Opus 4.5',
  'claude-opus-4-1': 'Opus 4.1',
  'claude-opus-4-0': 'Opus 4',
  'claude-sonnet-5-5': 'Sonnet 5.5',
  'claude-sonnet-5': 'Sonnet 5',
  'claude-sonnet-4-6': 'Sonnet 4.6',
  'claude-sonnet-4-5': 'Sonnet 4.5',
  'claude-sonnet-4-0': 'Sonnet 4',
  'claude-3-7-sonnet': 'Sonnet 3.7',
  'claude-3-5-sonnet': 'Sonnet 3.5',
  'claude-haiku-5-5': 'Haiku 5.5',
  'claude-haiku-4-5': 'Haiku 4.5',
  'claude-3-5-haiku': 'Haiku 3.5',
  'claude-mythos-5-1': 'Mythos 5.1',
  'claude-mythos-5': 'Mythos 5',
} as const)

/**
 * The first Claude Code release whose model registry carries an id, for ids
 * newer than 2.1.319 (read from the installed binaries on one machine,
 * 2026-11-12: claude-fable-5-2 is absent from 2.1.319 and present in 2.1.321
 * and 2.1.322). An id is offered only by a CLI at least this new: typing it
 * into an older one would be refused by the CLI.
 */
export const EXACT_MODEL_SINCE: Readonly<Partial<Record<keyof typeof EXACT_MODEL_LITERALS, string>>> = Object.freeze({
  'claude-fable-5-2': '2.1.321',
})

export function modelLiteral(value: unknown): string | null {
  if (isModelFamily(value)) return MODEL_LITERALS[value]
  return ownKey(EXACT_MODEL_LITERALS, value) ? EXACT_MODEL_LITERALS[value as keyof typeof EXACT_MODEL_LITERALS] : null
}

export const EFFORT_LITERALS = Object.freeze({
  low: '/effort low',
  medium: '/effort medium',
  high: '/effort high',
  xhigh: '/effort xhigh',
  max: '/effort max',
} as const)

export type ModelFamily = keyof typeof MODEL_LITERALS
export type EffortLevel = keyof typeof EFFORT_LITERALS

/** An own key of the table, compared exactly: no trim, no case folding, and
 *  never a prototype name such as toString or __proto__. */
function ownKey(table: object, value: unknown): boolean {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(table, value)
}

export function isModelFamily(value: unknown): value is ModelFamily {
  return ownKey(MODEL_LITERALS, value)
}

export function isEffortLevel(value: unknown): value is EffortLevel {
  return ownKey(EFFORT_LITERALS, value)
}

// tmux target specs: session names, window/pane ids (%5, @2, sess:1.0).
// No whitespace, no shell metacharacters.
const TARGET_RE = /^[@%A-Za-z0-9_.:-]+$/
// Socket NAME for -L (a filename component, not a path).
const SOCKET_NAME_RE = /^[A-Za-z0-9_.-]+$/
// Socket PATH from $TMUX (absolute path; no control chars).
// eslint-disable-next-line no-control-regex
const SOCKET_PATH_RE = /^\/[^\0\n]+$/

export interface TmuxTarget {
  /** tmux target spec passed to -t (session name or pane id). */
  target: string
  /** Socket selector args: ['-L', name], ['-S', path], or []. */
  socketArgs: readonly string[]
  /** How the target was determined (for logs). */
  source: 'env-session' | 'tmux-pane'
}

/**
 * Detect the remote-compact capability from the environment. Returns null
 * when the capability is OFF (no supervisor contract, not inside tmux, or
 * explicitly disabled).
 */
export function resolveTmuxTarget(
  env: Record<string, string | undefined> = process.env,
): TmuxTarget | null {
  if ((env.BGOS_REMOTE_COMPACT ?? '').toLowerCase() === 'off') return null
  const session = env.BGOS_TMUX_SESSION
  if (session !== undefined && session !== '') {
    if (!TARGET_RE.test(session)) return null
    const socket = env.BGOS_TMUX_SOCKET
    if (socket !== undefined && socket !== '' && !SOCKET_NAME_RE.test(socket)) {
      return null
    }
    return {
      target: session,
      socketArgs: socket ? ['-L', socket] : [],
      source: 'env-session',
    }
  }
  // Auto-detect: the CLI (our parent) runs inside a tmux pane, so this
  // process inherited TMUX (socket_path,server_pid,session_id) and
  // TMUX_PANE (%N). Targeting the exact pane is MORE precise than a session
  // name (a session's active pane can change; a pane id cannot).
  const tmux = env.TMUX
  const pane = env.TMUX_PANE
  if (tmux && pane && /^%\d+$/.test(pane)) {
    const socketPath = tmux.split(',')[0] ?? ''
    if (!SOCKET_PATH_RE.test(socketPath)) return null
    return { target: pane, socketArgs: ['-S', socketPath], source: 'tmux-pane' }
  }
  return null
}

/**
 * Probe argv: exits 0 when the target pane/session exists. display-message
 * resolves ANY target spec (has-session only accepts sessions, so it cannot
 * probe a pane id).
 */
export function buildProbeArgs(t: TmuxTarget): string[] {
  return ['tmux', ...t.socketArgs, 'display-message', '-p', '-t', t.target, 'ok']
}

// The model control transaction already verifies a styled capture (including
// its exact switch dialog). The other controls use a plain composer capture.
type ExpectedPane = { approvedPane: string } | { composer: string; afterSubmit?: boolean }

export { noQuestionUnder,TITLED_RULE_RE, topsBox }

function tmuxCommandIndex(argv: readonly string[]) {
  return argv[1] === '-L' || argv[1] === '-S' ? 3 : 1
}

/** A command that can press a key, by itself or in tmux's own one step (untilQuestion). */
export function isTmuxKeyCommand(argv: readonly string[]): boolean {
  return ['send-keys', 'if-shell'].includes(argv[tmuxCommandIndex(argv)]!)
}

/** A turn that runs redraws its spinner and its reply several times a second, above the message box. The key goes
 *  into the box: both reads must show a known pane, with the box and its footer the same, cell for cell. */
function sameBox(before: string, after: string): boolean {
  const [a, b] = [composerOf(before, true), composerOf(after, true)]
  return a !== null && b !== null && a.box === b.box
}

/** Whether the box holds exactly the line this sequence typed, wrapped onto more rows: a goal condition can be
 *  wider than the box. Only the blanks where a row ends may differ. */
function holdsWrapped(pane: string, typed: string): boolean {
  const rows = (composerOf(pane, true)?.draft ?? '').split('\n').map((row) => row.trim())
  if (rows.length < 2) return false
  let rest = typed.trim()
  for (const row of rows) {
    if (!row || !rest.startsWith(row)) return false
    rest = rest.slice(row.length).trimStart()
  }
  return !rest
}

/** Capture again after every delay. No automatic Enter without the literal
 * this sequence typed, even if a new dialog has no recognizable heading. */
export async function guardedTmux(argv: string[], run: (args: string[]) => Promise<string>, expected?: ExpectedPane): Promise<string> {
  if (!isTmuxKeyCommand(argv)) return run(argv)
  const command = tmuxCommandIndex(argv)
  if (argv[command] !== 'send-keys') throw new Error('not a key of its own')
  if (argv[command + 1] !== '-t' || !argv[command + 2]) throw new Error('missing tmux target')
  const styled = expected && 'approvedPane' in expected
  const capture = [...argv.slice(0, command), 'capture-pane', '-p', ...(styled ? ['-e'] : []), '-t', argv[command + 2]!]
  const pane = await run(capture)
  const plain = styled ? pane.replace(/\x1b\[[0-9;:]*m/g, '') : pane
  const typed = expected && 'composer' in expected ? expected.composer : ''
  const composer = plainComposer(plain) ?? (typed && holdsWrapped(plain, typed) ? typed : null)
  if (expected && 'approvedPane' in expected) {
    if (withoutLooseRows(pane) !== withoutLooseRows(expected.approvedPane)) throw new Error('model control pane changed')
    if (composer === null) {
      // Model controls also have a verified five-row switch dialog.
      const { isModelSwitchDialog, isEffortSwitchDialog } = await import('./model-effort-pane.ts')
      const dialog = plain.trim()
      if (argv.at(-1) !== 'Enter' || dialog.split(/\r?\n/).filter(row => row.trim()).length !== 5 ||
          !(isModelSwitchDialog(dialog) || ['low', 'medium', 'high', 'xhigh', 'max'].some(level => isEffortSwitchDialog(dialog, level)))) {
        throw new Error('account screen or unreadable pane')
      }
    }
  } else {
    if (expected?.afterSubmit && composer === '') return ''
    if (composer === null || composer !== (expected?.composer ?? '') || (argv.at(-1) === 'Enter' && !expected?.composer)) {
      throw new Error('account screen or expected composer not visible')
    }
  }
  const again = await run(capture)
  if (again !== pane && !(styled ? withoutLooseRows(again) === withoutLooseRows(pane) : sameBox(pane, again))) throw new Error('tmux pane changed')
  const guarded = untilQuestion(argv, command, styled ? again.replace(/\x1b\[[0-9;:]*m/g, '') : again)
  if (!guarded) return run(argv)
  if ((await run(guarded)).trim() === KEPT) throw new Error('account screen came up')
  return ''
}

/** The headings of Claude Code's account question and its confirmation (lib/account-screen.mjs), and what tmux says when it kept a key for one. */
const QUESTION_HEADS = ['This session belongs to another account', 'Started as another account', 'Copy this session to ']
const KEPT = 'kept'

/**
 * The same key, sent by tmux only while none of those headings stands on another row than in `seen`, the pane read last: its server looks
 * and sends in one step, and the question's first row is "Exit Claude Code", so an Enter or an Escape that met it would end the session.
 * A heading quoted in the chat stands where it was. Typed text (`-l --`) goes out the same way: what its letters would choose on the
 * question is not known. Null for a target with more than a name in it, which this command line does not carry, and for any other shape.
 */
function untilQuestion(argv: string[], command: number, seen: string): string[] | null {
  const [, , target, ...keys] = argv.slice(command)
  if (!/^[=%@$\w:.-]+$/.test(target!)) return null
  const text = keys.length === 3 && keys[0] === '-l' && keys[1] === '--' && !/[\r\n\0]/.test(keys[2]!)
  if (!text && (keys.length !== 1 || !/^[A-Za-z]+(?:-[A-Za-z])?$/.test(keys[0]!))) return null
  // In single quotes tmux changes nothing; a quote of the text itself stands in double ones.
  const sent = text ? `-l -- ${keys[2]!.split("'").map((part) => `'${part}'`).join(`"'"`)}` : keys[0]
  const rows = seen.split(/\r?\n/)
  const at = QUESTION_HEADS.map((head) => rows.findIndex((row) => row.includes(head)) + 1)
  const same = `#{==:${QUESTION_HEADS.map((head) => `#{C:${head.trim()}}`).join(' ')},${at.join(' ')}}`
  return [...argv.slice(0, command), 'if-shell', '-F', '-t', target!, same, `send-keys -t ${target} ${sent}`, `display-message -p ${KEPT}`]
}

export interface InjectionStep {
  argv: string[]
  expected?: ExpectedPane
  /** Milliseconds to wait BEFORE running this step. */
  delayMsBefore: number
}

/**
 * Build the exact key-injection sequence for an allow-listed command:
 *   1. type the fixed literal (send-keys -l disables key-name lookup, so the
 *      text is typed verbatim, never interpreted as key names)
 *   2. Enter to run it (the CLI's slash menu has the fully-typed command as
 *      its top match, so Enter executes it)
 *   3. a second Enter after a beat: if the composer treated the text as a
 *      bracketed paste and the literal is still present. Skip it once the
 *      composer is empty.
 */
export function buildInjectionSteps(
  t: TmuxTarget,
  command: InjectableCommand,
): InjectionStep[] {
  const literal: string = INJECTABLE_LITERALS[command]
  if (typeof literal !== 'string') {
    throw new Error(`not an injectable command: ${String(command)}`)
  }
  return typeSteps(t, literal)
}

/**
 * The three steps that type one line into the composer and submit it.
 *
 * The `--` is what makes the text SAFE to parameterise: without it tmux reads
 * a payload beginning with a dash as a flag of send-keys, so a condition like
 * "-r must still be handled" would be swallowed or refused. The fixed literals
 * never hit that (both begin with a slash) and they carry the separator too,
 * so there is one argv shape in this file rather than two.
 */
function typeSteps(t: TmuxTarget, literal: string): InjectionStep[] {
  const base = ['tmux', ...t.socketArgs, 'send-keys', '-t', t.target]
  return [
    { argv: [...base, '-l', '--', literal], delayMsBefore: 0 },
    { argv: [...base, 'Enter'], delayMsBefore: 400, expected: { composer: literal } },
    { argv: [...base, 'Enter'], delayMsBefore: 400, expected: { composer: literal, afterSubmit: true } },
  ]
}

/**
 * Interrupt the running turn: ONE Escape key into the pane, nothing else.
 *
 * Fixed, no parameter beyond the target, so it adds nothing to the one chat
 * derived parameter this file allows. A single Escape, never two: on an idle
 * CLI a second Escape clears the composer's draft and a double tap opens the
 * rewind menu, while one Escape on an idle CLI changes nothing (probed on a
 * real session, lib/steer.ts). No `-l`: here the argument IS a key name.
 */
export function buildInterruptSteps(t: TmuxTarget): InjectionStep[] {
  return [
    {
      argv: ['tmux', ...t.socketArgs, 'send-keys', '-t', t.target, 'Escape'],
      delayMsBefore: 0,
    },
  ]
}

/**
 * set_model and set_effort: the fixed literal, then ONE Enter.
 *
 * One, not the two the compact and goal sequences send: the proposal's own
 * warning is that a second Enter can accept a different item of an
 * interactive model menu, and the confirmation transaction reports a literal
 * that was typed and never submitted rather than pressing again. Null for any
 * value outside the frozen table, before an argv exists.
 */
export function buildSetModelInjectionSteps(t: TmuxTarget, family: unknown): InjectionStep[] | null {
  const literal = modelLiteral(family)
  return literal === null ? null : settingSteps(t, literal)
}

/** Only the transaction's exact Switch model dialog gate may send this key. */
export function buildModelSwitchConfirmArgs(t: TmuxTarget): string[] {
  return ['tmux', ...t.socketArgs, 'send-keys', '-t', t.target, 'Enter']
}

export function buildSetEffortInjectionSteps(t: TmuxTarget, level: unknown): InjectionStep[] | null {
  if (!isEffortLevel(level)) return null
  return settingSteps(t, EFFORT_LITERALS[level])
}

function settingSteps(t: TmuxTarget, literal: string): InjectionStep[] {
  const base = ['tmux', ...t.socketArgs, 'send-keys', '-t', t.target]
  return [
    { argv: [...base, '-l', '--', literal], delayMsBefore: 0 },
    { argv: [...base, 'Enter'], delayMsBefore: 400 },
  ]
}

/**
 * One BSpace per character of `literal`: removes exactly what settingSteps
 * typed, and nothing else, when the cursor sits right after it. Only key
 * names, never text; the control sends it only after a fresh read shows the
 * cursor right after the literal at the composer's end
 * (lib/model-effort-control.ts, REVIEW-275 L5, round 2 L1).
 */
export function buildClearTypedArgs(t: TmuxTarget, literal: string): string[] {
  return ['tmux', ...t.socketArgs, 'send-keys', '-t', t.target, ...Array.from(literal, () => 'BSpace')]
}

/**
 * The separator of PANE_STATE_FORMAT. Never a tab: a tmux client with no UTF-8 locale (an agent
 * whose tmux a launchd job started has no LANG) prints every character of a display -p answer
 * outside printable ASCII as `_`, so `%7<tab>/dev/ttys012` came back as `%7_/dev/ttys012` (board row
 * c502fb7b). A colon is printable, and no field of the format can hold one (a pane id, a /dev path,
 * digits). The same separator as lib/agent-windows.mjs TMUX_FIELD_SEPARATOR.
 */
export const PANE_STATE_SEPARATOR = ':'

/** The pane format lib/model-effort-pane.ts parsePaneState reads, fields joined by PANE_STATE_SEPARATOR. */
export const PANE_STATE_FORMAT = ['#{pane_id}', '#{pane_tty}', '#{pane_dead}', '#{pane_in_mode}', '#{pane_pid}', '#{cursor_x}', '#{cursor_y}', '#{cursor_flag}'].join(PANE_STATE_SEPARATOR)

/** Read only: the pane's id, terminal, liveness, tmux mode and process. */
export function buildPaneStateArgs(t: TmuxTarget): string[] {
  return ['tmux', ...t.socketArgs, 'display-message', '-p', '-t', t.target, PANE_STATE_FORMAT]
}

/** Read only: the visible screen with its styling (-e), so a dimmed
 *  placeholder can be told from a typed draft. */
export function buildPaneCaptureArgs(t: TmuxTarget): string[] {
  return ['tmux', ...t.socketArgs, 'capture-pane', '-p', '-e', '-t', t.target]
}

// Any C0 or C1 control character, DEL included. A composer line is one line of
// printable text; anything else is either a second line or a terminal escape,
// and neither belongs in a key sequence.
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/

/**
 * The ONE parameterised literal in this file: type `/goal <condition>` into
 * the composer.
 *
 * Returns null for a condition this daemon will not type, and never throws,
 * because the callers are a socket handler and a transcript poll and a throw
 * in either takes something larger down. Null is a complete answer: the caller
 * tells the owner it could not arm the goal, and nothing half typed is ever
 * sent, because the refusal happens before the first argv exists.
 *
 * The rules, and why each one is here:
 *
 *   empty or whitespace only  the runtime refuses it and the owner would see
 *                             a goal called nothing
 *   more than one line        the first Enter would submit a fragment and the
 *                             rest would be typed into the next prompt
 *   any control character     a terminal escape typed into the composer is a
 *                             different kind of instruction entirely
 *   longer than 4000          the runtime's own cap, so a longer one is
 *                             rejected after it has already been typed
 *   begins with '/'           the whole reason this parameter is allowed at
 *                             all is that it cannot become another command
 */
export function buildGoalSetInjectionSteps(
  t: TmuxTarget,
  condition: string,
): InjectionStep[] | null {
  const line = goalSetText(condition)
  return line === null ? null : typeSteps(t, line)
}

/**
 * The exact line the goal lane types for a condition (`/goal <condition>`, trimmed), or null when it types none. The
 * daemon records this line with the private turn tracker before it types it (noteOwnGoal): the CLI runs it as a
 * prompt of the turn it lands in, and that prompt is the daemon's own keystrokes, not anyone's message.
 */
export function goalSetText(condition: unknown): string | null {
  if (typeof condition !== 'string') return null
  const trimmed = condition.trim()
  if (trimmed === '') return null
  if (trimmed.length > GOAL_CONDITION_MAX) return null
  if (CONTROL_CHAR_RE.test(trimmed)) return null
  if (trimmed.startsWith('/')) return null
  return `/goal ${trimmed}`
}

/**
 * Every prompt the CLI hands UserPromptSubmit for that typed line (the CLI as of 2026-11-28, docs/evidence/2026-11-29-privturn):
 * the line itself when the session is idle, and its own `Goal set: <condition>` when the line lands while a turn runs
 * (it queues the command and injects that notice into the running turn). Empty when the lane types nothing.
 */
export function goalSetPrompts(condition: unknown): string[] {
  const line = goalSetText(condition)
  return line === null ? [] : [line, `Goal set: ${line.slice('/goal '.length)}`]
}
