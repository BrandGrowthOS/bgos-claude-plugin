/**
 * THE WAKE AFTER A USAGE LIMIT STOP (lib/limit-wake.ts).
 *
 * THE CASE. On 21 Dec 2026 an agent hit its weekly limit at 06:31Z. Its owner's messages of 06:35, 06:42 and
 * 06:47 were each taken in and refused ("You've hit your weekly limit"). At 07:01:33Z the owner signed this
 * computer's Claude Code in to another account. Nothing told the session: it sat idle at its prompt, with no
 * screen to press a key on, until the owner wrote again at 07:07Z. The Helper's limit pass saw the new login
 * three times and logged "usage is back (login_changed) but the limit screen is not up (no_picker); nothing
 * pressed" each time.
 *
 * WHAT THESE TESTS HOLD. The rule the agent's own daemon now applies on its 30 s limit sweep:
 *   - a stop is held, the login this computer's Claude Code uses is another one than at the stop, and the
 *     newest prompt was refused at the limit: the session is woken, once for that login;
 *   - no proof, no wake: the same login, a login that cannot be read, a login unknown at the stop;
 *   - never while a prompt that began after the limit record is running;
 *   - a prompt the limit refused is a turn that ended, said once per limit record, because Claude Code runs
 *     no Stop hook for a turn that fails at the API; it ends as a Stop ends it, on the record's own time, and
 *     a background job announced before it is not announced again.
 *
 * Every login here is invented. The real daemon is driven end to end in test/limit-wake.daemon.test.ts.
 *
 * Run with:  node --import tsx --test test/limit-wake.test.ts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import ts from 'typescript'

import { claudeAccountFile } from '../lib/claude-login.ts'
import { applyHookEventToTurn, emptyTurn, parseHookEvent, type Effect, type TurnState } from '../lib/hook-events.ts'
import { agentStateDir } from '../lib/update-readiness.ts'
import { scratchDir } from './helpers/scratch-dirs.ts'

// A namespace import read at use: on a build without the module every test below fails by its own name.
const mod = (): Promise<typeof import('../lib/limit-wake.ts')> => import('../lib/limit-wake.ts')

/** The account file of Claude Code (`.claude.json`), with only what names the login. */
const accountFile = (accountUuid: string, emailAddress: string, organizationUuid: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ numStartups: 7, oauthAccount: { accountUuid, emailAddress, organizationUuid, displayName: 'Someone', ...extra }, projects: {} })

const FIRST = accountFile('11111111-1111-4111-8111-111111111111', 'first@example.test', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
const SECOND = accountFile('22222222-2222-4222-8222-222222222222', 'second@example.test', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
const THIRD = accountFile('33333333-3333-4333-8333-333333333333', 'third@example.test', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc')

// The 21 Dec times.
const PROMPT_AT = Date.parse('2026-12-21T06:47:12.123Z')
const LIMIT_AT = Date.parse('2026-12-21T06:47:12.857Z')

async function logins() {
  const { loginTokenOf } = await mod()
  const A = loginTokenOf(FIRST)
  const B = loginTokenOf(SECOND)
  const C = loginTokenOf(THIRD)
  assert.ok(A && B && C)
  return { A, B, C }
}

async function open(name: string) {
  const { openLimitWake } = await mod()
  const file = join(scratchDir(name), 'limit-wake', 'limit-wake.json')
  return { file, wake: openLimitWake(file), reopen: () => openLimitWake(file) }
}

const QUIET = { endedAtMs: null, wake: false }

test('a login is named one way: the same account is the same name, another account another, and the name gives nothing away', async () => {
  const { loginTokenOf } = await mod()
  const first = loginTokenOf(FIRST)
  assert.match(String(first), /^login:[0-9a-f]{32}$/)
  // The same account again, with everything else in the file changed and the email in another case.
  assert.equal(loginTokenOf(accountFile('11111111-1111-4111-8111-111111111111', ' First@Example.TEST ', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', { profileFetchedAt: 99 })), first)
  // Another account, and the same person in another organization (another plan, with limits of its own).
  assert.notEqual(loginTokenOf(SECOND), first)
  assert.notEqual(loginTokenOf(accountFile('11111111-1111-4111-8111-111111111111', 'first@example.test', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')), first)
  // A file that names an account by its email alone still names it.
  const byEmail = loginTokenOf(JSON.stringify({ oauthAccount: { emailAddress: 'first@example.test' } }))
  assert.match(String(byEmail), /^login:[0-9a-f]{32}$/)
  assert.notEqual(byEmail, loginTokenOf(JSON.stringify({ oauthAccount: { emailAddress: 'second@example.test' } })))
  // Nothing of the account is in the name.
  for (const part of ['first', 'example', '11111111', 'aaaaaaaa']) assert.ok(!String(first).includes(part), part)
})

test('a file that names no account is an unknown login, never a login of its own', async () => {
  const { loginTokenOf } = await mod()
  for (const raw of [
    '', '{', 'null', '[]', '"text"', '{}', '{"oauthAccount":null}', '{"oauthAccount":{}}', '{"oauthAccount":[]}',
    '{"oauthAccount":{"accountUuid":"","emailAddress":"  "}}', '{"oauthAccount":{"accountUuid":7,"emailAddress":{}}}',
    // An organization alone names no account.
    '{"oauthAccount":{"organizationUuid":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}}',
    undefined, null, 7, {},
  ]) {
    assert.equal(loginTokenOf(raw), null, JSON.stringify(raw))
  }
})

test('21 Dec: the stop is held, the login changes, and the session is woken on the next look, once', async () => {
  const { A, B } = await logins()
  const { wake } = await open('limit-wake-swap')
  // The daemon's looks before the limit: nothing is held.
  assert.deepEqual(wake.look({ held: null, loginNow: A }), QUIET)
  // 06:47:12.123 the owner's prompt begins; 06:47:12.857 the CLI refuses it. The next look holds the stop.
  wake.notePrompt(PROMPT_AT)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: A }), { endedAtMs: LIMIT_AT, wake: false })
  // Fourteen minutes on the same login: nobody is woken.
  for (let i = 0; i < 28; i++) assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: A }), QUIET, `look ${i}`)
  // 07:01:33 the owner signs in to another account. The next look wakes the session.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B }), { endedAtMs: null, wake: true })
  // And never again for that login, however long the stop stands.
  for (let i = 0; i < 28; i++) assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B }), QUIET, `look ${i}`)
})

test('no proof, no wake: a login that cannot be read is not another login', async () => {
  const { A, B } = await logins()
  const { wake } = await open('limit-wake-unknown-now')
  wake.notePrompt(PROMPT_AT)
  wake.look({ held: null, loginNow: A })
  wake.look({ held: { atMs: LIMIT_AT }, loginNow: A })
  // The account file is being rewritten, or names nobody: unknown, so nothing is woken and nothing is spent.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: null }), QUIET)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: A }), QUIET)
  // The proof still counts afterwards.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B }), { endedAtMs: null, wake: true })
  // And after that wake: a file that cannot be read for a moment is still no login, and the wake stays spent.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: null }), QUIET)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B }), QUIET)
})

test('a login unknown when the stop began: the first login read after it is the login of the stop', async () => {
  const { A, B } = await logins()
  const { wake } = await open('limit-wake-unknown-then')
  wake.notePrompt(PROMPT_AT)
  // No look before the stop named a login, and the first look of the stop cannot read one either.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: null }), { endedAtMs: LIMIT_AT, wake: false })
  // The first one read is taken as the stop's own: it is no proof of a change.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: A }), QUIET)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B }), { endedAtMs: null, wake: true })
})

test('a login changed between the last look before the stop and the first look of it still wakes', async () => {
  const { A, B } = await logins()
  const { wake } = await open('limit-wake-first-sweep')
  // The last look before the limit read the first login.
  assert.deepEqual(wake.look({ held: null, loginNow: A }), QUIET)
  wake.notePrompt(PROMPT_AT)
  // The limit and the new login both land inside the 30 s before the next look.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B }), { endedAtMs: LIMIT_AT, wake: true })
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B }), QUIET)
})

test('never while a prompt that began after the limit record is running; once that prompt is refused too, the wake goes out', async () => {
  const { A, B } = await logins()
  const { wake } = await open('limit-wake-prompt-after')
  wake.look({ held: null, loginNow: A })
  wake.notePrompt(PROMPT_AT)
  wake.look({ held: { atMs: LIMIT_AT }, loginNow: A })
  // The owner writes again right after signing in: the session already has a turn, on the new login.
  wake.notePrompt(LIMIT_AT + 900_000)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B }), QUIET)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B }), QUIET)
  // The CLI refused that prompt as well (it was still on the old login): a newer record, and no turn running.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT + 901_000 }, loginNow: B }), { endedAtMs: LIMIT_AT + 901_000, wake: true })
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT + 901_000 }, loginNow: B }), QUIET)
})

test('the newest prompt is the newest by its own time: a late line of an older prompt changes nothing', async () => {
  const { A, B } = await logins()
  const { wake } = await open('limit-wake-late-line')
  wake.look({ held: null, loginNow: A })
  // The owner's prompt after the limit record is running. The line of the prompt the limit refused lands after it.
  wake.notePrompt(LIMIT_AT + 60_000)
  wake.notePrompt(PROMPT_AT)
  // The running turn is neither ended nor given a second card.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B }), QUIET)
})

/** One final API failure of the main session, as Claude Code 2.1.353 writes it (measured), with only what is read. */
const failureRecord = (at: number, error: string, text: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    type: 'assistant', isSidechain: false, isApiErrorMessage: true, error, timestamp: new Date(at).toISOString(),
    message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] }, ...extra,
  })

test('the newest request that failed for good is read from the transcript tail: any final failure of the main session, and nothing else', async () => {
  const { lastFailureMs } = await mod()
  const t = LIMIT_AT
  const tail = [
    failureRecord(t, 'rate_limit', 'You\'ve hit your weekly limit · resets Dec 25, 11pm (Asia/Dubai)', { apiErrorStatus: 429 }),
    // A retry is a system record, a real answer is no failure, and a prompt is a prompt.
    JSON.stringify({ type: 'system', subtype: 'api_error', isSidechain: false, error: { status: 401 }, timestamp: new Date(t + 5_000).toISOString() }),
    JSON.stringify({ type: 'assistant', isSidechain: false, timestamp: new Date(t + 6_000).toISOString(), message: { model: 'claude-x', content: [{ type: 'text', text: 'ok' }] } }),
    JSON.stringify({ type: 'user', isSidechain: false, timestamp: new Date(t + 7_000).toISOString(), message: { role: 'user', content: 'again' } }),
  ]
  assert.equal(lastFailureMs(tail.join('\n')), t)
  // A signed out CLI and an expired login end a request the same way.
  assert.equal(lastFailureMs([...tail, failureRecord(t + 8_000, 'authentication_failed', 'Not logged in · Please run /login')].join('\n')), t + 8_000)
  assert.equal(lastFailureMs([...tail, failureRecord(t + 9_000, 'authentication_failed', 'Failed to authenticate. API Error: 401', { apiErrorStatus: 401 })].join('\r\n') + '\n'), t + 9_000)
  // The newest by its own time, wherever it stands in the tail.
  assert.equal(lastFailureMs([failureRecord(t + 9_000, 'unknown', 'API Error: 500'), ...tail].join('\n')), t + 9_000)
  // A helper's failure is not the main session's. A record with no time, a mark that is not exactly true, a torn
  // line and no tail at all are nothing.
  assert.equal(lastFailureMs(failureRecord(t, 'rate_limit', 'x', { isSidechain: true })), null)
  assert.equal(lastFailureMs(failureRecord(t, 'rate_limit', 'x', { timestamp: 'never' })), null)
  assert.equal(lastFailureMs(failureRecord(t, 'rate_limit', 'x', { isApiErrorMessage: 'yes' })), null)
  assert.equal(lastFailureMs(failureRecord(t, 'rate_limit', 'x', { type: 'user' })), null)
  for (const nothing of ['', '{"type":"assistant","isApiErr', '[]', 'null', undefined, null, 7]) assert.equal(lastFailureMs(nothing as never), null)
})

test('a prompt after the limit record whose own request failed for good is a turn that ended: said once, on the failure record\'s own time, and the new login wakes', async () => {
  const { A, B } = await logins()
  const { wake } = await open('limit-wake-dead-prompt')
  wake.look({ held: null, loginNow: A })
  wake.notePrompt(PROMPT_AT)
  wake.look({ held: { atMs: LIMIT_AT }, loginNow: A })
  // The owner signs out and writes meanwhile. Claude Code answers "Not logged in": no limit record, no Stop
  // hook, nothing real written. Then the owner signs in to another account.
  const promptAt = LIMIT_AT + 600_000
  wake.notePrompt(promptAt)
  // While the newest failure is an older one (the limit record itself), that prompt is a turn the session has.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B, failedAtMs: LIMIT_AT, nowMs: promptAt + 20_000 }), QUIET)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B, failedAtMs: promptAt - 1, nowMs: promptAt + 30_000 }), QUIET)
  // Its own failure is in the transcript: that turn is over as of the failure record (left open, it would keep the
  // wake's own card waiting outside the owner's turn for five minutes), and the new login wakes the session.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B, failedAtMs: promptAt + 300, nowMs: promptAt + 50_000 }), { endedAtMs: promptAt + 300, wake: true })
  // Both once.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B, failedAtMs: promptAt + 300, nowMs: promptAt + 80_000 }), QUIET)
})

test('a failure in the same millisecond as the prompt is that prompt\'s own failure', async () => {
  const { A, B } = await logins()
  const { wake } = await open('limit-wake-dead-prompt-same-ms')
  wake.look({ held: null, loginNow: A })
  wake.look({ held: { atMs: LIMIT_AT }, loginNow: A })
  wake.notePrompt(LIMIT_AT + 600_000)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B, failedAtMs: LIMIT_AT + 600_000, nowMs: LIMIT_AT + 601_000 }), { endedAtMs: LIMIT_AT + 600_000, wake: true })
})

test('the turn of a prompt that died after the stop is ended whatever the login says: on the same login, and with no login to read', async () => {
  const { A } = await logins()
  for (const loginNow of [A, null]) {
    const { wake } = await open(`limit-wake-dead-prompt-${loginNow === null ? 'no-login' : 'same-login'}`)
    wake.look({ held: null, loginNow: A })
    wake.notePrompt(PROMPT_AT)
    wake.look({ held: { atMs: LIMIT_AT }, loginNow: A })
    const promptAt = LIMIT_AT + 600_000
    wake.notePrompt(promptAt)
    assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow, failedAtMs: promptAt + 300, nowMs: promptAt + 1_000 }), { endedAtMs: promptAt + 300, wake: false })
    assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow, failedAtMs: promptAt + 300, nowMs: promptAt + 31_000 }), QUIET)
  }
})

test('one end for each turn, each on its own record: the refused prompt, the prompt that died after it, and the wake\'s own prompt refused again', async () => {
  const { A, B } = await logins()
  const { wake } = await open('limit-wake-ends-in-a-row')
  wake.look({ held: null, loginNow: A })
  wake.notePrompt(PROMPT_AT)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: A, failedAtMs: LIMIT_AT, nowMs: LIMIT_AT + 20_000 }), { endedAtMs: LIMIT_AT, wake: false })
  // The owner signs out and writes: that prompt dies with "Not logged in".
  const died = LIMIT_AT + 600_000
  wake.notePrompt(died)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: null, failedAtMs: died + 300, nowMs: died + 20_000 }), { endedAtMs: died + 300, wake: false })
  // Signed in to another account: the wake, and nothing ends a second time.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B, failedAtMs: died + 300, nowMs: died + 50_000 }), { endedAtMs: null, wake: true })
  // The wake's own prompt is refused at the limit too: a newer limit record, which is also the newest failure.
  const woke = died + 60_000
  wake.notePrompt(woke)
  assert.deepEqual(wake.look({ held: { atMs: woke + 700 }, loginNow: B, failedAtMs: woke + 700, nowMs: woke + 20_000 }), { endedAtMs: woke + 700, wake: false })
  assert.deepEqual(wake.look({ held: { atMs: woke + 700 }, loginNow: B, failedAtMs: woke + 700, nowMs: woke + 50_000 }), QUIET)
})

test('the dead prompt\'s own hook line can land late as well: the look ends what it knows on the limit record\'s time, then that turn on its failure\'s', async () => {
  const { A } = await logins()
  const { wake } = await open('limit-wake-dead-prompt-late-line')
  wake.look({ held: null, loginNow: A })
  wake.notePrompt(PROMPT_AT)
  // The sweep reads the limit record and, after it, a failure whose prompt's hook line is not drained yet. The
  // prompt it knows was refused by the limit: that end is the limit record's, whatever failed later.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: A, failedAtMs: LIMIT_AT + 5_000, nowMs: LIMIT_AT + 6_000 }), { endedAtMs: LIMIT_AT, wake: false })
  // The line lands: a prompt after the limit record, and before the failure that is already in the transcript.
  wake.notePrompt(LIMIT_AT + 4_600)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: A, failedAtMs: LIMIT_AT + 5_000, nowMs: LIMIT_AT + 36_000 }), { endedAtMs: LIMIT_AT + 5_000, wake: false })
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: A, failedAtMs: LIMIT_AT + 5_000, nowMs: LIMIT_AT + 66_000 }), QUIET)
})

test('with no stop held, a prompt that failed is none of this look\'s business', async () => {
  const { A } = await logins()
  const { wake } = await open('limit-wake-no-stop-no-end')
  wake.notePrompt(PROMPT_AT)
  assert.deepEqual(wake.look({ held: null, loginNow: A, failedAtMs: PROMPT_AT + 300, nowMs: PROMPT_AT + 1_000 }), QUIET)
})

test('a prompt after the limit record with nothing written for five minutes is no running turn either', async () => {
  const { A, B } = await logins()
  const { PROMPT_RUNS_AT_MOST_MS } = await mod()
  assert.equal(PROMPT_RUNS_AT_MOST_MS, 5 * 60_000)
  const { wake } = await open('limit-wake-silent-prompt')
  wake.look({ held: null, loginNow: A })
  wake.notePrompt(PROMPT_AT)
  wake.look({ held: { atMs: LIMIT_AT }, loginNow: A })
  // A prompt after the stop that was interrupted, or a command of the CLI's own: no record follows it, ever.
  const later = LIMIT_AT + 600_000
  wake.notePrompt(later)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B, failedAtMs: LIMIT_AT, nowMs: later + PROMPT_RUNS_AT_MOST_MS - 1 }), QUIET)
  // A look that is given no clock cannot say how long: the prompt keeps counting as running.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B, failedAtMs: LIMIT_AT }), QUIET)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B, failedAtMs: LIMIT_AT, nowMs: Number.NaN }), QUIET)
  // The wake goes out. The turn is not ended: nothing in the transcript says its request is over.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B, failedAtMs: LIMIT_AT, nowMs: later + PROMPT_RUNS_AT_MOST_MS }), { endedAtMs: null, wake: true })
})

test('a wake that meets the limit again is not repeated for that login; the next new login wakes once more', async () => {
  const { A, B, C } = await logins()
  const { wake } = await open('limit-wake-refused-again')
  wake.look({ held: null, loginNow: A })
  wake.notePrompt(PROMPT_AT)
  wake.look({ held: { atMs: LIMIT_AT }, loginNow: A })
  assert.equal(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B }).wake, true)
  // The wake card's own prompt, refused: the second account is out of usage too.
  wake.notePrompt(LIMIT_AT + 60_000)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT + 61_000 }, loginNow: B }), { endedAtMs: LIMIT_AT + 61_000, wake: false })
  for (let i = 0; i < 10; i++) assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT + 61_000 }, loginNow: B }), QUIET, `look ${i}`)
  // Back on the login the stop began on: that one is at its limit, by the stop itself.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT + 61_000 }, loginNow: A }), QUIET)
  // A third account: one more wake, and one only.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT + 61_000 }, loginNow: C }), { endedAtMs: null, wake: true })
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT + 61_000 }, loginNow: C }), QUIET)
})

test('the stop ends when the session answers, and the next stop starts from the login it began on', async () => {
  const { A, B } = await logins()
  const { wake } = await open('limit-wake-next-stop')
  wake.look({ held: null, loginNow: A })
  wake.notePrompt(PROMPT_AT)
  wake.look({ held: { atMs: LIMIT_AT }, loginNow: A })
  assert.equal(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B }).wake, true)
  // The session answered on the second login: no stop is held any more.
  wake.notePrompt(LIMIT_AT + 30_000)
  assert.deepEqual(wake.look({ held: null, loginNow: B }), QUIET)
  // Days later the second login reaches its own limit. It is that stop's login: no proof of anything.
  const later = LIMIT_AT + 3 * 86_400_000
  wake.notePrompt(later - 800)
  assert.deepEqual(wake.look({ held: { atMs: later }, loginNow: B }), { endedAtMs: later, wake: false })
  assert.deepEqual(wake.look({ held: { atMs: later }, loginNow: B }), QUIET)
  // Signing back in to the first one is a change from it.
  assert.deepEqual(wake.look({ held: { atMs: later }, loginNow: A }), { endedAtMs: null, wake: true })
})

test('a restarted daemon keeps the stop\'s login and the wake it already spent', async () => {
  const { A, B, C } = await logins()
  const { wake, reopen, file } = await open('limit-wake-restart')
  wake.look({ held: null, loginNow: A })
  wake.notePrompt(PROMPT_AT)
  wake.look({ held: { atMs: LIMIT_AT }, loginNow: A })
  // The daemon restarts during the stop (an update), and the owner signs in while it is down.
  const second = reopen()
  assert.deepEqual(second.look({ held: { atMs: LIMIT_AT }, loginNow: B }), { endedAtMs: null, wake: true })
  // It restarts again: the wake for that login is spent, a third login is not.
  const third = reopen()
  assert.deepEqual(third.look({ held: { atMs: LIMIT_AT }, loginNow: B }), QUIET)
  assert.deepEqual(reopen().look({ held: { atMs: LIMIT_AT }, loginNow: C }), { endedAtMs: null, wake: true })
  // The record names logins one way only.
  const saved = readFileSync(file, 'utf8')
  for (const part of ['example.test', '11111111', '22222222', 'aaaaaaaa']) assert.ok(!saved.includes(part), part)
  // Once the stop is over nothing of it is kept: a new daemon starts clean.
  third.look({ held: null, loginNow: B })
  assert.deepEqual(reopen().look({ held: { atMs: LIMIT_AT + 5_000_000 }, loginNow: A }), QUIET)
})

// restartlimit1: the wake card goes into the session's queue, and behind a limit screen it waits there. When the
// watcher then restarts the agent, the queue dies with the old session while the record says the wake is spent,
// so the new session sat at its prompt with nobody's message answered.
test('a session the watcher restarted during its stop is owed the wake again, once: the first one died with the old session', async () => {
  const { A, B, C } = await logins()
  const { file, wake, reopen } = await open('limit-wake-relaunched')
  const held = { atMs: LIMIT_AT }
  wake.look({ held: null, loginNow: A })
  wake.look({ held, loginNow: A })
  assert.equal(wake.look({ held, loginNow: B }).wake, true, 'the first wake, spent behind the limit screen')
  const { oweWakeAfterRelaunch } = await import('../lib/limit-wake-record.mjs')
  assert.equal(oweWakeAfterRelaunch({ stateDir: dirname(dirname(file)) }, { readFile: (p: string) => readFileSync(p, 'utf8'), writeFile: writeFileSync }), true)
  const next = reopen()
  assert.equal(next.look({ held, loginNow: B }).wake, true, 'the new session gets its own')
  assert.deepEqual(next.look({ held, loginNow: B }), QUIET, 'once')
  assert.equal(reopen().look({ held, loginNow: B }).wake, false, 'and it is spent on disk')
  assert.equal(next.look({ held, loginNow: C }).wake, true, 'another login is another proof, as before')
})

test('the owed wake goes out even when the watcher\'s own check was the new session\'s first turn and ended the stop', async () => {
  const { A, B } = await logins()
  const { file, reopen } = await open('limit-wake-relaunched-answered')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ login: A, woke: B, relaunched: true }))
  const wake = reopen()
  assert.equal(wake.look({ held: null, loginNow: null }).wake, false, 'an unread login is no proof yet')
  assert.equal(wake.look({ held: null, loginNow: B }).wake, true)
  assert.deepEqual(wake.look({ held: null, loginNow: B }), QUIET)
  assert.equal(reopen().look({ held: null, loginNow: B }).wake, false)
})

test('nothing is owed on the login the stop began on, and a running prompt is waited for', async () => {
  const { A, B } = await logins()
  const same = await open('limit-wake-relaunched-same')
  mkdirSync(dirname(same.file), { recursive: true })
  writeFileSync(same.file, JSON.stringify({ login: A, woke: null, relaunched: true }))
  const first = same.reopen()
  assert.equal(first.look({ held: { atMs: LIMIT_AT }, loginNow: A }).wake, false)
  assert.equal(first.look({ held: null, loginNow: A }).wake, false)
  assert.equal(first.look({ held: null, loginNow: B }).wake, false, 'that stop is over: a login changed after it wakes nobody')

  const busy = await open('limit-wake-relaunched-busy')
  mkdirSync(dirname(busy.file), { recursive: true })
  writeFileSync(busy.file, JSON.stringify({ login: A, woke: B, relaunched: true }))
  const wake = busy.reopen()
  wake.notePrompt(LIMIT_AT + 60_000)
  assert.equal(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B, nowMs: LIMIT_AT + 61_000 }).wake, false, 'the check is running')
  assert.equal(busy.reopen().look({ held: null, loginNow: B }).wake, true, 'still owed after it')
})

test('a prompt the limit refused is a turn that ended: said once for each limit record, never for a prompt that began after it', async () => {
  const { A } = await logins()
  const { wake } = await open('limit-wake-turn-end')
  // No prompt was ever seen by this daemon (it started later): there is no turn of its own to end.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: A }), QUIET)
  // A prompt that began after the record is a turn that is running.
  wake.notePrompt(LIMIT_AT + 1)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: A }), QUIET)
  // Its own refusal is a newer record: that turn ended, said once.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT + 700 }, loginNow: A }), { endedAtMs: LIMIT_AT + 700, wake: false })
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT + 700 }, loginNow: A }), QUIET)
  // A time that is no time is no prompt.
  for (const bad of [Number.NaN, Infinity, -1, 0, undefined, null, '5']) wake.notePrompt(bad as never)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT + 700 }, loginNow: A }), QUIET)
  // The prompt and the record in the same millisecond: the record is the refusal of that prompt.
  wake.notePrompt(LIMIT_AT + 5_000)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT + 5_000 }, loginNow: A }), { endedAtMs: LIMIT_AT + 5_000, wake: false })
})

test('the refused prompt\'s own hook line can land after the sweep that first saw its limit record: the turn it opens is ended by the next look', async () => {
  const { A } = await logins()
  const { wake } = await open('limit-wake-late-own-line')
  // An earlier prompt of this session, answered long ago.
  wake.notePrompt(PROMPT_AT - 3_600_000)
  wake.look({ held: null, loginNow: A })
  // The owner's prompt is refused. The sweep reads the limit record before that prompt's own hook line is drained
  // (the forwarder is asynchronous and an idle intake polls every 2 s): the newest prompt it knows is the old one.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: A }), { endedAtMs: LIMIT_AT, wake: false })
  // The line lands and opens the owner's turn. It began before the record, so the record is its refusal:
  wake.notePrompt(PROMPT_AT)
  // the next look ends that turn too, once. On 21 Dec an open turn here is what held every card for five minutes.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: A }), { endedAtMs: LIMIT_AT, wake: false })
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: A }), QUIET)
})

test('a turn that went on and met the limit again is ended again: a newer limit record for the same prompt', async () => {
  const { A } = await logins()
  const { wake } = await open('limit-wake-same-prompt-again')
  wake.notePrompt(PROMPT_AT)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: A }), { endedAtMs: LIMIT_AT, wake: false })
  // Claude Code's limit screen carried the same turn on, with no new prompt, and it met the limit again an hour on.
  const again = LIMIT_AT + 3_600_000
  assert.deepEqual(wake.look({ held: { atMs: again }, loginNow: A }), { endedAtMs: again, wake: false })
  assert.deepEqual(wake.look({ held: { atMs: again }, loginNow: A }), QUIET)
})

test('a daemon that stood down reads the record again when it holds the channel: a wake the other daemon spent is not sent twice', async () => {
  const { A, B, C } = await logins()
  const { wake: first, reopen } = await open('limit-wake-handover')
  first.look({ held: null, loginNow: A })
  first.notePrompt(PROMPT_AT)
  first.look({ held: { atMs: LIMIT_AT }, loginNow: A })
  // A second daemon of the same agent starts during the stop and does not hold the agent's channel.
  const second = reopen()
  second.standDown()
  // The first one wakes the session for the new login, and then goes.
  assert.equal(first.look({ held: { atMs: LIMIT_AT }, loginNow: B }).wake, true)
  second.standDown()
  // The second holds the channel now. The wake for that login is spent, by what the first one saved.
  assert.deepEqual(second.look({ held: { atMs: LIMIT_AT }, loginNow: B }), QUIET)
  assert.deepEqual(second.look({ held: { atMs: LIMIT_AT }, loginNow: C }), { endedAtMs: null, wake: true })
})

test('a daemon that stood down forgets the login it last saw: a stop that began meanwhile starts from the login read now', async () => {
  const { A, B } = await logins()
  const { wake } = await open('limit-wake-stood-down')
  // It held the channel while the first login was signed in, then stood down.
  wake.look({ held: null, loginNow: A })
  wake.standDown()
  // Meanwhile the computer was signed in to the second login, and that one reached its limit.
  wake.notePrompt(PROMPT_AT)
  // It holds the channel again: the second login is the stop's own, and no proof of anything.
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B }), { endedAtMs: LIMIT_AT, wake: false })
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B }), QUIET)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: A }), { endedAtMs: null, wake: true })
})

// ── The turn the limit refused, through the daemon's own turn mapper ─────────

const SESSION = '5e551011-0000-4000-8000-000000000001'
/** One hook line of the session, as the mapper takes it (the real mapper: lib/hook-events.ts). */
const feed = (turn: TurnState, name: string, extra: Record<string, unknown>, at: number): { next: TurnState; effects: Effect[] } => {
  const event = parseHookEvent({ session_id: SESSION, transcript_path: '/t/session.jsonl', cwd: '/work', hook_event_name: name, ...extra })
  assert.ok(event, `${name} parses`)
  return applyHookEventToTurn(turn, event, at)
}
const markersOf = (effects: Effect[]) => effects.filter((effect) => effect.kind === 'marker')

test('the turn the limit refused ends as a Stop ends it, with its card finished at the limit record\'s own time', async () => {
  const { limitTurnEnd } = await mod()
  // The owner's prompt ran one tool before the limit refused it.
  let turn = feed(emptyTurn(), 'UserPromptSubmit', { prompt_id: 'p1', prompt: 'Is the report ready?' }, PROMPT_AT).next
  turn = feed(turn, 'PreToolUse', { prompt_id: 'p1', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 'toolu_1' }, PROMPT_AT + 200).next
  assert.deepEqual(turn.toolOrder.length, 1, 'the turn has a tool on its card')
  const ended = limitTurnEnd(turn, SESSION, LIMIT_AT)
  assert.ok(ended)
  assert.deepEqual(ended.effects.at(-1), { kind: 'turn_end', keepCard: false }, 'the turn ends, last of all')
  const cards = ended.effects.filter((effect) => effect.kind === 'tool_card')
  assert.equal(cards.length, 1)
  assert.equal(cards[0].state, 'done', 'its card stops saying running')
  assert.equal(cards[0].finishedAt, LIMIT_AT, 'finished when the limit refused it, not when a sweep saw that')
  assert.deepEqual(ended.next.toolOrder, [], 'the next turn starts with a card of its own')
  // The state handed in is not changed.
  assert.equal(turn.toolOrder.length, 1)
})

test('a limit turn end forgets no background job: one announced before it is not announced again at the next real Stop', async () => {
  const { limitTurnEnd } = await mod()
  const watcher = { id: 'bg1', description: 'watch the build' }
  // A turn ends with a background job running: it is announced, once.
  const first = feed(emptyTurn(), 'Stop', { background_tasks: [watcher], session_crons: [] }, PROMPT_AT - 60_000)
  assert.equal(markersOf(first.effects).length, 1)
  // The next prompt is refused at the limit. No Stop comes, so nothing lists the jobs still running.
  const prompted = feed(first.next, 'UserPromptSubmit', { prompt_id: 'p2', prompt: 'And now?' }, PROMPT_AT).next
  const ended = limitTurnEnd(prompted, SESSION, LIMIT_AT)
  assert.ok(ended)
  assert.equal(markersOf(ended.effects).length, 0, 'a limit turn end announces nothing')
  // The session answers again and the same job still runs: that is not news.
  const later = feed(ended.next, 'Stop', { background_tasks: [watcher], session_crons: [] }, LIMIT_AT + 600_000)
  assert.equal(markersOf(later.effects).length, 0, 'the job announced before the limit was announced a second time')
})

test('with no session known, there is no turn of this daemon to end', async () => {
  const { limitTurnEnd } = await mod()
  assert.equal(limitTurnEnd(emptyTurn(), '', LIMIT_AT), null)
  assert.equal(limitTurnEnd(emptyTurn(), null, LIMIT_AT), null)
})

// ── server.ts, RUN: the daemon's own limit look, lifted out of its source ─────
//
// lookAfterLimit and endRefusedTurn are run as server.ts has them, over the real record, the real account
// file on disk, the real mapper and the real card. Only what belongs to the rest of the daemon is stood in for:
// its three delivery flags, the turn it holds, the effect runner and the channel.

const SERVER = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

function serverFunction(header: string): string {
  const start = SERVER.indexOf(`\n${header}`)
  assert.ok(start >= 0, `${header} exists in server.ts`)
  const stop = SERVER.indexOf('\n}\n', start)
  assert.ok(stop > start)
  return SERVER.slice(start + 1, stop + 3)
}

async function daemonLook(name: string, home: string = scratchDir(name)) {
  const limitWake = await mod()
  const claudeDir = join(home, '.claude')
  mkdirSync(claudeDir, { recursive: true })
  const cards: Array<{ content: string; meta: Record<string, string> }> = []
  const logs: string[] = []
  /** Each run of the turn's effects, with the time the daemon's turn end would read while they ran. */
  const ran: Array<{ effects: Effect[]; hookLineAt: unknown }> = []
  /** What a look did, in order: a turn end run, a card sent. */
  const did: string[] = []
  let published = 0
  const daemon: Record<string, unknown> = {
    ...limitWake,
    claudeAccountFile,
    readFileSync,
    homedir: () => home,
    process: { env: { CLAUDE_CONFIG_DIR: claudeDir } },
    CLAUDE_CONFIG_DIR: claudeDir,
    limitWake: limitWake.openLimitWake(join(home, 'limit-wake', 'limit-wake.json')),
    channelArmed: true,
    lockHeld: true,
    updateDrainMode: false,
    accountQuestionWaits: () => false,
    hookTurn: emptyTurn(),
    liveSessionId: SESSION,
    hookLineAt: null,
    runHookEffects: (effects: Effect[]) => { ran.push({ effects, hookLineAt: daemon.hookLineAt }); did.push('turn end') },
    agentStatePublisher: { tick: () => { published++ } },
    channelNotify: async (build: () => { content: string; meta: Record<string, string> }) => { cards.push(build()); did.push('card') },
    log: (line: string) => { logs.push(String(line)) },
  }
  const js = ts.transpileModule(
    [serverFunction('function lookAfterLimit('), serverFunction('function endRefusedTurn(')].join('\n'),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
  ).outputText
  // eslint-disable-next-line no-new-func
  const lifted = new Function('daemon', `with (daemon) {\n${js}\nreturn { lookAfterLimit }\n}`)(daemon) as {
    lookAfterLimit: (stop: { atMs: number } | null, tail: string, now: number) => void
  }
  return {
    daemon,
    /** The agent's state folder: a second daemon of the same agent is opened on it. */
    home,
    cards,
    logs,
    ran,
    did,
    published: () => published,
    /** Claude Code on this computer is signed in to this account: the CLI's own account file, on disk. */
    signIn: (file: string) => writeFileSync(join(claudeDir, '.claude.json'), file),
    /** One sweep's look: the stop as the sweep leaves it, the sweep's own time, and the transcript tail it read. */
    look: (stop: { atMs: number } | null, now: number, tail = '') => lifted.lookAfterLimit(stop, tail, now),
    /** A prompt of the session began: its hook line's own time. */
    prompt: (at: number) => (daemon.limitWake as { notePrompt(at: number): void }).notePrompt(at),
    /** Let the card's send settle. */
    settle: () => new Promise((done) => setImmediate(done)),
  }
}

const SEEN_AT = Date.parse('2026-12-21T07:02:00.000Z')

test('server.ts: the look reads the CLI\'s own account file, and a new login there wakes the stopped session once', async () => {
  const d = await daemonLook('limit-wake-look')
  d.signIn(FIRST)
  d.look(null, SEEN_AT - 60_000)
  d.look({ atMs: LIMIT_AT }, SEEN_AT - 30_000)
  await d.settle()
  assert.equal(d.cards.length, 0, 'the same login is no proof')
  d.signIn(SECOND)
  d.look({ atMs: LIMIT_AT }, SEEN_AT)
  await d.settle()
  assert.equal(d.cards.length, 1)
  assert.deepEqual(d.cards[0].meta, { event_type: 'usage_back', ts: '2026-12-21T07:02:00.000Z' })
  assert.ok(d.cards[0].content.startsWith('[usage-back] '))
  d.look({ atMs: LIMIT_AT }, SEEN_AT + 30_000)
  await d.settle()
  assert.equal(d.cards.length, 1, 'once for a new login')
  // The log says what happened and names no login.
  assert.equal(d.logs.filter((line) => /the Claude login on this computer changed/.test(line)).length, 1)
  for (const line of d.logs) assert.doesNotMatch(line, /example\.test|1111|2222|login:/)
})

test('server.ts: an account file that is missing or half written is an unknown login: it wakes nobody, and the look still runs', async () => {
  const d = await daemonLook('limit-wake-nofile')
  // No account file at all (a CLI that never signed in here), and a prompt the limit refused.
  d.prompt(PROMPT_AT)
  d.look({ atMs: LIMIT_AT }, SEEN_AT - 90_000)
  await d.settle()
  assert.equal(d.cards.length, 0)
  assert.equal(d.ran.length, 1, 'the refused turn is still ended: the look ran with no login to read')
  assert.deepEqual(d.logs.filter((line) => !/the turn the limit refused is over/.test(line)), [], 'and nothing is thrown or logged about the file')
  // The CLI is rewriting its file.
  d.signIn(SECOND.slice(0, 40))
  d.look({ atMs: LIMIT_AT }, SEEN_AT - 60_000)
  await d.settle()
  assert.equal(d.cards.length, 0)
  // The first login that can be read is taken as the stop's own, and the next one is a change from it.
  d.signIn(SECOND)
  d.look({ atMs: LIMIT_AT }, SEEN_AT - 30_000)
  await d.settle()
  assert.equal(d.cards.length, 0)
  d.signIn(FIRST)
  d.look({ atMs: LIMIT_AT }, SEEN_AT)
  await d.settle()
  assert.equal(d.cards.length, 1)
})

for (const [why, stoodDown] of [
  ['lost the agent\'s lock to another daemon', { lockHeld: false }],
  ['is not delivering on the channel', { channelArmed: false }],
  ['is draining for an update', { updateDrainMode: true }],
  ['waits for its owner to say which Claude account to go on with', { accountQuestionWaits: () => true }],
] as const) {
  test(`server.ts: a daemon that ${why} wakes nobody and spends nothing: the daemon that holds the channel does`, async () => {
    const d = await daemonLook(`limit-wake-gate-${Object.keys(stoodDown)[0]}`)
    d.signIn(FIRST)
    d.look(null, SEEN_AT - 60_000)
    d.look({ atMs: LIMIT_AT }, SEEN_AT - 30_000)
    const holding = { lockHeld: d.daemon.lockHeld, channelArmed: d.daemon.channelArmed, updateDrainMode: d.daemon.updateDrainMode, accountQuestionWaits: d.daemon.accountQuestionWaits }
    Object.assign(d.daemon, stoodDown)
    d.signIn(SECOND)
    d.look({ atMs: LIMIT_AT }, SEEN_AT)
    await d.settle()
    assert.equal(d.cards.length, 0, 'a session that is not the agent\'s own is given no turn')
    // It holds the channel again (or the daemon after the update does): the wake was not spent.
    Object.assign(d.daemon, holding)
    d.look({ atMs: LIMIT_AT }, SEEN_AT + 30_000)
    await d.settle()
    assert.equal(d.cards.length, 1)
  })
}

test('server.ts: the turn the limit refused is ended once, on the limit record\'s own time, and published at once', async () => {
  const d = await daemonLook('limit-wake-turn-end')
  d.signIn(FIRST)
  const prompted = feed(emptyTurn(), 'UserPromptSubmit', { prompt_id: 'p1', prompt: 'Is the report ready?' }, PROMPT_AT).next
  d.daemon.hookTurn = feed(prompted, 'PreToolUse', { prompt_id: 'p1', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 'toolu_1' }, PROMPT_AT + 200).next
  d.prompt(PROMPT_AT)
  d.look({ atMs: LIMIT_AT }, LIMIT_AT + 20_000)
  assert.equal(d.ran.length, 1, 'the turn\'s end is run')
  assert.deepEqual(d.ran[0].effects.at(-1), { kind: 'turn_end', keepCard: false })
  // privateTurns.end() reads this time: a turn whose prompt began after the limit record is a later turn, and stands.
  assert.equal(d.ran[0].hookLineAt, LIMIT_AT, 'the turn end reads the limit record\'s time, not the sweep\'s')
  assert.equal(d.daemon.hookLineAt, null, 'and that time is gone when the end has run')
  assert.deepEqual((d.daemon.hookTurn as TurnState).toolOrder, [], 'the daemon holds the ended turn\'s state')
  assert.equal(d.published(), 1, 'agent-state.json is written now, not on its next tick')
  assert.equal(d.logs.filter((line) => /the turn the limit refused is over/.test(line)).length, 1)
  // The sweeps that follow find the same record: nothing ends twice.
  d.look({ atMs: LIMIT_AT }, LIMIT_AT + 50_000)
  assert.equal(d.ran.length, 1)
  assert.equal(d.published(), 1)
})

test('server.ts: a turn end that throws never breaks the sweep, leaves no time behind, and the wake still goes out', async () => {
  const d = await daemonLook('limit-wake-throws')
  d.signIn(FIRST)
  d.look(null, SEEN_AT - 60_000)
  d.prompt(PROMPT_AT)
  d.daemon.runHookEffects = () => { throw new Error('the card could not be finished') }
  // The prompt was refused and the login changed, both since the last look.
  d.signIn(SECOND)
  assert.doesNotThrow(() => d.look({ atMs: LIMIT_AT }, SEEN_AT))
  await d.settle()
  assert.equal(d.daemon.hookLineAt, null)
  assert.equal(d.cards.length, 1, 'the session is still woken')
  assert.equal(d.logs.filter((line) => /the refused turn was not ended/.test(line)).length, 1)
})

test('server.ts: a wake the channel refuses is said in the log, never thrown, and not sent again', async () => {
  const d = await daemonLook('limit-wake-refused')
  d.signIn(FIRST)
  d.look(null, SEEN_AT - 60_000)
  let asked = 0
  d.daemon.channelNotify = async () => { asked++; throw new Error('the session is gone') }
  d.signIn(SECOND)
  assert.doesNotThrow(() => d.look({ atMs: LIMIT_AT }, SEEN_AT))
  await d.settle()
  assert.equal(d.logs.filter((line) => /the wake was not delivered/.test(line)).length, 1)
  d.look({ atMs: LIMIT_AT }, SEEN_AT + 30_000)
  await d.settle()
  assert.equal(asked, 1)
})

test('server.ts: a daemon that does not hold the channel stands down, and reads the record again when it does: one wake for one login', async () => {
  const first = await daemonLook('limit-wake-two-daemons')
  first.signIn(FIRST)
  first.look(null, SEEN_AT - 90_000)
  first.look({ atMs: LIMIT_AT }, SEEN_AT - 60_000)
  // A second daemon of the same agent starts during the stop, on the same state folder, without the agent's lock.
  const second = await daemonLook('limit-wake-two-daemons-second', first.home)
  second.daemon.lockHeld = false
  second.look({ atMs: LIMIT_AT }, SEEN_AT - 30_000)
  // The owner signs in to another account: the daemon that holds the channel wakes the session.
  first.signIn(SECOND)
  first.look({ atMs: LIMIT_AT }, SEEN_AT)
  await first.settle()
  assert.equal(first.cards.length, 1)
  // The first daemon is gone and the second holds the lock: the wake for that login is spent.
  second.daemon.lockHeld = true
  second.look({ atMs: LIMIT_AT }, SEEN_AT + 30_000)
  await second.settle()
  assert.equal(second.cards.length, 0, 'the session was already woken for this login')
})

test('server.ts: the look hands the rule the newest failure in the transcript tail: a prompt that died after the stop is ended on its failure\'s time, and then the wake goes out', async () => {
  const d = await daemonLook('limit-wake-dead-prompt-look')
  const limit = failureRecord(LIMIT_AT, 'rate_limit', 'You\'ve hit your weekly limit · resets Dec 25, 11pm (Asia/Dubai)')
  d.signIn(FIRST)
  d.look(null, SEEN_AT - 120_000)
  d.prompt(PROMPT_AT)
  d.look({ atMs: LIMIT_AT }, SEEN_AT - 90_000, limit)
  assert.deepEqual(d.did, ['turn end'], 'the turn the limit refused')
  assert.equal(d.logs.filter((line) => /the turn the limit refused is over/.test(line)).length, 1)
  // The owner writes after the stop while the CLI is signed out. Then the owner signs in to another account.
  const promptAt = SEEN_AT - 60_000
  d.prompt(promptAt)
  d.signIn(SECOND)
  d.look({ atMs: LIMIT_AT }, SEEN_AT - 30_000, limit)
  await d.settle()
  assert.deepEqual(d.did, ['turn end'], 'a prompt nothing is known about is a turn the session has')
  d.look({ atMs: LIMIT_AT }, SEEN_AT, [limit, failureRecord(promptAt + 400, 'authentication_failed', 'Not logged in · Please run /login')].join('\n'))
  await d.settle()
  // Its own failure is in the tail. The turn is ended FIRST: a card sent while the owner's dead turn still counts as
  // running waits outside it for five minutes (the quiet turn hold), and that card is the wake.
  assert.deepEqual(d.did, ['turn end', 'turn end', 'card'])
  assert.equal(d.ran[1].hookLineAt, promptAt + 400, 'ended on the failure record\'s own time')
  assert.equal(d.logs.filter((line) => /a turn that failed after it is over too/.test(line)).length, 1, 'and the log says which turn that was')
  assert.equal(d.logs.filter((line) => /the turn the limit refused is over/.test(line)).length, 1)
  assert.equal(d.cards.length, 1)
})

test('server.ts: the look hands the rule the sweep\'s own time: a prompt after the stop with nothing written for five minutes does not block the wake', async () => {
  const d = await daemonLook('limit-wake-silent-prompt-look')
  d.signIn(FIRST)
  d.look(null, SEEN_AT - 120_000)
  d.prompt(PROMPT_AT)
  d.look({ atMs: LIMIT_AT }, SEEN_AT - 90_000)
  const cardAt = SEEN_AT - 60_000
  d.prompt(cardAt)
  d.signIn(SECOND)
  d.look({ atMs: LIMIT_AT }, cardAt + 299_000)
  await d.settle()
  assert.equal(d.cards.length, 0)
  d.look({ atMs: LIMIT_AT }, cardAt + 300_000)
  await d.settle()
  assert.equal(d.cards.length, 1)
})

test('server.ts: the sweep hands the look the very tail it read for the stop, on every sweep, before the held stop is moved', () => {
  const sweep = serverFunction('function holdLimit(')
  // One read of the transcript tail, for the stop and for the look.
  assert.equal(sweep.split('readBoundTail(').length - 1, 1)
  assert.match(sweep, /\n    const tail = sessionBinder\.readBoundTail\(\) \?\? ''\n    const next = nextHeldLimit\(\{\n      held: heldLimitStore\.current\(\),\n      tail,\n/)
  // Before the move: the move returns early on a stop that did not change, and the look must run on every sweep.
  assert.match(sweep, /\n    lookAfterLimit\(next, tail, now\)\n    if \(!heldLimitStore\.move\(next\)\) return\n/)
})

test('server.ts: a look that throws never breaks the sweep, and the log says so', async () => {
  const d = await daemonLook('limit-wake-look-throws')
  d.signIn(FIRST)
  d.daemon.limitWake = { standDown() {}, notePrompt() {}, look() { throw new Error('the record went away') } }
  assert.doesNotThrow(() => d.look({ atMs: LIMIT_AT }, SEEN_AT))
  await d.settle()
  assert.equal(d.cards.length, 0)
  assert.equal(d.logs.filter((line) => /the look after it failed/.test(line)).length, 1)
})

test('a record that is not one, or a folder that cannot be written, never throws and never wakes without proof', async () => {
  const { A, B, C } = await logins()
  const { openLimitWake } = await mod()
  const dir = scratchDir('limit-wake-damaged')
  for (const [name, raw] of [['torn.json', '{"login":'], ['list.json', '[]'], ['wrong.json', '{"login":7,"woke":{}}'], ['words.json', '{"login":"first@example.test","woke":"x"}']] as const) {
    const file = join(dir, name)
    writeFileSync(file, raw)
    const wake = openLimitWake(file)
    wake.notePrompt(PROMPT_AT)
    // Nothing in the file is taken as a login: the first look of the stop starts from the login read now.
    assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B }), { endedAtMs: LIMIT_AT, wake: false }, name)
    assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: A }), { endedAtMs: null, wake: true }, name)
  }
  // The record's folder is a file: nothing can be saved. The looks still decide, from memory.
  const blocked = join(dir, 'blocked')
  writeFileSync(blocked, 'not a folder')
  const wake = openLimitWake(join(blocked, 'limit-wake.json'))
  wake.look({ held: null, loginNow: A })
  wake.notePrompt(PROMPT_AT)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: A }), { endedAtMs: LIMIT_AT, wake: false })
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B }), { endedAtMs: null, wake: true })
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: B }), QUIET)
  // It stands down and holds the channel again. What it could not save is kept and not traded for an empty file:
  // the stop's own login is still the first one, so a third login is still a change.
  wake.standDown()
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: C }), { endedAtMs: null, wake: true })
  // The folder can be written again: the next look saves what the last ones could not.
  rmSync(blocked)
  assert.deepEqual(wake.look({ held: { atMs: LIMIT_AT }, loginNow: C }), QUIET)
  assert.deepEqual(JSON.parse(readFileSync(join(blocked, 'limit-wake.json'), 'utf8')), { login: A, woke: C })
})

test('the record has a folder of its own in the agent\'s state folder, never the held stop\'s', async () => {
  const { limitWakeFilePath } = await mod()
  const home = scratchDir('limit-wake-path')
  const file = limitWakeFilePath(home, 4711)
  assert.equal(basename(file), 'limit-wake.json')
  // Its own folder: the supervisor clears plain files in the state folder itself, and the held stop's folder is
  // reached by the held stop's store alone (test/stuck-limit-held.test.ts).
  assert.equal(basename(dirname(file)), 'limit-wake')
  assert.equal(dirname(dirname(file)), agentStateDir(home, 4711))
  assert.notEqual(limitWakeFilePath(home, 4712), file, 'each agent has its own')
  // An agent with no id uses the shared fallback folder.
  assert.equal(limitWakeFilePath(home, null), join(home, '.bgos-agent', 'unknown', 'limit-wake', 'limit-wake.json'))
})

test('lib/limit-wake.ts never reaches the held stop\'s store or its file: the stop is handed to it', () => {
  const source = readFileSync(new URL('../lib/limit-wake.ts', import.meta.url), 'utf8')
  const imports = [...source.matchAll(/^import\s[^\n]*from\s+'([^']+)'/gm)].map((match) => match[1])
  assert.deepEqual(imports.sort(), ['./hook-events.ts', './limit-wake-record.mjs', './update-readiness.ts', 'node:fs', 'node:path'])
  assert.doesNotMatch(source, /held-limit/)
  // The record's own module, which the watcher reads too (restartlimit1), is held to the same rule.
  const record = readFileSync(new URL('../lib/limit-wake-record.mjs', import.meta.url), 'utf8')
  assert.deepEqual([...record.matchAll(/^import\s[^\n]*from\s+'([^']+)'/gm)].map((match) => match[1]).sort(), ['./agent-inventory.mjs', 'node:crypto'])
  assert.doesNotMatch(record, /held-limit/)
})

test('the wake card is the daemon\'s own fixed words: it names nobody, carries no login and asks for the owed answer', async () => {
  const { A } = await logins()
  const { limitWakeCard, LIMIT_WAKE_EVENT } = await mod()
  const at = Date.parse('2026-12-21T07:02:00.000Z')
  const card = limitWakeCard(at)
  assert.equal(LIMIT_WAKE_EVENT, 'usage_back')
  assert.deepEqual(card.meta, { event_type: 'usage_back', ts: '2026-12-21T07:02:00.000Z' })
  // One line of the daemon's own, told apart from a person's message by its tag.
  assert.ok(card.content.startsWith('[usage-back] '))
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(card.content, /[\u0000-\u001f\u2013\u2014]/)
  assert.match(card.content, /`reply`/)
  assert.ok(card.content.length < 700)
  // The same words every time, and nothing of the login in them.
  assert.equal(limitWakeCard(at + 60_000).content, card.content)
  assert.ok(!card.content.includes(A.slice('login:'.length)))
})
