import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { randomUUID, type UUID } from 'node:crypto'
import * as accounts from '../lib/helper-accounts.mjs'
import { seatToken } from './helpers/claude-auth-status.ts'

const { backendRoot, createHelperAccounts, forkedFromPin, profileDirectory, readAccountRegistry } = accounts

/** The fake Claude account a status read names, as lib/claude-account-id.mjs tokens it. */
// Each seed is another seat (email) of one Team organization: the CLI's real key set.
const accountToken = (seed: string) => seatToken(`seat-${seed}`)

const now = Date.UTC(2026, 10, 19, 12)
const usage = (short: number, week: number, model: number) => ({
  short,
  week,
  model,
  readAt: new Date(now).toISOString(),
  resetAt: new Date(now + 86400000).toISOString(),
})
function fixture(t: any, sessionAfterRestart?: UUID) {
  const home = mkdtempSync(join(tmpdir(), 'watcher-accounts-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const credentials = { pairingId: 23, machineId: 'machine-12345', backendUrl: 'https://api.fixture.test' }
  const readings = new Map<string, any>()
  const restarts: any[] = []
  const row = {
    assistantId: 41,
    pairingId: 13,
    userId: 'user_fixture',
    accountId: null as string | null,
    sessionId: randomUUID(),
    startedAtMs: (now - 3600_000) as number | null,
    cwd: 'project',
    ready: true,
    stopped: false,
    limit: null as null | { atMs: number; resetsAtMs: number; model: string | null; agentModel: string | null },
    model: 'opus',
  }
  let returns = true
  const clockRef = { at: now }
  // The agent's own login (no saved one): the account a status read of its launch folder names.
  const own: { read: boolean; account: string | null; readAt?: number } = { read: true, account: accountToken('own') }
  const measured: Array<{ id: string; after?: number }> = []
  const atLimit: boolean[] = []
  const port = {
    measure: async (account: any, _model?: unknown, opts?: { after?: number }): Promise<any> => {
      measured.push({ id: account.id, after: opts?.after })
      return { readAt: clockRef.at, ...(readings.get(account.id) ?? { signedIn: false, usage: null }) }
    },
    // Its last start was on the login it runs on now (lib/helper-account-watcher.mjs lastStartOf).
    inventory: async (): Promise<any[]> => [{ ...row, lastStart: row.startedAtMs === null ? null : { accountId: row.accountId, linked: false } }],
  }
  const deps = {
    home,
    credentials,
    now: () => clockRef.at,
    inventory: () => port.inventory(),
    // A reading is taken now unless a test says when (readAt).
    measure: (account: any, model?: unknown, opts?: { after?: number }) => port.measure(account, model, opts),
    ownAccount: async () => ({ readAt: clockRef.at, ...own }),
    restart: async (r: any, choice: string | null, opts: any = {}) => {
      opts.publish?.()
      atLimit.push(opts.atLimit === true)
      restarts.push({ id: r.assistantId, choice, sessionId: r.sessionId })
      if (returns || choice === null) row.accountId = choice
      if (choice && sessionAfterRestart) row.sessionId = sessionAfterRestart
      return returns || choice === null
    },
  }
  const watcher = createHelperAccounts(deps)
  const job = (command: any, extra = {}) =>
    watcher.run(randomUUID(), {
      op: 'helper_accounts',
      machineId: credentials.machineId,
      watcherPairingId: 23,
      ownerUserId: row.userId,
      requestedBy: 'owner',
      targets: command.assistantId ? [{ assistantId: command.assistantId, pairingId: 13 }] : [],
      accountCommand: command,
      ...extra,
    })
  // A login is added well before the limits the tests place just before now: the add's own reads (signed
  // out, before the test signs it in) are then not the first reads since those limits.
  const add = async (label: string) => {
    const back = clockRef.at
    clockRef.at = back - 20 * 60_000
    try {
      await job({ action: 'add', label })
      return (await watcher.snapshot()).accounts.find((a: any) => a.label === label).id
    } finally {
      clockRef.at = back
    }
  }
  const assign = (mode: string, id?: string, assistantId?: number) =>
    job({ action: 'assign', mode, ...(id ? { accountId: id } : {}), ...(assistantId ? { assistantId } : {}) })
  // Each saved login is signed in to its own Claude account unless a test says otherwise.
  const sign = (id: string, short: number, week: number, model: number, account = accountToken(id)) =>
    readings.set(id, { signedIn: true, usage: usage(short, week, model), account })
  /** The heartbeat 30 s before a limit reads every login (and an agent's own), then the agent hits it. */
  const hitLimit = async (atMs: number, ...rest: any[]) => {
    const back = clockRef.at
    clockRef.at = atMs - 30_000
    await watcher.snapshot()
    if (row.accountId === null) await watcher.tick()
    clockRef.at = back
    row.limit = (limitAt as any)(atMs, ...rest)
  }
  return {
    watcher,
    deps,
    port,
    hitLimit,
    job,
    add,
    assign,
    row,
    sign,
    readings,
    own,
    measured,
    restarts,
    setNow: (ms: number) => (clockRef.at = ms),
    atLimit,
    // The capkeeper statusline sample of one saved login, as its tap writes it.
    week: (id: string, used: number) => {
      const dir = join(home, '.bgos-agent', 'helper-accounts', id, 'state', 'usage')
      mkdirSync(dir, { recursive: true })
      const file = join(dir, 'last-status.json')
      writeFileSync(file, JSON.stringify({ rate_limits: { seven_day: { used_percentage: used, resets_at: Math.floor((now + 86400000) / 1000) } } }))
      utimesSync(file, new Date(now - 60000), new Date(now - 60000))
    },
    failStart: () => {
      returns = false
    },
  }
}

test('a machine assignment persists the default used by the next start without restarting running agents', async (t) => {
  const f = fixture(t)
  const id = await f.add('First local account')
  f.sign(id, 10, 20, 30)
  await f.assign('now', id)
  assert.equal((await createHelperAccounts(f.deps).snapshot()).defaultAccountId, id)
  assert.equal(f.restarts.length, 0)
})

const HOUR = 3600000
const limitAt = (atMs: number, model: string | null = null, resetsAtMs = now + 4 * HOUR) => ({ atMs, resetsAtMs, model, agentModel: 'opus' })
const agentOf = async (f: any) => (await f.watcher.snapshot()).agents.find((a: any) => a.assistantId === 41)

test('the agent report emits only the current restart receipt and only for its pairing', async (t) => {
  const f = fixture(t)
  const id = await f.add('Fixture account')
  f.sign(id, 10, 20, 30)
  await f.assign('now', id, 41)
  const rpcId = (await f.watcher.snapshot()).statusRpcId
  const expected = { rpcId, accountId: id, at: new Date(now + 1000).toISOString() }
  const receipt = { ...expected, switchedAt: now, privateValue: 'fixture only' }
  Object.assign(f.row, { answerReceipt: receipt })
  f.setNow(now + 2000)
  assert.deepEqual((await agentOf(f)).answer, expected)
  // Finding F3: a receipt stamped after the watcher's clock (its clock stepped back) is held, not reported.
  const ahead = { at: new Date(now + 3000).toISOString() }
  for (const change of [{ rpcId: randomUUID() }, { accountId: randomUUID() }, { at: 'invalid' }, { switchedAt: now - 1 }, ahead]) {
    Object.assign(f.row, { answerReceipt: { ...receipt, ...change } })
    assert.equal((await agentOf(f)).answer, undefined)
  }
  Object.assign(f.row, { answerReceipt: receipt, pairingId: 14 })
  assert.equal((await agentOf(f)).answer, undefined)
})

test('F1 (W4): Auto saving a stopped agent back on an account it answered on earlier never reports that old answer', async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B'),
    c = await f.add('C')
  for (const id of [a, b, c]) f.sign(id, 10, 10, 10)
  f.week(a, 80)
  f.week(b, 36)
  f.week(c, 14)
  f.row.accountId = a
  await f.assign('auto', undefined, 41)
  const registered = () => JSON.parse(readFileSync(registryOf(f), 'utf8')).targets['41']
  const first = registered()
  assert.equal(first.choice, c)
  // The child started on C answers.
  f.setNow(now + 1000)
  const old = { rpcId: first.rpcId, accountId: c, switchedAt: first.switchedAt, at: new Date(now + 500).toISOString() }
  Object.assign(f.row, { answerReceipt: old })
  assert.deepEqual((await agentOf(f)).answer, { rpcId: old.rpcId, at: old.at, accountId: c })
  // The agent stops. C reaches a short limit: Auto picks B and, for a stopped agent, only saves it.
  Object.assign(f.row, { stopped: true, ready: false })
  await f.hitLimit(now + 10_000, null, now + 15_000)
  f.setNow(now + 11_000)
  await f.watcher.tick()
  assert.equal(registered().choice, b)
  assert.equal(registered().status, 'saved')
  assert.equal((await agentOf(f)).answer, undefined)
  // Later it ran on B, stopped again, and B reaches its limit: C has room again and is saved the same way.
  f.row.accountId = b
  await f.hitLimit(now + 20_000)
  f.setNow(now + 21_000)
  await f.watcher.tick()
  const again = registered()
  assert.equal(again.choice, c)
  assert.equal(again.status, 'saved')
  assert.equal(again.rpcId, first.rpcId, 'Auto keeps one rpcId over many switches')
  // The receipt still on disk is from before C was chosen this time: it is never this choice's answer.
  assert.equal((await agentOf(f)).answer, undefined)
})

test('Switch at limit waits for the agent own limit line, then switches once and blocks the old account', async (t) => {
  const f = fixture(t)
  const a = await f.add('Primary'),
    b = await f.add('Reserve')
  f.sign(a, 10, 20, 30)
  f.sign(b, 5, 10, 20)
  f.row.accountId = a
  await f.assign('limit', b, 41)
  assert.deepEqual(await agentOf(f), { assistantId: 41, accountId: a, status: 'waiting_for_limit', rule: { mode: 'limit', accountId: b } })
  // A busy agent with no limit is never touched; neither is one whose usage only looks high.
  f.row.ready = false
  await f.watcher.tick()
  assert.equal(f.restarts.length, 0)
  // Its own "You've hit your session limit" line: switch now, even mid turn (it cannot answer anyway).
  await f.hitLimit(now - 60000)
  await f.watcher.tick()
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [b])
  assert.deepEqual(f.atLimit, [true])
  assert.deepEqual(await agentOf(f), { assistantId: 41, accountId: b, status: 'back_online' })
  const snap = await f.watcher.snapshot()
  assert.deepEqual(snap.accounts.find((x: any) => x.id === a).limits, [{ model: null, until: new Date(now + 4 * HOUR).toISOString() }])
  // The carried over conversation still ends in A's refusal: that is not B's limit, and the rule is spent.
  await f.watcher.tick()
  assert.equal(f.restarts.length, 1)
  assert.equal(snap.accounts.find((x: any) => x.id === b).limits, undefined)
})

test('Auto picks the most week room now and at each limit, never an account out of room for that model', async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B'),
    c = await f.add('C')
  for (const id of [a, b, c]) f.sign(id, 10, 10, 10)
  f.week(a, 80)
  f.week(b, 36)
  f.week(c, 14)
  f.row.accountId = a
  await f.assign('auto', undefined, 41)
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [c])
  assert.deepEqual(await agentOf(f), { assistantId: 41, accountId: c, status: 'back_online', rule: { mode: 'auto' } })
  // C hits its Opus limit: C has no Opus room until the reset, B has the most week room left. Each limit
  // comes after the last switch, and the looks after it read each login since the limit began.
  await f.hitLimit(now + 10_000, 'opus')
  f.setNow(now + 11_000)
  await f.watcher.tick()
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [c, b])
  // B hits its session limit: only A is left with room for Opus.
  await f.hitLimit(now + 20_000)
  f.setNow(now + 21_000)
  await f.watcher.tick()
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [c, b, a])
  const limits = Object.fromEntries((await f.watcher.snapshot()).accounts.map((x: any) => [x.label, x.limits]))
  assert.deepEqual(limits.C, [{ model: 'opus', until: new Date(now + 4 * HOUR).toISOString() }])
  assert.deepEqual(limits.B, [{ model: null, until: new Date(now + 4 * HOUR).toISOString() }])
  // A hits its limit too: nothing has room, so Auto waits instead of switching back.
  await f.hitLimit(now + 30_000)
  f.setNow(now + 31_000)
  await f.watcher.tick()
  assert.equal(f.restarts.length, 3)
  assert.equal((await agentOf(f)).status, 'waiting_for_room')
  assert.deepEqual(f.atLimit, [false, true, true])
})

// -- rule A: a switch at the limit moves only to ANOTHER Claude account; rule C: a status read that
// fails or times out switches nothing and the rule waits ------------------------------------------------

test('rule A: Switch at limit never moves to a saved login on the same Claude account; it waits, and moves once that login is another account', async (t) => {
  const f = fixture(t)
  const a = await f.add('Work'),
    b = await f.add('Work again')
  f.sign(a, 1, 1, 1, accountToken('same'))
  f.sign(b, 1, 1, 1, accountToken('same'))
  f.row.accountId = a
  await f.assign('limit', b, 41)
  await f.hitLimit(now - 1000)
  await f.watcher.tick()
  assert.equal(f.restarts.length, 0, 'the same account again is no way out of its limit')
  assert.deepEqual(await agentOf(f), { assistantId: 41, accountId: a, status: 'waiting_for_room', rule: { mode: 'limit', accountId: b } })
  f.sign(b, 1, 1, 1, accountToken('other'))
  await f.watcher.tick()
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [b])
})

test('rule A: Auto at the limit skips a saved login on the same account as the limited one, even with the most room', async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B'),
    twin = await f.add('Twin')
  f.sign(a, 1, 1, 1, accountToken('a'))
  f.sign(b, 1, 1, 1, accountToken('b'))
  f.sign(twin, 1, 1, 1, accountToken('a'))
  f.week(a, 90)
  f.week(b, 60)
  f.week(twin, 5)
  f.row.accountId = a
  await f.hitLimit(now - 1000)
  await f.assign('auto', undefined, 41)
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [b])
})

test('rule A: an agent on its own login moves at its limit only to a saved login on another account', async (t) => {
  const f = fixture(t)
  const mine = await f.add('Mine'),
    other = await f.add('Other')
  f.sign(mine, 1, 1, 1, accountToken('own'))
  f.sign(other, 1, 1, 1)
  await f.assign('limit', mine, 41)
  await f.hitLimit(now - 1000)
  await f.watcher.tick()
  assert.equal(f.restarts.length, 0, 'its own account under another folder name')
  await f.job({ action: 'clear', assistantId: 41 })
  await f.assign('limit', other, 41)
  await f.watcher.tick()
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [other])
})

test('rule A: the account at the limit is the one read AT it; the own login signed in elsewhere later never makes the limited account look new', async (t) => {
  const f = fixture(t)
  const twin = await f.add('Twin')
  f.sign(twin, 1, 1, 1, accountToken('own'))
  await f.assign('limit', twin, 41)
  await f.hitLimit(now - 1000)
  await f.watcher.tick()
  assert.equal(f.restarts.length, 0, 'the twin is the limited account under another folder')
  // The owner signs the agent's own folder into another account; the running agent is still limited.
  f.own.account = accountToken('later')
  await f.watcher.tick()
  assert.equal(f.restarts.length, 0, 'still the account it hit the limit on: no switch onto it')
  // The account token stays on this computer: the heartbeat snapshot carries none.
  for (const account of (await f.watcher.snapshot()).accounts) {
    assert.equal('account' in account, false)
    assert.equal('readFailed' in account, false)
  }
})

test('m7 (r2): the account kept for one limit never stands in for the next: at a second limit, a login on that seat is not "another"', async (t) => {
  const f = fixture(t)
  const s1 = await f.add('S1'),
    s2 = await f.add('S2'),
    s3 = await f.add('S3')
  f.sign(s1, 1, 1, 1, accountToken('one'))
  f.sign(s2, 1, 1, 1, accountToken('two'))
  f.sign(s3, 1, 1, 1, accountToken('two'))
  f.row.accountId = s1
  await f.assign('limit', s2, 41)
  await f.hitLimit(now - 1000)
  await f.watcher.tick()
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [s2], 'limit 1 was on seat one: S2 is another seat')
  // On S2 the agent works again, then hits a second limit, on seat two. Switch at limit to S3 (seat two too).
  f.setNow(now + 60_000)
  await f.assign('limit', s3, 41)
  await f.hitLimit(now + 30_000)
  await f.watcher.tick()
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [s2], 'S3 is the seat of THIS limit: no move')
  const snapshot = JSON.stringify(await f.watcher.snapshot())
  for (const seat of ['one', 'two']) assert.ok(!snapshot.includes(accountToken(seat).split(':')[1]), 'no token reaches the heartbeat')
  assert.ok(!snapshot.includes('seats.example.test'), 'no email either')
})

test('m7 (r5): at a limit Auto counts a login only on a read taken since the limit began, never an older one', async (t) => {
  const f = fixture(t)
  const s1 = await f.add('S1'),
    s2 = await f.add('S2')
  f.sign(s1, 1, 1, 1, accountToken('one'))
  f.row.accountId = s1
  await f.hitLimit(now - 1000)
  // S2 read as seat two 30 s BEFORE the limit; it may have been signed in to seat one (the limited) since.
  f.readings.set(s2, { signedIn: true, usage: usage(1, 1, 1), account: accountToken('two'), readAt: now - 30_000 })
  await f.assign('auto', undefined, 41)
  await f.watcher.tick()
  assert.deepEqual(f.restarts, [], 'a read from before the limit is no proof of another seat')
  // The next read (since the limit) names seat one, the limited one: still no move.
  f.readings.set(s2, { signedIn: true, usage: usage(1, 1, 1), account: accountToken('one'), readAt: now })
  await f.watcher.tick()
  assert.deepEqual(f.restarts, [])
  // Read again as seat two: now it moves.
  f.setNow(now + 61_000)
  f.readings.set(s2, { signedIn: true, usage: usage(1, 1, 1), account: accountToken('two'), readAt: now + 61_000 })
  await f.watcher.tick()
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [s2])
})

test('B1: the account at the limit is only ever read since it began: a saved login, then the own login', async (t) => {
  const f = fixture(t)
  const s1 = await f.add('S1'),
    s2 = await f.add('S2')
  f.sign(s1, 1, 1, 1, accountToken('one'))
  f.sign(s2, 1, 1, 1, accountToken('two'))
  await f.assign('limit', s2, 41)
  f.row.accountId = s1
  await f.hitLimit(now - 1000)
  f.readings.set(s1, { ...f.readings.get(s1), readAt: now - 2000 })
  await f.watcher.tick()
  assert.deepEqual(f.restarts, [], 'a read of the limited login from before the limit names nothing')
  f.readings.set(s1, { ...f.readings.get(s1), readAt: now })
  await f.watcher.tick()
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [s2])

  const g = fixture(t)
  const other = await g.add('Other')
  g.sign(other, 1, 1, 1, accountToken('other'))
  await g.assign('limit', other, 41)
  g.row.accountId = null
  await g.hitLimit(now - 1000)
  g.own.readAt = now - 2000
  await g.watcher.tick()
  assert.deepEqual(g.restarts, [], 'nor does an older read of its own login')
  delete g.own.readAt
  await g.watcher.tick()
  assert.deepEqual(g.restarts.map((r: any) => r.choice), [other])
})

test('m4 (r5-target-old-read): Switch at limit waits when the target was last read before the limit', async (t) => {
  const f = fixture(t)
  const s1 = await f.add('S1'),
    s2 = await f.add('S2')
  f.sign(s1, 1, 1, 1, accountToken('one'))
  f.sign(s2, 1, 1, 1, accountToken('two'))
  await f.assign('limit', s2, 41)
  f.row.accountId = s1
  await f.hitLimit(now - 1000)
  f.readings.set(s2, { ...f.readings.get(s2), readAt: now - 2000 })
  await f.watcher.tick()
  assert.deepEqual(f.restarts, [])
  assert.deepEqual((await agentOf(f)).rule, { mode: 'limit', accountId: s2 })
  f.readings.set(s2, { ...f.readings.get(s2), readAt: now })
  await f.watcher.tick()
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [s2])
})

test('M-2: a Switch press asks for a read started since the press, and never asks again after refusal', async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B')
  f.sign(a, 1, 1, 1)
  f.sign(b, 1, 1, 1)
  f.row.accountId = a
  f.row.ready = false
  f.setNow(now + 5000)
  f.measured.length = 0
  await f.assign('now', b, 41)
  assert.deepEqual(f.measured.filter((m) => m.id === b).map((m) => m.after), [now + 5000])
  f.setNow(now + 9000)
  f.measured.length = 0
  await f.watcher.tick()
  assert.deepEqual(f.measured.filter((m) => m.id === b).map((m) => m.after), [], 'the press ended with its refusal')
})

test('M-2: a failed read, or one from before the press, switches nothing and never says needs sign in', async (t) => {
  for (const reading of [{ readFailed: true, signedIn: false, usage: null }, { signedIn: true, usage: usage(1, 1, 1), account: accountToken('b'), readAt: now - 1 }]) {
    const f = fixture(t)
    const a = await f.add('A'),
      b = await f.add('B')
    f.sign(a, 1, 1, 1)
    f.row.accountId = a
    f.readings.set(b, reading)
    await f.assign('now', b, 41)
    assert.deepEqual(f.restarts, [])
    const agent = await agentOf(f)
    assert.deepEqual([agent.status, agent.accountId, agent.rule], ['failed', a, undefined])
    assert.equal((await f.watcher.snapshot()).status, 'failed')
  }
})

/** Status reads of the named logins that stay out until a test lets them land (each is taken when asked). */
function heldReads(f: any, ids: string[]) {
  const out: Array<() => void> = []
  const state = { holding: true }
  const inner = f.port.measure
  f.port.measure = (account: any, model: any, opts: any) => {
    const answer = inner(account, model, opts)
    return state.holding && ids.includes(account.id) ? new Promise((done) => out.push(() => done(answer))) : answer
  }
  return {
    // The tick's reads run one at a time, so the next held one starts as each lands.
    land: async () => {
      for (let turn = 0; turn < 8; turn++) {
        for (const go of out.splice(0)) go()
        await new Promise((r) => setImmediate(r))
      }
    },
    open: () => {
      state.holding = false
    },
  }
}
const returnsAtOnce = (work: Promise<unknown>) => Promise.race([work.then(() => true), new Promise((r) => setTimeout(() => r(false), 500))])

test('A: the tick never waits for a status read: it returns, keeps the rule, and the next look acts on the read that landed', { timeout: 15_000 }, async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B')
  f.sign(a, 1, 1, 1)
  f.sign(b, 1, 1, 1)
  await f.assign('limit', b, 41)
  f.row.accountId = a
  await f.hitLimit(now - 1000)
  const held = heldReads(f, [a, b])
  const watcher = f.watcher
  assert.equal(await returnsAtOnce(watcher.tick()), true, 'the loop is not held up')
  assert.deepEqual(f.restarts, [])
  const kept = readAccountRegistry(f.deps.home)!.targets['41'].rule
  assert.deepEqual([kept.mode, kept.accountId], ['limit', b])
  await held.land()
  held.open()
  await watcher.tick()
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [b])
})

test('A: reads as slow as the one minute heartbeat still land a switch: the last finished read counts while a new one runs', { timeout: 15_000 }, async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B')
  f.sign(a, 1, 1, 1)
  f.sign(b, 1, 1, 1)
  await f.assign('limit', b, 41)
  f.row.accountId = a
  await f.hitLimit(now - 1000)
  const held = heldReads(f, [a, b])
  const watcher = f.watcher
  await watcher.tick() // starts both reads: the limited login's and the target's
  assert.deepEqual(f.restarts, [])
  await held.land()
  f.setNow(now + 60_000) // the next heartbeat: both reads are a minute old and new ones are out
  const look = watcher.tick() // about to move, it waits only for the one last read of each login
  await held.land()
  await look
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [b], 'one heartbeat later')
})

test('A: the first read since a limit names the account at it however long ago it landed, and the move still waits for a fresh read of the limited login', { timeout: 15_000 }, async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B')
  f.sign(a, 1, 1, 1)
  f.sign(b, 1, 1, 1)
  await f.assign('limit', b, 41)
  f.row.accountId = a
  await f.hitLimit(now - 1000)
  const held = heldReads(f, [a])
  const watcher = f.watcher
  await watcher.tick()
  await held.land()
  f.setNow(now + 121_000)
  // The read since the limit landed two minutes ago: seat A at the limit. The last read before the
  // restart asks for one since now, and it is held: nothing moves while it is out.
  const second = watcher.tick()
  assert.equal(await returnsAtOnce(second), false, 'the last read of the limited login is still out')
  assert.deepEqual(f.restarts, [], 'and nothing moved on the old read')
  held.open()
  await held.land()
  await second
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [b])
})

test('R5 (M-B): a Switch at limit pressed more than five minutes after the limit, with no look since the read after it, names the account at it from the log', { timeout: 15_000 }, async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B')
  f.sign(a, 1, 1, 1)
  f.sign(b, 1, 1, 1)
  f.row.accountId = a
  await f.hitLimit(now - 6 * 60_000)
  // The heartbeat a minute after the limit reads every login: seat A, as before it. No look since.
  f.setNow(now - 5 * 60_000)
  await f.watcher.snapshot()
  f.setNow(now)
  await f.assign('limit', b, 41)
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [b])
})

test('A: Auto never picks from a partial view: while one candidate read is out it waits, then takes the most room', { timeout: 15_000 }, async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B'),
    c = await f.add('C')
  for (const id of [a, b, c]) f.sign(id, 10, 10, 10)
  f.week(a, 5)
  f.week(b, 36)
  f.week(c, 14)
  f.row.accountId = a
  await f.assign('auto', undefined, 41)
  assert.deepEqual(f.restarts, [], 'already on the most room')
  await f.hitLimit(now + 5000) // after the press, so no candidate has a read since the limit yet
  f.setNow(now + 6000)
  const held = heldReads(f, [c])
  const watcher = f.watcher
  assert.equal(await returnsAtOnce(watcher.tick()), true)
  assert.deepEqual(f.restarts, [], 'B is ready, but C has more room and is not read yet')
  await held.land()
  held.open()
  await watcher.tick()
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [c])
})

test('A: the tick\'s status reads run beside the loop one at a time, however many logins it asks about', async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B'),
    c = await f.add('C')
  for (const id of [a, b, c]) f.sign(id, 10, 10, 10)
  f.row.accountId = a
  await f.assign('auto', undefined, 41)
  await f.hitLimit(now - 1000)
  const inner = f.port.measure
  let running = 0,
    most = 0,
    reads = 0
  f.port.measure = async (account: any, model: any, opts: any) => {
    reads++
    most = Math.max(most, ++running)
    await new Promise((r) => setTimeout(r, 5))
    running--
    return inner(account, model, opts)
  }
  const watcher = f.watcher
  await watcher.tick()
  await new Promise((r) => setTimeout(r, 60))
  assert.ok(reads >= 3, 'every login was read')
  assert.equal(most, 1)
})

test('m1 (r4): at a limit a login whose read is from before it counts as not read yet, so Auto does not pick around it', async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B'),
    c = await f.add('C')
  for (const id of [a, b, c]) f.sign(id, 10, 10, 10)
  f.week(a, 5)
  f.week(b, 50)
  f.week(c, 10)
  f.row.accountId = a
  await f.assign('auto', undefined, 41)
  f.setNow(now + 30_000)
  await f.watcher.snapshot()
  f.setNow(now + 61_000)
  await f.hitLimit(now + 60_000)
  f.readings.set(c, { ...f.readings.get(c), readAt: now + 30_000 }) // C's newest read is from before the limit
  await f.watcher.tick()
  assert.deepEqual(f.restarts, [], 'B is read, but C has more room and has no read since the limit')
})

test('rule A: a first read later than 15 minutes after the limit cannot say which account hit it: nothing switches', async (t) => {
  const f = fixture(t)
  const other = await f.add('Other')
  f.sign(other, 1, 1, 1)
  await f.assign('limit', other, 41)
  await f.hitLimit(now - 20 * 60_000)
  await f.watcher.tick()
  assert.equal(f.restarts.length, 0)
  const agent = (await f.watcher.snapshot()).agents.find((x: any) => x.assistantId === 41)
  assert.deepEqual([agent.status, agent.rule], ['waiting_for_room', { mode: 'limit', accountId: other }])
})

test('rule C: a status read of the saved login that fails or times out at the limit switches nothing and keeps the rule', async (t) => {
  for (const failure of ['rejects', 'readFailed']) {
    const f = fixture(t)
    const a = await f.add('A'),
      b = await f.add('B')
    f.sign(a, 1, 1, 1)
    f.sign(b, 1, 1, 1)
    f.row.accountId = a
    await f.assign('limit', b, 41)
    const good = f.readings.get(b)
    const measure = f.port.measure
    f.port.measure = async (account: any) => {
      if (account.id !== b || f.readings.get(b) === good) return measure(account)
      if (failure === 'rejects') throw new Error('claude auth status timed out')
      return { readFailed: true, signedIn: false, usage: null, readAt: now } // stamped, as the real reader stamps a failure
    }
    const watcher = f.watcher
    await f.hitLimit(now - 1000)
    f.readings.set(b, { ...good })
    await watcher.tick()
    assert.equal(f.restarts.length, 0, failure)
    const agent = (await watcher.snapshot()).agents.find((x: any) => x.assistantId === 41)
    assert.deepEqual([agent.status, agent.rule], ['waiting_for_room', { mode: 'limit', accountId: b }], `${failure}: the rule waits, never needs_sign_in`)
    f.readings.set(b, good)
    await watcher.tick()
    assert.deepEqual(f.restarts.map((r: any) => r.choice), [b], `${failure}: the next read that lands switches`)
  }
})

test("rule C: an unreadable final login blocks both modes and spends the Auto decision", async (t) => {
  for (const mode of ['limit', 'auto']) {
    const f = fixture(t)
    const b = await f.add('B')
    f.sign(b, 1, 1, 1)
    await f.assign('limit', b, 41) // a rule, so the look before the limit reads the agent's own login
    await f.hitLimit(now - 1000)
    f.own.read = false
    f.own.account = null
    if (mode === 'auto') {
      await f.job({ action: 'clear', assistantId: 41 })
      await f.assign('auto', undefined, 41)
    }
    await f.watcher.tick()
    assert.equal(f.restarts.length, 0, mode)
    assert.equal((await agentOf(f)).status, mode === 'limit' ? 'waiting_for_room' : 'failed', mode)
    f.own.read = true
    f.own.account = accountToken('own')
    await f.watcher.tick()
    assert.deepEqual(f.restarts.map((r: any) => r.choice), mode === 'limit' ? [b] : [], mode)
  }
})

test('Turn Auto off clears the rule; the timings are refused where they make no sense', async (t) => {
  const f = fixture(t)
  const a = await f.add('A')
  f.sign(a, 1, 1, 1)
  f.row.accountId = a
  await f.assign('auto', undefined, 41)
  assert.deepEqual((await agentOf(f)).rule, { mode: 'auto' })
  await f.job({ action: 'clear', assistantId: 41 })
  assert.deepEqual(await agentOf(f), { assistantId: 41, accountId: a, status: 'saved' })
  await f.hitLimit(now + 5)
  await f.watcher.tick()
  assert.equal(f.restarts.length, 0)
  // No rule left to clear, a computer wide rule, Auto with an account, Switch at limit without one.
  await assert.rejects(f.job({ action: 'clear', assistantId: 41 }))
  await assert.rejects(f.assign('limit', a))
  await assert.rejects(f.assign('auto'))
  await assert.rejects(f.job({ action: 'assign', mode: 'auto', accountId: a, assistantId: 41 }))
  await assert.rejects(f.job({ action: 'assign', mode: 'limit', assistantId: 41 }))
  assert.deepEqual((await f.watcher.snapshot()).modes, ['now', 'limit', 'auto'])
})

test('fresh capacity is reported and stale readings are withheld', async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B')
  f.sign(a, 10, 14, 74)
  f.sign(b, 12, 36, 32)
  assert.deepEqual((await f.watcher.snapshot()).accounts[1].usage, usage(12, 36, 32))
  f.readings.get(a).usage.readAt = '2026-01-01T00:00:00Z'
  f.sign(b, 100, 36, 32)
  await f.watcher.tick()
  assert.equal((await f.watcher.snapshot()).accounts[0].usage, null)
  assert.equal(f.restarts.length, 0)
})

test('a failed switch restores the previous launch once', async (t) => {
  const f = fixture(t)
  const b = await f.add('B')
  f.sign(b, 12, 36, 32)
  f.failStart()
  await f.assign('now', b, 41)
  await f.watcher.tick()
  assert.deepEqual(
    f.restarts.map((x) => x.choice),
    [b, null],
  )
  assert.equal((await f.watcher.snapshot()).status, 'restored')
})

test('a frame cannot authorize a job, a different pairing or owner cannot change profiles', async (t) => {
  const f = fixture(t)
  const a = await f.add('A')
  f.sign(a, 10, 10, 10)
  for (const extra of [{ requestedBy: 'daemon' }, { watcherPairingId: 22 }, { ownerUserId: 'other' }, { targets: [] }]) {
    await assert.rejects(f.job({ action: 'assign', mode: 'now', accountId: a, assistantId: 41 }, extra))
  }
  assert.equal(f.restarts.length, 0)
})

test('a re-enrolled watcher exposes no prior labels until the same owner proves authority again', async (t) => {
  const f = fixture(t)
  const id = await f.add('Original')
  f.sign(id, 20, 10, 30)
  const rebound = createHelperAccounts({ ...f.deps, credentials: { machineId: 'machine-12345', pairingId: 88, backendUrl: 'https://api.fixture.test' } })
  assert.deepEqual((await rebound.snapshot()).accounts, [])
  const job = {
    op: 'helper_accounts',
    machineId: 'machine-12345',
    watcherPairingId: 88,
    ownerUserId: 'user_fixture',
    requestedBy: 'owner',
    targets: [],
    accountCommand: { action: 'add', label: 'After re-enroll' },
  }
  await rebound.run(randomUUID(), job)
  assert.deepEqual(
    (await rebound.snapshot()).accounts.map((a) => a.label),
    ['Original', 'After re-enroll'],
  )
})

test('a damaged registry cannot send free text in a status, profile id or request id', async (t) => {
  const f = fixture(t)
  await f.add('Owner account')
  const path = join(f.deps.home, '.bgos-agent', 'helper-accounts', 'registry.json')
  const state = JSON.parse(readFileSync(path, 'utf8'))
  const canary = 'private fixture content'
  Object.assign(state, { status: canary, statusRpcId: canary, statusAssistantId: canary })
  state.targets = { computer: { choice: canary }, '41': { status: canary } }
  writeFileSync(path, JSON.stringify(state))
  assert.equal(JSON.stringify(await f.watcher.snapshot()).includes(canary), false)
  state.status = state.targets[41].status = 'failed'
  state.statusReason = state.targets[41].statusReason = canary
  writeFileSync(path, JSON.stringify(state))
  assert.equal(JSON.stringify(await f.watcher.snapshot()).includes(canary), false)
})

// ---- REVIEW-rvacctbuild.md, one test per watcher finding, each red on 46df4d1 ----

const registryOf = (f: any) => join(f.deps.home, '.bgos-agent', 'helper-accounts', 'registry.json')
const editRegistry = (f: any, change: (state: any) => void) => {
  const state = JSON.parse(readFileSync(registryOf(f), 'utf8'))
  change(state)
  writeFileSync(registryOf(f), JSON.stringify(state))
}

function transcript(dir: string, sessionId: string, ...lines: object[]) {
  const project = join(dir, 'projects', 'project')
  mkdirSync(project, { recursive: true })
  const file = join(project, sessionId + '.jsonl')
  writeFileSync(file, [{ type: 'session-owner', sessionId }, ...lines].map(line => JSON.stringify(line)).join('\n') + '\n')
  return file
}

test('forkedFromPin requires a readable transcript in the account projects folder', (t) => {
  const { deps: { home }, row: { sessionId } } = fixture(t)
  const pin = randomUUID()
  assert.equal(forkedFromPin(home, sessionId, pin, 'project'), false)
  const file = transcript(home, sessionId, { forkedFrom: { sessionId: pin } })
  assert.equal(forkedFromPin(home, randomUUID(), pin, 'project'), false)
  assert.equal(forkedFromPin(home, sessionId, pin, 'project', { ...fs, readSync() { throw new Error('unreadable') } }), false)
  const other = randomUUID()
  symlinkSync(file, join(home, 'projects', 'project', other + '.jsonl'))
  assert.equal(forkedFromPin(home, other, pin, 'project'), false)
  assert.equal(forkedFromPin(home, sessionId, pin, 'project'), true)
})

test('forkedFromPin ignores message content, a different pin and evidence past the read limit', (t) => {
  const { deps: { home }, row: { sessionId } } = fixture(t)
  const pin = randomUUID()
  const copied = { forkedFrom: { sessionId: pin } }
  transcript(home, sessionId)
  assert.equal(forkedFromPin(home, sessionId, pin, 'project'), false)
  transcript(home, sessionId, { message: copied })
  assert.equal(forkedFromPin(home, sessionId, pin, 'project'), false)
  transcript(home, sessionId, { forkedFrom: { sessionId: randomUUID() } })
  assert.equal(forkedFromPin(home, sessionId, pin, 'project'), false)
  transcript(home, sessionId, { message: 'x'.repeat(256 * 1024) }, copied)
  assert.equal(forkedFromPin(home, sessionId, pin, 'project'), false)
})

test('forkedFromPin rejects path characters in either id before touching the filesystem', () => {
  let touched = false
  const watched = new Proxy(fs, { get() { touched = true } })
  const id = randomUUID()
  assert.equal(forkedFromPin('.', '../' + id, id, 'project', watched), false)
  assert.equal(forkedFromPin('.', id, '../' + id, 'project', watched), false)
  assert.equal(touched, false)
})

test('a copied conversation comes back online with the saved choice and its new pin', async (t) => {
  const copy = randomUUID()
  const f = fixture(t, copy)
  const id = await f.add('Saved')
  f.sign(id, 1, 1, 1)
  transcript(profileDirectory(f.deps.home, id), copy, { forkedFrom: { sessionId: f.row.sessionId } })
  await f.assign('now', id, f.row.assistantId)
  assert.equal(f.watcher.lastStatus(), 'back_online')
  const target = readAccountRegistry(f.deps.home).targets[f.row.assistantId]
  assert.equal(target.choice, id)
  assert.equal(target.pin, copy)
  assert.equal(target.transition, undefined)
  assert.equal(f.restarts.length, 1)
})

test('an unrelated conversation after restart fails the move without a rollback restart', async (t) => {
  const other = randomUUID()
  const f = fixture(t, other)
  const id = await f.add('Saved')
  f.sign(id, 1, 1, 1)
  transcript(profileDirectory(f.deps.home, id), other, { forkedFrom: { sessionId: randomUUID() } })
  transcript(join(f.deps.home, '.claude'), other, { forkedFrom: { sessionId: f.row.sessionId } })
  await f.assign('now', id, f.row.assistantId)
  await f.watcher.tick()
  assert.equal(f.restarts.length, 1)
  assert.equal(f.restarts[0].choice, id)
  assert.equal(f.watcher.lastStatus(), 'failed')
  assert.equal(readAccountRegistry(f.deps.home).targets[f.row.assistantId].choice, null)
})

test('recovery follows a proven copy of the original pin', async (t) => {
  const f = fixture(t)
  const desired = await f.add('Saved')
  const { assistantId, pairingId, sessionId: pin } = f.row
  editRegistry(f, state => {
    state.targets[assistantId] = { assistantId, pairingId, choice: desired, transition: { desired, previous: null, pin } }
  })
  const configDir = join(f.deps.home, 'own')
  const copy = randomUUID()
  Object.assign(f.row, { configDir, sessionId: copy })
  transcript(configDir, copy, { forkedFrom: { sessionId: pin } })
  const recovered = createHelperAccounts(f.deps)
  await recovered.tick()
  assert.equal(recovered.lastStatus(), 'restored')
  assert.deepEqual(f.restarts, [{ id: assistantId, choice: null, sessionId: copy }])
})

test('recovery refuses an unrelated live session even while the disk pin still matches', async t => {
  const f = fixture(t)
  const desired = await f.add('Saved')
  const { assistantId, pairingId, sessionId: pin } = f.row
  editRegistry(f, state => {
    state.targets[assistantId] = { assistantId, pairingId, choice: desired, transition: { desired, previous: null, pin } }
  })
  Object.assign(f.row, { accountId: desired, liveSessionId: randomUUID() })
  const recovered = createHelperAccounts(f.deps)
  await recovered.tick()
  assert.deepEqual(f.restarts, [])
  assert.equal(recovered.lastStatus(), 'failed')
  assert.equal(readAccountRegistry(f.deps.home).targets[assistantId].choice, null)
})

test('review #1: recovery never restarts a conversation the owner opened after the interrupted switch', async (t) => {
  const f = fixture(t)
  const b = await f.add('B')
  f.sign(b, 1, 1, 1)
  const oldPin = f.row.sessionId
  // The watcher stopped after journalling a switch to B; meanwhile the owner opened a new conversation.
  editRegistry(f, (s) => {
    s.targets['41'] = { rpcId: randomUUID(), assistantId: 41, pairingId: 13, choice: b, rule: { mode: 'now', accountId: b }, transition: { desired: b, previous: null, pin: oldPin } }
  })
  f.row.sessionId = randomUUID()
  const recovered = createHelperAccounts(f.deps)
  await recovered.tick()
  assert.deepEqual(f.restarts, [])
  const snap = await recovered.snapshot()
  assert.equal(snap.status, 'failed')
  // The previous login is still the one the next start of this agent uses.
  assert.equal(JSON.parse(readFileSync(registryOf(f), 'utf8')).targets['41'].choice, null)
})

test('review #4: a registry from another backend is never published or used', async (t) => {
  const f = fixture(t)
  const a = await f.add('Earlier deployment')
  f.sign(a, 1, 1, 1)
  const other = createHelperAccounts({ ...f.deps, credentials: { pairingId: 23, machineId: 'machine-12345', backendUrl: 'https://another.backend.test' } })
  const snap = await other.snapshot()
  assert.deepEqual(snap.accounts, [])
  assert.equal(snap.defaultAccountId, null)
  await assert.rejects(
    other.run(randomUUID(), {
      op: 'helper_accounts', machineId: 'machine-12345', watcherPairingId: 23, ownerUserId: 'user_fixture', requestedBy: 'owner', targets: [],
      accountCommand: { action: 'add', label: 'New deployment' },
    }),
  )
  assert.equal(JSON.parse(readFileSync(registryOf(f), 'utf8')).backendUrl, 'https://api.fixture.test')
})

test('review #9: a stopped agent takes the new login at its next start instead of waiting for a turn', async (t) => {
  const f = fixture(t)
  const b = await f.add('B')
  f.sign(b, 1, 1, 1)
  f.row.ready = false
  f.row.stopped = true
  await f.assign('now', b, 41)
  assert.deepEqual(f.restarts, [])
  assert.equal((await f.watcher.snapshot()).status, 'saved')
  assert.equal(JSON.parse(readFileSync(registryOf(f), 'utf8')).targets['41'].choice, b)
})

test('review #10: a failed job and the account a status is about survive a reopened page', async (t) => {
  const f = fixture(t)
  const b = await f.add('B')
  f.readings.set(b, { signedIn: false, usage: null })
  const rpc = randomUUID()
  await f.watcher.run(rpc, {
    op: 'helper_accounts', machineId: 'machine-12345', watcherPairingId: 23, ownerUserId: 'user_fixture', requestedBy: 'owner',
    targets: [{ assistantId: 41, pairingId: 13 }], accountCommand: { action: 'assign', mode: 'now', accountId: b, assistantId: 41 },
  })
  const snap = await f.watcher.snapshot()
  assert.equal(snap.status, 'needs_sign_in')
  assert.equal(snap.statusAccountId, b)
  // A job that threw before it changed anything still reaches the owner as failed, under its own id.
  const thrown = randomUUID()
  f.watcher.recordFailure(thrown, { ownerUserId: 'user_fixture', accountCommand: { action: 'assign', mode: 'now', accountId: b, assistantId: 41 } })
  const after = await f.watcher.snapshot()
  assert.deepEqual([after.status, after.statusRpcId, after.statusAssistantId], ['failed', thrown, 41])
  // Another owner's failure is not written into this registry.
  f.watcher.recordFailure(randomUUID(), { ownerUserId: 'someone_else', accountCommand: { action: 'add', label: 'x' } })
  assert.equal((await f.watcher.snapshot()).statusRpcId, thrown)
})

test('verify A and B: a refused job reaches the page by its id, with or without a registry, never over the first press', async (t) => {
  const f = fixture(t)
  // No registry yet: a Restore on a fresh computer is refused, and still reported.
  const fresh = randomUUID()
  f.watcher.recordFailure(fresh, { ownerUserId: 'user_fixture', accountCommand: { action: 'rebind' } }, new Error('account_change_refused'))
  assert.deepEqual((await f.watcher.snapshot()).refusedRpcIds, [fresh])
  const a = await f.add('A')
  f.sign(a, 1, 1, 1)
  await f.assign('now', a, 41)
  const first = (await f.watcher.snapshot()).statusRpcId
  const second = randomUUID()
  f.watcher.recordFailure(second, { ownerUserId: 'user_fixture', accountCommand: { action: 'assign', mode: 'now', accountId: a, assistantId: 41 } }, new Error('job_in_flight'))
  const snap = await f.watcher.snapshot()
  assert.deepEqual([snap.status, snap.statusRpcId], ['back_online', first])
  assert.deepEqual(snap.refusedRpcIds, [fresh, second])
})

test('review #11: the same owner rebinds a re-enrolled watcher without spending a slot', async (t) => {
  const f = fixture(t)
  for (let i = 0; i < 32; i++) await f.add(`Saved ${i}`)
  const rebound = createHelperAccounts({ ...f.deps, credentials: { machineId: 'machine-12345', pairingId: 88, backendUrl: 'https://api.fixture.test' } })
  assert.deepEqual((await rebound.snapshot()).accounts, [])
  const rebind = (ownerUserId: string) =>
    rebound.run(randomUUID(), { op: 'helper_accounts', machineId: 'machine-12345', watcherPairingId: 88, ownerUserId, requestedBy: 'owner', targets: [], accountCommand: { action: 'rebind' } })
  await assert.rejects(rebind('someone_else'))
  assert.deepEqual((await rebound.snapshot()).accounts, [])
  await rebind('user_fixture')
  const snap = await rebound.snapshot()
  assert.equal(snap.accounts.length, 32)
  assert.equal(snap.status, 'saved')
})

// -- round 4: the age checks hold whatever the reader answers, and a rule's press never waits ----------

/** The fake reader answers `id` with `patch` when asked for a read since `after`: a reader that hands back
 *  an answer it already held (from before that time, or with no time on it). */
function answersAs(f: any, id: string, after: number, patch: object) {
  const inner = f.port.measure
  f.port.measure = async (account: any, model: any, opts: any) => {
    const answer = await inner(account, model, opts)
    return account.id === id && opts?.after === after ? { ...answer, ...patch } : answer
  }
  return () => (f.port.measure = inner)
}
const OLD_ANSWERS: Array<[string, object]> = [
  ['from before the time asked for', { readAt: now - 2000 }],
  ['with no time on it', { readAt: undefined }],
]

for (const [what, patch] of OLD_ANSWERS) {
  test(`B1 (r4): a saved login's answer ${what} never names the account at a limit`, async (t) => {
    const f = fixture(t)
    const a = await f.add('A'),
      b = await f.add('B')
    f.sign(a, 1, 1, 1)
    f.sign(b, 1, 1, 1)
    f.row.accountId = a
    await f.assign('limit', b, 41)
    await f.hitLimit(now - 1000)
    const honest = answersAs(f, a, now - 1000, patch)
    await f.watcher.tick()
    assert.deepEqual(f.restarts, [], 'the limited login was not read since the limit')
    honest()
    await f.watcher.tick()
    assert.deepEqual(f.restarts.map((r: any) => r.choice), [b], 'control: a read since the limit lands the switch')
  })

  test(`B1 (r4): the agent's own login answering ${what} never names the account at a limit`, async (t) => {
    const f = fixture(t)
    const b = await f.add('B')
    f.sign(b, 1, 1, 1)
    await f.assign('limit', b, 41)
    await f.hitLimit(now - 1000)
    let stale = 1
    const old = (patch as any).readAt
    Object.defineProperty(f.own, 'readAt', { get: () => (stale-- > 0 ? old : now), enumerable: true, configurable: true })
    await f.watcher.tick()
    assert.deepEqual(f.restarts, [], 'the own login was not read since the limit')
    await f.watcher.tick()
    assert.deepEqual(f.restarts.map((r: any) => r.choice), [b], 'control: a read since the limit lands the switch')
  })

  test(`B1 (r4): at a limit, Switch at limit's target answering ${what} moves nothing`, async (t) => {
    const f = fixture(t)
    const a = await f.add('A'),
      b = await f.add('B')
    f.sign(a, 1, 1, 1)
    f.sign(b, 1, 1, 1)
    f.row.accountId = a
    f.setNow(now - 5000)
    await f.assign('limit', b, 41) // pressed before the limit: the look reads since the limit
    f.setNow(now)
    await f.hitLimit(now - 1000)
    const honest = answersAs(f, b, now - 1000, patch)
    await f.watcher.tick()
    assert.deepEqual(f.restarts, [])
    honest()
    await f.watcher.tick()
    assert.deepEqual(f.restarts.map((r: any) => r.choice), [b], 'control')
  })

  test(`B1 (r4): at a limit, an Auto candidate answering ${what} is not read yet: Auto waits`, async (t) => {
    const f = fixture(t)
    const a = await f.add('A'),
      b = await f.add('B')
    f.sign(a, 10, 10, 10)
    f.sign(b, 10, 10, 10)
    f.week(a, 5)
    f.week(b, 36)
    f.row.accountId = a
    f.setNow(now - 5000)
    await f.assign('auto', undefined, 41)
    assert.deepEqual(f.restarts, [], 'already on the most room')
    f.setNow(now)
    await f.hitLimit(now - 1000)
    const honest = answersAs(f, b, now - 1000, patch)
    await f.watcher.tick()
    assert.deepEqual(f.restarts, [])
    honest()
    await f.watcher.tick()
    assert.deepEqual(f.restarts.map((r: any) => r.choice), [b], 'control')
  })
}

test('M1 (r4): a Switch at limit press never acts on an answer from before it, even one since the limit', async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B')
  f.sign(a, 1, 1, 1)
  f.row.accountId = a
  await f.hitLimit(now - 60_000)
  f.setNow(now)
  // Asked for a read since the press, B hands back one from 30 s after the limit, signed out.
  const honest = answersAs(f, b, now, { readAt: now - 30_000 })
  await f.assign('limit', b, 41)
  assert.notEqual((await f.watcher.snapshot()).status, 'needs_sign_in', 'that answer is from before the press')
  assert.equal(readAccountRegistry(f.deps.home)!.targets['41'].rule?.accountId, b)
  honest()
  f.sign(b, 1, 1, 1)
  await f.watcher.tick()
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [b])
})

test('B1 (r4): the last read before a restart counts only when it is from now, whatever the reader hands back', async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B')
  f.sign(a, 1, 1, 1)
  f.sign(b, 1, 1, 1)
  f.row.accountId = a
  f.setNow(now - 5000)
  await f.assign('limit', b, 41) // pressed before the limit
  f.setNow(now)
  await f.hitLimit(now - 1000)
  const inner = f.port.measure
  // The look's read of B is since the limit; the last read, asked for now, comes back half a second old.
  f.port.measure = async (account: any, model: any, opts: any) => {
    const answer = await inner(account, model, opts)
    return account.id === b && opts?.after === now ? { ...answer, readAt: now - 500 } : answer
  }
  await f.watcher.tick()
  assert.deepEqual(f.restarts, [], 'no last read from now: nothing moves')
  assert.equal((await f.watcher.snapshot()).status, 'waiting_for_room')
  f.port.measure = inner
  await f.watcher.tick()
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [b], 'control: a last read from now lands the switch')
})

test('B1 (r4): a read that lands during the look counts only while it is young (it began before a sleep)', async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B')
  f.sign(a, 1, 1, 1) // B is signed out when its read starts
  f.row.accountId = a
  await f.assign('limit', b, 41)
  await f.hitLimit(now - 1000)
  f.setNow(now + 1000)
  const inner = f.port.measure
  let slept = false
  f.port.measure = async (account: any, model: any, opts: any) => {
    const answer = await inner(account, model, opts)
    if (account.id === b && !slept) {
      slept = true
      f.setNow(now + 181_000) // the computer slept three minutes while the read was out
    }
    return answer
  }
  await f.watcher.tick()
  assert.notEqual((await f.watcher.snapshot()).status, 'needs_sign_in', 'a three minute old answer says nothing')
  assert.equal(readAccountRegistry(f.deps.home)!.targets['41'].rule?.accountId, b, 'the rule stays')
  f.sign(b, 1, 1, 1)
  await f.watcher.tick()
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [b], 'the next look reads afresh and moves')
})

test('M1 (r4): a second Switch at limit press never acts on the read the first one left, even one since the limit', { timeout: 15_000 }, async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B')
  f.sign(a, 1, 1, 1) // B signed out
  f.row.accountId = a
  await f.assign('limit', b, 41)
  const L = now + 40_000 // its heartbeat 30 s before reads A signed in, after the setup's reads
  await f.hitLimit(L)
  f.setNow(L + 5000)
  await f.watcher.tick()
  assert.equal((await f.watcher.snapshot()).status, 'needs_sign_in', 'B was read signed out at the limit')
  // The owner signs B in and presses Switch at limit again; B's new read is slow.
  f.sign(b, 1, 1, 1)
  const held = heldReads(f, [b])
  f.setNow(L + 30_000)
  assert.equal(await returnsAtOnce(f.assign('limit', b, 41)), true)
  // The saved record, not snapshot(): a snapshot reads every login and would wait on B's held read.
  assert.notEqual(readAccountRegistry(f.deps.home)!.targets['41'].status, 'needs_sign_in', 'the signed out read is from before the press')
  assert.equal(readAccountRegistry(f.deps.home)!.targets['41'].rule?.accountId, b)
  assert.deepEqual(f.restarts, [])
  await held.land()
  held.open()
  await f.watcher.tick()
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [b])
})

test('M1 (r4): an Auto press never holds the job on a status read: what has not landed counts at the next look', { timeout: 15_000 }, async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B')
  f.sign(a, 10, 10, 10)
  f.sign(b, 10, 10, 10)
  f.row.accountId = a
  const held = heldReads(f, [a, b])
  assert.equal(await returnsAtOnce(f.assign('auto', undefined, 41)), true, 'the press returns with its reads still out')
  assert.deepEqual(f.restarts, [])
  assert.equal(readAccountRegistry(f.deps.home)!.targets['41'].rule?.mode, 'auto')
  await held.land()
})

test('m7 (r4): at a second limit on another seat, a login on the FIRST limit\'s seat is another account: it moves', async (t) => {
  const f = fixture(t)
  const s1 = await f.add('S1'),
    s2 = await f.add('S2'),
    s3 = await f.add('S3')
  f.sign(s1, 1, 1, 1, accountToken('one'))
  f.sign(s2, 1, 1, 1, accountToken('two'))
  f.sign(s3, 1, 1, 1, accountToken('one'))
  f.row.accountId = s1
  await f.assign('limit', s2, 41)
  await f.hitLimit(now - 1000, null, now + 50_000) // limit 1 resets 50 s later
  await f.watcher.tick()
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [s2], 'limit 1 was on seat one')
  // Past that reset, on S2 (seat two), the agent hits a second limit. S3 is on seat one: another seat
  // than THIS limit's, with its room back.
  f.setNow(now + 120_000)
  await f.assign('limit', s3, 41)
  await f.hitLimit(now + 90_000)
  await f.watcher.tick()
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [s2, s3], 'the account kept for limit 1 does not stand in for limit 2')
})

// -- An agent keeps the login it last started on: a changed computer default is for new starts only ------

const targetsOf = (f: any) => readAccountRegistry(f.deps.home)!.targets
const keptOn = (choice: string | null) => ({ assistantId: 41, pairingId: 13, choice, kept: true })

test('a new default leaves an agent that already ran on its own login', async (t) => {
  const f = fixture(t)
  const a = await f.add('A')
  f.sign(a, 1, 1, 1)
  await f.assign('now', a)
  assert.deepEqual(targetsOf(f)['41'], keptOn(null))
  assert.equal(targetsOf(f).computer.choice, a)
  assert.equal(f.restarts.length, 0)
})

test('a second default leaves an agent on the first one', async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B')
  f.sign(a, 1, 1, 1)
  f.sign(b, 1, 1, 1)
  f.row.startedAtMs = null
  await f.assign('now', a)
  // Its first start took the default.
  Object.assign(f.row, { accountId: a, startedAtMs: now })
  await f.assign('now', b)
  assert.deepEqual(targetsOf(f)['41'], keptOn(a))
  assert.equal(targetsOf(f).computer.choice, b)
  assert.equal(f.restarts.length, 0)
})

test('a look keeps an agent before any default changes', async (t) => {
  const f = fixture(t)
  const a = await f.add('A')
  f.row.accountId = a
  await f.watcher.tick()
  assert.deepEqual(targetsOf(f)['41'], keptOn(a))
  // The registry's own writes are one line, so this copy stays as it is only while nothing writes it.
  const spaced = JSON.stringify(JSON.parse(readFileSync(registryOf(f), 'utf8')), null, 2)
  writeFileSync(registryOf(f), spaced)
  await f.watcher.tick()
  assert.equal(readFileSync(registryOf(f), 'utf8'), spaced, 'a look with nothing new writes nothing')
})

test('an agent that never started has no note and takes the default', async (t) => {
  const f = fixture(t)
  const a = await f.add('A')
  f.sign(a, 1, 1, 1)
  f.row.startedAtMs = null
  await f.watcher.tick()
  await f.assign('now', a)
  await f.watcher.tick()
  assert.equal(targetsOf(f)['41'], undefined)
  assert.equal(targetsOf(f).computer.choice, a)
  // Control: the first look after it started writes the note.
  Object.assign(f.row, { accountId: a, startedAtMs: now })
  await f.watcher.tick()
  assert.deepEqual(targetsOf(f)['41'], keptOn(a))
})

test('a move by the owner is no longer kept', async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B')
  f.sign(a, 1, 1, 1)
  f.sign(b, 1, 1, 1)
  f.row.accountId = a
  const moves: Array<[string, string, object]> = [
    ['a running agent restarts on it', b, { stopped: false }],
    ['a stopped agent takes it at its next start', b, { stopped: true }],
    ['the login it is already on, chosen now', a, { stopped: false }],
  ]
  for (const [name, choice, state] of moves) {
    editRegistry(f, (registry) => { registry.targets = {} })
    Object.assign(f.row, { accountId: a, ...state })
    await f.watcher.tick()
    assert.deepEqual(targetsOf(f)['41'], keptOn(a), name)
    await f.assign('now', choice, 41)
    assert.equal(targetsOf(f)['41'].choice, choice, name)
    assert.equal('kept' in targetsOf(f)['41'], false, name)
  }
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [b])
})

test('a move that never started leaves the note as it was', async (t) => {
  const f = fixture(t)
  const b = await f.add('B')
  f.sign(b, 1, 1, 1)
  await f.watcher.tick()
  const note = () => {
    const { choice, kept, status } = targetsOf(f)['41']
    return { choice, kept, status }
  }
  // Refused before the restart is asked for: a turn is running.
  f.row.ready = false
  await f.assign('now', b, 41)
  assert.deepEqual(note(), { choice: null, kept: true, status: 'failed' })
  // Refused by the restart itself, after the move was written down.
  f.row.ready = true
  const refusing = createHelperAccounts({
    ...f.deps,
    restart: async (_row: any, _choice: string | null, { publish }: any) => {
      publish()
      return { started: false, reason: 'restart_failed' }
    },
  } as any)
  await refusing.run(randomUUID(), {
    op: 'helper_accounts', machineId: 'machine-12345', watcherPairingId: 23, ownerUserId: 'user_fixture', requestedBy: 'owner',
    targets: [{ assistantId: 41, pairingId: 13 }], accountCommand: { action: 'assign', mode: 'now', accountId: b, assistantId: 41 },
  })
  assert.deepEqual(note(), { choice: null, kept: true, status: 'failed' })
})

test('a rule set by the owner survives the note', async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B')
  f.sign(a, 10, 10, 10)
  f.sign(b, 10, 10, 10)
  f.week(a, 10)
  f.week(b, 60)
  f.row.accountId = a
  await f.assign('auto', undefined, 41)
  const { rule, armed, rpcId } = targetsOf(f)['41']
  assert.equal(rule.mode, 'auto')
  assert.equal('choice' in targetsOf(f)['41'], false, 'Auto stayed where it was, so it chose nothing')
  await f.assign('now', b)
  const kept = targetsOf(f)['41']
  assert.deepEqual({ rule: kept.rule, armed: kept.armed, rpcId: kept.rpcId }, { rule, armed, rpcId })
  assert.deepEqual([kept.choice, kept.kept], [a, true])
  // The rule still acts, and what it picks is a choice.
  await f.hitLimit(now + 10_000)
  f.setNow(now + 11_000)
  await f.watcher.tick()
  assert.deepEqual(f.restarts.map((r: any) => r.choice), [b])
  assert.equal(targetsOf(f)['41'].choice, b)
  assert.equal('kept' in targetsOf(f)['41'], false)
})

test('agents that cannot be listed refuse the default change', async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B')
  f.sign(a, 1, 1, 1)
  f.sign(b, 1, 1, 1)
  await f.assign('now', a)
  const list = f.port.inventory
  f.port.inventory = async () => { throw new Error('inventory_unavailable') }
  // As lib/watcher-core.mjs handleFrame: run, and on a throw recordFailure under the job's own id.
  const rpcId = randomUUID()
  const job = {
    op: 'helper_accounts', machineId: 'machine-12345', watcherPairingId: 23, ownerUserId: 'user_fixture', requestedBy: 'owner', targets: [],
    accountCommand: { action: 'assign', mode: 'now', accountId: b },
  }
  const error = await f.watcher.run(rpcId, job).then(() => null, (thrown: Error) => thrown)
  assert.equal(error?.message, 'inventory_unavailable')
  f.watcher.recordFailure(rpcId, job, error)
  f.port.inventory = list
  const snap = await f.watcher.snapshot()
  assert.equal(snap.defaultAccountId, a)
  assert.deepEqual(snap.refusedRpcIds, [rpcId])
})

test('an agent connected again gets a note of its new pairing, with nothing of the old one', async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B')
  f.sign(a, 1, 1, 1)
  f.sign(b, 1, 1, 1)
  await f.assign('limit', b, 41)
  await f.assign('now', a)
  assert.equal(targetsOf(f)['41'].rule.mode, 'limit')
  Object.assign(f.row, { pairingId: 14, accountId: a, startedAtMs: now + 1000 })
  await f.watcher.tick()
  assert.deepEqual(targetsOf(f)['41'], { ...keptOn(a), pairingId: 14 })
})

test('a move still open under the old pairing is finished before the note replaces it', async (t) => {
  const f = fixture(t)
  const a = await f.add('A')
  f.sign(a, 1, 1, 1)
  const rpcId = randomUUID()
  editRegistry(f, (state) => {
    state.targets['41'] = { rpcId, assistantId: 41, pairingId: 13, choice: a, transition: { desired: a, previous: null, pin: f.row.sessionId } }
  })
  f.row.pairingId = 14
  await f.watcher.tick()
  const snap = await f.watcher.snapshot()
  assert.deepEqual([snap.status, snap.statusRpcId], ['failed', rpcId], 'the open move got its end')
  await f.watcher.tick()
  assert.deepEqual(targetsOf(f)['41'], { ...keptOn(null), pairingId: 14 })
})

test('a rule pressed right after an agent is connected again takes no login from the old pairing', async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B')
  f.sign(a, 1, 1, 1)
  f.sign(b, 1, 1, 1)
  // The press comes before any look at the new pairing.
  for (const [mode, accountId] of [['auto', undefined], ['limit', a]] as const) {
    editRegistry(f, (state) => { state.targets = { computer: { choice: b }, 41: { ...keptOn(a), originalDir: 'own-folder' } } })
    Object.assign(f.row, { pairingId: 14, accountId: b, startedAtMs: null })
    await f.job({ action: 'assign', mode, assistantId: 41, ...(accountId ? { accountId } : {}) }, { targets: [{ assistantId: 41, pairingId: 14 }] })
    const pressed = targetsOf(f)['41']
    assert.equal(pressed.rule.mode, mode)
    assert.deepEqual([pressed.pairingId, 'choice' in pressed, 'kept' in pressed], [14, false, false], mode)
    // The folder of its own login is a fact of the computer: the launcher reads the owner's guardrails there.
    assert.equal(pressed.originalDir, 'own-folder', mode)
    f.row.startedAtMs = now
    await f.watcher.tick()
    assert.deepEqual([targetsOf(f)['41'].choice, targetsOf(f)['41'].kept], [b, true], mode)
  }
})

test('the note of a new pairing keeps the folder of the agent\'s own login', async (t) => {
  const f = fixture(t)
  const a = await f.add('A')
  editRegistry(f, (state) => {
    state.targets['41'] = { rpcId: randomUUID(), assistantId: 41, pairingId: 13, choice: a, originalDir: 'own-folder' }
  })
  Object.assign(f.row, { pairingId: 14, accountId: a })
  await f.watcher.tick()
  assert.deepEqual(targetsOf(f)['41'], { ...keptOn(a), pairingId: 14, originalDir: 'own-folder' })
})

test('a look never replaces the owner\'s choice with the login the agent runs on', async (t) => {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B')
  f.sign(b, 1, 1, 1)
  const chosen = { assistantId: 41, pairingId: 13, choice: a }
  editRegistry(f, (state) => { state.targets['41'] = chosen })
  f.row.accountId = b
  await f.watcher.tick()
  await f.assign('now', b)
  assert.deepEqual(targetsOf(f)['41'], chosen)
})

test('the new default and the notes are one write: a Helper that stops between two never leaves the default alone', async (t) => {
  const f = fixture(t)
  const a = await f.add('A')
  f.sign(a, 1, 1, 1)
  const rename = fs.renameSync
  const written: Array<[unknown, unknown]> = []
  const spy = t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    rename(from, to)
    const { computer, 41: agent } = targetsOf(f)
    written.push([computer?.choice, agent?.choice])
  })
  syncBuiltinESMExports()
  try {
    await f.assign('now', a)
  } finally {
    spy.mock.restore()
    syncBuiltinESMExports()
  }
  assert.deepEqual(written, [[undefined, undefined], [a, null]])
})

test('every snapshot says it keeps agents', async (t) => {
  const f = fixture(t)
  assert.equal(readAccountRegistry(f.deps.home), null)
  assert.equal((await f.watcher.snapshot()).keepsAgents, true, 'with no registry')
  await f.add('A')
  assert.equal((await f.watcher.snapshot()).keepsAgents, true, 'with a registry')
})

/** A computer whose default is A, with B saved and signed in too. `setDefault` presses a new default on a Helper
 *  that names `loose` as the agents that run now and cannot be noted. */
async function onDefaultA(t: any) {
  const f = fixture(t)
  const a = await f.add('A'),
    b = await f.add('B')
  f.sign(a, 1, 1, 1)
  f.sign(b, 1, 1, 1)
  await f.assign('now', a)
  const setDefault = async (accountId: string, loose: () => number[]) => {
    const rpcId = randomUUID()
    const watcher = createHelperAccounts({ ...f.deps, unnoted: loose } as any)
    await watcher.run(rpcId, {
      op: 'helper_accounts', machineId: 'machine-12345', watcherPairingId: 23, ownerUserId: 'user_fixture', requestedBy: 'owner', targets: [],
      accountCommand: { action: 'assign', mode: 'now', accountId },
    })
    return { rpcId, snapshot: await watcher.snapshot() }
  }
  return { ...f, a, b, setDefault }
}

test('a default change is refused while a running agent cannot be noted', async (t) => {
  const f = await onDefaultA(t)
  const { rpcId, snapshot } = await f.setDefault(f.b, () => [42])
  assert.equal(targetsOf(f).computer.choice, f.a)
  assert.equal(snapshot.defaultAccountId, f.a)
  assert.equal(snapshot.status, 'failed')
  assert.equal(snapshot.statusRpcId, rpcId)
  // The login is fine: the reason names what is not, and what helps.
  assert.equal(snapshot.statusReason, 'Switch cancelled because an agent that is running on this computer cannot be checked. Restart your agents there, then try again.')
  // The same press goes through once that agent can be read.
  assert.equal((await f.setDefault(f.b, () => [])).snapshot.defaultAccountId, f.b)
})

test('a first default that is refused leaves the computer with none', async (t) => {
  const f = await onDefaultA(t)
  editRegistry(f, (state) => { state.targets = {} })
  const { rpcId, snapshot } = await f.setDefault(f.b, () => [42])
  assert.equal('choice' in targetsOf(f).computer, false)
  assert.deepEqual([snapshot.defaultAccountId, snapshot.status, snapshot.statusRpcId], [null, 'failed', rpcId])
})

test('a stopped agent that cannot be read does not block a default change', async (t) => {
  const f = await onDefaultA(t)
  Object.assign(f.row, { stopped: true, startedAtMs: null })
  editRegistry(f, (state) => { delete state.targets['41'] })
  assert.equal((await f.setDefault(f.b, () => [])).snapshot.defaultAccountId, f.b)
  assert.equal(targetsOf(f)['41'], undefined)
})

test('an agent that already has a login of its own, chosen or kept, blocks no default change when its start cannot be read', async (t) => {
  const f = await onDefaultA(t)
  f.row.startedAtMs = null
  for (const settled of [{ assistantId: 41, pairingId: 13, choice: f.a }, keptOn(f.a), { assistantId: 41, pairingId: 13, kept: true }]) {
    editRegistry(f, (state) => { state.targets = { computer: { choice: f.a }, 41: settled } })
    assert.equal((await f.setDefault(f.b, () => [41])).snapshot.defaultAccountId, f.b)
    assert.deepEqual(targetsOf(f)['41'], settled)
  }
  // Control: what it had under an earlier pairing no longer holds it, so it blocks again.
  editRegistry(f, (state) => { state.targets = { computer: { choice: f.a }, 41: { ...keptOn(f.a), pairingId: 12 } } })
  assert.equal((await f.setDefault(f.b, () => [41])).snapshot.defaultAccountId, f.a)
})

/** The same computer after it was connected again: its Helper is pairing 24 now, the registry still says 23. */
function connectedAgain(f: any) {
  const watcher = createHelperAccounts({ ...f.deps, credentials: { ...f.deps.credentials, pairingId: 24 } })
  const job = (accountCommand: any, targets: any[] = []) => watcher.run(randomUUID(), {
    op: 'helper_accounts', machineId: 'machine-12345', watcherPairingId: 24, ownerUserId: 'user_fixture', requestedBy: 'owner', targets, accountCommand,
  })
  return { watcher, job }
}

test('a computer connected again keeps each agent on the login it last started on', async (t) => {
  const f = await onDefaultA(t)
  // Whatever the first job is: the Restore of the saved logins, a new login, or a rule for one agent.
  const jobs: Array<[any, any[]?]> = [
    [{ action: 'rebind' }],
    [{ action: 'add', label: 'C' }],
    [{ action: 'assign', mode: 'limit', accountId: f.b, assistantId: 41 }, [{ assistantId: 41, pairingId: 13 }]],
  ]
  for (const [command, targets] of jobs) {
    editRegistry(f, (state) => {
      state.pairingId = 23
      state.targets = { computer: { choice: f.a }, 41: keptOn(f.a) }
    })
    f.row.accountId = f.a
    await connectedAgain(f).job(command, targets)
    assert.equal(readAccountRegistry(f.deps.home)!.pairingId, 24, command.action)
    const { assistantId, pairingId, choice, kept } = targetsOf(f)['41']
    assert.deepEqual({ assistantId, pairingId, choice, kept }, keptOn(f.a), command.action)
    if (command.action === 'rebind') assert.deepEqual(targetsOf(f)['41'], keptOn(f.a))
    assert.equal(targetsOf(f).computer, undefined, 'the default itself is set again by its owner')
  }
})

test('after that, a new default leaves those agents where they are', async (t) => {
  const f = await onDefaultA(t)
  f.row.accountId = f.a
  const { job } = connectedAgain(f)
  await job({ action: 'rebind' })
  await job({ action: 'assign', mode: 'now', accountId: f.b })
  assert.equal(targetsOf(f).computer.choice, f.b)
  assert.deepEqual(targetsOf(f)['41'], keptOn(f.a))
  assert.equal(f.restarts.length, 0)
})

test('connected again, a rebind still works when the agents cannot be listed', async (t) => {
  const f = await onDefaultA(t)
  f.row.accountId = f.a
  const list = f.port.inventory
  f.port.inventory = async () => { throw new Error('inventory_unavailable') }
  const { watcher, job } = connectedAgain(f)
  await job({ action: 'rebind' })
  assert.equal(watcher.lastStatus(), 'saved')
  assert.deepEqual(targetsOf(f), {})
  f.port.inventory = list
  await watcher.tick()
  assert.deepEqual(targetsOf(f)['41'], keptOn(f.a))
})

test('connected again, only a default change is refused when the agents cannot be listed', async (t) => {
  const f = await onDefaultA(t)
  const before = readFileSync(registryOf(f), 'utf8')
  f.port.inventory = async () => { throw new Error('inventory_unavailable') }
  const { job } = connectedAgain(f)
  await assert.rejects(job({ action: 'assign', mode: 'now', accountId: f.b }), /inventory_unavailable/)
  assert.equal(readFileSync(registryOf(f), 'utf8'), before)
  await job({ action: 'add', label: 'C' })
  assert.deepEqual(readAccountRegistry(f.deps.home)!.accounts.map((a: any) => a.label), ['A', 'B', 'C'])
})

test('connected again, an agent keeps the folder of its own login, and nothing else of the old pairing', async (t) => {
  const f = await onDefaultA(t)
  f.row.accountId = f.a
  editRegistry(f, (state) => {
    state.targets['41'] = {
      rpcId: randomUUID(), assistantId: 41, pairingId: 13, choice: f.a, originalDir: 'own-folder',
      rule: { mode: 'auto', pressedAt: now }, armed: true, status: 'waiting_for_limit',
    }
  })
  await connectedAgain(f).job({ action: 'rebind' })
  // On its saved login it still runs with the guardrails its owner set in that folder (lib/helper-account-launch.mjs).
  assert.deepEqual(targetsOf(f), { 41: { ...keptOn(f.a), originalDir: 'own-folder' } })
})

test('a saved address names the same server with or without /api/v1, and never another one', () => {
  for (const same of ['https://api.fixture.test', 'https://api.fixture.test/', 'https://api.fixture.test/api/v1', 'https://api.fixture.test/api/v1/'])
    assert.equal(backendRoot(same), 'https://api.fixture.test')
  assert.notEqual(backendRoot('https://another.fixture.test/api/v1'), 'https://api.fixture.test')
  for (const none of [undefined, null, '', ' ', 7]) assert.equal(backendRoot(none), null)
})
