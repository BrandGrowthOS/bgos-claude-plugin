/**
 * RESTARTFIX6, the review's item 6: the owner reads WHY a Restart did not restart. The Helper leaves the
 * reason as tokens (lib/restart-notice.mjs); the agent's daemon says it once in the owner's own chat
 * (lib/restart-notice-intake.ts). That the Helper writes the note for each kind of failure is in
 * test/owner-restart-r6.test.ts, over whole Restarts. Fakes only: no file system, no backend.
 *
 * Run: npx tsx --test test/restart-notice.test.ts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { RESTART_NOTICE_FILE_NAME, RESTART_NOTICE_MAX_AGE_MS, RESTART_NOTICE_REASONS, buildRestartNotice, parseRestartNotice, restartNoticeFresh, restartNoticeText } from '../lib/restart-notice.mjs'
import { RESTART_NOTICE_RETRY_MS, createRestartNoticeIntake, restartNoticeChat } from '../lib/restart-notice-intake.ts'

const T0 = Date.parse('2026-12-17T09:00:00.000Z')
const PATH = `/home/kc/.bgos-agent/912/${RESTART_NOTICE_FILE_NAME}`
const note = (over: Record<string, unknown> = {}) => JSON.stringify({ ...buildRestartNotice({ key: 'rst-1', at: T0, reason: 'not_started', what: ['account'], names: ['ANTHROPIC_API_KEY'] }), ...over })

function rig(opts: { post?: (text: string) => Promise<boolean> } = {}) {
  const files = new Map<string, string>()
  const posted: string[] = []
  const logs: string[] = []
  let nowMs = T0 + 5_000
  const intake = createRestartNoticeIntake({
    path: PATH,
    readFile: (p: string) => files.get(p) ?? null,
    removeFile: (p: string) => void files.delete(p),
    post: opts.post ?? (async (text: string) => (posted.push(text), true)),
    now: () => nowMs,
    log: (line: string) => logs.push(line),
  })
  return { files, posted, logs, intake, advance: (ms: number) => (nowMs += ms) }
}

test('every reason the Helper can leave is said in plain words, with what the owner can do', () => {
  const say = (reason: string, what: string[] = [], names: string[] = [], touched = false) => restartNoticeText(parseRestartNotice(JSON.stringify(buildRestartNotice({ key: 'k', at: T0, reason, what, names, touched })))!)
  assert.match(say('no_record'), /I was started before the Helper could record how\. Restart me once by hand/)
  assert.match(say('unsure'), /could not be sure .* touched nothing/)
  assert.equal(
    say('not_started', ['account'], ['ANTHROPIC_API_KEY']),
    'Restart from the app did not restart me. The Helper does not hold the settings I run with (ANTHROPIC_API_KEY), so it could not start me as the same account. Nothing of me was ended.',
  )
  assert.equal(
    say('not_started', ['other_claude']),
    'Restart from the app did not restart me. Another Claude Code is open in my folder, and a new start would wait for that one. Close it, then press Restart again. Nothing of me was ended.',
  )
  assert.match(say('not_started', ['folder_unnamed']), /My folder does not say which agent I am and more than one agent is paired on this computer.*\.bgos-agent-id/)
  assert.match(say('not_started', ['node']), /No Node\.js on this computer runs any more\./)
  assert.match(say('not_started', ['account'], [], true), /same account\.$/, 'something was ended on the way: it does not say nothing was')
  assert.equal(
    say('not_as_started', ['login']),
    'Restart from the app brought me back, but not as I am meant to run. I am not on the Claude login chosen for me. The app shows that as not restarted.',
  )
  assert.match(say('not_as_started', ['account', 'keys'], ['AWS_PROFILE']), /My launcher runs with other account settings than before \(AWS_PROFILE\)\. My Claude Code runs with other keys than my launcher has \(AWS_PROFILE\)\./)
  assert.match(say('not_as_started', ['provider']), /I am not on the provider chosen for me\./)
  // Every token of every list has words, and none of them leaks a token, a placeholder or a code.
  const all: Array<[string, string]> = [
    ['no_record', ''], ['unsure', ''],
    ...['folder', 'folder_unnamed', 'plugin', 'node', 'claude', 'account', 'window', 'other_claude', 'service_rival', 'keepalive'].map((what) => ['not_started', what] as [string, string]),
    ...['no_report', 'folder', 'account', 'provider', 'login', 'keys'].map((what) => ['not_as_started', what] as [string, string]),
  ]
  assert.deepEqual([...new Set(all.map(([reason]) => reason))], [...RESTART_NOTICE_REASONS])
  for (const [reason, what] of all) {
    const text = say(reason, what ? [what] : [])
    assert.doesNotMatch(text.replace('.bgos-agent-id', ''), /undefined|null|\[object|\{names\}|[a-z]+_[a-z]+|\.\./, `${reason} ${what}: ${text}`)
    assert.ok(text.length > 60 && text.length < 600, text)
  }
})

test('the file holds tokens and names only: anything else in it never reaches the owner', () => {
  // Words of its own, a path, a value: each is dropped from the note, or the note is no note.
  const loud = parseRestartNotice(note({ what: ['account', 'type /login now', '../../etc'], names: ['ANTHROPIC_API_KEY', 'sk-ant-secret-value', 'rm -rf ~', 'lower_case', 'X'.repeat(80)] }))!
  assert.deepEqual(loud.what, ['account'])
  assert.deepEqual(loud.names, ['ANTHROPIC_API_KEY'])
  assert.doesNotMatch(restartNoticeText(loud), /login now|etc|secret|rm -rf/)
  for (const bad of ['not json', '{}', '[]', note({ schemaVersion: 2 }), note({ reason: 'hacked' }), note({ reason: 'please run this' }), note({ key: 'a key with words in it' }), note({ at: 'yesterday' }), note({ what: ['nothing known'] }), note({ what: 'account' })]) {
    assert.equal(parseRestartNotice(bad), null, bad)
  }
  assert.equal(parseRestartNotice(null), null)
  // No more names than a sentence can carry.
  assert.equal(buildRestartNotice({ key: 'k', at: T0, reason: 'not_started', what: ['account'], names: Array.from({ length: 30 }, (_, i) => `NAME_${i}`) }).names.length, 8)
})

test('a note is worth saying for half an hour, and never one from a clock ahead of ours', () => {
  const n = parseRestartNotice(note())!
  assert.equal(restartNoticeFresh(n, T0 + 60_000), true)
  assert.equal(restartNoticeFresh(n, T0 + RESTART_NOTICE_MAX_AGE_MS), true)
  assert.equal(restartNoticeFresh(n, T0 + RESTART_NOTICE_MAX_AGE_MS + 1), false)
  assert.equal(restartNoticeFresh(n, T0 - 10 * 60_000), false)
})

test('the daemon says a note once, in plain words, and takes the file', async () => {
  const r = rig()
  r.files.set(PATH, note())
  assert.equal((await r.intake.tick()).reason, 'posted')
  assert.equal(r.posted.length, 1)
  assert.match(r.posted[0]!, /did not restart me/)
  assert.equal(r.files.has(PATH), false)
  // The same press written again is not said twice; another press is.
  r.files.set(PATH, note())
  assert.equal((await r.intake.tick()).reason, 'duplicate')
  r.files.set(PATH, note({ key: 'rst-2' }))
  assert.equal((await r.intake.tick()).reason, 'posted')
  assert.equal(r.posted.length, 2)
  assert.equal((await r.intake.tick()).reason, 'none')
})

test('a note that is too old, or is not one, is taken and never said', async () => {
  const old = rig()
  old.files.set(PATH, note())
  old.advance(RESTART_NOTICE_MAX_AGE_MS + 60_000)
  assert.equal((await old.intake.tick()).reason, 'stale')
  assert.deepEqual(old.posted, [])
  assert.equal(old.files.has(PATH), false)
  for (const bad of ['not json', note({ reason: 'hacked' }), note({ what: ['say this instead'] })]) {
    const r = rig()
    r.files.set(PATH, bad)
    assert.equal((await r.intake.tick()).reason, 'invalid', bad)
    assert.deepEqual(r.posted, [])
    assert.equal(r.files.has(PATH), false)
  }
})

test('a post that fails keeps the file and retries no sooner than a minute later; one that throws is a failed post', async () => {
  let ok = false
  const posted: string[] = []
  const r = rig({ post: async (text) => (ok ? (posted.push(text), true) : false) })
  r.files.set(PATH, note())
  assert.equal((await r.intake.tick()).reason, 'post_failed')
  assert.equal(r.files.has(PATH), true)
  ok = true
  r.advance(3_000)
  assert.equal((await r.intake.tick()).reason, 'retry_later')
  r.advance(RESTART_NOTICE_RETRY_MS)
  assert.equal((await r.intake.tick()).reason, 'posted')
  assert.equal(posted.length, 1)
  const thrown = rig({ post: async () => { throw new Error('backend down') } })
  thrown.files.set(PATH, note())
  assert.equal((await thrown.intake.tick()).reason, 'post_failed')
})

test("the owner's own main chat, and never a guess between two", () => {
  const ownership = (owners: string[], others: string[] = []) => ({ ownerChats: () => owners, isOthers: (id: string) => others.includes(id) })
  assert.equal(restartNoticeChat({ mainChatIds: ['10'], ownership: ownership([]) }), '10', 'the only main chat there is')
  assert.equal(restartNoticeChat({ mainChatIds: ['10', '11'], ownership: ownership(['11']) }), '11', "a chat known to be the owner's")
  assert.equal(restartNoticeChat({ mainChatIds: ['10', '11'], ownership: ownership([]) }), null, 'two main chats and nobody named')
  assert.equal(restartNoticeChat({ mainChatIds: ['10'], ownership: ownership([], ['10']) }), null, "somebody else's main chat")
  assert.equal(restartNoticeChat({ mainChatIds: ['10'], ownership: ownership(['99']) }), '10', 'an owner chat that is not a main chat is not picked')
  assert.equal(restartNoticeChat({ mainChatIds: [], ownership: ownership(['99']) }), null)
})

test('server.ts wires the intake to the owner chat as a connection notice', () => {
  const server = readFileSync(fileURLToPath(new URL('../server.ts', import.meta.url)), 'utf8')
  assert.match(server, /createRestartNoticeIntake\(/)
  assert.match(server, /RESTART_NOTICE_FILE_NAME/)
  assert.match(server, /restartNoticeChat\(\{ mainChatIds, ownership: chatOwnership \}\)/)
})

test('house style: no em or en dashes in the note, its intake or this test', () => {
  for (const path of ['../lib/restart-notice.mjs', '../lib/restart-notice-intake.ts', './restart-notice.test.ts']) {
    const source = readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')
    assert.doesNotMatch(source, new RegExp('[\\u2013\\u2014]'), path)
  }
})
