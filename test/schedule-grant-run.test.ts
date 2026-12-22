import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import {
  BEGIN_WITHIN_MS,
  SCHEDULE_GRANT_HEADER,
  SCHEDULE_GRANT_MAX_MS,
  createScheduleGrantRuns,
  holdChannelCardsDuringGrantedRun,
  requireBoardsTurn,
  scheduleGrantOf,
} from '../lib/schedule-grant-run.mjs'
import * as brain from '../lib/claude-code-brain.mjs'
import { isOtherProviderPeer, otherProviderSender, readOwnerPeerIds, readTapperUserId } from '../lib/inbound-channel.ts'
import { quietCardOf, voiceQuietCard } from '../lib/quiet-turn.mjs'
import { PRIVATE_TURN_REFUSAL, privateActor, privateSenderUserId } from '../lib/private-turn.mjs'
import { holdChannelCardsWhileBusy } from '../lib/model-effort-control.ts'
import { buildScheduleCreateBody } from '../lib/schedule.js'

// A scheduled run keeps the permission of the person who scheduled it (0.86.20, round 3): one choke point holds every
// channel card while a granted run is live, the run begins only on the wake's own prompt, and a boards call never runs
// on the grant alone. Unit tests of the run and the choke point, then the real server.ts wiring.

const OWNER = 'user_owner'
const MEMBER = 'user_member'
const FIRED = Date.parse('2026-11-07T02:00:00.000Z')
const fireIdOf = (task: number, at = FIRED) => `scheduled-wake:${task}:${new Date(at).toISOString()}`
const wakeMeta = (task = 41, over: Record<string, unknown> = {}) => ({
  source: 'scheduler',
  payload: {
    scheduledTaskId: task,
    fireId: fireIdOf(task),
    actingUserId: OWNER,
    boardGrant: { boards: 1, expiresAt: new Date(FIRED + SCHEDULE_GRANT_MAX_MS).toISOString() },
    ...over,
  },
})
const grantAt = (now: number, meta: Record<string, unknown> = wakeMeta(), actingUserId = OWNER) =>
  scheduleGrantOf({ senderType: 'system', eventMeta: meta, actingUserId, chatId: 900, now })
const TOKEN = '11111111-2222-4333-8444-555555555555'
const OTHER_TOKEN = '99999999-2222-4333-8444-555555555555'
const tag = (id: string) => `<hoai-private-turn id="${id}"/>`

function fakeClock(start = FIRED + 60_000) {
  let t = start
  const timers: Array<{ at: number; fn: () => void; done: boolean }> = []
  return {
    now: () => t,
    setTimer: (fn: () => void, ms: number) => { const h = { at: t + ms, fn, done: false }; timers.push(h); return h },
    clearTimer: (h: { done: boolean }) => { h.done = true },
    advance(ms: number) { t += ms; for (const h of timers) if (!h.done && h.at <= t) { h.done = true; h.fn() } },
  }
}
const flush = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve() }

/** A run store and the choke point over a recording sender. */
function rig() {
  const clock = fakeClock()
  const ended: string[] = []
  const runs = createScheduleGrantRuns({ ...clock, onEnded: (_run: unknown, reason: string) => { ended.push(reason) } })
  const sent: string[] = []
  const notify = holdChannelCardsDuringGrantedRun(runs, async (n: { params: { content: string } }) => { sent.push(n.params.content) })
  const card = (content: string, scheduleGrant?: unknown, built?: string[]) => ({
    method: 'notifications/claude/channel',
    params: () => { built?.push(content); return { content, meta: {} } },
    ...(scheduleGrant ? { scheduleGrant } : {}),
  })
  return { clock, runs, sent, ended, notify, card }
}

test('a granted wake carries a grant; anything else does not', () => {
  const g = grantAt(FIRED + 1000)
  assert.ok(g)
  assert.equal(g!.taskId, 41)
  assert.equal(g!.fireId, fireIdOf(41))
  assert.equal(grantAt(FIRED, wakeMeta(41, { boardGrant: undefined })), null)
  assert.equal(grantAt(FIRED, { ...wakeMeta(), status: 'could_not_start' }), null)
  assert.equal(grantAt(FIRED, wakeMeta(41, { kind: 'routine_created' })), null)
  assert.equal(grantAt(FIRED, wakeMeta(41, { fireId: fireIdOf(42) })), null)
  assert.equal(scheduleGrantOf({ senderType: 'user', eventMeta: wakeMeta(), actingUserId: OWNER, chatId: 1, now: FIRED }), null)
  assert.equal(scheduleGrantOf({ senderType: 'system', eventMeta: wakeMeta(), actingUserId: null, chatId: 1, now: FIRED }), null)
})

test('a payload never makes the window longer than twenty minutes after the fire, and an ended window grants nothing', () => {
  // Round 4 (Data's rule 3): the run is capped at twenty minutes, on the server's clock and here.
  assert.equal(SCHEDULE_GRANT_MAX_MS, 20 * 60 * 1000)
  const long = grantAt(FIRED, wakeMeta(41, { boardGrant: { boards: 1, expiresAt: new Date(FIRED + 10 * SCHEDULE_GRANT_MAX_MS).toISOString() } }))
  assert.equal(long!.expiresAtMs, FIRED + SCHEDULE_GRANT_MAX_MS)
  assert.equal(grantAt(FIRED + SCHEDULE_GRANT_MAX_MS), null)
})

// The lib hold: while the run is live any card waits and is not even BUILT (so the private turn tracker never sees it
// and cannot revoke the run's turn). It goes out once the run's turn ends. The real lanes of server.ts are driven
// under a live run in test/external-email-label.test.ts and test/message-edits.test.ts (round 4, F4).
test('hold: a card mid run waits, unbuilt, until the run\'s turn ends', async () => {
  const { runs, sent, notify, card, clock } = rig()
  await notify(card(`wake ${tag(TOKEN)}`, grantAt(clock.now())))
  runs.noteBegin(`the wake ${tag(TOKEN)}`)
  const built: string[] = []
  const held = notify(card('a group member\'s message', undefined, built))
  await flush()
  assert.deepEqual(built, [], 'not built while held')
  assert.deepEqual(sent, [`wake ${tag(TOKEN)}`])
  runs.noteStop()
  await held
  assert.deepEqual(built, ['a group member\'s message'])
  assert.deepEqual(sent, [`wake ${tag(TOKEN)}`, 'a group member\'s message'])
})

test('F2: a card released at the run\'s end goes through the model and effort lock again, stamped when it really goes out', async () => {
  const clock = fakeClock()
  const runs = createScheduleGrantRuns(clock)
  const sent: string[] = []
  const stamps: string[] = []
  let busy = false
  let idle: () => void = () => {}
  const lock = { get busy() { return busy }, whenIdle: () => new Promise<void>((resolve) => { idle = resolve }) }
  // The production order: the grant hold inside, the lock outermost, and a release resends through the whole chain.
  let chain: (n: any) => Promise<unknown> = async () => undefined
  const inner = holdChannelCardsDuringGrantedRun(runs, async (n: { params: { content: string } }) => { sent.push(n.params.content) }, { resend: (n: unknown) => chain(n) })
  chain = holdChannelCardsWhileBusy(lock, inner, () => { stamps.push(`stamp ${sent.length}`) })
  const card = (content: string, scheduleGrant?: unknown) => ({ method: 'notifications/claude/channel', params: () => ({ content }), ...(scheduleGrant ? { scheduleGrant } : {}) })
  await chain(card(`wake ${tag(TOKEN)}`, grantAt(clock.now())))
  runs.noteBegin(tag(TOKEN))
  const held = chain(card('a group member\'s message'))
  await flush()
  stamps.length = 0
  // The owner opens the model picker just as the run ends: the released card must wait for the lock.
  busy = true
  runs.noteStop()
  await flush()
  assert.deepEqual(sent, [`wake ${tag(TOKEN)}`], 'a released card never goes out while the lock is busy')
  busy = false
  idle()
  await held
  assert.deepEqual(sent, [`wake ${tag(TOKEN)}`, 'a group member\'s message'])
  assert.deepEqual(stamps, ['stamp 1'], 'the lock stamped the card when it really went out, after the release')
})

test('F5: a newer granted wake held behind other cards is released first, alone, and the rest wait for its run', async () => {
  const { runs, sent, notify, card, clock } = rig()
  await notify(card(`first ${tag(TOKEN)}`, grantAt(clock.now(), wakeMeta(41))))
  runs.noteBegin(tag(TOKEN))
  const message = notify(card('a group member\'s message'))
  const wake = notify(card(`second ${tag(OTHER_TOKEN)}`, grantAt(clock.now(), wakeMeta(42))))
  await flush()
  runs.noteStop()
  await wake
  await flush()
  assert.deepEqual(sent, [`first ${tag(TOKEN)}`, `second ${tag(OTHER_TOKEN)}`], 'the newer wake goes out first and alone')
  assert.equal(runs.live()!.taskId, 42)
  runs.noteBegin(tag(OTHER_TOKEN))
  runs.noteStop()
  await message
  assert.deepEqual(sent.at(-1), 'a group member\'s message')
})

test('a newer granted wake never supersedes a live run: it waits, then opens its own run', async () => {
  const { runs, sent, notify, card, clock, ended } = rig()
  await notify(card(`first ${tag(TOKEN)}`, grantAt(clock.now(), wakeMeta(41))))
  runs.noteBegin(tag(TOKEN))
  const queued = notify(card(`second ${tag(OTHER_TOKEN)}`, grantAt(clock.now(), wakeMeta(42), MEMBER)))
  await flush()
  assert.deepEqual(sent, [`first ${tag(TOKEN)}`])
  assert.equal(runs.live()!.taskId, 41)
  // Asked directly, the store refuses to open a second run over a live one.
  assert.equal(runs.open(grantAt(clock.now(), wakeMeta(44), MEMBER)), false)
  assert.equal(runs.live()!.taskId, 41)
  runs.noteStop()
  await queued
  assert.deepEqual(ended, ['turn ended'])
  assert.equal(runs.live()!.taskId, 42)
  assert.equal(runs.live()!.actingUserId, MEMBER)
})

test('the run begins only on the prompt that is the wake alone', async () => {
  const { runs, notify, card, clock, ended } = rig()
  await notify(card(`wake ${tag(TOKEN)}`, grantAt(clock.now())))
  runs.noteBegin(`an earlier queued message ${tag(OTHER_TOKEN)}`)
  assert.equal(runs.live()!.begun, false)
  runs.noteBegin(`two at once ${tag(OTHER_TOKEN)} ${tag(TOKEN)}`)
  assert.equal(runs.live()!.begun, false)
  // That earlier turn's Stop does not end the run.
  runs.noteStop()
  assert.equal(runs.live()!.ended, false)
  runs.noteBegin(`the wake ${tag(TOKEN)}`)
  assert.equal(runs.live()!.begun, true)
  runs.noteStop()
  assert.deepEqual(ended, ['turn ended'])
})

test('a run whose turn never begins ends, and what waited goes out (the agent never goes deaf)', async () => {
  const { notify, card, clock, ended, sent } = rig()
  await notify(card(`wake ${tag(TOKEN)}`, grantAt(clock.now())))
  void notify(card('later'))
  clock.advance(BEGIN_WITHIN_MS)
  await flush()
  assert.deepEqual(ended, ['never began'])
  assert.equal(sent.at(-1), 'later')
})

test('a wake that could not be handed over opens no run', async () => {
  const { runs, notify, clock, ended } = rig()
  await notify({ method: 'notifications/claude/channel', params: () => null, scheduleGrant: grantAt(clock.now()) })
  assert.equal(runs.live(), null)
  assert.deepEqual(ended, ['not delivered'])
  const failing = holdChannelCardsDuringGrantedRun(runs, async () => { throw new Error('pipe closed') })
  await assert.rejects(failing({ method: 'notifications/claude/channel', params: () => ({ content: tag(TOKEN) }), scheduleGrant: grantAt(clock.now(), wakeMeta(43)) }))
  assert.equal(runs.live(), null)
})

test('the window running out ends the run and releases what waited; the same fire never reopens', async () => {
  const { runs, sent, notify, card, clock, ended } = rig()
  const grant = grantAt(clock.now())
  await notify(card(`wake ${tag(TOKEN)}`, grant))
  runs.noteBegin(tag(TOKEN))
  const held = notify(card('later'))
  clock.advance(SCHEDULE_GRANT_MAX_MS)
  await held
  assert.deepEqual(ended, ['expired'])
  assert.equal(sent.at(-1), 'later')
  assert.equal(runs.open(grant), false)
})

test('boards: the grant rides only the scheduler\'s verified turn of the wake; a refused turn stays refused', async () => {
  const { runs, notify, card, clock } = rig()
  const verified = () => ({ actingUserId: OWNER, chatId: '900', headers: {} })
  const revoked = () => { throw new Error(PRIVATE_TURN_REFUSAL) }
  const call = (requirePrivateTurn: () => unknown) =>
    requireBoardsTurn({ requirePrivateTurn: requirePrivateTurn as never, tracker: {}, markerPaths: [], ownerUserId: OWNER, runs })
  await notify(card(`wake ${tag(TOKEN)}`, grantAt(clock.now())))
  // Before the wake's own turn begins, the owner's earlier turn keeps its full reach: no grant.
  assert.deepEqual(call(verified).headers, {})
  runs.noteBegin(tag(TOKEN))
  assert.deepEqual(call(verified).headers, { [SCHEDULE_GRANT_HEADER]: fireIdOf(41) })
  // No admission on the grant alone: a refused turn is refused, run or no run.
  assert.throws(() => call(revoked), { message: PRIVATE_TURN_REFUSAL })
  // Another person's verified turn never carries this run's grant.
  assert.deepEqual(call(() => ({ actingUserId: MEMBER, chatId: '900', headers: { 'X-BGOS-Acting-User': MEMBER } })).headers, { 'X-BGOS-Acting-User': MEMBER })
  runs.noteStop()
  assert.deepEqual(call(verified).headers, {})
})

// ── the schedule tool names the boards its runs may use ──────────────────────────────────────────────────────────
const BOARD = '0190c2a1-0000-7000-8000-00000000000a'

test('schedule: a wake names its boards, sent as the server reads them', () => {
  const built = buildScheduleCreateBody({ kind: 'wake', topic: 'Nightly board backup', when: '2026-11-08T02:00:00Z', boards: [{ board_id: BOARD.toUpperCase(), access: 'write' }, { board_id: BOARD }] })
  assert.equal(built.ok, true, JSON.stringify(built))
  assert.deepEqual((built as { body: { boards?: unknown } }).body.boards, [{ boardId: BOARD, access: 'write' }])
  const none = buildScheduleCreateBody({ kind: 'wake', topic: 'Ping', when: '2026-11-08T02:00:00Z' })
  assert.equal('boards' in (none as { body: object }).body, false)
})

test('schedule: boards are refused on a call, as a name, past ten, or with an unknown access', () => {
  const bad = (boards: unknown, kind = 'wake') => buildScheduleCreateBody({ kind, topic: 'x', when: '2026-11-08T02:00:00Z', boards })
  assert.match((bad([{ board_id: BOARD }], 'call') as { error: string }).error, /only a wake/i)
  assert.match((bad([{ board_id: 'Backups' }]) as { error: string }).error, /board id/)
  assert.match((bad([{ board_id: BOARD, access: 'admin' }]) as { error: string }).error, /read or write/)
  assert.match((bad(Array.from({ length: 11 }, (_, i) => ({ board_id: `0190c2a1-0000-7000-8000-0000000000${(16 + i).toString(16)}` }))) as { error: string }).error, /at most 10/)
  assert.match((bad('Backups') as { error: string }).error, /list/)
})

// ── server.ts, the real code ────────────────────────────────────────────────────────────────────────────────────
const source = readFileSync('server.ts', 'utf8')
function execute(body: string, bindings: Record<string, unknown>) {
  const js = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
  return new Function(...Object.keys(bindings), js)(...Object.values(bindings))
}
const admissionStart = source.indexOf('  // Freeze private authority at request admission')
const admissionSource = source.slice(admissionStart, source.indexOf('  return trackMessageOperation(async () => {', admissionStart))

test('server: a boards call in the wake\'s turn carries the grant, and a refused turn is refused', async () => {
  const { runs, notify, card, clock } = rig()
  await notify(card(`wake ${tag(TOKEN)}`, grantAt(clock.now())))
  runs.noteBegin(tag(TOKEN))
  const bindings = {
    req: { params: { name: 'boards_query' } }, lockHeld: true, privateTurns: {}, PRIVATE_MARKER_PATHS: [],
    PRIVATE_HOOK: { registered: true }, PRIVATE_HOOK_MISSING_REFUSAL: 'hook missing', USER_ID: OWNER, log: () => {},
    requirePrivateTurn: () => ({ actingUserId: OWNER, chatId: '900', headers: {} }),
    requireBoardsTurn, scheduleGrantRuns: runs,
    recordPeerRefusal: () => ({ line: '' }), CURSOR_FILE_PATH: '/tmp/x', ASSISTANT_ID: '7',
  }
  const privateCall = await execute(admissionSource + '\nreturn privateCall;', bindings)
  assert.equal(privateCall.headers[SCHEDULE_GRANT_HEADER], fireIdOf(41))
  const refused = await execute(admissionSource + '\nreturn privateCall;', { ...bindings, requirePrivateTurn: () => { throw new Error(PRIVATE_TURN_REFUSAL) } })
  assert.equal(refused.isError, true)
  // A non boards private tool never carries the grant.
  const schedule = await execute(admissionSource + '\nreturn privateCall;', { ...bindings, req: { params: { name: 'schedule' } } })
  assert.equal(schedule.headers[SCHEDULE_GRANT_HEADER], undefined)
})

test('server: every channel card goes through the one choke point, built when sent', () => {
  // GUARD: the method is spelled once, in channelNotify. A new card that calls mcp.notification with it directly
  // bypasses the hold and fails here.
  const spelled = source.match(/method: 'notifications\/claude\/channel'/g) ?? []
  assert.equal(spelled.length, 1, 'notifications/claude/channel is sent only through channelNotify')
  // channelNotify hands the builder itself to the chain, never a built card.
  assert.match(source, /method: 'notifications\/claude\/channel',\n\s*params: build,/)
  // Every card is a builder, handed to deliverToSession, and the tracker is reached only inside one.
  assert.ok((source.match(/deliverToSession\(\(\) =>/g) ?? []).length >= 29)
  // The meeting lines and the invitation record their untracked tag inside their builder, never before the send.
  assert.doesNotMatch(source, /noteUntracked\(\{ chatId \}\)\n\s*const meetingHandoff/)
  assert.equal((source.match(/deliverToSession\(\(\) => \{\n(?:\s*\/\/[^\n]*\n)?\s*card\.content \+= privateTurns\.noteUntracked/g) ?? []).length, 3)
  assert.match(source, /deliverToSession\(\(\) => \{\n(?:\s*\/\/[^\n]*\n)?\s*const untracked = privateTurns\.noteUntracked/)
  // The chain: the grant hold sits outside the raw card record and inside the model and effort lock.
  const chain = source.slice(source.indexOf('const sendMcpNotification = mcp.notification.bind(mcp)'), source.indexOf('function publishBrowserPrivateTurn'))
  const rawAt = chain.indexOf('privateTurns.rawCard(')
  const holdAt = chain.indexOf('holdChannelCardsDuringGrantedRun(scheduleGrantRuns,')
  const effortAt = chain.indexOf('holdChannelCardsWhileBusy(modelEffortControl,')
  assert.ok(rawAt > 0 && holdAt > rawAt && effortAt > holdAt, 'raw card < grant hold < effort lock')
  // A released card goes back through the whole chain (F2).
  assert.match(chain, /resend: \(notification: [^)]*\) => mcp\.notification\(notification\)/)
})

/** The gate and the send behind it, out of server.ts. No /new is pending here (test/session-gate.test.ts holds that). */
const deliverStart = source.indexOf('async function deliverToSession(')
const deliverSource = source.slice(deliverStart, source.indexOf('\n}\n', source.indexOf('function channelNotify(', deliverStart)) + 3)
const openGate = { inputGate: { ask: () => 'go' }, humanMessageEdits: { isDeleted: () => false } }

test('server: the real gate hands a granted wake\'s grant to the hold, so the wake opens its run (F4 A)', async () => {
  const { runs } = rig()
  const sent: string[] = []
  const mcp = { notification: holdChannelCardsDuringGrantedRun(runs, async (n: { params: { content: string } }) => { sent.push(n.params.content) }) }
  const deliverToSession = execute(deliverSource + '\nreturn (card, how) => deliverToSession(card, { only: "session", ...how });', {
    mcp, ...brain, ...openGate, otherProviderSender, USER_ID: OWNER, process: { env: {} },
  })
  const grant = grantAt(FIRED + 60_000)
  await deliverToSession(() => ({ content: `wake ${tag(TOKEN)}` }), { scheduleGrant: grant })
  assert.equal(runs.live()?.fireId, grant!.fireId, 'the wake opened its run')
  assert.deepEqual(sent, [`wake ${tag(TOKEN)}`])
  const built: string[] = []
  const held = deliverToSession(() => { built.push('member'); return { content: 'member' } })
  await flush()
  assert.deepEqual(built, [], 'a card sent through the real gate waits unbuilt')
  runs.end('turn ended')
  await held
  assert.deepEqual(sent, [`wake ${tag(TOKEN)}`, 'member'])
})

function providerRig(bgosPeerGet = async (): Promise<unknown> => ({ peers: [{ assistantId: 42 }] })) {
  const { runs, notify, sent } = rig()
  const start = source.indexOf('async function discoverProviderPeers(')
  const discover = source.slice(start, source.indexOf('\n}\n', start) + 3)
  const replies: string[] = []
  const settled: number[] = []
  const env: Record<string, string> = {}
  const { deliverToSession, discoverProviderPeers } = execute(deliverSource + discover +
    '\nreturn { deliverToSession: (card, how) => deliverToSession(card, how ?? {}), discoverProviderPeers };', {
    ...brain, ...openGate, isOtherProviderPeer, otherProviderSender, readOwnerPeerIds, bgosPeerGet, providerPeerIds: null,
    process: { env }, USER_ID: OWNER, mcp: { notification: notify },
    sendDaemonText: async (chat: string, text: string, replyToId?: number) => {
      replies.push(`${chat} ${text}` + (replyToId ? ` (reply to ${replyToId})` : ''))
    },
    settleMessage: (_chatId: string, id: number, verdict: string) => {
      assert.equal(verdict, 'refused')
      settled.push(id)
    },
    pendingInbounds: new Map(), log: () => {},
  })
  const switchToProvider = () => brain.applyBrainEnv(env, { source: 'provider', modelId: 'model' }, {
    local: { baseUrl: 'http://127.0.0.1:42000', authToken: 'hoai-local-test' },
  })
  return { env, runs, sent, replies, settled, deliverToSession, switchToProvider, discoverProviderPeers }
}

const message = (messageId: number, payload: unknown, fromHuman = true) => ({ messageId, chatId: '900', payload, fromHuman })
const peer = (sourceAssistantId = 42, messageId = 2) => ({
  ...message(messageId, { userId: OWNER, senderType: 'agent', senderUserId: null }, false),
  agentOrigin: { sourceAssistantId, sourceName: 'Peer', targetAssistantId: 7, peerConversationId: 123, messageId },
})

test('a provider refuses a peer after the first lookup fails and admits its next turn once listed as the owner\'s', async () => {
  let reads = 0
  const { deliverToSession, discoverProviderPeers, switchToProvider, sent, replies, settled } = providerRig(async () => {
    if (++reads === 1) throw new Error('unavailable')
    return { peers: [{ assistantId: 42, external: false }] }
  })
  switchToProvider()
  await discoverProviderPeers()
  await deliverToSession(() => assert.fail('the unverified peer must not start a turn'), { message: peer(42, 2) })
  assert.deepEqual(sent, [])
  assert.deepEqual(replies, ["900 This agent is using its owner's provider key. Only the owner can send requests right now. (reply to 2)"])
  assert.deepEqual(settled, [2])

  await discoverProviderPeers()
  await deliverToSession(() => ({ content: 'own peer' }), { message: peer(42, 3) })
  assert.deepEqual(sent, ['own peer'])
  assert.equal(replies.length, 1)
  assert.deepEqual(settled, [2])
})

test('a provider delivers system cards and group room messages before the peer list loads', async () => {
  const { deliverToSession, switchToProvider, sent, replies } = providerRig()
  switchToProvider()
  const system = message(1, { senderType: 'system', eventMeta: wakeMeta() }, false)
  const room = message(2, { senderType: 'room_agent', senderAssistantId: 42 }, false)
  await deliverToSession(() => ({ content: 'system' }), { message: system })
  await deliverToSession(() => ({ content: 'room' }), { message: room })
  assert.deepEqual(sent, ['system', 'room'])
  assert.deepEqual(replies, [])
})

test('a held peer uses the latest loaded provider directory, even after a failed refresh', async () => {
  let reads = 0
  const { deliverToSession, discoverProviderPeers, runs, switchToProvider, sent, replies, settled } = providerRig(async () => {
    if (++reads === 1) return { peers: [{ assistantId: 42, external: true }] }
    throw new Error('unavailable')
  })
  await discoverProviderPeers()
  assert.equal(reads, 0, 'account sessions do not fetch the provider directory')
  await deliverToSession(() => ({ content: `wake ${tag(TOKEN)}` }), { scheduleGrant: grantAt(FIRED + 60_000) })
  const held = deliverToSession(() => assert.fail('the peer must never reach the tracker'), { message: peer() })
  await flush()
  switchToProvider()
  await discoverProviderPeers()
  await discoverProviderPeers()
  assert.equal(reads, 2)
  runs.end('turn ended')
  await held
  assert.equal(sent.length, 1)
  assert.deepEqual(settled, [2])
  assert.equal(replies.length, 1)
  assert.match(replies[0]!, /reply to 2/)
})

test('a guest queued on the account is refused before building a card when the provider takes over', async () => {
  const { env, runs, sent, replies, settled, deliverToSession, switchToProvider } = providerRig()
  const guest = { userId: OWNER, senderUserId: MEMBER }
  const owner = { sender: { userId: OWNER, relationship: 'owner' } }
  await deliverToSession(() => ({ content: 'account guest' }), { message: message(1, guest) })
  await deliverToSession(() => ({ content: `wake ${tag(TOKEN)}` }), { scheduleGrant: grantAt(FIRED + 60_000) })
  const built: string[] = []
  const held = deliverToSession(() => { built.push('guest'); return { content: 'guest' } }, { message: message(2, guest) })
  await flush()
  assert.deepEqual(built, [])
  assert.deepEqual(replies, [])
  switchToProvider()
  runs.end('turn ended')
  await held
  assert.deepEqual(built, [], 'the queued guest must never reach the private turn tracker')
  assert.deepEqual(settled, [2])
  assert.match(replies[0]!, /^900 .*only.*owner/i)
  await deliverToSession(() => ({ content: 'owner' }), { message: message(3, owner) })
  await deliverToSession(() => ({ content: 'no author' }), { message: message(4, { userId: OWNER }) })
  await deliverToSession(() => ({ content: 'contradiction' }), { message: message(5, { ...owner, sender_user_id: MEMBER }) })
  await deliverToSession(() => ({ content: 'peer' }), { message: message(6, owner, false) })
  await deliverToSession(() => ({ content: 'unattributed' }))
  await deliverToSession(() => ({ content: 'guest steer' }), { message: message(7, guest), quiet: { stop: true } })
  assert.deepEqual(sent, ['account guest', `wake ${tag(TOKEN)}`, 'owner', 'no author', 'peer', 'unattributed'])
  assert.deepEqual(settled, [2, 5, 7])
  assert.equal(replies.length, 3)

  // The marker alone still protects against a guest tap. A missing stamp is not a guest.
  delete env.ANTHROPIC_AUTH_TOKEN
  await deliverToSession(() => ({ content: 'guest tap' }), { action: { chatId: '901', userId: MEMBER } })
  assert.match(replies.at(-1)!, /^901 .*only.*owner/i)
  await deliverToSession(() => ({ content: 'owner tap' }), { action: { chatId: '901', userId: OWNER } })
  await deliverToSession(() => ({ content: 'unknown tap' }), { action: { chatId: '901', userId: null } })
  await deliverToSession(() => ({ content: 'owner wake' }), { quiet: { opens: 'wake', chatId: '900' } })
  await deliverToSession(() => ({ content: 'owner voice' }), { quiet: { opens: 'ask', chatId: '900' } })
  await deliverToSession(() => ({ content: 'unverified' }), { quiet: { within: 0 } })
  assert.equal(replies.length, 4)
  assert.deepEqual(sent.slice(6), ['owner tap', 'unknown tap', 'owner wake', 'owner voice', 'unverified'])
})

test('provider gate: every channel builder delivers its card or sends one refusal before building', async () => {
  // Run the actual options of every deliverToSession call. A recording builder lets us
  // distinguish delivery, refusal before the private tracker, and a silent drop.
  const file = ts.createSourceFile('server.ts', source, ts.ScriptTarget.ES2022, true)
  const calls: ts.CallExpression[] = []
  function collect(node: ts.Node) {
    // The gate offers a held card to itself again, with the same options.
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'deliverToSession') return
    if (ts.isCallExpression(node) && node.expression.getText() === 'deliverToSession') calls.push(node)
    ts.forEachChild(node, collect)
  }
  collect(file)
  const { deliverToSession, sent, replies, switchToProvider, discoverProviderPeers } = providerRig()
  switchToProvider()
  await discoverProviderPeers()
  const chatId = '900'
  const system = message(1, { senderType: 'system', eventMeta: wakeMeta(), userId: MEMBER }, false)
  const bindings = {
    USER_ID: OWNER, chatId, messageId: 1, senderId: null, payload: {}, p: { ownerInbound: false },
    pollMessage: system, pollActor: null, pollGrant: null, pollSenderType: 'system',
    streamMessage: peer(), streamActor: null, streamGrant: null, view: { senderKind: 'agent' }, isSystem: false,
    wsMessage: peer(), wsActor: null, wsGrant: null, wsSenderType: 'agent',
    editMessage: message(4, {}), edited: { chatId, raw: {} }, steerPlan: null,
    answer: { tapperUserId: null }, readTapperUserId,
    ask: { chatId }, askTracker: { otherAnswerer: () => null }, ownerAnswered: false,
    card: { meta: { chat_id: chatId, user_id: OWNER, sender_relationship: 'owner' } },
    consult: { chatId, actor: null }, dispatch: null, dispatchActor: null, meta: {}, content: '', text: '',
    mm: { id: 9 }, row: { id: 9 }, wsFromHuman: true, record: { content: '', meta: { user_id: OWNER } },
    notice: { content: '', meta: {} }, event: { content: '', meta: {} }, invitation: { content: '', meta: {} },
    quietCardOf, voiceQuietCard, privateActor, privateSenderUserId,
  }
  const failures: string[] = []
  async function check(name: string, options: unknown, refuse = false) {
    const before = replies.length
    let built = 0
    await deliverToSession(() => { built++; return { content: name } }, options)
    const lines = replies.slice(before)
    const delivered = sent.at(-1) === name
    if (refuse
      ? built !== 0 || delivered || lines.length !== 1 || !/^900 .*only the owner/i.test(lines[0])
      : built !== 1 || !delivered || lines.length !== 0
    ) failures.push(`${name} built=${built} delivered=${delivered} replies=${lines.length}`)
  }
  const guest = message(3, { sender_user_id: MEMBER })
  const otherSender = {
    ...bindings,
    payload: { answeredByUserId: MEMBER, senderUserId: MEMBER },
    answer: { tapperUserId: MEMBER }, askTracker: { otherAnswerer: () => MEMBER },
    pollMessage: guest, pollSenderType: 'user', streamMessage: peer(43), wsMessage: guest, editMessage: guest,
    record: { content: '', meta: { user_id: MEMBER } },
  }
  for (const call of calls) {
    const line = file.getLineAndCharacterOfPosition(call.getStart()).line + 1
    const options = call.arguments[1]?.getText() ?? '{}'
    await check(`server.ts:${line}`, execute(`return (${options})`, bindings))
    // The same tap, answer, message, edit or replayed card, this time with someone else's stamp.
    if (call.getText().includes('privateTapCardNoting(') || options.includes('message:') || options.includes('record.meta')) {
      await check(`guest at server.ts:${line}`, execute(`return (${options})`, otherSender), true)
    }
  }
  await check('transport user only', { message: message(5, { userId: MEMBER }) })
  await check('shared recipient', { message: message(6, { sender: { relationship: 'shared_recipient' } }) }, true)
  await check('unstamped voice task', { quiet: voiceQuietCard({ ownerUserId: OWNER, dispatch: { chatId, actor: null } }) })
  await check('unlisted peer', { message: peer(43), quiet: null }, true)
  await check('other owner stamp', { message: { ...peer(), agentOrigin: { ...peer().agentOrigin, sourceOwnerUserId: MEMBER } } }, true)
  await check('peer author on the row', { message: message(7, { senderType: 'agent', senderUserId: MEMBER }, false) }, true)
  assert.match(replies.at(-1)!, /reply to 7/)
  await check('listed owner peer', { message: peer(), quiet: null })
  await check('peer with a snake case stamp', { message: { ...peer(), agentOrigin: { source_owner_user_id: MEMBER } } }, true)
  await check('system message naming another person', { message: message(8, { senderType: 'system', senderUserId: MEMBER }, false) })
  assert.ok(calls.length >= 31)
  assert.deepEqual(failures, [])
})

test('server: every private turn tracker call of a card is inside that card\'s own builder (F4 B)', () => {
  // A deliver or noteUntracked made before the card is handed to deliverToSession runs while the card waits, and a held
  // card would then revoke the run's turn. Read from the syntax tree, whatever the formatting.
  const file = ts.createSourceFile('server.ts', source, ts.ScriptTarget.ES2022, true)
  const sites: string[] = []
  const outside: string[] = []
  const insideBuilder = (node: ts.Node): boolean => {
    for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
      if (ts.isArrowFunction(at) || ts.isFunctionExpression(at)) {
        const call: ts.Node | undefined = at.parent
        if (call && ts.isCallExpression(call) && call.arguments[0] === at && ts.isIdentifier(call.expression) && call.expression.text === 'deliverToSession') return true
      }
      if (ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) return false
    }
    return false
  }
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)
      && node.expression.expression.text === 'privateTurns' && ['deliver', 'noteUntracked'].includes(node.expression.name.text)) {
      const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1
      sites.push(String(line))
      if (!insideBuilder(node)) outside.push(`server.ts:${line} ${node.expression.name.text}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  assert.ok(sites.length >= 10, `found ${sites.length} tracker calls`)
  assert.deepEqual(outside, [], 'every tracker call of a card runs inside its builder')
})

test('server: the three message lanes name the wake\'s grant, and the CLI turn boundaries drive the run', () => {
  assert.equal((source.match(/scheduleGrant: (poll|stream|ws)Grant/g) ?? []).length, 3)
  assert.match(source, /scheduleGrantRuns\.noteBegin\(payload\.prompt\)/)
  assert.match(source, /scheduleGrantRuns\.noteStop\(\)/)
  assert.match(source, /if \(event\.name === 'SessionEnd'\) scheduleGrantRuns\.end\('session ended'\)/)
  assert.match(source, /onEnded: \(run, reason\) => \{[\s\S]*?grant\/end/)
})

test('server: the schedule tool offers boards and passes them through', () => {
  const schema = source.slice(source.indexOf("name: 'schedule',"), source.indexOf("required: ['kind', 'topic', 'when']"))
  assert.match(schema, /boards: \{\n\s+type: 'array'/)
  // The create body's own call, whatever else it passes (the request's own name rides beside the boards since 0.87.0).
  const createStart = source.indexOf('const built = buildScheduleCreateBody({')
  assert.ok(createStart > 0, 'the schedule tool builds its create body')
  const createCall = source.slice(createStart, source.indexOf('\n      })', createStart))
  assert.match(createCall, /\n\s+boards: rawArgs\.boards,\n/)
})
