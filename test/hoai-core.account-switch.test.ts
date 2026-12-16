/**
 * The launcher after a Claude account switch (ACCTLOOP1): the pinned session refuses every turn
 * ("This session belongs to another account ..."), so an unattended launch starts ONE new session on
 * the current login, says so once, and stops when that one is refused too. Fake claude, fake files,
 * injected clock: runs everywhere, Windows' --keep-alive loop included. The same thing under a real
 * expect and a real child: test/account-switch-loop.test.ts.
 *
 * Run: npx tsx --test test/hoai-core.account-switch.test.ts
 */
import { EventEmitter } from 'node:events'
import { test as nodeTest, type TestContext } from 'node:test'
import assert from 'node:assert/strict'

import { EXIT_SUPERVISED_GATE, EXIT_SUPERVISED_STARTUP_EXIT, superviseClaude } from '../bin/hoai-core.mjs'

const HOME = '/home/kc'
const CWD = '/agents/athena'
const STATE = `${HOME}/.bgos-agent/871`
const PIN = `${STATE}/session-id`
const STATUS = `${STATE}/launch-status`
const NOTICE = `${STATE}/account-notice.json`
const RECORD = `${STATE}/account-switch.json`
const MARKER = `${STATE}/restart-requested.json`
const CLAUDE_JSON = `${HOME}/.claude.json`
const OLD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const NEW = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const THIRD = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const WORDS = 'This session belongs to another account, so nothing was sent. Send a message to choose which account to use.'
const BASE = ['--dangerously-skip-permissions', '--dangerously-load-development-channels', 'server:bgos']
const transcript = (id: string) => `${HOME}/.claude/projects/-agents-athena/${id}.jsonl`
const login = (who: string) => JSON.stringify({ oauthAccount: { accountUuid: who, organizationUuid: 'o' } })

const test = (name: string, fn: (t: TestContext) => Promise<void>) => nodeTest(name, { timeout: 20_000 }, fn)

class FakeChild extends EventEmitter {
  ended = false
  constructor(readonly args: string[]) {
    super()
  }
  kill() {
    this.ended = true
    setTimeout(() => this.emit('exit', null, 'SIGTERM'), 1)
    return true
  }
}

function harness(t: TestContext, { files = new Map<string, string>(), ...extra }: Record<string, any> = {}) {
  if (files.size === 0) {
    files.set(PIN, OLD)
    files.set(transcript(OLD), '{}')
    files.set(CLAUDE_JSON, login('two'))
  }
  const spawns: FakeChild[] = []
  const sleeps: number[] = []
  const prints: string[] = []
  const clock = { t: Date.parse('2026-12-15T20:00:00.000Z') }
  const stop = new AbortController()
  const ids = [NEW, THIRD]
  let result: number | undefined
  const done = superviseClaude(BASE, {
    platform: 'linux',
    env: {},
    home: HOME,
    cwd: CWD,
    scriptDir: '/home/kc/bgos-claude-plugin/bin',
    readFile: (p: string) => (p === `${CWD}/.bgos-agent-id` ? '871' : files.get(p) ?? null),
    listDir: () => [],
    spawnImpl: ((file: string, args: readonly string[]) => {
      // Under expect the claude line is in the script: `spawn claude {--flag} {value}`.
      const script = file === 'expect' ? /^spawn claude (.*)$/m.exec(args[1]!)![1]! : null
      const child = new FakeChild(script ? [...script.matchAll(/\{([^}]*)\}/g)].map((m) => m[1]!) : [...args])
      spawns.push(child)
      return child
    }) as never,
    writeErr: () => {},
    exists: (p: string) => files.has(p),
    writeFile: (p: string, c: string) => (files.set(p, c), true),
    removeFile: (p: string) => files.delete(p),
    // Every write changes the time, as a growing transcript does.
    mtimeMs: (p: string) => files.get(p)?.length ?? null,
    readTail: (p: string) => files.get(p) ?? null,
    pollMs: 5,
    print: (l: string) => prints.push(l),
    now: () => clock.t,
    sleep: async (ms: number) => void sleeps.push(ms),
    listProcesses: () => [],
    hasExpect: false,
    setTimer: (() => 0) as never,
    clearTimer: () => {},
    generateId: () => ids.shift() ?? THIRD,
    fetchImpl: (async () => ({ ok: false })) as never,
    keepAlive: true,
    signal: stop.signal,
    ...extra,
  }).then((code: number) => (result = code))
  t.after(() => stop.abort())
  const record = (id: string, message: Record<string, unknown>, over: Record<string, unknown> = {}) => {
    clock.t += 1_000
    const line = JSON.stringify({ type: 'assistant', timestamp: new Date(clock.t).toISOString(), ...over, message })
    files.set(transcript(id), `${files.get(transcript(id)) ?? ''}\n${line}`)
  }
  return {
    files,
    spawns,
    sleeps,
    prints,
    clock,
    stop,
    done,
    result: () => result,
    refuse: (id: string) => record(id, { model: '<synthetic>', content: [{ type: 'text', text: WORDS }] }, { isApiErrorMessage: true, error: 'invalid_request' }),
    answer: (id: string) => record(id, { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'done' }] }),
    session: (n: number) => spawns[n]!.args.slice(BASE.length),
    status: () => files.get(STATUS) ?? '',
    notice: () => JSON.parse(files.get(NOTICE) ?? 'null'),
  }
}

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3_000
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}
/** Long enough for many looks at the transcript. */
const looks = () => new Promise((resolve) => setTimeout(resolve, 80))

test('a refused turn ends that claude and starts ONE new session, pinned at once, with nothing resumed and the owner told', async (t) => {
  const h = harness(t)
  await until(() => h.spawns.length === 1, 'the first launch')
  assert.deepEqual(h.session(0), ['--resume', OLD])
  h.refuse(OLD)
  await until(() => h.spawns.length === 2, 'the new session')
  assert.equal(h.spawns[0]!.ended, true)
  assert.deepEqual(h.session(1), ['--session-id', NEW])
  assert.equal(h.files.get(PIN), NEW)
  assert.deepEqual(h.sleeps, [], 'at once, not after a crash wait')
  assert.equal(h.notice().outcome, 'fresh_started')
  assert.ok(h.files.has(transcript(OLD)), 'the old conversation stays on disk')
  // It works, and stays up.
  h.answer(NEW)
  await looks()
  assert.equal(h.spawns.length, 2)
})

test('the new session refused too: it stays up, launch-status says so, the owner is told once, and nothing is relaunched', async (t) => {
  const h = harness(t)
  await until(() => h.spawns.length === 1, 'the first launch')
  h.refuse(OLD)
  await until(() => h.spawns.length === 2, 'the new session')
  h.refuse(NEW)
  await until(() => h.notice()?.outcome === 'fresh_refused', 'the stop')
  assert.match(h.status(), / outcome=account-refused /)
  // The daemon posted it and took the file: no second one, for any number of refused messages.
  h.files.delete(NOTICE)
  h.refuse(NEW)
  h.clock.t += 120_000
  await looks()
  assert.equal(h.files.has(NOTICE), false)
  assert.equal(h.spawns.length, 2)
  assert.equal(h.spawns[1]!.ended, false)
  // A restart somebody asks for runs the same new session again, and stops the same way, silently.
  h.files.set(MARKER, '{}')
  await until(() => h.spawns.length === 3, 'the restart')
  assert.deepEqual(h.session(2), ['--resume', NEW])
  h.files.set(STATUS, '')
  h.refuse(NEW)
  await until(() => / outcome=account-refused /.test(h.status()), 'the same stop')
  await looks()
  assert.equal(h.spawns.length, 3)
  assert.equal(h.files.has(NOTICE), false)
})

test('after a stop, signing in to another account is a new switch: the agent comes back by itself', async (t) => {
  const h = harness(t)
  await until(() => h.spawns.length === 1, 'the first launch')
  h.refuse(OLD)
  await until(() => h.spawns.length === 2, 'the new session')
  h.refuse(NEW)
  await until(() => h.notice()?.outcome === 'fresh_refused', 'the stop')
  h.files.set(CLAUDE_JSON, login('three'))
  h.clock.t += 60_000
  await until(() => h.spawns.length === 3, 'a session on the new login')
  assert.deepEqual(h.session(2), ['--session-id', THIRD])
})

test('a later switch, after the new session worked, gets its own new session', async (t) => {
  const h = harness(t)
  await until(() => h.spawns.length === 1, 'the first launch')
  h.refuse(OLD)
  await until(() => h.spawns.length === 2, 'the new session')
  h.answer(NEW)
  h.files.set(CLAUDE_JSON, login('three'))
  h.refuse(NEW)
  await until(() => h.spawns.length === 3, 'the second new session')
  assert.deepEqual(h.session(2), ['--session-id', THIRD])
})

test('the one session holds across launcher processes: a new hoai that meets the refusal in the new session starts no other', async (t) => {
  const files = new Map([
    [PIN, NEW],
    [transcript(NEW), '{}'],
    [CLAUDE_JSON, login('two')],
  ])
  const first = harness(t, { files: new Map([[PIN, OLD], [transcript(OLD), '{}'], [CLAUDE_JSON, login('two')]]) })
  await until(() => first.spawns.length === 1, 'the first launch')
  first.refuse(OLD)
  await until(() => first.spawns.length === 2, 'the new session')
  files.set(RECORD, first.files.get(RECORD)!)
  const second = harness(t, { files })
  await until(() => second.spawns.length === 1, 'the next hoai')
  assert.deepEqual(second.session(0), ['--resume', NEW])
  second.refuse(NEW)
  await until(() => second.notice()?.outcome === 'fresh_refused', 'the stop')
  await looks()
  assert.equal(second.spawns.length, 1)
})

test('a refusal from before this launch, or an account move HOAI has not finished, changes nothing', async (t) => {
  const old = harness(t)
  await until(() => old.spawns.length === 1, 'the first launch')
  old.clock.t -= 3_600_000
  old.refuse(OLD)
  await looks()
  assert.equal(old.spawns.length, 1)

  let moving = true
  const move = harness(t, { accountMoveOpen: () => moving })
  await until(() => move.spawns.length === 1, 'the first launch')
  move.refuse(OLD)
  await looks()
  assert.equal(move.spawns.length, 1, 'the move verifies or rolls back first')
  moving = false
  await until(() => move.spawns.length === 2, 'the new session once the move has ended')
})

test('a person at the terminal is left to choose: nothing is relaunched under them', async (t) => {
  const h = harness(t, { keepAlive: false })
  await until(() => h.spawns.length === 1, 'the launch')
  h.refuse(OLD)
  await looks()
  assert.equal(h.spawns.length, 1)
  assert.equal(h.files.has(NOTICE), false)
})

test('a state folder that cannot be written could not remember the one session, so none is started', async (t) => {
  const files = new Map([[PIN, OLD], [transcript(OLD), '{}']])
  const h = harness(t, { files, writeFile: (p: string, c: string) => (p === RECORD ? false : (files.set(p, c), true)) })
  await until(() => h.spawns.length === 1, 'the first launch')
  h.refuse(OLD)
  await until(() => / outcome=account-refused /.test(h.status()), 'the stop')
  await looks()
  assert.equal(h.spawns.length, 1)
  assert.equal(h.files.get(PIN), OLD)
})

// -- refused on the start up screen: the gate block names it and that claude has ended ------------

const supervised = { keepAlive: false, env: { HOAI_SUPERVISED: '1', HOAI_SUPERVISED_ASSISTANT_ID: '871' }, hasExpect: true }
const HELD = `2026-12-15 20:00:00 outcome=gate-held:account why=gate-refused:account answered=[] screen="${WORDS}" tries=3 killed=4242 compact=on\n`
const EXITED = `2026-12-15 20:00:00 outcome=exited-during-startup why=gate-refused:account answered=[] rc=1 screen="${WORDS}" compact=on\n`

for (const [what, status, code] of [['held', HELD, EXIT_SUPERVISED_GATE], ['exited', EXITED, EXIT_SUPERVISED_STARTUP_EXIT]] as const) {
  test(`start up, ${what}: one new session, then the hold, and hoai itself tells the owner because no daemon runs`, async (t) => {
    const posts: any[] = []
    const h = harness(t, {
      ...supervised,
      fetchImpl: (async (url: string, init: any) => {
        if (url.endsWith('/peers/inbox')) return { ok: true, json: async () => ({ chats: [{ id: 7, assistantId: 871, kind: 'main', userId: 'kc' }] }) }
        if (url.endsWith('/send-message')) return posts.push(JSON.parse(init.body)), { ok: true }
        return { ok: false }
      }) as never,
    })
    h.files.set(`${HOME}/.bgos-agent/credentials-871.json`, JSON.stringify({ assistantId: '871', pairingToken: 'p', backendUrl: 'https://example.test', userId: 'kc' }))
    await until(() => h.spawns.length === 1, 'the first launch')
    h.files.set(STATUS, status)
    h.files.set(`${STATE}/gate-unanswered`, '3')
    h.spawns[0]!.emit('exit', code, null)
    await until(() => h.spawns.length === 2, 'the new session')
    assert.deepEqual(h.session(1), ['--session-id', NEW])
    assert.equal(h.files.has(`${STATE}/gate-unanswered`), false, 'the new session starts with its own count')
    assert.equal(h.notice().outcome, 'fresh_started')
    h.files.set(STATUS, status)
    h.spawns[1]!.emit('exit', code, null)
    await until(() => h.result() !== undefined, 'the end')
    assert.equal(h.result(), EXIT_SUPERVISED_GATE)
    assert.match(h.status(), / outcome=gate-held:account why=gate-refused:account fresh=refused screen="This session belongs/)
    assert.equal(h.spawns.length, 2)
    assert.equal(posts.length, 1)
    assert.equal(posts[0].chatId, 7)
    assert.match(posts[0].text, /^Claude refuses this agent on the account /)
    assert.equal(h.files.has(NOTICE), false, 'told already, so the next daemon has nothing to post')
  })
}

test('start up, another refused screen (sign in): no new session, the exit is the one it always was', async (t) => {
  const h = harness(t, supervised)
  await until(() => h.spawns.length === 1, 'the first launch')
  const status = HELD.replaceAll(':account', ':login')
  h.files.set(STATUS, status)
  h.spawns[0]!.emit('exit', EXIT_SUPERVISED_GATE, null)
  await until(() => h.result() !== undefined, 'the end')
  assert.equal(h.result(), EXIT_SUPERVISED_GATE)
  assert.equal(h.spawns.length, 1)
  assert.equal(h.status(), status)
})
