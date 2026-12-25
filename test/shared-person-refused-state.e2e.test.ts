/**
 * WHEN THE SERVER WILL NOT SAY WHETHER SHARING IS ON.
 *
 * The real server.ts runs as a process against a pretend server.
 *
 *   - An account key connection can never run a private session, so it asks
 *     nothing and hears a share recipient at once, as before private sessions.
 *   - A paired agent whose question is refused (401 or 403) keeps the message
 *     waiting while the refusal may still pass. Once the refusal lasts, and
 *     the server never said that sharing is on, the message is read from the
 *     server and heard.
 *   - After the server said that sharing is on, a refusal never opens a
 *     private message to the owner's session, also not after a restart.
 *   - A reaction that is taken back is heard, in the owner's session and in
 *     the person's own.
 *   - A message that waited in a chat the inbox does not list leaves no saved
 *     read position, as a live one never does.
 *   - A wake starts a private session only where this computer can run one.
 *
 * Run with: npx tsx --test test/shared-person-refused-state.e2e.test.ts
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  ASSISTANT, DAEMON_SKIP, FRIEND, LANES_SKIP, MEMBER, OWNER,
  liveMessage, postButtons, react, say, startDaemon, startPretendServer, storedMessage, until,
  type Daemon, type PretendServer,
} from './helpers/shared-agent-daemon.ts'

const OWNER_CHAT = 501
const FRIEND_CHAT = 601
const UNLISTED_CHAT = 901
const INBOX = [
  { id: OWNER_CHAT, assistantId: ASSISTANT, kind: 'main', userId: OWNER },
  { id: FRIEND_CHAT, assistantId: ASSISTANT, kind: 'main', userId: FRIEND },
]
const pause = (ms: number) => new Promise((ok) => setTimeout(ok, ms))
const refuse = (status: number): PretendServer['stateReply'] => (_req, res) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end('{"message":"refused"}')
}
const heard = (daemon: Daemon, chatId: number) => daemon.notes.filter((n) => Number(n.meta.chat_id) === chatId).map((n) => Number(n.meta.message_id))
const asked = (server: PretendServer) => server.requests.filter((r) => r === 'GET integrations/lanes/state').length
const fromFriend = (id: number) => ({ id, chatId: FRIEND_CHAT, by: FRIEND, standing: 'shared_recipient', text: `friend asks ${id}` })

async function rig(t: { after: (fn: () => Promise<void>) => void }, opts: { status?: number; lanesOn?: boolean; accountKey?: boolean; tooOldForLanes?: boolean } = {}) {
  const server = await startPretendServer({ inbox: INBOX.map((row) => ({ ...row })), lanesOn: opts.lanesOn })
  if (opts.status) server.stateReply = refuse(opts.status)
  const r = { server, daemon: null as unknown as Daemon }
  t.after(async () => { await r.daemon?.stop(); await server.close() })
  r.daemon = await startDaemon(server, { accountKey: opts.accountKey, tooOldForLanes: opts.tooOldForLanes, cursors: { [OWNER_CHAT]: 900, [FRIEND_CHAT]: 900 } })
  return r
}

describe('a refused sharing question', { concurrency: 2 }, () => {
  test('an account key connection hears a share recipient at once and never asks', { skip: DAEMON_SKIP, timeout: 90_000 }, async (t) => {
    const { server, daemon } = await rig(t, { status: 401, accountKey: true })
    say(server, fromFriend(1001))
    await until(() => heard(daemon, FRIEND_CHAT).includes(1001), "the friend's message", 4_000)
    assert.deepEqual(heard(daemon, FRIEND_CHAT), [1001])
    assert.equal(asked(server), 0)
  })

  for (const status of [401, 403]) {
    test(`a lasting ${status} on an agent that never shared: every message is heard once, in order`, { skip: DAEMON_SKIP, timeout: 90_000 }, async (t) => {
      const { server, daemon } = await rig(t, { status })
      for (const id of [1001, 1002]) say(server, fromFriend(id))
      await until(() => heard(daemon, FRIEND_CHAT).includes(1002), "the friend's messages", 20_000)
      // The answer stands for the next one too, also on a new connection.
      const before = server.connections()
      server.cut()
      await until(() => server.connections() > before && server.connected() === 1, 'the daemon to reconnect', 30_000)
      say(server, fromFriend(1003))
      await until(() => heard(daemon, FRIEND_CHAT).includes(1003), 'the message after a reconnect', 4_000)
      assert.deepEqual(heard(daemon, FRIEND_CHAT), [1001, 1002, 1003])
      assert.ok(!existsSync(join(daemon.root, 'home', '.bgos-agent', String(ASSISTANT), 'lane-delivery', `${FRIEND_CHAT}.wait`)))
    })

    test(`a ${status} after the server said sharing is on never opens a private message, also after a restart`, { skip: LANES_SKIP, timeout: 120_000 }, async (t) => {
      const r = await rig(t, { lanesOn: true })
      const { server } = r
      server.stateReply = refuse(status)
      server.lanesOn = false
      say(server, fromFriend(1001))
      await pause(12_000)
      assert.deepEqual(heard(r.daemon, FRIEND_CHAT), [])
      const root = r.daemon.root
      await r.daemon.stop(true)
      r.daemon = await startDaemon(server, { root })
      say(server, fromFriend(1002))
      await pause(12_000)
      assert.deepEqual(heard(r.daemon, FRIEND_CHAT), [])
      server.stateReply = undefined
      await until(() => heard(r.daemon, FRIEND_CHAT).includes(1002), 'a clear answer that sharing is off', 12_000)
      assert.deepEqual(heard(r.daemon, FRIEND_CHAT), [1001, 1002])
    })
  }

  test('one refusal that passes keeps the message waiting for the real answer', { skip: DAEMON_SKIP, timeout: 90_000 }, async (t) => {
    const { server, daemon } = await rig(t, { status: 403 })
    server.rows.push(storedMessage(fromFriend(1001)))
    server.emit('inbound_message', liveMessage(fromFriend(1001)))
    await pause(1_000)
    assert.deepEqual(heard(daemon, FRIEND_CHAT), [])
    server.stateReply = undefined
    await until(() => heard(daemon, FRIEND_CHAT).includes(1001), 'the message once the server answers', 12_000)
    assert.deepEqual(heard(daemon, FRIEND_CHAT), [1001])
  })
})

describe('a reaction that is taken back', { concurrency: 2 }, () => {
  test('nothing shared: the owner reacts, repeats arrive, takes it back: two lines', { skip: DAEMON_SKIP, timeout: 90_000 }, async (t) => {
    const { server, daemon } = await rig(t)
    const thumb = { id: 1001, chatId: OWNER_CHAT, by: OWNER, standing: 'owner' }
    for (const removed of [false, false, true, true]) react(server, { ...thumb, removed })
    await until(() => heard(daemon, OWNER_CHAT).length >= 2, 'the reaction and its removal', 8_000)
    await pause(500)
    assert.deepEqual(daemon.notes.map((n) => [n.meta.event_type, n.meta.reaction_action ?? 'added']), [['reaction', 'added'], ['reaction', 'removed']])
    assert.match(daemon.notes[1]!.content, /removed their reaction/)
  })
})

describe('a chat the inbox does not list', { concurrency: 2 }, () => {
  test('a message that waited for the sharing answer is heard once and saves no read position, as a live one does', { skip: DAEMON_SKIP, timeout: 90_000 }, async (t) => {
    const { server, daemon } = await rig(t)
    // Positions are saved only once the session has used a tool.
    await postButtons(server, daemon, OWNER_CHAT, 'Ready?')
    server.stateReply = (_req, res) => { setTimeout(() => { res.writeHead(404); res.end('{}') }, 1_500) }
    const before = server.connections()
    server.cut()
    await until(() => server.connections() > before && server.connected() === 1, 'the daemon to reconnect', 30_000)
    const asks = asked(server)
    const waited = server.nextId()
    say(server, { id: waited, chatId: UNLISTED_CHAT, by: MEMBER, text: 'who is this for' })
    await until(() => heard(daemon, UNLISTED_CHAT).includes(waited), 'the message that waited', 12_000)
    assert.ok(asks >= 1 && server.reads.some((u) => u.pathname.endsWith(`/chats/${UNLISTED_CHAT}/messages`)), 'it was read from the server, not taken live')
    const last = server.nextId()
    say(server, { id: last, chatId: OWNER_CHAT, by: OWNER, standing: 'owner', text: 'good night' })
    const cursors = () => JSON.parse(readFileSync(join(daemon.root, 'home', '.bgos-plugin-state', String(ASSISTANT), 'chat-cursors.json'), 'utf8')).cursors
    await until(() => cursors()[OWNER_CHAT] >= last, 'the positions to be saved', 20_000)
    assert.equal(cursors()[UNLISTED_CHAT], undefined)
    assert.deepEqual(heard(daemon, UNLISTED_CHAT), [waited])
  })
})

describe('a wake for a private session',{ concurrency: 2 }, () => {
  test('a computer that cannot run one starts none, whatever the server says', { skip: LANES_SKIP, timeout: 90_000 }, async (t) => {
    const { server, daemon } = await rig(t, { lanesOn: true, tooOldForLanes: true })
    server.emit('lane_wake', { assistantId: ASSISTANT, actorUserId: FRIEND, laneTicket: 'lt_made_up', ticketExpiresAt: new Date(Date.now() + 60_000).toISOString(), reason: 'delivery' })
    await until(() => /lane_wake (ignored|for)/.test(daemon.log()), 'the wake to be read', 8_000)
    assert.match(daemon.log(), /lane_wake ignored/)
    assert.doesNotMatch(daemon.log(), /supervisor started/)
  })
})
