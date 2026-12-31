/**
 * Channel liveness (fix 04, the double-silent failure).
 *
 * The plugin delivers inbound chat messages to Claude Code as MCP channel
 * notifications. A session launched WITHOUT the channel flag (or with the
 * wrong spec for its install method) ACCEPTS those notifications at the
 * transport and then silently discards them; the daemon sees a successful
 * hand-off, advances + persists the per-chat cursor, and the message is
 * lost forever, even after the operator fixes the flag and restarts. The
 * reply-overdue nudge is itself a channel notification, so a deaf session
 * discards the rescue too.
 *
 * Signals, and why there are now TWO of them:
 *
 *   - PASSIVE: `live` = at least one bgos MCP tool call since this process
 *     booted. A session that has spoken can obviously hear us, so this is a
 *     sound POSITIVE. It is NOT a sound negative, see below. And since 0.39.3
 *     it is not the reading the deaf-session decision uses either: that reads
 *     `recentlyLive` (a tool call within LIVE_RECENCY_WINDOWS windows), because
 *     a latch that only flips one way cannot see a session that was live and
 *     then stopped (see the class comment).
 *   - ACTIVE: when the passive signal is absent we PROBE, by asking the
 *     session to call `channel_ack` (buildLivenessProbeNotification). A
 *     session that hears the channel answers a direct question even when it
 *     has nothing to say to the user; a deaf one never does.
 *
 * WHY THE PASSIVE SIGNAL ALONE WAS WRONG (2026-08-26, Observer/930). Silence
 * is a CORRECT outcome here, and we ship it as one twice over: the
 * reply-overdue nudge itself ends "If you intended to stay silent, ignore
 * this notification", and most watch-style standing orders end "tell the owner only
 * if blocked". So the daemon invited silence and then read silence as proof
 * of a broken install. Observer received its 00:30 wake, worked for 7m37s,
 * correctly stood down without calling a bgos tool, and at 00:38 was told in
 * its owner's chat that it "cannot receive your messages" and "was launched
 * without the channel flag". Both clauses were false: argv carried
 * `--dangerously-load-development-channels server:bgos` and the workspace
 * `.mcp.json` declared a matching `bgos` server. Across the fleet the check
 * had fired 13 times since 2026-08-22 and at least 6 were provably false (5
 * agents posted real replies within the hour; Observer was caught working in
 * its own terminal). Zero were confirmed true. A check that cannot tell a
 * busy or deliberately-quiet session from a deaf one is not evidence, and
 * this one accused healthy agents in front of their owner and told them to
 * quit sessions that were mid-task.
 *
 * Cursor PERSISTENCE stays gated on the passive signal (gatePersistedCursors):
 * the in-memory advance still happens (it dedups polls within the process),
 * but a not-live session must never write progress to disk, so a restart
 * after the operator fixes the launch flag re-frames everything since boot as
 * backlog and redelivers it. That direction is safe: its failure mode on a
 * healthy-but-quiet session is one duplicate batch, not a false accusation.
 *
 * Semantics confirmed by the reviewer (2026-08-22, oneclick handoff reply 1):
 * at-least-once is the intended contract, a duplicate beats a silent loss.
 * The redelivery CAP is structural rather than a counter: within one
 * process the in-memory cursor dedups every poll (no notification loops),
 * so a permanently-deaf session redelivers at most once per RESTART, and
 * each restart also re-arms at most one probe per pending message and at most
 * one escalation naming the fix, posted in the owner's own chat.
 */

/**
 * Liveness has two readings, and they answer different questions.
 *
 * `live` is the ever-live LATCH: flips true on the first bgos tool call this
 * process sees and stays true. It answers "has this session EVER proven it
 * hears the channel this boot", which is the right question for cursor
 * persistence (gatePersistedCursors) and the on-disk marker: a session that
 * once heard us did receive the deliveries behind its cursor advances.
 *
 * `recentlyLive(now, windowMs)` is a CLOCK: true when a tool call happened
 * within LIVE_RECENCY_WINDOWS reply-overdue windows of `now`. It answers "is
 * this session hearing us NOW", which is the question the deaf-session
 * decision and the heartbeat's unresponsive report actually ask.
 *
 * WHY THE LATCH ALONE WAS WRONG (2026-09-12, agent 900). A latch that only
 * flips one way cannot see a session that was live and then stopped. 900's
 * session made its last bgos tool call at 07:49Z (a reply) and was then
 * wedged by a queued /exit; the daemon stayed connected and heartbeating for
 * 12h47m while 13 hourly wakes and 2 owner messages queued unanswered. The
 * nudge fired once (19:54:36Z) and the ladder never moved, because
 * deafSessionAction returned 'wait' on `live === true`, and `live` had been
 * true since 07:49. Zero probe lines, zero escalate lines, in a boot that had
 * made dozens of tool calls. The owner found out at 00:36 the next morning.
 *
 * `channel_ack` counts for both readings, which is what makes the active
 * probe work: a session with nothing to say can still prove it hears us.
 */
export class ChannelLiveness {
  private toolCallSeen = false
  private lastToolCallAtMs: number | null = null

  /** Records a bgos tool call. `now` is injectable for tests; the daemon passes nothing. */
  markToolCall(now: number = Date.now()): void {
    this.toolCallSeen = true
    this.lastToolCallAtMs = now
  }

  /** Ever-live this boot. Unchanged: a one-way latch. */
  get live(): boolean {
    return this.toolCallSeen
  }

  /** Epoch ms of the most recent bgos tool call, or null before the first. */
  get lastToolCallAt(): number | null {
    return this.lastToolCallAtMs
  }

  /**
   * Hearing us NOW: a tool call strictly within LIVE_RECENCY_WINDOWS * windowMs
   * of `now`. False before the first call, and false again exactly at the
   * horizon (now - last === horizon), so the boundary is a real boundary.
   */
  recentlyLive(now: number, windowMs: number): boolean {
    if (this.lastToolCallAtMs === null) return false
    return now - this.lastToolCallAtMs < LIVE_RECENCY_WINDOWS * windowMs
  }

  /**
   * Has the session made a tool call at or after `since`? The heartbeat's
   * recovery anchor: once a session speaks AFTER the deaf verdict it stays
   * cleared for the rest of the boot. The verdict latch is once per boot, so
   * no newer verdict can exist to re-assert; a report that came back on
   * silence alone would be the old accusation with no new probe behind it.
   * Null means there was no verdict, so nothing to have spoken since.
   */
  spokeSince(since: number | null): boolean {
    if (since === null || this.lastToolCallAtMs === null) return false
    return this.lastToolCallAtMs >= since
  }
}

/**
 * How long a session may go without touching a bgos tool before its silence
 * means anything, in reply-overdue windows. Three (12 minutes at the 4 minute
 * default), for two reasons:
 *
 *   - It must be at least the TWO windows the ladder already waits before a
 *     probe is possible (now - inbound.ts >= 2 * windowMs). A session that
 *     spoke the moment the inbound landed must still read as live at the
 *     first eligible tick, or that tick would probe a working session.
 *   - It matches DEAF_PROBE_GRACE_WINDOWS, which is the same question asked
 *     the other way round: how long may a session sit on a direct question
 *     before that means anything. One answer for one question.
 *
 * Longer buys nothing on the case that motivated this (900's last call was
 * twelve hours old when the owner's message landed) and only delays the probe
 * on a session that spoke just before it wedged. Shorter would probe every
 * session that runs a long build. A probe costs one silent channel
 * notification, and only an UNANSWERED probe ever reaches the user.
 */
export const LIVE_RECENCY_WINDOWS = 3

/**
 * What a log line can honestly say about the last bgos tool call. The old
 * probe and escalate lines asserted "zero bgos tool calls since boot", which
 * was the latch's reading and was false for 900 (that boot had made dozens).
 */
export function lastToolCallPhrase(lastToolCallAt: number | null, now: number): string {
  if (lastToolCallAt === null) return 'no bgos tool call since boot'
  const minutes = Math.max(0, Math.floor((now - lastToolCallAt) / 60_000))
  return `last bgos tool call ${minutes} minute(s) ago`
}

/**
 * The probe to carry into deafSessionAction on this tick.
 *
 * A probe the session has answered since it was sent (any tool call at or
 * after it, channel_ack included) is SPENT. Under the ever-live latch this
 * was implicit: an answer flipped `live` for the boot and the ladder never
 * looked at probeSentAt again. Under a clock, recency can lapse again while
 * the same pending inbound is still unanswered, and without this the next
 * lapse would go straight to 'escalate' on the strength of a probe that WAS
 * answered, and the chat message would say it was not. Clearing it makes the
 * ladder ask again before it accuses: every escalation rides on a probe that
 * went unanswered for the full grace, which is exactly what the copy claims.
 */
export function unansweredProbe(
  probeSentAt: number | null,
  lastToolCallAt: number | null,
): number | null {
  if (probeSentAt === null) return null
  if (lastToolCallAt !== null && lastToolCallAt >= probeSentAt) return null
  return probeSentAt
}

/**
 * The cursor record a session is allowed to persist.
 *
 * Live session: everything it advanced to (returned as given; the same
 * reference is fine, callers treat the result as read-only).
 *
 * Not-live session: ONLY the entries that existed at boot, each with its
 * BOOT value. Advances made while deaf are withheld (the deliveries behind
 * them were discarded), and chats first seen after boot are omitted
 * entirely so a restart re-frames them as backlog. Never mutates either
 * input.
 */
export function gatePersistedCursors(input: {
  current: Record<string, number>
  boot: Record<string, number>
  live: boolean
}): Record<string, number> {
  if (input.live) return input.current
  const gated: Record<string, number> = {}
  for (const [chatId, value] of Object.entries(input.boot)) {
    gated[chatId] = value
  }
  return gated
}

/**
 * How long the session gets to answer the probe before we accuse it, counted
 * in reply-overdue windows. Three windows (12 minutes at the 4 minute
 * default) on top of the two windows already spent waiting, so nothing is
 * said in the chat until a session has been silent for 20 minutes AND has
 * ignored a direct question. Generous on purpose: the cost of waiting longer
 * is a later warning, the cost of waiting too little is telling someone to
 * kill a session that is doing their work.
 */
/**
 * The reserved heartbeat `lastError.code` that flips a session's presence
 * health to 'unresponsive' on the backend. It is a CONTRACT with
 * backend/src/dto/integrations/heartbeat.dto.ts, which owns the constant and
 * treats every other code, and a cleared error, as 'ok'. Spelled out here
 * rather than imported because the plugin does not depend on the backend
 * source; the string is the interface, and it is pinned by a test.
 */
export const SESSION_UNRESPONSIVE_CODE = 'session_unresponsive'

export const DEAF_PROBE_GRACE_WINDOWS = 3

/** What the daemon should do about a session that has not spoken yet. */
export type DeafSessionAction = 'wait' | 'probe' | 'escalate'

/**
 * Three-way decision, replacing the old boolean shouldEscalateDeafSession.
 *
 *   'wait'     nothing to do.
 *   'probe'    send ONE channel_ack request and start the grace clock.
 *   'escalate' the probe went unanswered too; post the chat warning.
 *
 * 'probe' is returned at exactly the moment the old function returned true,
 * so the first four conditions below are unchanged decision records:
 *
 *   - the session is not live. `live` is whatever the caller passes; since
 *     0.39.3 server.ts passes recentlyLive (a tool call within
 *     LIVE_RECENCY_WINDOWS windows), never the ever-live latch, so a session
 *     that spoke and then stopped is seen (900, 2026-09-12). A session with
 *     no call since boot reads the same under both, so the never-live ladder
 *     below is unchanged,
 *   - there is a pending unanswered inbound,
 *   - the reply-overdue nudge for it already fired (reminded), and went
 *     unacted for at least ONE MORE full window (now - ts >= 2 * windowMs),
 *   - the escalation has not already fired this boot (once per boot).
 *
 * What is new is that reaching that moment now buys a QUESTION rather than an
 * accusation, and only an unanswered question earns the accusation.
 *
 * ONE QUESTION PER PENDING MESSAGE (`pending.probed`, set by the caller when it
 * probes). An answered probe is spent (unansweredProbe), and the ack is a tool
 * call that refreshes recency, so without this latch a session that hears us
 * but rightly leaves a message unanswered was asked again every time recency
 * lapsed: 901 was probed 23 times in four and a half hours for one group
 * message on 2026-10-17, every probe answered. A session that answered once
 * for this message has proved it hears the channel; a NEWER pending message
 * starts unprobed.
 *
 * NOT WHILE THE ACCOUNT IS THE CAUSE (`accountFault`, BGOS mission 559). When
 * this daemon itself reports that its Claude login failed or its account hit
 * a usage limit (lib/claude-login.ts heartbeatClaudeAccountError), the session
 * cannot answer a probe, and the server already tells the owner the cause and
 * the fix. On 2026-12-07 an agent stopped on the weekly limit picker got this
 * ladder's "has not answered a direct check" and a launch command instead,
 * while its daemon was reporting the limit on the same beat.
 */
export function deafSessionAction(input: {
  live: boolean
  pending: { ts: number; reminded: boolean; probed?: boolean } | null
  now: number
  alreadyEscalated: boolean
  probeSentAt: number | null
  windowMs: number
  /** This daemon reports a failed Claude login or a usage limit right now. */
  accountFault?: boolean
}): DeafSessionAction {
  if (input.accountFault === true) return 'wait'
  if (input.live) return 'wait'
  if (!input.pending) return 'wait'
  if (!input.pending.reminded) return 'wait'
  if (input.alreadyEscalated) return 'wait'
  if (input.now - input.pending.ts < 2 * input.windowMs) return 'wait'
  if (input.probeSentAt === null) return input.pending.probed ? 'wait' : 'probe'
  if (input.now - input.probeSentAt < DEAF_PROBE_GRACE_WINDOWS * input.windowMs) {
    return 'wait'
  }
  return 'escalate'
}

/**
 * The user-facing chat warning for a session that ignored the probe.
 *
 * It states the OBSERVATION (it did not answer) rather than a cause we have
 * not established, and it leads with the diagnostic rather than the restart:
 * `hoai doctor` costs ten seconds and is non-destructive, while quitting a
 * Claude Code session throws away whatever it was in the middle of. The
 * launch command is still included verbatim, because for a genuinely deaf
 * session it is the fix and it must never be paraphrased.
 */
export function deafSessionChatMessage(launchCommand: string): string {
  return (
    'Heads up: this agent process is running, but the Claude Code session ' +
    'behind it has not answered a direct check, so it may not be receiving ' +
    'your messages. Nothing is lost either way, anything you send is queued.' +
    '\n\nFirst run:\n\nhoai doctor\n\n' +
    'If that reports the channel is missing, quit the session and start it ' +
    'again with:\n\n' +
    `${launchCommand}`
  )
}

/**
 * The launch command the deaf-session notice tells the user to run.
 *
 * It must follow the route the RUNNER (hoai) takes, not what install-method
 * detection alone would say: a workspace .mcp.json server named bgos wins,
 * the install method is the fallback (hoai-core resolveChannelSpec). On a
 * host carrying a clone pinned by .mcp.json AND a marketplace install, the
 * detection-only line named the marketplace route, the deaf one, and sent
 * the reader round the loop (agent 1040's notice, 2026-09-02, named
 * plugin:hoai@hoai for a server:bgos workspace). A conflicting .mcp.json
 * (more than one HOAI server) never yields a guessed workspace spec.
 * Nothing resolvable falls back to `hoai`, which works the route out on the
 * spot and refuses out loud if it cannot. Formatting is injected so this
 * module stays free of bin/ imports.
 */
export function deafFixCommand(input: {
  resolution: { spec?: string; source?: string; conflict?: boolean } | null | undefined
  installCommand: string
  commandForSpec: (spec: string) => string
}): string {
  const r = input.resolution
  const spec = String(r?.spec ?? '').trim()
  if (r && r.source === 'workspace' && spec && !r.conflict) {
    const cmd = String(input.commandForSpec(spec) ?? '').trim()
    if (cmd) return cmd
  }
  return String(input.installCommand ?? '').trim() || 'hoai'
}

/**
 * Where the deaf-session notice may be posted: the owner's own main chat, and
 * nowhere else.
 *
 * It used to go into the chat the unanswered message came from. On
 * 2026-10-17T20:00Z that was group 3821 (901's), so four people read launch
 * guidance meant for the owner's machine. A group, room, meeting or channel is
 * not a main chat, and a share recipient's main chat is somebody else's
 * (ownership.isOthers), so neither is ever picked. The message's own chat
 * comes first when it is known to be the owner's, then the chats the owner
 * was seen in, then the message's own chat or any main chat not known to be
 * somebody else's (the rule a held email_send card follows,
 * emailSendCardChat). Null means no such chat is known: the caller posts
 * nothing, and the heartbeat still reports the verdict.
 */
export function deafNoticeChat(input: {
  pendingChatId: string
  mainChatIds: readonly string[]
  ownership: { ownerChats(): string[]; isOwners(chatId: string): boolean; isOthers(chatId: string): boolean }
}): string | null {
  const ownersOnly = (chatId: string) => input.mainChatIds.includes(chatId) && !input.ownership.isOthers(chatId)
  const pending = input.pendingChatId
  const known = input.ownership.isOwners(pending) ? [pending] : []
  return [...known, ...input.ownership.ownerChats(), pending, ...input.mainChatIds].find(ownersOnly) ?? null
}

/**
 * Does an inbound message OWE the agent's owner a reply?
 *
 * The reply-overdue tracker exists for messages a person is waiting on. A
 * scheduler wake card is not one: it is a notification the backend writes to
 * the agent's own chat (`sender='system'`, `message_type='event'`), and its
 * body routinely ENDS by asking for silence. The hourly board-check wake says
 * "Tell the owner in 1048 only if blocked"; a watch-style standing order says the
 * same. Arming an overdue tracker on it means that four minutes after every
 * such wake the daemon tells the agent to reply to a notification that just
 * told it not to.
 *
 * That is not a rare edge. An agent with an hourly cron generates 24 of these
 * a day, every one of them false, and the fleet runs several such crons. The
 * nudge is the boy who cried wolf: the more of it an agent sees, the less the
 * real case (a genuine user message going unanswered) stands out.
 *
 * THE SAME MISTAKE AS THE DEAF-SESSION CHECK, one file over. There we read
 * silence as a broken install while our own copy asked for silence; here we
 * read a notification as a question while its own body says not to answer.
 * Both come from measuring compliance and calling it failure. The comment on
 * `isPendingEmptySystem` in server.ts already named this harm ("arm a
 * premature reply-overdue") for the case where a system row is caught
 * mid-write; the guard was simply never extended to system cards whose body
 * HAS landed, which is all of them by the time an agent reads one.
 *
 * Deliberately narrow: this suppresses the TRACKER, not the message. The wake
 * is still delivered, still read, still acted on. If a wake's instructions do
 * call for a reply, the agent replies because the wake said so, which is the
 * only reason it ever should have.
 *
 * AN EMAIL OWES NONE EITHER (sender type external_email, agent email). It is
 * a stranger's words in the owner's email chat, and the nudge ("call the
 * `reply` tool now") pushes an agent to answer the stranger when its job is
 * to tell the owner and let them decide. Unanswered spam would also count as
 * a message waiting and feed the deaf verdict. The email is still delivered.
 *
 * NOR DOES ANOTHER AGENT'S MESSAGE IN A GROUP (sender type room_agent, the
 * follow-up window). BGOS hands one over only as a follow-up, and its canon
 * says silence is a correct answer to it and nothing waits for a reply. A
 * nudge would push the agent to answer another agent, the back and forth the
 * window is built to prevent. The message is still delivered.
 */
export function inboundOwesReply(senderKind: string | null | undefined): boolean {
  if (senderKind == null) return true
  const kind = String(senderKind).trim().toLowerCase()
  return kind !== 'system' && kind !== 'external_email' && kind !== 'room_agent'
}

/**
 * The sentence BGOS's framing block writes on a follow-up, on a line of its
 * own (backend group-context.ts renderPreamble, the one door every transport
 * frames through), and the words the served canon tells the agent to look for.
 */
export const FOLLOW_UP_NOT_NAMED = 'You were not named in this message.'
/** How that line ends, which no other line of the block can: the speaker line always ends "wrote the message below." */
const FOLLOW_UP_LINE_END = 'stay silent and send nothing.'

/** The chat kinds several people read, as BGOS's groupContext and stream rows name them (a meeting has its own lane). */
const GROUP_CHAT_KINDS = new Set(['group', 'room', 'channel'])

/**
 * Was this delivery handed over as a group, room or channel message? Read off
 * the server's own fields: the socket's `groupContext.chatKind`, the stream
 * row's `chatKind`. The poll's history rows carry neither, so the daemon
 * remembers the chat when another lane delivers into it (server.ts
 * groupChatIds) and inboundAddressesAgent applies the group rule there.
 */
export function isGroupChatDelivery(...records: unknown[]): boolean {
  return records.some((record) => {
    const r = (record && typeof record === 'object' ? record : {}) as Record<string, unknown>
    const context = (r.groupContext ?? r.group_context) as Record<string, unknown> | null | undefined
    const kinds = [r.chatKind, r.chat_kind, context?.chatKind, context?.chat_kind]
    return kinds.some((kind) => typeof kind === 'string' && GROUP_CHAT_KINDS.has(kind.toLowerCase()))
  })
}

/**
 * Is the message ADDRESSED to this agent? The sender kind (inboundOwesReply)
 * cannot say: a person's message in a group is a person's message whether or
 * not it named the agent.
 *
 * A GROUP OR CHANNEL MESSAGE THAT DID NOT NAME THE AGENT OWES IT NO REPLY.
 * BGOS wakes an agent there only when a person names it or replies to one of
 * its messages, and then hands it the next two messages as a FOLLOW-UP, framed
 * "You were not named in this message ... if it is not, stay silent and send
 * nothing". Arming the tracker on one is the same mistake as the system card
 * above: on 2026-10-17 901 stayed silent on a follow-up between two people in
 * group 3821, as told, and was nudged, probed 23 times and finally named deaf
 * in that group. The framing is the server's verdict, read on the two lanes
 * that carry it (the socket and the update stream; BGOS frames its own
 * integrations poll too, which this plugin does not read). It counts only as a
 * whole line of the framing block (the text up to the first blank line,
 * starting `[BGOS `) that starts with that sentence and ends as BGOS ends it:
 * backlog lines are indented and the speaker line ends "wrote the message
 * below.", so no member's text or display name can produce it. A person can
 * still type the whole block into a chat that is not framed, which silences
 * only the reminder for their own message.
 *
 * A GROUP ROW ON THE HISTORY POLL carries no framing (the history route serves
 * rows as stored), but it carries the server's parsed `mentions`. The poll
 * reads a shared chat (inbox kind 'group') and, after the agent posts buttons
 * there, a room; it never re-delivers what the socket or the stream already
 * did, so a row it delivers is one BGOS did not hand the agent. BGOS
 * dispatches to a shared chat's agent only on a mention of it or a slash
 * command (send-message.service.ts `addressed: agentMentioned ||
 * isSlashCommand`), so that is the rule there; in a room a reply to the
 * agent's message also wakes it, which the poll cannot see, so such a row goes
 * untracked (one reminder fewer, never a false one). `groupChat` is the
 * caller's knowledge of the chat (server.ts groupChatIds); everything else,
 * the owner's own chats included, is addressed, which is today's behaviour.
 *
 * This suppresses the TRACKER, not the message: it is still delivered.
 */
export function inboundAddressesAgent(input: {
  text?: string | null
  groupChat?: boolean
  mentions?: unknown
  messageType?: unknown
  assistantId?: string | number | null
}): boolean {
  if (isFollowUpFraming(input.text)) return false
  if (!input.groupChat) return true
  if (input.messageType === 'slash_command') return true
  const own = String(input.assistantId ?? '').trim()
  if (own === '' || !Array.isArray(input.mentions)) return false
  return input.mentions.some((m) => {
    const mention = (m ?? {}) as { kind?: unknown; id?: unknown }
    return mention.kind === 'agent' && String(mention.id ?? '').trim() === own
  })
}

function isFollowUpFraming(text: string | null | undefined): boolean {
  const body = String(text ?? '')
  if (!body.startsWith('[BGOS ')) return false
  const end = body.indexOf('\n\n')
  if (end < 0) return false
  return body
    .slice(0, end)
    .split('\n')
    .some((line) => line.startsWith(FOLLOW_UP_NOT_NAMED) && line.endsWith(FOLLOW_UP_LINE_END))
}

/**
 * The deaf verdict, projected onto the HEARTBEAT so the fleet can see it.
 *
 * THE GAP THIS CLOSES. Backend #1278 added a third presence tier: a session
 * that is connected but cannot answer reads 'unresponsive' instead of a
 * confident green 'online'. It arrives through the heartbeat's existing
 * `lastError` channel under one reserved code, and its fail-safe is that no
 * report means 'ok'. That fail-safe is correct and it is also why the feature
 * shipped DARK: the backend and the app were both live and NOTHING SENT IT.
 * A quiet field looked exactly like a healthy fleet.
 *
 * This is the daemon half. It sends nothing new: it projects the verdict the
 * daemon has already reached and already acted on, the same one that posts the
 * launch guidance into the owner's chat (deafNoticeChat).
 *
 * DERIVED, NOT RECORDED, following heartbeatLastError next door. Two pieces of
 * state the daemon already keeps decide it, so there is no third state to fall
 * out of step with them:
 *   - `escalated`, the once-per-boot latch set when deafSessionAction returned
 *     'escalate', which by then means ~20 minutes of silence AND an ignored
 *     direct question. It cannot fire on a busy session or a blip.
 *   - `live`, as passed by the caller. Since 0.39.3 server.ts passes the same
 *     recency the deaf decision reads (recentlyLive), OR'd with spokeSince the
 *     verdict: the ever-live latch would have hidden 900's wedge from the
 *     backend entirely (escalated, and `live` true since 07:49), and recency
 *     alone would re-assert a stale verdict every time a recovered session
 *     went quiet for twelve minutes.
 * A session that speaks again is live, so this returns null, the backend reads
 * an explicit null as "clear", and health goes back to 'ok' with no separate
 * recovery call. The latch never has to be un-latched.
 *
 * It states the OBSERVATION and no cause, for the same reason the auth
 * rejection does: the daemon knows the session stopped answering, and does not
 * know whether it is out of credits, wedged, or waiting on something.
 */
export function heartbeatUnresponsiveError(input: {
  escalated: boolean
  live: boolean
  since: number | null
  now: number
}): { code: string; message: string; at: string } | null {
  if (!input.escalated) return null
  // Speaking again IS recovery. Checked after the latch so a session that was
  // never deaf never reaches here at all.
  if (input.live) return null
  const at = input.since ?? input.now
  const minutes = Math.max(0, Math.floor((input.now - at) / 60_000))
  return {
    code: SESSION_UNRESPONSIVE_CODE,
    // Well under the DTO's 300-char cap. Says what was observed and what was
    // tried, and claims nothing about why.
    message:
      `This agent's session has not answered for ${minutes} minute(s): an ` +
      `inbound message went unacted, the reply reminder went unacted, and a ` +
      `direct liveness probe went unanswered. The daemon is connected; the ` +
      `session behind it is not responding.`,
    at: new Date(at).toISOString(),
  }
}

/**
 * The ONE `lastError` a heartbeat carries, when two producers could speak.
 *
 * A refused credential WINS over an unresponsive session, and the order is not
 * arbitrary. The two are not independent: a daemon whose calls are being
 * refused cannot deliver messages to its session, so that session goes quiet
 * and looks deaf. Reporting the deafness would name the symptom and bury the
 * cause, and the two have different remedies (re-pair, versus look at the
 * session). When both are true the operator needs the one that explains the
 * other.
 */
export function pickHeartbeatLastError(
  authError: { code: string; message: string; at: string } | null,
  unresponsiveError: { code: string; message: string; at: string } | null,
): { code: string; message: string; at: string } | null {
  return authError ?? unresponsiveError
}
