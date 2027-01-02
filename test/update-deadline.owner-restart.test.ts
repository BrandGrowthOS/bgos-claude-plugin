/**
 * One restart, one session: the owner's Restart and the update deadline never both restart one agent.
 *
 * The watcher runs one thing at a time. A frame that arrives while a keep-alive sweep runs is acked then and
 * run after the sweep (lib/watcher-core.mjs, deferredFrames). So when the owner presses Restart in the same
 * minute the sweep restarts the agent onto its staged build at the update deadline, the Restart used to run
 * second and restart the brand new session again: two restarts, the second one cutting the first wake short.
 * A Restart asked for before a restart that has since happened is already done, and says so.
 *
 * The other order is the sweep's: after the owner's Restart the new session is a fresh start, and the
 * deadline waits (test/watcher-keepalive.test.ts, "a Helper Restart that lands first"). A limit wake is a card
 * on the agent's own channel, and the daemon spends none while it drains for an update (pinned below), so the
 * restart and the wake never meet in one session either.
 *
 * Run: npx tsx --test test/update-deadline.owner-restart.test.ts
 */

// First: any real process listing, signal or launch fails this file instead of acting on the computer.
import './helpers/real-os-sentinel.ts'

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { handleFrame } from '../lib/watcher-core.mjs'
import { buildLaunchRecipe } from '../lib/agent-inventory.mjs'
import { keepAliveStatePath } from '../lib/watcher-keepalive.mjs'
import { memoryFs, type MemoryFs } from './helpers/memory-fs.ts'

const T0 = Date.parse('2026-12-20T10:00:00.000Z')
const ID = '912'
const HOME = '/Users/person'
const STATE = `${HOME}/.bgos-agent/${ID}`
const FOLDER = `${HOME}/hoai-agents/ava`
const restartJob = { op: 'restart_agent', requestedBy: 'owner', targets: [{ assistantId: Number(ID) }] }

function agentFs(): MemoryFs {
  return memoryFs(
    {
      [`${HOME}/.bgos-agent/credentials-${ID}.json`]: JSON.stringify({ pairingToken: 'x', backendUrl: 'x', assistantId: ID }),
      [`${STATE}/launch.json`]: JSON.stringify(
        buildLaunchRecipe({ assistantId: ID, cwd: FOLDER, argv: [], installMethod: 'marketplace', pluginRoot: `${HOME}/plugin`, node: 'node', startedAt: 'x', pid: 4242 }),
      ),
      [`${STATE}/session-id`]: '8c1f0000-0000-4000-8000-000000000001\n',
      [`${FOLDER}/.bgos-agent-id`]: `${ID}\n`,
    },
    [FOLDER],
  )
}

/**
 * The keep-alive record the sweep leaves after its deadline restart: stamped on its own field, so a real recovery
 * never waits on it (`lastRestartAt` stays the recovery's), or on `lastRestartAt` as any other restart stamps it.
 */
function sweptAt(fs: MemoryFs, atMs: number, stamp: 'lastUpdateRestartAt' | 'lastRestartAt' = 'lastUpdateRestartAt') {
  fs.writeFile(
    keepAliveStatePath(HOME),
    JSON.stringify({
      schemaVersion: 1,
      updatedAt: new Date(atMs).toISOString(),
      enabled: true,
      agents: { [ID]: { state: 'restarted', reason: 'update_deadline:service', target: '0.62.1', attempts: 1, [stamp]: new Date(atMs).toISOString(), since: new Date(atMs).toISOString() } },
    }),
  )
}

function rig(fs: MemoryFs) {
  const posts: any[] = []
  const logs: string[] = []
  const spawns: unknown[] = []
  const kills: unknown[] = []
  const execs: Array<[string, readonly string[]]> = []
  const ctx: any = {
    client: {
      progress: async (_rpcId: string, body: any) => void posts.push(body),
      job: async () => ({ ok: true, status: 200, json: restartJob }),
      ack: async () => ({ ok: true, status: 200, json: null }),
      post: async () => ({ ok: true, status: 200, json: null }),
      get: async () => ({ ok: true, status: 200, json: { enabled: false, assistantIds: [], agentWindows: { [ID]: false } } }),
    },
    log: (line: string) => void logs.push(line),
    now: () => T0,
    sleep: async () => {},
    fs,
    exec: async (file: string, args: readonly string[]) => {
      execs.push([file, args])
      return { code: 1, stdout: '', stderr: '', error: null, timedOut: false }
    },
    env: {},
    home: HOME,
    platform: 'darwin',
    uid: 501,
    pidAlive: () => false,
    execSync: () => ({ code: 1, stdout: '' }),
    kill: (...args: unknown[]) => void kills.push(args),
    spawnDetached: (...args: unknown[]) => {
      spawns.push(args)
      return { pid: 4343 }
    },
    modules: {},
    manifest: null,
    verifyTimeoutMs: 0,
    ownerRestartDeadlineMs: 5_000,
    writeState: () => {},
  }
  return { ctx, posts, logs, spawns, kills, execs }
}

test('a Restart asked for during the sweep that restarted the agent at its deadline is already done: no second restart', async () => {
  const fs = agentFs()
  sweptAt(fs, T0 - 20_000)
  const r = rig(fs)
  // The frame was picked up 45 s ago, while the sweep ran; the sweep restarted the agent 20 s ago.
  await handleFrame(r.ctx, { rpcId: 'rst-1', op: 'restart_agent' }, { acked: true, askedAtMs: T0 - 45_000 } as any)
  const last = r.posts.at(-1)
  assert.equal(last?.state, 'done', JSON.stringify(r.posts))
  assert.match(String(last?.message ?? ''), /already_restarted/)
  assert.deepEqual(r.spawns, [])
  assert.deepEqual(r.kills, [])
  assert.equal(r.execs.length, 0, `nothing ran: ${JSON.stringify(r.execs)}`)
  assert.equal(fs.files.has(`${STATE}/restart-requested.json`), false, 'no restart marker')
  assert.ok(r.logs.some((l) => l.includes('already_restarted')), r.logs.join('\n'))
})

test('a restart the sweep stamped on lastRestartAt (an idle update restart) is the one restart too', async () => {
  const fs = agentFs()
  sweptAt(fs, T0 - 20_000, 'lastRestartAt')
  const r = rig(fs)
  await handleFrame(r.ctx, { rpcId: 'rst-1', op: 'restart_agent' }, { acked: true, askedAtMs: T0 - 45_000 } as any)
  assert.match(String(r.posts.at(-1)?.message ?? ''), /already_restarted/)
  assert.equal(r.execs.length, 0)
})

test('the same holds when the daemon asked for the restart itself (the idle update), after the Restart was asked for', async () => {
  const fs = agentFs()
  fs.writeFile(`${STATE}/idle-update.json`, JSON.stringify({ schemaVersion: 1, target: '0.62.1', state: 'requested', attempts: [{ at: new Date(T0 - 10_000).toISOString(), outcome: 'requested' }] }))
  const r = rig(fs)
  await handleFrame(r.ctx, { rpcId: 'rst-1', op: 'restart_agent' }, { acked: true, askedAtMs: T0 - 45_000 } as any)
  assert.equal(r.posts.at(-1)?.state, 'done', JSON.stringify(r.posts))
  assert.match(String(r.posts.at(-1)?.message ?? ''), /already_restarted/)
  assert.deepEqual(r.spawns, [])
  assert.equal(r.execs.length, 0)
})

/**
 * A deadline restart that failed, as the sweep leaves it: the keep-alive record `failed` (stamped on its own field),
 * and the agent's idle-update record the watcher's claim wrote (`by: 'watcher'`), its last attempt `requested`
 * (the session never came up live) or followed by `no_authority` (the restart command failed, no session moved).
 */
function failedDeadlineAt(fs: MemoryFs, atMs: number, after: 'never_live' | 'command_failed') {
  const at = new Date(atMs).toISOString()
  fs.writeFile(
    keepAliveStatePath(HOME),
    JSON.stringify({
      schemaVersion: 1,
      updatedAt: at,
      enabled: true,
      agents: { [ID]: { state: 'failed', reason: after === 'never_live' ? 'agent_deaf_after_restart' : 'restart_failed:kickstart refused', target: '0.62.1', attempts: 1, lastUpdateRestartAt: at, since: at } },
    }),
  )
  const attempts = [{ at, outcome: 'requested' }, ...(after === 'command_failed' ? [{ at, outcome: 'no_authority' }] : [])]
  fs.writeFile(
    `${STATE}/idle-update.json`,
    JSON.stringify({ schema: 1, target: '0.62.1', from: '0.62.0', nonce: `watcher-${ID}-${atMs}`, canaryN: 1, state: after === 'command_failed' ? 'no_authority' : 'requested', attempts, by: 'watcher' }),
  )
}

test('a Restart asked for before a deadline restart that failed still restarts: the agent was never restarted', async () => {
  const answered: Record<string, string> = {}
  for (const after of ['command_failed', 'never_live'] as const) {
    const fs = agentFs()
    failedDeadlineAt(fs, T0 - 20_000, after)
    const r = rig(fs)
    // Picked up 45 s ago, while the sweep ran; the sweep's deadline restart 20 s ago failed.
    await handleFrame(r.ctx, { rpcId: 'rst-3', op: 'restart_agent' }, { acked: true, askedAtMs: T0 - 45_000 } as any)
    answered[after] = /already_restarted/.test(JSON.stringify(r.posts)) ? 'already_restarted' : r.posts.some((p) => p.state === 'running') ? 'restarting' : JSON.stringify(r.posts)
  }
  // The person's Restart is never answered as done by a restart that failed: it restarts.
  assert.deepEqual(answered, { command_failed: 'restarting', never_live: 'restarting' })
  // Control: the keep-alive record alone (no idle-update record) never stood for a restart either.
  const fs = agentFs()
  failedDeadlineAt(fs, T0 - 20_000, 'never_live')
  fs.rm(`${STATE}/idle-update.json`)
  const r = rig(fs)
  await handleFrame(r.ctx, { rpcId: 'rst-4', op: 'restart_agent' }, { acked: true, askedAtMs: T0 - 45_000 } as any)
  assert.ok(r.posts.some((p) => p.state === 'running'), JSON.stringify(r.posts))
})

test('a deadline restart that succeeded is still the one restart: the watcher\'s record is read through the keep-alive record', async () => {
  const fs = agentFs()
  failedDeadlineAt(fs, T0 - 20_000, 'never_live')
  sweptAt(fs, T0 - 20_000)
  const r = rig(fs)
  await handleFrame(r.ctx, { rpcId: 'rst-5', op: 'restart_agent' }, { acked: true, askedAtMs: T0 - 45_000 } as any)
  assert.match(String(r.posts.at(-1)?.message ?? ''), /already_restarted/)
  assert.equal(r.execs.length, 0)
})

test('a Restart asked for after the last restart is a new ask: it restarts as it always did', async () => {
  const fs = agentFs()
  sweptAt(fs, T0 - 20 * 60_000)
  const r = rig(fs)
  await handleFrame(r.ctx, { rpcId: 'rst-2', op: 'restart_agent' }, { acked: true, askedAtMs: T0 - 5_000 } as any)
  assert.doesNotMatch(JSON.stringify(r.posts), /already_restarted/)
  assert.ok(r.posts.some((p) => p.state === 'running'), 'it went on to restart')
})

test('the sweep hands every frame it deferred the time it was picked up', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const core = readFileSync(join(root, 'lib/watcher-core.mjs'), 'utf8').replace(/\r\n/g, '\n')
  assert.match(core, /handleFrame\(ctx, deferred\.frame, \{ acked: true, askedAtMs: deferred\.atMs \}\)/)
  assert.match(core, /runOwnerRestartJob\(ctx, rpcId, job, \{ askedAtMs \}\)/)
})

test('a daemon draining for an update spends no limit wake: the restart and the wake never meet in one session', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const server = readFileSync(join(root, 'server.ts'), 'utf8').replace(/\r\n/g, '\n')
  const at = server.indexOf('function lookAfterLimit(')
  const body = server.slice(at, server.indexOf('\n}\n', at))
  assert.match(body, /if \(!channelArmed \|\| !lockHeld \|\| updateDrainMode \|\| accountQuestionWaits\(\)\) \{\n\s+limitWake\.standDown\(\)\n\s+return\n\s+\}/)
})
