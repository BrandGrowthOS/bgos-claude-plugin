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
  accountNoticeBody,
  accountNoticeText,
  accountRefusalIn,
  accountRefusalWords,
  accountRule,
  accountScreenIn,
  accountSwitchBody,
  decideAccountRefusal,
  learnLogin,
  loginKeyOf,
  ownerMainChat,
  parseAccountNotice,
  parseAccountSwitch,
  postAccountNotice,
  quotesAccountRefusal,
  refusalPaintedIn,
  refusalStands,
  rememberSession,
  sameLogin,
  screenRefusal,
  sessionOwnerKey,
} from '../lib/account-refusal.mjs'
import { accountNoticeChat, createAccountNoticeIntake } from '../lib/account-notice.ts'
import { createChatOwnership } from '../lib/chat-ownership.ts'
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

test('the words: which ones say the account is another one, which only asks for a restart, and that other refusals are neither', () => {
  for (const words of WORDS) assert.equal(accountRefusalWords(words), words.startsWith('Restart') ? 'sign_in' : 'account', words)
  for (const words of [
    '',
    'Please run /login',
    'Nothing was sent: the computer running this session is offline.',
    "Nothing was sent: this session's sign-in couldn't be confirmed. Try again. If this continues, start a new session.",
    'The owner wrote: This session belongs to another account, so nothing was sent.',
  ]) {
    assert.equal(accountRefusalWords(words), null, words)
  }
})

test('the transcript: refused only while the newest word of the session itself, since this launch, is the refusal', () => {
  const table: Array<[string, string[], number, { refused: string | null; answeredAt: number | null }]> = [
    ['a refused first message', [owner(1, 'hi'), refusal(2)], 0, { refused: 'account', answeredAt: null }],
    ['refused in the middle of its life', [answer(1), owner(2, 'hi'), refusal(3)], 0, { refused: 'account', answeredAt: since(1) }],
    ['an answer after it ends it', [refusal(1), owner(2, 'hi'), answer(3)], 0, { refused: null, answeredAt: since(3) }],
    ['a refusal from before this launch', [refusal(1)], 5, { refused: null, answeredAt: null }],
    ["a subagent's refusal", [refusal(1, WORDS[0], { isSidechain: true })], 0, { refused: null, answeredAt: null }],
    ['the owner quoting it', [owner(1, WORDS[0]!)], 0, { refused: null, answeredAt: null }],
    ['the agent quoting it', [answer(1, WORDS[0])], 0, { refused: null, answeredAt: since(1) }],
    ['another refused request', [refusal(1, 'Prompt is too long')], 0, { refused: null, answeredAt: null }],
    ['a torn line', ['{"type":"assis', refusal(2)], 0, { refused: 'account', answeredAt: null }],
    ['an answer with no time', [line(1, { timestamp: undefined }, { model: 'm', content: 'x' })], 0, { refused: null, answeredAt: 0 }],
    ['nothing at all', [], 0, { refused: null, answeredAt: null }],
  ]
  for (const [what, lines, from, want] of table) assert.deepEqual(accountRefusalIn(lines.join('\n'), since(from)), want, what)
  for (const words of WORDS) assert.equal(accountRefusalIn(refusal(1, words), since(0)).refused, accountRefusalWords(words), words)
  assert.deepEqual(accountRefusalIn(null, 0), { refused: null, answeredAt: null })
})

const A = 'aaa.o1'
const B = 'bbb.o1'
const HOUR = 3_600_000
const NONE = parseAccountSwitch(null)
/** What the launcher does about a refused session, as one word (and the session, when it goes back to one). */
const decide = (over: Record<string, unknown>) => {
  const out: any = decideAccountRefusal({ sessionId: OLD, words: 'account', record: NONE, owner: A, login: B, answeredAt: null, now: 10 * HOUR, ...over } as any)
  return out.action === 'resume' ? `resume ${out.sessionId === OLD ? 'old' : 'fresh'}` : out.action === 'stop' ? `stop ${out.outcome}` : out.action
}

test('a new session only for a login that differs: what the transcript and .claude.json say outranks the words', () => {
  assert.equal(decide({}), 'fresh')
  assert.equal(decide({ login: A }), 'restart', 'the same login, whatever the words say')
  assert.equal(decide({ login: A, record: { ...NONE, restarted: { sessionId: OLD, at: 1 } } }), 'stop restart_refused')
  assert.equal(decide({ login: null }), 'fresh', "nothing to compare: Claude's own words say it is another account")
  assert.equal(decide({ owner: null }), 'fresh')
  assert.equal(decide({ owner: 'aaa.', login: A }), 'restart', 'the same account, its organization not named: nothing shows another login')
  assert.equal(decide({ owner: 'bbb.', login: A }), 'fresh', 'another account, whatever its organization')
})

test('"Restart Claude Code ..." never ends in another session, whatever the login is: one restart, then the stop', () => {
  const restarted = (login: string | null) => ({ ...NONE, sessions: [{ sessionId: FRESH, login: B }], restarted: { sessionId: OLD, at: 5 * HOUR, login } })
  const finish = (over: Record<string, unknown>) => decide({ words: 'sign_in', ...over })
  for (const login of [A, B, null]) {
    assert.equal(finish({ login }), 'restart', String(login))
    assert.equal(finish({ login, record: restarted(login) }), 'stop restart_refused', String(login))
    assert.equal(finish({ login, record: restarted(login), answeredAt: 6 * HOUR }), 'restart', 'it answered since, hours ago')
    assert.equal(finish({ login, record: restarted(login), answeredAt: 5.5 * HOUR, now: 5.6 * HOUR }), 'stop restart_refused', 'not twice in an hour')
  }
  // Signing in to another account is what the sentence asks a restart for, however recent the last one was.
  assert.equal(finish({ login: B, record: restarted(A), now: 5.1 * HOUR }), 'restart')
  assert.equal(finish({ login: B, record: restarted(null), now: 5.1 * HOUR }), 'stop restart_refused', 'a login nobody could read is no proof of a change')
})

test('a quick death proves nothing while a refusal stands: the last word of the session, or a start made for one that has not answered', () => {
  const relaunched = { ...NONE, relaunched: { sessionId: OLD, at: 5, exits: [] } }
  const stands = (record: object, end: object) => refusalStands({ sessionId: OLD, record: record as any, refused: null, answeredAt: null, ...end })
  assert.equal(stands(NONE, {}), false)
  assert.equal(stands(NONE, { refused: 'account' }), true)
  assert.equal(stands(relaunched, {}), true)
  assert.equal(stands(relaunched, { answeredAt: 4 }), true, 'answered before it only')
  assert.equal(stands(relaunched, { answeredAt: 6 }), false)
  assert.equal(stands(relaunched, { refused: 'sign_in', answeredAt: 6 }), true, 'refused again after that answer')
  assert.equal(stands({ ...NONE, relaunched: { ...relaunched.relaunched, sessionId: FRESH } }, {}), false, 'another session')
})

test('one new session per account switch: the new one refused before it ever answered is the end, unless the login changed again', () => {
  const record = { ...NONE, freshSession: FRESH, at: 9.5 * HOUR, sessions: [{ sessionId: OLD, login: A }, { sessionId: FRESH, login: B }] }
  const fresh = (over: Record<string, unknown>) => decide({ sessionId: FRESH, record, owner: null, ...over })
  assert.equal(fresh({}), 'stop fresh_refused', 'the new session is refused too')
  assert.equal(fresh({ owner: A }), 'stop fresh_refused', 'the login it was started on outranks the owner line, or this would never end')
  assert.equal(fresh({ login: null }), 'stop fresh_refused', 'a login that cannot be read is no proof of another switch')
  assert.equal(fresh({ login: 'ccc.o1' }), 'fresh', 'the owner signed in to yet another account')
  assert.equal(fresh({ answeredAt: HOUR }), 'restart', 'it worked, and the login is still the same')
  assert.equal(fresh({ answeredAt: HOUR, login: null }), 'stop fresh_refused', 'no login to compare: not again inside the hour')
  assert.equal(fresh({ answeredAt: HOUR, login: null, now: 10.5 * HOUR }), 'fresh')
})

test('a login this agent had a session on before gets that session back, when it can be resumed there', () => {
  const record = { ...NONE, freshSession: FRESH, at: 1, sessions: [{ sessionId: OLD, login: A }, { sessionId: FRESH, login: B }] }
  assert.equal(decide({ sessionId: FRESH, record, login: A, answeredAt: 2 }), 'resume old')
  assert.equal(decide({ sessionId: OLD, record, login: B, answeredAt: 2 }), 'resume fresh')
  assert.equal(decide({ sessionId: FRESH, record, login: A, answeredAt: 2, resumable: () => false }), 'fresh', 'no transcript on this login')
  assert.equal(decide({ sessionId: FRESH, record: { ...record, sessions: [{ sessionId: OLD, login: null }, record.sessions[1]] }, login: A, answeredAt: 2 }), 'fresh', 'a session nobody knows the owner of is never guessed')
})

test('the record: what the launcher wrote comes back, anything else is left out, and it never grows without end', () => {
  const record = { freshSession: FRESH, at: 5, sessions: [{ sessionId: OLD, login: A }, { sessionId: FRESH, login: null }], restarted: { sessionId: OLD, at: 4, login: A }, relaunched: { sessionId: OLD, at: 4, exits: [5, 6] }, stopped: FRESH }
  assert.deepEqual(parseAccountSwitch(accountSwitchBody(record)), record)
  assert.deepEqual(parseAccountSwitch(accountSwitchBody({ ...record, relaunched: { sessionId: OLD, at: 4, exits: 'x' } } as any)).relaunched, { sessionId: OLD, at: 4, exits: [] })
  for (const raw of [null, '', '{', '[]', '{}', JSON.stringify({ ...record, schemaVersion: 2 })]) assert.deepEqual(parseAccountSwitch(raw), NONE, String(raw))
  assert.deepEqual(parseAccountSwitch(JSON.stringify({ schemaVersion: 1, freshSession: 'x', at: 'y', sessions: [1, { sessionId: 'z' }], restarted: { sessionId: OLD }, relaunched: { at: 4 }, stopped: {} })), NONE)
  let sessions = rememberSession([], OLD, null)
  sessions = rememberSession(sessions, FRESH, B)
  assert.deepEqual(rememberSession(sessions, OLD, A), [{ sessionId: FRESH, login: B }, { sessionId: OLD, login: A }])
  assert.deepEqual(rememberSession(sessions, FRESH, A).at(-1), { sessionId: FRESH, login: B }, 'the login it was known by stays')
  for (let i = 0; i < 40; i++) sessions = rememberSession(sessions, `s${i}`, null)
  assert.equal(sessions.length, 16)
})

test("the login is a short mark of the account and organization, never the owner's own details, and a transcript's owner reads the same", () => {
  const file = (account: string, org: string | undefined = 'o1') => JSON.stringify({ oauthAccount: { accountUuid: account, organizationUuid: org, emailAddress: 'owner@example.com' } })
  const ownerLine = (account: string, org?: string) => JSON.stringify({ type: 'session-owner', accountUuid: account, organizationUuid: org, sessionId: OLD })
  assert.match(loginKeyOf(file('u1'))!, /^[0-9a-f]{12}\.[0-9a-f]{12}$/)
  for (const raw of [null, '', '{', '{}', '{"oauthAccount":{}}']) assert.equal(loginKeyOf(raw), null)
  const ownedBy = (account: string, org?: string) => sessionOwnerKey(`{"type":"mode"}\n${ownerLine(account, org)}\n{"torn`)
  assert.equal(sameLogin(ownedBy('u1', 'o1'), loginKeyOf(file('u1'))), true)
  assert.equal(sameLogin(ownedBy('u2', 'o1'), loginKeyOf(file('u1'))), false)
  assert.equal(sameLogin(ownedBy('u1', 'o2'), loginKeyOf(file('u1'))), false, 'the same person in another organization')
  assert.equal(sameLogin(ownedBy('u1'), loginKeyOf(file('u1'))), true, 'no organization named: the same account, and nothing that says otherwise')
  assert.equal(sameLogin(ownedBy('u2'), loginKeyOf(file('u1'))), false)
  assert.equal(sameLogin(null, loginKeyOf(file('u1'))), null)
  // Only Claude Code's own line counts, not a message that quotes one.
  assert.equal(sessionOwnerKey(owner(1, ownerLine('u1', 'o1'))), null)
  assert.equal(sessionOwnerKey(null), null)
})

test("a conversation that quotes a refusal anywhere is known, however the words are broken over lines; Claude's own refusal is no quote", () => {
  const quotes = [owner(1, WORDS[0]!), answer(1, 'It said "Restart Claude Code\nto finish signing in."'), owner(1, refusal(1)), refusal(1, `Another error: ${WORDS[3]}`)]
  for (const raw of quotes) assert.equal(quotesAccountRefusal(raw), true, raw)
  for (const raw of [null, '', owner(1, 'the session and the account'), answer(1)]) assert.equal(quotesAccountRefusal(raw), false, String(raw))
  // Counted as a quote, it hid the same refusal on the start up screen of the restart (ACCTLOOP3).
  for (const words of WORDS) assert.equal(quotesAccountRefusal([answer(1), refusal(2, words)].join('\n')), false, words)
  assert.equal(quotesAccountRefusal([refusal(1), owner(2, WORDS[0]!)].join('\n')), true, 'a quote beside it still counts')
  // Once the session has answered, that refusal is history that claude paints again (ACCTLOOP4).
  for (const words of WORDS) assert.equal(quotesAccountRefusal([refusal(1, words), answer(2)].join('\n')), true, words)
  assert.equal(quotesAccountRefusal([refusal(1), answer(2), refusal(3)].join('\n')), false, 'refused again: it stands again')
})

// -- ACCTLOOP4: the one rule ------------------------------------------------------------------------------

/** One event put to the rule, and what it says, as `decide` above. */
const rule = (over: Record<string, unknown>): any =>
  accountRule({ event: 'exited', sessionId: OLD, words: null, record: NONE, owner: A, login: A, answeredAt: null, now: 10 * HOUR, newId: () => FRESH, ...over } as any)

test('the rule, no refusal standing: an exit is none of its business, whatever happened before', () => {
  assert.deepEqual(rule({}), { action: 'none' })
  const settled = { ...NONE, stopped: OLD, relaunched: { sessionId: OLD, at: 5 * HOUR, exits: [5 * HOUR, 5 * HOUR] } }
  assert.deepEqual(rule({ record: settled, answeredAt: 6 * HOUR }), { action: 'none' })
  assert.deepEqual(rule({ record: settled, answeredAt: 6 * HOUR, moved: true }), { action: 'none' })
})

test("the rule, a refusal standing: every exit counts within the hour, the third is the stop, and a person's restart has three of its own", () => {
  let record: any = NONE
  const exit = (now: number, over = {}) => {
    const out = rule({ record, refused: 'sign_in', now, ...over })
    record = out.record
    return out.action === 'stop' ? `stop ${out.outcome} ${out.exits} ${out.tell}` : out.action
  }
  assert.deepEqual([exit(HOUR), exit(1.4 * HOUR), exit(1.8 * HOUR)], ['again', 'again', 'stop keeps_exiting 3 true'])
  assert.deepEqual([exit(1.9 * HOUR), exit(2 * HOUR), exit(2.1 * HOUR)], ['again', 'again', 'stop keeps_exiting 3 false'], 'told once')
  assert.deepEqual([exit(4 * HOUR), exit(5 * HOUR), exit(6 * HOUR), exit(7 * HOUR)], ['again', 'again', 'again', 'again'], 'an hour apart each')
  // It answered, and is refused again: another refusal, with its own count and its own notice.
  const answered = { answeredAt: 7.5 * HOUR }
  assert.deepEqual([exit(8 * HOUR, answered), exit(8.1 * HOUR, answered), exit(8.2 * HOUR, answered)], ['again', 'again', 'stop keeps_exiting 3 true'])
})

test('the rule, the third exit: the one new session when the login is known to differ, else the conversation is kept', () => {
  const twice = { ...NONE, relaunched: { sessionId: OLD, at: 9 * HOUR, exits: [9.8 * HOUR, 9.9 * HOUR] } }
  const third = (over: Record<string, unknown>) => {
    const out = rule({ record: twice, words: 'account', ...over })
    return out.action === 'stop' ? out.outcome : `${out.action} ${out.sessionId === OLD ? 'old' : 'fresh'}`
  }
  assert.equal(third({ login: B }), 'fresh fresh')
  assert.equal(third({ login: B, words: null, refused: 'account' }), 'fresh fresh')
  assert.equal(third({ login: B, words: 'sign_in', refused: 'account' }), 'keeps_exiting', 'the last words outrank the older ones')
  assert.equal(third({ login: B, words: null }), 'keeps_exiting', 'nothing names another account')
  for (const login of [A, null]) assert.equal(third({ login }), 'keeps_exiting', String(login))
  assert.equal(third({ login: B, moved: true }), 'moved old', "HOAI's own move comes first")
  const fresh = { ...NONE, freshSession: OLD, at: 9 * HOUR, sessions: [{ sessionId: OLD, login: B }], relaunched: twice.relaunched }
  assert.equal(third({ record: fresh, login: B }), 'fresh_exits', 'the new session itself: never another one for the same login')
})

test('the rule, a refused session: what is done is in the record, and no id for a new session is a stop', () => {
  const fresh = rule({ event: 'refused', words: 'account', login: B })
  assert.deepEqual(fresh, {
    action: 'fresh', sessionId: FRESH,
    record: { freshSession: FRESH, at: 10 * HOUR, sessions: [{ sessionId: OLD, login: A }, { sessionId: FRESH, login: B }], restarted: null, relaunched: { sessionId: FRESH, at: 10 * HOUR, exits: [] }, stopped: null },
  })
  assert.deepEqual(rule({ event: 'refused', words: 'account' }).record.restarted, { sessionId: OLD, at: 10 * HOUR, login: A })
  assert.equal(rule({ event: 'refused', words: 'account', login: B, newId: () => 'x' }).outcome, 'fresh_refused')
  const twice = rule({ event: 'refused', words: 'account', sessionId: FRESH, record: fresh.record, owner: B, login: B, now: 11 * HOUR })
  assert.deepEqual([twice.action, twice.outcome, twice.tell, twice.record.stopped], ['stop', 'fresh_refused', true, FRESH])
  assert.equal(rule({ event: 'refused', words: 'account', sessionId: FRESH, record: twice.record, owner: B, login: B, now: 12 * HOUR }).tell, false)
})

test('words that may be an old line painted again: they prove another account only when the logins are known to differ', () => {
  assert.equal(decide({ certain: false }), 'fresh', 'known to differ')
  assert.equal(decide({ certain: false, login: null }), 'restart')
  assert.equal(decide({ certain: false, owner: null }), 'restart')
  const screen = (over: Record<string, unknown>) => screenRefusal({ named: 'account', screen: WORDS[0]!, lastWord: null, answeredAt: null, startedAt: 5, ...over } as any)
  const worth = (certain: boolean, answered = false) => ({ words: 'account', answered, certain })
  assert.deepEqual(screen({}), worth(true), 'the conversation holds no such words')
  assert.deepEqual(screen({ lastWord: 'account' }), worth(false))
  assert.deepEqual(screen({ lastWord: 'sign_in' }), worth(true), 'other words than the ones in it')
  assert.deepEqual(screen({ lastWord: 'account', screen: 'Started as a Logged in as b' }), worth(true), 'the whole screen')
  assert.deepEqual(screen({ answeredAt: 5 }), worth(true, true), 'it answered in this launch')
  assert.deepEqual(screen({ answeredAt: 4 }), worth(true))
  assert.deepEqual(screen({ answeredAt: 5, lastWord: 'account' }), worth(false), 'and was refused after that')
})

test('the rule, a session that had answered when its claude was ended over an old line: started again whatever the login is, the third time within the hour is the stop', () => {
  let record: any = NONE
  const mistaken = (now: number) => {
    const out = rule({ event: 'refused', words: 'account', answered: true, login: B, record, answeredAt: now - 1, now })
    record = out.record
    return out.outcome ?? `${out.action} ${out.sessionId === OLD ? 'old' : 'fresh'}`
  }
  assert.deepEqual([mistaken(HOUR), mistaken(1.1 * HOUR), mistaken(1.2 * HOUR)], ['mistaken old', 'mistaken old', 'keeps_exiting'])
  record = NONE
  assert.deepEqual([mistaken(HOUR), mistaken(2 * HOUR), mistaken(3 * HOUR)], ['mistaken old', 'mistaken old', 'mistaken old'])
})

test('the last words of a claude that exits: which refusal they hold, if any', () => {
  for (const words of WORDS) assert.equal(refusalPaintedIn(`Claude Code v2 > ${words} more`), accountRefusalWords(words), words)
  for (const words of ['', null, 'Segmentation fault']) assert.equal(refusalPaintedIn(words), null)
})

test('the login a session answered on fills in what its transcript does not name, and changes nothing that is known', () => {
  const learn = (owner: string | null, login: string | null, sessions: object[] = []) =>
    learnLogin({ record: { ...NONE, sessions } as any, sessionId: OLD, owner, login })?.sessions ?? null
  assert.deepEqual(learn(null, A), [{ sessionId: OLD, login: A }])
  assert.deepEqual(learn('aaa.', A), [{ sessionId: OLD, login: A }])
  assert.deepEqual(learn('aaa.', A, [{ sessionId: OLD, login: 'aaa.' }, { sessionId: FRESH, login: B }]), [{ sessionId: FRESH, login: B }, { sessionId: OLD, login: A }])
  assert.equal(learn(A, B), null)
  assert.equal(learn('aaa.', B), null, 'another account')
  for (const login of [null, 'aaa.']) assert.equal(learn(null, login), null, String(login))
})

test("the launch status: refused for the account is the block's own verdict, never the words on the screen", () => {
  const at = '2026-12-15 20:00:00 '
  assert.equal(accountScreenIn(`${at}outcome=gate-held:account why=gate-refused:account answered=[] screen="x" tries=3`), 'account')
  assert.equal(accountScreenIn(`${at}outcome=exited-during-startup why=gate-refused:account answered=[] rc=1`), 'account')
  assert.equal(accountScreenIn(`${at}outcome=gate-held:unfinished why=gate-refused:unfinished answered=[] screen="x" tries=3`), 'sign_in')
  assert.equal(accountScreenIn(`${at}outcome=gate-held:login why=gate-refused:login answered=[] screen=" why=gate-refused:account "`), null)
  assert.equal(accountScreenIn(null), null)
})

const notice = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ schemaVersion: 1, key: `${FRESH}:fresh_started`, outcome: 'fresh_started', at: at(0), ...over })

test("the owner's words: the sentence from the brief, and one that says where it stopped and what to do", () => {
  assert.equal(accountNoticeText(parseAccountNotice(notice())!), 'Started a new session after the account switch; the old conversation stays on the other account.')
  const stopped = accountNoticeText(parseAccountNotice(notice({ key: `${FRESH}:fresh_refused`, outcome: 'fresh_refused' }))!)
  assert.match(stopped, /^Claude refuses this agent on the account this computer is signed in to now, in a new session too, so it stopped there\. /)
  assert.match(stopped, /sign in to Claude .* with the account this agent should use, then restart the agent and send your last message again\.$/)
  // ACCTLOOP2: no new session was started here, so none is claimed.
  const kept = accountNoticeText({ outcome: 'restart_refused' })
  assert.match(kept, /a restart did not help, so it stopped there\. Its conversation is kept\. .*restart the agent and send your last message again\.$/)
  assert.doesNotMatch(kept, /new session|account switch/)
  assert.match(accountNoticeText({ outcome: 'earlier_resumed' }), /^Went back to the conversation this agent had on the account signed in now/)
  // ACCTLOOP3: claude closed, and that is all that is known.
  const exits = accountNoticeText({ outcome: 'keeps_exiting' })
  assert.match(exits, /^Claude refused this agent's session, and now Claude closes again each time it starts, so it stopped there\. Its conversation is kept\. /)
  assert.doesNotMatch(exits, /new session|account switch/)
  // ACCTLOOP4: the owner may not have heard of the new session yet; and the way out when only the organization differs.
  const freshExits = accountNoticeText({ outcome: 'fresh_exits' })
  assert.match(freshExits, /^Started a new session after the account switch, but Claude closes again each time it starts, so it stopped there\. The old conversation stays on the other account\. /)
  assert.match(kept, /more than one organization, sign in to the one this conversation began in\./)
  for (const outcome of ['fresh_started', 'earlier_resumed', 'fresh_refused', 'restart_refused', 'keeps_exiting', 'fresh_exits']) {
    assert.equal(parseAccountNotice(accountNoticeBody({ sessionId: FRESH, outcome, at: 0 }))?.outcome, outcome)
  }
  // Going back to the same session a second time is news again, not a duplicate the daemon drops.
  const key = (at: number) => parseAccountNotice(accountNoticeBody({ sessionId: OLD, outcome: 'earlier_resumed', at }))?.key
  assert.notEqual(key(0), key(1_000))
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

test("the daemon's half picks the owner's chat the same way: with nobody named and two main chats, it posts nowhere", () => {
  const pick = (rows: Array<{ id: number; kind?: string; userId?: string }>) => {
    const ownership = createChatOwnership('kc')
    for (const { id, kind = 'main', userId } of rows) ownership.noteRow({ chatId: id, kind, userId })
    return accountNoticeChat({ mainChatIds: rows.filter((r) => (r.kind ?? 'main') === 'main').map((r) => String(r.id)), ownership })
  }
  assert.equal(pick([{ id: 2 }, { id: 4 }]), null, 'no guess')
  assert.equal(pick([{ id: 4 }]), '4')
  assert.equal(pick([{ id: 2, userId: 'guest' }, { id: 4, userId: 'kc' }]), '4')
  assert.equal(pick([{ id: 2, userId: 'guest' }]), null)
  assert.equal(pick([{ id: 2, userId: 'guest' }, { id: 4 }]), null, 'one of them may still be somebody else again')
  assert.equal(pick([{ id: 9, kind: 'group', userId: 'kc' }]), null)
  // A chat the owner was seen writing in is the owner's, whatever the rows leave out.
  const seen = createChatOwnership('kc')
  seen.noteAuthor('4', 'kc')
  assert.equal(accountNoticeChat({ mainChatIds: ['2', '4'], ownership: seen }), '4')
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
  assert.match(wiring.slice(0, 400), /post: \(text\) => postOwnerNotice\(text, accountNoticeChat\(\{ mainChatIds, ownership: chatOwnership \}\)\)/)
})
