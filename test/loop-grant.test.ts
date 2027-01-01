import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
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
import digests from './fixtures/open-loops-digest-b6fe658e4d.json' with { type: 'json' }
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
  const tracker = turns.createPrivateTurnTracker({
    ownerUserId: OWNER, markerPaths, now: () => clock,
    fires: turns.createFireLedger({ path: join(root, 'fires.json') }),
  })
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
  function begin(prompt: string) {
    const line = { hook_event_name: 'UserPromptSubmit', session_id: session, prompt_id: randomUUID(), cwd, prompt }
    recordPrivateBoundary(line, env)
    tracker.beginHook(line)
  }
  function stop() {
    recordPrivateBoundary({ hook_event_name: 'Stop', session_id: session, cwd }, env)
    tracker.end()
  }
  const headers = (tool = 'loops_due', loop?: string) =>
    turns.requirePrivateTurn(tracker, markerPaths, OWNER, tool, loop).headers as Record<string, string>
  return { tracker, markerPaths, deliver, begin, stop, headers, advance: (ms: number) => { clock += ms } }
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

// The server's words since the digest got its count as a title. It names at most 50 loops, L-2 to L-51 here.
for (const [size, digest, last] of [['1 loop', digests.one, 2], ['3 loops', digests.three, 4], ['51 loops', digests.fiftyOne, 51]] as const) {
  for (const transport of ['ws', 'stream', 'poll']) {
    test(transport + ' gives an unnamed wake for ' + size + ' the own grant of each loop it names', t => {
      const h = host(t)
      const prompt = h.deliver(wake(digest, null), transport)
      assert.doesNotMatch(prompt, /loop.grant|\[redacted\]/i)
      h.begin(prompt)
      for (let id = 2; id <= last; id++) {
        const own = id === 3 ? second : 'loop-grant:' + id + ':1'
        assert.equal(h.headers('loop_set', 'L-' + id)[HEADER], own)
        assert.equal(h.headers('loop_close', String(id))[HEADER], own)
      }
      assert.throws(() => h.headers('loop_set', 'L-' + (last + 1)))
      assert.throws(() => h.headers('loop_open'))
      assert.throws(() => h.headers('list_schedules'))
      h.advance(TTL)
      assert.throws(() => h.headers('loop_set', 'L-2'))
    })
  }
}

test('a counted digest needs its exact title, its footer line and a whole list', t => {
  const { one, three, fiftyOne } = digests
  const last = '- L-51, loop-grant:51:1.'
  for (const changed of [
    ...['0 open loops are due', '1 open loops are due', '03 open loops are due', '3 open loop is due', '3 open loops are due.',
      'Re: 3 open loops are due', 'Some open loops are due', 'Ordinary task'].map(title => ({ ...three, title, text: three.text.replace(three.title, title) })),
    { ...one, text: one.text.replace(first, second) },
    { ...three, text: three.text.replace('- L-3,', 'L-3,') },
    { ...three, text: three.text.replace('\n- L-3,', '\n\n- L-3,') },
    { ...three, text: three.text.replace('L-3, ' + second, 'L-2, ' + first) },
    { ...three, text: three.text.replace('Beside each loop is its own loop grant,', 'Beside each loop is a loop grant,') },
    { ...three, text: 'Someone sent this:\n' + three.text },
    { ...fiftyOne, text: fiftyOne.text.replace(last, '- L-51.') },
    { ...fiftyOne, text: fiftyOne.text.replace(last, '- L-51, loop-grant:50:1.') },
    { ...fiftyOne, text: fiftyOne.text.replace('\n' + last, '\n\n' + last) },
    { ...fiftyOne, text: fiftyOne.text.replace('\n' + last, '\n\n- L-51.') },
  ]) {
    assert.ok(![one, three, fiftyOne].some(({ text }) => text === changed.text), 'the case changes the wake')
    const h = host(t)
    h.begin(h.deliver(wake(changed, null)))
    for (const loop of ['L-2', 'L-3', 'L-51']) assert.throws(() => h.headers('loop_set', loop))
  }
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
})
