/**
 * Poll-core: the pure decision layer for the plugin's REST polling
 * (SERVERPERF proposals P1 delta polling + P6 cadence hygiene, 2026-07-17).
 *
 * Context: the plugin fleet was 83 percent of ALL backend traffic
 * (302,410 full GET /chats/:id/messages 200s/day) because every poll
 * refetched the full newest-50 window with no If-None-Match, and any
 * meeting / pending permission / WS drop fast-polled the ENTIRE chat list
 * at 2s. The backend already supports `afterId` delta cursors
 * (chat.controller.ts declares it; message.repository.ts implements
 * `m.id > $N`) and Express weak ETags (the Hermes python client's
 * _conditional_get proves the 304 path works in production).
 *
 * Everything here is pure and unit-tested (test/poll-core.test.ts);
 * server.ts owns the impure wiring (fetch, state maps, timers).
 */

// ── NOT_MODIFIED sentinel (P1c) ──────────────────────────────────────────────
// Returned by bgosGet when the backend answers 304. A unique symbol so no
// real JSON payload can ever equal it. Every bgosGet caller must handle it:
// poll loops skip the iteration, value-returning callers go through the
// cached-body wrapper (bgosGetCachedOn304 in server.ts).

export const NOT_MODIFIED: unique symbol = Symbol('bgos.not-modified')

export function isNotModified(value: unknown): value is typeof NOT_MODIFIED {
  return value === NOT_MODIFIED
}

/** The author fields needed to reject a polled copy of our own peer send. */
export interface PollMessageAuthor {
  sender: string | null
  senderAssistantId?: unknown
  sender_assistant_id?: unknown
}

function finiteAssistantId(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value !== 'string' || value.trim().length === 0) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Fail-open poll author filter. Only a user-slot row with explicit, finite
 * provenance matching this assistant is suppressed. Human, legacy, malformed,
 * system, and assistant rows remain eligible for the normal forwarding rules.
 */
export function shouldForwardPollMessage(
  message: PollMessageAuthor,
  assistantId: string | number,
): boolean {
  if (message.sender !== 'user') return true
  const ownId = finiteAssistantId(assistantId)
  if (ownId === null) return true
  const authorIds = [message.senderAssistantId, message.sender_assistant_id]
  return !authorIds.some((value) => finiteAssistantId(value) === ownId)
}

/**
 * Claim the top-level messageId returned by an outbound peer-style send.
 * Null, missing, and malformed ids are ignored.
 */
export function rememberReturnedMessageId(
  result: unknown,
  rememberForwarded: (messageId: number) => void,
): number | null {
  if (result === null || typeof result !== 'object') return null
  const raw = (result as { messageId?: unknown }).messageId
  if (raw === null || raw === undefined) return null
  const messageId = Number(raw)
  if (!Number.isFinite(messageId)) return null
  rememberForwarded(messageId)
  return messageId
}

// ── Per-key ETag cache (P1c) ─────────────────────────────────────────────────
// Modeled on the Hermes client (hermes-channel-bgos bgos_api.py
// _conditional_get): store the validator from each 200, send If-None-Match on
// the next request for the same key, drop the validator when the server stops
// sending one (an old backend simply keeps answering 200 + full body, so this
// is safe to ship ahead of any backend change). Bounded so a long-lived
// daemon monitoring hundreds of chats cannot grow without limit; eviction is
// oldest-first (Map insertion order, refreshed on re-record).
//
// Known limit (by design, do NOT fight it here): chats containing S3 files
// never 304 because the per-poll presign refresh churns the body bytes.
// afterId is the win there: idle deltas return an empty window with no files.

export class EtagCache {
  private readonly maxEntries: number
  private readonly etags = new Map<string, string>()

  constructor(maxEntries = 2000) {
    this.maxEntries = Math.max(1, maxEntries)
  }

  /** The stored validator to send as If-None-Match, if any. */
  ifNoneMatch(key: string): string | undefined {
    return this.etags.get(key)
  }

  /** Record the validator from a 200 (null/undefined/empty clears it). */
  record(key: string, etag: string | null | undefined): void {
    if (!etag) {
      this.etags.delete(key)
      return
    }
    this.etags.delete(key)
    this.etags.set(key, etag)
    while (this.etags.size > this.maxEntries) {
      const oldest = this.etags.keys().next().value
      if (oldest === undefined) break
      this.etags.delete(oldest)
    }
  }

  /**
   * Drop the validator so the next request refetches unconditionally. Called
   * when processing failed AFTER the validator was recorded: without this, a
   * later 304 would skip rows the cursor never advanced over.
   */
  invalidate(key: string): void {
    this.etags.delete(key)
  }

  get size(): number {
    return this.etags.size
  }
}

// ── Chat poll request builder (P1a) ──────────────────────────────────────────

export interface ChatPollRequest {
  /** API path relative to /api/v1, ready for bgosGet. */
  path: string
  /** ETag cache key: per chat, stable across full and delta URLs. */
  cacheKey: string
  mode: 'full' | 'delta'
}

/**
 * Decide how to poll one chat.
 *
 *  - First poll (lastSeen 0): FULL fetch, exactly as before. The first-poll
 *    backlog heuristic in pollChat needs the whole recent window to find the
 *    last real user->assistant reply boundary.
 *  - Chat with tracked unanswered inline buttons: FULL fetch. A button click
 *    UPDATES an existing row (answeredAt flips from null) without inserting a
 *    new one, so an afterId window would never show the flip; both the
 *    button_clicked channel event and the inline permission Allow/Deny
 *    resolution depend on observing it. These chats are rare and transient
 *    (the set empties as soon as the buttons are answered or superseded).
 *  - forceFull (a chat's first poll after boot, now that cursors persist
 *    across restarts): FULL fetch. The unanswered-inline-button baseline is
 *    in-memory and lost on restart, and a delta window cannot contain the
 *    OLDER assistant rows that still have open buttons, so without one full
 *    boot fetch a click on a pre-restart button would never be detected.
 *    Costs exactly what the pre-persistence restart poll cost (that one was
 *    a full fetch too, via lastSeen 0).
 *  - Everything else: delta fetch with afterId=<last seen id>. Idle chats
 *    then cost an empty window that the ETag layer turns into a 304.
 *
 * The cache key is per chat rather than per URL: the delta URL changes every
 * time the cursor moves, so URL-keyed validators would never hit. Sharing one
 * key across modes is safe because a 304 means the body is byte-identical to
 * a response this plugin already fully processed.
 */
export function buildChatPollRequest(opts: {
  chatId: string
  userId: string
  lastSeen: number
  unansweredButtonCount: number
  forceFull?: boolean
}): ChatPollRequest {
  const { chatId, userId, lastSeen, unansweredButtonCount, forceFull } = opts
  const base = `chats/${chatId}/messages?userId=${userId}`
  const cacheKey = `poll:${chatId}`
  if (lastSeen <= 0 || unansweredButtonCount > 0 || forceFull) {
    return { path: `${base}&withPagination=1`, cacheKey, mode: 'full' }
  }
  return { path: `${base}&afterId=${lastSeen}&withPagination=1`, cacheKey, mode: 'delta' }
}

// ── The catch up walk (D04-1) ────────────────────────────────────────────────
//
// THE SERVER'S RULE, which decides the shape of everything below: a read returns
// the NEWEST `limit` rows of its range, oldest first (BGOS message.repository.ts,
// inner ORDER BY m.id DESC LIMIT n, outer ORDER BY id ASC). So a read of a chat
// with more rows above the cursor than fit a page returns the top of them, and
// moving the cursor to its newest id skipped the rest for good, without a word:
// 51 missed rows lost 1, 80 lost 30, on the delta read and the boot read alike.
// Reading again with afterId set to the newest id only goes up and skips the same
// rows. The way to the cursor is DOWN, with beforeId, and nothing can be delivered
// until the walk has reached it, because the rows must go out oldest first and a
// failed page must leave the cursor where it was.

/** The server's default page: the first read of a poll takes it, so an idle read stays flat. */
export const CHAT_PAGE_DEFAULT_LIMIT = 50

/** The most the server returns in one page (it clamps limit to 1..200). */
export const CHAT_OLDER_PAGE_LIMIT = 200

/**
 * The next page down. `afterId` keeps the page above the cursor, so a chat with
 * years of history below it never costs more than the rows actually owed.
 * On a first read (no cursor) there is no lower bound, and the walk stops on
 * firstPollNeedsOlderRows instead.
 */
export function buildOlderPagePath(opts: {
  chatId: string
  userId: string
  lastSeen: number
  beforeId: number
}): string {
  const { chatId, userId, lastSeen, beforeId } = opts
  const above = lastSeen > 0 ? `&afterId=${lastSeen}` : ''
  return `chats/${chatId}/messages?userId=${userId}&beforeId=${beforeId}&limit=${CHAT_OLDER_PAGE_LIMIT}${above}&withPagination=1`
}

/**
 * Could older rows exist below this page? `hasMore` is the server's own answer,
 * from a probe row, so it is believed in both directions. A backend that does not
 * send it (from before BGOS #700) is read the old way: only a full page can have
 * anything under it.
 */
export function pageMayHaveOlderRows(page: { rowCount: number; hasMore?: unknown; limit: number }): boolean {
  if (typeof page.hasMore === 'boolean') return page.hasMore
  return page.rowCount >= page.limit
}

/**
 * Where a first read's owed rows start: the chat's live floor (see chatLiveFloor
 * in server.ts), or just above the cursor if another read moved it while this one
 * was in flight. Rows from here up are owed in full; only the rows below go through
 * the walk back.
 */
export function firstReadOwedFrom(opts: { liveFloor: number | undefined; cursorNow: number }): number {
  return Math.min(
    opts.liveFloor ?? Number.POSITIVE_INFINITY,
    opts.cursorNow > 0 ? opts.cursorNow + 1 : Number.POSITIVE_INFINITY,
  )
}

/**
 * Should a first read (no cursor) look further down? The same rules as
 * selectFirstPollBacklogIds, read from the newest row, and it must stop exactly
 * where more rows would change nothing the selection returns: at a real reply
 * (everything older was handled), at a row the first run gate refuses (everything
 * older is older still), or when a group's history cap is full. Without those
 * stops a first install would page through every chat's whole history for rows it
 * was always going to withhold. Running out of rows is the only reason to go on.
 */
export function firstPollNeedsOlderRows(opts: {
  rows: FirstPollRow[]
  recentCutoffMs: number | null
  historyCap: { beforeMs: number; max: number } | null
}): boolean {
  const { rows, recentCutoffMs, historyCap } = opts
  let history = 0
  for (let i = rows.length - 1; i >= 0; i--) {
    const m = rows[i]!
    if (m.pendingEmptySystem) continue
    if (recentCutoffMs !== null && (m.sentDateMs === null || m.sentDateMs < recentCutoffMs)) return false
    if (m.sender === 'assistant') {
      if (answersInboundTurn(rows, i)) return false
      continue
    }
    if (m.sender !== 'user' && m.sender !== 'system') continue
    if (historyCap && (m.sentDateMs === null || m.sentDateMs < historyCap.beforeMs) && ++history >= historyCap.max) {
      return false
    }
  }
  return true
}

/**
 * Should this read fetch another page? With a cursor, until the rows held touch it:
 * `hasMore` alone would walk a long chat to its first row on every full read,
 * though nothing below the cursor is owed. Without one, see firstPollNeedsOlderRows.
 */
export function readNeedsOlderPage(opts: {
  mayHaveOlder: boolean
  oldestId: number
  lastSeen: number
  firstRead: {
    rows: FirstPollRow[]
    recentCutoffMs: number | null
    historyCap: { beforeMs: number; max: number } | null
  } | null
}): boolean {
  if (!opts.mayHaveOlder) return false
  if (opts.firstRead) return firstPollNeedsOlderRows(opts.firstRead)
  return opts.oldestId > opts.lastSeen + 1
}

/**
 * Read down until `needsOlder` says the read is whole, and return every row held,
 * oldest first, each once. A read the first page finishes does nothing here, so an
 * idle chat still costs one conditional GET.
 *
 * No cap on rows or pages: the row is "however many there are". What stops a server
 * that does not honour beforeId from spinning this forever is the progress check: a
 * page with no row below the one above it ends the walk, `onNoProgress` says so, and
 * the rows held carry on. An error from `fetchOlder` goes up: the caller delivers
 * nothing and moves no cursor, and the next read starts over.
 */
export async function walkOlderPages<R>(opts: {
  rows: R[]
  mayHaveOlder: boolean
  idOf: (row: R) => number
  needsOlder: (rowsOldestFirst: R[], mayHaveOlder: boolean) => boolean
  fetchOlder: (beforeId: number) => Promise<{ rows: R[]; mayHaveOlder: boolean }>
  /** Wraps the whole walk: it runs inside a tick, and the pairing lock goes stale in 15 s. */
  during: <T>(work: () => Promise<T>) => Promise<T>
  onNoProgress: (beforeId: number) => void
}): Promise<R[]> {
  const { idOf, needsOlder, fetchOlder } = opts
  const oldestFirst = (rows: R[]) => [...rows].sort((a, b) => idOf(a) - idOf(b))
  const first = oldestFirst(opts.rows)
  if (!needsOlder(first, opts.mayHaveOlder)) return first
  return opts.during(async () => {
    let held = first
    let mayHaveOlder: boolean = opts.mayHaveOlder
    do {
      const beforeId = idOf(held[0]!)
      const page = await fetchOlder(beforeId)
      const older = oldestFirst(page.rows.filter((r) => idOf(r) < beforeId))
      if (older.length === 0) {
        if (page.mayHaveOlder) opts.onNoProgress(beforeId)
        return held
      }
      held = [...older, ...held]
      mayHaveOlder = page.mayHaveOlder
    } while (needsOlder(held, mayHaveOlder))
    return held
  })
}

// ── Cursor advance (P1b) ─────────────────────────────────────────────────────

/**
 * Advance the per-chat last-seen cursor after a successfully processed poll.
 *
 * Never steps OVER a system wake card whose body has not landed yet (the
 * empty write-1 state): the cursor parks just below the lowest pending id so
 * the row stays inside every subsequent afterId window until the body-fill
 * UPDATE (same id) lands, and the body change also breaks the 304. This is
 * what keeps the scheduler wake-card body-fill path working under delta
 * polling. Never moves the cursor backward.
 */
export function advanceCursor(opts: {
  lastSeen: number
  maxId: number
  pendingEmptyIds: number[]
}): number {
  const { lastSeen, maxId, pendingEmptyIds } = opts
  // A loop, not a spread: one read can now be longer than the engine's argument limit.
  let cap = maxId
  for (const id of pendingEmptyIds) cap = Math.min(cap, id - 1)
  return Math.max(lastSeen, cap)
}

// ── First-poll backlog selection + first-run gate (restart-replay fix) ───────

/**
 * On a genuine first install there is no cursor file at all, so EVERY chat
 * looks new. Dormant history must not be delivered then: only messages sent
 * within this window before daemon start qualify for the first-poll backlog.
 */
export const FIRST_RUN_RECENT_WINDOW_MS = 10 * 60_000

/** Parse a message sentDate into epoch ms; null when absent or unparseable. */
export function sentDateToMs(sentDate: string | null | undefined): number | null {
  if (!sentDate) return null
  const t = Date.parse(sentDate)
  return Number.isFinite(t) ? t : null
}

/**
 * Was this message sent before the daemon started? The poll lane's backlog
 * rule (its boot poll frames as backlog what was sent before DAEMON_START_MS),
 * for the lanes that carry no backlog flag of their own: the update stream,
 * which can replay what arrived while the daemon was down, and the socket,
 * whose frame carries a sent date (an ISO string, or epoch milliseconds). An
 * earlier process may have answered such a message, so it is never a reason
 * to send (lib/private-turn.mjs emailSendBasis). Unknown dates are not
 * before: a live frame with no date is now.
 */
export function sentBeforeStart(sentDate: unknown, startMs: number): boolean {
  const t = typeof sentDate === 'number' ? (Number.isFinite(sentDate) ? sentDate : null) : typeof sentDate === 'string' ? sentDateToMs(sentDate) : null
  return t !== null && t < startMs
}

/** The projection of a chat message that first-poll selection needs. */
export interface FirstPollRow {
  id: number
  sender: string | null
  /** True for a system wake card still in its empty write-1 state. */
  pendingEmptySystem: boolean
  sentDateMs: number | null
  /**
   * True for an inbound email this agent's session was HANDED (its id is in
   * lib/handed-email-store.ts): read, never answered, so restart recovery
   * never re-offers it. An email below the cursor that was never handed (held
   * for an owner turn and dropped on exit) leaves this false and comes back.
   */
  emailHanded?: boolean
  /**
   * Set on a scheduled fire (lib/private-turn.mjs scheduledFireOf): the task it
   * belongs to, null when it names none, and what the agent's own record knows
   * of its run. Restart recovery reads it (fireLeftOut); nothing else does.
   */
  fire?: { task: string | null; run: 'over' | 'open' | 'before' | null }
}

/**
 * Only our assistant row answers a human-led turn. Other room agents supply
 * context for that turn, never an answer on our behalf. System traffic and
 * proactive assistant rows separate turns; a page without the human anchor
 * cannot yet establish a reply boundary. Preserve sender identity regardless
 * of collection policy. The context scan strictly decreases its row index.
 */
function answersInboundTurn(rows: FirstPollRow[], assistantIndex: number): boolean {
  if (rows[assistantIndex]?.sender !== 'assistant') return false
  let previous = assistantIndex - 1
  while (previous >= 0 && rows[previous]!.sender === 'room_agent') previous--
  return previous >= 0 && rows[previous]!.sender === 'user'
}

/**
 * How many rows of a group's history the first read of a group chat hands
 * over: the newest this many of the rows sent before this daemon first listed
 * the group (see `historyCap` on selectFirstPollBacklogIds, and pollChat).
 */
export const MAX_GROUP_HISTORY_FORWARD = 10

/**
 * Decide which messages the FIRST poll for a chat (no cursor yet) forwards
 * as [backlog]. Extracted verbatim from pollChat so it is testable and so
 * the first-run gate has one home.
 *
 * The walk-back heuristic: scan from the newest row backward, collecting
 * user/system messages, and stop only
 * at our reply to a human-led turn, across optional room-agent context.
 * Proactive assistant rows (preceded
 * by another assistant row, or by nothing) do not terminate the scan, and
 * pending-empty system rows are skipped (the cursor parks under them so a
 * later poll re-reads them once the body fills).
 *
 * NO CAP (0.71.10), except `historyCap`. This used to stop after the newest
 * 10 rows, and the cursor then moved to the newest row of the read, so every
 * older unanswered row in the same read was skipped for good, without a word:
 * 4 of 14 in a chat that was empty at boot (Data's D04 probes, 2026-10-19).
 * Everything the walk-back collects from the read is returned; the reply stop
 * above and the first-run gate below are what keep answered and dormant
 * history out. The one cap left is `historyCap`, which pollChat passes for a
 * group chat only: of the rows sent before `beforeMs` (or of unknown age),
 * only the newest `max` are returned (Data's gate of #265).
 *
 * The gate: with `recentCutoffMs` set (genuine first run, no cursor file),
 * only collected rows sent at or after the cutoff qualify. Rows with an
 * unknown sent date do not qualify, unknown age must not read as recent.
 * With `recentCutoffMs` null (a cursor file existed, this chat is genuinely
 * new to us) the collection is returned ungated, the old behavior.
 *
 * Rows must be ordered oldest -> newest by id; returned ids keep that order.
 */
export function selectFirstPollBacklogIds(opts: {
  rows: FirstPollRow[]
  recentCutoffMs: number | null
  /**
   * Rows sent before `beforeMs` (or of unknown age) are history the agent may
   * never have been part of: only the newest `max` of them are returned.
   * Rows sent from `beforeMs` on are not touched. Null or absent: no cap.
   */
  historyCap?: { beforeMs: number; max: number } | null
  /** Collect optional room context without changing its role at reply boundaries. */
  includeRoomAgents?: boolean
}): number[] {
  const { rows, recentCutoffMs } = opts
  const collected: FirstPollRow[] = []
  for (let i = rows.length - 1; i >= 0; i--) {
    const m = rows[i]!
    if (m.pendingEmptySystem) continue
    if (m.sender === 'user' || m.sender === 'system' || (opts.includeRoomAgents && m.sender === 'room_agent')) {
      collected.push(m)
      continue
    }
    if (m.sender === 'assistant') {
      if (answersInboundTurn(rows, i)) {
        // Real reply, everything older was handled. Stop here.
        break
      }
      // Proactive assistant message, keep scanning backward.
    }
  }
  collected.reverse()
  const qualified =
    recentCutoffMs === null
      ? collected
      : collected.filter((m) => m.sentDateMs !== null && m.sentDateMs >= recentCutoffMs)
  if (!opts.historyCap) return qualified.map((m) => m.id)
  const { beforeMs, max } = opts.historyCap
  const history = qualified.filter((m) => m.sentDateMs === null || m.sentDateMs < beforeMs)
  const dropped = new Set(history.slice(0, Math.max(0, history.length - max)).map((m) => m.id))
  return qualified.filter((m) => !dropped.has(m.id)).map((m) => m.id)
}

// ── Restart recovery for a message nobody answered ───────────────────────────

/**
 * How far back a restart will look for a message the previous session never
 * answered.
 *
 * NOT `FIRST_RUN_RECENT_WINDOW_MS` (10 minutes), which answers a different
 * question: on a genuine first install, dormant history must not be delivered
 * at all. Here the daemon has a cursor and has been running, so a message from
 * this morning that nobody answered is a real thing still owed, not history.
 * The exemplar this exists for had a 20 minute gap (Argus, 2026-09-24, KC's
 * question at 14:29Z answered at 14:53Z only after a person nudged him), and a
 * shared account that runs out of credit can mute a fleet for hours.
 *
 * It is a DAY and not a week because the re-offer happens on every boot: a
 * message nobody has answered in two days is not going to be answered by
 * re-delivering it a fifth time, and a wide window turns a crash loop into a
 * flood.
 */
export const RESTART_RECOVERY_WINDOW_MS = 24 * 60 * 60_000

/**
 * On the FIRST poll after a restart, which messages at or BELOW the persisted
 * cursor should be handed to the agent again because the previous session
 * consumed them and never answered.
 *
 * THE DEFECT THIS EXISTS FOR (board row 294a571a, raised 2026-09-06). The
 * per-chat cursor advances when a message is FORWARDED, not when it is
 * ANSWERED. So a session that is handed a message and then cannot act on it,
 * because its account hit a limit, because the model call failed, because it
 * was killed mid turn, leaves that message below the cursor forever: the delta
 * window starts above it, `selectFirstPollBacklogIds` only runs when there is
 * no cursor at all, and a restart hands the new session nothing. The clean
 * exemplar is KC's own question to Argus on 2026-09-24, consumed at 14:29Z by
 * a session whose every model call was refused, still unanswered after the
 * restart, and answered only when a person noticed and asked again.
 *
 * THE RULE IS THE SAME WALK-BACK `selectFirstPollBacklogIds` USES, on purpose:
 * scan from the newest row backward, collect user and system rows, and stop at
 * our reply to a human-led turn, preserving intervening room-agent identity.
 * That stop is what makes this safe. If the previous session DID answer,
 * there is an assistant row after the user row and
 * the scan stops before reaching it, so an answered message is never re-offered.
 * A proactive assistant row (a cron check in, an external trigger) does not
 * terminate the scan, because it is not an answer to anything.
 *
 * THREE LIMITS, each of which is a way this could have made things worse:
 *   - ONLY AT OR BELOW THE CURSOR. Rows above it are delivered by the ordinary
 *     delta path on this same poll, so including them here would hand the agent
 *     the same message twice in one turn.
 *   - AN AGE WINDOW, and a row with NO sent date does not qualify. Unknown age
 *     must not read as recent; that is the same rule the first run gate states.
 *   - A CAP, so a chat where nothing was ever answered cannot dump its history
 *     into the agent's context on every boot.
 *
 * A SCHEDULED FIRE THAT ALREADY RAN IS LEFT OUT (feedback 6d1dfdb9, 2026-12-22).
 * A reply is an agent row right above a PERSON's row, so the agent's own answer
 * to a scheduled wake never stopped the scan nor counted for the wake: every
 * restart handed the newest 10 answered wakes of every chat back, each a full
 * prompt with every hook, and one agent sat behind a run of them for hours. They
 * also filled the cap, over a question a person was still owed. The server sent
 * each of them once; it was this scan that asked again. So the agent's own
 * record decides, and a fire left out takes no place in the cap:
 *   - its run is over: a turn that carried it ran to its end;
 *   - it was recorded by a version that did not keep that, and the agent wrote
 *     in this chat after it;
 *   - a newer fire of the same task is here. One run stands for the ones before
 *     it, as the server folds the runs an agent was away for into one.
 * A fire that was cut off, and one the record does not know, still comes back.
 *
 * Rows must be ordered oldest to newest by id; returned ids keep that order.
 */
export function selectRestartRecoveryIds(opts: {
  rows: FirstPollRow[]
  /** The persisted cursor. Rows above it are the delta path's job. */
  lastSeen: number
  maxForward: number
  nowMs: number
  windowMs?: number
  /** Told each fire this leaves out that would have come back, newest first. */
  onFireLeftOut?: (id: number) => void
}): number[] {
  const { rows, lastSeen, maxForward, nowMs } = opts
  const windowMs = opts.windowMs ?? RESTART_RECOVERY_WINDOW_MS
  if (lastSeen <= 0 || maxForward <= 0) return []
  const inWindow = (m: FirstPollRow) => m.sentDateMs !== null && nowMs - m.sentDateMs <= windowMs

  // Newest row first, like the scan: what is newer than the row being looked at.
  const newerTasks = new Set<string>()
  let agentWroteSince = false
  const fireLeftOut = ({ task, run }: NonNullable<FirstPollRow['fire']>): boolean => {
    const newerFire = task !== null && newerTasks.has(task)
    if (task !== null) newerTasks.add(task)
    return newerFire || run === 'over' || (run === 'before' && agentWroteSince)
  }

  const collected: FirstPollRow[] = []
  for (let i = rows.length - 1; i >= 0; i--) {
    const m = rows[i]!
    if (m.pendingEmptySystem) continue
    if (m.fire && fireLeftOut(m.fire)) {
      if (m.id <= lastSeen && inWindow(m)) opts.onFireLeftOut?.(m.id)
      continue
    }
    // An email a session was handed is read and never answered, so it would
    // come back on every boot. Only one in the saved handed list is skipped:
    // the cursor moves before the card is written, so an email held and dropped
    // sits below it unhanded and must come back. Mail that came in while the
    // agent was down sits above the cursor: the delta path's row.
    if (m.emailHanded) continue
    if (m.sender === 'user' || m.sender === 'system') {
      // Above the cursor is the delta path's row, not ours. Keep scanning:
      // the unanswered row we want can sit below a newer one.
      if (m.id <= lastSeen) {
        collected.push(m)
        if (collected.length >= maxForward) break
      }
      continue
    }
    if (m.sender === 'assistant') {
      if (answersInboundTurn(rows, i)) {
        // A real reply. Everything older was answered; stop.
        break
      }
      // Proactive assistant row, not an answer. Keep scanning backward.
      agentWroteSince = true
    }
  }
  collected.reverse()
  return collected.filter(inWindow).map((m) => m.id)
}

// ── Button-click transition detection (single-announce contract) ─────────────

/** The projection of a polled message that click detection needs. */
export interface ClickRow {
  id: number
  sender: string | null
  messageType?: string | null
  /** True when the row still carries option buttons. */
  hasOptions: boolean
  /** True once `answered_at` is set on the row. */
  answered: boolean
  /** True for a browser download card (isBrowserDownloadCard): never watched, never announced. */
  browserDownloadCard?: boolean
}

/**
 * A browser download card: the browser host's ask about a file the page downloaded, or its notice that one is kept for
 * the owner. The file may be the owner's own, so a tap on the card is the owner's business: the agent is never told of
 * it, and never quoted the card's text, which names the file. Known by the browser_gate block, which only the host's
 * card route writes.
 */
export function isBrowserDownloadCard(approvalMeta: unknown): boolean {
  if (!approvalMeta || typeof approvalMeta !== 'object') return false
  const meta = approvalMeta as { tool?: unknown; browser_gate?: unknown }
  if (meta.tool !== 'browser_gate') return false
  const gate = meta.browser_gate as { kind?: unknown } | null | undefined
  return !!gate && typeof gate === 'object' && gate.kind === 'download'
}

/**
 * Decide which button clicks THIS poll should announce to the agent, and what
 * the chat's unanswered-button set becomes.
 *
 * THE SINGLE-ANNOUNCE CONTRACT. This poll is the ONLY path by which a Claude
 * Code agent learns about a button tap: the daemon registers no `inbound_click`
 * WS listener, and the backend correspondingly withholds that push from
 * unpaired assistants (backend `message.service.ts`, `if (pairingId !== null)`,
 * pinned by `message.service.click-delivery.spec.ts`). A tap must therefore be
 * announced exactly once here, no matter how many times the message is polled
 * afterwards, and anyone adding a WS listener must retire this detector in the
 * same change or the agent hears every tap twice.
 *
 * The rule (extracted verbatim from pollChat, behaviour unchanged): announce a
 * message only on a real live transition, i.e. we saw THIS id unanswered on a
 * previous poll and it is answered now. That is what makes it once-only:
 * announcing removes the id from the set (it is answered, so it does not go
 * into `nextUnanswered`), so a later poll of the same answered row finds no
 * prior unanswered entry and stays silent.
 *
 * On the FIRST poll for a chat we only baseline the unanswered set and never
 * announce. Historic clicks from before the daemon started are not replayed
 * (they once were, which flooded Claude Code's context on every restart).
 *
 * `ask_user_input` rows are never clicks. One that belongs to a group the ask
 * tracker holds (`trackedAsks`, lib/ask-tracker.ts) and is answered goes to
 * `askAnswered` instead, on ANY poll, a first poll after a restart included:
 * unlike a historic tap, a tracked question is a promise this daemon made and
 * its answer is due however late. The tracker keeps the first answer per
 * question, so handing the same row over on every poll is harmless.
 */
export function selectClickTransitions(opts: {
  rows: ClickRow[]
  prevUnanswered: ReadonlySet<number>
  isFirstPoll: boolean
  /** Message ids of every question in a pending ask group. */
  trackedAsks?: ReadonlySet<number>
}): { announce: number[]; nextUnanswered: Set<number>; askAnswered: number[] } {
  const announce: number[] = []
  const nextUnanswered = new Set<number>()
  const askAnswered: number[] = []
  for (const row of opts.rows) {
    if (row.sender !== 'assistant') continue
    if (row.browserDownloadCard) continue
    if (opts.trackedAsks?.has(row.id)) {
      if (row.answered) askAnswered.push(row.id)
      continue
    }
    if (row.messageType === 'ask_user_input') continue
    if (!row.hasOptions) continue
    if (!row.answered) {
      nextUnanswered.add(row.id)
      continue
    }
    if (opts.isFirstPoll) continue
    if (!opts.prevUnanswered.has(row.id)) continue
    announce.push(row.id)
  }
  return { announce, nextUnanswered, askAnswered }
}

// ── Cadence planning (P6d/P6e) ───────────────────────────────────────────────

/**
 * WS healthy: the full sweep is NOT the delivery path, it is the recovery
 * guarantee that makes the push model safe. Live traffic arrives on the
 * `inbound_message` WS event; this sweep exists to heal the cases push cannot
 * (an event emitted while we were mid-reconnect, a room we were silently
 * dropped from, a body that changed without an event).
 *
 * 5 minutes, raised from 60s (egress audit 2026-07-26). At 60s the sweep was
 * the single largest source of traffic on the whole platform: agent daemons
 * were ~98% of egress and ~975 chat-history requests/min came from this one
 * timer. Five minutes keeps the recovery guarantee while costing a fifth of
 * the requests.
 *
 * The cost is bounded and is NOT delivery latency in the normal case:
 *   - push delivery is unchanged;
 *   - a WS RECONNECT does not wait for this interval, `connect` fires an
 *     immediate `pollAllChats()` catch-up (server.ts), so an outage is healed
 *     on reconnect, not on the next sweep;
 *   - while the WS is down the cadence is WS_DOWN_FULL_SWEEP_INTERVAL_MS, not
 *     this;
 *   - chats that need real reactivity (open meetings, pending permissions)
 *     are fast-scoped at the base tick between sweeps.
 * What DOES get slower is the one case where the socket reports `connected`
 * but is not actually receiving (a silent room drop): worst-case detection
 * moves from 60s to 5 min. That is the deliberate trade.
 */
export const HEALTHY_FULL_SWEEP_INTERVAL_MS = 5 * 60_000

/**
 * WS down: the poll IS the delivery path, so the global cadence tightens,
 * but NOT to the 2s base: 2s sweeps of the whole 600+ chat list were the P6
 * storm (and a sequential sweep of that size cannot finish in 2s anyway, so
 * per-chat latency was sweep-duration-bound, not interval-bound). 10s bounds
 * worst-case delivery latency during a WS outage at a fraction of the old
 * request volume. Chats that genuinely need 2s reactivity (open meetings,
 * pending permissions) are fast-scoped individually below.
 */
export const WS_DOWN_FULL_SWEEP_INTERVAL_MS = 10_000

/** Reconcile the always-on toggle every 15 min (P6e; was 2 min). The flag
 *  almost never changes and the boot-time check covers restarts; with the
 *  ETag layer the recurring fetch is usually a 304 as well. */
export const RECONCILE_ALWAYS_ON_INTERVAL_MS = 15 * 60_000

/**
 * The full-sweep cadence, as an ABSOLUTE interval.
 *
 * This used to be a multiple of the scheduler's base tick
 * (`base * HEALTHY_MULTIPLIER`), which made the recovery cadence an accident
 * of BGOS_POLL_INTERVAL_MS: an operator who tuned the tick silently retuned
 * the safety net with it. The sweep is a wall-clock guarantee, so it is
 * expressed in wall-clock time. `Math.max` keeps it coherent for an operator
 * who sets a base tick coarser than the target: a sweep can never be due more
 * often than the scheduler ticks.
 */
export function globalIntervalMs(
  baseIntervalMs: number,
  wsHealthy: boolean,
): number {
  const target = wsHealthy
    ? HEALTHY_FULL_SWEEP_INTERVAL_MS
    : WS_DOWN_FULL_SWEEP_INTERVAL_MS
  return Math.max(baseIntervalMs, target)
}

/**
 * The chats that need 2s reactivity RIGHT NOW: chats with an open meeting
 * (turn changes feel snappy) plus chats with a pending permission awaiting a
 * user click. Only these are polled between full sweeps; the rest of the
 * monitored set rides the global cadence.
 */
export function fastScopeChatIds(opts: {
  meetingChatIds: Iterable<string>
  pendingPermissionChatIds: Iterable<string>
  /** Chats with a fresh inline-button prompt (see activeButtonPromptChatIds). */
  buttonPromptChatIds?: Iterable<string>
  /**
   * Chats with an unanswered plan card (see pendingPlanFastChatIds in
   * lib/plan-card.ts). A plan wait has no end, so unlike the three above this
   * one is bounded by a flat half hour and nothing else: the honest trade is
   * written out at PENDING_PLAN_FAST_MAX_MS.
   */
  pendingPlanChatIds?: Iterable<string>
}): string[] {
  const out = new Set<string>()
  for (const id of opts.meetingChatIds) out.add(String(id))
  for (const id of opts.pendingPermissionChatIds) out.add(String(id))
  for (const id of opts.buttonPromptChatIds ?? []) out.add(String(id))
  for (const id of opts.pendingPlanChatIds ?? []) out.add(String(id))
  return [...out]
}

/**
 * The latest inline-button prompt this daemon sent in a chat. One record per
 * chat on purpose: a later prompt replaces it, and a reply anchored to it
 * deletes it (the agent answered in words, the chips are moot). An unrelated
 * send does not touch it; the agent is the chatty one, not the user.
 */
export type ButtonPromptRecord = { messageId: number; sentAtMs: number }

/** A prompt older than this no longer earns 2s polling: someone who has not
 *  tapped in ten minutes is not about to, and the healthy sweep still catches
 *  a late tap. Without a bound an abandoned prompt pins its chat at 2s forever
 *  (Ares, 2026-09-05: a busy chat accumulates them faster than they resolve). */
export const BUTTON_PROMPT_FAST_WINDOW_MS = 10 * 60_000
/** Upper bound on chats fast-polled for prompts at once, newest first. */
export const BUTTON_PROMPT_FAST_CAP = 8

/**
 * Which chats currently earn 2s polling because this daemon sent an inline
 * button prompt there and has not seen the tap yet. Why this exists: without
 * the Agent Update Stream (off unless BGOS_UPDATE_STREAM=true) a click can
 * only reach the daemon on the chat sweep, and the WS-healthy sweep is a five
 * minute cycle (globalIntervalMs). Text rides the WS at once; a tap waited
 * up to five minutes. Kc saw 4.5 and 5.5 minutes on 2026-09-05.
 */
export function activeButtonPromptChatIds(
  prompts: ReadonlyMap<string, ButtonPromptRecord>,
  nowMs: number,
  opts: { windowMs?: number; cap?: number } = {},
): string[] {
  const windowMs = opts.windowMs ?? BUTTON_PROMPT_FAST_WINDOW_MS
  const cap = opts.cap ?? BUTTON_PROMPT_FAST_CAP
  return [...prompts.entries()]
    .filter(([, p]) => nowMs - p.sentAtMs >= 0 && nowMs - p.sentAtMs < windowMs)
    .sort((a, b) => b[1].sentAtMs - a[1].sentAtMs)
    .slice(0, Math.max(0, cap))
    .map(([chatId]) => chatId)
}

export type PollCyclePlan =
  | { kind: 'full' }
  | { kind: 'fast'; chatIds: string[] }
  | { kind: 'idle' }

/**
 * Decide what one 2s scheduler tick should do:
 *  - 'full' when the global interval elapsed (or at boot): discovery + every
 *    monitored chat.
 *  - 'fast' when fast-scope chats exist between full sweeps: poll ONLY them.
 *  - 'idle' otherwise: the tick costs nothing.
 */
export function planPollCycle(opts: {
  now: number
  lastFullCycleAt: number
  wsHealthy: boolean
  baseIntervalMs: number
  fastChatIds: string[]
}): PollCyclePlan {
  const due =
    opts.lastFullCycleAt === 0 ||
    opts.now - opts.lastFullCycleAt >=
      globalIntervalMs(opts.baseIntervalMs, opts.wsHealthy)
  if (due) return { kind: 'full' }
  if (opts.fastChatIds.length > 0) {
    return { kind: 'fast', chatIds: opts.fastChatIds }
  }
  return { kind: 'idle' }
}

/** Keep originals in ID order; insert corrections at their edit time.
 * An unversioned correction belongs after the owed originals, never ahead.
 */
export function mergeHumanEditDeliveries<T>(
  originals: T[], edits: T[], sentAt: (row: T) => number | null, editedAt: (row: T) => number | null,
): Array<{ row: T; edit: boolean }> {
  const pending = [...edits].sort((a, b) => (editedAt(a) ?? Infinity) - (editedAt(b) ?? Infinity))
  const editRows = new Set(edits)
  const plan: Array<{ row: T; edit: boolean }> = []
  for (const row of originals) {
    if (editRows.has(row)) continue
    const sent = sentAt(row)
    while (pending.length && sent !== null && (editedAt(pending[0]!) ?? Infinity) <= sent) {
      plan.push({ row: pending.shift()!, edit: true })
    }
    plan.push({ row, edit: false })
  }
  for (const row of pending) plan.push({ row, edit: true })
  return plan
}
