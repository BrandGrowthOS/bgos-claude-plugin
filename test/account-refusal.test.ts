/**
 * lib/account-refusal.mjs and lib/account-notice.ts: which words mean "this session belongs to
 * another Claude account", what the launcher may do about it (one new session, then stop), and what
 * the owner is told. Pure parts and fakes only: no file system, no backend, no login.
 *
 * Run: npx tsx --test test/account-refusal.test.ts
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  accountNoticeText,
  accountRefusalIn,
  decideAccountRefusal,
  isAccountRefusalText,
  isAccountRefusedLaunch,
  loginKeyOf,
  ownerMainChat,
  parseAccountNotice,
  parseAccountSwitch,
  postAccountNotice,
} from '../lib/account-refusal.mjs'
import { createAccountNoticeIntake } from '../lib/account-notice.ts'
import { POSTED_BY_CONNECTION, POSTED_BY_FIELD } from '../lib/session-status-contract.ts'

const OLD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const FRESH = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
/** Word for word from the string table of Claude Code 2.1.347. */
const WORDS = [
  'This session belongs to another account, so nothing was sent. Send a message to choose which account to use.',
  'This session belongs to another account. Send a message to see your options.',
  'Restart Claude Code to finish signing in.',
  "Nothing was sent: this session can't continue on your current sign-in. To continue it here, sign in again with the account or API key it began with. To keep your current sign-in, start a new session.",
]

const at = (s: number) => new Date(Date.parse('2026-12-15T20:00:00.000Z') + s * 1000).toISOString()
const line = (s: number, over: Record<string, unknown>, message: Record<string, unknown>) =>
  JSON.stringify({ type: 'assistant', isSidechain: false, timestamp: at(s), ...over, message: { role: 'assistant', ...message } })
const said = (text: string) => [{ type: 'text', text }]
/** The record 2.1.339 to 2.1.346 left for a refused turn (its shape read from real transcripts). */
const refusal = (s: number, text = WORDS[0]!, over: Record<string, unknown> = {}) =>
  line(s, { isApiErrorMessage: true, error: 'invalid_request', ...over }, { model: '<synthetic>', content: said(text) })
const answer = (s: number, text = 'done') => line(s, {}, { model: 'claude-opus-5-5', content: said(text) })
const owner = (s: number, text: string) => JSON.stringify({ type: 'user', timestamp: at(s), message: { role: 'user', content: text } })
const since = (s: number) => Date.parse(at(s))

test('the words: the 2.1.347 sentence, its variant and the two neighbours are the account case; other refusals are not', () => {
  for (const words of WORDS) assert.equal(isAccountRefusalText(words), true, words)
  for (const words of [
    '',
    'Please run /login',
    'Nothing was sent: the computer running this session is offline.',
    'The owner wrote: This session belongs to another account, so nothing was sent.',
  ]) {
    assert.equal(isAccountRefusalText(words), false, words)
  }
})

test('the transcript: refused only while the newest word of the session itself, since this launch, is the refusal', () => {
  const table: Array<[string, string[], number, { refused: boolean; answered: boolean }]> = [
    ['a refused first message', [owner(1, 'hi'), refusal(2)], 0, { refused: true, answered: false }],
    ['refused in the middle of its life', [answer(1), owner(2, 'hi'), refusal(3)], 0, { refused: true, answered: true }],
    ['an answer after it ends it', [refusal(1), owner(2, 'hi'), answer(3)], 0, { refused: false, answered: true }],
    ['a refusal from before this launch', [refusal(1)], 5, { refused: false, answered: false }],
    ["a subagent's refusal", [refusal(1, WORDS[0], { isSidechain: true })], 0, { refused: false, answered: false }],
    ['the owner quoting it', [owner(1, WORDS[0]!)], 0, { refused: false, answered: false }],
    ['the agent quoting it', [answer(1, WORDS[0])], 0, { refused: false, answered: true }],
    ['another refused request', [refusal(1, 'Prompt is too long')], 0, { refused: false, answered: false }],
    ['a torn line', ['{"type":"assis', refusal(2)], 0, { refused: true, answered: false }],
    ['nothing at all', [], 0, { refused: false, answered: false }],
  ]
  for (const [what, lines, from, want] of table) assert.deepEqual(accountRefusalIn(lines.join('\n'), since(from)), want, what)
  for (const words of WORDS) assert.equal(accountRefusalIn(refusal(1, words), since(0)).refused, true, words)
  assert.deepEqual(accountRefusalIn(null, 0), { refused: false, answered: false })
})

test('one new session per account switch: the new one refused before it ever answered is the end, unless the login changed again', () => {
  const record = { fromSession: OLD, freshSession: FRESH, login: 'aaa', stopped: false }
  const decide = (over: Record<string, unknown>) => decideAccountRefusal({ sessionId: FRESH, record, answered: false, login: 'aaa', ...over })
  assert.equal(decide({ sessionId: OLD, record: null }), 'fresh', 'the first refusal')
  assert.equal(decide({ sessionId: OLD }), 'fresh', 'an older session, put back by hand')
  assert.equal(decide({}), 'stop', 'the new session is refused too')
  assert.equal(decide({ login: null }), 'stop', 'a login that cannot be read is no proof of another switch')
  assert.equal(decide({ record: { ...record, login: null } }), 'stop')
  assert.equal(decide({ login: 'bbb' }), 'fresh', 'the owner signed in to yet another account')
  assert.equal(decide({ answered: true }), 'fresh', 'it worked, so this is a later switch')
})

test('the record of the switch is read back whole or not at all', () => {
  const record = { schemaVersion: 1, fromSession: OLD, freshSession: FRESH, login: 'aaa', stopped: true }
  assert.deepEqual(parseAccountSwitch(JSON.stringify(record)), { fromSession: OLD, freshSession: FRESH, login: 'aaa', stopped: true })
  for (const raw of [null, '', '{', '[]', '{}', JSON.stringify({ ...record, freshSession: 'x' }), JSON.stringify({ ...record, schemaVersion: 2 })]) {
    assert.equal(parseAccountSwitch(raw), null, String(raw))
  }
})

test("the login is a short mark of the account and organization, never the owner's own details", () => {
  const file = (account: string, org = 'o1') => JSON.stringify({ oauthAccount: { accountUuid: account, organizationUuid: org, emailAddress: 'owner@example.com' } })
  assert.match(loginKeyOf(file('u1'))!, /^[0-9a-f]{12}$/)
  assert.equal(loginKeyOf(file('u1')), loginKeyOf(file('u1')))
  assert.notEqual(loginKeyOf(file('u1')), loginKeyOf(file('u2')))
  assert.notEqual(loginKeyOf(file('u1')), loginKeyOf(file('u1', 'o2')))
  for (const raw of [null, '', '{', '{}', '{"oauthAccount":{}}']) assert.equal(loginKeyOf(raw), null)
})

test("the launch status: refused for the account is the block's own verdict, never the words on the screen", () => {
  const at = '2026-12-15 20:00:00 '
  assert.equal(isAccountRefusedLaunch(`${at}outcome=gate-held:account why=gate-refused:account answered=[] screen="x" tries=3`), true)
  assert.equal(isAccountRefusedLaunch(`${at}outcome=exited-during-startup why=gate-refused:account answered=[] rc=1`), true)
  assert.equal(isAccountRefusedLaunch(`${at}outcome=gate-held:login why=gate-refused:login answered=[] screen=" why=gate-refused:account "`), false)
  assert.equal(isAccountRefusedLaunch(null), false)
})

const notice = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ schemaVersion: 1, key: `${FRESH}:fresh_started`, outcome: 'fresh_started', at: at(0), ...over })

test("the owner's words: the sentence from the brief, and one that says where it stopped and what to do", () => {
  assert.equal(accountNoticeText(parseAccountNotice(notice())!), 'Started a new session after the account switch; the old conversation stays on the other account.')
  const stopped = accountNoticeText(parseAccountNotice(notice({ key: `${FRESH}:fresh_refused`, outcome: 'fresh_refused' }))!)
  assert.match(stopped, /^Claude refuses this agent on the account this computer is signed in to now, in a new session too, so it stopped there\. /)
  assert.match(stopped, /sign in to Claude .* with the account this agent should use, then restart the agent and send your last message again\.$/)
})

test('a notice file is taken only when every field is one the launcher writes', () => {
  for (const raw of ['', '{', '[]', notice({ schemaVersion: 2 }), notice({ outcome: 'hello' }), notice({ key: 'a b' }), notice({ at: 'soon' })]) {
    assert.equal(parseAccountNotice(raw), null, raw)
  }
})

test('the daemon posts each notice once, takes the file, and tries again after a failed post', async () => {
  const files = new Map<string, string>([['/n', notice()]])
  const posted: string[] = []
  let ok = false
  let now = 0
  const intake = createAccountNoticeIntake({
    path: '/n',
    readFile: (p: string) => files.get(p) ?? null,
    removeFile: (p: string) => void files.delete(p),
    post: async (text: string) => (ok && posted.push(text), ok),
    now: () => now,
    log: () => {},
  })
  assert.equal((await intake.tick()).reason, 'post_failed')
  assert.equal((await intake.tick()).reason, 'retry_later')
  assert.equal(files.size, 1)
  ok = true
  now += 60_000
  assert.equal((await intake.tick()).reason, 'posted')
  assert.equal(files.size, 0)
  files.set('/n', notice())
  assert.equal((await intake.tick()).reason, 'duplicate')
  assert.equal(posted.length, 1)
  files.set('/n', '{"outcome":"anything"}')
  assert.equal((await intake.tick()).reason, 'invalid')
  assert.equal(posted.length, 1)
  assert.equal(files.size, 0)
})

test("the launcher's own post goes to the owner's main chat with this agent, never a group or somebody else's chat", () => {
  const rows = [
    { id: 1, assistantId: 900, kind: 'group', userId: 'kc' },
    { id: 2, assistantId: 900, kind: 'main', userId: 'guest' },
    { id: 3, assistantId: 901, kind: 'main', userId: 'kc' },
    { id: 4, assistantId: 900, kind: 'main', userId: 'kc' },
  ]
  assert.equal(ownerMainChat(rows, 900, 'kc'), 4)
  assert.equal(ownerMainChat(rows.slice(0, 3), 900, 'kc'), null, "a guest's chat is never used")
  assert.equal(ownerMainChat([{ id: 5, assistantId: 900, kind: 'main' }], 900, 'kc'), 5, 'a server that names no user: the one main chat')
  assert.equal(ownerMainChat([{ id: 5, assistantId: 900, kind: 'main' }, { id: 6, assistantId: 900, kind: 'main' }], 900, 'kc'), null, 'two of them: no guess')
  assert.equal(ownerMainChat('nonsense', 900, 'kc'), null)
})

test("the launcher posts with the agent's own pairing, marked as the connection's words, and any failure is a plain false", async () => {
  const calls: Array<{ url: string; init: any }> = []
  const server = (over: { inbox?: unknown; status?: number } = {}) => async (url: string, init: any) => {
    calls.push({ url, init })
    if (url.endsWith('/peers/inbox')) return { ok: true, json: async () => over.inbox ?? { chats: [{ id: 4, assistantId: 900, kind: 'main', userId: 'kc' }] } }
    return { ok: (over.status ?? 200) < 300 }
  }
  const input = { apiBase: 'https://example.test/api/v1', token: 'pair-token', assistantId: '900', ownerUserId: 'kc', text: 'words', now: 0 }
  assert.equal(await postAccountNotice({ ...input, fetchImpl: server() as never }), true)
  assert.deepEqual(calls.map((c) => c.url), ['https://example.test/api/v1/peers/inbox', 'https://example.test/api/v1/send-message'])
  for (const { init } of calls) {
    assert.equal(init.headers['X-BGOS-Pairing'], 'pair-token')
    assert.equal(init.redirect, 'error', 'the pairing never follows a redirect')
  }
  const body = JSON.parse(calls[1]!.init.body)
  assert.equal(body[POSTED_BY_FIELD], POSTED_BY_CONNECTION)
  delete body[POSTED_BY_FIELD]
  assert.deepEqual(body, { chatId: 4, assistantId: 900, text: 'words', sender: 'assistant', sentDate: new Date(0).toISOString(), hasAttachment: false, files: [] })

  calls.length = 0
  assert.equal(await postAccountNotice({ ...input, fetchImpl: server({ inbox: { chats: [] } }) as never }), false)
  assert.equal(calls.length, 1, 'no chat, no post')
  assert.equal(await postAccountNotice({ ...input, fetchImpl: server({ status: 500 }) as never }), false)
  assert.equal(await postAccountNotice({ ...input, fetchImpl: (async () => { throw new Error('offline') }) as never }), false)
  assert.equal(await postAccountNotice({ ...input, timeoutMs: 20, fetchImpl: (() => new Promise(() => {})) as never }), false, 'a server that never answers')
})

test('server.ts posts the notice from the agent folder the launcher writes to, the way the limit notice is posted', () => {
  const source = readFileSync(join(import.meta.dirname, '..', 'server.ts'), 'utf8')
  const wiring = source.slice(source.indexOf('createAccountNoticeIntake({'))
  assert.match(wiring.slice(0, 400), /pathJoin\(limitNoticeDir, ACCOUNT_NOTICE_FILE_NAME\)/)
  assert.match(wiring.slice(0, 400), /post: postOwnerNotice/)
})
