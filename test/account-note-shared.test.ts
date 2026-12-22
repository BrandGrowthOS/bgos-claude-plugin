/**
 * One note per computer (lib/account-notice.ts with lib/account-note-share.ts): after the Claude login on a
 * computer changed, every agent there comes back and each one's daemon sees its own return. They agree in one
 * folder of the computer who tells the owner, so the owner reads it once. An agent whose own chat has a
 * person's message waiting says one short line there as well.
 *
 * The folder and the claims in it are real files here. Only the agents' own state files are a map.
 *
 * Run: npx tsx --test test/account-note-shared.test.ts
 */
import { spawn } from 'node:child_process'
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import * as notice from '../lib/account-notice'

const FIRST = '2026-01-02 03:04:05'
const launchLine = (stamp = FIRST) => `${stamp} outcome=live answered=[channels account copy] compact=on`
const answerFile = (at: string) => JSON.stringify({ schemaVersion: 1, event: 'claude:1 login:x', triedAt: at, outcome: 'answered', answeredAt: at })
const COMPUTER = 'aaaaaaaaaaaa'
const STUDIO = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a'
const login = (letter: string) => `login:${letter.repeat(32)}`
const MINUTE = 60_000
const HOUR = 60 * MINUTE

function computer(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'account-note-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const clock = { now: Date.now() }
  /** Every message of every agent, in the order it went out. */
  const said: { agent: string; chat: string; text: string }[] = []
  function agent(name: string, over: { owner?: string; launch?: string | null; files?: Map<string, string>; account?: string; post?: (text: string, chat: string) => Promise<boolean>; postLimitMs?: number } = {}) {
    const files = over.files ?? new Map<string, string>()
    const times = new Map<string, number>()
    const put = (path: string, text: string) => {
      files.set(path, text)
      times.set(path, clock.now)
    }
    if (over.launch !== null && !over.files) put('/s/launch-status', over.launch ?? launchLine())
    const state = { login: login('b') as string | null, account: over.account ?? COMPUTER, chat: `${name}-main` as string | null, waiting: [] as string[], waitingSinceStart: [] as string[] }
    const post = over.post ?? (async () => true)
    const intake = notice.createAccountNoticeIntake({
      statusPaths: ['/s/launch-status', '/s/account-launch'],
      postedPath: '/s/account-notice-posted',
      running: { path: '/s/account-answer.json', postedPath: '/s/account-answer-posted' },
      readFile: (p: string) => files.get(p) ?? null,
      mtimeMs: (p: string) => (files.has(p) ? (times.get(p) ?? clock.now) : null),
      writeFile: (p: string, text: string) => void files.set(p, text),
      sharedDir: join(home, over.owner ?? 'owner-1'),
      account: () => ({ key: state.account, login: state.login }),
      savedAccount: (key?: string) => (key === STUDIO ? { label: 'Studio' } : null),
      noteChat: () => state.chat,
      waitingChats: () => state.waiting,
      waitingSinceStart: () => state.waitingSinceStart,
      post: async (text: string, chat: string) => {
        const ok = await post(text, chat)
        if (ok) said.push({ agent: name, chat, text })
        return ok
      },
      postLimitMs: over.postLimitMs,
      now: () => clock.now,
      log: () => {},
    } as Parameters<typeof notice.createAccountNoticeIntake>[0])
    return { tick: () => intake.tick(), files, put, state }
  }
  const notes = () => said.filter(({ text }) => /login on this computer changed|saved Claude account/.test(text))
  const lines = () => said.filter(({ text }) => /^This agent is back/.test(text))
  return { home, clock, said, notes, lines, agent }
}

test('two agents that come back from one login change make one note, whichever comes first and however often they look', async (t) => {
  const pc = computer(t)
  const agents = ['one', 'two', 'three'].map((name, i) => pc.agent(name, { launch: launchLine(`2026-01-02 03:04:0${i}`) }))
  await Promise.all(agents.map((a) => a.tick()))
  for (let i = 0; i < 5; i++) {
    pc.clock.now += MINUTE
    for (const a of agents) await a.tick()
  }
  assert.equal(pc.said.length, 1, JSON.stringify(pc.said))
  assert.match(pc.said[0]!.text, /login on this computer changed/)
  // each one's own return is behind it: a daemon started again on the same launch says nothing either
  for (const a of agents) assert.ok(a.files.has('/s/account-notice-posted'))
  await pc.agent('two', { files: agents[1]!.files }).tick()
  assert.equal(pc.said.length, 1)
})

test('an agent that comes back days later from the same change adds no note, and the next change makes one', async (t) => {
  const pc = computer(t)
  await pc.agent('one').tick()
  pc.clock.now += 50 * HOUR
  const late = pc.agent('late', { launch: null })
  late.put('/s/account-answer.json', answerFile('2026-01-04T05:00:00.000Z'))
  await late.tick()
  assert.equal(pc.notes().length, 1)
  // to another login, and later back to the first one: each is a change of its own
  for (const [i, letter] of ['c', 'b'].entries()) {
    pc.clock.now += HOUR
    for (const name of ['one', 'two']) {
      const a = pc.agent(name, { launch: launchLine(`2026-01-05 0${i}:00:00`) })
      a.state.login = login(letter)
      await a.tick()
    }
  }
  assert.equal(pc.notes().length, 3)
})

test('a running agent the watcher freed and an agent that started again are one change: one note', async (t) => {
  const pc = computer(t)
  const running = pc.agent('running', { launch: null })
  running.put('/s/account-answer.json', answerFile('2026-01-02T03:04:00.000Z'))
  await running.tick()
  await pc.agent('started').tick()
  assert.deepEqual(pc.said.map(({ agent }) => agent), ['running'])
})

test('two owners on one computer never keep a note from each other', async (t) => {
  const pc = computer(t)
  for (const owner of ['owner-1', 'owner-2']) for (const name of ['a', 'b']) await pc.agent(`${owner}-${name}`, { owner }).tick()
  assert.deepEqual(pc.said.map(({ agent }) => agent), ['owner-1-a', 'owner-2-a'])
})

test('the agent that claimed the note and died before it went out: another agent sends it, once', async (t) => {
  const pc = computer(t)
  // its post never comes back: the daemon ends there
  void pc.agent('dead', { post: () => new Promise<boolean>(() => {}) }).tick()
  await new Promise((resolve) => setImmediate(resolve))
  const others = [pc.agent('one'), pc.agent('two')]
  for (const a of others) await a.tick()
  assert.deepEqual(pc.said, [], 'the claim is still young: the post may be on its way')
  pc.clock.now += MINUTE
  await Promise.all(others.map((a) => a.tick()))
  for (const a of others) await a.tick()
  assert.equal(pc.notes().length, 1)
})

test('the only agent claimed the note, died, and came back on a launch that asked nothing: its new daemon still sends it', async (t) => {
  const pc = computer(t)
  void pc.agent('only', { post: () => new Promise<boolean>(() => {}) }).tick()
  await new Promise((resolve) => setImmediate(resolve))
  const again = pc.agent('only', { launch: '2026-01-02 03:06:00 outcome=live answered=[channels] compact=on' })
  await again.tick()
  pc.clock.now += MINUTE
  await again.tick()
  await again.tick()
  assert.equal(pc.notes().length, 1)
})

test('an agent that cannot send, or knows no chat of its owner, never holds the note back from the others', async (t) => {
  const pc = computer(t)
  const mute = pc.agent('mute')
  mute.state.chat = null
  await mute.tick()
  // it took no claim, so the next agent does not wait for one to run out
  await pc.agent('next').tick()
  assert.deepEqual(pc.said.map(({ agent }) => agent), ['next'])
  // another change, and one agent more that has a chat and cannot send there
  pc.clock.now += HOUR
  const refused = pc.agent('refused', { post: async () => false })
  const fine = pc.agent('fine')
  for (const a of [refused, fine]) a.state.login = login('c')
  await refused.tick()
  // ticks come every few seconds, the ones that cannot send always first
  for (let s = 0; s < 120 && pc.notes().length === 1; s += 3) {
    pc.clock.now += 3_000
    for (const a of [mute, refused, fine]) await a.tick()
  }
  assert.deepEqual(pc.said.map(({ agent }) => agent), ['next', 'fine'])
})

test('a folder that cannot be used costs the agreement, never the note', async (t) => {
  const pc = computer(t)
  writeFileSync(join(pc.home, 'owner-1'), 'a file where the folder should be')
  const only = pc.agent('only')
  await only.tick()
  await only.tick()
  assert.equal(pc.notes().length, 1)
})

test('a login that cannot be read joins the change just told, and is a change of its own when there is none', async (t) => {
  const pc = computer(t)
  const unread = pc.agent('unread')
  unread.state.login = null
  for (let i = 0; i < 6; i++) await unread.tick()
  await pc.agent('one').tick()
  assert.equal(pc.notes().length, 1)
  pc.clock.now += 3 * HOUR
  const later = pc.agent('later')
  later.state.login = null
  for (let i = 0; i < 6; i++) await later.tick()
  assert.equal(pc.notes().length, 2, 'hours later nothing says it is the same change')
})

test('a login that cannot be read for a moment is read again before it counts: no note of its own', async (t) => {
  const pc = computer(t)
  await pc.agent('one').tick()
  pc.clock.now += 3 * HOUR
  const late = pc.agent('late')
  late.state.login = null
  await late.tick()
  late.state.login = login('b')
  await late.tick()
  assert.equal(pc.notes().length, 1)
  assert.ok(late.files.has('/s/account-notice-posted'), 'and its return is behind it')
})

test('a note the server keeps while its answer is lost is not sent all day: 15 times at most, by all agents together', async (t) => {
  for (const names of [['only'], ['one', 'two', 'three']]) {
    const pc = computer(t)
    let kept = 0
    const agents = names.map((name) => pc.agent(name, { post: async () => ((kept += 1), false) }))
    for (let minute = 0; minute < 24 * 60; minute++) {
      for (const a of agents) await a.tick()
      pc.clock.now += MINUTE
    }
    assert.ok(kept >= 10 && kept <= 15, `${names.length} agents: ${kept} sends in a day`)
  }
})

test('an agent whose "told" mark never stays does not say the note again; the next change is told', async (t) => {
  const pc = computer(t)
  const only = pc.agent('only')
  const dir = join(pc.home, 'owner-1')
  const hour = async () => {
    for (let i = 0; i < 80; i++) {
      await only.tick()
      for (const name of readdirSync(dir)) if (name.endsWith('.told')) rmSync(join(dir, name))
      pc.clock.now += MINUTE * 0.75
    }
  }
  await hour()
  assert.equal(pc.notes().length, 1)
  only.state.login = login('c')
  only.put('/s/account-answer.json', answerFile('2026-01-02T05:00:00.000Z'))
  await hour()
  assert.equal(pc.notes().length, 2)
})

for (const [kind, link] of [['hard link', linkSync], ['symbolic link', symlinkSync]] as const) {
  test(`a ${kind} put in the place of the "told" mark during the send is not written through`, async (t) => {
    const pc = computer(t)
    const victim = join(pc.home, 'victim.txt')
    writeFileSync(victim, 'keep me')
    try {
      link(victim, join(pc.home, 'probe'))
    } catch (err) {
      return t.skip(`no ${kind} can be made here: ${(err as NodeJS.ErrnoException).code}`)
    }
    const dir = join(pc.home, 'owner-1')
    let planted = 0
    await pc
      .agent('only', {
        post: async () => {
          for (const claim of readdirSync(dir).filter((name) => name.endsWith('.1'))) {
            link(victim, join(dir, claim.replace(/1$/, 'told')))
            planted += 1
          }
          return true
        },
      })
      .tick()
    assert.equal(planted, 1)
    assert.equal(readFileSync(victim, 'utf8'), 'keep me')
  })
}

test('a claim outlives the longest send, whatever that is: nobody else sends while the first may still be on its way', async (t) => {
  for (const postLimitMs of [30_000, 90_000]) {
    const pc = computer(t)
    void pc.agent('slow', { postLimitMs, post: () => new Promise<boolean>(() => {}) }).tick()
    await new Promise((resolve) => setImmediate(resolve))
    const other = pc.agent('other', { postLimitMs })
    pc.clock.now += postLimitMs + 5_000
    await other.tick()
    assert.equal(pc.notes().length, 0, `a send of ${postLimitMs} ms is not over`)
    pc.clock.now += 15_000
    await other.tick()
    assert.equal(pc.notes().length, 1)
  }
})

test('agents moved to one saved account together make one note that names it, and a move on another day makes its own', async (t) => {
  const pc = computer(t)
  for (const name of ['one', 'two']) await pc.agent(name, { account: STUDIO }).tick()
  assert.equal(pc.notes().length, 1)
  assert.match(pc.notes()[0]!.text, /saved Claude account "Studio"/)
  // the computer's own login is another account folder
  await pc.agent('three').tick()
  assert.equal(pc.notes().length, 2)
  pc.clock.now += 24 * HOUR
  await pc.agent('four', { account: STUDIO }).tick()
  assert.equal(pc.notes().length, 3)
})

test('an agent whose own chat has a person\'s message waiting says one short line there, and the others say nothing', async (t) => {
  const pc = computer(t)
  await pc.agent('first').tick()
  const waiting = pc.agent('waiting')
  waiting.state.waiting = ['waiting-main', 'waiting-shared-person']
  await waiting.tick()
  await waiting.tick()
  await pc.agent('quiet').tick()
  assert.equal(pc.notes().length, 1)
  assert.deepEqual(pc.lines().map(({ chat }) => chat), ['waiting-main', 'waiting-shared-person'])
  assert.equal(pc.said.length, 3)
  // somebody else may read it: no word of a login, an account or this computer
  for (const { text } of pc.lines()) assert.doesNotMatch(text, /login|account|computer|Claude/i)
})

test('the agent that sends the note into the chat where a message waits says both in one message', async (t) => {
  const pc = computer(t)
  const only = pc.agent('only')
  only.state.waiting = ['only-main', 'only-shared-person']
  await only.tick()
  await only.tick()
  assert.deepEqual(pc.said.map(({ chat }) => chat), ['only-main', 'only-shared-person'])
  assert.match(pc.said[0]!.text, /login on this computer changed[\s\S]*This agent is back/)
})

test('a message the new daemon was handed at its start gets the line too; one written after the return does not', async (t) => {
  const pc = computer(t)
  await pc.agent('first').tick()
  const started = pc.agent('started')
  await started.tick()
  // its first read of the chats ended after the launch was seen
  started.state.waitingSinceStart = ['started-main']
  started.state.waiting = ['started-new']
  pc.clock.now += 3_000
  await started.tick()
  await started.tick()
  assert.deepEqual(pc.lines().map(({ chat }) => chat), ['started-main'])
  // a running agent's daemon did not start with this return, so what it was handed at its start says nothing
  const running = pc.agent('running', { launch: null })
  running.put('/s/account-answer.json', answerFile('2026-01-02T03:04:00.000Z'))
  running.state.waitingSinceStart = ['running-main']
  await running.tick()
  assert.equal(pc.lines().length, 1)
})

test('a line that did not go out is tried again after a minute while the message still waits', async (t) => {
  const pc = computer(t)
  await pc.agent('first').tick()
  let ok = false
  const agent = pc.agent('agent', { post: async () => ok })
  agent.state.waiting = ['agent-main']
  await agent.tick()
  ok = true
  await agent.tick()
  assert.equal(pc.lines().length, 0, 'not in a loop')
  pc.clock.now += MINUTE
  await agent.tick()
  assert.equal(pc.lines().length, 1)
  // answered meanwhile: nobody waits for the line any more
  ok = false
  const answered = pc.agent('answered', { post: async () => ok })
  answered.state.waiting = ['answered-main']
  await answered.tick()
  answered.state.waiting = []
  ok = true
  pc.clock.now += MINUTE
  await answered.tick()
  assert.equal(pc.lines().length, 1)
})

test('several real processes at the same moment: exactly one gets the claim', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'account-note-race-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const script = join(dir, 'claim.mjs')
  const lib = new URL('../lib/account-note-share.ts', import.meta.url).href
  writeFileSync(
    script,
    `import { accountNoteShare } from ${JSON.stringify(lib)}
const share = accountNoteShare({ dir: process.argv[2], now: Date.now, claimMs: 45_000 })
process.stdout.write('ready\\n')
process.stdin.once('data', () => {
  const key = share.changeOf('${COMPUTER}', '${login('b')}')
  process.stdout.write(share.claim(key) + '\\n', () => process.exit(0))
})
`,
  )
  const shared = join(dir, 'shared')
  mkdirSync(shared)
  const children = Array.from({ length: 5 }, () => {
    const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), script, shared], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
    let out = ''
    let ready = () => {}
    const isReady = new Promise<void>((resolve) => (ready = resolve))
    child.stdout.on('data', (chunk) => {
      out += chunk
      if (out.includes('ready')) ready()
    })
    const ended = new Promise<string>((resolve) => child.once('close', () => {
      ready()
      resolve(out.replace('ready', '').trim())
    }))
    return { child, isReady, ended }
  })
  await Promise.all(children.map((c) => c.isReady))
  for (const { child } of children) child.stdin.write('go\n')
  const answers = await Promise.all(children.map((c) => c.ended))
  assert.deepEqual(answers.sort(), ['held', 'held', 'held', 'held', 'mine'])
  assert.equal(readdirSync(shared).length, 1)
})

test('server.ts gives every agent of one owner the same folder, and asks for people, not agents, in main chats only', () => {
  const server = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const block = server.slice(server.indexOf('createAccountNoticeIntake({'), server.indexOf('ACCOUNT_NOTICE_POLL_MS).unref()'))
  assert.match(block, /sharedDir: accountNoteFolder\(\{ home: homedir\(\), backendUrl: BACKEND_URL, userId: USER_ID \}\)/)
  // the account file and nothing of the agent's own: with a key per agent every agent would speak again
  assert.match(block, /return \{ key: noteAccountKey\(\{ home: homedir\(\), accountFile, platform: process\.platform \}\), login: /)
  assert.match(block, /postLimitMs: HTTP_TIMEOUT_MS,/)
  assert.match(block, /waitingChats: \(\) => chatsWithAPersonWaiting\(pendingInbounds, mainChatIds\)/)
  assert.match(block, /waitingSinceStart: \(\) => \[\.\.\.personsWaitingAtStart\]\.filter\(\(chatId\) => mainChatIds\.includes\(chatId\)\)/)
  assert.match(server, /pendingInbounds\.set\(chatId, \{[^}]*personInbound: existing\?\.personInbound === true \|\| Boolean\(actingUserId\)/)
  assert.match(server, /if \(isBacklog && !pollMessage\.refused && pollActor && pollSenderType === 'user'\) personsWaitingAtStart\.add\(chatId\)/)
})
