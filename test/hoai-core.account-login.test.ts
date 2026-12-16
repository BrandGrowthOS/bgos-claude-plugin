/**
 * An agent keeps its conversation unless its login really changed (ACCTLOOP2, the review of ACCTLOOP1).
 *
 * The launcher may start a new session only when the login differs from the account the session
 * belongs to. Here that is judged on real files: a scratch home, the real launcher, the real account
 * move code (lib/helper-account-launch.mjs reading a registry on disk) and transcripts with the
 * session-owner line Claude Code writes. Only claude is a stand-in, and no real login is read.
 *
 * Run: npx tsx --test test/hoai-core.account-login.test.ts
 */
import { EventEmitter } from 'node:events'
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test as nodeTest, type TestContext } from 'node:test'
import assert from 'node:assert/strict'

import { EXIT_SUPERVISED_GATE, EXIT_SUPERVISED_STARTUP_EXIT, sessionTranscriptPath, superviseClaude } from '../bin/hoai-core.mjs'
import { scratchDir } from './helpers/scratch-dirs'

const OLD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const IDS = ['b', 'c', 'd', 'e', 'f'].map((c) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`)
const name = (id: string) => (id === OLD ? 'old' : `new${IDS.indexOf(id) + 1}`)
const BELONGS = 'This session belongs to another account, so nothing was sent. Send a message to choose which account to use.'
const FINISH = 'Restart Claude Code to finish signing in.'
const PROFILE = '12345678-1234-4234-8234-123456789012'
const HOUR = 3_600_000

const test = (what: string, fn: (t: TestContext) => Promise<void>) => nodeTest(what, { timeout: 30_000 }, fn)
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
/** Long enough for many looks at the transcript. */
const looks = () => wait(120)
async function until(check: () => boolean, what: string, detail: () => unknown = () => ''): Promise<void> {
  const deadline = Date.now() + 4_000
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}: ${JSON.stringify(detail())}`)
    await wait(3)
  }
}

class Child extends EventEmitter {
  constructor(readonly args: string[], readonly dir: string | null) {
    super()
  }
  kill() {
    setTimeout(() => this.emit('exit', null, 'SIGTERM'), 1)
    return true
  }
}

/** `run`: --keep-alive (one launcher that relaunches), the service (a launcher that ends with its claude,
 *  started again by run.sh) or a person at the terminal. */
function rig(t: TestContext, { owner = 'A' as string | null, organization = 'o' as string | null, env = {} as Record<string, string>, run = 'keep-alive' as 'keep-alive' | 'service' | 'person', identity = false } = {}) {
  const home = realpathSync(scratchDir('hoai-login-'))
  const cwd = join(home, 'work')
  const state = join(home, '.bgos-agent', '41')
  const put = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  const json = (file: string) => (existsSync(join(state, file)) ? JSON.parse(readFileSync(join(state, file), 'utf8')) : null)
  const login = (who: string, dir = home, org = 'o') => put(join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: who, organizationUuid: org } }))
  const clock = { ahead: 0 }
  const now = () => Date.now() + clock.ahead
  const line = (id: string, dir: string | null, entry: Record<string, unknown>) => {
    const path = sessionTranscriptPath(home, cwd, id, dir ?? undefined)
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, `${JSON.stringify(entry)}\n`)
  }
  const said = (id: string, dir: string | null, over: Record<string, unknown>, message: Record<string, unknown>) =>
    line(id, dir, { type: 'assistant', timestamp: new Date(now() + 2).toISOString(), ...over, message })
  /** Claude Code's own record of whose conversation it is, the first line it writes. */
  const owned = (id: string, who: string, dir: string | null = null) =>
    line(id, dir, { type: 'session-owner', accountUuid: who, organizationUuid: organization, sessionId: id })

  put(join(cwd, '.bgos-agent-id'), '41')
  put(join(state, 'session-id'), OLD)
  if (identity) put(join(state, 'identity.md'), 'You are Fixture, an agent.\n')
  login('A')
  if (owner) owned(OLD, owner)
  line(OLD, null, { type: 'assistant', timestamp: '2026-12-01T00:00:00Z', message: { model: 'claude-opus-5-5', content: 'months of work' } })

  const spawns: Child[] = []
  const prints: string[] = []
  const ids = [...IDS]
  const stop = new AbortController()
  t.after(() => stop.abort())
  const ends: number[] = []
  const start = () =>
    void superviseClaude(['--dangerously-load-development-channels', 'server:bgos'], {
      platform: 'linux',
      home,
      cwd,
      scriptDir: join(home, 'bin'),
      env: { BGOS_ASSISTANT_ID: '41', ...(run === 'service' ? { HOAI_SUPERVISED: '1', HOAI_SUPERVISED_ASSISTANT_ID: '41' } : {}), ...env },
      // The service does not start without one; nothing here runs it.
      hasExpect: run === 'service',
      probeIdentityFlag: () => (identity ? 'supported' : null),
      pidAlive: () => false,
      pidProcess: () => null,
      listProcesses: () => [],
      fetchImpl: async () => {
        throw new Error('offline')
      },
      print: (l: string) => prints.push(l),
      writeErr: () => {},
      spawnImpl: (file: string, args: string[], o: any) => {
        // Under expect the claude line is in the script: `spawn claude {--flag} {value}`.
        const line = file === 'expect' ? /^spawn claude (.*)$/m.exec(args[1]!)![1]! : null
        const child = new Child(line ? [...line.matchAll(/\{([^}]*)\}/g)].map((m) => m[1]!) : args, o.env.CLAUDE_CONFIG_DIR ?? null)
        spawns.push(child)
        return child
      },
      generateId: () => ids.shift()!,
      pollMs: 5,
      keepAlive: run === 'keep-alive',
      sleep: async () => {},
      now,
      signal: stop.signal,
    } as any).then((code: number) => ends.push(code))
  const shape = () => spawns.map((c) => `${c.args.includes('--resume') ? 'resume' : 'create'} ${name(c.args.at(-1)!)}${c.dir ? ' on B' : ''}`)
  return {
    home,
    put,
    login,
    owned,
    clock,
    spawns,
    start,
    shape,
    refuse: (id: string, words = BELONGS, dir: string | null = null) =>
      said(id, dir, { isApiErrorMessage: true, error: 'invalid_request' }, { model: '<synthetic>', content: [{ type: 'text', text: words }] }),
    answer: (id: string, dir: string | null = null) => said(id, dir, {}, { model: 'claude-opus-5-5', content: 'ok' }),
    /** The claude running now goes by itself, at once. */
    dies: (code = 1) => void spawns.at(-1)!.emit('exit', code, null),
    /** The same while it was starting, with the words it had on screen (the gate block named no screen). */
    diesSaying: (words: string) => {
      put(join(state, 'launch-status'), `2026-12-15 20:00:00 outcome=exited-during-startup answered=[] rc=1 screen="${words}"\n`)
      spawns.at(-1)!.emit('exit', EXIT_SUPERVISED_STARTUP_EXIT, null)
    },
    /** Which launches carried the agent's identity. */
    identities: () => spawns.map((c) => c.args.includes('--append-system-prompt-file')),
    noticeKey: () => json('account-notice.json')?.key ?? null,
    /** The refusal as a start up screen: the gate block names it in launch-status and ends that claude. */
    screen: (words = BELONGS) => {
      const why = words === FINISH ? 'unfinished' : 'account'
      put(join(state, 'launch-status'), `2026-12-15 20:00:00 outcome=gate-held:${why} why=gate-refused:${why} answered=[] screen="${words}" tries=3\n`)
      spawns.at(-1)!.emit('exit', EXIT_SUPERVISED_GATE, null)
    },
    /** The exit codes of the launchers that ended. */
    ends,
    ended: (n: number, what: string) => until(() => ends.length === n, what, () => ({ shape: shape(), prints: prints.slice(-5) })),
    launched: (n: number, what: string) => until(() => spawns.length === n, what, () => ({ shape: shape(), prints: prints.slice(-5) })),
    pin: () => name(readFileSync(join(state, 'session-id'), 'utf8').trim()),
    record: () => json('account-switch.json'),
    notice: () => json('account-notice.json')?.outcome ?? null,
    status: () => readFileSync(join(state, 'launch-status'), 'utf8'),
  }
}

/** The same agent, with HOAI's registry on disk: a saved login B, and this agent's target in it. */
function moving(t: TestContext, options: Parameters<typeof rig>[1] = {}) {
  const r = rig(t, options)
  const root = join(r.home, '.bgos-agent', 'helper-accounts')
  const B = join(root, PROFILE)
  const backendUrl = 'http://127.0.0.1:1'
  r.put(join(r.home, '.bgos-agent', 'watcher', 'credentials.json'), JSON.stringify({ machineId: 'machine-12345', pairingId: 23, backendUrl }))
  r.put(join(r.home, '.bgos-agent', 'credentials-41.json'), JSON.stringify({ assistantId: 41, userId: 'owner', pairingId: 13, backendUrl }))
  mkdirSync(B, { recursive: true })
  r.login('B', B)
  const target = (value: Record<string, unknown>) =>
    r.put(
      join(root, 'registry.json'),
      JSON.stringify({
        version: 1, machineId: 'machine-12345', pairingId: 23, backendUrl, ownerUserId: 'owner',
        accounts: [{ id: PROFILE, label: 'Fixture B' }],
        targets: { 41: { assistantId: 41, pairingId: 13, ...value } },
      }),
    )
  return { r, B, target }
}

// -- Finding 1: HOAI's own account move ----------------------------------------------------------------

test('a HOAI account move that ends as failed: the agent goes back to its own login with the SAME conversation, and nothing moves while the move is open', async (t) => {
  const { r, B, target } = moving(t)
  target({ choice: PROFILE, transition: { desired: PROFILE, previous: null, pin: OLD } })
  r.start()
  await r.launched(1, 'the start on login B')
  assert.deepEqual(r.shape(), ['resume old on B'])
  r.refuse(OLD, BELONGS, B)
  await looks()
  assert.deepEqual(r.shape(), ['resume old on B'], 'the open move in the registry on disk is waited for')
  // lib/helper-accounts.mjs finish(), done('failed'): the previous login is the next start's again.
  target({ choice: null })
  await r.launched(2, 'the start on its own login')
  assert.deepEqual(r.shape(), ['resume old on B', 'resume old'])
  assert.equal(r.pin(), 'old')
  assert.equal(r.notice(), null, 'nothing was replaced, so the owner is told of no new session')
  r.answer(OLD)
  await looks()
  assert.equal(r.spawns.length, 2)
})

test('a failed move whose own login is refused as well: one new session, recorded on the login it really runs on, and then the stop', async (t) => {
  const { r, B, target } = moving(t)
  target({ choice: PROFILE, transition: { desired: PROFILE, previous: null, pin: OLD } })
  r.start()
  await r.launched(1, 'the start on login B')
  r.refuse(OLD, BELONGS, B)
  r.login('C')
  target({ choice: null })
  await r.launched(2, 'the start on its own login')
  r.refuse(OLD)
  await r.launched(3, 'the one new session')
  assert.deepEqual(r.shape(), ['resume old on B', 'resume old', 'create new1'])
  r.refuse(IDS[0]!)
  await until(() => r.notice() === 'fresh_refused', 'the stop')
  r.clock.ahead += 2 * HOUR
  await looks()
  assert.equal(r.spawns.length, 3, 'never a third session')
})

// -- Finding 2: only a login that differs costs the conversation ---------------------------------------

test('"Restart Claude Code to finish signing in." with the login unchanged: the same session is restarted once, then the agent stops, and no new session is ever started', async (t) => {
  const r = rig(t)
  r.start()
  await r.launched(1, 'the first launch')
  r.refuse(OLD, FINISH)
  await r.launched(2, 'the restart Claude asked for')
  assert.deepEqual(r.shape(), ['resume old', 'resume old'])
  assert.equal(r.notice(), null)
  r.refuse(OLD, FINISH)
  await until(() => r.notice() === 'restart_refused', 'the stop', r.shape)
  assert.match(r.status(), / outcome=account-refused /)
  r.clock.ahead += 2 * HOUR
  r.refuse(OLD, FINISH)
  await looks()
  assert.deepEqual(r.shape(), ['resume old', 'resume old'])
  assert.equal(r.pin(), 'old')
})

test('"Restart Claude Code ..." with a login nobody can read: still no new session', async (t) => {
  const r = rig(t, { owner: null })
  r.put(join(r.home, '.claude.json'), '{}')
  r.start()
  await r.launched(1, 'the first launch')
  r.refuse(OLD, FINISH)
  await r.launched(2, 'the restart')
  r.refuse(OLD, FINISH)
  await until(() => r.notice() === 'restart_refused', 'the stop', r.shape)
  assert.deepEqual(r.shape(), ['resume old', 'resume old'])
})

test('"Restart Claude Code ..." again and again in a session that answers in between: at most one restart an hour, always the same session', async (t) => {
  const r = rig(t)
  r.start()
  await r.launched(1, 'the first launch')
  r.refuse(OLD, FINISH)
  await r.launched(2, 'the first restart')
  r.answer(OLD)
  await looks()
  r.refuse(OLD, FINISH)
  await looks()
  assert.equal(r.spawns.length, 2, 'a second one inside the hour is not restarted')
  r.answer(OLD)
  await looks()
  r.clock.ahead += HOUR
  r.refuse(OLD, FINISH)
  await r.launched(3, 'the restart an hour later')
  assert.deepEqual(r.shape(), ['resume old', 'resume old', 'resume old'])
})

test('"Restart Claude Code ..." after a real switch: the restart and then the stop, never a new session; only the words that name another account start one', async (t) => {
  const r = rig(t)
  r.start()
  await r.launched(1, 'the first launch')
  r.login('B')
  r.refuse(OLD, FINISH)
  await r.launched(2, 'the restart')
  r.refuse(OLD, FINISH)
  await until(() => r.notice() === 'restart_refused', 'the stop', r.shape)
  r.clock.ahead += 2 * HOUR
  r.refuse(OLD, FINISH)
  await looks()
  assert.deepEqual(r.shape(), ['resume old', 'resume old'])
  assert.equal(r.pin(), 'old')
  r.refuse(OLD, BELONGS)
  r.clock.ahead += 61_000
  await r.launched(3, 'the new session')
  assert.equal(r.shape()[2], 'create new1')
})

test('"Restart Claude Code ..." again ten minutes after a restart that helped, the login changed in between: restarted again at once, never replaced', async (t) => {
  const r = rig(t)
  r.start()
  await r.launched(1, 'the first launch')
  r.refuse(OLD, FINISH)
  await r.launched(2, 'the first restart')
  r.answer(OLD)
  await looks()
  r.clock.ahead += 10 * 60_000
  r.login('B')
  r.refuse(OLD, FINISH)
  await r.launched(3, 'the restart for the new login')
  assert.deepEqual(r.shape(), ['resume old', 'resume old', 'resume old'])
  r.refuse(OLD, FINISH)
  await until(() => r.notice() === 'restart_refused', 'the stop', r.shape)
  assert.equal(r.spawns.length, 3)
})

test('the same account, but the transcript names no organization: restarted once, then stopped, the conversation kept', async (t) => {
  const r = rig(t, { organization: null })
  r.start()
  await r.launched(1, 'the first launch')
  r.refuse(OLD)
  await r.launched(2, 'the restart')
  r.refuse(OLD)
  await until(() => r.notice() === 'restart_refused', 'the stop', r.shape)
  assert.deepEqual(r.shape(), ['resume old', 'resume old'])
})

// -- ACCTLOOP3: a claude that dies at once after a refusal proves nothing about the account --------------

for (const words of [FINISH, BELONGS]) {
  test(`the restart made for "${words.slice(0, 27)}..." dies at once, again and again: always the same session, then the stop, and the owner is told`, async (t) => {
    const r = rig(t)
    r.start()
    await r.launched(1, 'the first launch')
    r.refuse(OLD, words)
    for (const n of [2, 3, 4]) {
      await r.launched(n, `launch ${n}`)
      r.dies()
    }
    await r.ended(1, 'the stop')
    assert.deepEqual(r.ends, [EXIT_SUPERVISED_GATE])
    assert.deepEqual(r.shape(), ['resume old', 'resume old', 'resume old', 'resume old'])
    assert.equal(r.pin(), 'old')
    assert.equal(r.notice(), 'keeps_exiting')
    assert.match(r.status(), / outcome=gate-held:account why=gate-refused:account restarted=refused exits=3 /)
  })
}

test('the same under the service, where every launch is another launcher process, refused on the start up screen only', async (t) => {
  const r = rig(t, { run: 'service' })
  r.start()
  await r.launched(1, 'the first launch')
  r.screen()
  await r.launched(2, 'the one restart')
  r.dies()
  await r.ended(1, 'the first launcher')
  for (const n of [3, 4]) {
    r.start()
    await r.launched(n, `launch ${n}`)
    r.dies()
    await r.ended(n - 1, `launcher ${n - 1}`)
  }
  assert.deepEqual(r.shape(), ['resume old', 'resume old', 'resume old', 'resume old'])
  assert.deepEqual(r.ends, [1, 1, EXIT_SUPERVISED_GATE], 'held by the third')
  assert.equal(r.notice(), 'keeps_exiting')
  // A person starts it again: three tries of its own, not a hold on the first one.
  r.start()
  await r.launched(5, 'the restart by hand')
  r.dies()
  await r.ended(4, 'its launcher')
  assert.equal(r.ends[3], 1)
  assert.equal(r.shape()[4], 'resume old')
})

test('a refused session whose claude dies at once under the next launcher, which never restarted it: no new session', async (t) => {
  const r = rig(t, { run: 'person' })
  r.refuse(OLD)
  r.start()
  await r.launched(1, 'the launch')
  r.dies()
  await r.ended(1, 'the end')
  assert.deepEqual(r.shape(), ['resume old'])
  assert.deepEqual(r.ends, [1], 'a person at the terminal gets the exit as it is')
  assert.equal(r.notice(), null)
})

test('the start back on its own login, after a move refused on its start up screen, dies at once: no new session', async (t) => {
  const { r, target } = moving(t, { run: 'service' })
  target({ choice: PROFILE, transition: { desired: PROFILE, previous: null, pin: OLD } })
  r.start()
  await r.launched(1, 'the start on login B')
  target({ choice: null })
  r.screen()
  await r.launched(2, 'the start on its own login')
  r.dies()
  await r.ended(1, 'the launcher')
  assert.deepEqual(r.shape(), ['resume old on B', 'resume old'])
  assert.equal(r.pin(), 'old')
})

test('a new session started for a switch that dies at once under the next launcher is not replaced by another one', async (t) => {
  const r = rig(t, { run: 'service' })
  r.login('B')
  r.start()
  await r.launched(1, 'the first launch')
  r.screen()
  await r.launched(2, 'the new session')
  r.owned(IDS[0]!, 'B')
  r.dies()
  await r.ended(1, 'the first launcher')
  r.start()
  await r.launched(3, 'the next launcher')
  r.dies()
  await r.ended(2, 'the next launcher')
  assert.deepEqual(r.shape(), ['resume old', 'create new1', 'resume new1'])
})

test('once the session has answered again, a quick death is an ordinary crash: the one fresh retry, as ever', async (t) => {
  const r = rig(t)
  r.start()
  await r.launched(1, 'the first launch')
  r.refuse(OLD, FINISH)
  await r.launched(2, 'the restart')
  r.answer(OLD)
  await looks()
  r.dies()
  await r.launched(3, 'the fresh retry')
  assert.deepEqual(r.shape(), ['resume old', 'resume old', 'create new1'])
})

// -- ACCTLOOP4: one rule, "a refusal stands until the session answers again" -----------------------------

/** The claude running now goes by itself until hoai stops, `most` times at most, `ranMs` into each launch. */
async function diesUntilHeld(r: ReturnType<typeof rig>, { most = 8, ranMs = 0, service = false } = {}): Promise<number> {
  for (let n = 1; n <= most; n++) {
    const before = { launches: r.spawns.length, ends: r.ends.length }
    r.clock.ahead += ranMs
    r.dies()
    await until(() => r.spawns.length > before.launches || r.ends.length > before.ends, 'what follows the exit', r.shape)
    if (r.ends.at(-1) === EXIT_SUPERVISED_GATE) return n
    if (service) {
      r.start()
      await r.launched(before.launches + 1, 'the next launcher')
    }
  }
  return assert.fail(`still started again after ${most} exits: ${JSON.stringify(r.shape())}`)
}

for (const run of ['keep-alive', 'service'] as const) {
  test(`${run}: after a real switch the NEW session is the one that exits, before it wrote a transcript: the third exit is the stop`, async (t) => {
    const r = rig(t, { run })
    r.start()
    await r.launched(1, 'the first launch')
    r.login('B')
    r.refuse(OLD)
    await r.launched(2, 'the new session')
    assert.equal(await diesUntilHeld(r, { service: run === 'service' }), 3)
    assert.deepEqual(r.shape(), ['resume old', 'create new1', 'create new1', 'create new1'])
    assert.equal(r.notice(), 'fresh_exits', 'the owner hears of the new session and of the stop')
    assert.match(r.status(), / outcome=gate-held:account why=gate-refused:account fresh=refused exits=3 /)
  })

  test(`${run}: after a real switch the new session is refused too and then exits each time: the third exit is the stop, and the owner was told once`, async (t) => {
    const r = rig(t, { run })
    r.start()
    await r.launched(1, 'the first launch')
    r.login('B')
    r.refuse(OLD)
    await r.launched(2, 'the new session')
    r.owned(IDS[0]!, 'B')
    r.refuse(IDS[0]!)
    await until(() => r.notice() === 'fresh_refused', 'the stop inside the session', r.shape)
    const told = r.noticeKey()
    assert.equal(await diesUntilHeld(r, { service: run === 'service' }), 3)
    assert.deepEqual(r.shape(), ['resume old', 'create new1', 'resume new1', 'resume new1'])
    assert.equal(r.noticeKey(), told)
  })

  test(`${run}: a claude that runs 26 s and then exits, every time after a refusal, is counted like one that exits at once`, async (t) => {
    const r = rig(t, { run })
    r.start()
    await r.launched(1, 'the first launch')
    r.refuse(OLD, FINISH)
    await r.launched(2, 'the one restart')
    assert.equal(await diesUntilHeld(r, { ranMs: 26_000, service: run === 'service' }), 3)
    assert.deepEqual(r.shape(), ['resume old', 'resume old', 'resume old', 'resume old'])
    assert.equal(r.notice(), 'keeps_exiting')
  })

  test(`${run}: exits after a refusal never take the agent's identity`, async (t) => {
    const r = rig(t, { run, identity: true })
    r.start()
    await r.launched(1, 'the first launch')
    r.refuse(OLD, FINISH)
    await r.launched(2, 'the one restart')
    assert.equal(await diesUntilHeld(r, { service: run === 'service' }), 3)
    assert.deepEqual(r.identities(), [true, true, true, true])
    assert.equal(r.pin(), 'old')
  })
}

test('three exits far apart are no loop: a session that has had nothing to answer since its restart is not held for them', async (t) => {
  const r = rig(t)
  r.start()
  await r.launched(1, 'the first launch')
  r.refuse(OLD, FINISH)
  await r.launched(2, 'the one restart')
  for (const n of [3, 4, 5, 6]) {
    r.clock.ahead += HOUR
    r.dies()
    await r.launched(n, `launch ${n}`)
  }
  assert.deepEqual(r.ends, [])
  assert.equal(r.pin(), 'old')
})

test('a real switch in a conversation that quotes the words, claude exiting on the screen: the third exit leads to the one new session, not to a hold', async (t) => {
  const r = rig(t, { run: 'service' })
  r.login('B')
  r.start()
  await r.launched(1, 'the first launch')
  for (const n of [1, 2]) {
    r.diesSaying(BELONGS)
    await r.ended(n, `launcher ${n}`)
    r.start()
    await r.launched(n + 1, `launch ${n + 1}`)
  }
  r.diesSaying(BELONGS)
  await r.launched(4, 'the new session')
  assert.deepEqual(r.shape(), ['resume old', 'resume old', 'resume old', 'create new1'])
  assert.equal(r.notice(), 'fresh_started')
})

test('the same account in another organization, the transcript naming none: the organization the session answered in is remembered, so the switch is known', async (t) => {
  const r = rig(t, { organization: null })
  r.start()
  await r.launched(1, 'the first launch')
  r.answer(OLD)
  await looks()
  r.login('A', r.home, 'o2')
  r.refuse(OLD)
  await r.launched(2, 'the new session')
  assert.deepEqual(r.shape(), ['resume old', 'create new1'])
  // And back again: the old conversation is known by its organization now.
  r.answer(IDS[0]!)
  await looks()
  r.login('A')
  r.refuse(IDS[0]!)
  await r.launched(3, 'the old conversation')
  assert.equal(r.shape()[2], 'resume old')
})

test('a login that changed while claude ran is not what its answer is remembered by', async (t) => {
  const r = rig(t, { organization: null })
  r.start()
  await r.launched(1, 'the first launch')
  r.login('A', r.home, 'o2')
  r.answer(OLD)
  await looks()
  assert.equal(r.record(), null)
})

test('a stop, fixed by the owner, and refused again half an hour after it answered: the owner is told again, also when the launcher never saw the answer', async (t) => {
  const r = rig(t, { run: 'service' })
  r.start()
  await r.launched(1, 'the first launch')
  r.refuse(OLD, FINISH)
  await r.launched(2, 'the one restart')
  r.refuse(OLD, FINISH)
  await until(() => r.notice() === 'restart_refused', 'the first stop', r.shape)
  const first = r.noticeKey()
  r.refuse(OLD, FINISH)
  r.clock.ahead += 61_000
  await looks()
  assert.equal(r.noticeKey(), first, 'while it stands it is one stop')
  r.dies()
  await r.ended(1, 'the launcher')
  // The owner opens the session by hand, signs in, and it answers.
  r.clock.ahead += 60_000
  r.answer(OLD)
  r.clock.ahead += 28 * 60_000
  r.start()
  await r.launched(3, 'the service again')
  r.refuse(OLD, FINISH)
  await until(() => r.noticeKey() !== first, 'the second notice', () => ({ shape: r.shape(), status: r.status() }))
  assert.equal(r.notice(), 'restart_refused')
})

test('the same inside one launch: stopped, it answers, refused again half an hour later; the owner is told of both stops, and of each once', async (t) => {
  const r = rig(t)
  r.start()
  await r.launched(1, 'the first launch')
  r.refuse(OLD, FINISH)
  await r.launched(2, 'the one restart')
  r.refuse(OLD, FINISH)
  await until(() => r.notice() === 'restart_refused', 'the first stop', r.shape)
  const first = r.noticeKey()
  r.answer(OLD)
  await looks()
  r.clock.ahead += 30 * 60_000
  r.refuse(OLD, FINISH)
  await until(() => r.noticeKey() !== first, 'the second notice', r.status)
  const second = r.noticeKey()
  r.clock.ahead += 61_000
  r.refuse(OLD, FINISH)
  await looks()
  assert.equal(r.noticeKey(), second)
  assert.deepEqual(r.shape(), ['resume old', 'resume old'])
})

test('the one restart helped and the session answered, but its screen was taken for the refusal: started again, not stopped, and only a third time within the hour is the stop', async (t) => {
  const r = rig(t, { run: 'service' })
  r.start()
  await r.launched(1, 'the first launch')
  r.refuse(OLD)
  for (const n of [2, 3]) {
    await r.launched(n, `launch ${n}`)
    r.answer(OLD)
    await wait(10)
    r.screen()
  }
  await r.launched(4, 'launch 4')
  assert.equal(r.notice(), null)
  r.answer(OLD)
  await wait(10)
  r.screen()
  await r.ended(1, 'the stop')
  assert.deepEqual(r.shape(), ['resume old', 'resume old', 'resume old', 'resume old'])
  assert.equal(r.pin(), 'old')
})

test('the account screen named over a session that answered in that very launch is an old line painted again: the same session, whatever the login is', async (t) => {
  const r = rig(t, { run: 'service' })
  r.login('B')
  r.start()
  await r.launched(1, 'the first launch')
  r.answer(OLD)
  await wait(10)
  r.screen()
  await r.launched(2, 'the restart')
  assert.deepEqual(r.shape(), ['resume old', 'resume old'])
  assert.equal(r.pin(), 'old')
})

test('a refusal that is the last word of the conversation may be what claude painted again: with no login to compare it costs no conversation', async (t) => {
  const r = rig(t, { run: 'service' })
  r.put(join(r.home, '.claude.json'), '{}')
  r.refuse(OLD)
  await wait(10)
  r.start()
  await r.launched(1, 'the first launch')
  r.screen()
  await r.launched(2, 'the restart')
  r.screen()
  await r.ended(1, 'the hold')
  assert.deepEqual(r.shape(), ['resume old', 'resume old'])
  assert.equal(r.pin(), 'old')
  assert.equal(r.notice(), 'restart_refused')
})

test('the same with the whole account screen, both logins on it: that is no old line, so one new session is started', async (t) => {
  const r = rig(t, { run: 'service' })
  r.put(join(r.home, '.claude.json'), '{}')
  r.refuse(OLD)
  await wait(10)
  r.start()
  await r.launched(1, 'the first launch')
  r.screen('This session belongs to another account Started as a@example.com Logged in as b@example.com')
  await r.launched(2, 'the new session')
  assert.deepEqual(r.shape(), ['resume old', 'create new1'])
})

test('"belongs to another account" while the login IS the session\'s own account: restarted once, then stopped, the conversation kept', async (t) => {
  const r = rig(t)
  r.start()
  await r.launched(1, 'the first launch')
  r.refuse(OLD)
  await r.launched(2, 'the restart')
  r.refuse(OLD)
  await until(() => r.notice() === 'restart_refused', 'the stop', r.shape)
  assert.deepEqual(r.shape(), ['resume old', 'resume old'])
  // The login changes after all: that is proof, and the agent comes back by itself.
  r.login('B')
  r.clock.ahead += 61_000
  await r.launched(3, 'the new session')
  assert.equal(r.shape()[2], 'create new1')
})

test('a sign in token in the environment is the login, not the account in .claude.json: the words on the screen decide', async (t) => {
  const r = rig(t, { env: { CLAUDE_CODE_OAUTH_TOKEN: 'fixture' } })
  r.start()
  await r.launched(1, 'the first launch')
  r.refuse(OLD)
  await r.launched(2, 'the new session')
  assert.deepEqual(r.shape(), ['resume old', 'create new1'])
  // With no login to compare, a session that answered is replaced at most once an hour.
  r.answer(IDS[0]!)
  await looks()
  r.refuse(IDS[0]!)
  await looks()
  assert.equal(r.spawns.length, 2)
  r.clock.ahead += HOUR
  await r.launched(3, 'the next one, an hour later')
  assert.equal(r.shape()[2], 'create new2')
})

// -- Finding 3: back to the first account --------------------------------------------------------------

test('account A, then B, then A again: the old conversation comes back, and B\'s own one after another switch to B', async (t) => {
  const r = rig(t)
  r.start()
  await r.launched(1, 'the first launch')
  r.login('B')
  r.refuse(OLD)
  await r.launched(2, 'the new session on B')
  r.owned(IDS[0]!, 'B')
  r.answer(IDS[0]!)
  await looks()
  r.login('A')
  r.refuse(IDS[0]!)
  await r.launched(3, 'the old conversation')
  assert.deepEqual(r.shape(), ['resume old', 'create new1', 'resume old'])
  assert.equal(r.pin(), 'old')
  assert.equal(r.notice(), 'earlier_resumed')
  r.answer(OLD)
  await looks()
  r.login('B')
  r.refuse(OLD)
  await r.launched(4, "B's conversation")
  assert.equal(r.shape()[3], 'resume new1')
})

test('a first session that names no owner is never guessed back, but the record still leads to it', async (t) => {
  const r = rig(t, { owner: null })
  r.start()
  await r.launched(1, 'the first launch')
  r.login('B')
  r.refuse(OLD)
  await r.launched(2, 'the new session on B')
  r.answer(IDS[0]!)
  await looks()
  r.login('A')
  r.refuse(IDS[0]!)
  await r.launched(3, 'a new session on A')
  assert.deepEqual(r.shape(), ['resume old', 'create new1', 'create new2'])
  assert.deepEqual(r.record().sessions.map((s: any) => name(s.sessionId)), ['old', 'new1', 'new2'])
})
