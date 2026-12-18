/**
 * Task Threads: the agent's two tools, prepare_task and update_task.
 *
 * A task is one record the agent prepares for its owner. The server keeps it,
 * makes its link and counts how many are offered in a morning; the owner opens
 * it in the app. This file checks the server's limits before the network, sends
 * the two calls and reads the answer back as the server's own words: its line,
 * then its link, then the id. It never builds a link, and it never repeats what
 * the model wrote, so a secret the server masked stays masked.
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
 * Both calls answer 200 with {ok, line, ...}. A 404 is a server from before
 * tasks. A 429 is waited out once, for as long as the answer says.
 *
 * Erasable TypeScript only (no enums, no parameter properties).
 */

import type { BoundedFetchCall } from './bounded-fetch.ts'
import { errorBodyText } from './error-body.ts'

export const PREPARE_TASK = 'prepare_task'
export const UPDATE_TASK = 'update_task'
export function isTaskTool(name: string): boolean {
  return name === PREPARE_TASK || name === UPDATE_TASK
}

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
const UNAVAILABLE = 'Tasks are not available yet on this server, so nothing was saved. Offer your owner the suggestion in plain words instead, with no link, and do not call this tool again in this turn.'
const BUSY = 'The server is taking no more task calls from you right now, so nothing was saved. Go on with your work and do not call this tool again in this turn.'
const NOT_ACCEPTED = 'The server did not accept this agent\'s connection for tasks, so nothing was saved. Do not call this tool again in this turn.'
/** Added to the server's own sentence when it refuses. The switch being off arrives as one of these too. */
const REFUSED_CREATE = 'Nothing was prepared: if it matters, offer it to your owner in plain words instead, with no link, and do not call this tool again in this turn.'
const REFUSED_UPDATE = 'Do not send the same update again.'
const LOST_CREATE = 'The server\'s answer did not arrive, so the task may exist already. Call prepare_task once more with the same key: the same key never makes a second task.'
const LOST_UPDATE = 'The server\'s answer did not arrive, so the update may be saved already. Send the same update once more.'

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
            description: orNull('What choosing it means.', OPTION_DESCRIPTION_MAX),
            recommended: { type: 'boolean', description: 'true on the one option you recommend.' },
          },
          required: ['title'],
        },
      },
    },
    required: ['text', 'options'],
  },
  reasoning: orNull('Why you suggest this and what you checked. Markdown.', REASONING_MAX),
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
    // A name that does not look like one is not repeated.
    const said = /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name) ? `here is no field named ${name}.` : 'here is a field this tool does not have.'
    faults.add(`${at ? 't' : 'T'}${said}`, at)
  }
}

const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/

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
}
const CREATE_ORDER = ['key', 'title', 'line', 'state', 'dueAt', 'steps', 'question', 'reasoning', 'statusWord', 'boardRow', 'missionId']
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

export function buildPrepareTask(args: Row): { body: Row; faults: string[] } {
  const faults = new Faults()
  const out = body(faults, args, CREATE_ORDER, CREATE_STATES, CREATE_REQUIRED)
  if (args.state === 'needs_you' && (args.question === undefined || args.question === null)) faults.add(NEEDS_QUESTION)
  noOtherFields(faults, args, CREATE_ORDER)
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

// ── The call and its answer ──────────────────────────────────────────────────

export type TaskToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

export interface TaskToolDeps {
  assistantId: string
  ownerId: string
  /** Who the gate says this turn acts for. */
  actingUserId: string
  /** The API base, as server.ts keeps it. */
  apiBase: string
  /** The pairing credential, as every mission tool sends it. */
  authHeaders: Record<string, string>
  timeoutMs: number
  /** server.ts bgosCall: one bounded request. */
  call: <T>(request: BoundedFetchCall, consume: (response: Response) => Promise<T>) => Promise<T>
  sleep(ms: number): Promise<void>
  /** Ids only: never a word of a task. */
  log?(line: string): void
}

const said = (words: string, isError = false): TaskToolResult => ({ content: [{ type: 'text', text: words }], ...(isError ? { isError: true } : {}) })
const words = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

interface Answer { status: number; retryAfter: string | null; raw: string; json: Row | null }

/** How long a 429 asks to wait, in seconds: its Retry-After, else the body's. Null when it names none, or too long a one. */
function waitSeconds(answer: Answer): number | null {
  for (const value of [answer.retryAfter, answer.json?.retryAfterSeconds]) {
    const seconds = value === null || value === undefined || value === '' ? Number.NaN : Number(value)
    if (Number.isFinite(seconds) && seconds >= 0) return seconds <= TASK_WAIT_MAX_SECONDS ? Math.ceil(seconds) : null
  }
  return null
}

/** The server's line, then its link when it offered the task, then the id, then the option the owner picked. */
function readAnswer(json: Row): string {
  const task = isRow(json.task) ? json.task : {}
  const picked = isRow(task.answer) ? words(task.answer.title) : ''
  return [
    words(json.line),
    json.offered === true ? words(json.link) : '',
    isWholeNumber(task.id) ? `Task id: ${task.id}` : '',
    picked ? `Your owner picked: ${picked}` : '',
  ].filter((part) => part !== '').join('\n')
}

export async function handleTaskTool(name: string, args: Record<string, unknown>, deps: TaskToolDeps): Promise<TaskToolResult> {
  if (!deps.ownerId || deps.actingUserId !== deps.ownerId) return said(TASK_OWNER_ONLY, true)
  const create = name === PREPARE_TASK
  const built = create ? { taskId: '', ...buildPrepareTask(args) } : buildUpdateTask(args)
  if (built.faults.length > 0) return said(`Nothing was sent. ${built.faults.join(' ')}`, true)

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
      answer = await send()
    }
  } catch {
    // No answer, or none in time. The request may have arrived, so nothing is sent again from here.
    deps.log?.(`${name}: the server's answer did not arrive`)
    return said(create ? LOST_CREATE : LOST_UPDATE, true)
  }

  const { status, json } = answer
  if (status !== 200) deps.log?.(`${name}: the server answered ${status}`)
  if (status === 404) return said(UNAVAILABLE, true)
  if (status === 429) return said(BUSY, true)
  if (status === 401 || status === 403) return said(NOT_ACCEPTED, true)
  if (status >= 400 && status < 500) return said(`The server refused this and nothing was saved: ${errorBodyText(answer.raw)}`, true)
  if (status >= 300 || json === null || words(json.line) === '') return said(create ? LOST_CREATE : LOST_UPDATE, true)
  if (json.ok !== true) return said(`${words(json.line)} ${create ? REFUSED_CREATE : REFUSED_UPDATE}`, true)
  deps.log?.(`${name}: task #${String((json.task as Row | undefined)?.id ?? '?')}${json.offered === true ? ', offered' : ''}`)
  return said(readAnswer(json))
}
