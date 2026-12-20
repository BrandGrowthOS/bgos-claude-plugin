// A job the watcher TOOK and then threw on (the server's count of moves reads this).
//
// The server counts a move from the moment it is sent; only the computer's refusal of a job by its
// own id (`refusedRpcIds`) says it never ran and frees its slot. So `refusedRpcIds` may name only a
// job that threw before `accept()` and before it changed anything. A job that threw after that (the
// agent may already run on the new login: a full disk failing the registry write right after the
// restart) is reported as `failed` under its own id, never refused, even when that write fails too.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createHelperAccounts } from '../lib/helper-accounts.mjs'
import { seatToken } from './helpers/claude-auth-status.ts'

const now = Date.UTC(2026, 10, 19, 12)
const usage = { short: 1, week: 1, model: 1, readAt: new Date(now).toISOString(), resetAt: new Date(now + 86400000).toISOString() }

function fixture(t: any) {
  const home = mkdtempSync(join(tmpdir(), 'account-throw-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const credentials = { pairingId: 23, machineId: 'machine-12345', backendUrl: 'https://api.fixture.test' }
  const readings = new Map<string, any>()
  const row: any = { assistantId: 41, pairingId: 13, userId: 'user_fixture', accountId: null, sessionId: randomUUID(), ready: true, stopped: false, limit: null, model: 'opus' }
  const clock = { at: now }
  const hooks: { afterRestart?: () => void } = {}
  const registry = join(home, '.bgos-agent', 'helper-accounts', 'registry.json')
  const watcher = createHelperAccounts({
    home,
    credentials,
    now: () => clock.at,
    inventory: async () => [row],
    measure: async (account: any) => ({ readAt: clock.at, ...(readings.get(account.id) ?? { signedIn: false, usage: null }) }),
    ownAccount: async () => ({ readAt: clock.at, read: true, account: seatToken('seat-own') }),
    restart: async (_r: any, choice: string | null, opts?: { publish: () => void }) => {
      opts?.publish()
      row.accountId = choice // the agent now runs on the new login
      hooks.afterRestart?.()
      return true
    },
  } as any)
  const job = (command: any) => ({
    op: 'helper_accounts', machineId: credentials.machineId, watcherPairingId: 23, ownerUserId: row.userId, requestedBy: 'owner',
    targets: command.assistantId ? [{ assistantId: command.assistantId, pairingId: 13 }] : [], accountCommand: command,
  })
  /** As lib/watcher-core.mjs handleFrame: run, and on a throw recordFailure under the job's own id. */
  const frame = async (rpcId: string, command: any) => {
    const j = job(command)
    try {
      await watcher.run(rpcId, j)
      return 'ran'
    } catch (err: any) {
      watcher.recordFailure(rpcId, j, err)
      return `threw:${err?.code ?? err?.message}`
    }
  }
  const add = async (label: string) => {
    clock.at = now - 20 * 60_000
    await frame(randomUUID(), { action: 'add', label })
    clock.at = now
    return (await watcher.snapshot()).accounts.find((a: any) => a.label === label).id
  }
  /** The disk fills: the registry can no longer be replaced (a folder stands in its place). */
  let parked = ''
  const diskFull = () => {
    parked = registry + '.parked'
    renameSync(registry, parked)
    mkdirSync(registry)
  }
  const diskFreed = () => {
    rmSync(registry, { recursive: true })
    renameSync(parked, registry)
  }
  return { watcher, row, readings, hooks, frame, add, diskFull, diskFreed }
}

const named = (ids: string[] | undefined, move: string) => (ids ?? []).map((x) => (x === move ? 'THE_MOVE' : 'other'))

test('a Switch now taken, the agent restarted on the new login, then its registry write fails: never listed refused, reported failed under its own id', async (t) => {
  const f = fixture(t)
  const a = await f.add('A')
  f.readings.set(a, { signedIn: true, usage, account: seatToken('seat-a') })
  const move = randomUUID()
  f.hooks.afterRestart = f.diskFull
  const outcome = await f.frame(move, { action: 'assign', mode: 'now', accountId: a, assistantId: 41 })
  // The disk is still full: the registry cannot be read, so no report is made (the read throws), and
  // none names the move refused.
  const whileFull: any = await f.watcher.snapshot().catch((err: any) => ({ threw: err?.message }))
  f.diskFreed()
  const after = await f.watcher.snapshot()
  assert.deepEqual(
    {
      outcome: outcome.startsWith('threw:'),
      agentOnA: f.row.accountId === a,
      refusedWhileFull: named(whileFull.refusedRpcIds, move),
      refused: named(after.refusedRpcIds, move),
      status: after.status,
      statusRpc: after.statusRpcId === move ? 'THE_MOVE' : after.statusRpcId,
      statusAssistantId: after.statusAssistantId,
    },
    { outcome: true, agentOnA: true, refusedWhileFull: [], refused: [], status: 'failed', statusRpc: 'THE_MOVE', statusAssistantId: 41 },
  )
})

test('control: the same Switch now with no failed write is neither refused nor failed', async (t) => {
  const f = fixture(t)
  const a = await f.add('A')
  f.readings.set(a, { signedIn: true, usage, account: seatToken('seat-a') })
  const move = randomUUID()
  const outcome = await f.frame(move, { action: 'assign', mode: 'now', accountId: a, assistantId: 41 })
  const snap = await f.watcher.snapshot()
  assert.equal(outcome, 'ran')
  assert.equal(f.row.accountId, a)
  assert.deepEqual(named(snap.refusedRpcIds, move), [])
  assert.notEqual(snap.status, 'failed')
  assert.equal(snap.statusRpcId, move)
})

test('control: a job that threw before it changed anything (job_in_flight) is still listed refused by its own id', async (t) => {
  const f = fixture(t)
  const a = await f.add('A')
  f.readings.set(a, { signedIn: true, usage, account: seatToken('seat-a') })
  const first = randomUUID()
  const second = randomUUID()
  // Overlap the two calls while the first one is still reading inventory.
  const running = f.frame(first, { action: 'assign', mode: 'now', accountId: a, assistantId: 41 })
  const outcome = await f.frame(second, { action: 'assign', mode: 'now', accountId: a, assistantId: 41 })
  assert.equal(await running, 'ran')
  const snap = await f.watcher.snapshot()
  assert.equal(outcome, 'threw:job_in_flight')
  assert.deepEqual(snap.refusedRpcIds, [second])
  assert.deepEqual([snap.status, snap.statusRpcId === first], ['back_online', true])
})

test('a reported failure held in memory gives way to the next status the registry records, and the next job runs', async (t) => {
  const f = fixture(t)
  const a = await f.add('A')
  const b = await f.add('B')
  f.readings.set(a, { signedIn: true, usage, account: seatToken('seat-a') })
  f.readings.set(b, { signedIn: true, usage, account: seatToken('seat-b') })
  const move = randomUUID()
  f.hooks.afterRestart = f.diskFull
  await f.frame(move, { action: 'assign', mode: 'now', accountId: a, assistantId: 41 })
  f.hooks.afterRestart = undefined
  f.diskFreed()
  const held = await f.watcher.snapshot()
  // The watcher's next look finishes the switch it journalled: the registry records a newer status.
  await f.watcher.tick()
  const looked = await f.watcher.snapshot()
  const next = randomUUID()
  const outcome = await f.frame(next, { action: 'assign', mode: 'now', accountId: b, assistantId: 41 })
  const snap = await f.watcher.snapshot()
  assert.deepEqual(
    {
      held: [held.status, held.statusRpcId === move],
      looked: [looked.status !== 'failed', looked.statusRpcId === move],
      outcome,
      next: [snap.statusRpcId === next, snap.status !== 'failed'],
      refused: named(snap.refusedRpcIds, move),
    },
    { held: ['failed', true], looked: [true, true], outcome: 'ran', next: [true, true], refused: [] },
  )
})
