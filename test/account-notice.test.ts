/**
 * lib/account-notice.ts: after the start up gate answered Claude Code's account screen (the login on
 * this computer changed, and the gate chose Copy to <the login it uses now> and continue), the agent's
 * daemon tells the owner once, in the owner's own chat, in fixed plain words: the agent came back on
 * the new Claude login with its chat.
 *
 * The only input is the launch status line the supervised launch writes (~/.bgos-agent/<id>/
 * launch-status), read as tokens: outcome=live and "account" among the answered gates. No word of
 * that file, the screen or the login ever reaches the owner.
 *
 * Run: npx tsx --test test/account-notice.test.ts
 */
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ACCOUNT_NOTICE_MAX_AGE_MS,
  ACCOUNT_NOTICE_POSTED_FILE_NAME,
  ACCOUNT_NOTICE_RETRY_MS,
  ACCOUNT_NOTICE_TEXT,
  LAUNCH_STATUS_FILE,
  answeredAccountLaunch,
  createAccountNoticeIntake,
} from '../lib/account-notice'
import { LAUNCH_STATUS_FILE_NAME } from '../bin/hoai-core.mjs'

const LIVE = '2026-01-02 03:04:05 outcome=live answered=[channels account copy] compact=on'

test('the launch whose gate answered the account screen is read from tokens only: outcome=live and "account" among the answered gates', () => {
  assert.equal(answeredAccountLaunch(LIVE), '2026-01-02 03:04:05')
  assert.equal(answeredAccountLaunch('2026-01-02 03:04:05 outcome=live answered=[account] compact=off reason=no-tmux'), '2026-01-02 03:04:05')
  // live after the supervised wait carries why=
  assert.equal(answeredAccountLaunch('2026-01-02 03:04:05 outcome=live why=no-live-marker answered=[channels account copy] compact=on'), '2026-01-02 03:04:05')
  // not live, or no account answered: nothing to say
  assert.equal(answeredAccountLaunch('2026-01-02 03:04:05 outcome=live answered=[channels] compact=on'), null)
  assert.equal(answeredAccountLaunch('2026-01-02 03:04:05 outcome=gate-held:account why=gate-refused:account answered=[] screen="This session belongs to another account" tries=3 killed=9 compact=on'), null)
  assert.equal(answeredAccountLaunch('2026-01-02 03:04:05 outcome=gate-selection-stuck:account answered=[channels account] screen="x" compact=on'), null)
  // the word in screen text is not a token
  assert.equal(answeredAccountLaunch('2026-01-02 03:04:05 outcome=live answered=[channels] screen="answered=[account]" compact=on'), null)
  assert.equal(answeredAccountLaunch('2026-01-02 03:04:05 outcome=live answered=[accounts] compact=on'), null)
  assert.equal(answeredAccountLaunch(''), null)
  assert.equal(answeredAccountLaunch('outcome=live answered=[account]'), null)
})

test('the launch status file is the one the supervised launch writes', () => {
  assert.equal(LAUNCH_STATUS_FILE, LAUNCH_STATUS_FILE_NAME)
})

function harness(status: string | null, opts: { mtime?: number; post?: (text: string) => Promise<boolean> } = {}) {
  const files = new Map<string, string>()
  if (status !== null) files.set('/s/launch-status', status)
  const posts: string[] = []
  const logs: string[] = []
  const clock = { now: 1_000_000_000 }
  const intake = createAccountNoticeIntake({
    statusPath: '/s/launch-status',
    postedPath: `/s/${ACCOUNT_NOTICE_POSTED_FILE_NAME}`,
    readFile: (p) => files.get(p) ?? null,
    mtimeMs: (p) => (files.has(p) ? (opts.mtime ?? clock.now - 5_000) : null),
    writeFile: (p, text) => {
      files.set(p, text)
    },
    post:
      opts.post ??
      (async (text) => {
        posts.push(text)
        return true
      }),
    now: () => clock.now,
    log: (l) => logs.push(l),
  })
  return { intake, files, posts, logs, clock }
}

test('the owner is told once per launch: posted, then the same launch is a duplicate, and a later launch is told again', async () => {
  const h = harness(LIVE)
  assert.deepEqual(await h.intake.tick(), { reason: 'posted' })
  assert.deepEqual(h.posts, [ACCOUNT_NOTICE_TEXT])
  assert.equal(h.files.get(`/s/${ACCOUNT_NOTICE_POSTED_FILE_NAME}`), '2026-01-02 03:04:05')
  assert.deepEqual(await h.intake.tick(), { reason: 'duplicate' })
  // a daemon started again on the same launch reads the mark, and says nothing twice
  const again = harness(LIVE)
  again.files.set(`/s/${ACCOUNT_NOTICE_POSTED_FILE_NAME}`, '2026-01-02 03:04:05\n')
  assert.deepEqual(await again.intake.tick(), { reason: 'duplicate' })
  assert.deepEqual(again.posts, [])
  h.files.set('/s/launch-status', LIVE.replace('03:04:05', '03:09:00'))
  assert.deepEqual(await h.intake.tick(), { reason: 'posted' })
  assert.equal(h.posts.length, 2)
})

test('nothing is said for a launch that did not answer it, for no file, or for a status line older than the bound', async () => {
  assert.deepEqual(await harness(null).intake.tick(), { reason: 'none' })
  const other = harness('2026-01-02 03:04:05 outcome=live answered=[channels] compact=on')
  assert.deepEqual(await other.intake.tick(), { reason: 'none' })
  assert.deepEqual(other.posts, [])
  const old = harness(LIVE, { mtime: 1_000_000_000 - ACCOUNT_NOTICE_MAX_AGE_MS - 1 })
  assert.deepEqual(await old.intake.tick(), { reason: 'stale' })
  assert.deepEqual(old.posts, [])
})

test('a failed post is tried again after a minute, never in a loop', async () => {
  let ok = false
  const h = harness(LIVE, { post: async () => ok })
  assert.deepEqual(await h.intake.tick(), { reason: 'post_failed' })
  assert.deepEqual(await h.intake.tick(), { reason: 'retry_later' })
  h.clock.now += ACCOUNT_NOTICE_RETRY_MS
  ok = true
  assert.deepEqual(await h.intake.tick(), { reason: 'posted' })
  const threw = harness(LIVE, { post: async () => { throw new Error('offline') } })
  assert.deepEqual(await threw.intake.tick(), { reason: 'post_failed' })
})

test('the words are plain, one paragraph, name no login, and say the chat came along to the new login', () => {
  assert.match(ACCOUNT_NOTICE_TEXT, /new Claude login/)
  assert.match(ACCOUNT_NOTICE_TEXT, /with its chat/)
  assert.doesNotMatch(ACCOUNT_NOTICE_TEXT, /@|\n|[\u2013\u2014]| - /)
  assert.ok(ACCOUNT_NOTICE_TEXT.length < 400)
})

test('server.ts reads the launch status next to the agent\'s other notices and posts the fixed words into the owner\'s chat', () => {
  const server = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const at = server.indexOf('createAccountNoticeIntake({')
  assert.ok(at > 0, 'server.ts wires the intake')
  const block = server.slice(at, server.indexOf('ACCOUNT_NOTICE_POLL_MS', at) + 40)
  assert.match(block, /statusPath: pathJoin\(\w+, LAUNCH_STATUS_FILE\)/)
  assert.match(block, /postedPath: pathJoin\(\w+, ACCOUNT_NOTICE_POSTED_FILE_NAME\)/)
  assert.match(block, /deafNoticeChat\(/)
  assert.match(block, /sendConnectionNotice\(chat, text\)/)
})
