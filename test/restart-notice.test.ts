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
import { RESTART_NOTICE_POLL_MS, RESTART_NOTICE_RETRY_MS, createRestartNoticeIntake, restartNoticeChat, watchRestartNotices } from '../lib/restart-notice-intake.ts'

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
  assert.match(say('not_started', ['folder_unnamed']), /My folder does not say which agent I am, and nothing else on this computer tells a new start there that it is me\. Put a file named \.bgos-agent-id/)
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

// -- RESTARTFIX7, the review's point 9: the daemon's watch for the note, as server.ts starts it --------

/** The watch with a clock that is turned by hand: `turn()` is one RESTART_NOTICE_POLL_MS going by. */
function watchRig(opts: { stateDir?: string | null; mainChats?: string[]; owners?: string[]; others?: string[]; send?: (chat: string, text: string) => Promise<unknown>; missingThrows?: boolean } = {}) {
  const files = new Map<string, string>()
  const sent: Array<[string, string]> = []
  const logs: string[] = []
  const timers: Array<{ look: () => void; ms: number }> = []
  const mainChats = opts.mainChats ?? ['10']
  let nowMs = T0 + 5_000
  const watch = watchRestartNotices({
    stateDir: opts.stateDir === undefined ? '/home/kc/.bgos-agent/912' : opts.stateDir,
    join: (dir: string, name: string) => `${dir}/${name}`,
    readFile: (p: string) => {
      const body = files.get(p)
      if (body === undefined && opts.missingThrows !== false) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return body ?? null
    },
    removeFile: (p: string) => void files.delete(p),
    mainChatIds: () => mainChats,
    ownership: { ownerChats: () => opts.owners ?? [], isOthers: (id: string) => (opts.others ?? []).includes(id) },
    send: opts.send ?? (async (chat: string, text: string) => void sent.push([chat, text])),
    now: () => nowMs,
    log: (line: string) => logs.push(line),
    every: (look: () => void, ms: number) => void timers.push({ look, ms }),
  })
  /** One poll: the timer fires, and whatever it began is done. */
  const turn = async () => {
    for (const timer of timers) timer.look()
    for (let i = 0; i < 20; i += 1) await Promise.resolve()
  }
  return { files, sent, logs, timers, watch, mainChats, turn, advance: (ms: number) => (nowMs += ms) }
}

test('RESTARTFIX7 point 9: the daemon looks for the note every few seconds, and says it in the chat of its owner', async () => {
  const r = watchRig()
  assert.ok(r.watch, 'a watch is started')
  assert.deepEqual(r.timers.map((t) => t.ms), [RESTART_NOTICE_POLL_MS], 'one timer, at the poll of the note')
  assert.equal(RESTART_NOTICE_POLL_MS, 3_000)
  // Nothing there: nothing said, time after time, and a file that is not there is no failure.
  await r.turn()
  await r.turn()
  assert.deepEqual([r.sent, r.logs], [[], []])
  // The Helper leaves its note in the agent's own state folder: the next look says it, once.
  r.files.set(PATH, note())
  await r.turn()
  assert.deepEqual(r.sent, [['10', 'Restart from the app did not restart me. The Helper does not hold the settings I run with (ANTHROPIC_API_KEY), so it could not start me as the same account. Nothing of me was ended.']])
  assert.equal(r.files.has(PATH), false, 'the file is taken')
  await r.turn()
  assert.equal(r.sent.length, 1)
  // The next press: said again.
  r.files.set(PATH, note({ key: 'rst-2' }))
  await r.turn()
  assert.equal(r.sent.length, 2)
  // A reader that gives null for a missing file is the same as one that throws.
  const quiet = watchRig({ missingThrows: false })
  await quiet.turn()
  assert.deepEqual([quiet.sent, quiet.logs], [[], []])
})

test('point 9: no state folder, no watch; no chat of the owner, nothing said and the note kept', async () => {
  for (const stateDir of [null, '']) {
    const none = watchRig({ stateDir })
    assert.equal(none.watch, null)
    assert.deepEqual(none.timers, [])
  }
  // Two main chats and nobody named: never a guess. The note waits for a later look.
  const two = watchRig({ mainChats: ['10', '11'] })
  two.files.set(PATH, note())
  await two.turn()
  assert.deepEqual(two.sent, [])
  assert.equal(two.files.has(PATH), true)
  // The chats are asked for at every look, not once at the start: one main chat is left a minute
  // later, and the note that waited is said there.
  two.mainChats.pop()
  assert.equal((await two.watch!.look())?.reason, 'retry_later', 'no sooner than a minute after a post that failed')
  two.advance(RESTART_NOTICE_RETRY_MS + 1_000)
  await two.turn()
  // (The comparison with [] above told the type check this list is empty for good: said again here.)
  assert.deepEqual((two.sent as Array<[string, string]>).map(([chat]) => chat), ['10'])
  assert.equal(two.files.has(PATH), false)
  // Somebody else's chat is never the place for it.
  const others = watchRig({ mainChats: ['10'], others: ['10'] })
  others.files.set(PATH, note())
  await others.turn()
  assert.deepEqual(others.sent, [])
})

test('point 9: a look that is still running is never joined by a second, and one that fails does not end the watch', async () => {
  let release: (() => void) | null = null
  const begun: string[] = []
  const slow = watchRig({
    send: (chat: string) => {
      begun.push(chat)
      return new Promise<void>((resolve) => {
        release = resolve
      })
    },
  })
  slow.files.set(PATH, note())
  await slow.turn()
  await slow.turn()
  await slow.turn()
  assert.deepEqual(begun, ['10'], 'three polls, one post under way')
  assert.equal(await slow.watch!.look(), null, 'a look beside a running one does nothing')
  release!()
  await slow.turn()
  assert.equal(slow.files.has(PATH), false)
  // A send that throws: the note stays, it is logged, and the watch goes on.
  const broken = watchRig({ send: async () => { throw new Error('backend down') } })
  broken.files.set(PATH, note())
  await broken.turn()
  assert.equal(broken.files.has(PATH), true)
  assert.match(broken.logs.join('\n'), /restart notice: the post failed \(not_started\)/)
  assert.equal((await broken.watch!.look())?.reason, 'retry_later')
})

test('point 9: server.ts starts that watch, on its own state folder, its own chats and a connection notice', () => {
  const server = readFileSync(fileURLToPath(new URL('../server.ts', import.meta.url)), 'utf8')
  assert.match(server, /import \{ watchRestartNotices \} from '\.\/lib\/restart-notice-intake\.js'/)
  const call = /\n {4}watchRestartNotices\(\{\n([\s\S]*?)\n {4}\}\)\n/.exec(server)
  assert.ok(call, 'the call is there, a statement of its own in the daemon start')
  const args = call![1]!
  assert.match(args, /stateDir: agentStateDir\(homedir\(\), ASSISTANT_ID\),/)
  assert.match(args, /mainChatIds: \(\) => mainChatIds,/)
  assert.match(args, /ownership: chatOwnership,/)
  assert.match(args, /send: sendConnectionNotice,/)
  assert.match(args, /readFile: \(path\) => readFileSync\(path, 'utf8'\),/)
  assert.match(args, /removeFile: \(path\) => unlinkSync\(path\),/)
  // Not inside a comment, and not behind a condition of its own: the lines before it are the comment
  // of this step and nothing else.
  const before = server.slice(0, call!.index).split('\n').slice(-3)
  for (const line of before) assert.match(line, /^ {4}\/\/ /, line)
})

test('RESTARTFIX7: the new reasons are said in plain words too', () => {
  const say = (reason: string, what: string[], names: string[] = []) => restartNoticeText(parseRestartNotice(JSON.stringify(buildRestartNotice({ key: 'k', at: T0, reason, what, names })))!)
  assert.equal(
    say('not_started', ['login']),
    'Restart from the app did not restart me. The Claude login chosen for me is not on this computer any more, so every new start of me would stop. Choose a login for me in the app, then press Restart again. Nothing of me was ended.',
  )
  assert.match(say('not_started', ['provider']), /The server did not say which service I run on, and without that a new start of me would stop\. Press Restart again in a minute/)
  assert.match(say('not_started', ['service_note']), /The note of which service I last ran on cannot be read/)
  assert.equal(
    say('not_as_started', ['logins'], ['HOAI_HELPER_ACCOUNTS']),
    'Restart from the app brought me back, but not as I am meant to run. My launcher was not started with the saved logins setting or the pairing file it had before (HOAI_HELPER_ACCOUNTS), so my next start may take another Claude login. The app shows that as not restarted.',
  )
})

test('house style: no em or en dashes in the note, its intake or this test', () => {
  for (const path of ['../lib/restart-notice.mjs', '../lib/restart-notice-intake.ts', './restart-notice.test.ts']) {
    const source = readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')
    assert.doesNotMatch(source, new RegExp('[\\u2013\\u2014]'), path)
  }
})
