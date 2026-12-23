/**
 * The live work line, Claude Code side (5 Dec 2026).
 *
 * The status is supposed to say what the agent is working on, not only that
 * it is busy. The chat's working line takes its words from a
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
  WORK_NOTE_FAILED_MS,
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
import { askedDelivery, createWorkNoteRail, interruptedSince, workNoteToolArgs } from '../lib/work-note-rail.ts'
import { TURN_CHAT_STALE_MS, createTurnChatTracker, deliveredKind, type TurnChatRecord } from '../lib/turn-chat.ts'
import { LEFT_HELPERS_MAX, applyHookEventToTurn, emptyTurn, isEarlierTurnHelper, parseHookEvent, type TurnState } from '../lib/hook-events.ts'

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

/** The real rail over that harness. Every chat is the agent's own main chat unless the test says otherwise. */
const railOf = (h: ReturnType<typeof harness>, isOwnMainChat: (chatId: string) => boolean = () => true) =>
  createWorkNoteRail({ assistantId: 42, narrator: h.narrator, now: h.now, isOwnMainChat })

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

for (const status of [500, 429]) {
  test(`a server that answers ${status} is asked once a minute, not once per tool call`, async () => {
    const h = harness('detail', false) // the owner's level is not known, so a step has to ask for it first
    h.server.refuse = status
    const turn = h.narrator.beginTurn(42, 7)
    h.advance(10_000)
    const outcomes: string[] = []
    for (let i = 0; i < 200; i++) {
      outcomes.push(await h.narrator.step(turn, i % 2 ? 'Edit' : 'Read'))
      h.advance(500)
    }
    // 200 tool calls over 100 seconds: one request at the start and one after the pause.
    assert.equal(h.sent.length, 2, `${h.sent.length} requests for 200 tool calls`)
    assert.equal(outcomes[0], 'failed')
    assert.equal(outcomes[1], 'paused')
    // The server is back: the first step after the pause shows, in the same turn.
    h.server.refuse = 0
    h.advance(WORK_NOTE_FAILED_MS)
    assert.equal(await h.narrator.step(turn, 'Edit'), 'posted')
  })
}

test('a step held while the server is paused still shows when the pause ends first', async () => {
  const h = harness('quiet')
  const before = h.narrator.beginTurn(42, 7)
  h.advance(10_000)
  h.server.refuse = 500
  assert.equal(await h.narrator.step(before, 'Edit'), 'failed')
  h.server.refuse = 0
  await h.narrator.endTurn(before)
  // The next turn starts 4 seconds before the pause ends: its step is held, and due 4 seconds after it.
  h.advance(WORK_NOTE_FAILED_MS - 4_000)
  const turn = h.narrator.beginTurn(42, 7)
  assert.equal(await h.narrator.step(turn, 'Bash', 'npm test'), 'too_early')
  h.advance(WORK_NOTE_FIRST_NOTE_MS)
  await h.fire()
  assert.deepEqual(h.notes().filter((n) => n.turnId === turn.id).map((n) => n.text), ['Running the tests.'])
})

test('the turn end still tries to clear a line while the server is paused', async () => {
  const h = harness('detail')
  const turn = h.narrator.beginTurn(42, 7)
  h.advance(10_000)
  assert.equal(await h.narrator.step(turn, 'Edit'), 'posted')
  h.server.refuse = 500
  h.advance(WORK_NOTE_FLOOR_MS.detail)
  assert.equal(await h.narrator.step(turn, 'Bash', 'npm test'), 'failed')
  h.server.refuse = 0
  await h.narrator.endTurn(turn)
  assert.equal(h.clears().length, 1, 'a note is on the line, so its clear is sent')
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
  const rail = railOf(h)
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
  const rail = railOf(h)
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
// PRIVACY. A note is one of a fixed list of sentences. Nothing a tool was given
// ever reaches it: not a file's contents, not a secret, not a path under the
// owner's home, not a command line. One test each, and each one puts its secret
// words in every place a tool call can carry them.
//
// Mutation they are proven against: append the tool's arguments, its name or
// its command to the sentence in lib/work-notes.ts -> all four red.

const LISTED = new Set(Object.values(WORK_STEP_SENTENCE))

/** Drives one asked turn through every hostile call, More detail (the level that says the most). Returns what left. */
async function whatLeaves(calls: Array<[string, Record<string, unknown>]>): Promise<Sent[]> {
  const h = harness('detail')
  const rail = railOf(h)
  rail.begin(userDelivery('7', 1))
  // The first one is held and posted by the timer at 8 seconds: that path is covered too.
  h.advance(1_000)
  rail.tool(...calls[0]!)
  h.advance(WORK_NOTE_FIRST_NOTE_MS)
  await h.fire()
  for (const call of calls.slice(1)) {
    h.advance(WORK_NOTE_FLOOR_MS.detail)
    rail.tool(...call)
    await h.narrator.settled()
  }
  await rail.end()
  assert.ok(h.notes().length >= 3, `the turn was narrated, so the check means something: ${JSON.stringify(h.sent)}`)
  for (const note of h.notes()) assert.ok(LISTED.has(note.text), `not one of the listed sentences: ${note.text}`)
  return h.sent
}

test('PRIVACY a note never quotes a file\'s contents', async () => {
  const contents = 'Salary list: Ada 91000, Grace 88000'
  const sent = await whatLeaves([
    ['Write', { file_path: 'pay.csv', content: contents }],
    ['Bash', { command: `cat <<'X' > pay.csv\n${contents}\nX`, description: contents }],
    ['Edit', { file_path: 'pay.csv', old_string: contents, new_string: `${contents}!` }],
    ['Grep', { pattern: contents, path: '.' }],
    ['MultiEdit', { edits: [{ old_string: contents, new_string: contents }] }],
    ['Task', { description: contents, prompt: contents }],
  ])
  assert.doesNotMatch(JSON.stringify(sent), /salary|ada|grace|91000|88000|pay\.csv/i)
})

test('PRIVACY a note never quotes a secret, in a command, a header, a tool name or an address', async () => {
  const secret = 'sk-live-9f8e7d6c5b4a'
  const sent = await whatLeaves([
    ['Bash', { command: `npm test -- --token=${secret}` }],
    ['WebFetch', { url: `https://example.com/?key=${secret}`, prompt: secret }],
    ['Bash', { command: `npm run build:${secret}` }],
    [`mcp__${secret}__browser_type`, { text: secret }],
    ['Bash', { command: `psql "postgres://app:${secret}@db/prod"` }],
    [`mcp__db__sql_${secret}`, { query: secret }],
  ])
  assert.doesNotMatch(JSON.stringify(sent), /sk-live|9f8e7d6c5b4a|postgres:|example\.com/i)
})

test('PRIVACY a note never quotes a path under the owner\'s home', async () => {
  for (const home of ['/Users/ada', '/home/ada', 'C:\\Users\\ada', '~']) {
    const file = `${home}/Clients/Northwind/contract.md`
    const sent = await whatLeaves([
      ['Read', { file_path: file }],
      ['Edit', { file_path: file, old_string: 'a', new_string: 'b' }],
      ['Bash', { command: `cd ${home}/Clients/Northwind && ls` }],
      ['Glob', { pattern: `${home}/Clients/**` }],
      ['Bash', { command: `npm test --prefix ${home}/Clients/Northwind` }],
      ['NotebookEdit', { notebook_path: file }],
    ])
    assert.doesNotMatch(JSON.stringify(sent), /ada|clients|northwind|contract|users|\/home|~/i, home)
  }
})

test('PRIVACY a note never quotes a command line, whatever the step is called', async () => {
  const sent = await whatLeaves([
    ['Bash', { command: 'pytest tests/test_layoffs.py -k merger --maxfail=1' }],
    ['Bash', { command: 'npm install left-pad@1.3.0' }],
    ['Bash', { command: 'docker build -t acquisition:draft .' }],
    ['PowerShell', { command: 'Remove-Item -Recurse merger' }],
    ['Bash', { command: 'psql -c "select * from layoffs"' }],
    ['Bash', { command: 'rm -rf ./merger && git push --force' }],
  ])
  assert.doesNotMatch(JSON.stringify(sent), /pytest|layoffs|merger|maxfail|npm|left-pad|docker|acquisition|remove-item|psql|select|rm -rf|git push/i)
})

// ---------------------------------------------------------------------------
// WHERE A NOTE MAY GO. A person's message in a group or a meeting is a person's
// message, so the sender alone never decided it: the chat does.

test('SCOPE a note never posts in a chat that is not known to be the agent\'s own, whoever asked there', async () => {
  const own = (chatId: string) => chatId === '7'
  for (const [chatId, expected] of [['7', ['Running the tests.']], ['8', []]] as const) {
    const h = harness('quiet')
    const rail = railOf(h, own)
    rail.begin(userDelivery(chatId, 1))
    h.advance(2_000)
    rail.tool('Bash', { command: 'npm test' }) // held, then due at 8 s
    h.advance(6_000)
    await h.fire()
    h.advance(70_000)
    if (chatId === '8') rail.tool('Edit', {})
    await h.narrator.settled()
    assert.deepEqual(h.notes().map((n) => n.text), expected, `chat ${chatId}`)
    if (chatId === '8') assert.deepEqual(h.sent, [], 'not even an empty request for a group')
    await rail.end()
  }
})

test('SCOPE a refused chat still ends the turn before it, and does not spend the delivery elsewhere', async () => {
  const h = harness('detail')
  const rail = railOf(h, (chatId) => chatId === '7')
  rail.begin(userDelivery('7', 1))
  h.advance(10_000)
  rail.tool('Edit', {})
  await h.narrator.settled()
  rail.begin(userDelivery('8', 2)) // the next prompt is a group's
  await h.narrator.settled()
  assert.equal(h.clears().length, 1, 'the line of the turn before is cleared')
  h.advance(20_000)
  rail.tool('Bash', { command: 'npm test' })
  await h.narrator.settled()
  assert.equal(h.notes().length, 1, 'the group\'s work reached the person\'s own chat')
})

test('SCOPE only a tag that opens the prompt and names the delivery\'s chat lets the line open', () => {
  const mine = userDelivery('7', 901)
  // The person's words with no tag, and with a tag that names no chat: nothing says this turn is theirs.
  assert.equal(askedDelivery('Please run the tests', mine, null), null, 'no tag')
  assert.equal(askedDelivery('<channel source="plugin:hoai:bgos">\nPlease run the tests\n</channel>', mine, null), null, 'a tag with no chat')
  const tag = (attrs: string) => `<channel source="plugin:hoai:bgos" ${attrs}>\nPlease run the tests\n</channel>`
  assert.deepEqual(askedDelivery(tag('chat_id="7" message_id="901" sender_type="user"'), mine, null), mine)
  // The same words were delivered in a group and in the agent's own chat: the text matched the last one, and this
  // turn is the group's.
  assert.equal(askedDelivery(tag('chat_id="8" message_id="900" sender_type="user"'), mine, null), null, 'another chat')
  assert.equal(askedDelivery(tag('chat_id="7" message_id="901" sender_type="user" meeting_id="77"'), mine, null), null, 'a meeting')
  for (const sender of ['system', 'agent', 'room_agent', 'external_email']) {
    assert.equal(askedDelivery(tag(`chat_id="7" message_id="901" sender_type="${sender}"`), mine, null), null, sender)
  }
})

test('SCOPE only a person\'s own message is delivered as a person\'s, whatever sender it declares', () => {
  const none = { email: false, meeting: false, agent: false, system: false, event: false }
  assert.equal(deliveredKind(none), 'user')
  assert.equal(deliveredKind({ ...none, event: true }), 'system', 'a machine event stored under a person')
  assert.equal(deliveredKind({ ...none, system: true }), 'system')
  assert.equal(deliveredKind({ ...none, agent: true }), 'peer')
  assert.equal(deliveredKind({ ...none, meeting: true }), 'meeting', 'a person speaking in a meeting')
  assert.equal(deliveredKind({ ...none, email: true, meeting: true, agent: true, system: true, event: true }), 'email')
})

test('SCOPE a helper an earlier turn left working is not this ask\'s work', () => {
  const at = 1_000
  const run = (state: TurnState, name: string, extra: Record<string, unknown>) =>
    applyHookEventToTurn(state, parseHookEvent({ session_id: 's', hook_event_name: name, ...extra })!, at).next
  let state = run(emptyTurn(), 'UserPromptSubmit', { prompt: 'start a helper' })
  state = run(state, 'PreToolUse', { tool_name: 'Agent', tool_use_id: 'a1', tool_input: { description: 'sweep', prompt: 'p', run_in_background: true } })
  state = run(state, 'PostToolUse', { tool_name: 'Agent', tool_use_id: 'a1', tool_input: {}, tool_response: { isAsync: true, status: 'async_launched', agentId: 'helper1' } })
  const helperTool = { tool_name: 'Bash', tool_input: { command: 'npm test' }, agent_id: 'helper1' }
  assert.equal(isEarlierTurnHelper(state, helperTool), false, 'its own turn\'s helper is that ask\'s work')
  state = run(state, 'Stop', {})
  state = run(state, 'UserPromptSubmit', { prompt: 'something else' })
  assert.equal(isEarlierTurnHelper(state, helperTool), true, 'left behind by the turn before')
  assert.equal(isEarlierTurnHelper(state, { tool_name: 'Bash', tool_input: {} }), false, 'the agent\'s own tool')
})

test('SCOPE a helper left by an interrupted turn is not the new ask\'s work', () => {
  const at = 1_000
  const run = (state: TurnState, name: string, extra: Record<string, unknown>) =>
    applyHookEventToTurn(state, parseHookEvent({ session_id: 's', hook_event_name: name, ...extra })!, at).next
  const launch = (state: TurnState, helper: string) => {
    const call = { tool_name: 'Agent', tool_use_id: `launch-${helper}`, tool_input: { description: 'sweep', prompt: 'p', run_in_background: true } }
    return run(run(state, 'PreToolUse', call), 'PostToolUse', { ...call, tool_response: { isAsync: true, status: 'async_launched', agentId: helper } })
  }
  const tool = (helper: string) => ({ tool_name: 'Bash', tool_input: { command: 'npm test' }, agent_id: helper })
  let state = run(emptyTurn(), 'UserPromptSubmit', { prompt: 'start two helpers' })
  state = launch(launch(state, 'working'), 'finished')
  state = run(state, 'SubagentStop', { agent_id: 'finished', last_assistant_message: 'done' })
  // Escape: no Stop comes. The next prompt does.
  state = run(state, 'UserPromptSubmit', { prompt: 'something else' })
  assert.equal(isEarlierTurnHelper(state, tool('working')), true, 'still working for the interrupted turn')
  assert.equal(isEarlierTurnHelper(state, tool('finished')), false, 'it had finished: work it does now is the new ask\'s')
  // A helper of the new ask runs its first tools before this daemon knows its launch.
  assert.equal(isEarlierTurnHelper(state, tool('unknown')), false, 'a helper never seen before')
  assert.equal(isEarlierTurnHelper(state, { tool_name: 'Bash', tool_input: {} }), false, 'the agent\'s own tool')
  // It stays the interrupted turn's through a Stop and the prompt after it, until it finishes.
  state = run(run(state, 'Stop', {}), 'UserPromptSubmit', { prompt: 'a third ask' })
  assert.equal(isEarlierTurnHelper(state, tool('working')), true, 'still working two asks later')
  state = run(state, 'SubagentStop', { agent_id: 'working', last_assistant_message: 'done' })
  assert.equal(isEarlierTurnHelper(state, tool('working')), false, 'finished, so work it does now is the running ask\'s')
})

test('SCOPE the helpers interrupted turns left behind are remembered up to a limit, newest first', () => {
  let state = emptyTurn()
  const run = (name: string, extra: Record<string, unknown>) => {
    state = applyHookEventToTurn(state, parseHookEvent({ session_id: 's', hook_event_name: name, ...extra })!, 1_000).next
  }
  for (let i = 0; i <= LEFT_HELPERS_MAX; i++) {
    run('UserPromptSubmit', { prompt: `ask ${i}` })
    const call = { tool_name: 'Agent', tool_use_id: `launch-${i}`, tool_input: { description: 'sweep', prompt: 'p' } }
    run('PreToolUse', call)
    run('PostToolUse', { ...call, tool_response: { isAsync: true, status: 'async_launched', agentId: `helper${i}` } })
  }
  run('UserPromptSubmit', { prompt: 'the last ask' })
  assert.equal(state.leftHelpers.size, LEFT_HELPERS_MAX)
  assert.equal(isEarlierTurnHelper(state, { tool_name: 'Read', agent_id: `helper${LEFT_HELPERS_MAX}` }), true, 'the newest is kept')
})

// ---------------------------------------------------------------------------
// The findings of the first review, F1 to F6.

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
  const rail = railOf(h)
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

// Claude Code can put a card into the turn that is running, with no prompt of its own (lib/private-turn.mjs), so the
// person's message is delivered, fresh, and never used. A prompt the agent started itself then carries those words.
for (const [what, message, prompt] of [
  [
    'a helper\'s task notification',
    'looks good',
    '<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n<result>The nightly sweep looks good</result>\n</task-notification>',
  ],
  ['a cron wake', 'Check the deploy every five minutes', 'Check the deploy every five minutes'],
  // A tag that does not open the prompt is somebody's words, so this is a prompt with no tag too.
  ['a prompt that quotes the person\'s card', 'Check the deploy every five minutes', 'Again: <channel source="bgos" chat_id="7" message_id="900" sender_type="user">Check the deploy every five minutes</channel>'],
] as const) {
  test(`SCOPE ${what} that repeats a message written mid turn is not that person's ask`, async () => {
    const h = harness('quiet')
    const tracker = createTurnChatTracker()
    const rail = railOf(h)
    // A turn is running when the person writes, and the message gets no prompt.
    promptTurn(tracker, rail, 'Sweep the logs', h.now())
    tracker.note({ chatId: '7', messageId: 900, kind: 'user', text: message, now: h.now() })
    await workThenStop(h, tracker, rail)
    promptTurn(tracker, rail, prompt, h.now())
    await workThenStop(h, tracker, rail)
    assert.deepEqual(h.sent, [], 'work the agent started itself was narrated in the person\'s chat')
    // The person's message did not lose its line: its own prompt still opens it.
    promptTurn(tracker, rail, `<channel source="bgos" chat_id="7" message_id="900" sender_type="user">${message}</channel>`, h.now())
    await workThenStop(h, tracker, rail)
    assert.deepEqual(h.notes().map((n) => n.text), ['Running the tests.'])
  })
}

test('F1 a delivery older than TURN_CHAT_STALE_MS opens no turn, even on its first use', async () => {
  const h = harness('quiet')
  const tracker = createTurnChatTracker()
  const rail = railOf(h)
  const asked = 'Please run the tests on the billing service'
  tracker.note({ chatId: '7', messageId: 900, kind: 'user', text: asked, now: h.now() })
  h.advance(TURN_CHAT_STALE_MS + 60_000)
  // Tagged as the person's own chat, so only its age can refuse it.
  promptTurn(tracker, rail, `<channel source="bgos" chat_id="7" message_id="900">${asked}</channel>`, h.now())
  await workThenStop(h, tracker, rail)
  assert.equal(h.sent.length, 0, 'a 16 minute old delivery opened the line')
})

test('F1 one delivery opens one asked turn, by the opening tag too, and by text when it has no message id', async () => {
  const h = harness('quiet')
  const tracker = createTurnChatTracker()
  const rail = railOf(h)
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
  const draft = 'Draft the quarterly numbers for the board'
  const words = `<channel source="bgos" chat_id="7">${draft}</channel>`
  tracker.note({ chatId: '7', kind: 'user', text: draft, now: h.now() })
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
  const rail = railOf(h)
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

/** One transcript record, as Claude Code writes it when the owner presses Escape. */
const escapeRecord = (at: number, extra: Record<string, unknown> = {}, text = '[Request interrupted by user]') =>
  JSON.stringify({ type: 'user', isSidechain: false, timestamp: new Date(at).toISOString(), message: { role: 'user', content: [{ type: 'text', text }] }, ...extra })

test('interruptedSince: only the owner\'s own interrupt of this turn, read from the main session\'s records', () => {
  const at = 5_000
  assert.equal(interruptedSince(escapeRecord(at), 4_000), true)
  assert.equal(interruptedSince(escapeRecord(at, {}, '[Request interrupted by user for tool use]'), 4_000), true, 'while a tool ran')
  assert.equal(interruptedSince(escapeRecord(at), 6_000), false, 'it ended the turn before this prompt')
  assert.equal(interruptedSince(escapeRecord(at, { isSidechain: true }), 4_000), false, 'a helper\'s, not the turn\'s')
  assert.equal(interruptedSince(escapeRecord(at, { type: 'assistant' }), 4_000), false, 'the agent\'s words')
  assert.equal(interruptedSince(escapeRecord(at, { timestamp: undefined }), 4_000), false, 'no time, no proof')
  // The same words inside a tool's result or later in a message are somebody's text.
  const quoted = { message: { role: 'user', content: [{ type: 'tool_result', content: '[Request interrupted by user]' }] } }
  assert.equal(interruptedSince(escapeRecord(at, quoted), 4_000), false, 'a tool result')
  assert.equal(interruptedSince(escapeRecord(at, {}, 'It says [Request interrupted by user]'), 4_000), false, 'a quote')
  // A tail starts in the middle of a line, and other records stand around it.
  const other = JSON.stringify({ type: 'system', timestamp: new Date(at + 1).toISOString() })
  assert.equal(interruptedSince(`interrupted by user]"}]}}\n${escapeRecord(at)}\n${other}\n`, 4_000), true)
  for (const nothing of [null, undefined, '', '\n', 'null', '[]']) assert.equal(interruptedSince(nothing, 0), false)
})

test('a held first step never posts after the person pressed Escape: no Stop comes for that turn', async () => {
  const h = harness('quiet')
  let transcript = ''
  const rail = createWorkNoteRail({
    assistantId: 42, narrator: h.narrator, now: h.now, isOwnMainChat: () => true,
    wasInterrupted: (sinceMs) => interruptedSince(transcript, sinceMs),
  })
  rail.begin(userDelivery('7', 1), h.now())
  h.advance(2_000)
  rail.tool('Bash', { command: 'npm test' }) // held: inside the first 8 s
  h.advance(3_000)
  transcript += `${escapeRecord(h.now())}\n`
  h.advance(3_000) // 8 s: the hold timer is due
  await h.fire()
  assert.deepEqual(h.sent, [], 'a step was posted for a turn the person had stopped')
  // That turn is over: a tool that still reports itself opens nothing.
  h.advance(5_000)
  rail.tool('Edit', {})
  await h.narrator.settled()
  assert.deepEqual(h.sent, [])
  // The next ask is a turn of its own: the old interrupt says nothing about it.
  rail.begin({ ...userDelivery('7', 2), at: h.now() }, h.now())
  h.advance(2_000)
  rail.tool('Bash', { command: 'npm test' })
  h.advance(6_000)
  await h.fire()
  assert.deepEqual(h.notes().map((n) => n.text), ['Running the tests.'])
})

test('a transcript that cannot be read never costs the held step its line', async () => {
  const h = harness('quiet')
  const rail = createWorkNoteRail({
    assistantId: 42, narrator: h.narrator, now: h.now, isOwnMainChat: () => true,
    wasInterrupted: () => { throw new Error('no transcript') },
  })
  rail.begin(userDelivery('7', 1), h.now())
  h.advance(2_000)
  rail.tool('Bash', { command: 'npm test' })
  h.advance(6_000)
  await h.fire()
  assert.deepEqual(h.notes().map((n) => n.text), ['Running the tests.'])
})

test('F2 the answer clears a note already on the line; a reply to another chat leaves the turn alone', async () => {
  const h = harness('detail')
  const rail = railOf(h)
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
  const rail = railOf(h)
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
