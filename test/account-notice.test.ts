/**
 * lib/account-notice.ts: after the start up gate answered Claude Code's account screen (the login on
 * this computer changed, and the gate chose Copy to <the login it uses now> and continue), the agent's
 * daemon tells the owner once, in the owner's own chat, in fixed plain words: the agents of this computer
 * come back on the new Claude login with their chats. How several agents agree on that one note is
 * test/account-note-shared.test.ts; here one agent is alone on its computer.
 *
 * The only input is the launch's own line in ~/.bgos-agent/<id>/, launch-status for a supervised
 * launch and account-launch for a hoai a person started, read as tokens: "account" (Copy) and "copy"
 * (Continue) both answered, and the session up. No word of those files, the screen or the login ever
 * reaches the owner.
 *
 * Run: npx tsx --test test/account-notice.test.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import {
  ACCOUNT_NOTICE_MAX_AGE_MS,
  ACCOUNT_ANSWER_FILE,
  ACCOUNT_ANSWER_POSTED_FILE_NAME,
  ACCOUNT_LAUNCH_FILE,
  ACCOUNT_NOTICE_POSTED_FILE_NAME,
  ACCOUNT_NOTICE_RETRY_MS,
  ACCOUNT_NOTICE_TEXT,
  LAUNCH_STATUS_FILE,
  accountNoticeText,
  answeredAccountLaunch,
  answeredRunningAccount,
  chatsWithAPersonWaiting,
  createAccountNoticeIntake,
  noteAccountKey,
  savedAccountOfKey,
} from '../lib/account-notice'
import { accountNoteFolder } from '../lib/account-note-share'
import { ACCOUNT_ANSWER_FILE_NAME } from '../lib/watcher-account.mjs'
import { ACCOUNT_LAUNCH_FILE_NAME, LAUNCH_STATUS_FILE_NAME } from '../bin/hoai-core.mjs'

const LIVE = '2026-01-02 03:04:05 outcome=live answered=[channels account copy] compact=on'

test('a launch is read as copied only when the gate pressed both Copy and Continue and the session then came up, its live footer read or not', () => {
  assert.equal(answeredAccountLaunch(LIVE), '2026-01-02 03:04:05')
  // a footer that came too late to be read: words were up after Continue, and no start up screen
  assert.equal(answeredAccountLaunch('2026-01-02 03:04:05 outcome=no-live-marker answered=[channels account copy] compact=on'), '2026-01-02 03:04:05')
  // Copy with no Continue after it, or Continue alone: nothing says a chat was copied
  assert.equal(answeredAccountLaunch('2026-01-02 03:04:05 outcome=live answered=[account] compact=off reason=no-tmux'), null)
  assert.equal(answeredAccountLaunch('2026-01-02 03:04:05 outcome=live answered=[channels copy] compact=on'), null)
  assert.equal(answeredAccountLaunch('2026-01-02 03:04:05 outcome=live why=gate-selection-stuck:copy answered=[account] compact=on'), null)
  // Continue pressed and the confirm screen still up
  assert.equal(answeredAccountLaunch('2026-01-02 03:04:05 outcome=gate-unreadable:copy why=key-ignored:copy answered=[account copy] screen="x" tries=1 killed=9 compact=on'), null)
  // live after the supervised wait carries why=
  assert.equal(answeredAccountLaunch('2026-01-02 03:04:05 outcome=live why=no-live-marker answered=[channels account copy] compact=on'), '2026-01-02 03:04:05')
  // not live, or no account answered: nothing to say
  assert.equal(answeredAccountLaunch('2026-01-02 03:04:05 outcome=live answered=[channels] compact=on'), null)
  assert.equal(answeredAccountLaunch('2026-01-02 03:04:05 outcome=gate-held:account why=gate-refused:account answered=[] screen="This session belongs to another account" tries=3 killed=9 compact=on'), null)
  assert.equal(answeredAccountLaunch('2026-01-02 03:04:05 outcome=gate-selection-stuck:account answered=[channels account] screen="x" compact=on'), null)
  // the word in screen text is not a token
  assert.equal(answeredAccountLaunch('2026-01-02 03:04:05 outcome=live answered=[channels] screen="answered=[account copy]" compact=on'), null)
  assert.equal(answeredAccountLaunch('2026-01-02 03:04:05 outcome=live answered=[accounts copy] compact=on'), null)
  assert.equal(answeredAccountLaunch(''), null)
  assert.equal(answeredAccountLaunch('outcome=live answered=[account copy]'), null)
})

test('the files read are the ones the launches write: launch-status, and account-launch for a hoai a person started', () => {
  assert.equal(LAUNCH_STATUS_FILE, LAUNCH_STATUS_FILE_NAME)
  assert.equal(ACCOUNT_LAUNCH_FILE, ACCOUNT_LAUNCH_FILE_NAME)
  assert.equal(ACCOUNT_ANSWER_FILE, ACCOUNT_ANSWER_FILE_NAME)
})

const START = Date.now()
const STUDIO = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a'
const login = (letter: string) => `login:${letter.repeat(32)}`
const shared = mkdtempSync(join(tmpdir(), 'account-notice-'))
let computers = 0
after(() => rmSync(shared, { recursive: true, force: true }))

/** `sharedDir`: the same computer as another harness; without it, a computer of its own. */
function harness(status: string | null, opts: { mtime?: number; writeFails?: boolean; post?: (text: string) => Promise<boolean>; saved?: () => { label: string | null } | null; sharedDir?: string } = {}) {
  const files = new Map<string, string>()
  if (status !== null) files.set('/s/launch-status', status)
  const posts: string[] = []
  const logs: string[] = []
  const clock = { now: START }
  const state = { login: login('b') }
  const times = new Map<string, number>()
  const sharedDir = opts.sharedDir ?? join(shared, `computer-${(computers += 1)}`)
  const intake = createAccountNoticeIntake({
    statusPaths: ['/s/launch-status', '/s/account-launch'],
    postedPath: `/s/${ACCOUNT_NOTICE_POSTED_FILE_NAME}`,
    running: { path: `/s/${ACCOUNT_ANSWER_FILE}`, postedPath: `/s/${ACCOUNT_ANSWER_POSTED_FILE_NAME}` },
    readFile: (p) => files.get(p) ?? null,
    mtimeMs: (p) => (files.has(p) ? (times.get(p) ?? opts.mtime ?? clock.now - 5_000) : null),
    writeFile: (p, text) => {
      if (opts.writeFails) throw new Error('no space left')
      files.set(p, text)
    },
    sharedDir,
    account: () => ({ key: opts.saved ? STUDIO : 'aaaaaaaaaaaa', login: state.login }),
    savedAccount: opts.saved ?? (() => null),
    noteChat: () => '1',
    waitingChats: () => [],
    waitingSinceStart: () => [],
    post:
      opts.post ??
      (async (text) => {
        posts.push(text)
        return true
      }),
    now: () => clock.now,
    log: (l) => logs.push(l),
  })
  return { intake, files, times, posts, logs, clock, state, sharedDir }
}

test('the owner is told once: posted, then the same launch is a duplicate, and a daemon started on a later launch tells it', async () => {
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
  // a claude started again starts its own daemon: that one tells its own launch, when the login changed again
  const later = harness(LIVE.replace('03:04:05', '03:09:00'), { sharedDir: h.sharedDir })
  later.state.login = login('c')
  later.files.set(`/s/${ACCOUNT_NOTICE_POSTED_FILE_NAME}`, '2026-01-02 03:04:05')
  assert.deepEqual(await later.intake.tick(), { reason: 'posted' })
  assert.equal(later.posts.length, 1)
})

test('one daemon says it once, whatever happens to the files: a mark that cannot be written, or a status line given new times', async () => {
  const full = harness(LIVE, { writeFails: true })
  assert.deepEqual(await full.intake.tick(), { reason: 'posted' })
  for (let i = 0; i < 5; i++) assert.deepEqual(await full.intake.tick(), { reason: 'duplicate' })
  for (let i = 10; i < 15; i++) {
    full.files.set('/s/launch-status', LIVE.replace('03:04:05', `03:04:${i}`))
    assert.deepEqual(await full.intake.tick(), { reason: 'duplicate' })
  }
  assert.equal(full.posts.length, 1)
})

test('the newer of the two files is this launch: a restart of a hoai a person started is told from its own file, and an older copy never again', async () => {
  const h = harness('2026-01-01 00:00:00 outcome=live answered=[channels] compact=on')
  h.files.set('/s/account-launch', '2026-01-02 03:04:05 outcome=live answered=[channels account copy]')
  h.times.set('/s/launch-status', h.clock.now - 60_000)
  h.times.set('/s/account-launch', h.clock.now - 5_000)
  assert.deepEqual(await h.intake.tick(), { reason: 'posted' })
  const later = harness('2026-01-02 03:09:00 outcome=live answered=[channels] compact=on')
  later.files.set('/s/account-launch', '2026-01-02 03:04:05 outcome=live answered=[channels account copy]')
  later.times.set('/s/account-launch', later.clock.now - 60_000)
  assert.deepEqual(await later.intake.tick(), { reason: 'none' })
})

test('a launch-status line that is no launch hides nothing: run.sh rewrites its wait every 5 s while a hoai a person started runs the agent', async () => {
  const h = harness('2026-01-02 03:04:40 outcome=waiting-for-incumbent pids=4242')
  h.files.set('/s/account-launch', '2026-01-02 03:04:05 outcome=live answered=[channels account copy]')
  h.times.set('/s/launch-status', h.clock.now)
  h.times.set('/s/account-launch', h.clock.now - 35_000)
  assert.deepEqual(await h.intake.tick(), { reason: 'posted' })
})

test('nothing is said for a launch that did not answer it, for no file, or for a status line older than the bound', async () => {
  assert.deepEqual(await harness(null).intake.tick(), { reason: 'none' })
  const other = harness('2026-01-02 03:04:05 outcome=live answered=[channels] compact=on')
  assert.deepEqual(await other.intake.tick(), { reason: 'none' })
  assert.deepEqual(other.posts, [])
  const old = harness(LIVE, { mtime: START - ACCOUNT_NOTICE_MAX_AGE_MS - 1 })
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

const answer = (at: string, over: Record<string, unknown> = {}) => JSON.stringify({ schemaVersion: 1, event: 'claude:1 login:x', triedAt: at, outcome: 'answered', answeredAt: at, ...over })

test('a running agent: only a try that ended in "answered" is a copied chat, and nothing else in the file is read', () => {
  assert.equal(answeredRunningAccount(answer('2026-01-02T03:04:05.000Z')), '2026-01-02T03:04:05.000Z')
  for (const text of [
    answer('2026-01-02T03:04:05.000Z', { outcome: 'trying', answeredAt: undefined }),
    answer('2026-01-02T03:04:05.000Z', { outcome: 'stuck' }),
    answer('2026-01-02T03:04:05.000Z', { outcome: 'record_lost' }),
    answer('yesterday'),
    answer('2026-01-02T03:04:05.000Z', { answeredAt: 5 }),
    '{"outcome":"answ',
    'null',
    '[]',
    '',
  ])
    assert.equal(answeredRunningAccount(text), null, text)
})

test('a running agent the watcher freed: one note per login change, also when this daemon has told its launch already', async () => {
  const path = `/s/${ACCOUNT_ANSWER_FILE}`
  const h = harness(null)
  h.files.set(path, answer('2026-01-02T05:00:00.000Z'))
  assert.deepEqual(await h.intake.tick(), { reason: 'posted' })
  assert.equal(h.files.get(`/s/${ACCOUNT_ANSWER_POSTED_FILE_NAME}`), '2026-01-02T05:00:00.000Z')
  assert.deepEqual(await h.intake.tick(), { reason: 'duplicate' })
  // a second switch later in the same session is a second change
  h.state.login = login('c')
  h.files.set(path, answer('2026-01-02T08:00:00.000Z'))
  assert.deepEqual(await h.intake.tick(), { reason: 'posted' })
  assert.deepEqual(await h.intake.tick(), { reason: 'duplicate' })
  assert.deepEqual(h.posts, [ACCOUNT_NOTICE_TEXT, ACCOUNT_NOTICE_TEXT])
  // after its own launch was told: another change is told, another answer of the same change is not
  const both = harness(LIVE)
  assert.deepEqual(await both.intake.tick(), { reason: 'posted' })
  both.files.set(path, answer('2026-01-02T05:00:00.000Z'))
  assert.deepEqual(await both.intake.tick(), { reason: 'shared' })
  both.state.login = login('c')
  both.files.set(path, answer('2026-01-02T08:00:00.000Z'))
  assert.deepEqual(await both.intake.tick(), { reason: 'posted' })
  assert.equal(both.posts.length, 2)
  // the two marks are apart, so a daemon started again repeats neither
  const again = harness(LIVE)
  for (const [p, text] of both.files) again.files.set(p, text)
  assert.deepEqual(await again.intake.tick(), { reason: 'duplicate' })
  assert.deepEqual(again.posts, [])
  // a disk that takes no mark: once all the same
  const full = harness(null, { writeFails: true })
  full.files.set(path, answer('2026-01-02T05:00:00.000Z'))
  assert.deepEqual(await full.intake.tick(), { reason: 'posted' })
  assert.deepEqual(await full.intake.tick(), { reason: 'duplicate' })
  // an old answer is not news
  const old = harness(null, { mtime: START - ACCOUNT_NOTICE_MAX_AGE_MS - 1 })
  old.files.set(path, answer('2026-01-02T05:00:00.000Z'))
  assert.deepEqual(await old.intake.tick(), { reason: 'stale' })
  assert.deepEqual(old.posts, [])
})

test('the words are plain, one paragraph, name no login, and say every agent keeps its chat and the note comes once', async () => {
  const named = harness(LIVE, { saved: () => ({ label: 'Studio' }) })
  const unnamed = harness(LIVE, { saved: () => ({ label: null }) })
  for (const h of [named, unnamed]) assert.deepEqual(await h.intake.tick(), { reason: 'posted' })
  assert.deepEqual([...named.posts, ...unnamed.posts], [accountNoticeText({ label: 'Studio' }), accountNoticeText({ label: null })])
  for (const text of [ACCOUNT_NOTICE_TEXT, ...named.posts, ...unnamed.posts]) {
    assert.match(text, /each with its chat\./)
    assert.match(text, /You get this note once, not one from every agent\.$/)
    assert.doesNotMatch(text, /@|\n|[\u2013\u2014]| - /)
    assert.ok(text.length < 400)
  }
  assert.match(ACCOUNT_NOTICE_TEXT, /^The Claude login on this computer changed/)
  assert.match(named.posts[0]!, /that use the saved Claude account "Studio" are coming back on it/)
  assert.match(unnamed.posts[0]!, /that use a saved Claude account are coming back on it/)
  for (const text of [...named.posts, ...unnamed.posts]) {
    assert.doesNotMatch(text, /current account|this computer uses/)
    // true for a default for new starts and for Auto too: nobody has to have set it for this agent
    assert.doesNotMatch(text, /set for this agent|you (?:picked|chose)/)
  }
  // a name that could not be looked up at all: the computer's words
  const broken = harness(LIVE, { saved: () => { throw new Error('unreadable') } })
  await broken.intake.tick()
  assert.deepEqual(broken.posts, [ACCOUNT_NOTICE_TEXT])
})

test('two owners, or two servers, have two folders; one owner has one, however the server is written', () => {
  const at = (backendUrl: string, userId: string) => accountNoteFolder({ home: '/h', backendUrl, userId })
  assert.equal(at('https://a.example', 'user_1'), at('https://a.example/api/v1/', 'user_1'))
  assert.equal(new Set([at('https://a.example', 'user_1'), at('https://a.example', 'user_2'), at('https://b.example', 'user_1')]).size, 3)
  assert.ok(at('https://a.example', 'user_1').startsWith(join('/h', '.bgos-agent', 'account-notes')))
})

test('only a person who wrote in a main chat of this agent waits: never another agent, a group or a side thread', () => {
  const pending = new Map([
    ['1', { personInbound: true }],
    ['2', { personInbound: false }],
    ['3', { personInbound: true }],
    ['4', {}],
  ])
  assert.deepEqual(chatsWithAPersonWaiting(pending, ['1', '2', '4', '5']), ['1'])
})

test('the saved account is the one whose folder the agent runs on, by its name in the app; a name that could be a login is never read', () => {
  const home = mkdtempSync(join(tmpdir(), 'notice-saved-'))
  try {
    const root = join(home, '.bgos-agent', 'helper-accounts')
    const ids = [STUDIO, '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b', '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c']
    for (const id of ids) mkdirSync(join(root, id), { recursive: true })
    const key = (dir: string) => noteAccountKey({ home, accountFile: join(dir, '.claude.json'), platform: process.platform })
    const at = (dir: string) => savedAccountOfKey(home, key(dir))
    assert.equal(key(join(root, ids[0]!)), ids[0])
    // no registry that reads: still a saved account, its name not known
    assert.deepEqual(at(join(root, ids[0]!)), { label: null })
    writeFileSync(join(root, 'registry.json'), JSON.stringify({ version: 1, accounts: [{ id: ids[0], label: 'Studio' }, { id: ids[1], label: 'Home' }, { id: ids[2], label: 'owner-b@example.com' }], targets: {} }))
    assert.deepEqual(at(join(root, ids[0]!)), { label: 'Studio' })
    assert.deepEqual(at(join(root, ids[1]!)), { label: 'Home' })
    assert.deepEqual(at(join(root, ids[2]!)), { label: null })
    assert.equal(at(home), null)
    assert.equal(at(join(home, '.claude')), null)
    assert.equal(at(root), null)
    assert.match(key(home), /^[0-9a-f]{12}$/)
    assert.notEqual(key(home), key(join(home, '.claude')))
    writeFileSync(join(root, 'registry.json'), '{')
    assert.deepEqual(at(join(root, ids[0]!)), { label: null })
    // one file in two spellings is one account where the system reads it so
    const file = (accountFile: string, platform: string) => noteAccountKey({ home, accountFile, platform })
    assert.equal(file('/H/.claude.json', 'win32'), file('/h/.claude.json', 'win32'))
    assert.notEqual(file('/H/.claude.json', 'linux'), file('/h/.claude.json', 'linux'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('server.ts reads the launch status next to the agent\'s other notices and posts the fixed words into the owner\'s chat', () => {
  const server = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const at = server.indexOf('createAccountNoticeIntake({')
  assert.ok(at > 0, 'server.ts wires the intake')
  const block = server.slice(at, server.indexOf('ACCOUNT_NOTICE_POLL_MS', at) + 40)
  assert.match(block, /statusPaths: \[pathJoin\(\w+, LAUNCH_STATUS_FILE\), pathJoin\(\w+, ACCOUNT_LAUNCH_FILE\)\]/)
  assert.match(block, /postedPath: pathJoin\(\w+, ACCOUNT_NOTICE_POSTED_FILE_NAME\)/)
  assert.match(block, /running: \{ path: pathJoin\(\w+, ACCOUNT_ANSWER_FILE\), postedPath: pathJoin\(\w+, ACCOUNT_ANSWER_POSTED_FILE_NAME\) \}/)
  assert.match(block, /deafNoticeChat\(/)
  assert.match(block, /savedAccount: \(key\) => savedAccountOfKey\(homedir\(\), key\)/)
  assert.match(block, /login: loginTokenOf\(readTextOrNull\(accountFile\)\)/)
  // no chat to post in is asked before the claim, and a send that throws is a failed one
  assert.match(block, /await sendConnectionNotice\(chatId, text\)\n\s*return true/)
  assert.match(block, /setInterval\(\(\) => \{[\s\S]*accountNotices\s*\.tick\(\)/)
})
