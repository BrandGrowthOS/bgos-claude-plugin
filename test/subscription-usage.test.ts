import './helpers/real-os-sentinel.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, utimesSync, linkSync, symlinkSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readStreamFrames } from '../lib/stream-json-child.ts'
import { setImmediate as tick } from 'node:timers/promises'

const minute = 60_000
const day = 24 * 60 * minute
const start = Math.floor(Date.now() / 1000) * 1000
const stamp = new Date(start).toISOString()
const id = randomUUID()
const sample = { readAt: stamp, windows: [{ kind: 'week', usedPct: 0, resetAt: null }] }
const usage = () => import('../lib/subscription-usage.mjs')

test('status line projects only observed percentages, model words, reset times and extra usage', async () => {
  const { statusSample } = await usage()
  const resets_at = start / 1000 + 25
  assert.deepEqual(statusSample({
    five_hour: { used_percentage: -1, resets_at }, seven_day: { used_percentage: 109 },
    seven_day_opus: { used_percentage: 12.5 }, seven_day_sonnet: { used_percentage: null },
    seven_day_other: { used_percentage: 80 }, extra_usage: { is_enabled: false, amount: 20 },
  }, stamp), { readAt: stamp, windows: [
    { kind: 'five_hour', usedPct: 0, resetAt: new Date(resets_at * 1000).toISOString() },
    { kind: 'week', usedPct: 100, resetAt: null },
    { kind: 'model', model: 'opus', usedPct: 12.5, resetAt: null },
  ], extraUsage: 'off' })
  assert.deepEqual(statusSample({ seven_day: { used_percentage: 0 } }, stamp), sample)
  assert.equal(statusSample({ five_hour: { used_percentage: null }, seven_day: { used_percentage: '4' } }, stamp), null)
  assert.deepEqual(statusSample({ extra_usage: { is_enabled: true } }, stamp), { readAt: stamp, windows: [], extraUsage: 'on' })
})

test('CLI rate limit events use fractional utilization, actual reset and overage status', async () => {
  const { limitSample } = await usage()
  const resetsAt = start / 1000 + 60
  const resetAt = new Date(resetsAt * 1000).toISOString()
  const info = { status: 'allowed', rateLimitType: 'seven_day', overageStatus: 'allowed', isUsingOverage: false,
    unifiedWindows: { seven_day: { utilization: 0.28, resetsAt } } }
  assert.deepEqual(limitSample(info, stamp), { readAt: stamp, windows: [{ kind: 'week', usedPct: 28, resetAt }], extraUsage: 'on' })
  assert.deepEqual(limitSample({ status: 'rejected', rateLimitType: 'five_hour', resetsAt, overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled' }, stamp),
    { readAt: stamp, windows: [{ kind: 'five_hour', usedPct: 100, resetAt }], limitedUntil: resetAt, extraUsage: 'off' })
  assert.equal(limitSample({ isUsingOverage: false }, stamp), null)
  assert.equal(limitSample({ overageStatus: 'rejected', overageDisabledReason: 'out_of_credits' }, stamp)?.extraUsage, 'unknown')
})

test('switcher usage retains its own read time, real zero and per-window resets', async () => {
  const { switcherSample } = await usage()
  assert.deepEqual(switcherSample({ usage: { short: 9, week: 0, model: 102, resetAt: stamp, readAt: stamp } }), {
    readAt: stamp, windows: [
      { kind: 'five_hour', usedPct: 9, resetAt: null }, { kind: 'week', usedPct: 0, resetAt: stamp },
      { kind: 'model', usedPct: 100, resetAt: null },
    ],
  })
  assert.deepEqual(switcherSample({ usageWindows: { week: { used: 0, resetAt: null }, readAt: stamp } }), sample)
})

test('the newest measured windows keep their observation time and the latest reported extra usage', async () => {
  const { newestSample } = await usage()
  const older = new Date(start - minute).toISOString()
  const oldWindows = { ...sample, readAt: older, extraUsage: 'off' }
  const extraOnly = { windows: [], readAt: new Date(start + minute).toISOString(), extraUsage: 'unknown' }
  for (const readings of [[extraOnly, oldWindows, sample], [sample, oldWindows, extraOnly]]) {
    assert.deepEqual(newestSample(readings), { ...sample, extraUsage: 'unknown' })
  }
  assert.deepEqual(newestSample([sample, oldWindows]), { ...sample, extraUsage: 'off' })
  assert.deepEqual(newestSample([null, { ...extraOnly, readAt: older, extraUsage: 'on' }, extraOnly]), extraOnly)
  assert.equal(newestSample([null]), null)
})

async function rig(status: number, retryAfter?: string, previous: Record<string, number> = {}) {
  const { createUsagePublisher } = await usage()
  let time = start
  const reads: string[] = [], posts: any[] = [], logs: string[] = []
  let saved = previous
  const make = () => createUsagePublisher({
    now: () => time, previous: saved, save: (state: Record<string, number>) => { saved = state },
    post: async (body: object) => { posts.push(body); return { ok: status === 201, status, retryAfter } },
    log: (line: string) => logs.push(line),
  })
  let publish = make()
  const attempt = async (offset: number, key = id) => {
    time = start + offset
    publish(key, () => { reads.push(key); return sample })
    await tick()
  }
  return { reads, posts, logs, attempt, saved: () => saved, restart: () => { publish = make() } }
}

test('each linked subscription gets at most one read and POST every five minutes, across restart', async () => {
  const r = await rig(201)
  await r.attempt(0)
  await r.attempt(minute)
  r.restart()
  await r.attempt(5 * minute - 1)
  assert.deepEqual(r.reads, [id])
  assert.deepEqual(r.posts, [{ subscriptionId: id, provider: 'claude', source: 'helper', ...sample }])
  await r.attempt(5 * minute)
  await r.attempt(5 * minute, randomUUID())
  assert.equal(r.posts.length, 3)
  assert.deepEqual(r.logs, [])
})

for (const [status, retry, minutes] of [
  [403, undefined, 15], [404, undefined, 15], [429, '60', 15], [429, '1800', 30],
  [429, new Date(start + 19 * minute).toUTCString(), 19], [429, 'invalid', 15],
] as const) test(`refusal ${status} uses its quiet period and honours Retry-After (${minutes} minutes)`, async () => {
  const r = await rig(status, retry)
  await r.attempt(0)
  assert.deepEqual(r.logs, status === 404 ? [] : ['Usage post deferred'])
  r.restart()
  await r.attempt(minutes * minute - 1)
  assert.deepEqual(r.reads, [id])
  await r.attempt(minutes * minute)
  assert.equal(r.posts.length, 2)
})

for (const [format, header] of [
  ['seconds', '99999999999'], ['HTTP date', new Date(start + 2 * day).toUTCString()],
  ['overflowing seconds', '9'.repeat(320)],
]) test(`Retry-After in ${format} is capped at one day before saving`, async () => {
  const r = await rig(429, header)
  await r.attempt(0)
  assert.deepEqual(r.saved(), { [id]: start + day })
  await r.attempt(day - 1)
  assert.deepEqual(r.reads, [id])
  await r.attempt(day)
  assert.equal(r.posts.length, 2)
})

test('loading a legacy retry caps the saved deadline across repeated restarts', async () => {
  const r = await rig(201, undefined, { [id]: start + 99999999999 * 1000 })
  await r.attempt(day - 1)
  assert.deepEqual(r.reads, [])
  r.restart()
  await r.attempt(day)
  assert.deepEqual(r.reads, [id])
})

test('overlapping ticks return immediately and never start another read while a post is pending', async () => {
  const { createUsagePublisher } = await usage()
  let finish!: () => void, calls = 0, now = start
  const held = new Promise<void>(done => { finish = done })
  const logs: string[] = []
  const publish = createUsagePublisher({ now: () => now, log: (line: string) => logs.push(line),
    post: async () => { await held; throw Error('private failure detail') } })
  const read = () => { calls++; return sample }
  assert.equal(publish(id, read), undefined)
  await tick()
  now += 20 * minute
  publish(id, read)
  assert.equal(calls, 1)
  finish()
  await tick()
  assert.deepEqual(logs, ['Usage post deferred'])
})

test('the watcher posts the linked signed-in profile over its own pairing and keeps private input local', async t => {
  const { buildRpcClient } = await import('../lib/watcher-core.mjs')
  const { publishSnapshotUsage, usageEventRecorder, readUsageLinks } = await import('../lib/subscription-usage-store.mjs')
  const { createUsagePublisher } = await usage()
  const home = mkdtempSync(join(tmpdir(), 'usage-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, '.bgos-agent', 'helper-accounts')
  const accountId = randomUUID(), unlinked = randomUUID()
  const profile = join(root, accountId)
  const dir = join(profile, 'state', 'usage')
  mkdirSync(dir, { recursive: true })
  const identity = { backendUrl: 'http://localhost', machineId: 'test-machine', pairingId: 1 }
  const link = { accountId, subscriptionId: id }
  const configure = (links: object[]) => writeFileSync(join(root, 'subscription-links.json'), JSON.stringify({ ...identity, links }))
  configure([link, { accountId: unlinked, subscriptionId: id }])
  assert.equal(readUsageLinks(home, identity).size, 0)
  configure([link])
  for (const mismatch of [{ machineId: 'another' }, { pairingId: 2 }, { backendUrl: 'http://other.invalid' }]) {
    assert.equal(readUsageLinks(home, { ...identity, ...mismatch }).size, 0)
  }
  const tap = join(dir, 'last-status.json')
  writeFileSync(tap, JSON.stringify({ private: 'discard', rate_limits: { seven_day: { used_percentage: 0 } } }))
  utimesSync(tap, start / 1000, start / 1000)
  const calls: any[] = [], logs: string[] = []
  let status = 201
  const client = buildRpcClient({ ...identity, token: 'fixture', log: (line: string) => logs.push(line),
    fetch: (async (url: string, opts: any) => {
      calls.push({ url, opts })
      if (status === 0) throw new Error('sensitive backend detail')
      return new Response(null, { status, headers: { 'Retry-After': '2400' } })
    }) as typeof fetch })
  const publish = createUsagePublisher({ post: client.postUsage, log: (line: string) => logs.push(line) })
  publishSnapshotUsage(home, identity, { accounts: [{ id: unlinked, signedIn: true }, { id: accountId, signedIn: false }] }, publish)
  await tick()
  assert.equal(calls.length, 0)
  publishSnapshotUsage(home, identity, { accounts: [{ id: accountId, signedIn: true, label: 'discard' }] }, publish)
  await tick()
  assert.equal(calls[0].url, `http://localhost/api/v1/vault/subscriptions/${id}/usage`)
  assert.equal(calls[0].opts.method, 'POST')
  assert.equal(calls[0].opts.redirect, 'error')
  assert.equal(calls[0].opts.headers['X-BGOS-Pairing'], 'fixture')
  assert.deepEqual(JSON.parse(calls[0].opts.body), { subscriptionId: id, provider: 'claude', source: 'helper', ...sample })
  const record = usageEventRecorder(home, profile)!
  let write: Promise<void> | undefined
  const event = { type: 'rate_limit_event', other: 'discard', rate_limit_info: { overageStatus: 'allowed', other: 'discard' } }
  const frames: string[] = []
  readStreamFrames({
    observeUsage: frame => { write = record(frame) },
    onStdout: receive => {
      receive(JSON.stringify({ type: 'user', rate_limit_info: event.rate_limit_info }) + '\n')
      const line = JSON.stringify(event)
      receive(line.slice(0, 5))
      receive(line.slice(5) + '\n')
    },
    write() {}, end() {}, kill() {}, onExit() {},
  }, frame => frames.push(String(frame.type)))
  assert.deepEqual(frames, ['user', 'rate_limit_event'])
  await write
  const cached = JSON.parse(readFileSync(join(profile, 'usage-event.json'), 'utf8'))
  assert.deepEqual(cached, { readAt: cached.readAt, windows: [], extraUsage: 'on' })
  const eventCalls: any[] = []
  publishSnapshotUsage(home, identity, { accounts: [{ id: accountId, signedIn: true }] },
    (_id: string, read: () => unknown) => eventCalls.push(read()))
  assert.deepEqual(eventCalls, [{ ...sample, extraUsage: 'on' }])
  status = 429
  assert.equal((await client.postUsage({ subscriptionId: id })).retryAfter, '2400')
  status = 0
  assert.equal((await client.postUsage({ subscriptionId: id })).ok, false)
  assert.deepEqual(logs, [])
})

test('profile readers reject linked paths and hard links before reading file contents', async t => {
  const { profileSample } = await import('../lib/subscription-usage-store.mjs')
  const home = mkdtempSync(join(tmpdir(), 'usage-link-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const profile = join(home, '.bgos-agent', 'helper-accounts', randomUUID())
  mkdirSync(profile, { recursive: true })
  const outside = join(home, 'canary.json')
  writeFileSync(outside, JSON.stringify(sample))
  const file = join(profile, 'usage-event.json')
  linkSync(outside, file)
  assert.equal(profileSample(profile, {}), null)
  unlinkSync(file)
  if (process.platform !== 'win32') {
    symlinkSync(outside, file)
    assert.equal(profileSample(profile, {}), null)
  }
})

test('the normal watcher heartbeat and poll finish while the separate usage POST is held', { timeout: 5000 }, async t => {
  const { runWatcher } = await import('../lib/watcher-core.mjs')
  const { nodeFs } = await import('../lib/watcher-bundle.mjs')
  const { watcherCredentialsPath } = await import('../lib/watcher-service.mjs')
  const home = mkdtempSync(join(tmpdir(), 'usage-watcher-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const fs = nodeFs()
  const identity = { backendUrl: 'http://localhost', machineId: 'test-machine', pairingId: 1 }
  const accountId = randomUUID()
  const root = join(home, '.bgos-agent', 'helper-accounts')
  fs.writeFile(watcherCredentialsPath(home), JSON.stringify({ ...identity, token: 'watcher-fixture' }))
  fs.writeFile(join(root, 'registry.json'), JSON.stringify({
    ...identity, version: 1, ownerUserId: 'owner', accounts: [{ id: accountId, label: 'Plan' }], targets: {},
  }))
  fs.writeFile(join(root, 'subscription-links.json'), JSON.stringify({ ...identity, links: [{ accountId, subscriptionId: id }] }))
  fs.writeFile(join(root, accountId, 'state', 'usage', 'last-status.json'), JSON.stringify({ rate_limits: { seven_day: { used_percentage: 42 } } }))
  const tap = join(root, accountId, 'state', 'usage', 'last-status.json')
  utimesSync(tap, start / 1000, start / 1000)
  const calls: string[] = [], bodies: any[] = []
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  t.after(release)
  const code = await runWatcher({
    home, fs, once: true, env: {}, platform: 'darwin', modules: {}, now: () => start,
    listHelperProcesses: async () => ({ ok: true, processes: [] }),
    log: () => {}, pidAlive: () => false, execSync: () => ({ code: 1, stdout: '' }), hasTmux: false,
    accountPorts: { list: () => [], probe: async () => true },
    keepAliveSweep: async () => ({ enabled: false, agents: [], source: 'fixture', showAgentWindows: false }),
    windowsPass: async ({ memory }) => ({ memory, report: { mode: 'none', reason: 'unsupported' } }),
    fetch: (async (url: string, options: any) => {
      const path = new URL(url).pathname
      calls.push(path)
      if (path.endsWith('/usage')) {
        bodies.push(JSON.parse(options.body))
        await pending
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch,
  } as Parameters<typeof runWatcher>[0])
  assert.equal(code, 0)
  assert.ok(calls.includes('/api/v1/integrations/heartbeat'))
  assert.ok(calls.includes('/api/v1/integrations/machine-rpc/pending'))
  assert.deepEqual(bodies, [{ subscriptionId: id, provider: 'claude', source: 'helper', readAt: stamp,
    windows: [{ kind: 'week', usedPct: 42, resetAt: null }] }])
  release()
  await tick()
})
