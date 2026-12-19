/**
 * NOBODY'S MESSAGE GETS LOST ON A SHARED AGENT.
 *
 * The real server.ts runs as a process against a pretend server, on this build
 * and on 0.92.58, and the same people do the same things. Each row of the
 * table is one thing a person does and whether Claude Code hears it, how many
 * times:
 *
 *   - with person lanes off, both versions hear exactly the same;
 *   - with person lanes on, a friend's private message, edit, reaction and tap
 *     are their own lane's, and never reach the owner's session;
 *   - the first message of a new meeting, and of a group the agent has not
 *     listed yet, is heard once, lanes off and on;
 *   - lanes switched off while the daemon runs count as off from the next row
 *     that comes without a lane, live or by the poll;
 *   - a permission request gives its card in the owner's main chat, whoever's
 *     turn it is and wherever, and auto approve answers as before;
 *   - a message nobody can place is delivered and logged, never dropped.
 *
 * Run with: npx tsx --test test/shared-person-delivery.e2e.test.ts
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'

import {
  ASSISTANT, BASELINE_SKIP, DAEMON_SKIP, FRIEND, LANES_SKIP, MEMBER, OWNER,
  answerRow, edit, liveMessage, postButtons, react, say, startDaemon, startPretendServer, storedMessage, unpackBaseline, until,
  type Daemon, type Note, type PretendServer, type Said,
} from './helpers/shared-agent-daemon.ts'

const OWNER_CHAT = 501
const FRIEND_CHAT = 601
const GROUP_LISTED = 701
const GROUP_SEATED = 702
const GROUP_NEW = 703
const GROUP_NEW_FRAMED = 704
const MEETING_CHAT = 801
const UNKNOWN_CHAT = 901

const INBOX = [
  { id: OWNER_CHAT, assistantId: ASSISTANT, kind: 'main', userId: OWNER },
  { id: FRIEND_CHAT, assistantId: ASSISTANT, kind: 'main', userId: FRIEND },
  { id: GROUP_LISTED, assistantId: ASSISTANT, kind: 'group', userId: MEMBER },
]

const about = (notes: Note[], chatId: number, messageId: number, event?: string) =>
  notes.filter((n) => Number(n.meta.chat_id) === chatId && Number(n.meta.message_id) === messageId && (event === undefined || n.meta.event_type === event))

/** A message of the owner's that must arrive: what was sent before it has been handled when it does. */
async function barrier(server: PretendServer, daemon: Daemon, lane?: string): Promise<void> {
  const id = server.nextId()
  say(server, { id, chatId: OWNER_CHAT, by: OWNER, standing: 'owner', text: `marker ${id}`, ...(lane ? { lane } : {}) })
  await until(() => about(daemon.notes, OWNER_CHAT, id).length > 0, `the owner's marker ${id}`)
}

/** Store rows while the live connection is down, then let the daemon come back: only the poll can bring them. */
async function whileAway(server: PretendServer, change: () => void): Promise<void> {
  const before = server.connections()
  server.holdConnections(true)
  server.cut()
  await until(() => server.connected() === 0, 'the connection to drop')
  change()
  server.holdConnections(false)
  await until(() => server.connections() > before, 'the daemon to reconnect', 60_000)
}

type Heard = Record<string, number>

/** Everything the table says, once, on one daemon. `lanes`: the stamps the server adds while lanes run. */
async function runTable(server: PretendServer, daemon: Daemon, lanes: boolean): Promise<Heard> {
  const owner = lanes ? { lane: 'owner' } : {}
  const friend = lanes ? { lane: `person:${FRIEND}` } : {}
  const said = (m: Omit<Said, 'id'>): number => {
    const id = server.nextId()
    say(server, { ...m, id })
    return id
  }
  const rows: Array<{ name: string; count: () => number }> = []
  /** One row of the table: wait until it was heard (or long enough that it will not be). Everything is counted at the end, so a late double shows. */
  const row = async (name: string, chatId: number, id: number, event?: string, ms = 8_000): Promise<void> => {
    const count = () => about(daemon.notes, chatId, id).filter((n) => event ? n.meta.event_type === event : !['message_edited', 'reaction'].includes(n.meta.event_type ?? '')).length
    rows.push({ name, count })
    await until(() => count() > 0, name, ms).catch(() => {})
  }

  // The owner, in their own chat.
  await row('owner message, live', OWNER_CHAT, said({ chatId: OWNER_CHAT, by: OWNER, standing: 'owner', text: 'owner asks', ...owner }))

  // The friend, in their private chat.
  const friendLive = said({ chatId: FRIEND_CHAT, by: FRIEND, standing: 'shared_recipient', text: 'friend asks', extra: { isSharedRecipient: true, shareOwnerUserId: OWNER }, ...friend })
  await row('friend message, live', FRIEND_CHAT, friendLive)
  edit(server, { id: friendLive, chatId: FRIEND_CHAT, by: FRIEND, text: 'friend asks again', ...friend })
  await row('friend edit, live', FRIEND_CHAT, friendLive, 'message_edited')
  const friendReacted = server.nextId()
  react(server, { id: friendReacted, chatId: FRIEND_CHAT, by: FRIEND, standing: 'shared_recipient', ...friend })
  await row('friend reaction', FRIEND_CHAT, friendReacted, 'reaction')

  // Missed by the live connection, read by the poll.
  let ownerMissed = 0
  let friendMissed = 0
  await whileAway(server, () => {
    ownerMissed = server.nextId()
    server.rows.push(storedMessage({ id: ownerMissed, chatId: OWNER_CHAT, by: OWNER, text: 'owner, while away', ...owner }))
    // While lanes run the server keeps a person's row out of the owner's poll.
    friendMissed = server.nextId()
    if (!lanes) server.rows.push(storedMessage({ id: friendMissed, chatId: FRIEND_CHAT, by: FRIEND, text: 'friend, while away' }))
  })
  await row('owner message, poll', OWNER_CHAT, ownerMissed, undefined, 30_000)
  if (!lanes) await row('friend message, poll', FRIEND_CHAT, friendMissed, undefined, 15_000)

  // Taps on the agent's own buttons.
  const ownerCard = await postButtons(server, daemon, OWNER_CHAT, 'Shall I start, owner?')
  answerRow(ownerCard, 0, OWNER, 'owner')
  await row('owner tap', OWNER_CHAT, ownerCard.id, undefined, 30_000)
  if (!lanes) {
    const friendCard = await postButtons(server, daemon, FRIEND_CHAT, 'Shall I start, friend?')
    answerRow(friendCard, 0, FRIEND, 'shared_recipient')
    await row('friend tap', FRIEND_CHAT, friendCard.id, undefined, 15_000)
  }

  // Groups: listed by the inbox, listed by seats, and not listed at all yet.
  const groups: Array<[string, number, Record<string, unknown>]> = [
    ['group listed by the inbox', GROUP_LISTED, {}],
    ['group listed by seats', GROUP_SEATED, {}],
    ['group not listed yet', GROUP_NEW, {}],
    ['group not listed yet, with its frame', GROUP_NEW_FRAMED, { groupContext: { chatKind: 'room' } }],
  ]
  for (const [name, chatId, extra] of groups) {
    for (const which of ['first', 'second']) {
      await row(`${name}, ${which} message`, chatId, said({ chatId, by: MEMBER, standing: 'room_member', text: `${which} in a ${name}`, extra, ...owner }))
    }
    const id = server.nextId()
    react(server, { id, chatId, by: MEMBER, standing: 'room_member', ...owner })
    await row(`${name}, reaction`, chatId, id, 'reaction')
  }

  // A meeting the agent first learns of from this message: the live copy, then the meeting's own broadcast of it.
  for (const which of ['one', 'two']) {
    const id = server.nextId()
    const meeting = { meetingId: 31, title: 'Plan', yourTurn: true, senderName: 'Sample Member', senderType: 'user', participants: [{ assistantId: ASSISTANT, name: 'Agent' }] }
    server.emit('inbound_message', liveMessage({ id, chatId: MEETING_CHAT, by: MEMBER, standing: 'room_member', text: `meeting ${id}`, extra: { meetingContext: meeting }, ...owner }))
    server.emit('meeting_message', { meetingId: 31, chatId: MEETING_CHAT, messageId: id, userId: OWNER, text: `meeting ${id}`, yourTurnFor: [ASSISTANT], senderName: 'Sample Member', senderType: 'user', files: [], ...owner })
    await row(`new meeting, message ${which}`, MEETING_CHAT, id)
  }

  // A chat nobody has told the agent about, and a writer the server gives no standing for.
  await row('a person in a chat nobody listed', UNKNOWN_CHAT, said({ chatId: UNKNOWN_CHAT, by: MEMBER, text: 'who is this for', ...owner }))
  await barrier(server, daemon, lanes ? 'owner' : undefined)
  return Object.fromEntries(rows.map(({ name, count }) => [name, count()]))
}

const EVERYTHING_OFF: Heard = {
  'owner message, live': 1,
  'friend message, live': 1,
  'friend edit, live': 1,
  'friend reaction': 1,
  'owner message, poll': 1,
  'friend message, poll': 1,
  'owner tap': 1,
  'friend tap': 1,
  'group listed by the inbox, first message': 1,
  'group listed by the inbox, second message': 1,
  'group listed by the inbox, reaction': 1,
  'group listed by seats, first message': 1,
  'group listed by seats, second message': 1,
  'group listed by seats, reaction': 1,
  'group not listed yet, first message': 1,
  'group not listed yet, second message': 1,
  'group not listed yet, reaction': 1,
  'group not listed yet, with its frame, first message': 1,
  'group not listed yet, with its frame, second message': 1,
  'group not listed yet, with its frame, reaction': 1,
  'new meeting, message one': 1,
  'new meeting, message two': 1,
  'a person in a chat nobody listed': 1,
}

const { 'friend message, poll': _poll, 'friend tap': _tap, ...SHARED_ROWS } = EVERYTHING_OFF
const EVERYTHING_ON: Heard = { ...SHARED_ROWS, 'friend message, live': 0, 'friend edit, live': 0, 'friend reaction': 0 }

/** Claude Code asks for a permission in a turn somebody started: which chat gets the owner's card, and what is answered. */
async function runPermissions(server: PretendServer, daemon: Daemon, lanes: boolean): Promise<Record<string, string>> {
  const answers: Record<string, string> = {}
  const owner = lanes ? { lane: 'owner' } : {}
  server.tapCards = 0
  const turns: Array<[string, Omit<Said, 'id' | 'text'>]> = [
    ['the owner, in their own chat', { chatId: OWNER_CHAT, by: OWNER, standing: 'owner' }],
    ['the owner, in a group', { chatId: GROUP_LISTED, by: OWNER, standing: 'owner' }],
    ['the owner, in a group not listed yet', { chatId: GROUP_NEW, by: OWNER, standing: 'owner' }],
    ['the owner, in a chat not listed yet', { chatId: UNKNOWN_CHAT, by: OWNER, standing: 'owner' }],
    ['a member, in a group', { chatId: GROUP_LISTED, by: MEMBER, standing: 'room_member' }],
    ['a member, in a group not listed yet', { chatId: GROUP_NEW, by: MEMBER, standing: 'room_member' }],
    ...(lanes ? [] : [['the friend, in their own chat', { chatId: FRIEND_CHAT, by: FRIEND, standing: 'shared_recipient' }]] as Array<[string, Omit<Said, 'id' | 'text'>]>),
  ]
  for (const [name, turn] of turns) {
    const id = server.nextId()
    say(server, { ...turn, ...owner, id, text: 'please list the files' })
    await until(() => about(daemon.notes, turn.chatId, id).length > 0, `${name}: the message`)
    await daemon.beginTurn(about(daemon.notes, turn.chatId, id)[0]!)
    const cardsBefore = cards(server).length
    const request = await daemon.askPermission('Bash', '{"command":"ls"}')
    await until(() => daemon.verdicts.some((v) => v.request_id === request), `${name}: an answer`)
    const posted = cards(server).slice(cardsBefore).map((s) => `card in ${s.body.chatId}, `).join('')
    answers[name] = posted + daemon.verdicts.filter((v) => v.request_id === request).map((v) => v.behavior).join()
  }
  return answers
}

const cards = (server: PretendServer) => server.sent.filter((s) => s.path === 'messages' && s.body.messageType === 'approval_request')

const allOf = (answer: string, friend: boolean): Record<string, string> => Object.fromEntries([
  'the owner, in their own chat', 'the owner, in a group', 'the owner, in a group not listed yet', 'the owner, in a chat not listed yet',
  'a member, in a group', 'a member, in a group not listed yet', ...(friend ? ['the friend, in their own chat'] : []),
].map((name) => [name, answer]))

async function withDaemon<T>(opts: { lanesOn?: boolean; pluginRoot?: string; seats?: boolean; namedRows?: boolean; autoApprove?: boolean }, body: (server: PretendServer, daemon: Daemon) => Promise<T>): Promise<T> {
  const inbox = opts.namedRows === false ? INBOX.map(({ userId: _user, ...row }) => row) : INBOX
  const server = await startPretendServer({ inbox: inbox.map((row) => ({ ...row })), lanesOn: opts.lanesOn })
  if (opts.seats !== false) server.seats = [{ id: GROUP_SEATED, kind: 'room' }]
  try {
    const daemon = await startDaemon(server, { pluginRoot: opts.pluginRoot, autoApprove: opts.autoApprove })
    try {
      return await body(server, daemon)
    } finally {
      await daemon.stop()
    }
  } finally {
    await server.close()
  }
}

describe('a shared agent hears everybody', { concurrency: 2 }, () => {
  test('lanes off: this build hears every row of the table', { skip: DAEMON_SKIP, timeout: 200_000 }, async () => {
    assert.deepEqual(await withDaemon({}, (s, d) => runTable(s, d, false)), EVERYTHING_OFF)
  })

  test('lanes off, an older server that names no user and has no seats route: every row too', { skip: DAEMON_SKIP, timeout: 200_000 }, async () => {
    assert.deepEqual(await withDaemon({ seats: false, namedRows: false }, (s, d) => runTable(s, d, false)), EVERYTHING_OFF)
  })

  test('lanes off: 0.92.58 hears exactly the same', { skip: BASELINE_SKIP, timeout: 200_000 }, async () => {
    const baseline = unpackBaseline()
    try {
      assert.deepEqual(await withDaemon({ pluginRoot: baseline.root }, (s, d) => runTable(s, d, false)), EVERYTHING_OFF)
    } finally {
      baseline.remove()
    }
  })

  test("lanes on: the friend's private chat is their own lane's, and everybody else is heard", { skip: LANES_SKIP, timeout: 200_000 }, async () => {
    assert.deepEqual(await withDaemon({ lanesOn: true }, (s, d) => runTable(s, d, true)), EVERYTHING_ON)
  })
})

describe("a permission request gives its card in the owner's main chat", { concurrency: 2 }, () => {
  for (const autoApprove of [false, true]) {
    const name = autoApprove ? 'auto approve on, every turn is answered without a card' : 'every turn gets its card there'
    const answer = autoApprove ? 'allow' : `card in ${OWNER_CHAT}, allow`
    test(`lanes off: ${name}`, { skip: DAEMON_SKIP, timeout: 120_000 }, async () => {
      assert.deepEqual(await withDaemon({ autoApprove }, (s, d) => runPermissions(s, d, false)), allOf(answer, true))
    })
    test(`0.92.58: ${name}`, { skip: BASELINE_SKIP, timeout: 120_000 }, async () => {
      const baseline = unpackBaseline()
      try {
        assert.deepEqual(await withDaemon({ autoApprove, pluginRoot: baseline.root }, (s, d) => runPermissions(s, d, false)), allOf(answer, true))
      } finally {
        baseline.remove()
      }
    })
    test(`lanes on: ${name}`, { skip: LANES_SKIP, timeout: 120_000 }, async () => {
      assert.deepEqual(await withDaemon({ autoApprove, lanesOn: true }, (s, d) => runPermissions(s, d, true)), allOf(answer, false))
    })
  }
})

describe('the stricter rule counts only where lanes really run', { concurrency: 2 }, () => {
  test("lanes on: an unstamped row in the friend's known private chat stays out, and one nobody can place is delivered and logged", { skip: LANES_SKIP, timeout: 120_000 }, async () => {
    await withDaemon({ lanesOn: true }, async (server, daemon) => {
      const friends = server.nextId()
      const nobodys = server.nextId()
      server.emit('inbound_message', liveMessage({ id: friends, chatId: FRIEND_CHAT, by: FRIEND, standing: 'shared_recipient', text: 'no stamp' }))
      server.emit('inbound_message', liveMessage({ id: nobodys, chatId: UNKNOWN_CHAT, by: MEMBER, text: 'nobody knows' }))
      await barrier(server, daemon, 'owner')
      assert.equal(about(daemon.notes, FRIEND_CHAT, friends).length, 0)
      assert.match(daemon.log(), new RegExp(`lane_refused socket message ${friends}`))
      assert.equal(about(daemon.notes, UNKNOWN_CHAT, nobodys).length, 1)
      assert.match(daemon.log(), new RegExp(`lane_unsure socket message ${nobodys}`))
    })
  })

  test('lanes switched off on the server while the daemon runs: the friend is heard again after the next connection', { skip: LANES_SKIP, timeout: 120_000 }, async () => {
    await withDaemon({ lanesOn: true }, async (server, daemon) => {
      server.lanesOn = false
      let missed = 0
      await whileAway(server, () => {
        missed = server.nextId()
        server.rows.push(storedMessage({ id: missed, chatId: FRIEND_CHAT, by: FRIEND, text: 'friend, after the switch' }))
      })
      await until(() => about(daemon.notes, FRIEND_CHAT, missed).length > 0, "the friend's message after lanes went off")
      const live = server.nextId()
      say(server, { id: live, chatId: FRIEND_CHAT, by: FRIEND, standing: 'shared_recipient', text: 'and live' })
      await barrier(server, daemon)
      assert.equal(about(daemon.notes, FRIEND_CHAT, missed).length, 1)
      assert.equal(about(daemon.notes, FRIEND_CHAT, live).length, 1)
    })
  })
})
