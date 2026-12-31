/**
 * A copy of the daemon that lost the pairing lock no longer acts for anyone.
 *
 * One claude can run two copies of the plugin (it is registered twice). Copy A
 * holds the lock; its heartbeat stops for 15 s (a sleeping computer, a frozen
 * process) and copy B takes the lock, as it should. A learned that only at its
 * next refresh, and until then it still answered as the holder:
 *
 *   - a card A kept waiting (another person's words, held outside the owner's
 *     turn) went to the claude on A's own timer. B never heard of it, so B
 *     answered the owner's next email_send as if nobody else had been read;
 *   - A answered email_send and the vault from its own old account of the turn,
 *     and wrote its browser context over B's;
 *   - when B ended first, A's refresh wrote the missing lock file as its own and
 *     went on as if it had held it all along, so what B gave the claude in
 *     between was never doubted.
 *
 * These cases RUN the daemon's own code: the lock refresh, the card door
 * (channelNotify and the whole notification chain), the tool call handler up to
 * its admission, the browser context write and the socket gate are lifted out of
 * server.ts by their syntax (as test/pairing-lock-held-tick.test.ts does), over a
 * real lock file, the real private turn tracker, the real hooks and the real
 * holds.
 *
 * Run with: npx tsx --test test/pairing-lock-lost-holder.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

import { emailToolNeedsTurn, emailTurnRefusalText } from '../lib/agent-email-tools.ts'
import { holdChannelCardsWhileBusy } from '../lib/model-effort-control.ts'
import * as pairingLock from '../lib/pairing-lock.ts'
import * as privateTurn from '../lib/private-turn.mjs'
import { createQuietTurns, holdChannelCardsDuringQuietTurn } from '../lib/quiet-turn.mjs'
import { createScheduleGrantRuns, holdChannelCardsDuringGrantedRun, requireBoardsTurn } from '../lib/schedule-grant-run.mjs'
import { AGENT, EMAIL_CHAT, OWN_CHAT, OWNER, agentHost, ownerFrame, type Host } from './helpers/private-turn-host.ts'

const SERVER = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const SF = ts.createSourceFile('server.ts', SERVER, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
const text = (n: ts.Node) => n.getText(SF)

function find(pred: (n: ts.Node) => boolean, root: ts.Node = SF): ts.Node[] {
  const out: ts.Node[] = []
  const walk = (n: ts.Node) => {
    if (pred(n)) out.push(n)
    ts.forEachChild(n, walk)
  }
  walk(root)
  return out
}

function one(pred: (n: ts.Node) => boolean, what: string, root: ts.Node = SF): ts.Node {
  const found = find(pred, root)
  assert.equal(found.length, 1, `${what}: expected exactly one in server.ts, found ${found.length}`)
  return found[0]!
}

const varNamed = (name: string) => (n: ts.Node) => ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name
const fnNamed = (name: string) => (n: ts.Node) => ts.isFunctionDeclaration(n) && n.name?.text === name
const fn = (name: string) => text(one(fnNamed(name), name))

/** The first arm's set up: the lock refresh and all beside it, up to chat discovery. */
function lockRefreshSource(): string {
  const arm = (one(varNamed('armDelivery'), 'armDelivery') as ts.VariableDeclaration).initializer as ts.ArrowFunction
  const statements = (arm.body as ts.Block).statements
  const from = statements.findIndex((s) => ts.isVariableStatement(s) && s.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === 'heartbeatPairingLock'))
  const to = statements.findIndex((s, i) => i > from && text(s).includes("phase('discover chats'"))
  assert.ok(from >= 0 && to > from, 'the first arm sets up the lock refresh before it discovers chats')
  return statements.slice(from, to).map(text).join('\n')
}

/** Every step a card goes through after channelNotify: the innermost sender and the holds around it. */
function chainSource(): string {
  const from = SERVER.indexOf('const sendMcpNotification = mcp.notification.bind(mcp)')
  const to = SERVER.indexOf('/**\n * This process just took the pairing lock', from)
  assert.ok(from > 0 && to > from, 'the notification chain was found')
  return SERVER.slice(from, to)
}

/** The tool call handler, whole. */
function toolHandlerSource(): string {
  const call = one((n) => ts.isCallExpression(n) && text(n.expression) === 'mcp.setRequestHandler' && text(n.arguments[0]!) === 'CallToolRequestSchema', 'the tool call handler') as ts.CallExpression
  return `const callTool = ${text(call.arguments[1]!)}`
}

const LIFTED = (() => {
  const source = `function __rig(__scope) {\n with (__scope) {\n${[
    fn('pairingLockNamesThisDaemon'),
    // Absent before this fix: then nothing in server.ts calls it either.
    ...find(fnNamed('stillHoldsPairingLock')).map(text),
    fn('channelNotify'),
    fn('publishBrowserPrivateTurn'),
    fn('privateLockGained'),
    text(one(varNamed('whenArmed'), 'whenArmed').parent.parent),
    chainSource(),
    lockRefreshSource(),
    toolHandlerSource(),
  ].join('\n')}\n return { heartbeatPairingLock, channelNotify, publishBrowserPrivateTurn, whenArmed, callTool }\n }\n}`
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None, alwaysStrict: false } }).outputText
  return new Function(`${js}\nreturn __rig;`)() as (scope: unknown) => {
    heartbeatPairingLock: (now: number) => boolean
    channelNotify: (build: () => unknown, options?: Record<string, unknown>) => Promise<void>
    publishBrowserPrivateTurn: () => void
    whenArmed: (frame: string, handle: (payload: unknown) => void) => (payload: unknown) => void
    callTool: (req: unknown, extra: unknown) => Promise<{ isError?: boolean; admitted?: boolean; content?: Array<{ text: string }> }>
  }
})()

type Life = ReturnType<Host['holder']>
type Copy = ReturnType<typeof copyA>

/** Copy A of the daemon, holding the lock, over the host's first life. Copy B is this test process's own pid. */
function copyA(t: any) {
  const host = agentHost(t)
  const life: Life = host.holder()
  const lockPath = join(host.root, 'credentials-900.json.lock')
  const A = 4_000_001
  const B = process.pid
  const clock = { offset: 0 }
  const now = () => Date.now() + clock.offset
  const sent: string[] = []
  const logs: string[] = []
  const grantsEnded: string[] = []
  const timers: Array<{ at: number; fire: () => void }> = []
  const setTimer = (fire: () => void, ms: number) => { const timer = { at: now() + ms, fire }; timers.push(timer); return timer }
  const clearTimer = (timer: unknown) => { const at = timers.indexOf(timer as never); if (at >= 0) timers.splice(at, 1) }
  const quietTurns = createQuietTurns({
    trusted: () => (life.tracker as any).quiet(), deliveryOf: (card: unknown) => (life.tracker as any).deliveryOf(card),
    ownerUserId: OWNER, enabled: () => true, now, setTimer, clearTimer,
  })
  const scheduleGrantRuns = createScheduleGrantRuns({ now, setTimer, clearTimer, onEnded: (run: { fireId: string }) => { grantsEnded.push(run.fireId) } })
  const control = { busy: false, idle: [] as Array<() => void> }
  const lockGained = t.mock.method(life.tracker as any, 'lockGained')
  const scope: Record<string, unknown> = {
    process: { pid: A, env: {} }, Date: { now }, readFileSync, log: (line: unknown) => void logs.push(String(line)),
    // The lock, real, over a file in the scratch folder.
    PAIRING_LOCK_PATH: lockPath, parseLockRecord: pairingLock.parseLockRecord, LOCK_HEARTBEAT_INTERVAL_MS: pairingLock.LOCK_HEARTBEAT_INTERVAL_MS,
    shouldHeartbeatNow: pairingLock.shouldHeartbeatNow, refreshPairingLockDetailed: pairingLock.refreshPairingLockDetailed,
    createLockHeartbeat: () => ({ start() {}, stop() {} }), lockHeartbeat: null, touchBeaconHeartbeat: () => true, BEACON_HEARTBEAT_PATH: '',
    emailDownloadHeartbeat: () => {}, refreshPairingLockNow: () => {},
    lockHeld: true, channelArmed: true, lastDeliveryHeartbeatAt: now(), lockIoErrorWarned: false, DAEMON_START_MS: now(), LOCK_ROUTE: 'env',
    channelPresence: () => ({ loaded: null, reason: 'unknown' }), lockYieldReason: () => '', standDownIgnoredFrames: new Set<string>(),
    stopHookIntake: () => Promise.resolve(), reportStandDown: async () => {}, resumeLockRecheck: () => {},
    // The turn: the real tracker over the real hooks' markers.
    privateTurns: life.tracker, PRIVATE_MARKER_PATHS: host.markerPaths, USER_ID: OWNER, ASSISTANT_ID: AGENT, FLOOR_STATE_ROOT: host.root,
    privatePriorLife: privateTurn.privatePriorLife, privateContextPath: privateTurn.privateContextPath, publishPrivateContext: privateTurn.publishPrivateContext,
    AUTH: { mode: 'pairing', pairingToken: `pair_${AGENT}` }, agentClaudePid: () => process.pid, privateHook: { noteTurn() {} },
    // The card door and the holds.
    mcp: { notification: (n: { params: { content: unknown } }) => { sent.push(String(n.params.content)); return Promise.resolve() } },
    groupNotificationStep: () => null, teachCards: { delivered() {} },
    holdChannelCardsDuringGrantedRun, scheduleGrantRuns, holdChannelCardsDuringQuietTurn, quietTurns, holdChannelCardsWhileBusy,
    modelEffortControl: { get busy() { return control.busy }, whenIdle: () => new Promise<void>((resolve) => control.idle.push(resolve)) }, lastChannelCardAtMs: 0,
    hasProviderBridge: () => false, otherProviderSender: () => null, isOtherProviderPeer: () => false, providerPeerIds: null,
    pendingInbounds: new Map(), clearInbound: () => {},
    // The tool call handler, up to its admission.
    channelLiveness: { live: true, markToolCall() {} }, decideToolAdmission: () => 'admit', restartDrainSnapshot: () => ({}), updateDrainMode: false,
    MAKE_ASSIGNED_IMAGE: 'make_assigned_image', assignedImageTool: null, VAULT_KEY_USE_ON: false,
    requirePrivateTurn: privateTurn.requirePrivateTurn, turnAwarePrivateTurn: privateTurn.turnAwarePrivateTurn, requireEmailSendTurn: privateTurn.requireEmailSendTurn,
    requireBoardsTurn, isOwnerOnlyTurn: privateTurn.isOwnerOnlyTurn, PRIVATE_TURN_REFUSAL: privateTurn.PRIVATE_TURN_REFUSAL,
    PRIVATE_HOOK: { registered: true }, PRIVATE_HOOK_MISSING_REFUSAL: 'hook missing', emailToolNeedsTurn, emailTurnRefusalText,
    trackMessageOperation: async () => ({ admitted: true }), withRetiredOwnAskNotes: (result: unknown) => result,
  }
  // The tracker reads the lives before it where the host keeps them.
  Object.defineProperty(scope, 'privatePriorLifeSeen', { enumerable: true, get: () => life.seen.prior, set: (value) => { life.seen.prior = value } })
  const proxy = new Proxy(scope, {
    has: (target, key) => typeof key === 'string' && key in target,
    get: (target, key) => (target as Record<string | symbol, unknown>)[key],
    set: (target, key, value) => { (target as Record<string | symbol, unknown>)[key] = value; return true },
  })
  assert.equal(pairingLock.acquirePairingLock({ lockPath, selfPid: A, now: now(), route: 'env' }).acquired, true)
  const server = LIFTED(proxy)
  return {
    host, life, scope, server, sent, logs, grantsEnded, scheduleGrantRuns, control, lockGained, lockPath, now,
    /** A was frozen for 16 s: B finds its heartbeat stale and takes the lock. A has not looked since. */
    rivalTakesTheLock() {
      clock.offset += 16_000
      const got = pairingLock.acquirePairingLock({ lockPath, selfPid: B, now: now(), route: 'env' })
      assert.deepEqual(got, { acquired: true, reason: 'stale' })
      assert.equal(scope.lockHeld, true, 'A does not know yet')
    },
    rivalEnds() { pairingLock.releasePairingLock({ lockPath, selfPid: B }) },
    lockPid: () => (existsSync(lockPath) ? pairingLock.parseLockRecord(readFileSync(lockPath, 'utf8'))?.pid : null),
    isA: (pid: unknown) => pid === A,
    /** The clock moves on, and every timer due by then fires. */
    async pass(ms: number) {
      clock.offset += ms
      for (const timer of timers.filter((due) => due.at <= now())) { clearTimer(timer); timer.fire() }
      await new Promise((resolve) => setImmediate(resolve))
    },
    /** An email from outside, as a lane hands it to channelNotify. */
    emailCard(options: Record<string, unknown> = {}) {
      return server.channelNotify(() => ({
        content: (life.tracker as any).deliver({ content: 'Outside content', chatId: String(EMAIL_CHAT), actingUserId: null }),
        meta: { chat_id: String(EMAIL_CHAT) },
      }), options)
    },
    async tool(name: string, args: Record<string, unknown> = {}): Promise<string> {
      const answer = await server.callTool({ params: { name, arguments: args } }, { signal: { aborted: false } })
      return answer.admitted ? 'admitted' : String(answer.content?.[0]?.text)
    },
  }
}

const NOT_HOLDING = /does not hold the active agent connection/
/** The promise's end, and the promise never unhandled meanwhile. */
const outcome = (work: Promise<unknown>) => work.then(() => 'sent', (err) => `refused: ${(err as Error).message}`)

// ── The cards that waited ───────────────────────────────────────────────────

test('control: the holder sends a card that waited outside the owner\'s turn', async (t) => {
  const a = copyA(t)
  a.host.submit(a.host.card(ownerFrame('Good morning')))
  const card = outcome(a.emailCard())
  await a.pass(0)
  assert.deepEqual(a.sent, [], 'it waits while the owner\'s turn runs')
  await a.pass(5 * 60_000 + 1)
  assert.equal(await card, 'sent')
  assert.equal(a.sent.length, 1)
  assert.match(a.sent[0]!, /Outside content/)
})

const holds: Record<string, (a: Copy) => { hold(): void; release(): Promise<void> }> = {
  'the owner\'s quiet turn': (a) => ({
    hold: () => a.host.submit(a.host.card(ownerFrame('Good morning'))),
    release: () => a.pass(5 * 60_000 + 1),
  }),
  'a granted scheduled run': (a) => ({
    hold: () => { assert.equal(a.scheduleGrantRuns.open(grantOf(a, 'live')), true) },
    release: async () => { a.scheduleGrantRuns.end('turn ended'); await a.pass(0) },
  }),
  'a model change being typed': (a) => ({
    hold: () => { a.control.busy = true },
    release: async () => { a.control.busy = false; for (const go of a.control.idle.splice(0)) go(); await a.pass(0) },
  }),
}

function grantOf(a: Copy, name: string) {
  return { taskId: 7, fireId: `fire-${name}`, actingUserId: OWNER, chatId: String(OWN_CHAT), expiresAtMs: a.now() + 20 * 60_000 }
}

for (const [name, make] of Object.entries(holds)) {
  test(`a stranger's card held by ${name} never leaves a copy that lost the lock meanwhile`, async (t) => {
    const a = copyA(t)
    const held = make(a)
    held.hold()
    const message = { chatId: String(EMAIL_CHAT), messageId: 71, payload: {}, fromHuman: false } as Record<string, unknown>
    const card = outcome(a.emailCard({ message }))
    await a.pass(0)
    assert.deepEqual(a.sent, [], 'it waits')
    a.rivalTakesTheLock()
    await held.release()
    assert.deepEqual(a.sent, [], 'the claude never gets it from A')
    assert.match(await card, /^refused: .*holds this agent's connection/, 'its lane is told, so it can leave the message to the holder')
    assert.equal(message.unsent, true)
    assert.equal(message.refused, true, 'and no reply reminder runs for it here')
    assert.equal(a.scope.lockHeld, false, 'A stood down at once, not at its next refresh')
    assert.equal(a.scope.channelArmed, false)
    assert.equal(a.isA(a.lockPid()), false, 'and left the lock to B')
  })
}

test('a card is refused at once by a copy that lost the lock and has not looked since', async (t) => {
  const a = copyA(t)
  a.rivalTakesTheLock()
  assert.match(await outcome(a.emailCard()), /^refused/)
  assert.deepEqual(a.sent, [])
})

test('a granted wake refused for the lost lock opens no run here, so the server is not told that the holder\'s run ended', async (t) => {
  const a = copyA(t)
  a.rivalTakesTheLock()
  const wake = a.server.channelNotify(() => ({ content: 'Check the deploy', meta: {} }), { scheduleGrant: grantOf(a, 'wake') })
  assert.match(await outcome(wake), /^refused/)
  assert.deepEqual(a.sent, [])
  assert.deepEqual(a.grantsEnded, [], 'the grant is the holder\'s to use')
})

test('the daemon\'s own words to its own session need no lock', async (t) => {
  const a = copyA(t)
  a.scope.lockHeld = false
  assert.equal(await outcome(a.server.channelNotify(() => ({ content: 'HOAI refuses this agent\'s key', meta: {} }), { toOwnSession: true })), 'sent')
  assert.equal(a.sent.length, 1)
})

test('only cards in the daemon\'s own words are marked for its own session', () => {
  const marked = find((n) => ts.isCallExpression(n) && text(n.expression) === 'channelNotify' && n.arguments.length > 1 && text(n.arguments[1]!).includes('toOwnSession')) as ts.CallExpression[]
  // By the words each one builds: the refused key, a card its own ask got back, its own name (at boot and after a
  // rename), and the question whether the session hears the channel.
  assert.deepEqual(marked.map((call) => `${text(call.arguments[0]!)} ${text(call.arguments[1]!)}`.replace(/\s+/g, ' ')).sort(), [
    '() => ({ content: event.content, meta: event.meta }) { toOwnSession: opts.toAsker }',
    '() => ({ content: notice.content, meta: notice.meta }) { toOwnSession: true }',
    '() => ({ content: notice.content, meta: notice.meta }) { toOwnSession: true }',
    '() => ({ content: notice.content, meta: notice.meta }) { toOwnSession: true }',
    '() => ({ content: probe.content, meta: probe.meta }) { toOwnSession: true }',
  ])
})

// ── The private tools and the browser context ───────────────────────────────

test('a copy that lost the lock answers no private tool from its old account of the owner\'s turn', async (t) => {
  const a = copyA(t)
  a.host.submit(a.host.card(ownerFrame('Good morning')))
  for (const name of ['email_send', 'vault_list', 'boards_update', 'schedule']) assert.equal(await a.tool(name), 'admitted', `control: the holder admits ${name}`)
  a.rivalTakesTheLock()
  for (const name of ['email_send', 'vault_list', 'boards_update', 'schedule']) assert.match(await a.tool(name), NOT_HOLDING, name)
  assert.equal(a.scope.lockHeld, false)
})

test('a copy that lost the lock never writes its browser context over the holder\'s', (t) => {
  const a = copyA(t)
  a.host.submit(a.host.card(ownerFrame('Good morning')))
  const first = a.host.holder()
  a.rivalTakesTheLock()
  a.host.promote(a.host.rival())
  a.host.card({ ...ownerFrame('Outside content'), senderType: 'external_email', userId: 'external_email', sender: undefined })
  a.host.tick()
  const held = readFileSync(privateTurn.privateContextPath(a.host.root, AGENT), 'utf8')
  assert.equal(a.life, first)
  a.server.publishBrowserPrivateTurn()
  assert.equal(readFileSync(privateTurn.privateContextPath(a.host.root, AGENT), 'utf8'), held)
})

test('control: the holder writes its browser context', (t) => {
  const a = copyA(t)
  const path = privateTurn.privateContextPath(a.host.root, AGENT)
  a.host.submit(a.host.card(ownerFrame('Good morning')))
  const before = readFileSync(path, 'utf8')
  a.scope.agentClaudePid = () => process.pid + 1
  a.server.publishBrowserPrivateTurn()
  assert.notEqual(readFileSync(path, 'utf8'), before)
})

// ── The rival that ended first ──────────────────────────────────────────────

test('a lock file that is gone is taken as a new spell: the doubt about what a rival gave the claude starts again', (t) => {
  const a = copyA(t)
  a.rivalTakesTheLock()
  a.rivalEnds()
  assert.equal(a.lockPid(), null)
  a.server.heartbeatPairingLock(a.now())
  assert.equal(a.isA(a.lockPid()), true, 'A holds it again')
  assert.equal(a.scope.lockHeld, true)
  assert.equal(a.lockGained.mock.callCount(), 1)
  a.scope.lastDeliveryHeartbeatAt = null
  a.server.heartbeatPairingLock(a.now())
  assert.equal(a.lockGained.mock.callCount(), 1, 'an ordinary refresh is no new spell')
})

test('a private tool asked before the next refresh starts that new spell itself', async (t) => {
  const a = copyA(t)
  a.host.submit(a.host.card(ownerFrame('Good morning')))
  a.rivalTakesTheLock()
  a.rivalEnds()
  await a.tool('email_send')
  assert.equal(a.lockGained.mock.callCount(), 1)
  assert.equal(a.isA(a.lockPid()), true)
})

test('both ends of an arm read a gone lock file the same way', () => {
  const arm = one(varNamed('armDelivery'), 'armDelivery')
  const gates = find((n) => ts.isVariableDeclaration(n) && text(n.name) === 'gateRefresh', arm)
  assert.equal(gates.length, 2)
  for (const gate of gates) {
    const block = gate.parent.parent.parent as ts.Block
    const at = block.statements.indexOf(gate.parent.parent as ts.Statement)
    const armed = block.statements.findIndex((s, i) => i > at && text(s) === 'channelArmed = true')
    assert.ok(armed > at)
    assert.ok(block.statements.slice(at, armed).some((s) => text(s) === 'if (gateRefresh.recreated) privateLockGained()'))
  }
})

// ── The socket ──────────────────────────────────────────────────────────────

test('a socket frame that reaches a copy that lost the lock is left to the holder, before anything is claimed', (t) => {
  const a = copyA(t)
  const handled: unknown[] = []
  const frame = a.server.whenArmed('inbound_message', (payload) => void handled.push(payload))
  frame('first')
  a.rivalTakesTheLock()
  frame('second')
  assert.deepEqual(handled, ['first'])
  assert.equal(a.scope.channelArmed, false)
})
