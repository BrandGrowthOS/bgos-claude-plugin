/**
 * One login change on a computer, one word to its owner (lib/account-notice.ts, lib/login-notice-claim.mjs).
 *
 * Every agent has a daemon of its own, and each used to tell the owner that its agent is back on the new Claude login:
 * five agents, five copies. Now the first daemon to get there claims the change in a folder all of them share, waits a
 * moment for the others, and tells the owner once. The others say nothing and write down why.
 *
 * The computers here are temp folders with real files: nothing of a real agent is read or written.
 *
 * Run: npx tsx --test test/account-notice-one-per-computer.test.ts
 */
import * as nodeFs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Worker } from 'node:worker_threads'
import assert from 'node:assert/strict'
import {
  ACCOUNT_ANSWER_FILE,
  ACCOUNT_ANSWER_POSTED_FILE_NAME,
  ACCOUNT_LAUNCH_FILE,
  ACCOUNT_NOTICE_POLL_MS,
  ACCOUNT_NOTICE_POSTED_FILE_NAME,
  ACCOUNT_NOTICE_RETRY_MS,
  ACCOUNT_NOTICE_TEXT,
  LAUNCH_STATUS_FILE,
  RUNNING_ACCOUNT_NOTICE_TEXT,
  createAccountNoticeIntake,
} from '../lib/account-notice'
import { loginToken } from '../lib/watcher-account.mjs'
import { loginTokenOf } from '../lib/limit-wake-record.mjs'

const MIN = 60_000
const HOUR = 60 * MIN
const LOGINS = {
  A: { accountUuid: 'a1111111-1111-4111-8111-111111111111', emailAddress: 'owner-a@example.test', organizationUuid: '0a0a0a0a-1111-4111-8111-000000000001' },
  B: { accountUuid: 'b2222222-2222-4222-8222-222222222222', emailAddress: 'owner-b@example.test', organizationUuid: '0b0b0b0b-2222-4222-8222-000000000002' },
  C: { accountUuid: 'c3333333-3333-4333-8333-333333333333', emailAddress: 'owner-c@example.test', organizationUuid: '0c0c0c0c-3333-4333-8333-000000000003' },
}
type Login = keyof typeof LOGINS
type Tick = { reason: string }
type AgentOptions = { name?: string; userId?: string; post?: (text: string) => Promise<boolean>; saved?: { label: string | null }; accountFile?: string; fs?: Record<string, unknown> }
type Agent = { id: string; dir: string; logs: string[]; reasons: string[]; options: AgentOptions; tick: () => Promise<string>; started: () => void; freed: () => void; mark: () => string }

/** One computer: a home folder, the login its Claude Code uses, a clock, and the notes its owners got. */
function computer(t: TestContext) {
  const home = nodeFs.mkdtempSync(join(tmpdir(), 'one-login-notice-'))
  t.after(() => nodeFs.rmSync(home, { recursive: true, force: true }))
  const clock = { now: Date.now() }
  const posts: { id: string; text: string }[] = []
  const agents: Agent[] = []
  const accountFile = join(home, '.claude.json')
  /** `fetchedAt`: Claude Code reads the profile again now and then, which moves this time with no sign in. */
  const signIn = (login: Login, fetchedAt = clock.now) => nodeFs.writeFileSync(accountFile, JSON.stringify({ oauthAccount: { ...LOGINS[login], profileFetchedAt: fetchedAt } }))
  signIn('A')

  function agent(id: string, o: AgentOptions = {}): Agent {
    const dir = join(home, '.bgos-agent', id)
    nodeFs.mkdirSync(dir, { recursive: true })
    const logs: string[] = []
    const reasons: string[] = []
    const intake = createAccountNoticeIntake({
      statusPaths: [join(dir, LAUNCH_STATUS_FILE), join(dir, ACCOUNT_LAUNCH_FILE)],
      postedPath: join(dir, ACCOUNT_NOTICE_POSTED_FILE_NAME),
      running: { path: join(dir, ACCOUNT_ANSWER_FILE), postedPath: join(dir, ACCOUNT_ANSWER_POSTED_FILE_NAME) },
      readFile: (p: string) => (nodeFs.existsSync(p) ? nodeFs.readFileSync(p, 'utf8') : null),
      mtimeMs: (p: string) => (nodeFs.existsSync(p) ? nodeFs.statSync(p).mtimeMs : null),
      writeFile: (p: string, text: string) => nodeFs.writeFileSync(p, text),
      post: async (text: string) => {
        if (o.post && !(await o.post(text))) return false
        posts.push({ id, text })
        return true
      },
      savedAccount: () => o.saved ?? null,
      computer: { home, server: 'https://hoai.example.test/api/v1', userId: o.userId ?? 'owner-1', accountFile: o.accountFile ?? accountFile, assistantId: id, agentName: () => o.name ?? null, ...(o.fs ? { fs: o.fs } : {}) },
      now: () => clock.now,
      log: (line: string) => logs.push(line),
    } as Parameters<typeof createAccountNoticeIntake>[0])
    const at = (path: string) => nodeFs.utimesSync(path, clock.now / 1000, clock.now / 1000)
    const it: Agent = {
      id, dir, logs, reasons, options: o,
      tick: async () => {
        const out = (await intake.tick()) as Tick
        reasons.push(out.reason)
        return out.reason
      },
      /** It started again, and the start up gate copied its chat to the login of now. */
      started: () => {
        const stamp = new Date(clock.now).toISOString().slice(0, 19).replace('T', ' ')
        nodeFs.writeFileSync(join(dir, LAUNCH_STATUS_FILE), `${stamp} outcome=live answered=[channels account copy] compact=on`)
        at(join(dir, LAUNCH_STATUS_FILE))
      },
      /** It was running, and the watcher copied its chat. */
      freed: () => {
        const answeredAt = new Date(clock.now).toISOString()
        nodeFs.writeFileSync(join(dir, ACCOUNT_ANSWER_FILE), JSON.stringify({ schemaVersion: 1, event: 'claude:1 login:x', triedAt: answeredAt, outcome: 'answered', answeredAt }))
        at(join(dir, ACCOUNT_ANSWER_FILE))
      },
      mark: () => nodeFs.readFileSync(join(dir, ACCOUNT_NOTICE_POSTED_FILE_NAME), 'utf8'),
    }
    agents.push(it)
    return it
  }
  /** The daemons look every 3 s, one after the other, for this long. */
  const run = async (forMs: number, who: Agent[] = agents) => {
    for (const end = clock.now + forMs; clock.now < end; clock.now += ACCOUNT_NOTICE_POLL_MS) for (const a of who) await a.tick()
  }
  /** The same agent's daemon, started again: it knows only what is on disk. */
  const again = (a: Agent) => {
    agents.splice(agents.indexOf(a), 1)
    return agent(a.id, a.options)
  }
  const shared = join(home, '.bgos-agent', 'login-notice')
  const sharedFiles = () => (nodeFs.existsSync(shared) ? (nodeFs.readdirSync(shared, { recursive: true }) as string[]).map((f) => join(shared, f)).filter((f) => nodeFs.statSync(f).isFile()) : [])
  return { home, clock, posts, agents, accountFile, signIn, agent, run, again, shared, sharedFiles }
}

test('five agents come back after one login change: the owner gets one note, and the other four write down why they stayed quiet', async (t) => {
  const c = computer(t)
  const five = ['901', '902', '903', '904', '905'].map((id) => c.agent(id))
  c.signIn('B')
  for (const a of five) a.started()
  await c.run(5 * MIN)
  assert.equal(c.posts.length, 1)
  const quiet = five.filter((a) => a.id !== c.posts[0]!.id)
  for (const a of quiet) {
    assert.ok(a.logs.some((l) => /stays quiet: the owner has been told that agents on this computer are back on this login/.test(l)), `${a.id} logs why`)
    assert.match(a.mark(), /\nquiet: the owner has been told that agents on this computer are back on this login$/)
    assert.ok(a.reasons.includes('told_for_computer'))
  }
  // An agent that stood idle comes back a day later, and Claude Code has read the profile again since: the same login.
  const late = c.agent('906')
  c.clock.now += 30 * HOUR
  c.signIn('B')
  late.freed()
  await c.run(5 * MIN)
  assert.equal(c.posts.length, 1)
  assert.ok(late.reasons.includes('told_for_computer'))
})

test('two daemons look at the same moment, before either has claimed the change: one note', async (t) => {
  const c = computer(t)
  let second: Agent | null = null
  const first = c.agent('901', {
    fs: {
      ...nodeFs,
      // The other daemon looks and claims after this one has looked and before it claims.
      readdirSync: (path: string) => {
        const names = nodeFs.existsSync(path) ? nodeFs.readdirSync(path) : []
        const other = second
        second = null
        if (other) void other.tick()
        if (!nodeFs.existsSync(path)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return names
      },
    },
  })
  const other = c.agent('902')
  c.signIn('B')
  first.freed()
  other.freed()
  second = other
  await c.run(5 * MIN)
  assert.equal(c.posts.length, 1)
  assert.equal(c.posts[0]!.id, '902', 'the one that claimed first tells it')
  assert.ok(first.reasons.includes('told_for_computer'))
})

/** Four daemons on threads of their own, let go at the same moment, twenty times over: how many notes each time brought.
 *  `alone`: each takes itself for the only agent here, so the one with the claim posts at its first look. */
async function race(t: TestContext, { alone, looks }: { alone: boolean; looks: number }): Promise<number[]> {
  const c = computer(t)
  const threads = 4
  const rounds = 20
  const gate = new SharedArrayBuffer(8)
  const code = `
    const { workerData: d, parentPort } = require('node:worker_threads')
    const fs = require('node:fs')
    const { join } = require('node:path')
    const gate = new Int32Array(d.gate)
    ;(async () => {
      const { createAccountNoticeIntake } = await import(d.lib)
      const posts = []
      for (let round = 0; round < d.rounds; round++) {
        const home = join(d.home, 'round-' + round), dir = join(home, '.bgos-agent', d.id)
        fs.mkdirSync(dir, { recursive: true })
        if (d.alone) fs.writeFileSync(join(home, '.bgos-agent', 'credentials-901.json'), '{}')
        posts.push(0)
        fs.writeFileSync(join(dir, 'answer'), JSON.stringify({ outcome: 'answered', answeredAt: '2026-01-02T03:04:05.000Z' }))
        let now = Date.now()
        const intake = createAccountNoticeIntake({
          statusPaths: [], postedPath: join(dir, 'p'), running: { path: join(dir, 'answer'), postedPath: join(dir, 'a') },
          readFile: (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null), mtimeMs: (p) => (fs.existsSync(p) ? now : null), writeFile: (p, s) => fs.writeFileSync(p, s),
          post: async () => { posts[round]++; return true }, now: () => now, log: () => {},
          computer: { home, server: 's', userId: 'u', accountFile: d.accountFile, assistantId: d.id, agentName: () => null },
        })
        const together = () => {
          const mine = Atomics.load(gate, 1)
          if (Atomics.add(gate, 0, 1) === d.threads - 1) { Atomics.store(gate, 0, 0); Atomics.add(gate, 1, 1); Atomics.notify(gate, 1) }
          else while (Atomics.load(gate, 1) === mine) Atomics.wait(gate, 1, mine, 1000)
        }
        for (let i = 0; i < d.looks; i++) { together(); await intake.tick(); now += 3000 }
      }
      parentPort.postMessage(posts)
    })()`
  c.signIn('B')
  const counts = await Promise.all(
    Array.from({ length: threads }, (_, i) => new Promise<number[]>((done, failed) => {
      const worker: Worker = new Worker(code, { eval: true, workerData: { gate, threads, rounds, alone, looks, home: c.home, id: String(901 + i), accountFile: c.accountFile, lib: new URL('../lib/account-notice.ts', import.meta.url).href } })
      t.after(() => worker.terminate()) // one that failed leaves the others waiting for it
      worker.once('message', done)
      worker.once('error', failed)
    })),
  )
  return Array.from({ length: rounds }, (_, round) => counts.reduce((sum, posts) => sum + posts[round]!, 0))
}

test('daemons on threads of their own, let go at the same moment, twenty times over: one note each time', async (t) => {
  assert.deepEqual(await race(t, { alone: false, looks: 30 }), Array(20).fill(1))
})

test('the same where each posts at its first look, with no wait that would heal a claim made twice: one note each time', async (t) => {
  assert.deepEqual(await race(t, { alone: true, looks: 5 }), Array(20).fill(1))
})

test('the daemon that claimed it cannot post: another tells the owner after the retry window, not before, and only once', async (t) => {
  const c = computer(t)
  const first = c.agent('901', { post: async () => false })
  const second = c.agent('902')
  c.signIn('B')
  first.started()
  second.started()
  for (const end = c.clock.now + 5 * MIN; !first.reasons.includes('post_failed'); await c.run(ACCOUNT_NOTICE_POLL_MS)) assert.ok(c.clock.now < end, 'it never tried to post')
  await c.run(ACCOUNT_NOTICE_RETRY_MS - 2 * ACCOUNT_NOTICE_POLL_MS)
  assert.equal(c.posts.length, 0, 'inside the retry window')
  await c.run(3 * MIN)
  assert.deepEqual(c.posts.map((p) => p.id), ['902'])
  assert.ok(first.reasons.includes('told_for_computer'))
})

test('an agent that can never post does not keep the claim to itself: the next one gets its turn', async (t) => {
  const c = computer(t)
  c.agent('901', { post: async () => false })
  c.agent('902', { post: async () => { throw new Error('offline') } })
  c.agent('903')
  c.signIn('B')
  for (const a of c.agents) a.started()
  await c.run(8 * MIN)
  assert.deepEqual(c.posts.map((p) => p.id), ['903'])
  // Alone on its computer, one that fails tries again itself.
  const alone = computer(t)
  let online = false
  alone.agent('901', { post: async () => online }).started()
  await alone.run(MIN)
  online = true
  await alone.run(3 * MIN)
  assert.equal(alone.posts.length, 1)
})

test('a post that never goes out is not tried for ever: it is no news any more', async (t) => {
  const c = computer(t)
  let tries = 0
  const a = c.agent('901', { post: async () => { tries += 1; return false } })
  a.started()
  await c.run(HOUR)
  assert.ok(tries > 5, `${tries} tries`)
  const before = tries
  await c.run(HOUR)
  assert.equal(tries, before)
  assert.equal(a.reasons.at(-1), 'stale')
})

/** Node's file calls, where this one fails on a file of the shared folder: its first use there, or as long as `held`. */
const locked = (part: 'readdirSync' | 'writeFileSync' | 'readFileSync' | 'statSync', held?: (path: string) => boolean) => {
  const met = new Set<string>()
  return { ...nodeFs, [part]: (...args: unknown[]) => {
    const path = String(args[0])
    if (path.includes('login-notice') && (held ? held(path) : !met.has(path))) {
      met.add(path)
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
    }
    return (nodeFs[part] as (...a: unknown[]) => unknown)(...args)
  } }
}

test('files of the shared folder are held for a moment, by a virus scanner say: still one note, also for an agent that comes back later', async (t) => {
  for (const part of ['readdirSync', 'writeFileSync', 'readFileSync', 'statSync'] as const) {
    const c = computer(t)
    for (const id of ['901', '902', '903']) c.agent(id, { fs: locked(part) })
    c.signIn('B')
    for (const a of c.agents) a.started()
    await c.run(6 * MIN)
    assert.equal(c.posts.length, 1, part)
    c.clock.now += 20 * HOUR
    const until = c.clock.now + 45_000
    const late = c.agent('904', { fs: locked(part, () => c.clock.now < until) })
    late.freed()
    await c.run(3 * MIN)
    assert.equal(c.posts.length, 1, `${part}, a day later`)
    assert.ok(late.reasons.includes('told_for_computer'))
    // The only agent of a computer waits for nobody: one failed read is not "nobody was told".
    const lone = computer(t)
    const only = lone.agent('901')
    nodeFs.writeFileSync(join(lone.home, '.bgos-agent', 'credentials-901.json'), '{}')
    lone.signIn('B')
    only.started()
    await lone.run(MIN)
    lone.clock.now += 20 * HOUR
    only.options.fs = locked(part)
    lone.again(only).freed()
    await lone.run(3 * MIN)
    assert.equal(lone.posts.length, 1, `${part}, one agent`)
  }
})

test('a full disk, where a file can be made and nothing written into it: each agent tells the owner itself, never none', async (t) => {
  const c = computer(t)
  const fs = { ...nodeFs, writeFileSync: (path: string, _text: string, options: object) => {
    nodeFs.writeFileSync(path, '', options)
    nodeFs.utimesSync(path, c.clock.now / 1000, c.clock.now / 1000)
    throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
  } }
  for (const id of ['901', '902']) c.agent(id, { fs }).started()
  await c.run(10 * MIN)
  assert.deepEqual(c.posts.map((p) => p.id).sort(), ['901', '902'])
})

/** Both are back, and the first one's post is under way: `answer` ends it. */
async function postUnderWay(c: ReturnType<typeof computer>) {
  let answer: ((ok: boolean) => void) | null = null
  const slow = c.agent('901', { post: () => new Promise<boolean>((done) => { answer = done }) })
  const other = c.agent('902')
  c.signIn('B')
  slow.started()
  other.started()
  let tick: Promise<string> | null = null
  for (const end = c.clock.now + 5 * MIN; !answer; ) {
    assert.ok(c.clock.now < end, 'no post went out')
    tick = slow.tick()
    await other.tick()
    await new Promise((done) => setImmediate(done))
    c.clock.now += ACCOUNT_NOTICE_POLL_MS
  }
  return { slow, other, answer: async (ok: boolean) => { answer!(ok); await tick } }
}

test('a post takes most of a minute: nobody claims the change meanwhile', async (t) => {
  const c = computer(t)
  const { slow, other, answer } = await postUnderWay(c)
  await c.run(48_000, [other])
  assert.deepEqual([...new Set(other.reasons)], ['held'])
  await answer(true)
  await c.run(3 * MIN)
  assert.deepEqual(c.posts.map((p) => p.id), [slow.id])
})

test('the computer slept in the middle of a post that did go out: the one that claimed it since stays quiet', async (t) => {
  const c = computer(t)
  const { slow, other, answer } = await postUnderWay(c)
  c.clock.now += 5 * MIN
  await c.run(12_000, [other])
  assert.equal(other.reasons.at(-1), 'gathering', 'it took over')
  await answer(true)
  await c.run(3 * MIN)
  assert.deepEqual(c.posts.map((p) => p.id), [slow.id])
})

test('the login changes again before the owner was told: no note about the login that is gone, one about the next', async (t) => {
  const c = computer(t)
  const agents = [c.agent('901'), c.agent('902')]
  c.signIn('B')
  for (const a of agents) a.started()
  await c.run(9_000)
  c.signIn('C')
  await c.run(3 * MIN)
  assert.equal(c.posts.length, 0, 'their chats were copied to B')
  for (const a of agents) assert.equal(a.logs.filter((l) => /changed again before the owner was told/.test(l)).length, 1)
  for (const [i, a] of agents.entries()) i ? a.started() : a.freed()
  await c.run(3 * MIN)
  assert.equal(c.posts.length, 1)
  assert.match(c.posts[0]!.text, /^Your agents are back/, 'both of them')
  // The watcher freed it on B, and it started again on C: what waits for B does not hide the news about C.
  const one = computer(t)
  const it = one.agent('901')
  one.signIn('B')
  it.freed()
  await one.run(9_000)
  one.signIn('C')
  await one.run(9_000)
  assert.equal(it.reasons.at(-1), 'login_changed_again')
  it.started()
  await one.run(3 * MIN)
  assert.equal(one.posts.length, 1)
})

test('the login goes to another one and back before the owner was told: Claude Code asks nothing again, and the note still comes', async (t) => {
  for (const event of ['started', 'freed'] as const) {
    const c = computer(t)
    const agents = [c.agent('901'), c.agent('902')]
    c.signIn('B')
    for (const a of agents) a[event]()
    await c.run(9_000)
    c.signIn('C')
    await c.run(30_000)
    c.signIn('B')
    await c.run(3 * MIN)
    assert.equal(c.posts.length, 1, event)
  }
})

test('signed out for some minutes before the owner was told: no agent tells its own, and the same login again gives one note', async (t) => {
  const c = computer(t)
  for (const id of ['901', '902', '903']) c.agent(id)
  c.signIn('B')
  for (const a of c.agents) a.started()
  await c.run(9_000)
  nodeFs.writeFileSync(c.accountFile, '{}')
  await c.run(4 * MIN)
  assert.equal(c.posts.length, 0)
  c.signIn('B')
  await c.run(3 * MIN)
  assert.equal(c.posts.length, 1)
})

test('the only agent of a computer has nobody to wait for: its owner is told at the first look', async (t) => {
  const c = computer(t)
  const only = c.agent('901')
  nodeFs.writeFileSync(join(c.home, '.bgos-agent', 'credentials-901.json'), '{}')
  c.signIn('B')
  only.started()
  assert.equal(await only.tick(), 'posted')
  nodeFs.writeFileSync(join(c.home, '.bgos-agent', 'credentials-902.json'), '{}')
  c.signIn('C')
  only.freed()
  assert.equal(await only.tick(), 'gathering')
})

test('one agent started again, and was then answered by the watcher too: one note, also while "told" cannot be written down', async (t) => {
  for (const heldMs of [0, 2 * MIN]) {
    const c = computer(t)
    const until = c.clock.now + heldMs
    const fs = locked('writeFileSync', (path) => path.endsWith('.told') && c.clock.now < until)
    c.signIn('B')
    for (const id of ['901', '902']) {
      const a = c.agent(id, { fs })
      a.started()
      a.freed()
    }
    await c.run(5 * MIN)
    assert.equal(c.posts.length, 1)
  }
})

test('"told" cannot be written down until the login has changed again: the next change has its note, and the last one no second', async (t) => {
  const c = computer(t)
  let held = true
  const a = c.agent('901', { fs: locked('writeFileSync', (path) => path.endsWith('.told') && held) })
  c.signIn('B')
  a.started()
  await c.run(MIN)
  assert.equal(c.posts.length, 1)
  c.signIn('C')
  a.freed()
  await c.run(9_000)
  held = false
  await c.run(3 * MIN)
  assert.equal(c.posts.length, 2)
})

test('a file server that refuses to touch a file and keeps a time of its own: one note all the same', async (t) => {
  for (const off of [0, -2 * HOUR, 2 * HOUR]) {
    const c = computer(t)
    const fs = {
      ...nodeFs,
      utimesSync: () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) },
      statSync: (path: string) => ({ mtimeMs: nodeFs.statSync(path).mtimeMs + off }),
    }
    c.signIn('B')
    for (const id of ['901', '902', '903']) c.agent(id, { fs }).started()
    await c.run(5 * MIN)
    assert.equal(c.posts.length, 1, `${off / HOUR} hours off`)
  }
})

test('the file with another agent\'s name cannot be read: the note goes without the names', async (t) => {
  const c = computer(t)
  const fs = locked('readFileSync', (path) => path.includes('.back.'))
  c.signIn('B')
  for (const [id, name] of [['901', 'Agent-A'], ['902', 'Milo']] as const) c.agent(id, { name, fs }).started()
  await c.run(MIN)
  assert.equal(c.posts.length, 1)
  assert.match(c.posts[0]!.text, /^Your agents are back/)
})

test('two daemons of one agent, an old one that still runs beside the new: one note, and the agent is named once', async (t) => {
  const c = computer(t)
  c.signIn('B')
  for (const [id, name] of [['901', 'Agent-A'], ['901', 'Agent-A'], ['902', 'Milo']] as const) c.agent(id, { name }).freed()
  await c.run(3 * MIN)
  assert.equal(c.posts.length, 1)
  assert.match(c.posts[0]!.text, /^Your agents Agent-A and Milo are back/)
})

test('the daemon that claimed it is gone before it could post, or while it wrote the claim: another tells the owner', async (t) => {
  for (const cut of [false, true]) {
    const c = computer(t)
    const gone = c.agent('901')
    const left = c.agent('902')
    c.signIn('B')
    gone.started()
    left.started()
    await gone.tick()
    const claim = c.sharedFiles()
    assert.equal(claim.length, 1)
    if (cut) nodeFs.writeFileSync(claim[0]!, '')
    await c.run(ACCOUNT_NOTICE_RETRY_MS - 2 * ACCOUNT_NOTICE_POLL_MS, [left])
    assert.equal(c.posts.length, 0, 'it may still be at it')
    await c.run(3 * MIN, [left])
    assert.deepEqual(c.posts.map((p) => p.id), ['902'])
    // It starts again on the same change.
    await c.run(3 * MIN, [c.again(gone), left])
    assert.equal(c.posts.length, 1)
  }
})

test('the clock is set back after a claim whose daemon is gone: another tells the owner all the same', async (t) => {
  const c = computer(t)
  const gone = c.agent('901')
  const left = c.agent('902')
  c.signIn('B')
  gone.started()
  await gone.tick()
  c.clock.now -= 2 * HOUR
  left.started()
  await c.run(3 * MIN, [left])
  assert.deepEqual(c.posts.map((p) => p.id), ['902'])
})

test('the computer slept between the claim and the note: one note all the same', async (t) => {
  for (const [order, sleptMs] of [[[0, 1], 10 * MIN], [[1, 0], 10 * MIN], [[0, 1], 9 * HOUR]] as const) {
    const c = computer(t)
    const both = [c.agent('901'), c.agent('902')]
    c.signIn('B')
    for (const a of both) a.started()
    await c.run(2 * ACCOUNT_NOTICE_POLL_MS)
    c.clock.now += sleptMs
    await c.run(3 * MIN, order.map((i) => both[i]!))
    assert.equal(c.posts.length, 1)
  }
})

test('the note says agents when more than one is back, by name where every name is known', async (t) => {
  const say = async (names: Array<string | undefined>, running = false) => {
    const c = computer(t)
    c.signIn('B')
    names.map((name, i) => c.agent(String(901 + i), { name })).forEach((a) => (running ? a.freed() : a.started()))
    await c.run(3 * MIN)
    assert.equal(c.posts.length, 1)
    return c.posts[0]!.text
  }
  assert.equal(await say(['Agent-A']), ACCOUNT_NOTICE_TEXT, 'one agent: the words as they were')
  assert.equal(await say(['Agent-A'], true), RUNNING_ACCOUNT_NOTICE_TEXT)
  assert.match(await say(['Agent-A', 'Milo']), /^Your agents Agent-A and Milo are back on the new Claude login on this computer, with their chats\. /)
  assert.match(await say(['Agent-A', 'Milo', 'Zed'], true), /^Your agents Agent-A, Milo and Zed are back on /)
  assert.match(await say(['Agent-A', undefined]), /^Your agents are back on /, 'one name is not known')
  assert.match(await say(['Agent-A', 'someone@example.test']), /^Your agents are back on /, 'a name that could be a login is not said')
  assert.match(await say(['Agent-A', 'Milo', 'Zed', 'Kit', 'Noor', 'Remy', 'Lux']), /^7 of your agents are back on /)
  assert.match(await say(['Agent-A'.padEnd(70, 'a'), 'Milo'.padEnd(70, 'o')]), /^2 of your agents are back on /, 'names too long for a line')
  for (const text of [await say(['Agent-A', 'Milo']), await say([undefined, undefined], true)]) {
    assert.doesNotMatch(text, /@|\n|[\u2013\u2014]| - |started again/)
    assert.ok(text.length < 400)
  }
})

test('an agent that came back before the login changed again, and whose daemon started again since, is not one of the agents back on the login of now', async (t) => {
  for (const [others, words] of [[['Agent-A'], null], [['Agent-A', 'Kit'], /^Your agents Agent-A and Kit are back on /]] as const) {
    for (const holds of ['Milo', 'Agent-A']) {
      const c = computer(t)
      const milo = c.agent('901', { name: 'Milo' })
      c.signIn('B')
      milo.started()
      await c.run(9_000)
      c.signIn('C')
      await c.run(9_000)
      const restarted = c.again(milo)
      const back = others.map((name, i) => c.agent(String(902 + i), { name }))
      for (const a of back) a.freed()
      await (holds === 'Milo' ? restarted : back[0]!).tick()
      await c.run(3 * MIN)
      assert.equal(c.posts.length, 1)
      assert.equal(c.posts[0]!.id, holds === 'Milo' ? '901' : '902')
      if (words) assert.match(c.posts[0]!.text, words, `${holds} tells it`)
      else assert.equal(c.posts[0]!.text, RUNNING_ACCOUNT_NOTICE_TEXT, `${holds} tells it, about one agent that did not start again`)
    }
  }
})

test('an agent back on the login before and on the login of now is named: its last return counts, also when that comes later', async (t) => {
  for (const [first, then] of [['freed', 'started'], ['started', 'freed']] as const) {
    for (const laterMs of [0, 9_000]) {
      const c = computer(t)
      const milo = c.agent('901', { name: 'Milo' })
      c.signIn('B')
      milo[first]()
      await c.run(9_000)
      c.signIn('C')
      await c.run(9_000)
      const agentA = c.agent('902', { name: 'Agent-A' })
      agentA.freed()
      await agentA.tick()
      const restarted = c.again(milo)
      if (laterMs) await c.run(laterMs)
      restarted[then]()
      await c.run(3 * MIN)
      assert.deepEqual(c.posts.map((p) => p.text.split(' are back')[0]), ['Your agents Agent-A and Milo'], `${first}, then ${then} after ${laterMs} ms`)
    }
  }
})

test('Claude Code reads the profile again right after the agents are back: the owner still gets the note, with the names when it was read later than the first look', async (t) => {
  for (const looked of [false, true]) {
    const c = computer(t)
    const agents = [c.agent('901', { name: 'Agent-A' }), c.agent('902', { name: 'Milo' })]
    c.signIn('B')
    for (const a of agents) a.started()
    if (looked) await c.run(9_000)
    c.clock.now += 5_000
    c.signIn('B')
    await c.run(3 * MIN)
    assert.equal(c.posts.length, 1)
    if (looked) assert.match(c.posts[0]!.text, /^Your agents Agent-A and Milo are back/)
  }
})

test('no account id, email or token is in the text, a log or a shared file', async (t) => {
  const c = computer(t)
  const agents = [c.agent('901', { name: 'Agent-A' }), c.agent('902', { name: 'Milo', post: async () => false }), c.agent('903', { name: 'someone@example.test' })]
  for (const login of ['B', 'C'] as const) {
    c.signIn(login)
    for (const a of agents) a.started()
    await c.run(5 * MIN)
  }
  const files = c.sharedFiles()
  assert.ok(files.length > 0)
  const all = [...c.posts.map((p) => p.text), ...agents.flatMap((a) => a.logs), ...files, ...files.map((f) => nodeFs.readFileSync(f, 'utf8'))].join('\n')
  for (const login of Object.values(LOGINS)) {
    const named = [loginToken(login.emailAddress)!, loginTokenOf(JSON.stringify({ oauthAccount: login }))!]
    for (const secret of [...Object.values(login), ...named, ...named.map((n) => n.slice('login:'.length))]) assert.ok(!all.includes(secret), 'an account was written down')
  }
  assert.ok(!all.includes('owner-1'), 'nor the owner of the agents')
  assert.doesNotMatch(all, /@|(?:login|seat|account):[0-9a-f]{8}/)
})

test('the check values of two claims for one login have nothing in common: they match no other file', async (t) => {
  const c = computer(t)
  const a = c.agent('901')
  for (const login of ['B', 'C', 'B'] as const) {
    c.signIn(login)
    a.freed()
    await c.run(2 * MIN)
  }
  const claims = c.sharedFiles().filter((f) => f.endsWith('.json')).map((f) => JSON.parse(nodeFs.readFileSync(f, 'utf8')))
  assert.equal(claims.length, 3)
  for (const part of ['mark', 'salt']) assert.equal(new Set(claims.map((claim) => claim[part])).size, 3, part)
})

test('a second login change gives a second note, also when it goes back to the first login', async (t) => {
  const c = computer(t)
  const agents = [c.agent('901'), c.agent('902')]
  let told = 0
  for (const login of ['B', 'C', 'A', 'B'] as const) {
    c.clock.now += 2 * HOUR
    c.signIn(login)
    for (const a of agents) a.freed()
    await c.run(5 * MIN)
    assert.equal(c.posts.length, ++told, login)
  }
})

test('a daemon started again on the same change says nothing, whether it told the owner or stayed quiet', async (t) => {
  const c = computer(t)
  const agents = [c.agent('901'), c.agent('902'), c.agent('903')]
  c.signIn('B')
  for (const a of agents) a.started()
  await c.run(3 * MIN)
  const restarted = agents.map(c.again)
  await c.run(3 * MIN)
  assert.equal(c.posts.length, 1)
  for (const a of restarted) assert.deepEqual([...new Set(a.reasons)], ['duplicate'])
  // Its own mark is lost too: the shared folder still knows.
  nodeFs.rmSync(join(agents[0]!.dir, ACCOUNT_NOTICE_POSTED_FILE_NAME))
  const bare = c.again(restarted[0]!)
  await c.run(3 * MIN)
  assert.equal(c.posts.length, 1)
  assert.ok(bare.reasons.includes('told_for_computer'))
})

test('another computer, and another owner on the same computer, get a note of their own', async (t) => {
  const [here, there] = [computer(t), computer(t)]
  for (const c of [here, there]) c.signIn('B')
  const mine = [here.agent('901'), here.agent('902'), here.agent('903', { userId: 'owner-2' }), here.agent('904', { userId: 'owner-2' })]
  const theirs = [there.agent('905'), there.agent('906')]
  for (const a of [...mine, ...theirs]) a.started()
  await here.run(3 * MIN)
  await there.run(3 * MIN)
  assert.equal(here.posts.length, 2)
  assert.deepEqual(here.posts.map((p) => (Number(p.id) < 903 ? 'owner-1' : 'owner-2')).sort(), ['owner-1', 'owner-2'])
  assert.equal(there.posts.length, 1)
})

test('agents with a Claude folder of their own have a login of their own: one note for each folder', async (t) => {
  const c = computer(t)
  const own = join(c.home, 'own.claude.json')
  const agents = [c.agent('901'), c.agent('902'), c.agent('903', { accountFile: own }), c.agent('904', { accountFile: own })]
  c.signIn('B')
  nodeFs.copyFileSync(c.accountFile, own)
  for (const a of agents) a.started()
  await c.run(3 * MIN)
  assert.deepEqual(c.posts.map((p) => (Number(p.id) < 903 ? 'shared' : 'own')).sort(), ['own', 'shared'])
  // Windows takes one folder in any case, so another spelling is the same folder there.
  const spelt = computer(t)
  for (const a of [spelt.agent('901'), spelt.agent('902', { accountFile: process.platform === 'win32' ? spelt.accountFile.toUpperCase() : spelt.accountFile })]) a.started()
  await spelt.run(3 * MIN)
  assert.equal(spelt.posts.length, 1)
})

test('an agent the owner put on a saved account in the app has a note of its own, and takes none from the others', async (t) => {
  for (const savedFirst of [true, false]) {
    const c = computer(t)
    const saved = c.agent('901', { saved: { label: 'Studio' } })
    const others = [c.agent('902'), c.agent('903')]
    c.signIn('B')
    if (savedFirst) saved.started()
    for (const a of others) a.started()
    await c.run(MIN)
    if (!savedFirst) saved.started()
    await c.run(9_000)
    assert.equal(c.posts.length, 2, 'both within the minute the first one takes')
    assert.match(c.posts.find((p) => p.id === '901')!.text, /saved Claude account "Studio"/)
    assert.match(c.posts.find((p) => p.id !== '901')!.text, /^Your agents are back on the new Claude login/)
  }
})

test('the claim cannot be made: the owner is told by each agent as before, never by none', async (t) => {
  const c = computer(t)
  const agents = [c.agent('901'), c.agent('902')]
  nodeFs.writeFileSync(c.shared, 'a file where the folder should be')
  c.signIn('B')
  for (const a of agents) a.started()
  await c.run(3 * MIN)
  assert.equal(c.posts.length, 2)
  for (const a of agents) assert.ok(a.logs.some((l) => /could not be claimed/.test(l)))
})

test('the login cannot be read: it is asked again, and after a while the agent tells the owner itself', async (t) => {
  const c = computer(t)
  const agents = [c.agent('901'), c.agent('902')]
  c.signIn('B')
  const whole = nodeFs.readFileSync(c.accountFile, 'utf8')
  nodeFs.writeFileSync(c.accountFile, whole.slice(0, 30))
  for (const a of agents) a.started()
  await c.run(30_000)
  assert.equal(c.posts.length, 0)
  nodeFs.writeFileSync(c.accountFile, whole)
  await c.run(3 * MIN)
  assert.equal(c.posts.length, 1, 'half written for a moment: still one note')
  const never = computer(t)
  never.agent('901').started()
  nodeFs.rmSync(never.accountFile)
  await never.run(3 * MIN)
  assert.equal(never.posts.length, 1)
})

test('claims of long ago are cleared away, never the last one', async (t) => {
  const c = computer(t)
  const a = c.agent('901')
  for (const login of ['B', 'C', 'B', 'C'] as const) {
    c.clock.now += 48 * HOUR
    c.signIn(login)
    a.freed()
    await c.run(2 * MIN)
  }
  assert.equal(c.posts.length, 4)
  assert.ok(c.sharedFiles().length <= 2, `${c.sharedFiles().length} files left`)
  c.agent('902').freed()
  await c.run(2 * MIN)
  assert.equal(c.posts.length, 4, 'the last one still says that the owner was told')
})

test('server.ts gives the notice this computer, the owner, the account file and the agent\'s own name', () => {
  const server = nodeFs.readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const at = server.indexOf('createAccountNoticeIntake({')
  const block = server.slice(at, server.indexOf('ACCOUNT_NOTICE_POLL_MS', at))
  const given = /computer: \{([\s\S]*?)\n\s*\},\n/.exec(block)?.[1] ?? ''
  assert.match(given, /home: homedir\(\)/)
  assert.match(given, /server: API_BASE/)
  assert.match(given, /userId: USER_ID/)
  assert.match(given, /accountFile: claudeAccountFile\(\{ env: process\.env, home: homedir\(\), configDir: CLAUDE_CONFIG_DIR \}\)/)
  assert.match(given, /assistantId: String\(ASSISTANT_ID\)/)
  assert.match(given, /agentName: \(\) => identityToldName/)
})
