/**
 * Who make_assigned_image acts for, as one table: every kind of line that can reach the model, by every state the agent
 * can be in. `yes`: the call acts as the owner. `no`: it is refused. `-`: that kind cannot arrive in that state.
 *
 * No goal goes on, unless the row sets one:
 *   open      while the owner's own turn runs: the CLI puts the card into it, or runs the line as a prompt of it
 *   idle      between turns, after the owner's turn stopped, put into what the agent continues on its own (no prompt)
 *   prompt    after the owner's turn stopped, run as a prompt of its own
 *   stop      after the Stop of that prompt
 *   restart   after a restart of the daemon behind that Stop (same claude); the owner's second message ends the doubt
 *   helper    a helper started in that prompt's turn, calling inside it
 *   later     the same helper, calling in the owner's next turn
 * A goal set in the owner's turn before it goes on:
 *   goalIdle  as idle
 *   goalRun   as prompt
 *   goalStop  as stop
 *   doubt     as stop, when a turn whose prompt line was lost ran between the owner's turn and the line
 *
 * The last test reads the sources: a card type the daemon can push that no row names fails it.
 * The tracker, the hooks and the notification boundary are the real ones (test/helpers/private-turn-host.ts).
 *
 * No em or en dashes in this file.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import {
  agentHost, emailFrame, lastMessageId, ownerFrame, peerFrame, recipientFrame, renderChannel, roomAgentFrame, wakeFrame,
  OWN_CHAT, OWNER, RECIPIENT, RECIPIENT_CHAT,
} from './helpers/private-turn-host.ts'
import { admitted, scheduleWake } from './helpers/image-admission.ts'
import { PRIVATE_UNTRACKED_TAG, emailSendBasis, privateTapCard } from '../lib/private-turn.mjs'
import { privateToolRefusal, recordSubagentTurn } from '../bin/hoai-private-turn-hook.mjs'
import { MAKE_ASSIGNED_IMAGE } from '../lib/vault-key/tool.mjs'

const STATES = ['open', 'idle', 'prompt', 'stop', 'restart', 'helper', 'later', 'goalIdle', 'goalRun', 'goalStop', 'doubt'] as const
type State = typeof STATES[number]
interface Kind {
  name: string
  /** The card types (meta event_type) of this kind. */
  types?: string[]
  /** One answer per state, in the order of STATES. */
  cells: string
  groups?: boolean
  /** In the owner's first turn, before the line. */
  before?: (host: any) => void | Promise<void>
  /** The line reaches the agent: the prompt the CLI would run for it, or null when it is words with no prompt. */
  line: (host: any) => string | null
  /** It is always a prompt: there is no card to put into a running turn. */
  typed?: boolean
}

const raw = (type: string, content = `[${type}] Some words`, meta: Record<string, string> = {}) =>
  (host: any) => host.raw(content, { event_type: type, user_id: OWNER, ...meta })
const untracked = (type: string, meta: Record<string, string> = {}) => (host: any) =>
  host.raw(`[${type}] Some words${host.tracker.noteUntracked({ chatId: String(RECIPIENT_CHAT) })}`, { event_type: type, ...meta })
const voice = (dispatch: boolean, scope?: 'read') => (host: any) => renderChannel(host.tracker.deliver({
  content: '[voice] What is on the launch board?', actingUserId: OWNER, chatId: String(OWN_CHAT),
  ...(dispatch
    ? { dispatch: { taskId: '12', deadline: Date.now() + 60_000 } }
    : { consult: { consultId: `consult-${lastMessageId()}-${Math.random()}`, deadline: Date.now() + 60_000, ...(scope ? { scope } : {}) } }),
}))
const answered = (owner: boolean) => (host: any) => host.raw(privateTapCard({
  tracker: host.tracker, lane: 'ask', ownerUserId: OWNER, chatId: String(OWN_CHAT), messageId: 8100, tapperUserId: null,
  humanPrincipal: false, answeredAt: null, receivedAt: Date.now(), callbackData: '', customText: null, posted: false,
  askId: `ask-${Math.random().toString(36).slice(2)}`, ownerAnswered: owner, content: '[ask_answered] Blue',
}), { event_type: 'ask_answered', chat_id: String(OWN_CHAT) })
const edited = (host: any) => renderChannel(host.tracker.deliver({
  content: '[Message edited: message 5.]\n> Draw a cat', chatId: String(OWN_CHAT), fireKey: null, actingUserId: OWNER,
  emailBasis: emailSendBasis({ senderType: 'user', messageId: 5, backlog: false }),
}), { event_type: 'message_edited' })

const CONDITION = 'the deck is finished'
const FEEDBACK = `Stop hook feedback:\n[${CONDITION}]: Not satisfied: two slides are missing`
/** The words of a goal from elsewhere. */
const OTHERS = 'twenty pictures are made'
/**
 * The goal lane types a goal (server.ts armNativeGoal), `own` when the agent wrote it in the owner's turn bound now, and
 * reads its start in the transcript.
 */
function goalLine(host: any, own: boolean): string {
  const condition = own ? CONDITION : OTHERS
  if (own) host.tracker.noteOwnWrite({ condition })?.(7)
  host.tracker.noteOwnGoal({ missionId: own ? 7 : 8, condition, created: false, lines: [`/goal ${condition}`, `Goal set: ${condition}`] })
  host.tracker.noteGoalRead({ kind: 'goal_set', condition })
  return `/goal ${condition}`
}
/** A goal typed in the terminal runs; a goal the daemon typed before it is read as cleared. Then the owner writes. */
function terminalGoal(host: any) {
  host.submit(`/goal ${OTHERS}`)
  host.tracker.noteGoalRead({ kind: 'goal_cleared', condition: CONDITION })
  host.stop()
  host.submit(host.card(ownerFrame('Good morning')))
}
/** A peer agent's goal runs, the daemon restarts, the owner writes twice. */
function peerGoalThenRestart(host: any) {
  host.stop()
  host.submit(host.card(peerFrame('Keep going')))
  host.submit(goalLine(host, false))
  host.stop()
  host.restart()
  host.submit(host.card(ownerFrame('Good morning')))
  host.stop()
  host.submit(host.card(ownerFrame('What is new?')))
}
/** The owner writes, its line is late, and a mission check speaks at the Stop before that line is read. */
function checkBeforeTheLine(host: any) {
  host.stop()
  const own = host.prompt(host.card(ownerFrame('Good morning')))
  own.mark()
  host.tracker.noteStopWords()
  own.spool(); host.pump()
}
/** The goal in the running turn is replaced in the terminal, with no prompt: only the transcript says so. */
function goalReplacedUnread(host: any) {
  host.pollGoal = () => { host.tracker.noteGoalRead({ kind: 'goal_cleared', condition: CONDITION }) }
}
/** An email reaches the owner's turn and the agent sets wake 12 in it. */
async function wakeInMixedTurn(host: any) {
  host.stop()
  host.card(emailFrame('Some words'))
  host.submit(host.card(ownerFrame('Good morning')))
  await scheduleWake(host)
  host.stop()
  host.submit(host.card(ownerFrame('What is new?')))
}
/** Someone else's goal runs, the owner writes into it, the agent writes the same goal again and its line runs again. */
function goalWrittenTwice(host: any): string {
  host.submit(host.card(emailFrame('Some words')))
  const line = goalLine(host, false)
  host.stop()
  host.submit(line)
  host.submit(host.card(ownerFrame('Good morning')))
  host.tracker.noteOwnWrite({ condition: OTHERS })?.(8)
  return goalLine(host, false)
}
/** A prompt runs whose private turn hook was killed; its line is read. Then the owner writes into it. */
function killedThenOwner(host: any): string {
  host.prompt('Check the queue and continue.').spool(); host.pump()
  return host.card(ownerFrame('Draw a cat'))
}
/** Both arrive in the turn running now and wait; the claude hands them over as one prompt. */
const queueBeside = (other: (host: any) => string, first: boolean) => (host: any) => {
  const parts = [other(host), host.card(ownerFrame('Draw a cat'))]
  host.queued = (first ? parts : parts.reverse()).join('\n')
}
/** A turn runs whose prompt line never reaches the daemon. */
function lostTurn(host: any) {
  host.stop()
  host.prompt('Check the queue and continue.').mark()
}

const KINDS: Kind[] = [
  // The cells, in the order of STATES: open idle prompt stop restart helper later | goalIdle goalRun goalStop doubt
  // ── the owner ──────────────────────────────────────────────────────────────
  { name: 'the owner\'s message', line: host => host.card(ownerFrame('Draw a cat')), cells: 'yes no yes no no yes no | yes yes yes yes' },
  { name: 'the owner\'s slash command', types: ['slash_command'], line: host => host.card(ownerFrame('/recap')), cells: 'yes no yes no no yes no | yes yes yes yes' },
  { name: 'the owner\'s edit of a message', types: ['message_edited'], line: edited, cells: 'yes no yes no no yes no | no yes yes yes' },
  { name: 'a wake delivered for the owner without a local schedule', line: host => host.card(wakeFrame(OWN_CHAT, 12)), cells: 'no no no no no no no | no no no no' },
  { name: 'the owner\'s tap that opens a turn', types: ['button_clicked'], line: host => host.laneTap({ lane: 'stream', tapperUserId: OWNER }), cells: 'yes no yes no no yes no | yes yes yes yes' },
  { name: 'the owner\'s tap announced late', types: ['button_clicked'], line: host => host.laneTap({ lane: 'boot', tapperUserId: OWNER }), cells: 'yes no no no no no no | yes yes yes no' },
  { name: 'a question card the owner answered', types: ['ask_answered'], line: answered(true), cells: 'yes no yes no no yes no | yes yes yes yes' },
  { name: 'the reply overdue card for the owner\'s message', types: ['reply_overdue'], line: host => host.replyOverdue(), cells: 'yes no no no no no no | yes yes yes no' },
  { name: 'the owner\'s reaction', types: ['reaction'], line: raw('reaction', '[reaction] The owner reacted', { chat_id: String(OWN_CHAT) }), cells: 'yes no no no no no no | no no no no' },
  { name: 'a voice ask the server stamped as the owner\'s', types: ['voice_consult'], line: voice(false), cells: 'yes no yes no no yes no | no yes no no' },
  { name: 'a voice task the server stamped as the owner\'s', types: ['voice_task_dispatch'], line: voice(true), cells: 'yes no yes no no yes no | no yes no no' },
  // Only the ask's own turn is read-only: put into the owner's running turn, it leaves that turn as it was.
  { name: 'a read-only voice ask', types: ['voice_consult'], line: voice(false, 'read'), cells: 'yes no no no no no no | no no no no' },
  // ── a goal ─────────────────────────────────────────────────────────────────
  { name: 'the line of a goal written in the owner\'s turn', typed: true, before: host => { goalLine(host, true) }, line: () => `/goal ${CONDITION}`, cells: 'yes - yes yes no yes no | - yes yes no' },
  { name: 'the feedback of a goal written in the owner\'s turn', typed: true, before: host => { host.submit(goalLine(host, true)) }, line: () => FEEDBACK, cells: 'yes - yes yes no yes no | - yes yes no' },
  { name: 'a goal written in the owner\'s turn that goes on with no prompt', before: host => { host.submit(goalLine(host, true)) }, line: () => null, cells: '- yes - yes no - - | yes - yes no' },
  { name: 'a goal from elsewhere that goes on with no prompt', before: host => { goalLine(host, false) }, line: () => null, cells: '- no - no no - - | no - no no' },
  { name: 'a goal typed in the terminal that goes on with no prompt after the owner wrote', before: terminalGoal, line: () => null, cells: '- no - no no - - | no - no no' },
  { name: 'a goal from before a restart that goes on with no prompt after the owner wrote twice', before: peerGoalThenRestart, line: () => null, cells: '- no - no no - - | no - no no' },
  { name: 'the line of a goal from elsewhere', typed: true, line: host => goalLine(host, false), cells: 'no - no no no no no | - no no no' },
  { name: 'the feedback of a goal from elsewhere', typed: true, before: host => { goalLine(host, false) }, line: () => FEEDBACK.replace(CONDITION, OTHERS), cells: 'no - no no no no no | - no no no' },
  { name: 'feedback with no goal recorded', typed: true, line: () => FEEDBACK, cells: 'no - no no no no no | - - - -' },
  { name: 'the line that clears a goal', typed: true, line: () => '/goal clear', cells: 'no - no no no no no | - no no no' },
  { name: 'a mission check that names a passing goal at the Stop', line: host => { host.tracker.noteStopWords(); return null }, cells: '- no - no no - - | no - no no' },
  // ── a turn whose prompt line was lost (the doubt column has it before every other line) ─────────────────────────────
  { name: 'the reply overdue card behind a turn whose prompt line was lost', before: lostTurn, line: host => host.replyOverdue(), cells: '- no no no no no no | no no no no' },
  { name: 'the owner\'s message behind a turn whose prompt line was lost', before: lostTurn, line: host => host.card(ownerFrame('Draw a cat')), cells: '- no yes no no yes no | no yes yes yes' },
  // ── a doubt that is easy to miss ───────────────────────────────────────────
  { name: 'a mission check that speaks before the line of the owner\'s message is read', before: checkBeforeTheLine, line: () => null, cells: '- no - no no - - | no - no no' },
  { name: 'a prompt whose hook was killed, then the owner\'s message', line: killedThenOwner, cells: 'no no no no no no no | no no no no' },
  { name: 'the line of a goal from elsewhere, written again in the owner\'s turn', typed: true, line: goalWrittenTwice, cells: 'no - no no no no no | - no no no' },
  { name: 'the owner\'s goal replaced in the terminal, the transcript not read yet', before: goalReplacedUnread, line: () => null, cells: '- no - no no - - | no - no no' },
  { name: 'a wake set in a turn an email reached', before: wakeInMixedTurn, line: host => host.card(wakeFrame(OWN_CHAT, 12)), cells: 'no no no no no no no | no no no no' },
  { name: 'a wake set in the owner\'s own turn', before: async host => { await scheduleWake(host) }, line: host => host.card(wakeFrame(OWN_CHAT, 12)), cells: 'yes no yes no no yes no | no yes yes yes' },
  ...[true, false].flatMap(first => ([
    ['the turn card of a meeting', raw('meeting_turn_changed')],
    ['a voice task the server did not stamp', raw('voice_task_dispatch')],
    ['a tap no person made', host => host.laneTap({ lane: 'stream', tapperUserId: OWNER, humanPrincipal: false })],
    ['a line HOAI did not deliver', () => 'Check the queue and continue.'],
  ] as [string, (host: any) => string][]).map(([label, other]) => (
    { name: `one prompt: ${label} ${first ? 'before' : 'after'} the owner's message`, typed: true, before: queueBeside(other, first), line: (host: any) => host.queued, cells: 'no - no no no no no | - no no no' }))),
  // ── anyone and anything else ───────────────────────────────────────────────
  ...([
    ['an email', undefined, host => host.card(emailFrame('Some words'))],
    ['a shared person\'s message', undefined, host => host.card(recipientFrame('Some words'))],
    ['a peer agent\'s message', undefined, host => host.card(peerFrame('Some words'))],
    ['a room agent\'s message', undefined, host => host.card(roomAgentFrame('Some words'))],
    ['a tap on the owner\'s account that no person made', ['button_clicked'], host => host.laneTap({ lane: 'stream', tapperUserId: OWNER, humanPrincipal: false })],
    ['another person\'s tap', ['button_clicked'], host => host.laneTap({ lane: 'poll', tapperUserId: RECIPIENT })],
    ['words typed with a tap', ['button_clicked'], host => host.laneTap({ lane: 'stream', tapperUserId: OWNER, customText: 'Some words' })],
    ['a tap on a card this agent did not post', ['button_clicked'], host => host.laneTap({ lane: 'stream', tapperUserId: OWNER, posted: false })],
    ['a question card someone else answered', ['ask_answered'], answered(false)],
    ['a question card that was withdrawn', ['ask_withdrawn'], host => host.raw(privateTapCard({
      tracker: host.tracker, lane: 'ask', ownerUserId: OWNER, chatId: String(OWN_CHAT), messageId: 8101, tapperUserId: null, humanPrincipal: false,
      answeredAt: null, receivedAt: Date.now(), callbackData: '', customText: null, posted: false, content: '[ask_withdrawn] Some words',
    }), { event_type: 'ask_withdrawn' })],
    ['a card whose answer cannot be read', ['card_unreadable'], raw('card_unreadable')],
    ['another person\'s reaction', ['reaction'], raw('reaction', `[reaction] Someone reacted ${PRIVATE_UNTRACKED_TAG}`, { user_id: RECIPIENT, chat_id: String(OWN_CHAT) })],
    ['the reply overdue card for someone else\'s message', ['reply_overdue'], host => host.replyOverdue(RECIPIENT_CHAT, lastMessageId(), { ownerInbound: false })],
    ['a meeting line', ['meeting_message'], host => host.meeting('Some words')],
    ['a meeting invitation', ['meeting_invitation'], untracked('meeting_invitation')],
    ['the turn card of a meeting', ['meeting_turn_changed'], raw('meeting_turn_changed')],
    ['the catch up card of a meeting', ['meeting_state_resync'], raw('meeting_state_resync')],
    ['the end of a meeting', ['meeting_closed'], raw('meeting_closed')],
    ['an edited line of a meeting', ['message_edited'], untracked('message_edited')],
    ['the end of a peer conversation', ['peer_conversation_closed'], host => host.peerClose()],
    ['a voice task the server did not stamp', ['voice_task_dispatch'], raw('voice_task_dispatch')],
    // The owner's words, and no server stamp on them (lib/thread-handoff.ts).
    ['a message a thread handed over', ['thread_handoff'], raw('thread_handoff', '[Thread hand off 901/902: Do it here.]\n\nDraw a cat', { chat_id: String(OWN_CHAT), message_id: '902' })],
    ['a Stop pressed in the app', ['stop_turn'], raw('stop_turn')],
    ...['mission_cleared', 'mission_paused', 'mission_resumed', 'mission_started'].map(type => [`a notice: ${type}`, [type], raw(type)]),
    ...['boot_hello', 'agent_identity', 'liveness_probe', 'auth_rejected', 'jobs_stopped'].map(type => [`a notice: ${type}`, [type], raw(type)]),
    ['a card of a type this code does not know', undefined, raw('some_later_type')],
  ] as [string, string[] | undefined, Kind['line']][]).map(([name, types, line]) => ({ name, types, line, cells: 'no no no no no no no | no no no no' })),
  { name: 'a group summary in front of the owner\'s message', groups: true, cells: 'no no no no no no no | no no no no',
    line: host => { host.groupSummary('Some words'); return host.card(ownerFrame('Hi')) } },
  ...['<task-notification>background command finished</task-notification>', 'Check the queue and continue.', '/compact', '/model opus', `/goal ${CONDITION}`]
    .map(text => ({ name: `a prompt HOAI did not deliver: ${text.slice(0, 30)}`, typed: true, line: () => text, cells: 'no - no no no no no | - no no no' })),
]

const env = (host: any) => ({ BGOS_PLUGIN_STATE_DIR: host.root, CLAUDE_PROJECT_DIR: host.folder })
const base = (host: any) => ({ session_id: host.session, transcript_path: `${host.projectDir}/${host.session}.jsonl`, cwd: host.folder })
/** 'yes' when the call acts as the owner, by the daemon's rule and, for a helper, by the hook in front of it. */
function answer(host: any, helper?: string): string {
  if (helper && privateToolRefusal({ ...base(host), hook_event_name: 'PreToolUse', agent_id: helper, tool_name: `mcp__plugin_hoai_bgos__${MAKE_ASSIGNED_IMAGE}`, tool_input: {} }, env(host)) !== null) return 'no'
  const turn = admitted(host)
  return 'actingUserId' in turn && turn.actingUserId === OWNER ? 'yes' : 'no'
}

/** Bring a fresh agent into the state with this kind's line and ask. */
async function cell(t: any, kind: Kind, state: State): Promise<string> {
  const host: any = agentHost(t, { groups: kind.groups, voiceStamp: true })
  host.submit(host.card(ownerFrame('Hi')))
  assert.equal(answer(host), 'yes', 'control: the owner\'s turn before it')
  const goalGoesOn = state.startsWith('goal') || state === 'doubt'
  if (goalGoesOn) host.submit(goalLine(host, true))
  await kind.before?.(host)
  if (state === 'open') {
    const line = kind.line(host)
    if (kind.typed) host.submit(line)
    return answer(host)
  }
  host.stop()
  if (goalGoesOn && !kind.before) assert.equal(answer(host), 'yes', 'control: the owner\'s goal goes on')
  if (state === 'doubt') { lostTurn(host); host.stop() }
  const line = kind.line(host)
  if (state === 'idle' || state === 'goalIdle') return answer(host)
  if (line !== null) host.submit(line)
  if (state === 'prompt' || state === 'goalRun') return answer(host)
  if (state === 'helper' || state === 'later') {
    assert.equal(recordSubagentTurn({ ...base(host), hook_event_name: 'SubagentStart', agent_id: 'helper1' }, env(host)), true)
    if (state === 'helper') return answer(host, 'helper1')
  }
  host.stop()
  if (state === 'stop' || state === 'goalStop' || state === 'doubt') return answer(host)
  if (state === 'later') {
    host.submit(host.card(ownerFrame('Good morning')))
    assert.equal(answer(host), 'yes', 'control: the owner\'s next turn')
    return answer(host, 'helper1')
  }
  host.restart()
  const after = answer(host)
  for (const text of ['Good morning', 'What is new?']) { host.submit(host.card(ownerFrame(text))); host.stop() }
  host.submit(host.card(ownerFrame('Draw a cat')))
  assert.equal(answer(host), 'yes', 'the owner\'s own turns work again')
  // A goal of before the restart that goes on is nobody's here, whoever's it was, with or without its feedback.
  host.stop()
  assert.equal(answer(host), 'no', 'the goal of the life before goes on')
  host.submit(FEEDBACK)
  assert.equal(answer(host), 'no', 'the goal of the life before gives feedback')
  return after
}

for (const kind of KINDS) {
  test(`the table: ${kind.name}`, async t => {
    const expected = kind.cells.split(/[\s|]+/)
    assert.equal(expected.length, STATES.length, 'one answer per state')
    const found: string[] = []
    for (const [at, state] of STATES.entries()) found.push(expected[at] === '-' ? '-' : await cell(t, kind, state))
    assert.deepEqual(Object.fromEntries(STATES.map((state, at) => [state, found[at]])), Object.fromEntries(STATES.map((state, at) => [state, expected[at]])))
  })
}

test('every card type the daemon can push has a row', () => {
  const named = new Set(KINDS.flatMap(kind => kind.types ?? []))
  const sources = ['server.ts', ...readdirSync('lib').filter(name => /\.(ts|mjs)$/.test(name)).map(name => `lib/${name}`)]
  const pushed = new Set(sources.flatMap(path => [...readFileSync(path, 'utf8').matchAll(/\bevent_type: ?['"]([a-z_]+)['"]/g)].map(match => match[1]!)))
  const missions = /export type MissionNoticeKind =((?:\s*\| '[a-z_]+')+)/.exec(readFileSync('lib/mission-events.ts', 'utf8').replace(/\r\n/g, '\n'))
  assert.ok(missions, 'the mission notices were found')
  for (const match of missions[1]!.matchAll(/'([a-z_]+)'/g)) pushed.add(match[1]!)
  // lib/message-text.ts: the type of a stored row it reads, never of a card it pushes.
  pushed.delete('event')
  assert.ok(pushed.size >= 20, `the card types were found: ${[...pushed].join(', ')}`)
  assert.deepEqual([...pushed].filter(type => !named.has(type)), [])
})
