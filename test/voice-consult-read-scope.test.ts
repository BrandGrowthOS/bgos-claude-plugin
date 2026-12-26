/**
 * ON A CALL THE AGENT PLACED, THE OWNER'S OWN ASK RUNS READS ONLY (2026-12-14).
 *
 * A demo agent calls its visitor (add-call); the visitor asks for numbers on
 * the call; the agent's board read was refused, because the backend names
 * nobody on a call the agent placed (review round 2, N1). Data's ruling
 * reopens that for READS: the answer reaches only the signed in owner live
 * on that call. The backend stamps such a consult under its own source,
 * `voice_consult_read`, with `scope: 'read'` (BGOS backend/src/voice/
 * voice-consult-actor.ts), so a plugin that predates it refuses it as before.
 * Here: the stamp is read as read-only; a read passes; a write, a send, an
 * approval and the browser stay refused; a stamp for anyone else is nobody.
 *
 * Run: npx tsx --test test/voice-consult-read-scope.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  PRIVATE_TURN_READ_ONLY_REFUSAL,
  assertTurnScope,
  createPrivateTurnTracker,
  privateMarkerPath,
  publishPrivateContext,
  requireEmailSendTurn,
  requirePrivateTurn,
  turnAwarePrivateTurn,
  voiceConsultActor,
} from '../lib/private-turn.mjs'
import { floorKey, markFloorAttached } from '../lib/floor-state.mjs'
import { recordPrivateBoundary } from '../bin/hoai-private-turn-hook.mjs'
import { VoiceRpcHandler, normalizeVoiceRpc } from '../lib/voice-rpc.ts'
import type { VoiceRpcFrame } from '../lib/voice-rpc.ts'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { channelNotifyFor } from './helpers/channel-notify.ts'
import { createScheduleGrantRuns, requireBoardsTurn } from '../lib/schedule-grant-run.mjs'
import { voiceQuietCard } from '../lib/quiet-turn.mjs'

const OWNER = 'user_owner'
const T0 = Date.parse('2026-12-14T07:05:00.000Z')
const RPC = '7d2f0c1e-3c0e-4d5c-9a1b-2f0d8c7e6a55'

/** The frame as the backend sends it for a consult on a call the agent placed. */
function readStamped(over: { stamp?: Record<string, unknown>; meta?: Record<string, unknown> } = {}): VoiceRpcFrame {
  return {
    rpcId: RPC,
    op: 'consult',
    assistantId: '1299',
    agentRoute: '',
    chatId: '24785',
    payload: {
      callId: 'tool-1',
      name: 'agent_consult',
      args: { question: 'How did the holiday food drive do this week?' },
      voiceSessionId: '901',
      eventMeta: {
        source: 'voice_consult_read',
        payload: {
          actingUserId: OWNER,
          consultId: RPC,
          assistantId: '1299',
          voiceSessionId: '901',
          outboundCallId: 'call-9',
          ownerWords: 'Hi Ginger, how did the holiday food drive do this week?',
          scope: 'read',
          expiresAt: new Date(T0 + 45_000).toISOString(),
          ...over.stamp,
        },
        ...over.meta,
      },
    },
  }
}

const actorOf = (frame: VoiceRpcFrame, ownerUserId = OWNER) =>
  voiceConsultActor({ frame, assistantId: '1299', ownerUserId, now: T0 })

function fixture(t: any) {
  const root = mkdtempSync(join(tmpdir(), 'hoai-consult-read-'))
  t.after(() => { assert.ok(resolve(root).startsWith(resolve(tmpdir()))); rmSync(root, { recursive: true, force: true }) })
  const cwd = join(root, 'agent')
  mkdirSync(cwd)
  const env = { ...process.env, BGOS_PLUGIN_STATE_DIR: root, CLAUDE_PROJECT_DIR: cwd }
  markFloorAttached({ root, folders: [cwd] })
  const markerPaths = [privateMarkerPath(root, floorKey(cwd))]
  const tracker = createPrivateTurnTracker({ ownerUserId: OWNER, now: () => T0 })
  const submit = (prompt: string) => {
    recordPrivateBoundary({ hook_event_name: 'UserPromptSubmit', session_id: 'session-a', cwd, prompt }, env)
    tracker.begin({ prompt, sessionId: 'session-a' })
  }
  const consultCard = (frame: VoiceRpcFrame) => {
    const actor = actorOf(frame)
    return tracker.deliver({
      content: '[voice_consult] How did the holiday food drive do this week?',
      actingUserId: actor?.actingUserId ?? null,
      chatId: String(frame.chatId),
      consult: { consultId: frame.rpcId, deadline: actor?.deadline ?? null, scope: actor?.scope },
    })
  }
  return { root, markerPaths, tracker, submit, consultCard }
}

test('the read stamp names the owner for this consult, for reads only', () => {
  assert.deepEqual(actorOf(readStamped()), {
    actingUserId: OWNER,
    consultId: RPC,
    deadline: T0 + 45_000,
    ownerWords: 'Hi Ginger, how did the holiday food drive do this week?',
    scope: 'read',
  })
})

test('a read stamp for anyone but this owner, or that does not say read, names nobody', () => {
  assert.equal(actorOf(readStamped({ stamp: { actingUserId: 'user_someone_else' } })), null, 'another person')
  assert.equal(actorOf(readStamped(), 'user_other_owner'), null, 'not this agent\'s owner')
  assert.equal(actorOf(readStamped({ stamp: { scope: undefined } })), null, 'the read source without its scope')
  assert.equal(actorOf(readStamped({ stamp: { scope: 'write' } })), null, 'any other scope')
  // The full source carrying a scope is a stamp this plugin does not know: nobody, never a full turn.
  assert.equal(actorOf(readStamped({ meta: { source: 'voice_consult' } })), null, 'the full source with a scope')
})

test('a read on the call passes for the owner; a write, a send, an approval or a schedule stays refused', (t) => {
  const f = fixture(t)
  f.submit(f.consultCard(readStamped()))
  const turn = requirePrivateTurn(f.tracker, f.markerPaths, OWNER)
  assert.equal(turn.actingUserId, OWNER)
  assert.equal(turn.scope, 'read')
  for (const read of ['boards_list', 'boards_query', 'boards_describe', 'boards_get_row', 'boards_search', 'list_schedules', 'artifact_read', 'artifact_list'])
    assert.doesNotThrow(() => assertTurnScope(turn, read), read)
  for (const write of ['boards_update', 'boards_insert', 'boards_create', 'boards_grant', 'schedule', 'cancel_schedule', 'artifact_create', 'artifact_update', 'vault_items', 'vault_fill_prepare', 'vault_key_call', 'apps_run', 'send_to_peer', 'call_owner', 'create_mission', 'reply'])
    assert.throws(() => assertTurnScope(turn, write), (err: Error) => err.message === PRIVATE_TURN_READ_ONLY_REFUSAL, write)
  // The gates themselves, given the tool's name: a read passes, a write is refused, and the turn aware gate never
  // takes the refusal for "no turn" and falls back to the owner.
  assert.equal(requirePrivateTurn(f.tracker, f.markerPaths, OWNER, 'boards_query').scope, 'read')
  assert.throws(() => requirePrivateTurn(f.tracker, f.markerPaths, OWNER, 'boards_update'), (err: Error) => err.message === PRIVATE_TURN_READ_ONLY_REFUSAL)
  assert.throws(() => turnAwarePrivateTurn({ tracker: f.tracker, markerPaths: f.markerPaths, ownerUserId: OWNER, toolName: 'send_to_peer' }),
    (err: Error) => err.message === PRIVATE_TURN_READ_ONLY_REFUSAL)
  // Sending email is never a voice consult's: no reason to send rides it.
  assert.throws(() => requireEmailSendTurn(f.tracker, f.markerPaths, OWNER), /did not start/)
})

test('the browser context is not live for a read-only turn', (t) => {
  const f = fixture(t)
  f.submit(f.consultCard(readStamped()))
  const turn = requirePrivateTurn(f.tracker, f.markerPaths, OWNER)
  const context = publishPrivateContext({
    path: join(f.root, 'browser-turn.json'), secret: 'test-secret', assistantId: '1299',
    ownerUserId: OWNER, claudePid: 4242, turn, now: T0,
  })
  assert.equal(context.live, false)
  assert.equal(context.actingUserId, null)
})

test('a full turn keeps every tool, as before', () => {
  assert.doesNotThrow(() => assertTurnScope({ actingUserId: OWNER }, 'boards_update'))
  assert.doesNotThrow(() => assertTurnScope(null, 'schedule'))
})

// The whole path, nothing restated: the read stamped socket payload -> normalizeVoiceRpc -> VoiceRpcHandler.consult
// (its delivery actor) -> server.ts notify, executed (privateTurns.deliver) -> the private turn hook -> the tracker ->
// server.ts tool admission, executed, with the real gates. Dropping the scope at either hop turns this consult into a
// full private turn, and the write below is then admitted.
const serverSource = readFileSync('server.ts', 'utf8')
const notifyStart = serverSource.indexOf('  notify: (content, meta, consult, dispatch) =>')
const notifySource = serverSource.slice(notifyStart, serverSource.indexOf('  getIdentity: getVoiceIdentity,', notifyStart))
const admissionStart = serverSource.indexOf('  // Freeze private authority at request admission')
const admissionSource = serverSource.slice(admissionStart, serverSource.indexOf('  return trackMessageOperation(async () => {', admissionStart))
function execute(body: string, bindings: Record<string, unknown>) {
  const js = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
  return new Function(...Object.keys(bindings), js)(...Object.values(bindings))
}

test('a read stamped consult, through the real handler and the real server wiring, admits a read and refuses a write', async (t) => {
  assert.ok(notifyStart > 0 && admissionStart > 0, 'the server.ts sections this test executes are found')
  t.mock.timers.enable({ apis: ['Date'], now: T0 })
  const f = fixture(t)
  const cards: string[] = []
  const wiring = execute(`return ({ ${notifySource} })`, {
    get channelNotify(): ReturnType<typeof channelNotifyFor> { return channelNotifyFor(() => (this as unknown as { mcp: { notification: (n: unknown) => unknown } }).mcp) },
    mcp: { notification: async (n: { params: { content: string } }) => { cards.push(n.params.content) } },
    privateTurns: f.tracker, voiceQuietCard, USER_ID: OWNER,
  })
  const admit = (name: string) => execute(admissionSource + '\nreturn privateCall;', {
    req: { params: { name, arguments: {} } }, lockHeld: true, privateTurns: f.tracker, PRIVATE_MARKER_PATHS: f.markerPaths, USER_ID: OWNER,
    PRIVATE_HOOK: { registered: true }, PRIVATE_HOOK_MISSING_REFUSAL: 'hook missing', requirePrivateTurn, requireBoardsTurn,
    turnAwarePrivateTurn, scheduleGrantRuns: createScheduleGrantRuns(),
    log: () => {}, recordPeerRefusal: () => ({ line: '' }), pathDirname: () => f.root, CURSOR_FILE_PATH: join(f.root, 'cursor.json'), ASSISTANT_ID: '1299',
  })
  const handler = new VoiceRpcHandler({
    config: { openaiApiKey: '', model: '', voice: '', persona: '', assistantId: '1299', userId: OWNER },
    postAck: async () => {}, postResult: async () => {}, getIdentity: async () => null, log: () => {},
    notify: wiring.notify, onConsultEnded: wiring.onConsultEnded,
    timing: { consultTimeoutMs: 30_000 },
  })

  const done = handler.handle(normalizeVoiceRpc(JSON.parse(JSON.stringify(readStamped())))!)
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
  assert.equal(cards.length, 1)
  f.submit(cards[0]!)

  const read = await admit('boards_query')
  assert.notEqual(read?.isError, true, JSON.stringify(read))
  assert.equal(read.actingUserId, OWNER, 'the read runs as the owner on the call')
  const write = await admit('boards_update')
  assert.equal(write?.isError, true, 'a write on a read consult is refused')
  assert.equal(write.content[0].text, PRIVATE_TURN_READ_ONLY_REFUSAL)

  assert.equal(handler.resolveConsult(RPC, 'It raised 412 meals this week.'), 'resolved')
  await done
})
