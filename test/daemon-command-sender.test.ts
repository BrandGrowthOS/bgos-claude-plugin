/**
 * Regression guard for lib/daemon-command-sender.ts: who may run a
 * daemon-handled slash command.
 *
 * The hole: /compact and /status are acted on by the daemon and never reach
 * the model, and until this gate neither handler asked who sent them. One
 * session serves every chat of the agent, so a share recipient tapping
 * /compact in their own chat compacted the owner's context. The same message
 * arrives over three rails (poll, WebSocket, stream), so the decision lives in
 * one exported pure function, judgeDaemonCommand, and the ENFORCEMENT lives
 * in one exported seam, runDaemonCommand: both server.ts handlers are a
 * single call to it with their real work passed as `act`. Two kinds of test
 * below, kept apart on purpose:
 *   BEHAVIOURAL: the decision, and the seam driven with spies (a refused
 *     sender never reaches act, the refusal is sent once, the owner reaches
 *     act with the owner audience, a failed reply is still a refusal).
 *   SHAPE: the server.ts wiring, whose handlers and rails are module-scoped
 *     and not exported, so nothing here runs them. Those pins read the
 *     source. Green there is text, not runtime; the section comment above
 *     them lists what they cannot catch.
 *
 * Fixtures below copy the REAL wire shapes, verified against the backend:
 * the WS inbound_message carries a nested `sender` block plus mirror share
 * fields, and its top level `userId` is the OWNER (the socket room); the poll
 * and stream rows carry flat `sender_user_id` / `sender_relationship`, and
 * their top level `user_id` is the OWNER too. The fail-closed tests rely on
 * that: a payload with the owner's id at the top level and NO sender field
 * must still refuse, or the owner-id fallback that server.ts's senderUserIdOf
 * uses for attribution would have leaked into an authorization decision.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  isOwnerSender,
  judgeDaemonCommand,
  readSlashSender,
  runDaemonCommand,
  type DaemonCommand,
  type DaemonCommandAllowed,
} from '../lib/daemon-command-sender.ts'
// The /login grant's names, read off the module object so a missing export
// fails the assertion that names it rather than the whole file's import.
import * as senderModule from '../lib/daemon-command-sender.ts'

const OWNER = 'user_2owner000000000000000000000'
const RECIPIENT = 'user_2recip000000000000000000000'
/**
 * The labelled value the backend stamps on a share recipient's message when
 * the owner turned on "Can sign this agent back in" (BGOS
 * common/share-login.ts SENDER_MAY_LOGIN_VALUE), copied byte for byte from the
 * contract: an ASCII apostrophe, no em or en dash.
 */
const MAY_LOGIN =
  "This agent's owner allows the person writing to send /login, to sign this agent back in when its Claude sign in expires."
const COMMANDS: DaemonCommand[] = ['compact', 'status', 'login']
/** The commands that MUTATE the owner's session or machine: a stranger is refused. */
const MUTATING: DaemonCommand[] = ['compact', 'login']

// WS inbound_message, as SendMessageService emits it for a human turn.
const WS_OWNER = {
  chatId: 6053,
  messageId: 42,
  userId: OWNER,
  assistantId: 900,
  messageType: 'slash_command',
  commandName: 'compact',
  commandArgs: '',
  text: '/compact',
  sender: { userId: OWNER, displayName: 'Ava Chen', relationship: 'owner' },
  isSharedRecipient: false,
  shareOwnerUserId: null,
}

const WS_RECIPIENT = {
  ...WS_OWNER,
  chatId: 7001,
  sender: { userId: RECIPIENT, displayName: 'Ben Ruiz', relationship: 'shared_recipient' },
  isSharedRecipient: true,
  shareOwnerUserId: OWNER,
}

// REST poll row (also the stream replay row), as the integrations controller
// projects it: flat sender fields, `sender` is the role string, `user_id` is
// the owner.
const POLL_OWNER = {
  id: 42,
  message_id: 42,
  chat_id: 6053,
  text: '/compact',
  sender: 'user',
  message_type: 'slash_command',
  command_name: 'compact',
  command_args: '',
  user_id: OWNER,
  assistant_id: 900,
  chat_kind: 'main',
  sender_user_id: OWNER,
  sender_display_name: 'Ava Chen',
  sender_relationship: 'owner',
}

const POLL_RECIPIENT = {
  ...POLL_OWNER,
  chat_id: 7001,
  sender_user_id: RECIPIENT,
  sender_display_name: 'Ben Ruiz',
  sender_relationship: 'shared_recipient',
}

function judge(command: DaemonCommand, payload: unknown, ownerUserId = OWNER) {
  return judgeDaemonCommand({ command, payload, ownerUserId })
}

function stripKeys<T extends Record<string, unknown>>(obj: T, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = { ...obj }
  for (const k of keys) delete out[k]
  return out
}

// ── the owner ────────────────────────────────────────────────────────────────

test('the owner is allowed on both transports, for both commands', () => {
  for (const command of COMMANDS) {
    for (const [transport, payload] of [['ws', WS_OWNER], ['poll', POLL_OWNER]] as const) {
      const v = judge(command, payload)
      assert.equal(v.kind, 'allow', `${transport} ${command}: owner must be allowed`)
      if (v.kind === 'allow') assert.equal(v.audience, 'owner', `${transport} ${command}`)
    }
  }
})

test('the owner typing inside a room is still the owner (identity is the id, not the room role)', () => {
  // A persistent group answers room_member for everyone and carries no share keys.
  const ws = stripKeys(
    { ...WS_OWNER, sender: { userId: OWNER, displayName: 'Ava Chen', relationship: 'room_member' } },
    ['isSharedRecipient', 'shareOwnerUserId'],
  )
  const poll = { ...POLL_OWNER, chat_kind: 'room', sender_relationship: 'room_member' }
  for (const payload of [ws, poll]) {
    const v = judge('compact', payload)
    assert.equal(v.kind, 'allow')
  }
})

// ── a share recipient ────────────────────────────────────────────────────────

test('a share recipient is refused /compact on both transports, with a reply they will see', () => {
  for (const [transport, payload] of [['ws', WS_RECIPIENT], ['poll', POLL_RECIPIENT]] as const) {
    const v = judge('compact', payload)
    assert.equal(v.kind, 'refuse', `${transport}: a recipient must not compact the owner's session`)
    if (v.kind !== 'refuse') continue
    assert.equal(v.reason, 'not_owner')
    assert.match(v.reply, /\/compact was not run/)
    assert.match(v.reply, /owner/)
    assert.equal(v.sender.userId, RECIPIENT, 'the verdict names who was refused')
  }
})

test('a share recipient gets the reduced /status answer, not a refusal and not the owner answer', () => {
  for (const [transport, payload] of [['ws', WS_RECIPIENT], ['poll', POLL_RECIPIENT]] as const) {
    const v = judge('status', payload)
    assert.equal(v.kind, 'allow', `${transport}: /status mutates nothing, so it is answered`)
    if (v.kind === 'allow') assert.equal(v.audience, 'non_owner', `${transport}`)
  }
})

test('a room member who is not the owner is treated like a recipient', () => {
  const ws = stripKeys(
    { ...WS_OWNER, sender: { userId: RECIPIENT, displayName: 'Ben Ruiz', relationship: 'room_member' } },
    ['isSharedRecipient', 'shareOwnerUserId'],
  )
  const poll = { ...POLL_RECIPIENT, chat_kind: 'room', sender_relationship: 'room_member' }
  for (const payload of [ws, poll]) {
    assert.equal(judge('compact', payload).kind, 'refuse')
    const s = judge('status', payload)
    assert.equal(s.kind, 'allow')
    if (s.kind === 'allow') assert.equal(s.audience, 'non_owner')
  }
})

test('a share recipient WITHOUT the may login field is refused /login on both transports, with a reply that names it', () => {
  for (const [transport, payload] of [['ws', WS_RECIPIENT], ['poll', POLL_RECIPIENT]] as const) {
    const v = judge('login', { ...payload, commandName: 'login', command_name: 'login' })
    assert.equal(v.kind, 'refuse', `${transport}: a recipient the owner did not allow must not sign the agent in`)
    if (v.kind !== 'refuse') continue
    assert.equal(v.reason, 'not_owner')
    assert.match(v.reply, /^\/login was not run: only this agent's owner, or a person the owner allowed, can sign it in\./)
    assert.doesNotMatch(v.reply, /[\u2013\u2014]/)
  }
})

test('every mutating command refuses a missing or malformed sender', () => {
  const noSender = stripKeys(WS_OWNER, ['sender', 'isSharedRecipient', 'shareOwnerUserId'])
  const malformed = { ...WS_OWNER, sender: { userId: 42 } }
  for (const command of MUTATING) {
    assert.equal(judge(command, noSender).kind, 'refuse', `${command}: no sender`)
    assert.equal(judge(command, malformed).kind, 'refuse', `${command}: malformed sender`)
  }
})

test('both transports reach the same verdict for the same person', () => {
  for (const command of COMMANDS) {
    const ws = judge(command, WS_RECIPIENT)
    const poll = judge(command, POLL_RECIPIENT)
    assert.equal(ws.kind, poll.kind, command)
    if (ws.kind === 'refuse' && poll.kind === 'refuse') {
      assert.equal(ws.reason, poll.reason, command)
      assert.equal(ws.reply, poll.reply, command)
    }
    if (ws.kind === 'allow' && poll.kind === 'allow') assert.equal(ws.audience, poll.audience, command)
  }
})

// ── fail closed: missing sender ──────────────────────────────────────────────

test('a payload with NO sender field refuses /compact even though the owner id sits at the top level', () => {
  // This is the case that makes the owner-id fallback a hole: on both wires
  // the top level id IS the owner's, for every sender.
  const wsNoSender = stripKeys(WS_OWNER, ['sender', 'isSharedRecipient', 'shareOwnerUserId'])
  const pollNoSender = stripKeys(POLL_OWNER, [
    'sender_user_id',
    'sender_display_name',
    'sender_relationship',
  ])
  assert.equal(wsNoSender.userId, OWNER, 'fixture: the owner id is still on the payload')
  assert.equal(pollNoSender.user_id, OWNER, 'fixture: the owner id is still on the row')
  for (const [transport, payload] of [['ws', wsNoSender], ['poll', pollNoSender]] as const) {
    const v = judge('compact', payload)
    assert.equal(v.kind, 'refuse', `${transport}: no sender means no proof of ownership`)
    if (v.kind === 'refuse') {
      assert.equal(v.reason, 'sender_unknown')
      assert.match(v.reply, /no sender identity/)
    }
    const s = judge('status', payload)
    assert.equal(s.kind, 'allow')
    if (s.kind === 'allow') assert.equal(s.audience, 'non_owner', `${transport}: an unknown asker is a stranger`)
  }
})

test('a payload that is not an object refuses /compact', () => {
  for (const payload of [null, undefined, 'string', 42, true, []]) {
    const v = judge('compact', payload)
    assert.equal(v.kind, 'refuse', `payload ${JSON.stringify(payload)}`)
    if (v.kind === 'refuse') assert.equal(v.reason, 'sender_unknown')
  }
})

test('the poll row role string in `sender` is not mistaken for a sender block', () => {
  const s = readSlashSender({ ...POLL_OWNER })
  assert.equal(s.userId, OWNER)
  assert.equal(s.malformed, false, "'user' is the role, not a malformed block")
})

// ── fail closed: malformed sender ────────────────────────────────────────────

test('a malformed sender field refuses /compact', () => {
  const cases: Array<[string, unknown]> = [
    ['a sender block that names nobody', { ...WS_OWNER, sender: { displayName: 'x', relationship: 'owner' } }],
    ['a sender block with a numeric id', { ...WS_OWNER, sender: { userId: 42, relationship: 'owner' } }],
    ['a sender block with an empty id', { ...WS_OWNER, sender: { userId: '   ', relationship: 'owner' } }],
    ['a flat id that is a number', { ...POLL_OWNER, sender_user_id: 42 }],
    ['a flat id that is empty', { ...POLL_OWNER, sender_user_id: '' }],
    ['nested and flat ids that disagree', { ...WS_OWNER, sender_user_id: RECIPIENT }],
    ['a share flag that is not a boolean', { ...WS_OWNER, isSharedRecipient: 'yes' }],
    ['a relationship that is not a string', { ...POLL_OWNER, sender_relationship: 7 }],
    ['a relationship that is empty', { ...POLL_OWNER, sender_relationship: '' }],
  ]
  for (const [label, payload] of cases) {
    assert.equal(readSlashSender(payload).malformed, true, `${label}: reads as malformed`)
    const v = judge('compact', payload)
    assert.equal(v.kind, 'refuse', `${label}: must refuse`)
    if (v.kind === 'refuse') {
      assert.equal(v.reason, 'sender_malformed', label)
      assert.match(v.reply, /could not be read/)
    }
    const s = judge('status', payload)
    assert.equal(s.kind, 'allow', label)
    if (s.kind === 'allow') assert.equal(s.audience, 'non_owner', label)
  }
})

// ── the relationship fields can only take ownership away ─────────────────────

test('an owner id contradicted by a recipient marker is refused', () => {
  const cases: Array<[string, unknown]> = [
    ['relationship shared_recipient', { ...WS_OWNER, sender: { userId: OWNER, relationship: 'shared_recipient' } }],
    ['isSharedRecipient true', { ...WS_OWNER, isSharedRecipient: true }],
    ['shareOwnerUserId set', { ...WS_OWNER, shareOwnerUserId: OWNER }],
    ['flat sender_relationship shared_recipient', { ...POLL_OWNER, sender_relationship: 'shared_recipient' }],
  ]
  for (const [label, payload] of cases) {
    const v = judge('compact', payload)
    assert.equal(v.kind, 'refuse', label)
    if (v.kind === 'refuse') assert.equal(v.reason, 'not_owner', label)
  }
})

test('a relationship the backend does not use today never grants ownership on its own', () => {
  const stranger = { ...WS_OWNER, sender: { userId: RECIPIENT, relationship: 'org_member' } }
  assert.equal(readSlashSender(stranger).relationship, 'unrecognised')
  assert.equal(judge('compact', stranger).kind, 'refuse')
  // ...but it does not take ownership away from the owner either: the id decides.
  const owner = { ...WS_OWNER, sender: { userId: OWNER, relationship: 'org_member' } }
  assert.equal(judge('compact', owner).kind, 'allow')
})

test('a relationship of owner with a different id is not the owner', () => {
  const impostor = { ...WS_OWNER, sender: { userId: RECIPIENT, relationship: 'owner' } }
  const v = judge('compact', impostor)
  assert.equal(v.kind, 'refuse')
  if (v.kind === 'refuse') assert.equal(v.reason, 'not_owner')
})

test('an empty owner id matches nobody', () => {
  assert.equal(isOwnerSender(readSlashSender(WS_OWNER), ''), false)
  assert.equal(isOwnerSender(readSlashSender(WS_OWNER), '   '), false)
  assert.equal(judge('compact', WS_OWNER, '').kind, 'refuse')
})

// ── the refusal text ─────────────────────────────────────────────────────────

test('every refusal reply is short, names the command, and carries no em or en dash', () => {
  const payloads: unknown[] = [
    WS_RECIPIENT,
    stripKeys(WS_OWNER, ['sender', 'isSharedRecipient', 'shareOwnerUserId']),
    { ...WS_OWNER, sender: { userId: 42 } },
  ]
  const seen = new Set<string>()
  for (const payload of payloads) {
    const v = judge('compact', payload)
    assert.equal(v.kind, 'refuse')
    if (v.kind !== 'refuse') continue
    seen.add(v.reason)
    assert.ok(v.reply.length > 0 && v.reply.length < 220, `reply length ${v.reply.length}`)
    assert.match(v.reply, /^\/compact was not run/)
    assert.doesNotMatch(v.reply, /[\u2013\u2014]/, 'no en dash or em dash in user-facing copy')
  }
  assert.deepEqual([...seen].sort(), ['not_owner', 'sender_malformed', 'sender_unknown'])
})

// ── runDaemonCommand: the enforcement, driven with spies (BEHAVIOURAL) ───────
//
// Both server.ts handlers are one call to runDaemonCommand with their real
// work passed as `act`. So "a refused sender never reaches the action" is code
// that RUNS here, against the real exported seam, with injected send and act.

function spy<A extends unknown[]>(impl?: (...args: A) => Promise<void>) {
  const calls: A[] = []
  const fn = async (...args: A): Promise<void> => {
    calls.push(args)
    if (impl) await impl(...args)
  }
  return { calls, fn }
}

async function drive(
  command: DaemonCommand,
  payload: unknown,
  opts: { sendFails?: boolean; actFails?: boolean } = {},
) {
  const send = spy<[string, string]>(
    opts.sendFails
      ? async () => {
          throw new Error('send failed')
        }
      : undefined,
  )
  const act = spy<[DaemonCommandAllowed]>(
    opts.actFails
      ? async () => {
          throw new Error('act failed')
        }
      : undefined,
  )
  const lines: string[] = []
  const outcome = await runDaemonCommand({
    command,
    payload,
    ownerUserId: OWNER,
    chatId: '7001',
    send: send.fn,
    act: act.fn,
    log: (l) => lines.push(l),
  })
  return { outcome, send, act, lines }
}

test('a share recipient never reaches the /compact action; the refusal is sent once, to their chat', async () => {
  for (const [transport, payload] of [['ws', WS_RECIPIENT], ['poll', POLL_RECIPIENT]] as const) {
    const r = await drive('compact', payload)
    assert.equal(r.outcome, 'refused', transport)
    assert.equal(r.act.calls.length, 0, `${transport}: act must not run for a recipient`)
    assert.equal(r.send.calls.length, 1, `${transport}: exactly one refusal reply`)
    assert.equal(r.send.calls[0]?.[0], '7001', 'sent to the chat the command came from')
    assert.match(String(r.send.calls[0]?.[1]), /^\/compact was not run/)
    assert.ok(r.lines.some((l) => /refused/.test(l)), `${transport}: the refusal is logged`)
  }
})

test('a missing, malformed or non-object sender never reaches the /compact action', async () => {
  const cases: unknown[] = [
    stripKeys(WS_OWNER, ['sender', 'isSharedRecipient', 'shareOwnerUserId']),
    stripKeys(POLL_OWNER, ['sender_user_id', 'sender_display_name', 'sender_relationship']),
    { ...WS_OWNER, sender: { userId: 42 } },
    { ...POLL_OWNER, sender_user_id: '' },
    null,
    'string',
  ]
  for (const payload of cases) {
    const r = await drive('compact', payload)
    assert.equal(r.outcome, 'refused', JSON.stringify(payload))
    assert.equal(r.act.calls.length, 0, `act must not run for ${JSON.stringify(payload)}`)
    assert.equal(r.send.calls.length, 1)
  }
})

test('the owner reaches the /compact action exactly once, with no refusal sent', async () => {
  for (const [transport, payload] of [['ws', WS_OWNER], ['poll', POLL_OWNER]] as const) {
    const r = await drive('compact', payload)
    assert.equal(r.outcome, 'acted', transport)
    assert.equal(r.act.calls.length, 1, `${transport}: the work runs once`)
    assert.equal(r.act.calls[0]?.[0].audience, 'owner')
    assert.equal(r.send.calls.length, 0, `${transport}: nothing is sent by the seam on allow`)
    assert.equal(r.lines.length, 0, 'nothing to log on allow')
  }
})

test('/status reaches its action for everyone, carrying the audience the answer is built for', async () => {
  const owner = await drive('status', WS_OWNER)
  assert.equal(owner.outcome, 'acted')
  assert.equal(owner.act.calls[0]?.[0].audience, 'owner')
  assert.equal(owner.send.calls.length, 0)
  const strangers: unknown[] = [
    WS_RECIPIENT,
    POLL_RECIPIENT,
    stripKeys(WS_OWNER, ['sender', 'isSharedRecipient', 'shareOwnerUserId']),
    { ...WS_OWNER, sender: { userId: 42 } },
  ]
  for (const payload of strangers) {
    const r = await drive('status', payload)
    assert.equal(r.outcome, 'acted')
    assert.equal(r.act.calls.length, 1)
    assert.equal(r.act.calls[0]?.[0].audience, 'non_owner', 'a stranger gets the reduced answer, not a refusal')
    assert.equal(r.send.calls.length, 0)
  }
})

test('a verdict is saved before the command runs or is refused, and one saved before does nothing', async () => {
  for (const command of MUTATING) {
    for (const [payload, verdict, ends] of [[WS_RECIPIENT, 'refused', 'refused'], [WS_OWNER, 'ran', 'acted']] as const) {
      for (const claimed of [true, false]) {
        const order: string[] = []
        const outcome = await runDaemonCommand({
          command,
          payload,
          ownerUserId: OWNER,
          chatId: '7001',
          claim: (saved) => { order.push(saved); return claimed },
          reopen: () => { order.push('reopen') },
          send: async () => { order.push('send') },
          act: async () => { order.push('act') },
        })
        const deed = verdict === 'ran' ? 'act' : 'send'
        assert.deepEqual(order, claimed ? [verdict, deed] : [verdict], command)
        assert.equal(outcome, claimed || verdict === 'refused' ? ends : 'duplicate')
      }
    }
  }
})

test('a command that failed is open again, so a replay may run it', async () => {
  const order: string[] = []
  await assert.rejects(runDaemonCommand({
    command: 'status',
    payload: WS_OWNER,
    ownerUserId: OWNER,
    chatId: '7001',
    claim: (saved) => { order.push(saved); return true },
    reopen: () => { order.push('reopen') },
    send: async () => { order.push('send') },
    act: async () => { throw new Error('no network') },
  }), /no network/)
  assert.deepEqual(order, ['ran', 'reopen'])
})

test('server.ts hands every command the one saved verdict (shape pin)', () => {
  assert.equal(count(/\.\.\.commandLedger\(chatId, payload\),/), 3, SHAPE)
})

test('a refusal whose reply fails to send is still a refusal: act stays unreached and nothing throws', async () => {
  const r = await drive('compact', WS_RECIPIENT, { sendFails: true })
  assert.equal(r.outcome, 'refused')
  assert.equal(r.act.calls.length, 0)
  assert.equal(r.send.calls.length, 1)
  assert.ok(r.lines.some((l) => /refusal reply failed/.test(l)))
})

test('a failure inside the action propagates, so the rail still logs a failed command', async () => {
  await assert.rejects(() => drive('compact', WS_OWNER, { actFails: true }), /act failed/)
})

test('the action is awaited: the seam resolves only after act has resolved', async () => {
  let settled = false
  await runDaemonCommand({
    command: 'compact',
    payload: WS_OWNER,
    ownerUserId: OWNER,
    chatId: '1',
    send: async () => {},
    act: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
      settled = true
    },
  })
  assert.equal(settled, true)
})

// ── /login for a person the owner allowed (BEHAVIOURAL) ──────────────────────
//
// The owner can turn on "Can sign this agent back in" on a share. The backend
// then stamps a labelled string on that person's messages in the agent's main
// chat with them, and only there, computed per message (so a revoke takes
// effect on the very next one): `senderMayLogin` on the socket, the chat page
// poll row and the update stream, `sender_may_login` on the snake case rails.
// The grant is the string itself, compared byte for byte after a trim: any
// other value, a boolean included, grants nothing. It only ever ADDS /login
// for a provable share recipient of this owner; it never makes anyone the
// owner, and it never opens /compact.

const LOGIN_WS_RECIPIENT = { ...WS_RECIPIENT, commandName: 'login', text: '/login', senderMayLogin: MAY_LOGIN }
// The integrations inbound poll row (snake case beside sender_guardrail).
const LOGIN_POLL_RECIPIENT = { ...POLL_RECIPIENT, command_name: 'login', text: '/login', sender_may_login: MAY_LOGIN }
// The chat page poll row (MessageDto, machine read): camel case, flat, and no
// share keys at all.
const LOGIN_PAGE_RECIPIENT = {
  id: 43,
  chatId: 7001,
  text: '/login',
  sender: 'user',
  messageType: 'slash_command',
  commandName: 'login',
  senderUserId: RECIPIENT,
  senderDisplayName: 'Ben Ruiz',
  senderRelationship: 'shared_recipient',
  senderMayLogin: MAY_LOGIN,
}
// The update stream's hydrated message (view.raw): flat camel case, chatKind.
const LOGIN_STREAM_RECIPIENT = {
  id: 44,
  text: '/login',
  sender: 'user',
  messageType: 'slash_command',
  commandName: 'login',
  chatKind: 'main',
  senderUserId: RECIPIENT,
  senderDisplayName: 'Ben Ruiz',
  senderRelationship: 'shared_recipient',
  senderMayLogin: MAY_LOGIN,
}
const GRANTED_SHAPES = [
  ['ws', LOGIN_WS_RECIPIENT],
  ['poll (integrations row)', LOGIN_POLL_RECIPIENT],
  ['poll (chat page row)', LOGIN_PAGE_RECIPIENT],
  ['stream', LOGIN_STREAM_RECIPIENT],
] as const

test('the may login value is exported byte identical to the contract, ASCII only', () => {
  assert.equal(senderModule.SENDER_MAY_LOGIN_VALUE, MAY_LOGIN)
  assert.doesNotMatch(MAY_LOGIN, /[\u2013\u2014\u2018\u2019]/, 'no em or en dash, no curly apostrophe')
  assert.match(MAY_LOGIN, /^[\x20-\x7e]+$/, 'printable ASCII only')
})

test('a recipient carrying the may login field is allowed /login on the ws, poll and stream shapes', () => {
  for (const [transport, payload] of GRANTED_SHAPES) {
    const s = readSlashSender(payload)
    assert.equal(s.mayLogin, true, `${transport}: the field is read`)
    assert.equal(s.malformed, false, transport)
    assert.equal(senderModule.isLoginGrantedRecipient(s, OWNER), true, transport)
    const v = judge('login', payload)
    assert.equal(v.kind, 'allow', `${transport}: the owner allowed this person to sign the agent in`)
    if (v.kind !== 'allow') continue
    assert.equal(v.audience, 'non_owner', `${transport}: a granted recipient is still not the owner`)
    assert.equal(v.grant, 'login_recipient', transport)
    assert.equal(v.sender.userId, RECIPIENT, transport)
  }
})

test('the grant survives surrounding whitespace, and the snake spelling grants alone', () => {
  assert.equal(judge('login', { ...WS_RECIPIENT, senderMayLogin: `  ${MAY_LOGIN}\n` }).kind, 'allow')
  assert.equal(judge('login', { ...WS_RECIPIENT, sender_may_login: MAY_LOGIN }).kind, 'allow')
  assert.equal(judge('login', { ...LOGIN_WS_RECIPIENT, sender_may_login: MAY_LOGIN }).kind, 'allow', 'both spellings, agreeing')
})

test('without the field, or with any value that is not the labelled string, a recipient is refused /login', () => {
  const wrong: unknown[] = [
    undefined,
    null,
    true,
    'true',
    1,
    '',
    'yes',
    MAY_LOGIN.toLowerCase(),
    MAY_LOGIN.replace("agent's", 'agent\u2019s'),
    `${MAY_LOGIN} And /compact too.`,
    { value: MAY_LOGIN },
    [MAY_LOGIN],
  ]
  for (const value of wrong) {
    const payload = { ...WS_RECIPIENT, commandName: 'login', senderMayLogin: value }
    assert.equal(readSlashSender(payload).mayLogin, false, `${JSON.stringify(value)} grants nothing`)
    const v = judge('login', payload)
    assert.equal(v.kind, 'refuse', `${JSON.stringify(value)}: refused`)
    if (v.kind === 'refuse') assert.equal(v.reason, 'not_owner', `${JSON.stringify(value)}: not a malformed sender, just not allowed`)
  }
})

test('both spellings present and disagreeing is a malformed sender, refused', () => {
  const cases: unknown[] = [
    { ...WS_RECIPIENT, senderMayLogin: MAY_LOGIN, sender_may_login: 'no' },
    { ...WS_RECIPIENT, senderMayLogin: 'no', sender_may_login: MAY_LOGIN },
    { ...POLL_RECIPIENT, senderMayLogin: MAY_LOGIN, sender_may_login: true },
  ]
  for (const payload of cases) {
    const s = readSlashSender(payload)
    assert.equal(s.malformed, true, JSON.stringify(payload))
    assert.equal(senderModule.isLoginGrantedRecipient(s, OWNER), false)
    const v = judge('login', payload)
    assert.equal(v.kind, 'refuse')
    if (v.kind === 'refuse') assert.equal(v.reason, 'sender_malformed')
  }
})

test('the grant never applies in a room, a group or a channel, even with the field', () => {
  const cases: Array<[string, unknown]> = [
    ['relationship room_member (ws)', { ...LOGIN_WS_RECIPIENT, sender: { userId: RECIPIENT, relationship: 'room_member' } }],
    ['relationship room_member (poll)', { ...LOGIN_POLL_RECIPIENT, sender_relationship: 'room_member' }],
    ['chat_kind room', { ...LOGIN_POLL_RECIPIENT, chat_kind: 'room' }],
    ['chatKind group', { ...LOGIN_STREAM_RECIPIENT, chatKind: 'group' }],
    ['chatKind channel', { ...LOGIN_WS_RECIPIENT, chatKind: 'channel' }],
    ['chat_kind meeting', { ...LOGIN_WS_RECIPIENT, chat_kind: 'meeting' }],
    ['a chat kind that is not a string', { ...LOGIN_WS_RECIPIENT, chatKind: 7 }],
    // The socket names a group only inside its group block, never at the top level.
    ['groupContext group (ws)', { ...LOGIN_WS_RECIPIENT, groupContext: { chatKind: 'group', chatTitle: 'Launch' } }],
    ['group_context channel', { ...LOGIN_POLL_RECIPIENT, group_context: { chat_kind: 'channel' } }],
  ]
  for (const [label, payload] of cases) {
    const v = judge('login', payload)
    assert.equal(v.kind, 'refuse', `${label}: refused`)
  }
  assert.equal(
    judge('login', { ...LOGIN_WS_RECIPIENT, groupContext: { chatKind: 'main' } }).kind,
    'allow',
    'a group block that states main takes nothing away',
  )
  // A main chat, stated or not, is where the grant lives.
  for (const kind of ['main', null, undefined]) {
    assert.equal(judge('login', { ...LOGIN_STREAM_RECIPIENT, chatKind: kind }).kind, 'allow', `chatKind ${kind}`)
    assert.equal(judge('login', { ...LOGIN_POLL_RECIPIENT, chat_kind: kind }).kind, 'allow', `chat_kind ${kind}`)
  }
})

test('the grant needs a provable share recipient of THIS owner', () => {
  const cases: Array<[string, unknown]> = [
    ['isSharedRecipient false', { ...LOGIN_WS_RECIPIENT, isSharedRecipient: false }],
    ['a share from another owner', { ...LOGIN_WS_RECIPIENT, shareOwnerUserId: 'user_2someoneelse0000000000000' }],
    ['no relationship at all', { ...LOGIN_STREAM_RECIPIENT, senderRelationship: undefined }],
    ['a relationship the backend does not use', { ...LOGIN_STREAM_RECIPIENT, senderRelationship: 'org_member' }],
    ['no sender id', { ...LOGIN_STREAM_RECIPIENT, senderUserId: undefined }],
  ]
  for (const [label, payload] of cases) {
    assert.equal(judge('login', payload).kind, 'refuse', label)
  }
  const s = readSlashSender(LOGIN_WS_RECIPIENT)
  assert.equal(senderModule.isLoginGrantedRecipient(s, ''), false, 'an empty owner id grants nobody')
  assert.equal(senderModule.isLoginGrantedRecipient(s, RECIPIENT), false, 'the owner is never a recipient of their own share')
})

test('a granted recipient is still refused /compact, and /status is unchanged', () => {
  for (const [transport, payload] of GRANTED_SHAPES) {
    const c = judge('compact', payload)
    assert.equal(c.kind, 'refuse', `${transport}: the grant is /login only`)
    if (c.kind === 'refuse') assert.equal(c.reason, 'not_owner')
    const s = judge('status', payload)
    assert.equal(s.kind, 'allow', transport)
    if (s.kind === 'allow') {
      assert.equal(s.audience, 'non_owner', `${transport}: the reduced answer`)
      assert.equal(s.grant, undefined, `${transport}: no grant on /status`)
    }
  }
})

test('the owner carrying the field is the owner path, unchanged', () => {
  const owner = { ...WS_OWNER, commandName: 'login', senderMayLogin: MAY_LOGIN }
  for (const command of COMMANDS) {
    const v = judge(command, owner)
    assert.equal(v.kind, 'allow', command)
    if (v.kind !== 'allow') continue
    assert.equal(v.audience, 'owner', command)
    assert.equal(v.grant, undefined, `${command}: the owner needs no grant`)
  }
})

test('runDaemonCommand: a granted recipient reaches the /login action once, with the grant', async () => {
  for (const [transport, payload] of GRANTED_SHAPES) {
    const r = await drive('login', payload)
    assert.equal(r.outcome, 'acted', transport)
    assert.equal(r.act.calls.length, 1, transport)
    assert.equal(r.act.calls[0]?.[0].grant, 'login_recipient', transport)
    assert.equal(r.send.calls.length, 0, `${transport}: no refusal`)
  }
  const refused = await drive('login', { ...WS_RECIPIENT, commandName: 'login' })
  assert.equal(refused.outcome, 'refused', 'the same person without the field')
  assert.equal(refused.act.calls.length, 0)
  const compact = await drive('compact', LOGIN_WS_RECIPIENT)
  assert.equal(compact.outcome, 'refused', 'and never /compact')
  assert.equal(compact.act.calls.length, 0)
})

test('the allowed verdict is readable only while act runs synchronously', async () => {
  const current = senderModule.currentDaemonCommandVerdict
  assert.equal(typeof current, 'function', 'currentDaemonCommandVerdict is exported')
  assert.equal(current(), null, 'null before any command')
  const seenSync: Array<DaemonCommandAllowed | null> = []
  const seenAfterAwait: Array<DaemonCommandAllowed | null> = []
  let handed: DaemonCommandAllowed | null = null
  const outcome = await runDaemonCommand({
    command: 'login',
    payload: LOGIN_WS_RECIPIENT,
    ownerUserId: OWNER,
    chatId: '7001',
    send: async () => {},
    act: async (verdict) => {
      handed = verdict
      seenSync.push(current())
      await Promise.resolve()
      seenAfterAwait.push(current())
    },
  })
  assert.equal(outcome, 'acted')
  assert.equal(seenSync[0], handed, 'the same verdict act was handed, while act runs synchronously')
  assert.equal(seenAfterAwait[0], null, 'cleared once act has returned its promise')
  assert.equal(current(), null, 'null afterwards')
  // A refusal never sets it.
  let seenOnRefusal: unknown = 'unset'
  await runDaemonCommand({
    command: 'login',
    payload: WS_RECIPIENT,
    ownerUserId: OWNER,
    chatId: '7001',
    send: async () => {
      seenOnRefusal = current()
    },
    act: async () => {},
  })
  assert.equal(seenOnRefusal, null, 'a refused sender has no verdict to read')
  // An act that throws synchronously still clears it, and the throw propagates.
  await assert.rejects(
    () =>
      runDaemonCommand({
        command: 'login',
        payload: WS_OWNER,
        ownerUserId: OWNER,
        chatId: '1',
        send: async () => {},
        act: (() => {
          throw new Error('sync throw')
        }) as unknown as (v: DaemonCommandAllowed) => Promise<void>,
      }),
    /sync throw/,
  )
  assert.equal(current(), null, 'cleared after a synchronous throw')
})

// ── server.ts wiring: SHAPE PINS ─────────────────────────────────────────────
//
// The enforcement above is behavioural. What remains beyond a test's reach is
// the wiring in server.ts, whose handlers and rails are module-scoped and not
// exported, so nothing here runs them. These pins read the source and pin its
// SHAPE: that each rail calls the handler with the sender-bearing payload,
// that each handler is a single runDaemonCommand call whose act is the real
// work, that the real work is invoked nowhere else, that the tmux injection
// exists in exactly one place, and that the seam comes from the real module.
// Green here is text, not runtime.
//
// Measured on 2026-09-20, before the appears-once pin existed: the WS compact
// branch running the tmux injection loop itself before calling the gated
// handler satisfied every other pin with tsc clean. The pin that
// `buildInjectionSteps(` appears exactly once in server.ts is what turns that
// red, and it is a count of text, not a behaviour. What no pin here can
// catch: a rail doing the work by some other means, sendDaemonText being a
// no-op (a silent refusal, not a fail-open one), and anything that depends on
// runtime values (USER_ID empty, the reply failing to send).

const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')

const SHAPE = 'pins SHAPE only: the source text, not that this code runs'

function functionBody(name: string): string {
  const start = src.indexOf(`async function ${name}(`)
  assert.ok(start >= 0, `${name} exists in server.ts`)
  const nextAsync = src.indexOf('\nasync function ', start + 10)
  const nextPlain = src.indexOf('\nfunction ', start + 10)
  const ends = [nextAsync, nextPlain].filter((i) => i >= 0)
  const end = ends.length ? Math.min(...ends) : src.length
  return src.slice(start, end)
}

function count(re: RegExp): number {
  return (src.match(new RegExp(re.source, 'g')) ?? []).length
}

test('no rail calls a daemon-handled command without the sender-bearing payload (shape pin)', () => {
  assert.doesNotMatch(
    src,
    /handle(RemoteCompact|StatusCommand)\(chatId\)/,
    `a bare single-argument call is an ungated rail; ${SHAPE}`,
  )
  // Poll: the row itself carries the flat sender fields.
  assert.match(src, /remote compact requested via poll[\s\S]{0,160}?handleRemoteCompact\(chatId, msg\.message\)/, SHAPE)
  assert.match(src, /status requested via poll[\s\S]{0,160}?handleStatusCommand\(chatId, msg\.message\)/, SHAPE)
  // WebSocket: the inbound_message payload with its nested sender block.
  assert.match(src, /remote compact requested via ws[\s\S]{0,160}?handleRemoteCompact\(chatId, payload \?\? \{\}\)/, SHAPE)
  assert.match(src, /status requested via ws[\s\S]{0,160}?handleStatusCommand\(chatId, payload \?\? \{\}\)/, SHAPE)
  // /login: the same payloads, plus the arguments the route resolved.
  assert.match(src, /login requested via poll[\s\S]{0,200}?handleLoginCommand\(chatId, msg\.message, slashRoute\.commandArgs\)/, SHAPE)
  assert.match(src, /login requested via ws[\s\S]{0,200}?handleLoginCommand\(chatId, payload \?\? \{\}, slashRoute\.commandArgs\)/, SHAPE)
  assert.match(src, /login requested via stream[\s\S]{0,200}?handleLoginCommand\(chatId, view\.raw, slashRoute\.commandArgs\)/, SHAPE)
  assert.equal(count(/handleLoginCommand\(/), 4, 'its declaration and the three rails, nothing else')
})

test('the stream rail hands /status the raw replayed row, inside its status branch (shape pin)', () => {
  const body = functionBody('forwardStreamInbound')
  const statusAt = body.indexOf("slashRoute.kind === 'status'")
  assert.ok(statusAt >= 0, 'the stream rail routes status at all')
  const branch = body.slice(statusAt, body.indexOf('\n  }\n', statusAt) + 4)
  assert.match(branch, /handleStatusCommand\(chatId, view\.raw\)/, `the exact call; ${SHAPE}`)
  assert.equal((branch.match(/handleStatusCommand\(/g) ?? []).length, 1, 'one call, with the payload')
})

test('each handler is one runDaemonCommand call whose act is the real work, invoked nowhere else (shape pin)', () => {
  assert.equal(count(/runDaemonCommand\(\{/), 3, `one seam call per handler; ${SHAPE}`)
  assert.equal(
    count(/act: \(verdict\) =>\n\s+loginController\.command\(chatId, commandArgs, \{\n\s+inRoom: isRoomContext\(\{\n\s+relationship: verdict\.sender\.relationship,\n\s+payload,\n\s+isMeetingChat: meetingIdByChatId\.has\(chatId\),/),
    1,
    SHAPE,
  )
  assert.equal(count(/loginController\.command\(/), 1, 'the sign-in starts only from the act lambda')
  assert.equal(count(/act: \(\) => compactAsOwner\(chatId\)/), 1, SHAPE)
  assert.equal(count(/act: \(verdict\) => answerStatus\(chatId, verdict\.audience\)/), 1, SHAPE)
  assert.equal(count(/compactAsOwner\(/), 2, 'its declaration and the act lambda, nothing else')
  assert.equal(count(/answerStatus\(/), 2, 'its declaration and the act lambda, nothing else')
  assert.equal(count(/judgeDaemonCommand/), 0, 'server.ts never judges on its own; the seam does')
  assert.match(
    src,
    /async function compactAsOwner\(chatId: string\): Promise<void> \{\n  if \(ownerResetPending\(\)\) return sendDaemonText\(chatId, STARTING_LINE\)\n  if \(!compactTarget\) \{/,
    'the work starts with the capability check, which the seam therefore sits in front of',
  )
  for (const name of ['handleRemoteCompact', 'handleStatusCommand', 'handleLoginCommand']) {
    const body = functionBody(name)
    assert.equal((body.match(/\bawait\b/g) ?? []).length, 1, `${name}: exactly one await, the seam call`)
    assert.doesNotMatch(body, /sendDaemonText\(chatId,/, `${name}: sends nothing on its own`)
  }
})

test('the COMPACT injection exists in exactly one place, inside compactAsOwner (shape pin)', () => {
  // The measured bypass: a rail running the compact injection itself before
  // calling the gated handler. 0.39.9 pinned this as a count of EVERY
  // buildInjectionSteps call, which was right while compact was the only
  // injection the daemon performed. 0.42.0's goal lane adds a second, for a
  // different action kind ('goalClear'), reached only from the owner's own
  // pause, stop and frame, never from a slash route, so the blunt count went
  // red on a feature rather than on a bypass.
  //
  // Pinned by KIND instead, which is STRICTER for the property that matters:
  // a second COMPACT injection anywhere still fails, and any future injection
  // that smuggles the compact kind in fails too, neither of which the old
  // count could distinguish from an ordinary new feature.
  assert.equal(
    count(/buildInjectionSteps\(compactTarget, 'compact'\)/),
    1,
    `a rail running the compact injection itself would make this two; ${SHAPE}`,
  )
  assert.match(functionBody('compactAsOwner'), /buildInjectionSteps\(compactTarget, 'compact'\)/)
  // Every OTHER injection site must be a different action kind. Read the kind
  // argument of each call and assert exactly one of them is 'compact'.
  const kinds = [...src.matchAll(/buildInjectionSteps\(compactTarget, '([a-zA-Z]+)'\)/g)].map(
    (m) => m[1],
  )
  assert.equal(
    kinds.filter((k) => k === 'compact').length,
    1,
    `exactly one call may carry the compact kind, found ${kinds.join(', ')}; ${SHAPE}`,
  )
})

test('the seam is imported from the real module (shape pin)', () => {
  assert.match(
    src,
    /^import \{\n  isOwnerSender,\n  readSlashSender,\n  runDaemonCommand,\n  type DaemonCommandAudience,\n\} from '\.\/lib\/daemon-command-sender\.js'$/m,
    `the seam must come from lib/daemon-command-sender.ts; ${SHAPE}`,
  )
})
