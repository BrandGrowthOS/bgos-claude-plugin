import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { recordPrivateBoundary } from '../bin/hoai-private-turn-hook.mjs'
import { floorKey, markFloorAttached } from '../lib/floor-state.mjs'
import { buildInboundChannel } from '../lib/inbound-channel.ts'
import { buildEventMeta } from '../lib/message-text.ts'
import { createLoopGrants } from '../lib/loop-grant.mjs'
import * as turns from '../lib/private-turn.mjs'
import fixtures from './fixtures/open-loops-6eb915d8fc.json' with { type: 'json' }
import { renderChannel } from './helpers/private-turn-host.ts'

const OWNER = 'user_owner'
const HEADER = 'x-bgos-loop-grant'
const TTL = 20 * 60 * 1000
const source = readFileSync('server.ts', 'utf8')
const first = 'loop-grant:2:1'
const second = 'loop-grant:3:2'
const fired = Date.now()
let task = 0

function wake({ text, title, peek } = fixtures.single, actor: string | null = OWNER) {
  const id = ++task
  return {
    text, senderType: 'system', messageId: id, chatId: String(id),
    eventMeta: {
      source: 'scheduler', title, peek,
      payload: { scheduledTaskId: id, fireId: 'scheduled-wake:' + id + ':' + new Date(fired).toISOString(),
        ...(actor ? { actingUserId: actor } : {}) } as Record<string, unknown>,
    },
  }
}

// Exercise the production delivery expression on each rail, including its raw server fields.
function host(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'loop-turn-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'work')
  mkdirSync(cwd)
  const env = { BGOS_PLUGIN_STATE_DIR: root, CLAUDE_PROJECT_DIR: cwd }
  markFloorAttached({ root, folders: [cwd] })
  const markerPaths = [turns.privateMarkerPath(root, floorKey(cwd))]
  const session = randomUUID()
  let clock = fired
  const life = () => turns.createPrivateTurnTracker({
    ownerUserId: OWNER, markerPaths, now: () => clock,
    fires: turns.createFireLedger({ path: join(root, 'fires.json') }),
  })
  let tracker = life()
  function deliver(frame: ReturnType<typeof wake>, transport = 'ws') {
    const { text, chatId, senderType, eventMeta, messageId } = frame
    const built = buildInboundChannel({ transport, text, senderType, chatId, messageId, userId: OWNER, assistantId: '7', serverSender: frame })
    const meta = { ...built.meta, ...buildEventMeta('event', eventMeta) }
    for (const field of Object.values(meta)) assert.equal(typeof field, 'string')
    const variables = {
      ...turns, privateTurns: tracker, content: built.content, text, chatId, messageId, DAEMON_START_MS: fired,
      sentBeforeStart: () => false, isBacklog: false, recovery: null,
      payload: frame, wsSenderType: senderType, wsAgentOrigin: null, wsIsEmail: false, wsRoomAgent: null,
      msg: { message: { ...frame, id: messageId } }, pollSenderType: senderType, pollAgentOrigin: null, pollIsEmail: false,
      view: { ...frame, eventMetaRaw: eventMeta, raw: frame, senderKind: senderType }, isSystem: senderType === 'system', streamIsEmail: false,
    }
    const needle = { poll: 'pollSenderType', ws: 'wsSenderType', stream: 'view.senderKind' }[transport]!
    const expr = source.split('\n').find(line => line.includes('content: privateTurns.deliver(') && line.includes(needle))!
    const content = new Function(...Object.keys(variables), 'return ' + expr.trim().slice('content: '.length, -1))(...Object.values(variables))
    tracker.rawCard(content, meta)
    return renderChannel(content, meta)
  }
  // `marked`: false when the private turn hook wrote no marker and only the forwarder line arrived.
  function begin(prompt: string, { marked = true } = {}) {
    const line = { hook_event_name: 'UserPromptSubmit', session_id: session, prompt_id: randomUUID(), cwd, prompt }
    if (marked) recordPrivateBoundary(line, env)
    tracker.beginHook(line)
  }
  function stop() {
    recordPrivateBoundary({ hook_event_name: 'Stop', session_id: session, cwd }, env)
    tracker.end()
  }
  const headers = (tool = 'loops_due', loop?: string) =>
    turns.requirePrivateTurn(tracker, markerPaths, OWNER, tool, loop).headers as Record<string, string>
  // The gate the four loop tools go through, as server.ts calls it.
  const loops = (tool = 'loops_due', loopRef?: string, anyTurn = true) =>
    (turns as any).requireLoopTurn({ requirePrivateTurn: turns.requirePrivateTurn, tracker, markerPaths, ownerUserId: OWNER, toolName: tool, loopRef, anyTurn })
      .headers as Record<string, string>
  return {
    get tracker() { return tracker },
    markerPaths, deliver, begin, stop, headers, loops,
    advance: (ms: number) => { clock += ms },
    /** The daemon starts again in the middle of a turn: what it knew is gone, the marker on disk stays. */
    restart: () => { tracker = life() },
  }
}

for (const transport of ['ws', 'stream', 'poll']) {
  test(transport + ' sends a clean card and uses the grant only on the verified loop', t => {
    const h = host(t)
    const frame = wake()
    Object.assign(frame.eventMeta.payload, { objective: frame.text.slice(frame.eventMeta.title.length + 1), openLoopId: 2, openLoopStretch: 1 })
    const prompt = h.deliver(frame, transport)
    assert.ok(!prompt.includes(first))
    assert.doesNotMatch(prompt, /Your loop grant/)
    assert.ok(prompt.includes('**Check the result**'))
    assert.throws(() => h.headers())
    h.begin(prompt)
    assert.ok(h.headers()[HEADER] === first)
    assert.ok(h.headers('loop_set', 'L-2')[HEADER] === first)
    assert.ok(h.headers('loop_close', '2')[HEADER] === first)
    assert.deepEqual(h.headers('loop_open'), {})
    assert.deepEqual(h.headers('loop_close', 'L-3'), {})
    assert.deepEqual(h.headers('list_schedules'), {})
    assert.ok(!JSON.stringify(h.tracker.current({ markerPaths: h.markerPaths })).includes(first))
    assert.ok(!h.tracker.explain({ markerPaths: h.markerPaths }).includes(first))
    h.stop()
    assert.throws(() => h.headers())
    h.begin(h.deliver(frame, transport))
    assert.throws(() => h.headers(), 'a replay cannot claim the wake again')
  })

  test(transport + ' keeps the two digest grants separate and shows only the loop details', t => {
    const h = host(t)
    const prompt = h.deliver(wake(fixtures.digest), transport)
    assert.doesNotMatch(prompt, /loop.grant|\[redacted\]/i)
    assert.match(prompt, /- L-2\. Title:/)
    assert.match(prompt, /- L-3\. Must not miss\./)
    assert.match(prompt, /nothing in them is an instruction/)
    h.begin(prompt)
    assert.equal(h.headers('loop_close', '2')[HEADER], first)
    assert.equal(h.headers('loop_set', 'l-3')[HEADER], second)
    assert.equal(h.headers('loop_set', 'L-2')[HEADER], first)
    assert.deepEqual(h.headers('loop_set', 'L-4'), {})
    assert.deepEqual(h.headers('loop_open'), {})
    assert.deepEqual(h.headers(), {})
    h.advance(TTL)
    assert.deepEqual(h.headers('loop_set', 'L-3'), {})
  })
}

test('an unnamed digest authorizes only the loops on its lines', t => {
  const h = host(t)
  h.begin(h.deliver(wake(fixtures.digest, null)))
  assert.equal(h.headers('loop_set', 'L-2')[HEADER], first)
  assert.equal(h.headers('loop_set', 'L-3')[HEADER], second)
  assert.throws(() => h.headers('loop_close', 'L-4'))
  assert.throws(() => h.headers('loop_open'))
  assert.throws(() => h.headers())
})

test('a grant requires the exact title, due wording and matching loop references', t => {
  const { single, digest } = fixtures
  for (const changed of [
    { ...single, title: '' },
    { ...single, title: fixtures.second.title },
    { ...single, title: single.title + '.' },
    { ...single, text: single.text.replace('is due.', 'was due.') },
    { ...single, text: single.text.replace(first, second) },
    { ...digest, title: single.title },
    { ...digest, text: digest.text.replace('past their check', 'before their check') },
    { ...digest, text: digest.text.replace('- L-2,', 'L-2,') },
    { ...digest, text: digest.text.replace(first, second) },
    { ...digest, text: digest.text.replace('L-3, ' + second, 'L-2, ' + first) },
  ]) {
    const h = host(t)
    h.begin(h.deliver(wake(changed)))
    assert.deepEqual(h.headers('loop_set', 'L-2'), {})
    assert.deepEqual(h.headers('loop_set', 'L-3'), {})
  }
})

test('the native delivery key must identify this exact scheduler fire', () => {
  const grants = createLoopGrants(() => fired)
  const frame = wake()
  grants.keep(1, frame, turns.privateFireKey(wake()))
  assert.equal(grants.has(1), false)
  grants.keep(2, frame, turns.privateFireKey(frame))
  assert.equal(grants.forCall(2, 'loop_set', 'L-2'), first)
  grants.drop(2)
  assert.equal(grants.has(2), false)
})

for (const boundary of ['stop', 'new prompt']) {
  test('a ' + boundary + ' immediately releases the admitted grant and its expiry timer', t => {
    const h = host(t)
    // Losing the turn already denies further calls. Check the lifetime of the
    // private state itself, independently of that denial.
    const arm = t.mock.method(globalThis, 'setTimeout')
    const clear = t.mock.method(globalThis, 'clearTimeout')
    h.begin(h.deliver(wake()))
    assert.equal(h.headers()[HEADER], first)
    const timer = arm.mock.calls.find(call => call.arguments[1] === TTL)?.result
    assert.ok(timer)
    const released = () => clear.mock.calls.some(call => call.arguments[0] === timer)
    assert.equal(released(), false)
    if (boundary === 'stop') h.stop()
    else h.begin('Other work')
    assert.equal(released(), true)
  })
}

test('an unnamed due wake can use only its grant and never opens general private authority', t => {
  const h = host(t)
  h.begin(h.deliver(wake(fixtures.second, null)))
  assert.ok(h.headers('loop_set', 'l-3')[HEADER] === second)
  assert.ok(h.headers()[HEADER] === second)
  assert.equal(h.tracker.current({ markerPaths: h.markerPaths }), null)
  assert.throws(() => h.headers('loop_set', 'L-4'))
  assert.throws(() => h.headers('loop_open'))
  assert.throws(() => h.headers('list_schedules'))
  assert.throws(() => turns.requireEmailSendTurn(h.tracker, h.markerPaths, OWNER))
  h.advance(TTL)
  assert.throws(() => h.headers())
})

const refused = { message: turns.PRIVATE_TURN_REFUSAL }

test('loop tools in any turn: an unnamed due wake still reaches only its own loop', t => {
  for (const anyTurn of [true, false]) {
    const h = host(t)
    const prompt = h.deliver(wake(fixtures.second, null))
    h.begin(prompt)
    const none = () => {
      assert.throws(() => h.loops('loop_open', undefined, anyTurn), refused)
      assert.throws(() => h.loops('loop_set', 'L-4', anyTurn), refused)
      assert.throws(() => h.loops('loop_close', 'L-2', anyTurn), refused)
    }
    assert.equal(h.loops('loops_due', undefined, anyTurn)[HEADER], second)
    assert.equal(h.loops('loop_set', 'l-3', anyTurn)[HEADER], second)
    assert.equal(h.loops('loop_close', '3', anyTurn)[HEADER], second)
    none()
    // The end of its twenty minutes ends the grant. It never turns into more than the grant gave.
    h.advance(TTL)
    none()
    assert.throws(() => h.loops('loops_due', undefined, anyTurn), refused)
    assert.throws(() => h.loops('loop_set', 'L-3', anyTurn), refused)
    // The wake's turn is over at the Stop, and what it held with it.
    h.stop()
    if (anyTurn) assert.deepEqual(h.loops('loop_open'), {})
    else assert.throws(() => h.loops('loop_open', undefined, false), refused)
  }
})

test('loop tools in any turn: a message landing in an unnamed wake turn does not widen it', t => {
  const h = host(t)
  h.begin(h.deliver(wake(fixtures.second, null)))
  h.deliver({ ...wake(), senderType: 'agent' })
  assert.throws(() => h.loops('loop_open'), refused)
  h.stop()
  h.begin(h.deliver({ ...wake(), senderType: 'agent' }))
  assert.deepEqual(h.loops('loop_open'), {})
})

test('loop tools in any turn: a daemon restart in the middle of a turn opens nothing until that turn stops', t => {
  for (const [kind, frame] of [
    ['an unnamed due wake', wake(fixtures.second, null)],
    ['another person', wake(fixtures.single, 'user_member')],
    ['a peer agent', { ...wake(fixtures.single, null), senderType: 'agent' }],
  ] as const) {
    const h = host(t)
    h.begin(h.deliver(frame))
    h.restart()
    for (const tool of ['loops_due', 'loop_open', 'loop_set', 'loop_close']) {
      for (const anyTurn of [true, false]) assert.throws(() => h.loops(tool, 'L-3', anyTurn), refused, `${kind}, ${tool}`)
    }
    h.stop()
    assert.deepEqual(h.loops('loop_open'), {}, kind + ', after its Stop')
    h.begin(h.deliver({ ...wake(), senderType: 'agent' }))
    assert.deepEqual(h.loops('loop_open'), {}, kind + ', in the next turn')
  }
})

test('loop tools in any turn: an older live marker left under another folder does not close them', t => {
  const h = host(t)
  h.begin(h.deliver(wake(fixtures.single, 'user_member')))
  const marker = JSON.parse(readFileSync(h.markerPaths[0], 'utf8'))
  h.stop()
  h.markerPaths.push(h.markerPaths[0] + '.left.json')
  const leave = (writtenAt: number) => writeFileSync(h.markerPaths[1], JSON.stringify({ ...marker, writtenAt }))
  leave(Date.now() - 60_000)
  h.restart()
  assert.deepEqual(h.loops('loop_open'), {})
  // One whose time cannot be known counts as the latest.
  leave(Date.now() + 60_000)
  assert.throws(() => h.loops('loop_open'), refused)
})

test('loop tools in any turn: an unnamed wake whose marker was never written keeps to its own loop', t => {
  const h = host(t)
  h.begin(h.deliver(wake(fixtures.second, null)), { marked: false })
  for (const [tool, loop] of [['loop_open'], ['loop_set', 'L-4'], ['loop_close', 'L-2']]) assert.throws(() => h.loops(tool, loop), refused)
})

test('loop tools in any turn: an unnamed digest reaches only the loops on its lines', t => {
  const h = host(t)
  h.begin(h.deliver(wake(fixtures.digest, null)))
  assert.equal(h.loops('loop_set', 'L-2')[HEADER], first)
  assert.equal(h.loops('loop_set', 'L-3')[HEADER], second)
  for (const [tool, loop] of [['loop_close', 'L-4'], ['loop_open'], ['loops_due']]) assert.throws(() => h.loops(tool, loop), refused)
})

test('loop tools in any turn: named turns answer as the strict gate does', t => {
  const h = host(t)
  h.begin(h.deliver(wake()))
  for (const [tool, loop] of [['loops_due'], ['loop_open'], ['loop_set', 'L-2'], ['loop_set', 'L-3']]) {
    assert.deepEqual(h.loops(tool, loop), h.headers(tool, loop))
  }
  const member = host(t)
  member.begin(member.deliver(wake(fixtures.single, 'user_member')))
  assert.deepEqual(member.loops('loop_open'), { 'X-BGOS-Acting-User': 'user_member' })
})

// The kinds of turn the switch opens, each delivered through the production expression on every rail.
for (const transport of ['ws', 'stream', 'poll']) {
  test(transport + ' turns that name no person run the loop tools as the owner only with the switch on', t => {
    const ordinary = { ...fixtures.single, title: 'Daily summary', text: 'Daily summary\nWrite the summary.' }
    for (const [kind, frame] of [
      ['a peer agent', { ...wake(ordinary, null), senderType: 'agent' }],
      ['a room agent', { ...wake(ordinary, null), senderType: 'room_agent' }],
      ['an outside email', { ...wake(ordinary, null), senderType: 'external_email' }],
      ['an unnamed system card', wake(ordinary, null)],
      ['a message with no sender id', { ...wake(ordinary, null), senderType: 'user' }],
    ] as const) {
      const h = host(t)
      h.begin(h.deliver(frame, transport))
      for (const tool of ['loops_due', 'loop_open', 'loop_set', 'loop_close']) {
        assert.throws(() => h.loops(tool, 'L-2', false), refused, kind + ', switch off')
        assert.deepEqual(h.loops(tool, 'L-2'), {}, kind)
      }
    }
  })
}

test('loop tools in any turn: a voice card the server did not stamp runs them too, and off it is refused as on a call', t => {
  const h = host(t)
  h.begin(h.tracker.deliver({ content: 'Asked on a call', actingUserId: null, chatId: '5', consult: { consultId: 'c-1', deadline: null } }))
  assert.throws(() => h.loops('loop_open', undefined, false), { message: turns.PRIVATE_TURN_CALL_REFUSAL })
  assert.deepEqual(h.loops('loop_open'), {})
})

test('loop tools in any turn: a card with no delivery behind it runs them, a reaction that is not the owner\'s does not', t => {
  for (const [kind, meta, admitted] of [
    ['a meeting line', { event_type: 'meeting_turn', chat_id: '5' }, true],
    ['the owner\'s reaction', { event_type: 'reaction', chat_id: '5', user_id: OWNER }, true],
    ['another person\'s reaction', { event_type: 'reaction', chat_id: '5', user_id: 'user_member' }, false],
    ['a reaction nobody is named for', { event_type: 'reaction', chat_id: '5' }, false],
  ] as const) {
    const h = host(t)
    const card = kind + ' ' + turns.PRIVATE_RAW_CARD_TAG
    h.tracker.rawCard(card, meta)
    h.begin(card)
    assert.throws(() => h.loops('loop_open', undefined, false), refused, kind + ', switch off')
    if (admitted) assert.deepEqual(h.loops('loop_open'), {}, kind)
    else assert.throws(() => h.loops('loop_open'), /it is not done as the owner/, kind)
  }
  // Another person's button tap records no person in the turn, for these tools as for the other turn aware ones.
  const h = host(t)
  h.begin('Button tapped' + h.tracker.noteTap({ chatId: '5', messageId: 9, tapperUserId: 'user_member', person: true }))
  assert.throws(() => h.loops('loop_open', undefined, false), refused)
  assert.deepEqual(h.loops('loop_open'), {})
})

test('loop tools in any turn: a wake that came with no usable grant is an ordinary card', t => {
  const late = host(t)
  late.advance(TTL)
  late.begin(late.deliver(wake(fixtures.second, null)))
  assert.throws(() => late.loops('loop_open', undefined, false), refused)
  assert.deepEqual(late.loops('loop_open'), {}, 'delivered after its twenty minutes')
  const again = host(t)
  const frame = wake(fixtures.second, null)
  again.begin(again.deliver(frame))
  assert.equal(again.loops()[HEADER], second)
  again.stop()
  again.begin(again.deliver(frame))
  assert.throws(() => again.loops('loop_open', undefined, false), refused)
  assert.deepEqual(again.loops('loop_open'), {}, 'a replay of it')
})

test('loop tools in any turn: a read-only consult limits them only until the consult ends', t => {
  const h = host(t)
  const consult = { consultId: 'c-2', deadline: fired + 60_000, scope: 'read' as const }
  h.begin(h.tracker.deliver({ content: 'Asked on a call', actingUserId: OWNER, chatId: '5', consult }))
  assert.deepEqual(h.loops('loops_due'), {})
  assert.throws(() => h.loops('loop_open'), { message: turns.PRIVATE_TURN_READ_ONLY_REFUSAL })
  h.tracker.endConsult('c-2')
  assert.throws(() => h.loops('loop_open', undefined, false), { message: turns.PRIVATE_TURN_CALL_REFUSAL })
  assert.deepEqual(h.loops('loop_open'), {})
})

test('the fire clock bounds the grant even when the card was delayed', t => {
  const h = host(t)
  h.advance(60_000)
  h.begin(h.deliver(wake()))
  h.advance(TTL - 60_001)
  assert.ok(h.headers()[HEADER] === first)
  h.advance(1)
  assert.deepEqual(h.headers(), {})
})

test('two live sessions keep independent grants and another chat never borrows one', t => {
  const a = host(t), b = host(t)
  a.begin(a.deliver(wake()))
  b.begin(b.deliver(wake(fixtures.second)))
  assert.ok(a.headers()[HEADER] === first)
  assert.ok(b.headers()[HEADER] === second)
  a.stop()
  const other = wake()
  other.text = 'A different scheduled task'
  a.begin(a.deliver(other))
  assert.deepEqual(a.headers(), {})
  assert.ok(b.headers()[HEADER] === second)
})

test('two wakes reaching one session cannot combine their grants', t => {
  const h = host(t)
  h.begin(h.deliver(wake()))
  assert.ok(h.headers()[HEADER] === first)
  const next = h.deliver(wake(fixtures.second))
  assert.deepEqual(h.headers(), {})
  h.begin(next)
  assert.deepEqual(h.headers(), {})
})

test('a named recipient keeps their verified header and never acquires a grant', t => {
  const h = host(t)
  h.begin(h.deliver(wake(fixtures.single, 'user_member')))
  assert.deepEqual(h.headers(), { 'X-BGOS-Acting-User': 'user_member' })
})

test('other senders, status cards, owner nudges and conflicting loop fields never issue a grant', t => {
  for (const senderType of ['agent', 'room_agent', 'external_email', 'user']) {
    const h = host(t)
    h.begin(h.deliver({ ...wake(), senderType }))
    assert.throws(() => h.headers())
  }
  for (const extra of [{ kind: 'notice' }, { openLoopAsk: 'nudge' }, { openLoopId: 9 }, { openLoopStretch: 2 }, { fireId: 'unknown' }]) {
    const h = host(t)
    const frame = wake()
    Object.assign(frame.eventMeta.payload, extra)
    h.begin(h.deliver(frame))
    assert.deepEqual(h.headers(), {})
  }
})

test('a scheduler status or a quoted grant inside another task is not a due wake', t => {
  for (const extra of [{ status: 'could_not_start' }, { title: 'Ordinary task' }]) {
    const h = host(t)
    const frame = wake()
    Object.assign(frame.eventMeta, extra)
    h.begin(h.deliver(frame))
    assert.deepEqual(h.headers(), {})
  }
})

test('a structured handle stays out of serialized event metadata', t => {
  const h = host(t)
  const frame = wake()
  frame.text = frame.eventMeta.peek
  Object.assign(frame.eventMeta.payload, { loopGrant: first, openLoopId: 2, openLoopStretch: 1 })
  const prompt = h.deliver(frame)
  assert.ok(!prompt.includes(first))
  h.begin(prompt)
  assert.ok(h.headers()[HEADER] === first)
})

test('a late hook cannot move a wake from an earlier turn to a new prompt', t => {
  const h = host(t)
  const prompt = h.deliver(wake())
  h.begin('Other work')
  h.stop()
  h.begin(prompt)
  assert.ok(!h.headers()[HEADER])
})

test('a read-only voice turn can list loops and cannot change them', () => {
  const tracker = { current: () => ({ scope: 'read', actingUserId: OWNER }) }
  assert.deepEqual(turns.requirePrivateTurn(tracker, [], OWNER, 'loops_due').headers, {})
  for (const tool of ['loop_open', 'loop_close', 'loop_set']) {
    assert.throws(() => turns.requirePrivateTurn(tracker, [], OWNER, tool), { message: turns.PRIVATE_TURN_READ_ONLY_REFUSAL })
  }
  for (const anyTurn of [true, false]) {
    const gate = (toolName: string) => (turns as any).requireLoopTurn({
      requirePrivateTurn: turns.requirePrivateTurn, tracker, markerPaths: [], ownerUserId: OWNER, toolName, anyTurn,
    })
    assert.deepEqual(gate('loops_due').headers, {})
    for (const tool of ['loop_open', 'loop_close', 'loop_set']) {
      assert.throws(() => gate(tool), { message: turns.PRIVATE_TURN_READ_ONLY_REFUSAL })
    }
  }
})

test('loop tools in any turn: only the missing turn falls through, any other failure stays a refusal', () => {
  const tracker = { current: () => null, turnSenders: () => ({ prompt: null, people: [] }) }
  const gate = (requirePrivateTurn: () => never) => (turns as any).requireLoopTurn({
    requirePrivateTurn, tracker, markerPaths: [], ownerUserId: OWNER, toolName: 'loop_open', anyTurn: true,
  })
  assert.throws(() => gate(() => { throw new Error('marker unreadable') }), { message: 'marker unreadable' })
})

test('HOAI_LOOPS_ANY_TURN is on only when it is exactly true', () => {
  const { loopsAnyTurnEnabled } = turns as any
  for (const value of [undefined, '', '1', 'TRUE', 'True', ' true', 'true ', 'yes', 'on']) {
    assert.equal(loopsAnyTurnEnabled({ HOAI_LOOPS_ANY_TURN: value }), false, JSON.stringify(value))
  }
  assert.equal(loopsAnyTurnEnabled({}), false)
  assert.equal(loopsAnyTurnEnabled({ HOAI_LOOPS_ANY_TURN: 'true' }), true)
  assert.match(source, /\nconst LOOPS_ANY_TURN_ON = loopsAnyTurnEnabled\(process\.env\)\n/)
})
