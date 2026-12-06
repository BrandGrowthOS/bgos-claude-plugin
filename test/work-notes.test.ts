/**
 * The live work line, Claude Code side (statuscheck, KC 5 Dec 2026).
 *
 * KC: "Usually, the status is supposed to tell you what it's working on
 * instead of just waiting." The chat's working line takes its words from a
 * work note first (useAgentWorkingLine), then a running Step, then a generic
 * "I'm still on it". Hermes and Gobot post work notes for their agent from tool
 * activity; this daemon posted none, so a Claude Code agent's asked work read
 * as plain waiting. The server half (BGOS #4658, POST .../work-note) was built
 * for this plugin and never fed.
 *
 * What these tests pin:
 *   - the narrator: the same rules as Gobot's (gobot-channel-bgos
 *     src/work-notes.ts): about 8 s before the first note, the owner's level,
 *     its floor, Off sends nothing, the turn id on every note and the clear,
 *     no note after the answer;
 *   - the rail: ONLY ASKED WORK SPEAKS. A turn whose prompt carries a person's
 *     message this daemon delivered gets the line; a scheduler wake, a peer
 *     turn, an email, or a prompt the agent started itself gets nothing;
 *   - the wiring in server.ts: test/work-notes-wiring.test.ts.
 */
import { strict as assert } from 'node:assert'
import { test } from 'node:test'

import {
  WORK_NOTE_FIRST_NOTE_MS,
  WORK_NOTE_FLOOR_MS,
  WORK_NOTE_TURN_CAP,
  WORK_STEP_SENTENCE,
  WorkNoteNarrator,
  classifyWorkStep,
  type NarrationLevel,
  type WorkNoteAnswer,
  type WorkNotePost,
} from '../lib/work-notes.ts'
import { askedDelivery, createWorkNoteRail, workNoteToolArgs } from '../lib/work-note-rail.ts'
import { TURN_CHAT_STALE_MS, createTurnChatTracker, type TurnChatRecord } from '../lib/turn-chat.ts'

interface Sent extends WorkNotePost {
  at: number
}

/** A fake server answering like BGOS #4658. The level is known up front unless `learned` is false. */
function harness(level: NarrationLevel = 'quiet', learned = true) {
  let now = 1_000_000
  const sent: Sent[] = []
  const server = { level, refuse: 0 as number }
  const post = async (input: WorkNotePost): Promise<WorkNoteAnswer> => {
    sent.push({ ...input, at: now })
    if (server.refuse) {
      const err = new Error(`POST ${server.refuse}`) as Error & { status: number }
      err.status = server.refuse
      throw err
    }
    if (input.text === '') return { posted: false, reason: 'cleared', level: server.level }
    if (server.level === 'off') return { posted: false, reason: 'off', level: 'off' }
    return { posted: true, level: server.level }
  }
  const warnings: string[] = []
  // A fake timer: nothing fires until the test calls fire(), and then only what is due.
  const timers: { at: number; fn: () => void; live: boolean }[] = []
  const schedule = (fn: () => void, ms: number) => {
    const t = { at: now + ms, fn, live: true }
    timers.push(t)
    return () => {
      t.live = false
    }
  }
  const narrator = new WorkNoteNarrator(post, { now: () => now, warn: (m) => warnings.push(m), schedule })
  if (learned) narrator.setLevel(42, level)
  return {
    narrator,
    sent,
    server,
    warnings,
    now: () => now,
    notes: () => sent.filter((s) => s.text !== ''),
    clears: () => sent.filter((s) => s.text === ''),
    advance: (ms: number) => {
      now += ms
    },
    fire: async () => {
      for (const t of timers) {
        if (t.live && t.at <= now) {
          t.live = false
          t.fn()
        }
      }
      await narrator.settled()
    },
    liveTimers: () => timers.filter((t) => t.live).length,
  }
}

/** The harness clock's start: a delivery made the moment the test begins is fresh. */
const DELIVERED_AT = 1_000_000
const userDelivery = (chatId: string, messageId: number): TurnChatRecord => ({ chatId, messageId, at: DELIVERED_AT, kind: 'user' })

test('classifyWorkStep names Claude Code tools as real steps, never echoing them', () => {
  assert.equal(classifyWorkStep('Edit'), 'edit')
  assert.equal(classifyWorkStep('Write'), 'edit')
  assert.equal(classifyWorkStep('MultiEdit'), 'edit')
  assert.equal(classifyWorkStep('Read'), 'read')
  assert.equal(classifyWorkStep('Grep'), 'search')
  assert.equal(classifyWorkStep('Glob'), 'search')
  assert.equal(classifyWorkStep('WebFetch'), 'web')
  assert.equal(classifyWorkStep('WebSearch'), 'web')
  assert.equal(classifyWorkStep('TodoWrite'), 'plan')
  assert.equal(classifyWorkStep('Task'), 'delegate')
  assert.equal(classifyWorkStep('Agent'), 'delegate')
  assert.equal(classifyWorkStep('Bash', 'npm test'), 'test')
  assert.equal(classifyWorkStep('Bash', 'npx vitest run'), 'test')
  assert.equal(classifyWorkStep('Bash', 'npm ci'), 'install')
  assert.equal(classifyWorkStep('Bash', 'npm run build'), 'build')
  assert.equal(classifyWorkStep('Bash', 'psql -c "select 1"'), 'data')
  assert.equal(classifyWorkStep('Bash', 'ls -la'), 'run')
  assert.equal(classifyWorkStep('PowerShell', 'npm test'), 'test')
  // An MCP tool is named by its own name, the server's prefix taken off.
  assert.equal(classifyWorkStep('mcp__playwright__browser_click'), 'browser')
  // The daemon's own tools and anything it cannot name honestly are no step.
  assert.equal(classifyWorkStep('mcp__plugin_bgos_bgos__reply'), null)
  assert.equal(classifyWorkStep('mcp__plugin_bgos_bgos__set_status'), null)
  assert.equal(classifyWorkStep('ToolSearch'), null)
  assert.equal(classifyWorkStep(''), null)
  for (const sentence of Object.values(WORK_STEP_SENTENCE)) {
    // Built from char codes so this file holds no dash itself: en dash 0x2013, em dash 0x2014.
    assert.doesNotMatch(sentence, new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`), 'no em or en dash reaches the owner')
  }
})

test('workNoteToolArgs reads only the command of a shell tool, never anything else', () => {
  assert.equal(workNoteToolArgs('Bash', { command: 'npm test -- --watch' }), 'npm test -- --watch')
  assert.equal(workNoteToolArgs('PowerShell', { command: 'npm ci' }), 'npm ci')
  assert.equal(workNoteToolArgs('Read', { file_path: '/secret/.env' }), null)
  assert.equal(workNoteToolArgs('Bash', null), null)
})

test('the narrator waits about 8 seconds into a turn before the first note', async () => {
  const h = harness('detail')
  const turn = h.narrator.beginTurn(42, 7)
  h.advance(WORK_NOTE_FIRST_NOTE_MS - 1)
  assert.equal(await h.narrator.step(turn, 'Edit'), 'too_early')
  h.advance(1)
  assert.equal(await h.narrator.step(turn, 'Edit'), 'posted')
  assert.deepEqual(
    h.notes().map((n) => [n.assistantId, n.chatId, n.text, n.turnId === turn.id]),
    [[42, 7, 'Writing the changes.', true]],
  )
})

// The rig run of 5 Dec: Wren started a 15 second `npm test` about 5 seconds into the turn. The step was dropped as
// too early, so the line said "Wren is working" for 24 seconds while the tests ran. A big step that starts before
// the first note may go out is held and shown at that moment, if the turn is still open.
test('a big step that starts in the first 8 seconds shows at 8 seconds while the turn is open', async () => {
  const h = harness('quiet')
  const turn = h.narrator.beginTurn(42, 7)
  h.advance(5_000)
  assert.equal(await h.narrator.step(turn, 'Bash', 'npm test 2>&1 | tail -40'), 'too_early')
  assert.deepEqual(h.notes(), [])
  h.advance(WORK_NOTE_FIRST_NOTE_MS - 5_000)
  await h.fire()
  assert.deepEqual(
    h.notes().map((n) => [n.chatId, n.text, n.turnId === turn.id]),
    [[7, 'Running the tests.', true]],
  )
  // The held note counts as the turn's note: the same step again is no new note, and the floor holds.
  assert.equal(await h.narrator.step(turn, 'Bash', 'npm test'), 'same_step')
  h.advance(10_000)
  assert.equal(await h.narrator.step(turn, 'Edit'), 'too_soon')
  await h.narrator.endTurn(turn)
  assert.equal(h.clears().filter((c) => c.turnId === turn.id).length, 1, 'the held note is cleared at the turn end')
})

test('a held step says nothing when the turn ends before 8 seconds', async () => {
  const h = harness('quiet')
  const turn = h.narrator.beginTurn(42, 7)
  h.advance(2_000)
  assert.equal(await h.narrator.step(turn, 'Edit'), 'too_early')
  h.advance(3_000)
  await h.narrator.endTurn(turn)
  assert.equal(h.liveTimers(), 0, 'the turn end cancels the hold')
  h.advance(10_000)
  await h.fire()
  assert.deepEqual(h.sent, [], 'a quick turn puts nothing on the line and clears nothing')
})

test('a held big step is not replaced by a later small one', async () => {
  const h = harness('quiet')
  const turn = h.narrator.beginTurn(42, 7)
  h.advance(3_000)
  assert.equal(await h.narrator.step(turn, 'Bash', 'npm test'), 'too_early')
  h.advance(3_000)
  assert.equal(await h.narrator.step(turn, 'Read'), 'too_early')
  assert.equal(h.liveTimers(), 1, 'one hold per turn')
  h.advance(2_000)
  await h.fire()
  assert.deepEqual(h.notes().map((n) => n.text), ['Running the tests.'])
})

test('a later big step replaces the held one', async () => {
  const h = harness('quiet')
  const turn = h.narrator.beginTurn(42, 7)
  h.advance(2_000)
  assert.equal(await h.narrator.step(turn, 'Bash', 'npm test'), 'too_early')
  h.advance(4_000)
  assert.equal(await h.narrator.step(turn, 'Edit'), 'too_early')
  h.advance(2_000)
  await h.fire()
  assert.deepEqual(h.notes().map((n) => n.text), ['Writing the changes.'])
})

test('Quieter shows only the big steps, at most one a minute', async () => {
  const h = harness('quiet')
  const turn = h.narrator.beginTurn(42, 7)
  h.advance(10_000)
  assert.equal(await h.narrator.step(turn, 'Read'), 'quiet_skips_small_steps')
  assert.equal(await h.narrator.step(turn, 'Edit'), 'posted')
  h.advance(5_000)
  assert.equal(await h.narrator.step(turn, 'Bash', 'npm test'), 'too_soon')
  h.advance(WORK_NOTE_FLOOR_MS.quiet)
  assert.equal(await h.narrator.step(turn, 'Bash', 'npm test'), 'posted')
  assert.deepEqual(h.notes().map((n) => n.text), ['Writing the changes.', 'Running the tests.'])
})

test('More detail names the small steps too, never the same step twice in a row, and stops at the cap', async () => {
  const h = harness('detail')
  const turn = h.narrator.beginTurn(42, 7)
  h.advance(10_000)
  assert.equal(await h.narrator.step(turn, 'Read'), 'posted')
  h.advance(WORK_NOTE_FLOOR_MS.detail)
  assert.equal(await h.narrator.step(turn, 'Read'), 'same_step')
  const kinds = ['Grep', 'Edit', 'Read']
  for (let i = 0; i < WORK_NOTE_TURN_CAP + 3; i++) {
    h.advance(WORK_NOTE_FLOOR_MS.detail)
    await h.narrator.step(turn, kinds[i % kinds.length]!)
  }
  assert.equal(h.notes().length, WORK_NOTE_TURN_CAP)
})

test('Off sends no sentence: the level is learned with an empty clear', async () => {
  const h = harness('off', false)
  const turn = h.narrator.beginTurn(42, 7)
  h.advance(10_000)
  assert.equal(await h.narrator.step(turn, 'Edit'), 'off')
  h.advance(WORK_NOTE_FLOOR_MS.quiet)
  assert.equal(await h.narrator.step(turn, 'Bash', 'npm test'), 'off')
  assert.equal(h.notes().length, 0)
  assert.equal(h.clears().length, 1, 'one empty probe learned the level, no more')
})

test('the answer ends the line: the turn end clears it, later steps are dropped', async () => {
  const h = harness('detail')
  const turn = h.narrator.beginTurn(42, 7)
  h.advance(10_000)
  await h.narrator.step(turn, 'Edit')
  await h.narrator.endTurn(turn)
  assert.equal(h.clears().length, 1)
  assert.equal(h.clears()[0]!.turnId, turn.id)
  h.advance(WORK_NOTE_FLOOR_MS.detail)
  assert.equal(await h.narrator.step(turn, 'Bash', 'npm test'), 'no_turn')
  assert.equal(h.notes().length, 1)
})

test('a turn that posted nothing sends no clear', async () => {
  const h = harness('quiet')
  const turn = h.narrator.beginTurn(42, 7)
  await h.narrator.endTurn(turn)
  assert.equal(h.sent.length, 0)
})

test('a chat that refuses notes (403) is left alone, and a failure never throws', async () => {
  const h = harness('detail')
  h.server.refuse = 403
  const turn = h.narrator.beginTurn(42, 7)
  h.advance(10_000)
  assert.equal(await h.narrator.step(turn, 'Edit'), 'failed')
  h.server.refuse = 0
  h.advance(WORK_NOTE_FLOOR_MS.detail)
  assert.equal(await h.narrator.step(turn, 'Bash', 'npm test'), 'refused')
  assert.equal(h.warnings.length, 1)
})

test('askedDelivery: only a person’s message the prompt provably carries makes a turn asked', () => {
  const prompt = '<channel source="bgos" chat_id="7" message_id="901" sender_type="user">\nfix it\n</channel>'
  // Proof one: the delivered text matched (lib/turn-chat.ts matchDelivered).
  assert.deepEqual(askedDelivery(prompt, userDelivery('7', 901), null), userDelivery('7', 901))
  // Proof two: a message too short to match by text, named by the opening tag's own message id.
  assert.deepEqual(askedDelivery(prompt, null, userDelivery('7', 901)), userDelivery('7', 901))
  // A different message id is not proof.
  assert.equal(askedDelivery(prompt, null, userDelivery('7', 900)), null)
  // A tag later in the prompt is somebody's text, not the envelope.
  assert.equal(askedDelivery(`hello <channel chat_id="7" message_id="901">x</channel>`, null, userDelivery('7', 901)), null)
  // A prompt the agent started itself (a cron wake, /loop) carries no delivery: the last person's message is not it.
  assert.equal(askedDelivery('Run the nightly sweep.', null, userDelivery('7', 901)), null)
  // Background kinds never speak, even when proven.
  for (const kind of ['system', 'peer', 'email', 'meeting'] as const) {
    assert.equal(askedDelivery(prompt, { ...userDelivery('7', 901), kind }, null), null, kind)
  }
})

/** The brief's scenario: an agent works 30 s or more on an asked message. */
async function driveTurn(kind: TurnChatRecord['kind']) {
  const h = harness('quiet')
  const rail = createWorkNoteRail({ assistantId: 42, narrator: h.narrator, now: h.now })
  const prompt = '<channel source="bgos" chat_id="7" message_id="901">Please fix the invoice export.</channel>'
  rail.begin(askedDelivery(prompt, { chatId: '7', messageId: 901, at: DELIVERED_AT, kind }, null))
  h.advance(2_000)
  rail.tool('Read', { file_path: 'src/export.ts' })
  h.advance(4_000)
  rail.tool('Grep', { pattern: 'invoice' })
  h.advance(6_000)
  rail.tool('Edit', { file_path: 'src/export.ts' })
  h.advance(20_000)
  rail.tool('Bash', { command: 'npm test' })
  await h.narrator.settled()
  await rail.end()
  return h
}

test('asked work shows the step on the line, and the answer clears it', async () => {
  const h = await driveTurn('user')
  assert.deepEqual(h.notes().map((n) => [n.chatId, n.text]), [[7, 'Writing the changes.']])
  assert.equal(h.clears().length, 1)
  assert.equal(h.clears()[0]!.turnId, h.notes()[0]!.turnId)
})

test('background work the person did not ask for stays silent', async () => {
  for (const kind of ['system', 'peer', 'email'] as const) {
    const h = await driveTurn(kind)
    assert.equal(h.sent.length, 0, kind)
  }
})

test('a new prompt ends the turn before it: its line is cleared, the next turn speaks for itself', async () => {
  const h = harness('detail')
  const rail = createWorkNoteRail({ assistantId: 42, narrator: h.narrator, now: h.now })
  rail.begin(userDelivery('7', 1))
  h.advance(10_000)
  rail.tool('Edit', {})
  await h.narrator.settled()
  rail.begin(null)
  await h.narrator.settled()
  assert.equal(h.clears().length, 1)
  h.advance(30_000)
  rail.tool('Bash', { command: 'npm test' })
  await h.narrator.settled()
  assert.equal(h.notes().length, 1, 'an unasked turn after it posts nothing')
})

// ---------------------------------------------------------------------------
// statusfix1: the review's findings (rvstatus). Each test below fails on
// lane/statuscheck 231a19a.

/** One prompt through the real tracker and rail, the way server.ts onHookPayload drives them. */
function promptTurn(
  tracker: ReturnType<typeof createTurnChatTracker>,
  rail: ReturnType<typeof createWorkNoteRail>,
  prompt: string,
  now: number,
) {
  const matched = tracker.matchDelivered(prompt)
  tracker.beginTurn({ chatId: matched?.chatId ?? null, now })
  rail.begin(askedDelivery(prompt, matched, tracker.current(now)))
}

/** The rest of a 30 second job after its prompt: a test run past the first 8 s, then Stop. */
async function workThenStop(
  h: ReturnType<typeof harness>,
  tracker: ReturnType<typeof createTurnChatTracker>,
  rail: ReturnType<typeof createWorkNoteRail>,
) {
  h.advance(10_000)
  rail.tool('Bash', { command: 'npm test' })
  await h.narrator.settled()
  h.advance(20_000)
  await rail.end()
  tracker.end(h.now())
}

test('F1 a cron or self started prompt repeating an old ask is never narrated; the fresh ask still is', async () => {
  const h = harness('quiet')
  const tracker = createTurnChatTracker()
  const rail = createWorkNoteRail({ assistantId: 42, narrator: h.narrator, now: h.now })
  const asked = 'Every morning, summarize my unread email and post it here'
  tracker.note({ chatId: '7', messageId: 900, kind: 'user', text: asked, now: h.now() })
  // The person's own ask: narrated.
  promptTurn(tracker, rail, `<channel source="bgos" chat_id="7" message_id="900">${asked}</channel>`, h.now())
  await workThenStop(h, tracker, rail)
  assert.deepEqual(h.notes().map((n) => n.text), ['Running the tests.'], 'the fresh ask is narrated')
  // Two minutes later a cron wake the agent set up runs the same words: background work, never narrated.
  h.advance(2 * 60_000)
  promptTurn(tracker, rail, asked, h.now())
  await workThenStop(h, tracker, rail)
  // The next morning, again.
  h.advance(24 * 60 * 60_000)
  promptTurn(tracker, rail, asked, h.now())
  await workThenStop(h, tracker, rail)
  assert.equal(h.notes().length, 1, `a repeat of an old ask was narrated: ${JSON.stringify(h.notes().map((n) => n.text))}`)
})

test('F1 a delivery older than TURN_CHAT_STALE_MS opens no turn, even on its first use', async () => {
  const h = harness('quiet')
  const tracker = createTurnChatTracker()
  const rail = createWorkNoteRail({ assistantId: 42, narrator: h.narrator, now: h.now })
  const asked = 'Please run the tests on the billing service'
  tracker.note({ chatId: '7', messageId: 900, kind: 'user', text: asked, now: h.now() })
  h.advance(TURN_CHAT_STALE_MS + 60_000)
  promptTurn(tracker, rail, `Scheduled check: ${asked}`, h.now())
  await workThenStop(h, tracker, rail)
  assert.equal(h.sent.length, 0, 'a 16 minute old delivery opened the line')
})

test('F1 one delivery opens one asked turn, by the opening tag too, and by text when it has no message id', async () => {
  const h = harness('quiet')
  const tracker = createTurnChatTracker()
  const rail = createWorkNoteRail({ assistantId: 42, narrator: h.narrator, now: h.now })
  // Too short to match by text: proof 2, the opening tag names the newest delivery.
  tracker.note({ chatId: '7', messageId: 901, kind: 'user', text: 'go on', now: h.now() })
  const tagged = '<channel source="bgos" chat_id="7" message_id="901">go on</channel>'
  promptTurn(tracker, rail, tagged, h.now())
  await workThenStop(h, tracker, rail)
  assert.equal(h.notes().length, 1, 'the fresh short ask is narrated')
  h.advance(60_000)
  promptTurn(tracker, rail, tagged, h.now())
  await workThenStop(h, tracker, rail)
  assert.equal(h.notes().length, 1, 'the same tagged delivery opened a second turn')
  // A delivery site that has no message id: the delivery itself is remembered.
  h.advance(60_000)
  const words = 'Draft the quarterly numbers for the board'
  tracker.note({ chatId: '7', kind: 'user', text: words, now: h.now() })
  promptTurn(tracker, rail, words, h.now())
  await workThenStop(h, tracker, rail)
  assert.equal(h.notes().length, 2, 'the fresh ask without an id is narrated')
  h.advance(60_000)
  promptTurn(tracker, rail, words, h.now())
  await workThenStop(h, tracker, rail)
  assert.equal(h.notes().length, 2, 'the same delivery without an id opened a second turn')
})

test('F2 a held step never posts after the answer went out', async () => {
  const h = harness('quiet')
  const rail = createWorkNoteRail({ assistantId: 42, narrator: h.narrator, now: h.now })
  rail.begin(userDelivery('7', 1))
  h.advance(2_000)
  rail.tool('Bash', { command: 'npm test' }) // held: inside the first 8 s
  h.advance(4_500)
  const replyAt = h.now()
  // 6.5 s: the reply tool posts the answer to the turn's chat.
  void rail.replied('7')
  h.advance(1_500) // 8 s: the hold timer is due
  await h.fire()
  h.advance(5_000) // the agent keeps tidying up after its answer
  rail.tool('Edit', { file_path: 'notes.md' })
  await h.narrator.settled()
  h.advance(500) // Stop
  await rail.end()
  const late = h.notes().filter((n) => n.at >= replyAt)
  assert.deepEqual(late.map((n) => n.text), [], 'a step reached the line after the answer')
})

test('F2 the answer clears a note already on the line; a reply to another chat leaves the turn alone', async () => {
  const h = harness('detail')
  const rail = createWorkNoteRail({ assistantId: 42, narrator: h.narrator, now: h.now })
  rail.begin(userDelivery('7', 1))
  h.advance(10_000)
  rail.tool('Edit', {})
  await h.narrator.settled()
  assert.equal(h.notes().length, 1)
  // A reply into some other chat is not this turn's answer.
  await rail.replied('8')
  assert.equal(h.clears().length, 0, 'a reply to another chat ended the turn')
  h.advance(11_000)
  rail.tool('Bash', { command: 'npm test' })
  await h.narrator.settled()
  assert.equal(h.notes().length, 2)
  // The answer to the turn's own chat: the line is cleared at once, with the turn id.
  await rail.replied('7')
  assert.equal(h.clears().length, 1)
  assert.equal(h.clears()[0]!.turnId, h.notes()[0]!.turnId)
  h.advance(11_000)
  rail.tool('Read', {})
  await h.narrator.settled()
  await rail.end()
  assert.equal(h.notes().length, 2, 'a step after the answer reached the line')
  assert.equal(h.clears().length, 1, 'Stop after the answer cleared twice')
})

test('F5 once Off is learned it is kept: 24 asked turns under Off send at most 1 request', async () => {
  const h = harness('off', false)
  const rail = createWorkNoteRail({ assistantId: 42, narrator: h.narrator, now: h.now })
  // 24 asked turns, one every 2 minutes, each running the tests past the first 8 s.
  for (let i = 0; i < 24; i++) {
    rail.begin({ chatId: '7', messageId: 100 + i, at: h.now(), kind: 'user' })
    h.advance(9_000)
    rail.tool('Bash', { command: 'npm test' })
    await h.narrator.settled()
    h.advance(30_000)
    await rail.end()
    h.advance(2 * 60_000 - 39_000)
  }
  assert.equal(h.notes().length, 0, 'a sentence left under Off')
  assert.ok(h.sent.length <= 1, `Off sent ${h.sent.length} requests over 24 asked turns`)
  // No settings signal reaches the daemon, so after 60 minutes the level is learned again, once:
  // an owner who turned the line back on sees it within the hour.
  h.server.level = 'quiet'
  h.advance(60 * 60_000)
  rail.begin({ chatId: '7', messageId: 200, at: h.now(), kind: 'user' })
  h.advance(9_000)
  rail.tool('Bash', { command: 'npm test' })
  await h.narrator.settled()
  await rail.end()
  // The first Off probe, one empty request that learns the level again after the hour, then the turn end clear.
  assert.equal(h.clears().length, 3)
  assert.deepEqual(h.notes().map((n) => n.text), ['Running the tests.'])
})
