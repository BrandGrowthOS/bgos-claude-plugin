/**
 * A saved login whose sign in could not be read is never sent as signed out. First the cause we own (the
 * watcher's loop was held past the 5 s limit while Claude had long answered, and our own timer threw the
 * answer away), then what goes to the server: the last answer, with a word saying whether it was read now.
 * Fakes only, and one child of this test's own node.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync, stat } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnCollect } from '../lib/plugin-cli.mjs'
import { createHelperAccounts } from '../lib/helper-accounts.mjs'
import { createAccountWatcher, signedIn } from '../lib/helper-account-watcher.mjs'
import { nodeFs } from '../lib/watcher-bundle.mjs'
import { seatStatus, seatToken } from './helpers/claude-auth-status.ts'

/** Holds the event loop, as the watcher's own ps, lsof and launchctl calls do (execFileSync). */
const holdLoop = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

// -- the cause: a finished answer thrown away ---------------------------------------------------------------

test('a command that answered while the loop was held past its time limit keeps its answer', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'held-loop-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const done = join(dir, 'done')
  const run = spawnCollect(process.execPath, ['-e', 'process.stdout.write("the answer"); require("node:fs").writeFileSync(process.argv[1], "")', done], { timeoutMs: 300 })
  // Held until the child is through (its last act) and its time limit is long over, so both wait at once.
  const until = Date.now() + 30_000
  holdLoop(600)
  while (!existsSync(done) && Date.now() < until) holdLoop(50)
  holdLoop(500)
  const got = await run
  assert.equal(got.timedOut, false)
  assert.equal(got.code, 0)
  assert.equal(got.stdout, 'the answer')
})

/** A child whose events arrive in the loop's poll phase, as a real one's do: behind a finished `stat`. */
function polledChild() {
  const child: any = new EventEmitter()
  child.pid = 4242
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kills = []
  child.kill = (signal: string) => (child.kills.push(signal), true)
  return { child, inPoll: (fn: () => void) => stat(tmpdir(), fn) }
}

test('an exit that waits behind the held loop is seen before the time limit is judged, and nothing is killed', async () => {
  const { child, inPoll } = polledChild()
  const run = spawnCollect('x', [], { timeoutMs: 20, spawnImpl: () => child, killTree: async () => { child.kills.push('tree') } } as any)
  inPoll(() => {
    child.stdout.emit('data', Buffer.from('late but whole'))
    child.emit('exit', 0, null)
    child.emit('close', 0, null)
  })
  holdLoop(200)
  const got = await run
  assert.deepEqual([got.timedOut, got.code, got.stdout], [false, 0, 'late but whole'])
  assert.deepEqual(child.kills, [])
})

test('output that waits behind the held loop after the exit is kept too', async () => {
  const { child, inPoll } = polledChild()
  const run = spawnCollect('x', [], { timeoutMs: 5_000, closeGraceMs: 20, spawnImpl: () => child } as any)
  child.emit('exit', 0, null) // its pipes are still open, so no `close` yet
  inPoll(() => child.stdout.emit('data', Buffer.from('the rest')))
  holdLoop(200)
  const got = await run
  assert.deepEqual([got.timedOut, got.code, got.stdout], [false, 0, 'the rest'])
})

test('a command that is really still running when the loop comes back is ended as before', async () => {
  const { child } = polledChild()
  child.kill = (signal: string) => {
    child.kills.push(signal)
    child.emit('exit', null, signal)
    child.emit('close', null, signal)
    return true
  }
  const run = spawnCollect('x', [], { timeoutMs: 20, spawnImpl: () => child } as any)
  holdLoop(200)
  const got = await run
  assert.deepEqual([got.timedOut, got.code], [true, null])
  assert.deepEqual(child.kills, ['SIGTERM'])
})

// -- what is sent: the last answer, and whether it was read ---------------------------------------------------

const now = Date.UTC(2026, 11, 26, 20)
const reading = { in: { signedIn: true, usage: null, account: seatToken('a') }, out: { signedIn: false, usage: null }, failed: { signedIn: false, usage: null, readFailed: true } }

function rig(t: TestContext, signIns?: any) {
  const home = mkdtempSync(join(tmpdir(), 'sign-in-state-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const credentials = { pairingId: 23, machineId: 'machine-12345', backendUrl: 'https://api.fixture.test' }
  const answers = new Map<string, any>()
  let measured = 0
  const deps: any = {
    home, credentials, now: () => now, inventory: async () => [], restart: async () => false,
    measure: async ({ id }: any) => {
      measured++
      const answer = answers.has(id) ? answers.get(id) : reading.out
      if (answer === 'throws') throw new Error('the read broke')
      return answer === null ? null : { readAt: now, ...answer }
    },
  }
  const start = (kept: any = signIns): any => createHelperAccounts({ ...deps, ...(kept && { signIns: kept }) })
  const helper = start()
  const add = async (label: string): Promise<string> => {
    await helper.run(randomUUID(), {
      op: 'helper_accounts', machineId: credentials.machineId, watcherPairingId: 23, ownerUserId: 'user_fixture',
      requestedBy: 'owner', targets: [], accountCommand: { action: 'add', label },
    })
    return (await helper.snapshot()).accounts.find((a: any) => a.label === label).id
  }
  const sent = async (from = helper) => (await from.snapshot()).accounts.map((a: any) => [a.signedIn, a.signInRead])
  return { helper, start, answers, add, sent, measured: () => measured }
}

test('a saved login last read signed in stays signed in through failed reads, until a read says otherwise', async (t) => {
  const f = rig(t)
  const id = await f.add('Spare')
  f.answers.set(id, reading.in)
  assert.deepEqual(await f.sent(), [[true, 'read']])
  for (const failure of [reading.failed, 'throws', null]) {
    f.answers.set(id, failure)
    assert.deepEqual(await f.sent(), [[true, 'failed']], JSON.stringify(failure))
  }
  f.answers.set(id, reading.out)
  assert.deepEqual(await f.sent(), [[false, 'read']], 'a read that answered is the word again')
  f.answers.set(id, reading.failed)
  assert.deepEqual(await f.sent(), [[false, 'failed']], 'and stands in turn')
})

test('one login whose read fails says nothing about the others', async (t) => {
  const f = rig(t)
  const a = await f.add('A'), b = await f.add('B'), c = await f.add('C')
  for (const id of [a, b, c]) f.answers.set(id, reading.in)
  await f.sent()
  f.answers.set(a, reading.failed)
  f.answers.set(b, reading.out)
  assert.deepEqual(await f.sent(), [[true, 'failed'], [false, 'read'], [true, 'read']])
})

test('a login no read has answered for says failed, never plainly signed out', async (t) => {
  const f = rig(t)
  const id = await f.add('Spare')
  const fresh = f.start()
  f.answers.set(id, reading.failed)
  assert.deepEqual(await f.sent(fresh), [[false, 'failed']])
})

test('the last answers outlive the Helper\'s own restarts, and only a change is written down', async (t) => {
  const saved: any[] = []
  const f = rig(t, { save: (value: any) => saved.push(JSON.parse(JSON.stringify(value))) })
  const id = await f.add('Spare')
  f.answers.set(id, reading.in)
  await f.sent()
  await f.sent()
  assert.deepEqual(saved, [{ [id]: false }, { [id]: true }])
  f.answers.set(id, reading.failed)
  assert.deepEqual(await f.sent(f.start({ previous: saved.at(-1) })), [[true, 'failed']])
  for (const previous of [null, 'x', [], { [id]: 'yes' }, { other: true }]) {
    assert.deepEqual(await f.sent(f.start({ previous })), [[false, 'failed']], JSON.stringify(previous))
  }
})

test('before the first check is through, the saved logins go out by their last answers, as not read yet', async (t) => {
  const f = rig(t)
  const id = await f.add('Spare')
  const other = await f.add('Second')
  const reads = f.measured()
  const restarted = f.start({ previous: { [id]: true, [other]: false } })
  assert.equal(restarted.everySignInKnown(), true)
  const unread = await restarted.snapshot({ unread: true })
  assert.deepEqual(unread.accounts.map((a: any) => [a.label, a.signedIn, a.signInRead]), [['Spare', true, 'not_yet'], ['Second', false, 'not_yet']])
  assert.equal(f.measured(), reads, 'nothing was read for it')
  // An older server drops the word and would call this one signed out: with no answer to go by, say nothing.
  assert.equal(f.start({ previous: { [id]: true } }).everySignInKnown(), false)
})

// -- the watcher around it ---------------------------------------------------------------------------------

const V = { stdout: '2.1.358 (Claude Code)\n' }
const fail = (fields: Record<string, unknown>) => Object.assign(new Error('fake'), fields)

test('a read that fails says why, in one fixed word', async () => {
  const cases: Array<[any, any, string | undefined]> = [
    [fail({ code: 'ETIMEDOUT' }), undefined, 'timeout'],
    [fail({ code: 'ENOENT' }), undefined, 'not_found'],
    [{ stdout: 'garbage' }, undefined, 'unreadable'],
    [V, fail({ code: 'ETIMEDOUT' }), 'timeout'],
    [V, fail({ code: 2, stdout: '/Users/somebody/secret' }), 'exit'],
    [V, { stdout: 'not json' }, 'unreadable'],
    [V, fail({ code: 1, stdout: '{ not json' }), 'unreadable'],
    [V, { stdout: seatStatus('ana@seats.example.test') }, undefined],
    [V, fail({ code: 1, stdout: JSON.stringify({ loggedIn: false }) }), undefined],
  ]
  for (const [version, status, want] of cases) {
    const whys: string[] = []
    const exec = async (_file: string, args: string[]) => {
      const answer = args.includes('--version') ? version : status
      if (answer instanceof Error) throw answer
      return answer
    }
    const got: any = await signedIn({ PATH: '/usr/bin' }, '/home/user', exec as any, undefined, (why: string) => whys.push(why))
    assert.deepEqual(whys, want ? [want] : [])
    assert.equal(got.read, !want)
  }
})

test('the Helper\'s log names a login whose read starts to fail, once, and says when it reads again', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'sign-in-log-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const pairing = { machineId: 'machine12345', pairingId: 9 }
  const lines: string[] = []
  const clock = { at: now }
  let failing = false
  const watcher = createAccountWatcher({ home, credentials: pairing, now: () => clock.at, env: {}, fs: nodeFs(), log: (line: string) => lines.push(line) } as any, {
    list: () => [],
    exec: async (_file: string, args: string[]) => {
      if (failing) throw fail({ code: 'ETIMEDOUT' })
      return args.includes('--version') ? V : { stdout: seatStatus('ana@seats.example.test') }
    },
  } as any)
  await watcher.run(randomUUID(), {
    op: 'helper_accounts', requestedBy: 'owner', ...pairing, watcherPairingId: 9, ownerUserId: 'fixture', targets: [],
    accountCommand: { action: 'add', label: 'Spare' },
  })
  const next = async () => {
    clock.at += 61_000 // a read stands for its minute
    const [account] = (await watcher.snapshot()).accounts
    return [account.signedIn, (account as any).signInRead]
  }
  const id = (await watcher.snapshot()).accounts[0].id.slice(0, 8)
  assert.deepEqual(await next(), [true, 'read'])
  assert.deepEqual(lines, [])
  failing = true
  assert.deepEqual(await next(), [true, 'failed'])
  assert.deepEqual(await next(), [true, 'failed'])
  failing = false
  assert.deepEqual(await next(), [true, 'read'])
  assert.deepEqual(lines, [
    `accounts: the sign in of saved login ${id} could not be read (timeout); its last answer stands`,
    `accounts: the sign in of saved login ${id} reads again`,
  ])
})
