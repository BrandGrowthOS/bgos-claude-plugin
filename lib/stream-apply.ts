/**
 * Pure decisions for applying replayed Agent Update Stream updates
 * (docs/architecture/agent-message-routing.md 5.5 and 5.7; the doc lives in
 * the BGOS repo). server.ts owns the impure wiring (forwarding, cursor
 * advances, permission resolution); everything that can be decided from data
 * alone is decided here so it is testable without a daemon.
 *
 * The 5.7 contract encoded here:
 *  - message_new authored by the assistant itself only advances cursors
 *    (the reply boundary; forwarding it would make the agent talk to
 *    itself).
 *  - message_new with an EMPTY system body is HELD exactly like the poll's
 *    pending-empty park: the id is remembered, nothing is forwarded, the
 *    per-chat cursor must not step past it. The later message_finalized for
 *    that id delivers AS the wake, not as an edit.
 *  - The per-chat cursor dedupes original delivery: a row at or under it
 *    was handled in a previous run. For human messages delivered by this
 *    daemon, server.ts checks the shared edit ledger before these decisions
 *    so a changed version is delivered as a replacement, not an original.
 *  - buttons_answered forwards iff the id is not in the announced-clicks
 *    dedup set shared with the poll's transition detector; the caller then
 *    marks it announced and consumes any live-tracked baseline entry so the
 *    poll cannot announce a second time (single-announce contract, both
 *    race orders, including ids the poll never baselined).
 *
 * All meta builders return ALL-STRING records with absent optionals OMITTED
 * (the wake-card contract: the Claude Code harness silently drops any
 * channel card whose meta carries a non-string value).
 */

import type { StreamUpdate } from './update-stream.ts'
import { isBrowserDownloadCard } from './poll-core.ts'
export { HumanMessageEdits, humanEditTime } from './message-edits.ts'
import {
  buildButtonClickedMeta,
  buildInboundChannel,
  type AgentOriginLike,
  EXTERNAL_EMAIL_SENDER_TYPE,
  isExternalEmailInbound,
  isOwnRoomAgentMessage,
  isSelfAuthoredAgentOrigin,
  readRoomAgentSender,
  readTapperUserId,
  ROOM_AGENT_SENDER_TYPE,
  type RoomAgentSender,
} from './inbound-channel.ts'
import { parseCardRowId, senderUserIdCandidate } from './permission-relay.ts'
import { cardAnswerClickOf, type CardAnswerClick } from './card-answer.ts'
// Re-exported so every lane that reads a stream answer has the card answer's
// reader and text from the module it already loads.
export { cardAnswerClickOf, cardAnswerText } from './card-answer.ts'

// ── Payload normalization ────────────────────────────────────────────────────

export interface StreamAnswerPayload {
  callbackData: string
  buttonText: string
  customText: string | undefined
  /**
   * WHO TAPPED, as the RAW answer payload names them, read with the null aware
   * senderUserIdCandidate (the keys it knows: sender.userId, senderUserId,
   * sender_user_id, userId, user_id). Null when the tap names nobody under
   * those keys; the backend's own tapper key, `answeredByUserId`, is read
   * separately into tapperUserId below. This is the only place the stream keeps the
   * id: everything else on the raw answer is dropped by the normalisation, and
   * reading senderUserIdCandidate off THIS object instead of the raw payload
   * is the defect the checker found on #150 (always null, so a stamped tap
   * from the wrong person was accepted as an unstamped one).
   *
   * NAMED clickerUserId, NOT senderUserId, ON PURPOSE. senderUserIdCandidate
   * reads a `senderUserId` key, so a field of that name here would silently
   * change what `senderUserIdOf(answer)` returns in server.ts's stream
   * PERMISSION intake and in the click meta, which are #142's merged code and
   * not this change's to move. Only the plan binding reads this field.
   */
  clickerUserId: string | null
  /**
   * WHO TAPPED, for the channel tag only: the server's `answeredByUserId`
   * (readTapperUserId), null when the payload names nobody. Kept apart from
   * clickerUserId on purpose: that one feeds the plan and sign-in bindings,
   * and moving what they decide on is not this field's job.
   */
  tapperUserId: string | null
  /**
   * The email send approval an owner's Allow once tap issued (the server
   * approval contract's section 3), as the answer carries it, unvalidated:
   * resolvePermissionClick reads it as exactly {id, expiresAt} or not at all.
   * Present only when the answer carries one.
   */
  emailSendApproval?: unknown
  /**
   * A press on a ui_card's button, read off the raw answer with its values
   * (lib/card-answer.ts), or absent. Its messageId is the view's; it is read
   * here with 0 because the answer alone does not carry it.
   */
  card?: CardAnswerClick
}

export interface StreamMessageView {
  chatId: string
  messageId: number
  text: string
  files: unknown[]
  senderKind: 'user' | 'assistant' | 'system' | 'agent' | 'external_email' | 'room_agent' | 'unknown'
  agentOrigin?: AgentOriginLike
  /** Set on another agent's message in a group or channel (senderKind 'room_agent'). */
  roomAgent?: RoomAgentSender
  peerConversationId?: string
  turnState?: string
  sessionHandle?: string
  messageType: string
  browserDownloadCard?: true
  senderUserId?: string
  sentDate?: string
  eventMetaRaw:
    | { source?: string | null; title?: string | null; peek?: string | null; payload?: unknown }
    | null
  answerPayload: StreamAnswerPayload | null
  /** The raw payload, for slash routing (routeSlashCommand reads it). */
  raw: Record<string, unknown>
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

function senderKindOf(value: unknown): StreamMessageView['senderKind'] {
  return value === 'user' || value === 'assistant' || value === 'system' || value === 'agent'
    ? value
    : 'unknown'
}

function answerPayloadOf(raw: unknown): StreamAnswerPayload | null {
  const r = raw as Record<string, unknown> | null | undefined
  if (!r || typeof r !== 'object') return null
  const callbackData = String(r.callbackData ?? r.callback_data ?? '')
  const buttonText = String(r.buttonText ?? r.button_text ?? '')
  const customText = str(r.customText ?? r.custom_text)
  if (!callbackData && !buttonText && !customText) return null
  return {
    callbackData,
    buttonText,
    customText,
    clickerUserId: senderUserIdCandidate(r),
    tapperUserId: readTapperUserId(r),
    ...(r.emailSendApproval !== undefined && r.emailSendApproval !== null ? { emailSendApproval: r.emailSendApproval } : {}),
    ...cardOf(r),
  }
}

function cardOf(r: Record<string, unknown>): { card?: CardAnswerClick } {
  const card = cardAnswerClickOf(0, r)
  return card ? { card } : {}
}

/**
 * The row a stream click was given on, for the permission click resolver:
 * read from the raw values with the one row id reading (parseCardRowId), not
 * through `viewStreamMessage`'s numeric coercion. Every id the update carries
 * for the card (the envelope's, and the row's or flat payload's) must read as
 * a row and name the same one; an id that does not read, or two that differ,
 * name no row, so the click settles nothing.
 */
export function streamCardRowId(update: StreamUpdate): number | null {
  const payload = (update.payload ?? {}) as Record<string, unknown>
  const envelope = payload.message as Record<string, unknown> | undefined
  const isRow = envelope != null && typeof envelope === 'object'
  const source = isRow ? envelope! : payload
  const named = [update.messageId, source.messageId, source.message_id, isRow ? source.id : undefined].filter(
    (value) => value !== undefined && value !== null,
  )
  if (named.length === 0) return null
  const rows = named.map(parseCardRowId)
  const first = rows[0]
  return first !== null && rows.every((row) => row === first) ? first : null
}

/**
 * The socket's live `inbound_click` as the stream's buttons_answered, so one
 * intake serves both. The frame is flat: the answer's fields sit beside the
 * ids, and `userId` names the tapper, which the stored answer calls
 * `answeredByUserId`. It is carried under that name only, as on the stream.
 * The rest of the frame stays as it came: the group route reads its lane stamp
 * and groupThread there, and a private turn its humanPrincipal and answeredAt.
 */
export function inboundClickUpdate(frame: unknown): StreamUpdate {
  const f = (frame && typeof frame === 'object' && !Array.isArray(frame) ? frame : {}) as Record<string, unknown>
  const { callbackData, buttonText, customText, emailSendApproval, values, actionId, actionValues, answeredByPerson } = f
  return {
    seq: 0,
    kind: 'buttons_answered',
    chatId: (f.chatId ?? null) as number | null,
    messageId: (f.messageId ?? null) as number | null,
    payload: {
      ...f,
      answerPayload: {
        callbackData, buttonText, customText, emailSendApproval, values, actionId, actionValues, answeredByPerson,
        answeredByUserId: f.userId,
      },
    },
  }
}

/**
 * Normalize an update payload into one view, accepting BOTH wire shapes:
 * the live-push shape (flat: text, files, senderType, sessionHandle) and the
 * poll-row shape ({ message: {...}, messageFiles: [...] }), since hydration
 * rebuilds rows through the same serializers those lanes use. Returns null
 * when no message id is resolvable.
 */
export function viewStreamMessage(
  update: StreamUpdate,
  recipientAssistantId?: string | number,
): StreamMessageView | null {
  const payload = (update.payload ?? {}) as Record<string, unknown>
  const envelope = payload.message as Record<string, unknown> | undefined
  const isRow = envelope != null && typeof envelope === 'object'
  const source = isRow ? envelope! : payload

  const messageIdRaw =
    source.messageId ?? source.message_id ?? (isRow ? source.id : undefined) ??
    update.messageId
  const messageId = messageIdRaw == null ? Number.NaN : Number(messageIdRaw)
  if (!Number.isFinite(messageId)) return null
  const chatIdRaw =
    source.chatId ?? source.chat_id ?? payload.chatId ?? payload.chat_id ?? update.chatId
  const chatId = chatIdRaw == null ? '' : String(chatIdRaw)

  const agentOrigin = (
    source.agentOrigin ??
    source.agent_origin ??
    payload.agentOrigin ??
    payload.agent_origin
  ) as AgentOriginLike | undefined
  const declaredSenderType =
    source.senderType ??
    source.sender_type ??
    payload.senderType ??
    payload.sender_type
  const persistedSenderKind = isRow
    ? senderKindOf(source.sender)
    : typeof payload.sender === 'string'
      ? senderKindOf(payload.sender)
      : 'unknown'
  const isSelfAuthoredAgent =
    recipientAssistantId != null &&
    isSelfAuthoredAgentOrigin(agentOrigin, recipientAssistantId)
  // An email (agent email, P1): any of the backend's signs on the row or the
  // flat push. It outranks everything but the agent's own reply, so it can
  // never read as the owner ('user'), a peer or a system wake.
  const isEmail = isExternalEmailInbound(source) || isExternalEmailInbound(payload)
  // Another agent seated in this group or channel wrote it (room_agent, the
  // follow-up window). Its stored sender is 'assistant' like this agent's own
  // reply, which BGOS marks room_agent too, so the author id decides: only a
  // match with this agent's id is its own reply boundary. With no recipient
  // to compare (the button lane's view) the row reads as before.
  const roomAgent = agentOrigin || isEmail ? null : readRoomAgentSender(source, payload)
  const otherRoomAgent =
    roomAgent !== null &&
    recipientAssistantId != null &&
    !(roomAgent.senderAssistantId !== null && isOwnRoomAgentMessage(roomAgent, recipientAssistantId))
      ? roomAgent
      : null
  const senderKind: StreamMessageView['senderKind'] = otherRoomAgent
    ? ROOM_AGENT_SENDER_TYPE
    : persistedSenderKind === 'assistant' || isSelfAuthoredAgent || roomAgent
      ? 'assistant'
      : isEmail
        ? EXTERNAL_EMAIL_SENDER_TYPE
        : agentOrigin
          ? 'agent'
          : declaredSenderType != null
            ? senderKindOf(declaredSenderType)
            : persistedSenderKind !== 'unknown'
              ? persistedSenderKind
              : isRow
                ? 'unknown'
                : 'user'

  const files = isRow
    ? Array.isArray(payload.messageFiles)
      ? payload.messageFiles
      : []
    : Array.isArray(payload.files)
      ? payload.files
      : []

  const nestedSender = (isRow ? undefined : payload.sender) as
    | { userId?: unknown }
    | undefined
  // An email has no sender on this account, and another agent's message no
  // person behind it. The flat push's `userId` is the transport owner, so
  // reading it here would name the owner as its author.
  const senderUserId = isEmail || roomAgent
    ? undefined
    : str(nestedSender && typeof nestedSender === 'object' ? nestedSender.userId : undefined) ??
      str(source.senderUserId ?? source.sender_user_id) ??
      str(isRow ? undefined : (payload.userId ?? payload.user_id))
  const peerConversationIdRaw =
    source.peerConversationId ??
    source.peer_conversation_id ??
    payload.peerConversationId ??
    payload.peer_conversation_id ??
    agentOrigin?.peerConversationId
  const turnStateRaw =
    source.turnState ??
    source.turn_state ??
    payload.turnState ??
    payload.turn_state

  return {
    chatId,
    messageId,
    text: String(source.text ?? ''),
    files,
    senderKind,
    agentOrigin,
    ...(otherRoomAgent ? { roomAgent: otherRoomAgent } : {}),
    peerConversationId:
      peerConversationIdRaw == null
        ? undefined
        : String(peerConversationIdRaw),
    turnState: turnStateRaw == null ? undefined : String(turnStateRaw),
    sessionHandle: str(source.sessionHandle ?? source.session_handle),
    messageType: String(source.messageType ?? source.message_type ?? ''),
    ...(isBrowserDownloadCard(source.approvalMeta ?? source.approval_meta) ? { browserDownloadCard: true } : {}),
    senderUserId,
    sentDate: str(source.sentDate ?? source.sent_date),
    eventMetaRaw:
      ((source.eventMeta ?? source.event_meta) as StreamMessageView['eventMetaRaw']) ??
      null,
    answerPayload: answerPayloadOf(source.answerPayload ?? source.answer_payload),
    raw: source,
  }
}

// ── message_new / message_finalized decisions (5.7) ──────────────────────────

export type StreamMessageDecision =
  | { action: 'forward'; isSystem: boolean }
  | { action: 'hold_empty' }
  | {
      action: 'advance_only'
      reason:
        | 'assistant_authored'
        | 'room_agent_settling'
        | 'already_covered'
        | 'already_forwarded'
        | 'empty_non_system'
    }

/**
 * Another agent's message in a group or channel is not forwarded as the
 * stream hands it over: that agent writes it by creating the row and then
 * editing it, so a message_new or message_finalized is often only its first
 * chunk. The caller hands each version to the settle wait
 * (lib/room-agent-settle.ts), which delivers the latest one once no newer one
 * has come for BGOS's settle time, unless the push delivered it first. It is
 * not this agent's reply either, so it ends no pending reply.
 *
 * A FINALIZE behind the persisted cursor is covered, as a person's is, unless
 * the wait still holds the message (the cursor moves past it at its first
 * version): so an edit long after delivery, or after a restart, is not a new
 * one. A message_new always goes to the wait: BGOS writes one per message, and
 * the cursor can be ahead of it for reasons of its own (a later message pushed
 * on the socket first while the stream catches up).
 */
function roomAgentSettling(
  view: StreamMessageView,
  opts: { lastSeenInChat: number; roomAgentWaiting?: boolean },
  finalize: boolean,
): StreamMessageDecision | null {
  if (view.senderKind !== ROOM_AGENT_SENDER_TYPE) return null
  if (finalize && view.messageId <= opts.lastSeenInChat && !opts.roomAgentWaiting) {
    return { action: 'advance_only', reason: 'already_covered' }
  }
  return { action: 'advance_only', reason: 'room_agent_settling' }
}

function isEmptyBody(view: StreamMessageView): boolean {
  return view.text.trim().length === 0 && view.files.length === 0
}

export function decideMessageNew(
  view: StreamMessageView,
  opts: { lastSeenInChat: number; alreadyForwarded: boolean; roomAgentWaiting?: boolean },
): StreamMessageDecision {
  if (view.senderKind === 'assistant') {
    return { action: 'advance_only', reason: 'assistant_authored' }
  }
  const settling = roomAgentSettling(view, opts, false)
  if (settling) return settling
  if (view.messageId <= opts.lastSeenInChat) {
    return { action: 'advance_only', reason: 'already_covered' }
  }
  const empty = isEmptyBody(view)
  if (empty && view.senderKind === 'system') return { action: 'hold_empty' }
  if (opts.alreadyForwarded) {
    return { action: 'advance_only', reason: 'already_forwarded' }
  }
  if (empty) return { action: 'advance_only', reason: 'empty_non_system' }
  return { action: 'forward', isSystem: view.senderKind === 'system' }
}

export function decideMessageFinalized(
  view: StreamMessageView,
  opts: { held: boolean; lastSeenInChat: number; alreadyForwarded: boolean; roomAgentWaiting?: boolean },
): StreamMessageDecision {
  if (view.senderKind === 'assistant') {
    return { action: 'advance_only', reason: 'assistant_authored' }
  }
  const settling = roomAgentSettling(view, opts, true)
  if (settling) return settling
  if (opts.held) {
    // The wake's body fill: deliver AS the wake, unless the fill is somehow
    // still empty, in which case it stays parked for the next fill.
    if (isEmptyBody(view)) return { action: 'hold_empty' }
    return {
      action: 'forward',
      isSystem: isSystemFinalize(view),
    }
  }
  if (view.messageId <= opts.lastSeenInChat) {
    return { action: 'advance_only', reason: 'already_covered' }
  }
  if (opts.alreadyForwarded) {
    return { action: 'advance_only', reason: 'already_forwarded' }
  }
  if (isEmptyBody(view)) {
    return { action: 'advance_only', reason: 'empty_non_system' }
  }
  // Never delivered (e.g. the poll parked under the write-1 row and this
  // daemon only now catches up): the finalize IS the delivery.
  return {
    action: 'forward',
    isSystem: isSystemFinalize(view),
  }
}

/**
 * A finalize that is not a person's or a peer's is the system wake it fills,
 * which is how an `unknown` row has always been delivered. An email is never
 * one: the system marker is weaker than the email label.
 */
function isSystemFinalize(view: StreamMessageView): boolean {
  return view.senderKind !== 'user' && view.senderKind !== 'agent' && view.senderKind !== EXTERNAL_EMAIL_SENDER_TYPE
}

// ── buttons_answered (single-announce contract) ──────────────────────────────

export type ButtonsAnsweredDecision = 'forward' | 'permission' | 'skip' | 'ask'

/**
 * The gate is an announced-ids dedup set SHARED with the poll's announce
 * path, not the live-tracked baseline. A tracked-only gate black-holes
 * clicks under stream mode: the healthy sweep stretches to daily, so an id
 * pollChat never baselined would be skipped here AND could never be
 * announced by selectClickTransitions either (it only announces ids seen
 * unanswered on a PREVIOUS poll). Single-announce holds in both race
 * orders: poll-first, the shared set blocks the stream replay; stream
 * first, the caller consumes the tracked baseline entry so the poll's
 * prevUnanswered can never contain the id again.
 *
 * 'ask': the message is a question of a group the ask tracker holds
 * (lib/ask-tracker.ts), answered however late. Its hydrated entry carries no
 * messageType and an answer of { optionId, freeText, skipped }, no button
 * fields at all, so the caller must route it BEFORE any button payload check.
 * An ask_user_input row nothing tracks (an older daemon's card, or a group
 * already delivered) is still skipped: nobody here is waiting for it.
 */
export function decideButtonsAnswered(opts: {
  messageType: string | null | undefined
  callbackData: string
  /** True when either transport already announced this id (the shared set). */
  alreadyAnnounced: boolean
  permissionRe: RegExp
  /** True when the ask tracker holds a pending group with this message in it. */
  askTracked?: boolean
}): ButtonsAnsweredDecision {
  if (opts.alreadyAnnounced) return 'skip'
  if (opts.askTracked) return 'ask'
  if (opts.messageType === 'ask_user_input') return 'skip'
  if (opts.permissionRe.test(opts.callbackData)) return 'permission'
  return 'forward'
}

// ── Kind classification (the consumer half of 5.8) ───────────────────────────

export type StreamKindClass =
  | 'message_new'
  | 'message_finalized'
  | 'message_edited'
  | 'message_deleted'
  | 'buttons_answered'
  | 'chat_created'
  | 'chat_deleted'
  | 'reconcile'
  | 'peer_closed'
  | 'config'
  | 'noop'

/**
 * Membership-shaped kinds route to the existing discovery reconciliation
 * (discoverChats re-fetches meetings and reconciles contexts); deadline
 * bound kinds (turns, policies) and idempotent tombstones are logged no-ops,
 * because replaying a stale turn wakes an agent for a floor it no longer
 * holds (5.5). Unknown future kinds are no-ops, never a throw.
 */
export function classifyStreamKind(kind: string): StreamKindClass {
  switch (kind) {
    case 'message_new':
      return 'message_new'
    case 'message_finalized':
      return 'message_finalized'
    case 'message_edited':
      return 'message_edited'
    case 'message_deleted':
      return 'message_deleted'
    case 'buttons_answered':
      return 'buttons_answered'
    case 'chat_created':
      return 'chat_created'
    case 'chat_deleted':
      return 'chat_deleted'
    case 'seat_granted':
    case 'seat_revoked':
    case 'meeting_opened':
    case 'meeting_closed':
    case 'meeting_participants':
      return 'reconcile'
    case 'peer_closed':
      return 'peer_closed'
    case 'config_changed':
      return 'config'
    default:
      return 'noop'
  }
}

// ── All-string meta builders (wake-card contract) ────────────────────────────

/**
 * The stream twin of the poll path's inbound meta: every value a string,
 * absent optionals OMITTED (never null or undefined), transport 'stream'.
 */
export function buildStreamInboundMeta(opts: {
  chatId: string
  messageId: number
  isSystem: boolean
  senderUserId: string
  assistantId: string
  ts?: string
  sessionHandle?: string
  backlog: boolean
  slashMeta?: Record<string, string> | null
  eventMeta?: Record<string, string> | null
  senderType?: string
  agentOrigin?: AgentOriginLike
  peerConversationId?: string
  turnState?: string
}): Record<string, string> {
  return buildInboundChannel({
    chatId: opts.chatId,
    messageId: opts.messageId,
    userId: opts.senderUserId,
    assistantId: opts.assistantId,
    timestamp: opts.ts,
    transport: 'stream',
    text: '',
    senderType: opts.senderType ?? (opts.isSystem ? 'system' : 'user'),
    agentOrigin: opts.agentOrigin,
    peerConversationId: opts.peerConversationId,
    turnState: opts.turnState,
    sessionHandle: opts.sessionHandle,
    backlog: opts.backlog,
    extraMeta: {
      ...(opts.slashMeta ?? {}),
      ...(opts.eventMeta ?? {}),
    },
  }).meta
}

/**
 * The stream twin of the poll path's button_clicked meta: the same builder,
 * transport 'stream'. `user_id` is the tapper the server named, or absent.
 */
export function buildStreamClickMeta(opts: {
  chatId: string
  messageId: number
  callbackData: string
  buttonText: string
  customText?: string
  tapperUserId: string | null
  assistantId: string
  ts?: string
  /** A card's answer: adds card_answer, action_id and answered_by_person (lib/card-answer.ts). */
  card?: CardAnswerClick | null
}): Record<string, string> {
  return buildButtonClickedMeta({ ...opts, transport: 'stream' })
}
