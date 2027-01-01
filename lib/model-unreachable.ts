/**
 * THE MODEL SERVER IS OFF (BGOS board row 47c4edd9).
 *
 * WHY. An agent on a provider of its owner's choosing had its model server switched off. Its session failed 38
 * turns in a row, and nobody was told: lib/claude-login.ts reads only `authentication_failed` from the CLI's
 * failure records and lib/resting.ts only `rate_limit`, Claude Code runs no Stop hook after a turn that fails
 * at the API (lib/limit-wake.ts), and the app kept "Thinking..." because only a row of the agent's ends a turn.
 *
 * WHAT THE CLI WRITES, measured on 2.1.357 against a closed local port (its retries are `system` records):
 *   type 'assistant', isSidechain false, isApiErrorMessage true, error 'server_error', model '<synthetic>',
 *   no apiErrorStatus, text "API Error: Connection refused ... (ECONNREFUSED)".
 * `server_error` alone says nothing: an overloaded server (529) and a bad gateway (502) carry it too, WITH an
 * `apiErrorStatus`. A server that answered with a status is reachable, even where its words name ECONNREFUSED.
 * So: no status, and one of the six codes below in the text.
 *
 * THREE THINGS COME OF IT.
 *   - The heartbeat's `lastError` says `model_unreachable` from the first failure until a REAL answer of the
 *     main loop. Not a helper's answer, not a synthetic record, and not the piece of an answer the CLI keeps
 *     when the server dies in the middle of one (`isAbortedMidStream`, with a real model name). The outage is
 *     kept in a file, so a restarted daemon's first beat still carries it (a beat without it reads as "works
 *     again"), as the held usage limit is (lib/held-limit-store.ts).
 *   - The failed turn is over for the daemon (endedTurnAtMs), as a Stop would have ended it.
 *   - The chat that asked is owed one row that says so (owed), once for each failed record.
 *
 * THE REPORT NAMES THE NEWEST FAILED TURN (the server's contract, BGOS PR #8309): `at` is that turn's time, never
 * the start of the outage, because by it the server tells the next failed message from a repeat, and ends its
 * "Thinking...". And the rows go first: a server that hears of a failed turn before its row is in the chat writes
 * a card of its own beside it. So report() moves on to a failed turn only once no row is owed; until then it
 * repeats the one the server knows. That one is kept in the file too, so a restart neither sends its row again nor
 * reports a turn whose row never went out. error() is the fault itself, from the first look, for the deaf check.
 *
 * WHO ASKED is read from the transcript, never from what was delivered last: a queue drains the moment a turn
 * fails, so by the time of a sweep the last delivery may belong to the next turn. A prompt of the CLI opens a
 * turn, and prompts that queued up run as ONE turn (measured: a promptId each, one `turnPosition.turnIndex`),
 * so a turn can have several openers and is owed a row in each chat a PERSON asked in. A scheduler's card,
 * another agent, an email and the daemon's own reminders are nobody waiting: no row. A card the CLI takes in while
 * a turn runs is an `attachment` of type `queued_command` (measured on 2.1.352 to 357): its chat joins that turn.
 * A chat the `reply` tool reached in the turn is off its list until it writes again, whatever that reply said.
 *
 * AFTER THE OUTAGE no first read tells of it again. The file keeps the time of its newest failed turn (overAtMs),
 * and a failure this daemon never saw is dropped when a real answer follows it: the server is back.
 *
 * Reads the bound session's transcript only: its last 2 MB once, then the bytes appended.
 */

import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { RESTING_STALE_MS } from './resting.ts'
import { CLAUDE_START_SKEW_MS } from './stuck-limit.ts'
import { agentStateDir } from './update-readiness.ts'

/** The backend's reserved lastError code. */
export const MODEL_UNREACHABLE_CODE = 'model_unreachable'

/** How often server.ts looks. Each look reads only what the CLI appended. */
export const MODEL_UNREACHABLE_SWEEP_MS = 10_000

/** The connection never came up, or went down: the words of the system, as the CLI puts them in its line. */
const CONNECTION_CODE = /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND)\b/

/** The heartbeat DTO's own bound on lastError.message. */
const MESSAGE_MAX = 300

/** Enough to find the prompt of a long turn; read once for each transcript. */
const FIRST_READ_BYTES = 2 * 1024 * 1024

/** A failure found by a first read is told to its chat only this long after it: older ones are history. */
const ROW_FRESH_MS = RESTING_STALE_MS

/** Rows kept while the backend cannot be reached either. The oldest goes first. */
const OWED_MAX = 50

/** The daemon's event types that are a person doing something. A card with no event type is a message. */
const PERSON_EVENTS: ReadonlySet<string> = new Set(['slash_command', 'message_edited', 'button_clicked', 'ask_answered'])

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/g

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is { type: string; text: string } => isRecord(b) && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join(' ')
}

const timeOf = (entry: Record<string, unknown>): number =>
  typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN

export interface ModelFailure {
  code: string
  /** The CLI's own line, one line of at most 300 characters. */
  text: string
  atMs: number
  /** The record's own id: one row for each. */
  uuid: string
}

/** Is this transcript record a main loop request that never reached the model server? PURE. */
export function modelUnreachableFailure(entry: unknown): ModelFailure | null {
  if (!isRecord(entry) || entry.type !== 'assistant') return null
  if (entry.isApiErrorMessage !== true || entry.isSidechain === true) return null
  if (entry.apiErrorStatus !== undefined && entry.apiErrorStatus !== null) return null
  const text = textOf(isRecord(entry.message) ? entry.message.content : null).replace(CONTROL, ' ').trim()
  const code = CONNECTION_CODE.exec(text)?.[1]
  const atMs = timeOf(entry)
  if (code === undefined || !Number.isFinite(atMs) || typeof entry.uuid !== 'string' || !entry.uuid) return null
  return { code, text: text.slice(0, MESSAGE_MAX), atMs, uuid: entry.uuid }
}

/** The model itself spoke on the main loop, and was not cut off. */
function isRealAnswer(entry: Record<string, unknown>): boolean {
  if (entry.type !== 'assistant' || entry.isApiErrorMessage === true || entry.isSidechain === true) return false
  if (entry.isAbortedMidStream === true) return false
  return isRecord(entry.message) && entry.message.model !== '<synthetic>'
}

const CHANNEL_TAG = /^\s*<channel((?:\s+[A-Za-z_][A-Za-z0-9_]*="[^"]*")*)\s*>/

/** The chat a person asked this agent in with this prompt, or null: no HOAI card, or nobody's own words. */
function askedIn(text: string, assistantId: string): string | null {
  const tag = CHANNEL_TAG.exec(text)
  if (!tag) return null
  const meta: Record<string, string> = {}
  for (const [, key, value] of tag[1]!.matchAll(/([A-Za-z_][A-Za-z0-9_]*)="([^"]*)"/g)) meta[key!] ??= value!
  if (!/(^|:)bgos$/.test(meta.source ?? '')) return null
  if (meta.assistant_id !== undefined && meta.assistant_id !== assistantId) return null
  if (meta.sender_type !== undefined && meta.sender_type !== 'user') return null
  if (meta.event_type !== undefined && !PERSON_EVENTS.has(meta.event_type)) return null
  return /^[1-9]\d*$/.test(meta.chat_id ?? '') ? meta.chat_id! : null
}

/**
 * Does this record open a turn (or join the one its neighbours open)? A tool's result, a compaction's summary
 * and the CLI's own notes inside a turn (`isMeta` with no origin and no source) do not.
 */
function isPrompt(entry: Record<string, unknown>): boolean {
  if (entry.type !== 'user' || entry.isSidechain === true || entry.isCompactSummary === true || !isRecord(entry.message)) return false
  const { content } = entry.message
  if (Array.isArray(content) && content.some((block) => isRecord(block) && block.type === 'tool_result')) return false
  return entry.isMeta !== true || isRecord(entry.origin) || typeof entry.promptSource === 'string'
}

/** A card the CLI took in while a turn was running: its text, or null for any other record. */
function takenInMidTurn(entry: Record<string, unknown>): string | null {
  if (entry.type !== 'attachment' || entry.isSidechain === true || !isRecord(entry.attachment)) return null
  return entry.attachment.type === 'queued_command' ? textOf(entry.attachment.prompt) : null
}

/** The `reply` tool's answer for a message that is in the chat (server.ts, case 'reply'), and which chat. */
const REPLY_SENT = /^Sent \(message_id: .*\) Delivered to [a-z ]+ (\d+)\./

/** The chats the agent's replies reached, by this record's tool results. */
function repliedIn(entry: Record<string, unknown>): string[] {
  if (entry.type !== 'user' || entry.isSidechain === true || !isRecord(entry.message) || !Array.isArray(entry.message.content)) return []
  return entry.message.content.flatMap((block) => {
    if (!isRecord(block) || block.type !== 'tool_result' || block.is_error === true) return []
    return REPLY_SENT.exec(textOf(block.content))?.[1] ?? []
  })
}

/** What one turn's prompts have in common, or null on a CLI that does not say. */
function turnKeyOf(entry: Record<string, unknown>): string | null {
  const index = isRecord(entry.turnPosition) ? entry.turnPosition.turnIndex : undefined
  return typeof index === 'number' ? `${String(entry.sessionId)}:${index}` : null
}

/** A failed turn: its record's time and the CLI's words for it. */
interface Failed {
  atMs: number
  text: string
}

/** The outage held now: its newest failed turn, and the newest one a beat may tell of (its rows are out). */
interface Outage extends Failed {
  told: Failed | null
}

/** A failed turn's row, owed to one chat that asked. */
export interface OwedRow {
  chatId: string
  /** The failed record's id. It stays here: the server refuses (403) a row that carries a key without a proof. */
  failureId: string
  /** The failed record's time. */
  atMs: number
  code: string
}

/** The row's words. The same codes come from a hosted model when this computer has no network, so both are named. */
export function modelUnreachableRowText(code: string): string {
  return `My model server cannot be reached (${code}), so I could not answer this. Please send it again once the server is running and my computer is online.`
}

/** Where the outage is kept: a folder of its own in the agent's state folder, else in the shared fallback. */
export function modelUnreachableFilePath(home: string, assistantId: string | number | null | undefined): string {
  return join(agentStateDir(home, assistantId) ?? join(home, '.bgos-agent', 'unknown'), 'model-unreachable', 'model-unreachable.json')
}

/** A stored failed turn, or null. The bound is a Date's own: an unreadable time must not break the heartbeat. */
function failedOf(raw: unknown): Failed | null {
  if (!isRecord(raw) || typeof raw.atMs !== 'number' || !(raw.atMs > 0 && raw.atMs <= 8.64e15) || typeof raw.text !== 'string') return null
  return { atMs: raw.atMs, text: raw.text.replace(CONTROL, ' ').slice(0, MESSAGE_MAX) }
}

/** What the file keeps: the outage held now, and the newest failed turn of the last one that ended (0: none). */
interface Kept {
  outage: Outage | null
  overAtMs: number
}

function readKept(path: string): Kept {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!isRecord(raw)) return { outage: null, overAtMs: 0 }
    const newest = failedOf(raw)
    return { outage: newest && { ...newest, told: failedOf(raw.told) }, overAtMs: typeof raw.overAtMs === 'number' ? raw.overAtMs : 0 }
  } catch {
    return { outage: null, overAtMs: 0 }
  }
}

/** Never throws: a status nicety, and the next change is written again. */
function writeKept(path: string, { outage, overAtMs }: Kept): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, JSON.stringify({ ...outage, overAtMs }), { mode: 0o600 })
  } catch {
    /* kept in memory */
  }
}

export interface ModelUnreachable {
  /** The fault that stands, with its newest failed turn, or null. */
  error(): { code: string; message: string; at: string } | null
  /** The heartbeat's lastError: the newest failed turn with no row still owed, or null. */
  report(): { code: string; message: string; at: string } | null
  /** A prompt of the main session began, at its hook line's own time. */
  notePrompt(atMs: number): void
  /** Read what the bound transcript gained. `claudeStartedAtMs`: when this daemon's own claude started, if known. */
  look(input: { path: string | null; nowMs: number; claudeStartedAtMs: number | null }): void
  /** The time of the record that ended the newest prompt's turn, the first time it is asked for that prompt. */
  endedTurnAtMs(): number | null
  /** The rows still owed, oldest first. */
  owed(): OwedRow[]
  /** This row was posted, or can never be. */
  settle(row: OwedRow): void
  /**
   * This daemon does not hold the channel now: another one may, so all of it is read again when it does. Asked on
   * every look until then: the beats go on, and say what the other one put in the file.
   */
  standDown(): void
}

/** Open it: the outage file is read now, before the first beat. Never throws. */
export function openModelUnreachable(file: string, assistantId: string | number): ModelUnreachable {
  let { outage, overAtMs } = readKept(file)
  let stoodDown = false
  /** The transcript being followed, and how far it was read. */
  let reading: { path: string; offset: number } | null = null
  /** The chats people asked in, for the turn that runs now. */
  let turn: { key: string | null; chats: string[] } = { key: null, chats: [] }
  let owed: OwedRow[] = []
  let promptAtMs: number | null = null
  let failedAtMs: number | null = null
  let ended: { failedAtMs: number; promptAtMs: number } | null = null

  const move = (next: Outage | null): void => {
    if (JSON.stringify(next) === JSON.stringify(outage)) return
    if (outage && next === null) overAtMs = Math.max(overAtMs, outage.atMs)
    outage = next
    writeKept(file, { outage, overAtMs })
  }

  /** With no row owed, a beat may tell of the newest failed turn. */
  const release = (): void => {
    if (outage && owed.length === 0) move({ ...outage, told: { atMs: outage.atMs, text: outage.text } })
  }

  const asError = (failed: Failed | null) =>
    failed && { code: MODEL_UNREACHABLE_CODE, message: failed.text, at: new Date(failed.atMs).toISOString() }

  /** The person whose card this is waits on the turn that runs now. */
  const joinTurn = (card: string): void => {
    const chat = askedIn(card, String(assistantId))
    if (chat !== null && !turn.chats.includes(chat)) turn.chats.push(chat)
  }

  function read(entry: Record<string, unknown>, first: boolean, nowMs: number, claudeStartedAtMs: number | null): void {
    if (isPrompt(entry)) {
      const key = turnKeyOf(entry)
      if (key === null || key !== turn.key) turn = { key, chats: [] }
      joinTurn(textOf((entry.message as Record<string, unknown>).content))
      return
    }
    const card = takenInMidTurn(entry)
    if (card !== null) return joinTurn(card)
    if (isRealAnswer(entry)) {
      // By its own time: a resumed session's file can repeat answers from before the outage.
      const atMs = timeOf(entry)
      if (outage && atMs > outage.atMs) move(null)
      if (first) owed = owed.filter((row) => !(atMs > row.atMs))
      return
    }
    for (const chat of repliedIn(entry)) turn.chats = turn.chats.filter((one) => one !== chat)
    const failure = modelUnreachableFailure(entry)
    if (failure === null) return
    const { chats } = turn
    turn = { key: null, chats: [] }
    failedAtMs = Math.max(failedAtMs ?? 0, failure.atMs)
    // On a first read, not the row of a turn that was told already or whose outage is over, and not history.
    if (!first || failure.atMs > Math.max(outage?.told?.atMs ?? 0, overAtMs, nowMs - ROW_FRESH_MS)) {
      owed = [...owed, ...chats.map((chatId) => ({ chatId, failureId: failure.uuid, atMs: failure.atMs, code: failure.code }))].slice(-OWED_MAX)
    }
    if (outage) {
      if (failure.atMs > outage.atMs) move({ ...outage, atMs: failure.atMs, text: failure.text })
      return
    }
    if (first && failure.atMs <= overAtMs) return
    // Found on a first read, a failure of an earlier claude is history: this one may reach its server.
    if (first && claudeStartedAtMs !== null && claudeStartedAtMs > failure.atMs + CLAUDE_START_SKEW_MS) return
    move({ atMs: failure.atMs, text: failure.text, told: null })
  }

  /** The complete lines after what was read, and whether they are a transcript's first read. */
  function appended(path: string): { lines: string[]; first: boolean } {
    let fd: number
    try {
      fd = openSync(path, 'r')
    } catch {
      return { lines: [], first: false }
    }
    try {
      const { size } = fstatSync(fd)
      const first = reading === null || reading.path !== path || size < reading.offset
      const from = first ? Math.max(0, size - FIRST_READ_BYTES) : reading!.offset
      if (size === from) {
        reading = { path, offset: from }
        return { lines: [], first }
      }
      const buf = Buffer.alloc(size - from)
      const chunk = buf.subarray(0, readSync(fd, buf, 0, buf.length, from))
      const end = chunk.lastIndexOf(0x0a) + 1
      reading = { path, offset: from + end }
      return { lines: chunk.subarray(0, end).toString('utf8').split('\n'), first }
    } finally {
      closeSync(fd)
    }
  }

  return {
    error: () => asError(outage),
    report: () => asError(outage?.told ?? null),
    notePrompt(atMs) {
      if (Number.isFinite(atMs) && atMs > (promptAtMs ?? 0)) promptAtMs = atMs
    },
    look({ path, nowMs, claudeStartedAtMs }) {
      if (stoodDown) {
        stoodDown = false
        ;({ outage, overAtMs } = readKept(file))
      }
      if (path === null) return
      const { lines, first } = appended(path)
      if (first) turn = { key: null, chats: [] }
      for (const line of lines) {
        let entry: unknown
        try {
          entry = JSON.parse(line)
        } catch {
          continue
        }
        if (isRecord(entry)) read(entry, first, nowMs, claudeStartedAtMs)
      }
      release()
    },
    endedTurnAtMs() {
      // Asked again for each prompt: a prompt's hook line can be drained after the look that saw its failure.
      if (promptAtMs === null || failedAtMs === null || failedAtMs < promptAtMs) return null
      if (ended?.failedAtMs === failedAtMs && ended.promptAtMs === promptAtMs) return null
      ended = { failedAtMs, promptAtMs }
      return failedAtMs
    },
    owed: () => [...owed],
    settle(row) {
      // Stood down meanwhile: the list is another daemon's now, and what it told is in the file.
      if (stoodDown) return
      owed = owed.filter((one) => one.failureId !== row.failureId || one.chatId !== row.chatId)
      release()
    },
    standDown() {
      stoodDown = true
      reading = null
      owed = []
      ;({ outage, overAtMs } = readKept(file))
    },
  }
}
