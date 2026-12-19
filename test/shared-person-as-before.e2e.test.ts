/**
 * WITH NOTHING SHARED AND EVERY SWITCH OFF, THIS BUILD IS 0.92.60.
 *
 * One long made up day, the same on both: messages (live, and read by the
 * poll after a dropped connection), edits, reactions, taps, groups, meetings,
 * side threads with another agent and permission requests, in an order drawn
 * from a fixed seed. The real server.ts of each version runs as a process
 * against its own pretend server. Everything each hands to Claude Code, every
 * permission answer, and everything each posts into a chat must be the same,
 * word for word and in the same order.
 *
 * Run with: npx tsx --test test/shared-person-as-before.e2e.test.ts
 */
import { test } from 'node:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'

import {
  ASSISTANT, BASELINE_SKIP, FRIEND, MEMBER, OWNER,
  answerRow, edit, liveMessage, postButtons, react, say, startDaemon, startPretendServer, storedMessage, unpackBaseline, until,
  type Daemon, type Note, type PretendServer,
} from './helpers/shared-agent-daemon.ts'

const OWNER_CHAT = 501
const OWNER_CHAT_TWO = 502
const GROUP = 701
const SEATED = 702
const UNLISTED = 703
const SIDE_THREAD = 751
const MEETING = 801
const UNKNOWN = 901
const STEPS = 170
const SEED = 20261219

const INBOX = [
  { id: OWNER_CHAT, assistantId: ASSISTANT, kind: 'main', userId: OWNER },
  { id: OWNER_CHAT_TWO, assistantId: ASSISTANT, kind: 'main', userId: OWNER },
  { id: GROUP, assistantId: ASSISTANT, kind: 'group', userId: MEMBER },
  { id: SIDE_THREAD, assistantId: ASSISTANT, kind: 'a2a' },
]

/** A small fixed sequence of numbers: the same day on both versions, every time. */
function dice(seed: number): (sides: number) => number {
  let state = seed >>> 0
  return (sides) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 2 ** 32) * sides)
  }
}

const PLACES = [
  { chatId: OWNER_CHAT, by: OWNER, standing: 'owner' },
  { chatId: OWNER_CHAT_TWO, by: OWNER, standing: 'owner' },
  { chatId: GROUP, by: MEMBER, standing: 'room_member' },
  { chatId: GROUP, by: OWNER, standing: 'owner' },
  { chatId: SEATED, by: MEMBER, standing: 'room_member' },
  { chatId: UNLISTED, by: FRIEND, standing: 'room_member' },
  { chatId: UNKNOWN, by: MEMBER, standing: undefined },
]

interface Day { files: string[]; disk: { permissions: string[]; cards: unknown }; calls: string[]; cursors: unknown; heard: string[]; posted: string[]; answers: string[]; steps: Record<string, number>; missing: string[] }

async function liveThroughTheDay(server: PretendServer, daemon: Daemon): Promise<Day> {
  const roll = dice(SEED)
  const steps: Record<string, number> = {}
  const missing: string[] = []
  const answers: string[] = []
  const written: Array<{ id: number; chatId: number; by: string }> = []
  let lastNote: Note | null = null
  const find = (chatId: number, id: number, event?: string) => daemon.notes.filter((n) => Number(n.meta.chat_id) === chatId && Number(n.meta.message_id) === id && (event === undefined || n.meta.event_type === event)).at(-1)
  const heard = async (what: string, chatId: number, id: number, event?: string, ms = 20_000) => {
    await until(() => find(chatId, id, event) !== undefined, what, ms).catch(() => { missing.push(`${what} ${id} in ${chatId}`) })
    return find(chatId, id, event) ?? null
  }

  const things: Record<string, () => Promise<void>> = {
    message: async () => {
      const place = PLACES[roll(PLACES.length)]!
      const id = server.nextId()
      say(server, { ...place, id, text: `message ${id}\nwith a second line` })
      written.push({ id, chatId: place.chatId, by: place.by })
      lastNote = await heard('message', place.chatId, id)
    },
    edit: async () => {
      const target = written.splice(roll(written.length), 1)[0]
      if (!target) return things.message!()
      edit(server, { ...target, text: `message ${target.id}, corrected` })
      await heard('edit', target.chatId, target.id, 'message_edited')
    },
    reaction: async () => {
      const place = PLACES[roll(PLACES.length - 1)]!
      const id = server.nextId()
      react(server, { id, chatId: place.chatId, by: place.by, standing: place.standing! })
      await heard('reaction', place.chatId, id, 'reaction')
    },
    tap: async () => {
      const place = PLACES[roll(2)]!
      const card = await postButtons(server, daemon, place.chatId, `Question number ${server.rows.length}?`)
      answerRow(card, roll(2), place.by, place.standing!)
      await heard('tap', place.chatId, card.id, undefined, 60_000)
    },
    meeting: async () => {
      const id = server.nextId()
      const by = roll(2) === 0 ? OWNER : MEMBER
      const meeting = { meetingId: 31, title: 'Plan', yourTurn: true, senderName: 'Sample Person', senderType: 'user', participants: [{ assistantId: ASSISTANT, name: 'Agent' }] }
      server.emit('inbound_message', liveMessage({ id, chatId: MEETING, by, standing: by === OWNER ? 'owner' : 'room_member', text: `said ${id}`, extra: { meetingContext: meeting } }))
      server.emit('meeting_message', { meetingId: 31, chatId: MEETING, messageId: id, userId: OWNER, text: `said ${id}`, yourTurnFor: [ASSISTANT], senderName: 'Sample Person', senderType: 'user', files: [] })
      lastNote = await heard('meeting', MEETING, id)
    },
    'side thread': async () => {
      const id = server.nextId()
      const origin = { assistantId: 5151, name: 'Sample Agent', userId: FRIEND, peerConversationId: 9100 + roll(3) }
      server.emit('inbound_message', {
        assistantId: ASSISTANT, userId: OWNER, chatId: SIDE_THREAD, messageId: id, text: `from an agent ${id}`, files: [], messageType: 'standard',
        senderType: 'agent', agentOrigin: origin, peer_conversation_id: origin.peerConversationId, turn_state: roll(2) === 0 ? 'expecting_reply' : 'final',
      })
      lastNote = await heard('side thread', SIDE_THREAD, id)
    },
    permission: async () => {
      if (!lastNote) return things.message!()
      server.tapCards = roll(4) === 0 ? 2 : 0
      await daemon.beginTurn(lastNote)
      const id = await daemon.askPermission('Bash', `{"command":"ls folder-${answers.length}"}`)
      await until(() => daemon.verdicts.some((v) => v.request_id === id), 'an answer', 30_000).catch(() => { missing.push(`permission ${id}`) })
      answers.push(`${lastNote.meta.chat_id}: ${daemon.verdicts.filter((v) => v.request_id === id).map((v) => v.behavior).join()}`)
    },
    'while away': async () => {
      const before = server.connections()
      server.holdConnections(true)
      server.cut()
      await until(() => server.connected() === 0, 'the connection to drop')
      const missed = [OWNER_CHAT, OWNER_CHAT_TWO, GROUP].map((chatId) => {
        const id = server.nextId()
        server.rows.push(storedMessage({ id, chatId, by: chatId === GROUP ? MEMBER : OWNER, text: `written while away ${id}` }))
        return { id, chatId }
      })
      server.holdConnections(false)
      await until(() => server.connections() > before, 'the daemon to reconnect', 60_000)
      for (const { id, chatId } of missed) await heard('while away', chatId, id, undefined, 60_000)
    },
  }
  // Mostly talk; the rarer things spread over the day.
  const mix = ['message', 'message', 'message', 'message', 'edit', 'reaction', 'reaction', 'meeting', 'side thread', 'message', 'reaction', 'meeting']
  for (let step = 1; step <= STEPS; step += 1) {
    const kind = step % 57 === 0 ? 'while away' : step % 11 === 0 ? 'permission' : step % 19 === 0 ? 'tap' : mix[roll(mix.length)]!
    steps[kind] = (steps[kind] ?? 0) + 1
    await things[kind]!()
  }
  // What was said last has been heard, so nothing late is left out.
  const last = server.nextId()
  say(server, { id: last, chatId: OWNER_CHAT, by: OWNER, standing: 'owner', text: 'good night' })
  await heard('the last message', OWNER_CHAT, last)
  // Notification and persistence are independent. Compare both installations
  // after the periodic flush that includes the last message.
  await until(() => readCursors(daemon)[OWNER_CHAT] >= last, 'the final cursor flush', 20_000)
  return {
    // Rows read by one poll of several chats have no order between the chats: sort by chat, keep each chat's own order.
    ...dayFootprint(server, daemon),
    heard: byChat(daemon.notes.map((n) => ({ chat: Number(n.meta.chat_id ?? 0), line: plain(`${JSON.stringify(sorted(n.meta))}\n${n.content}`) }))),
    posted: byChat(server.sent.filter((s) => s.path === 'messages' || s.path === 'send-message').map((s) => ({ chat: Number(s.body.chatId), line: plain(`${s.path} ${JSON.stringify(sorted(s.body))}`) }))),
    answers, steps, missing,
  }
}

function readCursors(daemon: Daemon) {
  const path = join(daemon.root, 'home', '.bgos-plugin-state', String(ASSISTANT), 'chat-cursors.json')
  return JSON.parse(readFileSync(path, 'utf8')).cursors
}

function dayFootprint(server: PretendServer, daemon: Daemon) {
  const home = join(daemon.root, 'home')
  const relative = readdirSync(home, { recursive: true }).map(String)
    .filter(path => /^\.(bgos-|claude[/\\])/.test(path) && statSync(join(home, path)).isFile())
  const normalized = (path: string) => plain(path).replace(/shared-agent-[a-zA-Z0-9]+/g, 'shared-agent-home').replace(/\b\d{5,}\b/g, 'n')
  const files = relative.map(normalized).sort()
  const permissions = relative.map(path => normalized(path) + ' ' + (statSync(join(home, path)).mode & 0o777).toString(8)).sort()
  const open = join(home, '.bgos-plugin-state', String(ASSISTANT), 'open-cards.json')
  const cards = JSON.parse(plain(readFileSync(open, 'utf8')))
  const cursors = readCursors(daemon)
  const calls = server.requests.map(path => plain(path).replace(/\/\d+(?=\/|$)/g, '/id'))
  return { files, calls, cursors, disk: { permissions, cards } }
}

const sorted = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)))

const byChat = (rows: Array<{ chat: number; line: string }>): string[] =>
  rows.map((row, at) => ({ ...row, at })).sort((a, b) => a.chat - b.chat || a.at - b.at).map((row) => row.line)

/**
 * A message can be read by the poll a moment before the socket hands it over,
 * on either version: the note then says `poll`, and lacks the sender's standing,
 * which this pretend server puts on live rows only. Where the two versions got
 * the same row by different roads, those words are left out on both sides.
 * Every other line is compared word for word.
 */
function bySameRoad(now: string[], before: string[]): [string[], string[]] {
  const road = (line: string | undefined) => /"transport":"(\w+)"/.exec(line ?? '')?.[1]
  const without = (line: string) => line.replace(/"(transport|sender_display_name|sender_relationship)":"[^"]*",/g, '')
  const differs = (at: number) => road(now[at]) !== road(before[at])
  return [now.map((line, at) => (differs(at) ? without(line) : line)), before.map((line, at) => (differs(at) ? without(line) : line))]
}

/** Without what is different on every run: the clock and the one time tokens. */
function plain(text: string): string {
  return text
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, '<time>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<id>')
    .replace(/\b[0-9a-f]{32,}\b/g, '<token>')
}

test('a long day with nothing shared: the same notes, the same cards and the same answers as 0.92.60', { skip: BASELINE_SKIP, timeout: 240_000 }, async () => {
  const baseline = unpackBaseline()
  const day = async (pluginRoot?: string): Promise<Day> => {
    const server = await startPretendServer({ inbox: INBOX.map((row) => ({ ...row })) })
    server.seats = [{ id: SEATED, kind: 'room' }]
    try {
      const daemon = await startDaemon(server, { pluginRoot })
      try {
        return await liveThroughTheDay(server, daemon)
      } finally {
        await daemon.stop()
      }
    } finally {
      await server.close()
    }
  }
  try {
    const [now, before] = await Promise.all([day(), day(baseline.root)])
    for (const day of [before, now]) console.log(JSON.stringify({ steps: day.steps, notes: day.heard.length, posts: day.posted.length, answers: day.answers.length, files: day.files, calls: Object.fromEntries([...new Set(day.calls)].map(c => [c, day.calls.filter(v => v === c).length])), cursors: day.cursors }))
    // The only additional read confirms the switch at startup and reconnect.
    const routes = new Set(before.calls)
    routes.add('GET integrations/lanes/state')
    assert.deepEqual([...new Set(now.calls)].sort(), [...routes].sort())
    assert.deepEqual(now.files, before.files)
    assert.deepEqual(now.cursors, before.cursors)
    assert.deepEqual(now.disk, before.disk)
    assert.deepEqual(now.calls.filter(c => !c.startsWith('GET ')).sort(), before.calls.filter(c => !c.startsWith('GET ')).sort())
    assert.deepEqual(before.missing, [], '0.92.60 hears the whole day')
    assert.deepEqual(now.missing, [], 'and so does this build')
    // Every step but a permission request gives a note.
    assert.ok(now.heard.length >= STEPS - now.steps.permission!, `${now.heard.length} notes for ${STEPS} steps`)
    for (const kind of ['message', 'edit', 'reaction', 'tap', 'meeting', 'side thread', 'permission', 'while away']) assert.ok((now.steps[kind] ?? 0) >= 2, `the day has ${kind}`)
    assert.deepEqual(now.steps, before.steps)
    assert.deepEqual(now.answers, before.answers)
    assert.deepEqual(now.posted, before.posted)
    const [heardNow, heardBefore] = bySameRoad(now.heard, before.heard)
    assert.deepEqual(heardNow, heardBefore)
    assert.ok(heardNow.filter((line) => line.includes('"transport":"ws"')).length > STEPS / 3, 'most of the day came live on both and was compared whole')
  } finally {
    baseline.remove()
  }
})
