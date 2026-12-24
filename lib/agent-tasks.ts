/**
 * Task Threads: the agent's two tools, prepare_task and update_task.
 *
 * A task is one record the agent prepares for its owner. The server keeps it,
 * makes its link and counts how many are offered in a morning; the owner opens
 * it in the app. This file checks the server's limits before the network, sends
 * the two calls and reads the answer back as the server's own words: its line,
 * then its link, then the id. It never builds a link, and it never repeats what
 * the model wrote, so a secret the server masked stays masked. What the server
 * says is bounded too: one short line with nothing hidden and no tag in it, and
 * one link, to this task in the owner's own chat, or none. Every word of the
 * server or of a task goes to the model through plain(), a thread's too.
 *
 * Nothing here is listed, told or served until the server says it has tasks
 * (createServerTasksSwitch: `agentTasks: true` in its capabilities reply).
 *
 *   prepare_task  POST  integrations/assistants/:assistantId/tasks
 *   update_task   PATCH integrations/assistants/:assistantId/tasks/:taskId
 *
 * Who may call them is decided before this file: server.ts admits both through
 * the private turn gate every tool that writes for the owner passes
 * (requirePrivateTurn), and a thread's own session reaches update_task only
 * while that thread's turn runs (lib/thread-lanes.ts). What is left here is the
 * one thing the gate only names: a shared person's verified turn is theirs, and
 * only the owner has tasks.
 *
 * Both calls answer 200 with {ok, line, ...}. Beside ok: false a `code` may
 * say that no correction helps (TaskStop); this file then sends nothing more in
 * that turn, whatever the model does. A 404 is a server from before tasks. A
 * 429 is waited out once, for as long as the answer says, and the call goes out
 * again only while the turn it belongs to still runs.
 *
 * Erasable TypeScript only (no enums, no parameter properties).
 */

import type { BoundedFetchCall } from './bounded-fetch.ts'
import { errorBodyText } from './error-body.ts'

export const PREPARE_TASK = 'prepare_task'
export const UPDATE_TASK = 'update_task'

// ── The server's limits, in characters after trimming ────────────────────────

const KEY_MAX = 64
const TITLE_MAX = 80
const LINE_MAX = 200
const STATUS_WORD_MAX = 40
const REASONING_MAX = 4_000
const CLOSED_NOTE_MAX = 200
const STEPS_MAX = 12
const QUESTION_TEXT_MAX = 200
const QUESTION_CONTEXT_MAX = 300
const QUESTION_MORE_MAX = 1_500
const QUESTION_NOTE_MAX = 200
const OPTIONS_MIN = 2
const OPTIONS_MAX = 4
const OPTION_DESCRIPTION_MAX = 200
const CREATE_STATES = ['needs_you', 'working']
const UPDATE_STATES = ['needs_you', 'working', 'done', 'done_elsewhere', 'out_of_date']

/** A 429 that asks for a longer wait than this is not waited for: the turn goes on without the call. */
export const TASK_WAIT_MAX_SECONDS = 90

// ── What the model reads ─────────────────────────────────────────────────────

export const TASK_OWNER_ONLY = 'Only your owner has tasks, and this turn is not your owner\'s, so nothing was sent. Answer the person in words instead.'
const UNAVAILABLE_CREATE = 'Tasks are not available yet on this server, so nothing was saved. Offer your owner the suggestion in plain words instead, with no link, and do not call this tool again in this turn.'
/** An update comes from an agent that did the work: there is nothing to offer, only to tell. */
const UNAVAILABLE_UPDATE = 'Tasks are not available on this server now, so the update was not saved. Say in your answer how the work stands, and do not call this tool again in this turn.'
const BUSY = 'The server is taking no more task calls from you right now, so nothing was saved. Go on with your work and do not call this tool again in this turn.'
const NOT_ACCEPTED = 'The server did not accept this agent\'s connection for tasks, so nothing was saved. Do not call this tool again in this turn.'
const TURN_ENDED = 'The turn this call belonged to ended while the server made it wait, so nothing was saved.'

/** Added to the server's own sentence when it refuses. */
const REFUSED_UPDATE = 'Do not send the same update again.'
const REFUSED_CREATE = 'Correct it and call once more with the same key, or offer it in plain words with no link.'
const REFUSED_CREATE_OVER = 'Offer it in plain words with no link, and do not call prepare_task for it again in this turn.'
const STOP_CREATE = 'Offer it in plain words with no link, and do not call this tool again in this turn.'
const STOP_UPDATE = 'Do not call this tool again in this turn.'
const STOP_DAY = 'Do not call prepare_task again in this turn.'
/** A call that is not sent, because the server's stop holds in this turn. */
const HELD_OFF = 'Nothing was sent: the server takes no tasks from you in this turn.'
const HELD_DAY = 'Nothing was sent: you made the most tasks one day may have. Offer it in plain words with no link, and do not call prepare_task again in this turn.'

/** A refusal no correction helps: tasks_off stops both tools for the rest of the turn, day_limit stops prepare_task. */
export type TaskStop = 'tasks_off' | 'day_limit'
/**
 * An older server sends no `code`, so there each stop is known by the server's
 * own words (backend/src/task-threads: TASKS_OFF, assertMayWrite, assertOpens
 * and the refusals in create). One it words anew reads as a refusal to correct.
 */
const OFF_WORDS = new RegExp(`^(?:${[
  'Tasks are not switched on here\\.',
  'Your owner has Personal assistant switched off,',
  'A task opens in a thread, and your connector does not run threads now\\.',
  'Tasks are for your owner only,',
  'Your owner has no chat with you yet\\.',
  'You no longer work for this owner\\.',
].join('|')})`)
const DAY_WORDS = /^You made \d+ tasks today, the most in one day\./

/** No answer to read. The request may have arrived, so the same one may go out again: it changes nothing twice. */
const lost = (why: string, create: boolean): string => create
  ? `${why}, so the task may exist already. Call prepare_task once more with the same key: the same key never makes a second task.`
  : `${why}, so the update may be saved already. Send the same update once more.`
const NO_ANSWER = 'The server\'s answer did not arrive'
const SERVER_ERROR = 'The server answered with an error'
const UNREADABLE = 'The server\'s answer could not be read'

const text = (description: string, maxLength: number, minLength = 1) => ({ type: 'string', minLength, maxLength, description })
const orNull = (description: string, maxLength: number) => ({ type: ['string', 'null'], maxLength, description })

const FIELDS = {
  title: text('What the task is, on one line.', TITLE_MAX),
  line: text('One sentence with what matters most.', LINE_MAX),
  statusWord: orNull('A short word for a task you are working on that waits, such as "Waits for Thursday" or "On hold".', STATUS_WORD_MAX),
  dueAt: { type: ['string', 'null'], description: 'When it is due: a date and time with its time zone, such as 2026-12-18T12:00:00+04:00.' },
  steps: {
    type: 'array',
    maxItems: STEPS_MAX,
    description: 'The steps of the work, in order.',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: text('The step, in a few words.', TITLE_MAX),
        done: { type: 'boolean', description: 'true once the step is done.' },
        goalId: { type: ['integer', 'null'], description: 'The id of the mini goal this step is, with missionId. Its done then comes from the mission.' },
      },
      required: ['title'],
    },
  },
  question: {
    type: ['object', 'null'],
    additionalProperties: false,
    description: 'The decision you need from your owner.',
    properties: {
      text: text('The question.', QUESTION_TEXT_MAX),
      context: orNull('A line under the question.', QUESTION_CONTEXT_MAX),
      more: orNull('Longer detail your owner can open. Markdown.', QUESTION_MORE_MAX),
      note: orNull('A line under the options.', QUESTION_NOTE_MAX),
      options: {
        type: 'array',
        minItems: OPTIONS_MIN,
        maxItems: OPTIONS_MAX,
        description: '2 to 4 options. Exactly one is recommended.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            title: text('The option.', TITLE_MAX),
            description: orNull('What you will do when they pick it. Needed on the one you recommend.', OPTION_DESCRIPTION_MAX),
            recommended: { type: 'boolean', description: 'true on the one option you recommend.' },
          },
          required: ['title'],
        },
      },
    },
    required: ['text', 'options'],
  },
  reasoning: orNull('Why you advise this and what you checked. Needed with a question. Markdown.', REASONING_MAX),
  boardRow: {
    type: ['object', 'null'],
    additionalProperties: false,
    description: 'The board row this task stands for. The task is done when the row reaches doneStatus.',
    properties: {
      board: { type: 'string', description: 'The board.' },
      row: { type: 'string', description: 'The row, by its id or short key.' },
      doneStatus: { type: 'string', description: 'The status that means done on that board.' },
    },
    required: ['board', 'row', 'doneStatus'],
  },
  missionId: { type: ['integer', 'null'], description: 'Your mission this task stands for, in this chat.' },
}

export const PREPARE_TASK_DECL = {
  name: PREPARE_TASK,
  description:
    'Prepare one task for your owner: a real decision, or a piece of work you already did the groundwork for. Never a list item and never a reminder. ' +
    'At most three in a morning. The answer gives the task\'s link: put it in your message as it is, or change only the words between the brackets, which are yours. ' +
    'Never build a link yourself. When the answer gives no link, write none and say it in words. ' +
    'You name the task with key: if an answer is lost, call again with the same key and no second task is made.',
  inputSchema: {
    type: 'object' as const,
    additionalProperties: false,
    properties: {
      key: text('Your own name for this task, the same on every try, such as "visit-2026-12-18".', KEY_MAX),
      title: FIELDS.title,
      line: FIELDS.line,
      state: { type: 'string', enum: CREATE_STATES, description: 'needs_you when you ask a question, working when you already have the work.' },
      dueAt: FIELDS.dueAt,
      steps: FIELDS.steps,
      question: FIELDS.question,
      reasoning: FIELDS.reasoning,
      statusWord: FIELDS.statusWord,
      boardRow: FIELDS.boardRow,
      missionId: FIELDS.missionId,
    },
    required: ['key', 'title', 'line'],
  },
}

export const UPDATE_TASK_DECL = {
  name: UPDATE_TASK,
  description:
    'Update a task you prepared. After you did the work, finish with this: mark the step done, set a statusWord such as "Waits for Thursday", or set state done with a closedNote. ' +
    'Fields you leave out stay as they are, and null clears one. steps and question are replaced whole, and a new question asks your owner again. ' +
    'It posts nothing in the chat. To offer a task from an earlier day again, send offer true. When the answer gives no link, write none.',
  inputSchema: {
    type: 'object' as const,
    additionalProperties: false,
    properties: {
      taskId: { type: 'integer', minimum: 1, description: 'The id prepare_task answered. It is also the last number of the task\'s link.' },
      title: FIELDS.title,
      line: FIELDS.line,
      state: { type: 'string', enum: UPDATE_STATES, description: 'needs_you asks your owner, working means you have it, done is finished here, done_elsewhere is finished outside, out_of_date means the facts changed.' },
      statusWord: FIELDS.statusWord,
      dueAt: FIELDS.dueAt,
      steps: FIELDS.steps,
      question: FIELDS.question,
      reasoning: FIELDS.reasoning,
      boardRow: FIELDS.boardRow,
      missionId: FIELDS.missionId,
      closedNote: orNull('One line on how it ended, such as "Done. The banner prints as proofed."', CLOSED_NOTE_MAX),
      offer: { type: 'boolean', description: 'true asks for a place in today\'s message for a task from an earlier day.' },
    },
    required: ['taskId'],
  },
}

export const TASK_TOOL_DECLS = [PREPARE_TASK_DECL, UPDATE_TASK_DECL]

/** prepare_task where the server takes a task the agent starts by itself. */
const PREPARE_OWN_START_DECL = {
  ...PREPARE_TASK_DECL,
  inputSchema: {
    ...PREPARE_TASK_DECL.inputSchema,
    properties: {
      ...PREPARE_TASK_DECL.inputSchema.properties,
      selfStarted: {
        type: 'boolean',
        description: 'true when nobody asked for this and you only read and prepare. Your owner sees one quiet line and gets no message. Add a question later, with update_task.',
      },
    },
  },
}

/** The two tools as this server takes them. update_task never has selfStarted. */
export function taskToolDecls(selfStarted: boolean): typeof TASK_TOOL_DECLS {
  return selfStarted ? [PREPARE_OWN_START_DECL, UPDATE_TASK_DECL] : TASK_TOOL_DECLS
}

/** The section of the session's instructions about tasks. It ends on an empty line, as each of them does. */
export const TASKS_INSTRUCTIONS = `## Tasks for your owner (prepare_task / update_task)

A task is a real decision, or a piece of work you already did the
groundwork for, that your owner can open and follow on its own. Never a
list item or a reminder, and at most three in a morning. Prepare it with
\`prepare_task\`, with your advice and what you will do on a yes, then
put the link it answers in your message. The words between the brackets
are yours; never build the link yourself, and write none when the answer
gives none. After you did the work, finish with \`update_task\`. When
tasks are not available, offer the suggestion in plain words and do not
call the tool again in that turn.
`

/** Its last lines where the server takes a task the agent starts by itself. */
const OWN_START_INSTRUCTIONS = `When you start work yourself that needs nothing from your owner yet,
send \`selfStarted\` true: it gets no link, and you write no message
about it.
`

/** The instructions with that section in its place, before the goal loop's. */
export function withTaskInstructions(instructions: string, selfStarted: boolean): string {
  const section = selfStarted ? `${TASKS_INSTRUCTIONS}${OWN_START_INSTRUCTIONS}` : TASKS_INSTRUCTIONS
  const at = instructions.indexOf('## Keep working (the goal loop)')
  return at < 0 ? `${instructions}\n\n${section}` : `${instructions.slice(0, at)}${section}\n${instructions.slice(at)}`
}

// ── The server's switch ──────────────────────────────────────────────────────

/** Whether a capabilities reply says this agent has tasks: `agentTasks: true`, and nothing else is a yes. */
export function serverAgentTasksOf(body: unknown): boolean {
  return body !== null && typeof body === 'object' && !Array.isArray(body) && (body as { agentTasks?: unknown }).agentTasks === true
}

/**
 * The switch as the daemon keeps it: off until a capabilities reply says on. A
 * read that failed (null) is no answer and changes nothing. Says each change once.
 * `selfStarted`: the same reply says `agentTasksSelfStarted: true` beside it, so
 * this server takes that field on a create.
 */
export function createServerTasksSwitch({ log = () => {} }: { log?: (line: string) => void } = {}) {
  let on = false
  let selfStarted = false
  return {
    on: () => on,
    selfStarted: () => selfStarted,
    note(body: unknown): void {
      if (body === null || body === undefined) return
      const next = serverAgentTasksOf(body)
      if (next !== on) log(`agent tasks: the server says ${next ? 'on' : 'off'}`)
      on = next
      selfStarted = next && (body as { agentTasksSelfStarted?: unknown }).agentTasksSelfStarted === true
    },
  }
}

// ── The body: checked, trimmed, in the contract's order ──────────────────────

type Row = Record<string, unknown>
const isRow = (value: unknown): value is Row => value !== null && typeof value === 'object' && !Array.isArray(value)
const isWholeNumber = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const size = (max: number) => max.toLocaleString('en-US')

/** Every fault as its own sentence. A sentence never holds a value the model wrote. */
class Faults {
  readonly list: string[] = []
  add(sentence: string, at = ''): void {
    this.list.push(at ? `${at}: ${sentence}` : sentence)
  }
}

/** A text of 1 to `max` characters, or null when it is not one (and says so). */
function required(faults: Faults, name: string, value: unknown, max: number, at = ''): string | null {
  const said = typeof value === 'string' ? value.trim() : ''
  const length = [...said].length
  if (length < 1 || length > max) {
    faults.add(`${name} must be 1 to ${size(max)} characters.`, at)
    return null
  }
  return said
}

/** A text of at most `max` characters, or null, which clears it. */
function optional(faults: Faults, name: string, value: unknown, max: number, at = ''): string | null {
  if (value === null) return null
  const said = typeof value === 'string' ? value.trim() : null
  if (said === null || [...said].length > max) faults.add(`${name} must be at most ${size(max)} characters, or null.`, at)
  return said
}

function noOtherFields(faults: Faults, row: Row, known: readonly string[], at = ''): void {
  for (const name of Object.keys(row)) {
    if (known.includes(name)) continue
    // Only a short name of plain letters is repeated: a token has digits, dashes or length.
    const said = /^[A-Za-z][A-Za-z_]{0,23}$/.test(name) ? `here is no field named ${name}.` : 'here is a field this tool does not have.'
    faults.add(`${at ? 't' : 'T'}${said}`, at)
  }
}

const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/

/** A real calendar day and clock time, with its time zone. */
function isInstant(value: string): boolean {
  const m = INSTANT.exec(value)
  if (!m) return false
  const [year, month, day, hour, minute, second] = m.slice(1).map((part) => Number(part ?? 0)) as [number, number, number, number, number, number]
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day && hour < 24 && minute < 60 && second < 60
}

function dueAt(faults: Faults, value: unknown): string | null {
  if (value === null) return null
  const said = typeof value === 'string' ? value.trim() : ''
  if (!isInstant(said)) faults.add('dueAt must be a date and time with its time zone, such as 2026-12-18T12:00:00+04:00, or null.')
  return said
}

function wholeNumberOrNull(faults: Faults, name: string, value: unknown, at = ''): number | null {
  if (value === null || isWholeNumber(value)) return value
  faults.add(`${name} must be a whole number, or null.`, at)
  return null
}

function flag(faults: Faults, name: string, value: unknown, at = ''): boolean {
  if (typeof value !== 'boolean') faults.add(`${name} must be true or false.`, at)
  return value === true
}

function steps(faults: Faults, value: unknown): Row[] {
  if (!Array.isArray(value) || value.length > STEPS_MAX) {
    faults.add(`steps must be a list of at most ${STEPS_MAX} steps.`)
    return []
  }
  return value.map((given, i) => {
    const at = `step ${i + 1}`
    const step = isRow(given) ? given : {}
    const out: Row = { title: required(faults, 'title', step.title, TITLE_MAX, at) }
    if (step.done !== undefined) out.done = flag(faults, 'done', step.done, at)
    if (step.goalId !== undefined) out.goalId = wholeNumberOrNull(faults, 'goalId', step.goalId, at)
    noOtherFields(faults, step, ['title', 'done', 'goalId'], at)
    return out
  })
}

function question(faults: Faults, value: unknown): Row | null {
  if (value === null) return null
  if (!isRow(value)) {
    faults.add('question must have text and options, or be null.')
    return null
  }
  const at = 'question'
  const out: Row = { text: required(faults, 'text', value.text, QUESTION_TEXT_MAX, at) }
  if (value.context !== undefined) out.context = optional(faults, 'context', value.context, QUESTION_CONTEXT_MAX, at)
  if (value.more !== undefined) out.more = optional(faults, 'more', value.more, QUESTION_MORE_MAX, at)
  if (value.note !== undefined) out.note = optional(faults, 'note', value.note, QUESTION_NOTE_MAX, at)
  const given = value.options
  if (!Array.isArray(given) || given.length < OPTIONS_MIN || given.length > OPTIONS_MAX) {
    faults.add(`options must be a list of ${OPTIONS_MIN} to ${OPTIONS_MAX} options.`, at)
  } else {
    if (given.filter((option) => isRow(option) && option.recommended === true).length !== 1) faults.add('exactly one option must be recommended.', at)
    out.options = given.map((one, i) => {
      const where = `option ${i + 1}`
      const option = isRow(one) ? one : {}
      const row: Row = { title: required(faults, 'title', option.title, TITLE_MAX, where) }
      if (option.description !== undefined) row.description = optional(faults, 'description', option.description, OPTION_DESCRIPTION_MAX, where)
      if (option.recommended !== undefined) row.recommended = flag(faults, 'recommended', option.recommended, where)
      noOtherFields(faults, option, ['title', 'description', 'recommended'], where)
      return row
    })
  }
  noOtherFields(faults, value, ['text', 'context', 'more', 'note', 'options'], at)
  return out
}

function boardRow(faults: Faults, value: unknown): Row | null {
  if (value === null) return null
  const names = ['board', 'row', 'doneStatus']
  const row = isRow(value) ? value : {}
  if (names.some((name) => typeof row[name] !== 'string' || (row[name] as string).trim() === '')) {
    faults.add('boardRow must name board, row and doneStatus, or be null.')
    return null
  }
  noOtherFields(faults, row, names, 'boardRow')
  return Object.fromEntries(names.map((name) => [name, (row[name] as string).trim()]))
}

function title(faults: Faults, value: unknown): string | null {
  const said = required(faults, 'title', value, TITLE_MAX)
  if (said !== null && /[\r\n\u2028\u2029]/.test(said)) faults.add('title must be one line.')
  return said
}

function state(faults: Faults, value: unknown, states: readonly string[]): unknown {
  if (typeof value !== 'string' || !states.includes(value)) faults.add(`state must be ${states.slice(0, -1).join(', ')} or ${states.at(-1)}.`)
  return value
}

/** How each field is checked. The order of CREATE_ORDER and UPDATE_ORDER is the order on the wire. */
const CHECK: Record<string, (faults: Faults, value: unknown) => unknown> = {
  key: (faults, value) => required(faults, 'key', value, KEY_MAX),
  title,
  line: (faults, value) => required(faults, 'line', value, LINE_MAX),
  statusWord: (faults, value) => optional(faults, 'statusWord', value, STATUS_WORD_MAX),
  dueAt,
  steps,
  question,
  reasoning: (faults, value) => optional(faults, 'reasoning', value, REASONING_MAX),
  boardRow,
  missionId: (faults, value) => wholeNumberOrNull(faults, 'missionId', value),
  closedNote: (faults, value) => optional(faults, 'closedNote', value, CLOSED_NOTE_MAX),
  offer: (faults, value) => flag(faults, 'offer', value),
  selfStarted: (faults, value) => flag(faults, 'selfStarted', value),
}
const CREATE_ORDER = ['key', 'title', 'line', 'state', 'dueAt', 'steps', 'question', 'reasoning', 'statusWord', 'boardRow', 'missionId']
/** The same for a server that takes a task the agent starts by itself. To any other the field is one this tool does not have. */
const CREATE_ORDER_OWN_START = [...CREATE_ORDER, 'selfStarted']
const UPDATE_ORDER = ['title', 'line', 'state', 'statusWord', 'dueAt', 'steps', 'question', 'reasoning', 'boardRow', 'missionId', 'closedNote', 'offer']
const CREATE_REQUIRED = ['key', 'title', 'line']

function body(faults: Faults, args: Row, order: readonly string[], states: readonly string[], always: readonly string[]): Row {
  const out: Row = {}
  for (const name of order) {
    if (args[name] === undefined && !always.includes(name)) continue
    out[name] = name === 'state' ? state(faults, args.state, states) : CHECK[name]!(faults, args[name])
  }
  return out
}

const NEEDS_QUESTION = 'needs_you needs a question for your owner.'
/** An own start asks nothing yet: the server refuses one that does, in the same sense. */
const OWN_START_ASKS = 'Prepare it first, then add the question with update_task.'

export function buildPrepareTask(args: Row, selfStarted: boolean): { body: Row; faults: string[] } {
  const faults = new Faults()
  const order = selfStarted ? CREATE_ORDER_OWN_START : CREATE_ORDER
  const out = body(faults, args, order, CREATE_STATES, CREATE_REQUIRED)
  const asks = args.question !== undefined && args.question !== null
  if (selfStarted && args.selfStarted === true && (asks || args.state === 'needs_you')) faults.add(OWN_START_ASKS)
  else if (args.state === 'needs_you' && !asks) faults.add(NEEDS_QUESTION)
  noOtherFields(faults, args, order)
  return { body: out, faults: faults.list }
}

export function buildUpdateTask(args: Row): { taskId: string; body: Row; faults: string[] } {
  const faults = new Faults()
  const { taskId: given, ...rest } = args
  const taskId = typeof given === 'string' && /^[1-9]\d{0,15}$/.test(given.trim()) ? Number(given.trim()) : given
  if (!isWholeNumber(taskId)) faults.add('taskId must be the id of the task, a whole number.')
  const out = body(faults, rest, UPDATE_ORDER, UPDATE_STATES, [])
  // An answered question without a new one is the server's to refuse: only it knows the answer.
  if (rest.state === 'needs_you' && rest.question === null) faults.add(NEEDS_QUESTION)
  if (Object.values(rest).every((value) => value === undefined)) faults.add('Give at least one field to change.')
  noOtherFields(faults, rest, UPDATE_ORDER)
  return { taskId: String(taskId), body: out, faults: faults.list }
}

// ── What the server says, before the model reads it ──────────────────────────

const SENTENCE_MAX = 300
const ESCAPE_CODES = /\u001B\[[0-?]*[ -/]*[@-~]/g
const HIDDEN = /[\p{Cf}\p{Co}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu
const BLANK = /[\p{Cc}\p{Z}\s]+/gu
/** Control characters, less the two that shape a text of several lines. */
const CONTROL = /(?![\n\t])\p{Cc}/gu

/**
 * The words of the server or of a task, as the model may read them: no control
 * and no hidden character, and no tag. A title copied from an email may hold a
 * tag this session reads as a message or a system note, so < and > become the
 * quotes that look like them. One line of at most SENTENCE_MAX characters, or
 * with `lines` the whole text, line by line: a thread's turn, which may hold the
 * owner's own words too.
 */
export function plain(value: unknown, { lines = false }: { lines?: boolean } = {}): string {
  if (typeof value !== 'string') return ''
  const max = lines ? Infinity : SENTENCE_MAX
  // Cut first: an answer may be very long. Four times the limit leaves room for what is taken out.
  // Hidden ones go before the blanks: \s counts U+FEFF as one.
  const shown = value.slice(0, max * 4).replace(HIDDEN, '').replace(ESCAPE_CODES, '')
  const words = (lines ? shown.replace(CONTROL, '') : shown.replace(BLANK, ' ')).trim().replace(/</g, '\u2039').replace(/>/g, '\u203A')
  const characters = [...words]
  return characters.length <= max ? words : `${characters.slice(0, max - 3).join('').trimEnd()}...`
}

/** A sentence of the server, or '' when it carries a link: the only link is the task's own, on its own line. */
function sentence(value: unknown): string {
  const line = plain(value)
  return /:\/\/|\]\(|\bwww\./i.test(line) ? '' : line
}

/** Words of plain() that stay inside the brackets of a link: no link, address, escape or lone backtick, and every bracket closes. */
function staysInBrackets(words: string): boolean {
  if (/\\|:\/\/|\]\(|\bwww\./i.test(words)) return false
  if ((words.match(/`/g) ?? []).length % 2 !== 0) return false
  let open = 0
  for (const c of words) {
    if (c === '[') open++
    else if (c === ']' && --open < 0) return false
  }
  return open === 0
}

/** The answer's link when it is one link to this task, in the task's own chat and the owner's, else ''. */
function linkOf(json: Row, task: Row, taskId: number | null, isOwnChat: (chatId: string) => boolean): string {
  if (json.offered !== true || taskId === null) return ''
  const link = plain(json.link)
  const parts = /^\[([^\r\n]+)\]\(bgos:\/\/task\/([1-9]\d{0,15})\/([1-9]\d{0,15})\)$/.exec(link)
  if (!parts || parts[1]!.trim() === '' || !staysInBrackets(parts[1]!) || Number(parts[3]) !== taskId) return ''
  if (!isOwnChat(parts[2]!) || (task.chatId !== undefined && String(task.chatId) !== parts[2])) return ''
  return link
}

// ── The call and its answer ──────────────────────────────────────────────────

export type TaskToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

interface RefusedTurn { keys: Map<string, { heard: Set<string>; over: boolean }>; stops: Set<TaskStop> }
/** The server names one fault at a time, so one task may be refused for a new reason this often in a turn. */
const REFUSALS_MAX = 4
/** The turns kept: a late answer to a call of an earlier turn must not undo what the running one heard. */
const TURNS_KEPT = 8

/** What the server refused in each of the last turns: in which words each key, and whether it said stop. */
export class TaskRefusals {
  private readonly turns = new Map<string, RefusedTurn>()

  private turn(turnId: string): RefusedTurn {
    let turn = this.turns.get(turnId)
    if (turn === undefined) {
      turn = { keys: new Map(), stops: new Set() }
      this.turns.set(turnId, turn)
      if (this.turns.size > TURNS_KEPT) this.turns.delete(this.turns.keys().next().value!)
    }
    return turn
  }

  /** No more tries for this key in this turn. */
  over(turnId: string, key: string): boolean {
    return this.turn(turnId).keys.get(key)?.over === true
  }

  /** Keeps a refusal of this key. True when that was its last try: the same words again, or REFUSALS_MAX of them. */
  note(turnId: string, key: string, words: string): boolean {
    const { keys } = this.turn(turnId)
    const refused = keys.get(key) ?? { heard: new Set<string>(), over: false }
    refused.over ||= refused.heard.has(words) || refused.heard.size + 1 >= REFUSALS_MAX
    refused.heard.add(words)
    keys.set(key, refused)
    return refused.over
  }

  stop(turnId: string, why: TaskStop): void {
    this.turn(turnId).stops.add(why)
  }

  stopped(turnId: string, why: TaskStop): boolean {
    return this.turn(turnId).stops.has(why)
  }
}

export interface TaskToolDeps {
  assistantId: string
  ownerId: string
  /** Who the gate says this turn acts for. */
  actingUserId: string
  /** The owner's own chat with this agent: the only chat a task's link may lead to. */
  isOwnChat(chatId: string): boolean
  /** One name for the whole turn the gate admitted, for `refusals`. */
  turnId: string
  refusals: TaskRefusals
  /** False once that turn, the thread or the daemon is over: a call that waited is not sent then. */
  stillRuns(): boolean
  /** The server takes `selfStarted` on a create now (createServerTasksSwitch). */
  selfStarted: boolean
  /** The API base, as server.ts keeps it. */
  apiBase: string
  /** The pairing credential and, on a turn that is not the owner's, who it acts for, as every mission tool sends them. */
  authHeaders: Record<string, string>
  timeoutMs: number
  /** server.ts bgosCall: one bounded request. */
  call: <T>(request: BoundedFetchCall, consume: (response: Response) => Promise<T>) => Promise<T>
  sleep(ms: number): Promise<void>
  /** Ids only: never a word of a task. */
  log?(line: string): void
}

const said = (words: string, isError = false): TaskToolResult => ({ content: [{ type: 'text', text: words }], ...(isError ? { isError: true } : {}) })

interface Answer { status: number; retryAfter: string | null; raw: string; json: Row | null }

/** How long a 429 asks to wait, in seconds: its Retry-After, else the body's. Null when it names none, or too long a one. */
function waitSeconds(answer: Answer): number | null {
  for (const value of [answer.retryAfter, answer.json?.retryAfterSeconds]) {
    const seconds = value === null || value === undefined || value === '' ? Number.NaN : Number(value)
    if (Number.isFinite(seconds) && seconds >= 0) return seconds <= TASK_WAIT_MAX_SECONDS ? Math.ceil(seconds) : null
  }
  return null
}

/** The option the owner picked, as the server keeps it: the answer of the task's question. */
function pickedOption(task: Row): string {
  const answer = isRow(task.question) && isRow(task.question.answer) ? task.question.answer : null
  if (answer === null) return ''
  const title = sentence(answer.title)
  if (title !== '') return title
  // A title that holds a link is not repeated: the option is named by its place.
  const place = ['a', 'b', 'c', 'd'].indexOf(String(answer.optionId))
  return place < 0 ? '' : `option ${place + 1} of your question`
}

/** Words the agent sent that the server does not keep in the state the task is in, and drops without saying so. */
function notKept(sent: Row, task: Row): string[] {
  const dropped = (name: string) => typeof sent[name] === 'string' && sent[name] !== '' && task[name] === null
  return [
    dropped('statusWord') ? 'The statusWord was not kept: only a task in state working has one.' : '',
    dropped('closedNote') ? 'The closedNote was not kept: only a closed task has one. Send it with state done.' : '',
  ]
}

/** The server's line, then its link when it offered the task, then the id, then what else the agent has to know. */
function readAnswer(json: Row, create: boolean, updated: number | null, sent: Row, isOwnChat: (chatId: string) => boolean): string {
  const task = isRow(json.task) ? json.task : {}
  // An update is about the task it named, whatever the answer says.
  const id = updated ?? (isWholeNumber(task.id) ? task.id : null)
  const name = id === null ? 'The task' : `Task ${id}`
  let line = sentence(json.line) || `${name} is saved.`
  let link = linkOf(json, task, id, isOwnChat)
  if (create && (task.state === 'done' || task.state === 'done_elsewhere')) {
    const closed = `${name} is closed already${task.closedBy === 'owner' ? ': your owner marked it done' : ''}.`
    line = `${closed} It needs no link, so write none. New work is a new task, with a key of its own.`
    link = ''
  } else if (json.offered === true && link === '') {
    line = `${name} is saved, but there is no link for it that you can use. Write none: name the task in plain words and say it waits in your owner's list.`
  }
  const picked = pickedOption(task)
  return [
    line,
    link,
    id === null ? '' : `Task id: ${id}`,
    picked ? `Your owner picked: ${picked}` : '',
    ...notKept(sent, task),
  ].filter((part) => part !== '').join('\n')
}

/** The `code` beside ok: false, when it is one this plugin knows. */
function stopCode(json: Row): TaskStop | null {
  return json.ok === false && (json.code === 'tasks_off' || json.code === 'day_limit') ? json.code : null
}

/**
 * The server's refusal, then what to do: correct what it names, or stop where
 * no correction helps or none did. A stop is also kept for the rest of the turn (held), so it
 * does not rest on the model doing as it is told.
 */
function refusal(line: string, code: TaskStop | null, create: boolean, key: string, deps: TaskToolDeps): string {
  const words = /[.!?]$/.test(line) ? line : `${line}.`
  const stop = code ?? (OFF_WORDS.test(words) ? 'tasks_off' : DAY_WORDS.test(words) ? 'day_limit' : null)
  if (stop !== null) deps.refusals.stop(deps.turnId, stop)
  if (stop === 'tasks_off') return `${words} ${create ? STOP_CREATE : STOP_UPDATE}`
  if (!create) return `${words} ${REFUSED_UPDATE}`
  if (stop === 'day_limit') return `${words} ${STOP_DAY}`
  return `${words} ${deps.refusals.note(deps.turnId, key, words) ? REFUSED_CREATE_OVER : REFUSED_CREATE}`
}

/** What a call answers, unsent, while a stop the server said in this turn holds for it, else ''. */
function held(create: boolean, deps: TaskToolDeps): string {
  if (deps.refusals.stopped(deps.turnId, 'tasks_off')) return `${HELD_OFF} ${create ? STOP_CREATE : STOP_UPDATE}`
  return create && deps.refusals.stopped(deps.turnId, 'day_limit') ? HELD_DAY : ''
}

export async function handleTaskTool(name: string, args: Record<string, unknown>, deps: TaskToolDeps): Promise<TaskToolResult> {
  if (!deps.ownerId || deps.actingUserId !== deps.ownerId) return said(TASK_OWNER_ONLY, true)
  const create = name === PREPARE_TASK
  const stopped = held(create, deps)
  if (stopped) return said(stopped, true)
  const built = create ? { taskId: '', ...buildPrepareTask(args, deps.selfStarted) } : buildUpdateTask(args)
  if (built.faults.length > 0) return said(`Nothing was sent. ${built.faults.join(' ')}`, true)
  const key = String(built.body.key ?? '')
  if (create && deps.refusals.over(deps.turnId, key)) return said(`Nothing was sent: the server refused this task more than once in this turn. ${REFUSED_CREATE_OVER}`, true)

  const method = create ? 'POST' : 'PATCH'
  const path = `integrations/assistants/${encodeURIComponent(deps.assistantId)}/tasks${create ? '' : `/${built.taskId}`}`
  const payload = JSON.stringify(built.body)
  const send = () => deps.call<Answer>(
    {
      url: `${deps.apiBase.replace(/\/+$/, '')}/${path}`,
      init: { method, headers: { 'Content-Type': 'application/json', ...deps.authHeaders }, body: payload },
      timeoutMs: deps.timeoutMs,
      label: `${method} ${path}`,
    },
    async (response) => {
      const raw = await response.text()
      let json: unknown = null
      try { json = JSON.parse(raw) } catch { /* Not an answer: read below. */ }
      return { status: response.status, retryAfter: response.headers.get('retry-after'), raw, json: isRow(json) ? json : null }
    },
  )

  let answer: Answer
  try {
    answer = await send()
    const wait = answer.status === 429 ? waitSeconds(answer) : null
    if (wait !== null) {
      deps.log?.(`${name}: the server asked to wait ${wait} s, then one more try`)
      await deps.sleep(wait * 1_000)
      if (!deps.stillRuns()) return said(TURN_ENDED, true)
      // Another call of this turn may have heard the stop meanwhile.
      const stoppedSince = held(create, deps)
      if (stoppedSince) return said(stoppedSince, true)
      answer = await send()
    }
  } catch {
    // No answer, or none in time. The request may have arrived, so nothing is sent again from here.
    deps.log?.(`${name}: the server's answer did not arrive`)
    return said(lost(NO_ANSWER, create), true)
  }

  const { status, json } = answer
  if (status !== 200) deps.log?.(`${name}: the server answered ${status}`)
  if (status === 404) return said(create ? UNAVAILABLE_CREATE : UNAVAILABLE_UPDATE, true)
  if (status === 429) return said(BUSY, true)
  if (status === 401 || status === 403) return said(NOT_ACCEPTED, true)
  if (status >= 500) return said(lost(SERVER_ERROR, create), true)
  if (status >= 400) {
    const why = sentence(errorBodyText(answer.raw))
    return said(refusal(`The server refused this and nothing was saved${why ? `: ${why}` : ''}`, null, create, key, deps), true)
  }
  const code = json === null ? null : stopCode(json)
  if (status >= 300 || json === null || (code === null && plain(json.line) === '')) return said(lost(UNREADABLE, create), true)
  if (json.ok !== true) return said(refusal(sentence(json.line) || 'The server refused this.', code, create, key, deps), true)
  deps.log?.(`${name}: task #${isRow(json.task) && isWholeNumber(json.task.id) ? json.task.id : '?'}${json.offered === true ? ', offered' : ''}`)
  return said(readAnswer(json, create, create ? null : Number(built.taskId), built.body, deps.isOwnChat))
}
