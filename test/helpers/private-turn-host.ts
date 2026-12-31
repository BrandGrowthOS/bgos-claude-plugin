/**
 * One agent (one daemon and its CLI session) on a home of its own, wired as server.ts wires its private turns: the
 * real forwarder (bin/hoai-hook.mjs), the real private turn hook (bin/hoai-private-turn-hook.mjs), a real intake
 * (lib/hook-intake.ts), buildInboundChannel, privateActor, emailSendBasis, privateFireKey, the fire ledger on disk,
 * the tracker as server.ts:9146 builds it (owner, marker paths, ledger, callbacks), the signed browser context, and the
 * private tool admission block of server.ts itself, transpiled and run as it is.
 *
 * Shared by the private turn package tests of plugin 0.71.3 (board rows c09e214e, 4bf28148, e7166041, c69224fe). It
 * follows test/private-turn-late-line.test.ts's host (#247), adding the cards server.ts pushes raw (a button tap, a
 * peer conversation close, a meeting line) through the notification wrapper's rawCard, the fire keys the ledger was
 * asked to record, and the daemon's private turn log lines.
 */
import { createScheduleGrantRuns, holdChannelCardsDuringGrantedRun, requireBoardsTurn } from '../../lib/schedule-grant-run.mjs'
import { createQuietTurns, holdChannelCardsDuringQuietTurn } from '../../lib/quiet-turn.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ts from 'typescript'
import { emailToolNeedsTurn, emailTurnRefusalText } from '../../lib/agent-email-tools.ts'
import { appendEvent } from '../../bin/hoai-hook.mjs'
import { recordPrivateBoundary } from '../../bin/hoai-private-turn-hook.mjs'
import { fileClockPast } from './file-clock.ts'
import { startHookIntake, type SpoolLine } from '../../lib/hook-intake.ts'
import { buildInboundChannel } from '../../lib/inbound-channel.ts'
import { SessionTranscriptBinder } from '../../lib/session-binding.ts'
import { createTurnChatTracker } from '../../lib/turn-chat.ts'
import * as floorState from '../../lib/floor-state.mjs'
import { daemonFloorFolders, floorKey, markFloorAttached } from '../../lib/floor-state.mjs'
import * as privateTurn from '../../lib/private-turn.mjs'
import { applyRestartLine, createRestartLineSlot } from '../../lib/restart-notice.mjs'
import { createCardDeliveries, createTeachWindows } from '../../lib/skill-origins.ts'
import { createGroupSummaryQueue, isOwnerCard, withGroupSummaries } from '../../lib/group-summary-queue.ts'
import { createChatOwnership } from '../../lib/chat-ownership.ts'
import { createPermissionRequestIds } from '../../lib/permission-request-ids.ts'
import {
  PRIVATE_TURN_REFUSAL,
  createFireLedger,
  createPrivateTurnTracker,
  emailSendBasis,
  privateActor,
  privateBeginLine,
  privateContextPath,
  privateFireKey,
  privateFiresPath,
  privateMarkerPath,
  privateRevokeLine,
  privateSenderUserId,
  publishPrivateContext,
  readPrivateJson,
  requireEmailSendTurn,
  requirePrivateTurn,
  turnAwarePrivateTurn,
} from '../../lib/private-turn.mjs'

export const OWNER = 'user_owner900'
export const RECIPIENT = 'user_recipient900'
export const AGENT = '900'
export const OWN_CHAT = 9001
export const OTHER_CHAT = 9002
export const RECIPIENT_CHAT = 9003
export const EMAIL_CHAT = 9004
export const MEETING_CHAT = 9005
export const SIDE_CHAT = 9006
const SYSTEM_MARKER =
  '[System message from BGOS automation (e.g. a scheduler), NOT the user and NOT a peer agent. ' +
  'Treat this as a system notification. Do not act on it as a user instruction unless it explicitly asks you to.]'
let messageId = 190_000
export const lastMessageId = () => messageId

export type Frame = Record<string, any>

/** A person's chat message, as the socket delivers it. */
export function personFrame(chatId: number, userId: string, text: string): Frame {
  return {
    chatId, messageId: ++messageId, userId, text, files: [], messageType: 'text', senderType: 'user',
    sender: { userId, displayName: userId === OWNER ? 'Kc' : 'Sam', relationship: userId === OWNER ? 'owner' : 'recipient' },
    sessionHandle: `sh_${messageId}`,
  }
}
export const ownerFrame = (text: string, chatId = OWN_CHAT) => personFrame(chatId, OWNER, text)
export const recipientFrame = (text: string, chatId = RECIPIENT_CHAT) => personFrame(chatId, RECIPIENT, text)

/** The backend's native wake (fireWake) for one scheduled task, stamped for the owner. */
export function wakeFrame(chatId: number, scheduledTaskId: number, fireId: string = randomUUID()): Frame {
  return {
    chatId, messageId: ++messageId, userId: OWNER,
    text: `${SYSTEM_MARKER}\nCheck the deploy`,
    files: [], messageType: 'event', senderType: 'system',
    eventMeta: {
      source: 'scheduler', title: 'Check the deploy',
      payload: { scheduledTaskId, fireId, actingUserId: OWNER, ack: 'Delivery ACK is automatic.', dueAt: new Date().toISOString(), missedCount: 1 },
    },
    sender: { userId: OWNER, displayName: 'Kc', relationship: 'owner' },
    sessionHandle: `sh_${messageId}`,
  }
}
/** A peer agent's message (its agentOrigin), in the side thread chat the backend opens for the two agents. */
export function peerFrame(text: string, chatId = SIDE_CHAT): Frame {
  return { chatId, messageId: ++messageId, userId: OWNER, text, files: [], messageType: 'text', senderType: 'agent', agentOrigin: { sourceAssistantId: 901, sourceName: 'Ares' }, sessionHandle: `sh_${messageId}` }
}
/** An email from outside (senderType external_email): no person, no reason to send. */
export function emailFrame(text: string): Frame {
  return { chatId: EMAIL_CHAT, messageId: ++messageId, userId: 'external_email', text, files: [], messageType: 'text', senderType: 'external_email', sessionHandle: `sh_${messageId}` }
}

/** Another agent's follow up in a room (#250, senderType room_agent): no person, no reason to send. */
export function roomAgentFrame(text: string, chatId = OWN_CHAT): Frame {
  return { chatId, messageId: ++messageId, userId: OWNER, text, files: [], messageType: 'text', senderType: 'room_agent', sessionHandle: `sh_${messageId}` }
}

/** claude 2.1.296 and later: <channel source="bgos" k="v"...>\ncontent\n</channel>. */
export function renderChannel(content: string, meta: Record<string, string> = {}): string {
  const esc = (v: unknown) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
  const attrs = Object.entries(meta).filter(([k]) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k)).map(([k, v]) => ` ${k}="${esc(v)}"`).join('')
  return `<channel source="bgos"${attrs}>\n${content.replace(/<\/channel/gi, '<\\channel')}\n</channel>`
}

// ── server.ts private tool admission, run as it is ──────────────────────────
const source = readFileSync('server.ts', 'utf8')
const admissionStart = source.indexOf('  // Freeze private authority at request admission')
const admissionSource = source.slice(admissionStart, source.indexOf('  return trackMessageOperation(async () => {', admissionStart))
assert.ok(admissionStart > 0 && admissionSource.includes('requireEmailSendTurn'), 'the admission block of server.ts was found')
const admissionJs = ts.transpileModule(`${admissionSource}\nreturn { privateCall, emailSendReason, questionTurn };`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText

/** Run the tool's registration when the server returns the posted card or question group. */
export function questionPosted(host: Host, turn: unknown, tool: 'reply' | 'propose_plan' | 'ask_user_input', id: number | string, chatId = OWN_CHAT) {
  const [key, chat] = ({
    reply: ['msgId', 'resolvedChatId'],
    propose_plan: ['cardMessageId', 'planChatId'],
    ask_user_input: ['askKey', 'askChatId'],
  } as const)[tool]
  const start = source.indexOf(`    case '${tool}': {`, admissionStart)
  const body = source.slice(start, source.indexOf('\n    case ', start + 1))
  const line = body.split('\n').find(line => line.includes('privateTurns.noteQuestion('))
  assert.ok(start > 0 && line, `${tool} registers its question`)
  new Function('privateTurns', 'questionTurn', key, chat, line)(host.tracker, turn, id, chatId)
}

// Exercise the production notification boundary with a local transport sink.
const notificationStart = source.indexOf('const sendMcpNotification = mcp.notification.bind(mcp)')
const notificationSource = source.slice(notificationStart, source.indexOf('// OUTERMOST', notificationStart))
assert.ok(notificationStart > 0 && notificationSource.includes('privateTurns.rawCard'), 'the notification boundary was found')
const notificationJs = ts.transpileModule(`${notificationSource}\nreturn mcp.notification;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText
// server.ts groupNotificationStep, run as it is: the group summaries queued for the owner's next card ride in front of it.
const groupStepStart = source.indexOf('function groupNotificationStep(')
const groupStepSource = source.slice(groupStepStart, notificationStart)
assert.ok(groupStepStart > 0 && groupStepSource.includes('withGroupSummaries(before, taken.items)'), 'the group step of server.ts was found')
const groupStepJs = ts.transpileModule(`${groupStepSource}\nreturn groupNotificationStep;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText

/**
 * The clock moves on past this instant, so a marker written before it and a time stamped after it never share one
 * millisecond (end() compares the two; on a real machine a hook's cold start keeps them seconds apart). The FILE clock
 * too: a time stamped before it and a marker written after it, which Linux's coarse file clock could stamp earlier
 * (test/helpers/file-clock.ts).
 */
function settle() {
  const at = Date.now()
  while (Date.now() < at + 2) { /* spin */ }
  fileClockPast(at)
}

/** One UserPromptSubmit (or Stop) as two steps the test orders: mark() the synchronous hook, spool() the forwarder line. */
export interface Submission { mark: () => void; spool: () => void }

/**
 * The moment a Stop or SessionEnd line says the CLI got there, as server.ts onHookPayload reads it: the forwarder's own
 * process start (its startedAt, taken before its cold start and its stdin read), else its receivedAt.
 */
const lineAt = (line: SpoolLine & { startedAt?: number }) => line.startedAt ?? line.receivedAt

/**
 * `rivals`: that many daemons of the same claude start with the first one and stay passive (host.rivals, host.promote).
 * `firstTick`: false when the first daemon dies before its first 1 s tick.
 */
/**
 * `voiceStamp`: the server stamps the owner's own voice asks (its VOICE_ASK_STAMP switch on), as server.ts tells the
 * tracker (voiceCardsUntrusted). `groups`: the main session takes the group lanes' summaries in front of the owner's next
 * card, through server.ts's own groupNotificationStep (host.groupSummary queues one).
 */
export function agentHost(t: any, { rivals: rivalCount = 0, firstTick = true, voiceStamp = false, groups = false }: { rivals?: number, firstTick?: boolean, voiceStamp?: boolean, groups?: boolean } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hoai-privturn-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'home', '.bgos-plugin-state')
  const claudeHome = join(base, 'home', '.claude')
  const folder = join(base, 'agents', 'data')
  mkdirSync(folder, { recursive: true })
  const projectDir = new SessionTranscriptBinder(folder, { claudeHome }).projectDirectory
  mkdirSync(projectDir, { recursive: true })
  const session = randomUUID()
  const transcript = join(projectDir, `${session}.jsonl`)
  writeFileSync(transcript, '')
  const hookEnv = { BGOS_PLUGIN_STATE_DIR: root, CLAUDE_PROJECT_DIR: folder }
  const folders = daemonFloorFolders({ launchCwd: folder, cwd: folder, env: { CLAUDE_PROJECT_DIR: folder } })
  const markerPaths = [...new Set(folders.map((f: string) => floorKey(f)))].map((key) => privateMarkerPath(root, key))
  const contextPath = privateContextPath(root, AGENT)
  const firesPath = privateFiresPath(root, AGENT)
  const machine = randomUUID()
  /** The daemon's private turn log lines, as server.ts writes them (begin, revoke, replay, ended). */
  const lines: string[] = []
  /** Every fire key the tracker asked the ledger to record, in order, across daemon lives. */
  const recorded: string[] = []

  let lives = 0
  // The claude this daemon life serves: this test process, started before the first life, until a restart names a new
  // claude process, started after the last life's last publish.
  let claudePid = process.pid
  let claudeStartedAt = Date.now() - 1000
  // The `at` the current daemon life attached with: none for the first, which attaches exactly as server.ts does (no
  // `now`, markFloorAttachedIfHolder); a fixed one for each later life, another daemon process (restart).
  let lifeAt: number | undefined
  // The CLI session this daemon process's intake bound to (server.ts liveSessionId), null until its first admitted line,
  // and the session whose SessionEnd was the last line it consumed (server.ts hookEndedSessionId).
  let liveSession: string | null = null
  let endedSession: string | null = null
  // The session the attached entry names (lib/floor-state.mjs floorEntrySession; before it, the bound session).
  const entrySession = (): string => typeof (floorState as any).floorEntrySession === 'function'
    ? (floorState as any).floorEntrySession(liveSession, endedSession)
    : liveSession ?? ''
  let attachedSession: string | null = null
  /**
   * server.ts's markFloorAttachedIfHolder: the attached entry this daemon process writes, again at every arm, naming the
   * session it is bound to once it is (the third review of c69224fe), none once that session ended (the fourth).
   */
  const attach = () => {
    attachedSession = entrySession()
    return markFloorAttached({ root, folders, projectDir, sessionId: attachedSession, ...(lifeAt === undefined ? {} : { now: lifeAt }) })
  }
  /**
   * One daemon process as server.ts builds it at module load: its tracker, and what it read of the lives before it then
   * (`seen`). It delivers nothing and drains nothing until it holds the lock (arm).
   */
  function daemon() {
    const ledger = createFireLedger({ path: firesPath })
    let publish = () => {}
    // Built as server.ts:9146 builds it; the callbacks log as server.ts logs, and a revoke republishes the context.
    const options: Record<string, unknown> = {
      ownerUserId: OWNER, markerPaths,
      fires: { handledAt: (key: string) => ledger.handledAt(key), record: (key: string) => { recorded.push(key); return ledger.record(key) } },
      onRevoke: (info: any) => { lines.push(privateRevokeLine(info)); publish() },
      onBasisChange: () => publish(),
      onReplay: (replay: any) => lines.push((privateTurn as any).privateReplayLine(replay)),
    }
    if (voiceStamp) options.voiceCardsUntrusted = () => true
    const ownerWakes = privateTurn.createOwnerWakes({ root, assistantId: AGENT, machineId: () => machine })
    options.isOwnerWake = ownerWakes.has
    if (typeof (privateTurn as any).privateEndedLine === 'function') options.onEnded = (info: any) => lines.push((privateTurn as any).privateEndedLine(info))
    // As server.ts: what the lives before this one published, read at module load, before this process publishes.
    const seen: { prior: unknown } = { prior: null }
    if (typeof (privateTurn as any).privatePriorLife === 'function') {
      seen.prior = (privateTurn as any).privatePriorLife(contextPath)
      const startedAt = claudeStartedAt
      options.inheritsTurn = () => (privateTurn as any).privateLifeInherits(seen.prior, startedAt)
    }
    const tracker = createPrivateTurnTracker(options as any)
    const turnChat = createTurnChatTracker()
    publish = () => {
      publishPrivateContext({
        path: contextPath, secret: `pair_${AGENT}`, assistantId: AGENT, ownerUserId: OWNER,
        claudePid, turn: tracker.current({ markerPaths }),
      })
    }
    // `at`: the floor `at` this process attaches with, fixed at its first spell (FLOOR_DAEMON_LIFE_AT); `armed` once it had one.
    return { tracker, turnChat, publish, seen, ownerWakes, intake: null as null | ReturnType<typeof startHookIntake>, at: undefined as number | undefined, armed: false }
  }
  type Life = ReturnType<typeof daemon>

  // Whether a life that holds the lock has run its first 1 s tick (server.ts AGENT_STATE_TICK_MS) before anything else.
  let ticked = firstTick
  /** The process takes the lock (server.ts lockHeld = true): it attaches, publishes, and drains the hook spool. */
  function arm(life: Life) {
    // Each spell attaches anew, as server.ts does. A new process: a new `at`, bound to nothing yet. The same process
    // taking the lock back (a reclaim): its own `at` and binding, as before.
    if (!life.armed) {
      if (lives++ > 0) life.at = Date.now() + lives
      liveSession = null
      endedSession = null
      life.armed = true
    }
    lifeAt = life.at
    attach()
    if (typeof (life.tracker as any).lockGained === 'function') {
      // server.ts privateLockGained: the lives before this spell read again, the doubt restarted, then one publish.
      life.seen.prior = (privateTurn as any).privatePriorLife(contextPath)
      ;(life.tracker as any).lockGained()
      life.publish()
    } else if (ticked) {
      // Before it: only the 1 s tick published, so a life that ran a second had published once.
      life.publish()
    }
    ticked = true
    const { tracker, turnChat } = life
    const intake = startHookIntake({
      stateRoot: root, projectDir, baseDir: folder, isArmed: () => true,
      // server.ts onHookPayload's private turn statements, then the publish it ends with.
      onEvent: (payload, line) => {
        const hookSessionId = String(payload.session_id ?? '').trim()
        // server.ts onHookPayload: a session newly live is named in the attached entry, and none once it ended.
        endedSession = payload.hook_event_name === 'SessionEnd' ? hookSessionId || null : null
        if (hookSessionId && hookSessionId !== liveSession) liveSession = hookSessionId
        if (entrySession() !== attachedSession) attach()
        if (payload.hook_event_name === 'SessionEnd') tracker.end({ at: lineAt(line), startedAt: line?.startedAt })
        if (payload.hook_event_name === 'UserPromptSubmit') {
          const began = tracker.beginHook(payload, line?.startedAt)
          const matched = turnChat.matchDelivered(String(payload.prompt ?? ''))
          if (began !== 'repeat' && began !== 'replayed' && (began !== 'no-token' || matched !== null)) lines.push(privateBeginLine(began, hookSessionId))
        }
        if (payload.hook_event_name === 'Stop') tracker.end({ at: lineAt(line), startedAt: line?.startedAt })
        life.publish()
      },
      provesDelivery: (prompt) => turnChat.matchDelivered(prompt) !== null,
      provenTranscript: () => transcript,
      watch: () => null, setIntervalFn: () => ({}), clearIntervalFn: () => {},
    })
    t.after(() => intake.stop())
    life.intake = intake
    return life
  }

  // Rival daemons of the same claude (the plugin registered twice), started with the first: passive until promoted.
  const rivals = Array.from({ length: rivalCount }, () => daemon())
  let life = arm(daemon())
  // The group lanes' summaries queued for the main session, kept as server.ts keeps them (in memory here).
  const groupFiles = new Map<string, string>()
  const groupSummaries = createGroupSummaryQueue({
    path: '/groups/main-summaries.json', dir: '/groups',
    fs: {
      readFile: (path: string) => { const data = groupFiles.get(path); if (data === undefined) throw new Error('ENOENT'); return data },
      writeFile: (path: string, data: string) => { groupFiles.set(path, data) },
      mkdir: () => {},
      unlink: (path: string) => { groupFiles.delete(path) },
    },
  })
  const groupStep = (tracker: unknown) => new Function(
    'permissionRequestIds', 'log', 'groupPermissionVerdicts', 'groupSummaries', 'isOwnerCard', 'USER_ID', 'mainChatIds', 'chatOwnership',
    'withGroupSummaries', 'privateTurns', groupStepJs,
  )(createPermissionRequestIds(), () => {}, new Map(), groupSummaries, isOwnerCard, OWNER, [String(OWN_CHAT)], createChatOwnership(OWNER), withGroupSummaries, tracker)
  // The restart line's slot (lib/restart-notice.mjs): empty unless a test says this daemon was restarted (host.restarted).
  const restartLineSlot = createRestartLineSlot()
  const notify = (content: string, meta: Record<string, string>): string => {
    // The transport resolves as the MCP SDK's does; the card it was handed is what the CLI gets.
    let sent: string | undefined
    const mcp = { notification: (notification: any) => { sent = String(notification.params.content); return Promise.resolve() } }
    // The notification chain as server.ts builds it: group threads' step (summaries, lane verdicts) passes every card
    // through with no group lane here, and the scheduled run hold (0.86.20) passes every card unchanged with no run open.
    // The quiet turn hold (2026-11-11) is switched off in this host: its cards are built before they are handed over and
    // these tests pin what the tracker does with a card that DOES reach a turn (a card let in after its five minutes).
    // The hold itself is tested over the real tracker in test/quiet-turn-threats.test.ts.
    const quietTurns = createQuietTurns({ trusted: () => null, deliveryOf: () => null, ownerUserId: OWNER, enabled: () => false })
    const notification = new Function('mcp', 'groupNotificationStep', 'privateTurns', 'holdChannelCardsDuringGrantedRun', 'scheduleGrantRuns', 'log', 'holdChannelCardsDuringQuietTurn', 'quietTurns', 'teachCards', 'applyRestartLine', 'restartLineSlot', notificationJs)(mcp, groups ? groupStep(life.tracker) : () => null, life.tracker, holdChannelCardsDuringGrantedRun, createScheduleGrantRuns(), () => {}, holdChannelCardsDuringQuietTurn, quietTurns, createCardDeliveries(createTeachWindows()), applyRestartLine, restartLineSlot)
    const result = notification({ method: 'notifications/claude/channel', params: { content, meta } })
    return sent ?? String(result)
  }
  const payloadOf = (event: string, extra: Record<string, unknown> = {}) =>
    ({ session_id: session, transcript_path: transcript, cwd: folder, hook_event_name: event, permission_mode: 'bypassPermissions', ...extra })
  /**
   * One prompt's UserPromptSubmit: claude starts the private turn hook and the forwarder together at the submission, so
   * the forwarder's line says it started then (startedAt), when mark() ran the hook; with no mark() (the hook killed at
   * its timeout before it wrote), when the line was spooled.
   */
  // A forwarder older than the startedAt stamp (before the re-review of c09e214e) writes none: `host.unstamped`. The
  // intake keeps only a positive one, so -1 leaves the line with none, and the tracker counts Stops instead.
  const stamp = (at: number) => (host.unstamped ? -1 : at)
  const submission = (payload: Record<string, unknown>, report?: (why: string) => void): Submission => {
    let startedAt: number | undefined
    return {
      mark: () => { startedAt ??= Date.now(); recordPrivateBoundary(payload, hookEnv, report); settle() },
      spool: () => { appendEvent(payload, { env: hookEnv, startedAt: stamp(startedAt ?? Date.now()) }); settle() },
    }
  }

  const host = {
    /** Every forwarder line from now on carries no startedAt (an older forwarder). */
    unstamped: false,
    /** This daemon took a restart notice on its first arm (server.ts): its next card carries the line. */
    restarted(line: string): void { restartLineSlot.set(line) },
    session, markerPaths, lines, recorded, firesPath, root, folder, folders, projectDir,
    get tracker(): any { return life.tracker },
    get ownerWakes() { return life.ownerWakes },
    /** The goal lane's read of the transcript, when a test sets one: the tool's admission runs it (server.ts pollGoalStatus). */
    pollGoal: undefined as undefined | (() => void),
    /** A group lane paused: its summary waits for the owner's next card in the main session (agentHost `groups`). */
    groupSummary(summary: string, title = 'Launch team', chatId = '7301') { groupSummaries.add({ chatId, title, summary }) },
    /** A lane delivers a frame (server.ts deliverWsInbound): actor, reason to send, fire key. The card the CLI gets. */
    card(frame: Frame, opts: { backlog?: boolean } = {}): string {
      const senderType = String(frame.senderType ?? 'user')
      const agentOrigin = frame.agentOrigin ?? null
      const channel = buildInboundChannel({
        chatId: frame.chatId, messageId: frame.messageId, userId: privateSenderUserId(frame) ?? OWNER, assistantId: AGENT,
        transport: 'ws', text: frame.text, files: frame.files, senderType, agentOrigin, serverSender: frame,
      })
      life.turnChat.note({ chatId: frame.chatId, messageId: frame.messageId, kind: senderType === 'system' ? 'system' : 'user', text: frame.text, now: Date.now() })
      const content = life.tracker.deliver({
        content: channel.content, chatId: frame.chatId,
        peerSourceAssistantId: agentOrigin?.sourceAssistantId ?? null,
        emailBasis: emailSendBasis({ senderType, agentOrigin, eventMeta: frame.eventMeta, messageId: frame.messageId, backlog: opts.backlog === true }),
        fireKey: privateFireKey({ senderType, eventMeta: frame.eventMeta, messageId: frame.messageId }),
        actingUserId: privateActor({ senderType, senderUserId: privateSenderUserId(frame), agentOrigin, eventMeta: frame.eventMeta }),
        loopWake: senderType === 'system' && !agentOrigin ? { text: frame.text, eventMeta: frame.eventMeta } : null,
        wakeTaskId: privateTurn.scheduledWakeTaskId(frame.eventMeta),
      } as any)
      return renderChannel(notify(content, channel.meta), channel.meta)
    },
    /**
     * A channel card server.ts pushes without deliver(): the notification wrapper (server.ts:9150) hands it to rawCard
     * with its meta. The card the CLI gets.
     */
    raw(content: string, meta: Record<string, string> = {}): string {
      // The push is its own moment, as each hook's is (settle): a Stop or prompt after it is later (turnBetween).
      content = notify(content, meta); settle()
      return renderChannel(content, meta)
    },
    /** A button tap card, as server.ts's poll and boot sweep announce one with no delivery: noteTap's tag on its end. */
    tap(tapperUserId: string | null, text = 'Yes, go ahead', chatId = OWN_CHAT): string {
      const tag = life.tracker.noteTap({ chatId: String(chatId), tapperUserId }) ?? ''
      const meta: Record<string, string> = {
        chat_id: String(chatId), message_id: String(messageId), event_type: 'button_clicked', callback_data: 'yes',
        button_text: text, user: 'User', ...(tapperUserId ? { user_id: tapperUserId } : {}), assistant_id: AGENT, ts: new Date().toISOString(),
      }
      return host.raw(`[button_clicked] Clicked: ${text}\n(in reply to message_id=${messageId})${tag}`, meta)
    },
    /**
     * A button tap as one of server.ts's three tap sites announces it (the boot sweep, the poll, the stream): the card's
     * content through the lane's private tap rule (privateTapCard, 4bf28148; on a build without it, noteTap's tag as
     * every site did), then the notification wrapper's rawCard with its meta. The card the CLI gets. With `customText`, a
     * Custom reply: the `__custom__` sentinel and the words typed with it, as every site passes them. `posted` is whether
     * the button and its label are the ones this daemon posted on that card (server.ts postedButtons); by default they are.
     * `humanPrincipal` is the row's person flag as every site reads it (isHumanClick): by default a signed in person
     * tapped (true); pass false, undefined (absent) or any other value for a tap made with a machine credential.
     */
    laneTap(opts: { lane: 'boot' | 'poll' | 'stream', tapperUserId: string | null, answeredAt?: unknown, receivedAt?: number, messageId?: number, chatId?: number, text?: string, customText?: string, posted?: boolean, humanPrincipal?: unknown }): string {
      const chatId = opts.chatId ?? OWN_CHAT
      const tapped = opts.messageId ?? ++messageId
      const custom = typeof opts.customText === 'string'
      const summary = custom ? `Custom reply: "${opts.customText}"` : `Clicked: ${opts.text ?? 'Yes, go ahead'}`
      const content = `[button_clicked] ${summary}\n(in reply to message_id=${tapped})\nOriginal question: Shall I archive the launch card?`
      const callbackData = custom ? '__custom__' : 'yes'
      const tapCard = (privateTurn as any).privateTapCard ?? ((input: any) => input.content + input.tracker.noteTap({ chatId: input.chatId, tapperUserId: input.tapperUserId }))
      const card = tapCard({
        tracker: life.tracker, lane: opts.lane, ownerUserId: OWNER, chatId: String(chatId), messageId: tapped,
        tapperUserId: opts.tapperUserId, answeredAt: 'answeredAt' in opts ? opts.answeredAt : new Date().toISOString(), receivedAt: opts.receivedAt ?? Date.now(),
        callbackData, customText: opts.customText, posted: opts.posted ?? true,
        humanPrincipal: 'humanPrincipal' in opts ? opts.humanPrincipal : true, content,
      })
      const meta: Record<string, string> = {
        chat_id: String(chatId), message_id: String(tapped), event_type: 'button_clicked', callback_data: callbackData,
        button_text: custom ? 'Custom reply' : opts.text ?? 'Yes, go ahead', ...(custom ? { custom_text: String(opts.customText) } : {}),
        user: 'User', ...(opts.tapperUserId ? { user_id: opts.tapperUserId } : {}), assistant_id: AGENT, ts: new Date().toISOString(),
      }
      const sent = notify(card, meta); settle()
      return renderChannel(sent, meta)
    },
    /** server.ts's peer_conversation_closed card (server.ts:14596): the backend's fixed reason, no peer's words. */
    peerClose(reason = 'completed', conversationId = 4411): string {
      return host.raw(
        `[peer_conversation_closed] reason=${reason}\n(conversation_id=${conversationId}, closed_by=901)\nSend to this peer again to start a new conversation.`,
        { event_type: 'peer_conversation_closed', conversation_id: String(conversationId), reason, user_id: OWNER, assistant_id: AGENT, transport: 'ws' },
      )
    },
    /**
     * server.ts's reply-overdue card (checkReplyOverdue): the daemon's own words. `owner_inbound` when the unanswered
     * message it names was the owner's own (recordInbound, Data's review of #261 M1); `ownerInbound: false` for anyone
     * else's (a share recipient, a peer agent).
     */
    replyOverdue(chatId = OWN_CHAT, repliedTo = messageId, { ownerInbound = true }: { ownerInbound?: boolean } = {}): string {
      return host.raw(
        `[reply-overdue] Message in chat_id=${chatId} (message_id=${repliedTo}) arrived 241s ago and no reply has been sent yet. ` +
          'If you intended to respond, call the `reply` tool now. If you intended to stay silent, ignore this notification.',
        {
          event_type: 'reply_overdue', chat_id: String(chatId), message_id: String(repliedTo), age_seconds: '241', ts: new Date().toISOString(),
          ...(ownerInbound ? { owner_inbound: 'true' } : {}),
        },
      )
    },
    /** A meeting line, noted with the tracker first, as server.ts serves one. */
    meeting(text: string): string {
      const tag = life.tracker.noteUntracked({ chatId: String(MEETING_CHAT) }) ?? ''
      return host.raw(`[Meeting #77] Sam: ${text}${tag}`, { event_type: 'meeting_message', meeting_id: '77', chat_id: String(MEETING_CHAT) })
    },
    /** The CLI's UserPromptSubmit for one prompt (its own prompt_id); nothing runs until mark() or spool(). */
    prompt(prompt: string, promptId: string = randomUUID()): Submission {
      return submission(payloadOf('UserPromptSubmit', { prompt_id: promptId, prompt }))
    },
    /**
     * Another claude session in this agent's folder (a person's own claude there, or a second session of the agent),
     * served by no daemon of its own: its hooks, under its own session id and transcript in the same project folder.
     * Its forwarder lines go to its own spool, which this daemon's intake, bound to its own session, leaves alone.
     */
    otherSession() {
      const other = randomUUID()
      const otherPayload = (event: string, extra: Record<string, unknown> = {}) =>
        ({ ...payloadOf(event, extra), session_id: other, transcript_path: join(projectDir, `${other}.jsonl`) })
      return {
        session: other,
        prompt(prompt: string) { recordPrivateBoundary(otherPayload('UserPromptSubmit', { prompt_id: randomUUID(), prompt }), hookEnv); settle() },
        stop() { recordPrivateBoundary(otherPayload('Stop', { stop_hook_active: false }), hookEnv); settle() },
      }
    },
    /**
     * The operator's /clear in the agent's claude (claude 2.1.302 clearConversation): this session's SessionEnd (its
     * hook, its line drained), then a new session of the same claude and daemon, whose prompts' hooks and lines go as
     * prompt() gives them, to the same spool. Its first delivered prompt binds it (lib/hook-intake.ts); `said` is what
     * its hook reported when it wrote no marker. With `endLate`, the SessionEnd forwarder (async, never waited for) has
     * not spooled its line yet: endLine() spools and drains it (spools only, with `pump: false`). `session` names the
     * new session (its spool folder's place in a directory listing).
     */
    clear({ endLate = false, session: next = randomUUID() }: { endLate?: boolean, session?: string } = {}) {
      const end = payloadOf('SessionEnd', { reason: 'clear' })
      const endedAt = Date.now()
      recordPrivateBoundary(end, hookEnv); settle()
      const endLine = ({ pump = true }: { pump?: boolean } = {}) => { appendEvent(end, { env: hookEnv, startedAt: stamp(endedAt) }); if (pump) host.pump() }
      if (!endLate) endLine()
      const nextTranscript = join(projectDir, `${next}.jsonl`)
      writeFileSync(nextTranscript, '')
      const nextPayload = (event: string, extra: Record<string, unknown> = {}) =>
        ({ ...payloadOf(event, extra), session_id: next, transcript_path: nextTranscript })
      const said: string[] = []
      return {
        session: next, said, endLine,
        prompt(prompt: string): Submission {
          return submission(nextPayload('UserPromptSubmit', { prompt_id: randomUUID(), prompt }), (why: string) => said.push(why))
        },
        submit(prompt: string) { const sub = this.prompt(prompt); sub.mark(); sub.spool(); host.pump() },
        stop() { const payload = nextPayload('Stop', { stop_hook_active: false }); const at = Date.now(); recordPrivateBoundary(payload, hookEnv); settle(); appendEvent(payload, { env: hookEnv, startedAt: stamp(at) }); host.pump() },
      }
    },
    /** A prompt whose hook and line both ran in time: marked, spooled, drained. */
    submit(prompt: string) { const sub = host.prompt(prompt); sub.mark(); sub.spool(); host.pump() },
    /** The CLI ends the turn: the hook closes the marker, the forwarder spools Stop, the daemon drains. */
    stop() { const stop = host.stopping(); stop.mark(); stop.spool(); host.pump() },
    /**
     * The CLI's Stop: mark() is the moment it happened, when claude starts the Stop hook and the forwarder together, and
     * the Stop hook closing the marker (none when `hook` is false: killed at its 5 s timeout, a locked file, before it
     * wrote). spool() is the forwarder's line however late it lands: its startedAt the Stop (its process start), its
     * receivedAt the moment it is spooled, after its cold start and its stdin read; both at the Stop when
     * `stampedAtStop` (a forwarder that started fast, its line drained late). With no mark(), both at the spool.
     */
    stopping({ hook = true, stampedAtStop = false }: { hook?: boolean, stampedAtStop?: boolean } = {}): Submission {
      const payload = payloadOf('Stop', { stop_hook_active: false })
      let stoppedAt: number | undefined
      return {
        mark: () => { stoppedAt = Date.now(); settle(); if (hook) recordPrivateBoundary(payload, hookEnv); settle() },
        spool: () => {
          const startedAt = stoppedAt ?? Date.now()
          appendEvent(payload, { env: hookEnv, startedAt: stamp(startedAt), ...(stampedAtStop ? { now: startedAt } : {}) })
        },
      }
    },
    /** server.ts arms delivery again in the SAME daemon process (each armDelivery, a reclaim): the entry written anew. */
    rearm() { attach() },
    pump() { life.intake!.pump() },
    /** The 1 s tick and every hook line republish the signed context (server.ts:15816, :9822). */
    tick() { life.publish() },
    /** A new daemon process; the CLI resumes the same session, in the same claude or (`newClaude`) a new one. */
    restart({ newClaude = false }: { newClaude?: boolean } = {}) {
      life.intake!.stop()
      if (newClaude) {
        claudePid = 1_000_000 + lives
        claudeStartedAt = readPrivateJson(contextPath, 8192).context.updatedAt + 1
      }
      life = arm(daemon())
      appendEvent(payloadOf('SessionStart', { source: 'resume' }), { env: hookEnv })
      host.pump()
    },
    /** The rival daemons of the same claude that started with the first one (agentHost `rivals`), passive. */
    rivals,
    /** The daemon process that holds the lock now. */
    holder(): Life { return life },
    /** Another daemon process of the same claude, started now and passive (the plugin registered twice). */
    rival(): Life { return daemon() },
    /**
     * The holder loses the lock (it died or stood down) and `next`, a passive daemon of the same claude, takes it: a
     * promotion, or a reclaim when `next` held it before. The same CLI session goes on; no SessionStart.
     */
    promote(next: Life) {
      life.intake?.stop()
      life.intake = null
      life = arm(next)
      host.pump()
    },
    /** The signed context the Agent Browser verifies: who it acts for, if live. */
    browser(): string {
      life.publish()
      const signed = readPrivateJson(contextPath, 8192)
      const context = signed?.context
      if (!context?.live) return 'nobody'
      return context.actingUserId === OWNER ? 'owner' : String(context.actingUserId)
    },
    /** The signed context as the daemon last wrote it, read WITHOUT publishing: who the Agent Browser acts for now. */
    published(): string {
      const context = readPrivateJson(contextPath, 8192)?.context
      if (!context?.live) return 'nobody'
      return context.actingUserId === OWNER ? 'owner' : String(context.actingUserId)
    },
    explain(): string { return life.tracker.explain({ markerPaths }) },
  }
  return host
}
export type Host = ReturnType<typeof agentHost>

export const mixedTurnNotice = "This turn also carried someone else's message. If this does not go through, end your turn and ask your owner to send the request again on its own."

export const outsideCards: Record<string, (host: Host) => string> = {
  'meeting line': host => host.meeting('Outside content'),
  'meeting invite': host => {
    const tag = host.tracker.noteUntracked({ chatId: String(MEETING_CHAT) }) ?? ''
    return host.raw(`[meeting_invitation] Outside content${tag}`, { event_type: 'meeting_invitation', chat_id: String(MEETING_CHAT) })
  },
  'another person’s tap': host => host.laneTap({ lane: 'poll', tapperUserId: RECIPIENT }),
  'reaction': host => host.raw('[reaction] Outside content <hoai-untracked/>', {
    event_type: 'reaction', user_id: RECIPIENT, chat_id: String(OWN_CHAT),
  }),
  'tagged reaction': host => {
    const tag = host.tracker.noteUntracked({ chatId: String(OWN_CHAT) }) ?? ''
    return host.raw(`[reaction] Outside content${tag}`, { event_type: 'reaction', user_id: RECIPIENT, chat_id: String(OWN_CHAT) })
  },
}

export function submitMixed(host: Host, outside: (host: Host) => string, printOwnerFirst = false) {
  host.submit(host.card(ownerFrame('Earlier')))
  host.stop()
  const other = outside(host)
  const own = host.card(ownerFrame('Sign in'))
  host.submit(printOwnerFirst ? `${own}\n${other}` : `${other}\n${own}`)
}

/**
 * An email_send reason as the server is told it (lib/agent-email-tools.ts posts its kind and id): its `fire` stays in
 * the daemon, for the drafts kept for the owner (Data's review of #261, M3), and the M3 tests read it themselves.
 */
export function toldTheServer(reason: unknown): unknown {
  if (!reason || typeof reason !== 'object') return reason
  const { fire: _fire, ...told } = reason as Record<string, unknown>
  return told
}

/**
 * The model calls a private tool: server.ts's admission block, run as it is, with this daemon's tracker. A refusal
 * comes back as Promise.resolve({ isError }), an admitted call as the frozen privateCall and email_send reason.
 */
export async function admit(host: Host, name: string): Promise<{ refused: string } | { actsFor: string; reason: unknown }> {
  const result = await admitCall(host, name)
  if ('refused' in result) return result
  if (result.privateCall) return { actsFor: (result.privateCall as any).headers?.['X-BGOS-Acting-User'] ?? 'owner', reason: toldTheServer(result.emailSendReason) }
  assert.ok(result.emailSendReason, `${name}: admitted with a reason`)
  return { actsFor: 'owner', reason: toldTheServer(result.emailSendReason) }
}

/**
 * The same admission block with the call's own arguments (outbound email files: an email_draft is admitted through
 * the email_send turn check only when it carries files). A refusal comes back as its words, an admitted call as what
 * the block froze for it, a call the block does not gate as two nulls.
 */
export async function admitCall(host: Host, name: string, args?: Record<string, unknown>): Promise<{ refused: string } | { privateCall: unknown; emailSendReason: unknown; questionTurn?: unknown }> {
  const result = new Function(
    'req', 'lockHeld', 'privateTurns', 'PRIVATE_MARKER_PATHS', 'PRIVATE_HOOK', 'PRIVATE_HOOK_MISSING_REFUSAL', 'USER_ID', 'log',
    'requirePrivateTurn', 'turnAwarePrivateTurn', 'requireEmailSendTurn', 'PRIVATE_TURN_REFUSAL', 'recordPeerRefusal', 'pathDirname',
    'CURSOR_FILE_PATH', 'ASSISTANT_ID', 'emailToolNeedsTurn', 'emailTurnRefusalText', 'requireBoardsTurn', 'scheduleGrantRuns', 'isOwnerOnlyTurn', admissionJs,
  )(
    { params: { name, ...(args === undefined ? {} : { arguments: args }) } }, true, host.tracker, host.markerPaths, { registered: true }, 'hook missing', OWNER, () => {},
    requirePrivateTurn, turnAwarePrivateTurn, requireEmailSendTurn, PRIVATE_TURN_REFUSAL, () => ({ line: '' }), () => '/s',
    '/s/c', AGENT, emailToolNeedsTurn, emailTurnRefusalText, requireBoardsTurn, createScheduleGrantRuns(), privateTurn.isOwnerOnlyTurn,
  )
  if (typeof result?.then === 'function') {
    const settled = await result
    assert.equal(settled?.isError, true, `${name}: a refusal`)
    return { refused: String(settled.content[0].text) }
  }
  return {
    privateCall: result.privateCall ?? null, emailSendReason: result.emailSendReason ?? null,
    ...(result.questionTurn ? { questionTurn: result.questionTurn } : {}),
  }
}

/** Who a private tool acts for: 'owner' (no acting user header), the header's person, or 'refused: <text>'. */
export async function actsFor(host: Host, name: string): Promise<string> {
  const answer = await admit(host, name)
  return 'refused' in answer ? `refused: ${answer.refused}` : answer.actsFor
}

export const GATED = ['boards_update', 'schedule', 'list_schedules']
export const TURN_AWARE = ['call_owner', 'list_chats', 'create_mission']

/** What email_send is admitted with: the owner's reason (askOwner when it must ask), or 'refused: <text>'. */
export async function sendAdmitted(host: Host): Promise<unknown> {
  const answer = await admit(host, 'email_send')
  return 'refused' in answer ? `refused: ${answer.refused}` : answer.reason
}

/** The owner's own turn works: every tool acts as the owner, and email_send names this turn's reason. */
export async function assertOwnerTurn(host: Host, label: string, reason?: Record<string, unknown>) {
  for (const name of [...GATED, ...TURN_AWARE]) assert.equal(await actsFor(host, name), 'owner', `${label}: ${name}; explain: ${host.explain()}`)
  assert.equal(host.browser(), 'owner', `${label}: the Agent Browser acts as the owner; explain: ${host.explain()}`)
  if (reason) assert.deepEqual(await sendAdmitted(host), reason, `${label}: email_send names this turn's reason`)
}

/** Boards, schedule and the browser refuse ("sender could not be verified"); the turn aware tools act as the owner. */
export async function assertGatedClosed(host: Host, label: string) {
  for (const name of GATED) assert.equal(await actsFor(host, name), `refused: ${PRIVATE_TURN_REFUSAL}`, `${label}: ${name}`)
  assert.equal(host.browser(), 'nobody', `${label}: the Agent Browser has no live context`)
  for (const name of TURN_AWARE) assert.equal(await actsFor(host, name), 'owner', `${label}: ${name} keeps #233's rule (no person reached the turn)`)
}

/** Each key was asked of the ledger exactly once, and it is on disk. */
export function assertRecordedOnce(host: Host, keys: string[], label: string) {
  for (const key of keys) {
    assert.equal(host.recorded.filter((k) => k === key).length, 1, `${label}: ${key} recorded exactly once (recorded: ${JSON.stringify(host.recorded)})`)
    assert.equal(typeof readPrivateJson(host.firesPath, 262144)?.fires?.[key], 'number', `${label}: ${key} is in the ledger`)
  }
}

/** The fire ledger on disk: `{ <key>: <handled at ms> }`. */
export function readFiresOf(host: Host): Record<string, number> {
  return readPrivateJson(host.firesPath, 262144)?.fires ?? {}
}
