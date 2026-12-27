import './helpers/real-os-sentinel.ts'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, utimesSync, linkSync, symlinkSync, unlinkSync } from 'node:fs'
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

test('the profile combines tap windows and stream events without saving private input', async t => {
  const { profileSample, usageEventRecorder } = await import('../lib/subscription-usage-store.mjs')
  const home = mkdtempSync(join(tmpdir(), 'usage-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const profile = join(home, '.bgos-agent', 'helper-accounts', randomUUID())
  const dir = join(profile, 'state', 'usage')
  mkdirSync(dir, { recursive: true })
  const tap = join(dir, 'last-status.json')
  writeFileSync(tap, JSON.stringify({ private: 'discard', rate_limits: { seven_day: { used_percentage: 0 } } }))
  utimesSync(tap, start / 1000, start / 1000)
  assert.deepEqual(profileSample(profile, {}), sample)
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
  assert.deepEqual(profileSample(profile, {}), { ...sample, extraUsage: 'on' })
})

test('local readings expire after ten minutes, including extra usage beside fresh windows', async t => {
  const { profileSample } = await import('../lib/subscription-usage-store.mjs')
  const home = mkdtempSync(join(tmpdir(), 'usage-expiry-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const profile = join(home, '.bgos-agent', 'helper-accounts', randomUUID())
  const dir = join(profile, 'state', 'usage')
  mkdirSync(dir, { recursive: true })
  const event = { readAt: stamp, windows: [], extraUsage: 'on' }
  writeFileSync(join(profile, 'usage-event.json'), JSON.stringify(event))
  const end = start + 10 * minute
  assert.deepEqual(profileSample(profile, {}, end - 1), event)
  assert.equal(profileSample(profile, {}, end), null)
  const tap = join(dir, 'last-status.json')
  writeFileSync(tap, JSON.stringify({ rate_limits: { seven_day: { used_percentage: 0 } } }))
  utimesSync(tap, end / 1000, end / 1000)
  assert.deepEqual(profileSample(profile, {}, end), { ...sample, readAt: new Date(end).toISOString() })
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

const vault = '/api/v1/vault/subscriptions'
const linked = { subscriptionId: id, provider: 'claude', accountLabel: 'Plan' }

// Fake the service at fetch and the CLI at its sign-in probe. Use the actual
// registry, snapshot, watcher loop, RPC client, profile files and restart state.
async function computer(t: TestContext, platform = 'darwin') {
  const { runWatcher } = await import('../lib/watcher-core.mjs')
  const { nodeFs, watcherHome, watcherStatePath } = await import('../lib/watcher-bundle.mjs')
  const { watcherCredentialsPath } = await import('../lib/watcher-service.mjs')
  const home = mkdtempSync(join(tmpdir(), 'usage-watcher-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const fs = nodeFs()
  const identity = { backendUrl: 'https://example.invalid', machineId: randomUUID(), pairingId: 1 }
  const accounts = [{ id: randomUUID(), label: 'Other' }, { id: randomUUID(), label: linked.accountLabel }]
  const root = join(home, '.bgos-agent', 'helper-accounts')
  const signedOut = new Set<string>()
  const seats = accounts.map(() => randomUUID() as string | null)
  const key = (index: number) => createHash('sha256').update(JSON.stringify(accounts[index]!.id)).digest('hex')
  const deadline = (index: number) => join(watcherHome(home), 'usage-' + key(index) + '.json')
  const probes: { at: number, dir: string }[] = []
  const calls: { path: string, at: number, options: any }[] = []
  const logs: string[] = []
  const server = {
    status: 200, postStatus: 201, heartbeatStatus: 200, retryAfter: '', links: [linked] as unknown[],
    holdGet: Promise.resolve(), holdPost: Promise.resolve(),
    cliVersion: '2.1.353',
    statusRead: async (_dir: string) => {},
    names: 'account' as 'account' | 'seat' | 'both',
    org: '', // Set to move an account to another seat.
    post: (_body: string): Response | undefined => undefined,
    usage: async (_dir: string, _options: any): Promise<any> => ({}),
    onPoll: (_at: number) => {},
    advance: async (_to: number) => {},
    accept: (_path: string, _body: string | undefined) => true,
  }
  let time = start
  const save = () => {
    fs.writeFile(watcherCredentialsPath(home), JSON.stringify({ ...identity, token: 'watcher-fixture' }))
    fs.writeFile(join(root, 'registry.json'), JSON.stringify({
      ...identity, version: 1, ownerUserId: 'owner', accounts, targets: {},
    }))
  }
  // The heartbeat shows only windows with a reset still to come.
  const measure = (minutes: number, resets_at?: number) => {
    for (const [index, account] of accounts.entries()) {
      const tap = join(root, account.id, 'state', 'usage', 'last-status.json')
      fs.writeFile(tap, JSON.stringify({
        private: home, email: 'discard@example.invalid',
        rate_limits: { seven_day: { used_percentage: index ? 42 : 91, resets_at } },
      }))
      const seconds = (start + minutes * minute) / 1000
      utimesSync(tap, seconds, seconds)
    }
  }
  measure(0)
  // Each call starts a new watcher over the same home. Multiple beats in
  // one call advance the clock at the long poll without restarting it.
  const run = async (...beats: number[]) => {
    save()
    time = start + beats.shift()! * minute
    const once = beats.length === 0
    const stop = new Error('end of fake polls')
    const loop = runWatcher({
      home, fs, once, env: {}, platform, modules: {}, now: () => time,
      log: line => logs.push(line), pidAlive: () => false, execSync: () => ({ code: 1, stdout: '' }), hasTmux: false,
      sleep: async () => { throw stop },
      accountPorts: {
        list: () => [],
        exec: async (_file: string, args: string[], { env }: any) => {
          if (args.includes('--version')) return { stdout: server.cliVersion }
          const dir = env.CLAUDE_CONFIG_DIR
          await server.statusRead(dir)
          const index = accounts.findIndex(a => join(root, a.id) === dir)
          const name = {
            ...(server.names !== 'account' && { orgId: server.org || seats[index], email: 'seat@example.invalid' }),
            ...(server.names !== 'seat' && { accountUuid: seats[index] }),
          }
          return { stdout: JSON.stringify({ loggedIn: !signedOut.has(dir), authMethod: 'claude.ai', ...name }) }
        },
        requestUsage: async ({ env, ...options }: any) => {
          probes.push({ at: (time - start) / minute, dir: env.CLAUDE_CONFIG_DIR })
          return server.usage(env.CLAUDE_CONFIG_DIR, options)
        },
      },
      keepAliveSweep: async () => ({ enabled: false, agents: [], source: 'fixture', showAgentWindows: false }),
      windowsPass: async ({ memory }) => ({ memory, report: { mode: 'none', reason: 'unsupported' } }),
      fetch: (async (url: string, options: any) => {
        const path = new URL(url).pathname
        calls.push({ path, at: (time - start) / minute, options })
        const headers = { 'Retry-After': server.retryAfter }
        if (path.endsWith('/heartbeat')) return new Response('{}', { status: server.heartbeatStatus })
        if (path === vault + '/usage-links') {
          await server.holdGet
          if (!server.accept(path, options.body)) return new Response(null, { status: 429 })
          return new Response(JSON.stringify({ links: server.links }), { status: server.status, headers })
        }
        if (path.endsWith('/usage')) {
          await server.holdPost
          if (!server.accept(path, options.body)) return new Response(null, { status: 429 })
          return server.post(options.body) ?? new Response(null, { status: server.postStatus, headers })
        }
        if (path.endsWith('/pending')) {
          await tick()
          server.onPoll((time - start) / minute)
          if (beats.length) {
            const to = start + beats.shift()! * minute
            await server.advance(to)
            time = to
          }
          else if (!once) return new Response(null, { status: 503 })
        }
        return new Response('{}')
      }) as typeof fetch,
    } as Parameters<typeof runWatcher>[0])
    if (once) assert.equal(await loop, 0)
    else await assert.rejects(loop, stop)
    await tick()
  }
  const reads = () => calls.filter(c => c.path.endsWith('/usage-links')).map(c => c.at)
  const posts = () => calls.filter(c => c.path.endsWith('/usage'))
  // The linked account's windows in every heartbeat, with the minute of each.
  const shown = () => calls.filter(c => c.path.endsWith('/heartbeat'))
    .map(c => [c.at, JSON.parse(c.options.body).env.watcherHealth.helperAccounts.accounts[1].usageWindows?.week.used])
  return { shown, identity, accounts, seats, root, fs, probes, calls, logs, server, measure, run, reads, posts, key, deadline,
    setTime: (at: number) => { time = at },
    saveState: (state: object) => fs.writeFile(watcherStatePath(home), JSON.stringify(state)),
    signOut: (index: number) => signedOut.add(join(root, accounts[index]!.id)),
    signIn: (index: number) => signedOut.delete(join(root, accounts[index]!.id)),
    state: () => readFileSync(watcherStatePath(home), 'utf8') }
}

test('the watcher discovers after reporting both accounts and posts only the linked profile, even across restart', async t => {
  const c = await computer(t)
  await c.run(0, 1, 4)
  assert.deepEqual(c.reads(), [0])
  assert.equal(c.calls[0]!.path, '/api/v1/integrations/heartbeat')
  const snapshot = JSON.parse(c.calls[0]!.options.body).env.watcherHealth.helperAccounts
  assert.deepEqual(snapshot.accounts.map(({ id, label }: any) => ({ id, label })), c.accounts)
  assert.equal(c.posts().length, 1)
  const post = c.posts()[0]!
  assert.equal(post.path, vault + '/' + id + '/usage')
  assert.equal(post.options.method, 'POST')
  assert.equal(post.options.redirect, 'error')
  assert.equal(post.options.headers['X-BGOS-Pairing'], 'watcher-fixture')
  assert.deepEqual(JSON.parse(post.options.body), { subscriptionId: id, provider: 'claude', source: 'helper', readAt: stamp,
    windows: [{ kind: 'week', usedPct: 42, resetAt: null }] })
  assert.doesNotMatch(c.state(), /watcher-fixture|Plan|Other|accountLabel|discard/)
  assert.doesNotMatch(c.logs.join('\n'), /watcher-fixture|Plan|Other|accountLabel|discard/)
  c.measure(5)
  await c.run(5, 6)
  c.measure(10)
  await c.run(10, 14)
  c.server.links = []
  await c.run(15, 20)
  assert.deepEqual(c.reads(), [0, 5, 10, 15, 20])
  assert.deepEqual(c.posts().map(p => p.at), [0, 5, 10])
})

test('an account change refreshes discovery early, sign-out and duplicate labels cannot reuse a match', async t => {
  const c = await computer(t)
  c.server.links = []
  await c.run(0)
  c.server.links = [linked]
  c.accounts[0]!.label = 'New'
  await c.run(0.5)
  assert.deepEqual(c.reads(), [0])
  await c.run(1)
  c.accounts[0]!.label = 'Plan'
  c.signOut(0)
  await c.run(6)
  c.accounts[0]!.label = 'Other'
  c.signOut(1)
  c.measure(7)
  await c.run(7, 12)
  assert.deepEqual(c.reads(), [0, 1, 6, 7, 12])
  assert.deepEqual(c.posts().map(p => p.at), [1])
})

test('a repeated label, even on two signed-in accounts, is never guessed', async t => {
  const c = await computer(t)
  c.accounts[0]!.label = c.accounts[1]!.label
  await c.run(0, 5)
  assert.deepEqual(c.reads(), [0, 5])
  assert.deepEqual(c.posts(), [])
  assert.deepEqual(c.probes, [])
})

test('malformed, conflicting, inexact and non-Claude links cannot choose a profile', async t => {
  const c = await computer(t)
  for (const [index, links] of [
    [null, { ...linked, provider: 'codex' }, { ...linked, accountLabel: 'plan', subscriptionId: randomUUID() }],
    [linked, { ...linked, subscriptionId: randomUUID() }],
    [linked, { ...linked, accountLabel: 'Other' }],
    [{ ...linked, subscriptionId: '../private' }],
  ].entries()) {
    c.server.links = links
    c.measure(index * 15)
    await c.run(index * 15)
  }
  assert.deepEqual(c.reads(), [0, 15, 30, 45])
  assert.deepEqual(c.posts(), [])
})

for (const [status, retryAfter, wait] of [
  [404, '', 60], [429, '1800', 30], [429, '60', 15], [429, new Date(start + 20 * minute).toUTCString(), 20],
] as const) test('link discovery waits ' + wait + ' minutes after ' + status + ' across account changes and restart', async t => {
  const c = await computer(t)
  Object.assign(c.server, { status, retryAfter })
  await c.run(0)
  c.server.status = 200
  c.accounts[0]!.label = 'New'
  await c.run(1, wait - 1)
  assert.deepEqual(c.reads(), [0])
  assert.deepEqual(c.posts(), [])
  c.measure(wait)
  await c.run(wait)
  assert.deepEqual(c.reads(), [0, wait])
  assert.equal(c.posts().length, 1)
})

test('a refused POST backs off independently of discovery through a restart', async t => {
  const c = await computer(t)
  Object.assign(c.server, { postStatus: 429, retryAfter: '1200' })
  await c.run(0)
  c.measure(15)
  await c.run(5, 15, 19, 20)
  assert.deepEqual(c.reads(), [0, 5, 15, 20])
  assert.deepEqual(c.posts().map(p => p.at), [0, 20])
})

for (const change of [
  { pairingId: 2 }, { backendUrl: 'https://other.invalid' }, { machineId: randomUUID() },
]) test('a change to ' + Object.keys(change)[0] + ' invalidates discovery until the next successful heartbeat', async t => {
  const c = await computer(t)
  await c.run(0)
  Object.assign(c.identity, change)
  c.server.heartbeatStatus = 503
  await c.run(5)
  c.server.heartbeatStatus = 200
  c.server.links = []
  await c.run(6)
  assert.deepEqual(c.reads(), [0, 6])
  assert.deepEqual(c.posts().map(p => p.at), [0])
})

for (const platform of ['darwin', 'linux', 'win32']) test('an idle profile ages out without inventing a reading on ' + platform, async t => {
  const c = await computer(t, platform)
  c.measure(-11)
  await c.run(0, 5)
  assert.deepEqual(c.reads(), [0, 5])
  assert.deepEqual(c.posts(), [])
  assert.deepEqual(c.probes.map(p => p.at), [0, 5])
  c.measure(9)
  await c.run(10)
  assert.equal(JSON.parse(c.posts()[0]!.options.body).readAt, new Date(start + 9 * minute).toISOString())
})

for (const held of ['holdGet', 'holdPost'] as const) test('heartbeat and poll continue during ' + held, { timeout: 5000 }, async t => {
  const c = await computer(t)
  let release!: () => void
  c.server[held] = new Promise<void>(done => { release = done })
  t.after(release)
  await c.run(0, 1, 4)
  assert.deepEqual(c.reads(), [0])
  assert.equal(c.calls.filter(c => c.path.endsWith('/heartbeat')).length, 3)
  assert.equal(c.calls.filter(c => c.path.endsWith('/pending')).length, 3)
  assert.equal(c.posts().length, held === 'holdPost' ? 1 : 0)
  release()
  await tick()
  assert.equal(c.posts().length, 1, 'the same signed-in profile is still eligible after another heartbeat')
})

test('a late link response cannot authorize a post after sign-out', { timeout: 5000 }, async t => {
  const c = await computer(t)
  let release!: () => void
  c.server.holdGet = new Promise<void>(done => { release = done })
  t.after(release)
  c.server.onPoll = at => {
    if (at === 0) c.signOut(1)
    else release()
  }
  await c.run(0, 2)
  assert.deepEqual(c.reads(), [0])
  assert.deepEqual(c.posts(), [])
  await c.run(5)
  assert.deepEqual(c.reads(), [0, 5])
  assert.deepEqual(c.posts(), [])
})

test('a slow lookup rechecks the snapshot even if the newer heartbeat failed', async t => {
  const c = await computer(t)
  let release!: () => void
  c.server.holdGet = new Promise<void>(done => { release = done })
  t.after(release)
  c.server.onPoll = at => {
    if (at === 0) {
      c.server.heartbeatStatus = 503
      c.signOut(1)
    } else release()
  }
  await c.run(0, 2)
  assert.deepEqual(c.reads(), [0])
  assert.equal(c.calls.filter(c => c.path.endsWith('/heartbeat')).length, 2)
  const state = JSON.parse(c.state())
  assert.equal(state.lastHeartbeatOk, false)
  assert.equal(state.usageDiscovery.targets, null, 'the reply cannot be cached for the old snapshot')
  assert.deepEqual(c.posts(), [])
  assert.deepEqual(c.probes, [])
})

test('a swap and removal in the Vault apply before the very next round of posts', async t => {
  const c = await computer(t)
  const other = { ...linked, subscriptionId: randomUUID(), accountLabel: 'Other' }
  c.server.links = [linked, other]
  await c.run(0)
  c.server.links = [{ ...linked, accountLabel: 'Other' }, { ...other, accountLabel: 'Plan' }]
  c.measure(5)
  await c.run(5)
  c.server.links = []
  c.measure(10)
  await c.run(10)
  assert.deepEqual(c.reads(), [0, 5, 10])
  assert.deepEqual(c.posts().map(p => {
    const body = JSON.parse(p.options.body)
    return [p.at, body.subscriptionId, body.windows[0].usedPct]
  }), [[0, other.subscriptionId, 91], [0, id, 42], [5, id, 91], [5, other.subscriptionId, 42]])
  assert.deepEqual(c.probes, [])
})

test('one failed lookup can use the previous match, two discard it across restarts', async t => {
  const c = await computer(t)
  await c.run(0)
  c.server.status = 503
  for (const time of [5, 10, 15]) {
    c.measure(time)
    await c.run(time)
  }
  assert.equal(JSON.parse(c.state()).usageDiscovery.targets, null)
  c.server.status = 200
  c.measure(20)
  await c.run(20)
  assert.deepEqual(c.reads(), [0, 5, 10, 15, 20])
  assert.deepEqual(c.posts().map(p => p.at), [0, 5, 20])
})

test('a refused lookup drops the previous match at once', async t => {
  const c = await computer(t)
  await c.run(0)
  c.server.status = 403
  c.measure(5)
  await c.run(5)
  assert.deepEqual(c.reads(), [0, 5])
  assert.deepEqual(c.posts().map(p => p.at), [0])
})

for (const restart of [true, false]) for (const [ahead, status, retryAfter, wait] of [
  [180, 403, '', 15], [180, 429, '', 15], [180, 429, '60', 15], [180, 404, '', 60],
  [30 * day / minute, 429, '', 15], [30 * day / minute, 429, '1800', day / minute],
] as const) test(`a lookup refused ${status} ${retryAfter} with the clock ${ahead} minutes ahead waits ${wait} after correction, restart ${restart}`, async t => {
  const c = await computer(t)
  Object.assign(c.server, { status, retryAfter })
  c.measure(wait)
  c.server.advance = async () => { c.server.status = 200 }
  if (restart) {
    await c.run(ahead)
    c.server.status = 200
    await c.run(0)
    await c.run(wait - 1, wait)
  } else await c.run(ahead, 0, wait - 1, wait)
  assert.deepEqual(c.reads(), [ahead, wait])
  assert.deepEqual(c.posts().map(p => p.at), [wait])
})

test('the same link stays blocked after a different account, even after a restart or missing token', async t => {
  const c = await computer(t)
  const original = c.seats[1]!
  const reset = (start + day) / 1000
  c.measure(0, reset)
  await c.run(0)
  const token ='account:' + createHash('sha256').update('account:' + original).digest('hex').slice(0, 32)
  const digest = createHash('sha256').update(JSON.stringify(token)).digest('hex')
  assert.ok(c.state().includes(digest))
  assert.ok(!c.state().includes(token))
  c.seats[1] = null
  c.measure(5, reset)
  await c.run(5)
  c.seats[1] = randomUUID()
  c.measure(6, reset)
  await c.run(6, 11)
  c.server.status = 503
  c.measure(16, reset)
  await c.run(16, 21)
  c.server.status = 200
  c.seats[1] = original
  c.measure(22, reset)
  await c.run(22, 27)
  assert.deepEqual(c.posts().map(p => p.at), [0])
  assert.deepEqual(c.probes, [])
  assert.deepEqual(c.shown(), [[0, 42], ...[5, 6, 11, 16, 21, 22, 27].map(at => [at, undefined])])
  for (const value of [original, token, digest]) {
    assert.ok(!JSON.stringify(c.calls).includes(value))
    assert.ok(!JSON.stringify(c.logs).includes(value))
  }
  c.server.links = []
  await c.run(32)
  c.server.links = [linked]
  c.measure(37)
  await c.run(37)
  assert.deepEqual(c.posts().map(p => p.at), [0, 37])
})

test('relinking after a switch cannot reuse a tap or event from the earlier account', async t => {
  const c = await computer(t)
  await c.run(0)
  c.seats[1] = randomUUID()
  const changed = { ...linked, subscriptionId: randomUUID() }
  c.server.links = [changed]
  writeFileSync(join(c.root, c.accounts[1]!.id, 'usage-event.json'), JSON.stringify({ ...sample, extraUsage: 'on' }))
  c.server.usage = async () => ({ sample })
  await c.run(1)
  assert.deepEqual(c.posts().map(p => p.at), [0])
  assert.deepEqual(c.probes.map(p => p.at), [1])
  c.measure(6)
  await c.run(6)
  const posted = JSON.parse(c.posts()[1]!.options.body)
  assert.equal(posted.subscriptionId, changed.subscriptionId)
  assert.equal(posted.extraUsage, undefined)
  assert.equal(posted.windows[0].usedPct, 42)
})

test('a link missing only during sign-out does not clear the account binding', async t => {
  const c = await computer(t)
  await c.run(0)
  c.signOut(1)
  c.server.links = []
  await c.run(1)
  c.signIn(1)
  c.seats[1] = randomUUID()
  c.server.links = [linked]
  c.measure(5)
  await c.run(5, 10)
  assert.deepEqual(c.posts().map(p => p.at), [0])
  assert.deepEqual(c.probes, [])
})

test('the CLI cannot refresh the clock on an expired reading or post a future reading', async t => {
  const c = await computer(t)
  c.measure(-12)
  c.server.usage = async () => ({ sample: { ...sample, readAt: new Date(start - 10 * minute).toISOString() } })
  await c.run(0)
  c.server.usage = async () => ({ sample: { ...sample, readAt: new Date(start + 10 * minute).toISOString() } })
  await c.run(5)
  assert.deepEqual(c.probes.map(p => p.at), [0, 5])
  assert.deepEqual(c.posts(), [])
})

test('idle linked logins each get their own measurement and fresh ones skip the CLI', async t => {
  const c = await computer(t)
  const other = { ...linked, subscriptionId: randomUUID(), accountLabel: 'Other' }
  c.server.links = [linked, other]
  c.measure(-2)
  await c.run(0)
  assert.deepEqual(c.probes, [])
  const dirs = c.accounts.map(a => join(c.root, a.id))
  c.server.usage = async dir => ({ sample: { readAt: new Date(start + 5 * minute).toISOString(),
    windows: [{ kind: 'week', usedPct: dirs.indexOf(dir) + 1, resetAt: null }] } })
  await c.run(5, 6)
  assert.deepEqual(c.probes, dirs.map(dir => ({ dir, at: 5 })))
  assert.deepEqual(c.posts().filter(p => p.at === 5).map(p => {
    const body = JSON.parse(p.options.body)
    return [body.subscriptionId, body.windows[0].usedPct]
  }), [[other.subscriptionId, 1], [id, 2]])
})

test('a refusal rests the login across relinking and restarts, preserving honest fallback times', async t => {
  const c = await computer(t)
  c.measure(-6)
  c.server.usage = async () => ({ refused: true })
  await c.run(0)
  assert.equal(JSON.parse(c.posts()[0]!.options.body).readAt, new Date(start - 6 * minute).toISOString())
  c.server.links = [{ ...linked, subscriptionId: randomUUID() }]
  c.accounts[0]!.label = 'New'
  await c.run(1, 6)
  await c.run(11, 16)
  assert.deepEqual(c.probes.map(p => p.at), [0, 16])
  assert.deepEqual(c.posts().map(p => p.at), [0, 1])
})

test('a new link cannot start the same login again within five minutes, even after failure', async t => {
  const c = await computer(t)
  c.measure(-7)
  c.server.usage = async () => { throw new Error('private detail') }
  await c.run(0)
  c.accounts[0]!.label = 'New'
  c.server.links = [{ ...linked, subscriptionId: randomUUID() }]
  await c.run(1, 6)
  assert.deepEqual(c.probes.map(p => p.at), [0, 6])
  assert.deepEqual(c.posts().map(p => p.at), [0, 1])
  assert.doesNotMatch(c.logs.join(' '), /private detail/)
})

test('an unsupported request is logged once for all logins until the CLI changes version', async t => {
  const c = await computer(t)
  c.server.links = [linked, { ...linked, accountLabel: 'Other', subscriptionId: randomUUID() }]
  c.measure(-12)
  c.server.usage = async () => ({ unsupported: true })
  await c.run(0, 5)
  await c.run(10)
  assert.equal(c.logs.filter(s => s.includes('get_usage')).length, 1)
  assert.deepEqual(c.probes.map(p => p.at), [0])
  c.server.cliVersion = '2.1.354'
  c.server.usage = async () => ({ sample: { ...sample, readAt: new Date(start + 15 * minute).toISOString() } })
  await c.run(15)
  assert.deepEqual(c.probes.map(p => p.at), [0, 15, 15])
  assert.equal(c.posts().length, 2)
})

for (const answer of ['sample', 'no limits']) test('one unsupported reply cannot silence a version that gave ' + answer, async t => {
  const c = await computer(t)
  c.measure(-12)
  c.server.usage = async () => answer === 'sample' ? { sample } : { noLimits: true }
  await c.run(0)
  c.server.links.push({ ...linked, accountLabel: 'Other', subscriptionId: randomUUID() })
  c.server.usage = async (dir, { now }) => dir === c.probes[0]!.dir
    ? { sample: { ...sample, readAt: new Date(now()).toISOString() } }
    : { unsupported: true }
  await c.run(5)
  await c.run(10)
  assert.deepEqual(c.posts().filter(p => p.at > 0).map(p => p.at), [5, 10])
  assert.equal(c.logs.some(s => s.includes('does not support')), false)
  assert.deepEqual(c.probes.filter(p => p.dir !== c.probes[0]!.dir).map(p => p.at), [5], 'the login that was refused rests')
  c.server.cliVersion = '2.1.354'
  c.server.usage = async () => ({ unsupported: true })
  await c.run(15, 20)
  assert.equal(c.logs.filter(s => s.includes('does not support')).length, 1)
  assert.equal(c.probes.at(-1)?.at, 15)
})

test('a later answer from another login lifts an unsupported version', async t => {
  const c = await computer(t)
  c.server.links.push({ ...linked, accountLabel: 'Other', subscriptionId: randomUUID() })
  c.measure(-12)
  const other = join(c.root, c.accounts[0]!.id)
  let release!: () => void
  const held = new Promise<void>(done => { release = done })
  t.after(release)
  c.server.usage = async (dir, { now }) => {
    if (now() === start) return {}
    if (dir === other) return { unsupported: true }
    await held
    return { sample: { ...sample, readAt: new Date(now()).toISOString() } }
  }
  await c.run(0, 5)
  assert.equal(JSON.parse(c.state()).usageProbes.unsupported, c.server.cliVersion)
  release()
  await tick()
  await c.run(10)
  assert.deepEqual(c.probes.map(p => p.at), [0, 0, 5, 5, 10, 10])
})

test('a refusal after an account switch does not rest the new account', async t => {
  const c = await computer(t)
  c.measure(-12)
  c.server.usage = async () => {
    c.seats[1] = randomUUID()
    return { refused: true }
  }
  await c.run(0)
  c.server.links = [{ ...linked, subscriptionId: randomUUID() }]
  c.server.usage = async () => ({})
  await c.run(5)
  assert.deepEqual(c.probes.map(p => p.at), [0, 5])
})

for (const name of ['usage-event.json', join('state', 'usage', 'last-status.json')]) {
  test('a damaged ' + name + ' counts as no reading, so an idle plan is still measured', async t => {
    const c = await computer(t)
    c.measure(-12)
    writeFileSync(join(c.root, c.accounts[1]!.id, name), '{"windows":')
    c.server.usage = async (_dir, { now }) => ({ sample: { ...sample, readAt: new Date(now()).toISOString() } })
    await c.run(0, 5, 10)
    assert.deepEqual(c.probes.map(p => p.at), [0, 5, 10])
    assert.deepEqual(c.posts().map(p => p.at), [0, 5, 10])
  })
}

test('a sign-out during a slow usage request prevents posting, without delaying heartbeats', async t => {
  const c = await computer(t)
  c.measure(-12)
  let release!: () => void
  const hold = new Promise<void>(done => { release = done })
  t.after(release)
  c.server.usage = async () => { await hold; return { sample } }
  c.server.onPoll = at => {
    if (at === 0) c.signOut(1)
    else release()
  }
  await c.run(0, 2)
  assert.deepEqual(c.probes.map(p => p.at), [0])
  assert.equal(c.calls.filter(c => c.path.endsWith('/heartbeat')).length, 2)
  assert.deepEqual(c.posts(), [])
})

test('a probe starts just beyond two minutes, keeping the fallback observation time', async t => {
  const c = await computer(t)
  c.measure(-2 - 1 / 60)
  await c.run(0)
  assert.deepEqual(c.probes.map(p => p.at), [0])
  assert.equal(JSON.parse(c.posts()[0]!.options.body).readAt, new Date(start - 121_000).toISOString())
})

for (const retry of ['same', 'different', 'failed']) test('a failed sign-in check gets one more try, then ' + retry, async t => {
  const c = await computer(t)
  c.measure(-4)
  let checks = 0
  c.server.usage = async () => {
    c.server.statusRead = async () => {
      if (++checks === 1 || retry === 'failed') throw Error('unavailable')
      if (retry === 'different') c.seats[1] = randomUUID()
    }
    return { sample }
  }
  await c.run(0)
  assert.equal(checks, 2)
  assert.equal(c.probes.length, 1)
  assert.deepEqual(c.posts().map(p => JSON.parse(p.options.body).readAt), retry === 'same' ? [stamp] : [])
})

for (const change of ['switch', 'signed out', 'unknown', 'failed'] as const) {
  test('a new status check after the probe suppresses the answer and fallback when ' + change, async t => {
    const c = await computer(t)
    c.measure(-6)
    const original = c.seats[1]!
    c.server.usage = async () => {
      if (change === 'switch') c.seats[1] = randomUUID()
      if (change === 'signed out') c.signOut(1)
      if (change === 'unknown') c.seats[1] = null
      if (change === 'failed') c.server.statusRead = async () => { throw Error('unavailable') }
      return change === 'failed' ? {} : { sample }
    }
    await c.run(0)
    assert.equal(c.probes.length, 1)
    assert.deepEqual(c.posts(), [])
    if (change === 'switch') {
      c.seats[1] = original
      c.measure(5)
      await c.run(5)
      assert.deepEqual(c.posts(), [], 'the observed switch blocks the old link across a restart')
    }
  })
}

test('the background post waits for the new sign-in check while heartbeats and polls continue', { timeout: 5000 }, async t => {
  const c = await computer(t)
  c.measure(-12)
  let release!: () => void
  const held = new Promise<void>(done => { release = done })
  t.after(release)
  let checking = false
  c.server.usage = async dir => {
    c.server.statusRead = async profile => {
      if (dir === profile) { checking = true; await held }
    }
    return { sample }
  }
  await c.run(0, 1)
  assert.equal(c.calls.filter(call => call.path.endsWith('/heartbeat')).length, 2)
  assert.equal(c.calls.filter(call => call.path.endsWith('/pending')).length, 2)
  assert.ok(checking)
  assert.deepEqual(c.posts(), [])
  release()
  await tick()
  assert.equal(c.posts().length, 1)
})

test('a switch seen only after the probe also dates the measurements allowed after relinking', async t => {
  const c = await computer(t)
  const original = c.seats[1]!
  c.measure(-12)
  c.server.usage = async () => {
    c.seats[1] = randomUUID()
    return { sample }
  }
  await c.run(0)
  c.measure(0)
  c.seats[1] = original
  c.accounts[0]!.label = 'Updated'
  c.server.links = [{ ...linked, subscriptionId: randomUUID() }]
  await c.run(1)
  assert.deepEqual(c.reads(), [0, 1])
  assert.deepEqual(c.posts(), [], 'the tap from the intervening account must not follow the new link')
  c.measure(6)
  await c.run(6)
  assert.deepEqual(c.posts().map(p => p.at), [6])
})

test('discovery waits for an unfinished sign-in refresh even when the heartbeat used the previous snapshot', async t => {
  const c = await computer(t)
  let release!: () => void
  const held = new Promise<void>(done => { release = done })
  t.after(release)
  c.server.onPoll = at => {
    if (at !== 0) return
    c.server.statusRead = async () => held
    c.signOut(1)
  }
  await c.run(0, 5)
  assert.equal(c.calls.filter(call => call.path.endsWith('/heartbeat')).length, 2)
  assert.deepEqual(c.reads(), [0])
  release()
  await tick()
  assert.deepEqual(c.posts().map(p => p.at), [0])
  assert.deepEqual(c.probes, [])
})

const reported = (c: Awaited<ReturnType<typeof computer>>) => c.calls.filter(call => call.path.endsWith('/heartbeat'))
  .map(call => JSON.parse(call.options.body).env.watcherHealth.helperAccounts?.accounts.map((a: any) => [a.label, a.signedIn, a.signInRead]))
const unreadable = async () => { throw Object.assign(new Error('fake'), { code: 'ETIMEDOUT' }) }

test('a restarted Helper reports its saved logins by their last answers until its first check is through', async t => {
  const c = await computer(t)
  c.signOut(0)
  let release!: () => void
  const held = new Promise<void>(done => { release = done })
  t.after(release)
  c.server.statusRead = async () => held
  await c.run(0)
  c.server.statusRead = async () => {}
  await c.run(1)
  c.server.statusRead = async () => held
  await c.run(2)
  assert.deepEqual(reported(c), [
    undefined, // Nothing was ever read here, and an older server would call that signed out.
    [['Other', false, 'read'], ['Plan', true, 'read']],
    [['Other', false, 'not_yet'], ['Plan', true, 'not_yet']],
  ])
  assert.deepEqual(c.reads(), [1], 'only a finished check starts a usage round')
})

test('a login whose sign in cannot be read is reported as it last was, posts no usage and settles no link', async t => {
  const c = await computer(t)
  await c.run(0)
  c.server.statusRead = unreadable
  const relinked = { ...linked, subscriptionId: randomUUID() }
  c.server.links = [relinked]
  c.measure(6)
  await c.run(6)
  assert.deepEqual(reported(c).at(-1), [['Other', true, 'failed'], ['Plan', true, 'failed']])
  assert.deepEqual(c.posts().map(p => p.at), [0])
  // Another account signed in while nothing could be read. The owner's new link is for that one.
  c.server.statusRead = async () => {}
  c.seats[1] = randomUUID()
  c.measure(12)
  await c.run(12)
  assert.deepEqual(c.posts().map(p => [p.at, p.path]), [[0, `${vault}/${id}/usage`], [12, `${vault}/${relinked.subscriptionId}/usage`]])
})

test('only consecutive no-limits replies rest the login, across restarts', async t => {
  const c = await computer(t)
  c.measure(-12)
  c.server.usage = async () => ({ noLimits: true })
  await c.run(0)
  await c.run(5)
  await c.run(10, 15, 20)
  assert.deepEqual(c.probes.map(p => p.at), [0, 5, 20])
  c.server.usage = async () => ({})
  await c.run(25)
  c.server.usage = async () => ({ noLimits: true })
  await c.run(30, 35, 40)
  assert.deepEqual(c.probes.map(p => p.at), [0, 5, 20, 25, 30, 35])
})

test('a no-limits reply on a different account cannot complete the previous pair', async t => {
  const c = await computer(t)
  c.measure(-12)
  c.server.usage = async () => ({ noLimits: true })
  await c.run(0)
  c.seats[1] = randomUUID()
  c.server.links = [{ ...linked, subscriptionId: randomUUID() }]
  await c.run(5, 10, 15)
  assert.deepEqual(c.probes.map(p => p.at), [0, 5, 10])
})

test('two watchers with the same home share one start per login for the full five minutes', async t => {
  const c = await computer(t)
  c.measure(-12)
  await Promise.all([c.run(0), c.run(0)])
  assert.deepEqual(c.probes.map(p => p.at), [0])
  await Promise.all([c.run(5), c.run(5)])
  assert.deepEqual(c.probes.map(p => p.at), [0, 5])
})

test('an interrupted state write leaves the complete account block and schedule in place', async t => {
  const c = await computer(t)
  c.measure(-12)
  await c.run(0)
  c.seats[1] = randomUUID()
  await c.run(1)
  const before = c.state()
  assert.ok(before.includes('"blocked": true'))
  assert.ok(before.includes('"usageProbes"'))
  const write = c.fs.writeFile
  const interrupted: string[] = []
  c.fs.writeFile = (file, value, opts) => {
    if (file.includes('state.json')) {
      interrupted.push(file)
      write(file, value.slice(0, 12), opts)
      throw Error('interrupted')
    }
    write(file, value, opts)
  }
  await c.run(2)
  assert.ok(interrupted.length > 0)
  assert.deepEqual(interrupted.filter(file => existsSync(file)), [])
  assert.equal(c.state(), before)
  c.fs.writeFile = write
  c.measure(6)
  await c.run(6)
  assert.deepEqual(c.posts(), [])
})

test('after one version check the queue runs exactly four probes at a time', async t => {
  const c = await computer(t)
  for (let i = 0; i < 5; i++) {
    c.accounts.push({ id: randomUUID(), label: 'Extra ' + i })
    c.seats.push(randomUUID())
  }
  c.server.links = c.accounts.map(a => ({ ...linked, accountLabel: a.label, subscriptionId: randomUUID() }))
  c.measure(-12)
  const release: (() => void)[] = []
  c.server.usage = async () => {
    await new Promise<void>(resolve => release.push(resolve))
    return { sample }
  }
  await c.run(0)
  assert.equal(release.length, 1)
  release.shift()!()
  await tick()
  assert.equal(release.length, 4)
  release.shift()!()
  await tick()
  assert.equal(release.length, 4)
  while (release.length) {
    release.shift()!()
    await tick()
  }
  assert.equal(c.posts().length, c.accounts.length)
})

test('a folder removed after the sign-in check cannot launch a probe', async t => {
  const c = await computer(t)
  c.measure(-12)
  let release!: () => void
  c.server.holdGet = new Promise<void>(done => { release = done })
  t.after(release)
  await c.run(0)
  assert.deepEqual(c.reads(), [0])
  rmSync(join(c.root, c.accounts[1]!.id), { recursive: true })
  release()
  await tick()
  assert.deepEqual(c.probes, [])
  assert.deepEqual(c.posts(), [])
})

test('a fresh tap written by a different login during lookup cannot reach the old plan', async t => {
  const c = await computer(t)
  let release!: () => void
  c.server.holdGet = new Promise<void>(done => { release = done })
  const at = (Date.now() - start) / minute // The tap below gets the real time.
  await c.run(at)
  assert.deepEqual(c.reads(), [at])
  const original = c.seats[1]!
  c.seats[1] = randomUUID()
  const tap = join(c.root, c.accounts[1]!.id, 'state', 'usage', 'last-status.json')
  c.fs.writeFile(tap, JSON.stringify({ rate_limits: { seven_day: { used_percentage: 77 } } }))
  release()
  await tick()
  assert.deepEqual(c.probes, [])
  assert.deepEqual(c.posts(), [])
  c.seats[1] = original
  c.measure(at + 5)
  await c.run(at + 5)
  assert.deepEqual(c.posts(), [], 'the switch stays recorded after restart')
})

test('a fallback that expires during the final sign-in check stays off the wire', async t => {
  const c = await computer(t)
  c.measure(-9)
  c.server.usage = async () => {
    c.server.statusRead = async () => c.setTime(start + minute)
    return {}
  }
  await c.run(0)
  assert.equal(c.probes.length, 1)
  assert.deepEqual(c.posts(), [])
})

for (const names of ['account', 'both'] as const) test('a new account name must prove the old seat before posting, names reported ' + names, async t => {
  const c = await computer(t)
  c.server.names = 'seat'
  const reset = (start + day) / 1000
  c.measure(0, reset)
  await c.run(0)
  c.server.names = names
  c.seats[1] = randomUUID()
  c.measure(5, reset)
  await c.run(5)
  c.measure(10, reset)
  await c.run(10)
  assert.deepEqual(c.posts().map(p => p.at), [0])
  assert.deepEqual(c.probes, [])
  assert.equal(JSON.parse(c.state()).usageDiscovery.logins[c.key(1)].blocked, true)
  assert.deepEqual(c.shown(), [[0, 42], [5, undefined], [10, undefined]])
})

test('the same account in another seat cannot post to the old plan', async t => {
  const c = await computer(t)
  c.server.names = 'both'
  await c.run(0)
  c.server.org = randomUUID()
  c.measure(5)
  await c.run(5)
  assert.deepEqual(c.posts().map(p => p.at), [0])
  assert.equal(JSON.parse(c.state()).usageDiscovery.logins[c.key(1)].blocked, true)
})

// The server finds a link by the computer, so a link outlives a new pairing.
for (const [change, posts] of [
  [{ pairingId: 2 }, [0]], [{ machineId: randomUUID() }, [0, 10, 15]], [{ backendUrl: 'https://other.invalid' }, [0, 10, 15]],
] as const) test('a blocked login after a change to ' + Object.keys(change)[0] + ' posts at ' + posts, async t => {
  const c = await computer(t)
  await c.run(0)
  c.seats[1] = randomUUID()
  c.measure(5)
  await c.run(5)
  Object.assign(c.identity, change)
  for (const time of [10, 15]) {
    c.measure(time)
    await c.run(time)
  }
  assert.deepEqual(c.reads(), [0, 5, 10, 15])
  assert.deepEqual(c.posts().map(p => p.at), posts)
})

test('a switch seen while the clock was ahead does not hide the new link\'s readings', async t => {
  const c = await computer(t)
  await c.run(0)
  c.seats[1] = randomUUID()
  c.server.links = [{ ...linked, subscriptionId: randomUUID() }]
  c.measure(6)
  await c.run(day / minute, 1, 6)
  assert.deepEqual(c.posts().map(p => p.at), [0, 6])
})

test('a shared answer teaches the seat even when the account was already known', async t => {
  const c = await computer(t)
  await c.run(0)
  c.server.names = 'both'
  c.measure(5)
  await c.run(5)
  c.server.names = 'seat'
  c.measure(10)
  await c.run(10)
  assert.deepEqual(c.posts().map(p => p.at), [0, 5, 10])
  const login = JSON.parse(c.state()).usageDiscovery.logins[c.key(1)]
  for (const value of [login.digest, login.other, c.seats[1]!, 'seat@example.invalid', 'seat:']) {
    assert.ok(value && !JSON.stringify([c.calls, c.logs]).includes(value))
  }
})

test('a change of name during the final check also needs a matching seat', async t => {
  const c = await computer(t)
  c.server.names = 'seat'
  c.measure(-12)
  c.server.usage = async () => {
    c.server.names = 'both'
    c.seats[1] = randomUUID()
    return { sample }
  }
  await c.run(0)
  assert.deepEqual(c.posts(), [])
})

test('a new kind of account name keeps the binding and cannot erase an earlier block', async t => {
  const c = await computer(t)
  c.server.names = 'seat'
  await c.run(0)
  const login = () => JSON.parse(c.state()).usageDiscovery.logins[c.key(1)]
  assert.equal(login().kind, 'seat')
  c.server.names = 'both'
  c.measure(5)
  await c.run(5)
  assert.equal(login().kind, 'account')
  c.server.names = 'seat'
  c.measure(10)
  await c.run(10)
  c.seats[1] = randomUUID()
  c.measure(15)
  await c.run(15)
  c.server.names = 'both'
  c.measure(20)
  await c.run(20)
  assert.equal(login().blocked, true)
  assert.deepEqual(c.posts().map(p => p.at), [0, 5, 10])
  assert.ok(!c.state().includes('seat@example.invalid'))
})

test('a refusal of the limits option is remembered across logins and restarts for only that version', async t => {
  const c = await computer(t)
  c.measure(-12)
  c.server.links.push({ ...linked, accountLabel: 'Other', subscriptionId: randomUUID() })
  const options: boolean[] = []
  c.server.usage = async (_dir, { skipBehaviors, now }) => {
    options.push(skipBehaviors)
    return { sample: { ...sample, readAt: new Date(now()).toISOString() }, legacy: options.length === 1 }
  }
  await c.run(0)
  await c.run(5)
  c.server.cliVersion = '2.1.354'
  await c.run(10)
  assert.deepEqual(options, [true, false, false, false, true, true])
  assert.equal(c.posts().length, 6)
})

test('a clock correction caps the ordinary lookup minute on load without shortening Retry-After', async t => {
  const c = await computer(t)
  await c.run(180)
  c.accounts[0]!.label = 'Updated'
  c.server.heartbeatStatus = 503 // Observe the load repair before discovery can run.
  await c.run(0)
  const state = JSON.parse(c.state())
  assert.equal(state.usageDiscovery.paceAt, start + minute)
  assert.equal(state.usageDiscovery.retryAt, 0)
  c.server.heartbeatStatus = 200
  await c.run(0.5)
  await c.run(1)
  assert.deepEqual(c.reads(), [180, 1])
  Object.assign(c.server, { status: 503, retryAfter: '1800' })
  await c.run(6)
  c.accounts[0]!.label = 'Changed'
  await c.run(7, 35, 36)
  assert.deepEqual(c.reads(), [180, 1, 6, 36])
})

for (const restart of [true, false]) test('a future reading refused with 400 waits only fifteen minutes after correction, restart ' + restart, async t => {
  const c = await computer(t)
  c.measure(-12)
  c.server.usage = async (_dir, { now }) => ({ sample: { ...sample, readAt: new Date(now()).toISOString() } })
  const accepted: number[] = []
  let serverTime = start - 10 * minute
  c.server.advance = async to => { if (to < start + 180 * minute) serverTime = to }
  c.server.post = body => {
    const readAt = Date.parse(JSON.parse(body).readAt)
    if (readAt > serverTime) return new Response(null, { status: 400 })
    accepted.push((readAt - start) / minute)
    return new Response(null, { status: 201 })
  }
  if (restart) {
    await c.run(180, 185)
    await c.run(0)
    await c.run(5, 10, 15)
  } else await c.run(180, 185, 0, 5, 10, 15)
  assert.deepEqual(c.posts().map(p => p.at), [180, 15])
  assert.deepEqual(accepted, [15])
})

test('a server Retry-After still holds after a clock correction', async t => {
  const c = await computer(t)
  c.measure(-12)
  c.server.usage = async (_dir, { now }) => ({ sample: { ...sample, readAt: new Date(now()).toISOString() } })
  Object.assign(c.server, { postStatus: 429, retryAfter: '1800' })
  await c.run(20)
  await c.run(0, 5, 15, 45, 50)
  assert.deepEqual(c.posts().map(p => p.at), [20, 50])
})

for (const restart of [true, false]) test('idle checks and posts recover together after a clock correction, restart ' + restart, async t => {
  const c = await computer(t)
  c.measure(-12)
  c.server.usage = async (_dir, { now }) => ({ sample: { ...sample, readAt: new Date(now()).toISOString() } })
  if (restart) {
    await c.run(180)
    await c.run(0, 5)
  } else await c.run(180, 0, 5)
  assert.deepEqual(c.probes.map(p => p.at), [180, 5])
  assert.deepEqual(c.posts().map(p => p.at), [180, 5])
})

test('a live exclusive lock prevents a claim even without any deadline', async t => {
  const c = await computer(t)
  c.measure(-12)
  const lock = c.deadline(1) + '.lock'
  mkdirSync(lock, { recursive: true })
  await c.run(0)
  assert.deepEqual(c.probes, [])
  assert.ok(existsSync(lock))
  assert.ok(!existsSync(c.deadline(1)))
})

for (const age of [-6, 6]) test('a dead lock is reclaimed with a signed age of ' + age + ' minutes', async t => {
  const c = await computer(t)
  c.measure(-12)
  const lock = c.deadline(1) + '.lock'
  mkdirSync(lock, { recursive: true })
  const date = new Date(Date.now() - age * minute) // The lock's age is judged in real time.
  utimesSync(lock, date, date)
  await c.run(0)
  assert.equal(c.probes.length, 1)
  assert.ok(!existsSync(lock))
})

for (const broken of ['', '{"until":']) test('a damaged deadline is replaced after a flushed write, bytes ' + broken.length, async t => {
  const c = await computer(t)
  c.measure(-12)
  const path = c.deadline(1)
  c.fs.writeFile(path, broken)
  const { writeFile, rename } = c.fs
  const steps: string[] = []
  c.fs.writeFile = (file, text, opts) => {
    if (file.startsWith(path + '.')) steps.push(opts && 'flush' in opts && opts.flush ? 'flush' : 'no flush')
    writeFile(file, text, opts)
  }
  c.fs.rename = (from, to) => {
    if (to === path) steps.push('rename')
    rename(from, to)
  }
  await c.run(0)
  assert.deepEqual(steps, ['flush', 'rename'])
  assert.equal(c.probes.length, 1)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).until, start + 5 * minute)
})

for (const failure of ['write', 'rename']) test('a failed deadline ' + failure + ' keeps the local reading without a probe', async t => {
  const c = await computer(t)
  c.measure(-4)
  const path = c.deadline(1)
  const { writeFile, rename } = c.fs
  let temp = ''
  c.fs.writeFile = (file, text, opts) => {
    writeFile(file, text, opts)
    if (file.startsWith(path + '.')) {
      temp = file
      if (failure === 'write') throw Error('write failed')
    }
  }
  c.fs.rename = (from, to) => {
    if (to === path) throw Error('rename failed')
    rename(from, to)
  }
  await c.run(0)
  assert.ok(temp && !existsSync(temp) && !existsSync(path + '.lock'))
  assert.deepEqual(c.probes, [])
  assert.deepEqual(c.posts().map(p => JSON.parse(p.options.body).readAt), [new Date(start - 4 * minute).toISOString()])
})

for (const answer of [{ refused: true }, { noLimits: true }]) test('a failed second write keeps a good reading after ' + Object.keys(answer)[0], async t => {
  const c = await computer(t)
  c.measure(-4)
  c.server.usage = async () => answer
  const { rename } = c.fs
  let writes = 0
  c.fs.rename = (from, to) => {
    if (to === c.deadline(1) && ++writes === 2) throw Error('rename failed')
    rename(from, to)
  }
  await c.run(0)
  assert.equal(writes, 2)
  assert.equal(c.probes.length, 1)
  assert.deepEqual(c.posts().map(p => JSON.parse(p.options.body).readAt), [new Date(start - 4 * minute).toISOString()])
})

test('a shared deadline beyond fifteen minutes is ignored, but the boundary holds', async t => {
  const c = await computer(t)
  c.measure(-12)
  const write = (until: number) => c.fs.writeFile(c.deadline(1), JSON.stringify({ until }))
  write(start + 15 * minute)
  await c.run(0)
  assert.equal(c.probes.length, 0)
  write(start + 20 * minute + 1)
  await c.run(5)
  assert.deepEqual(c.probes.map(p => p.at), [5])
})

test('a saved probe deadline is capped at fifteen minutes once, even across restarts', async t => {
  const c = await computer(t)
  c.measure(-12)
  c.saveState({ usageProbes: { due: { [c.key(1)]: start + day } } })
  c.server.heartbeatStatus = 503
  await c.run(0)
  assert.equal(JSON.parse(c.state()).usageProbes.due[c.key(1)], start + 15 * minute)
  c.server.heartbeatStatus = 200
  await c.run(5, 10, 15)
  assert.deepEqual(c.probes.map(p => p.at), [15])
})

test('a reply releases its reading but holds the queue slot until the command closes', async t => {
  const c = await computer(t)
  while (c.accounts.length < 6) {
    c.accounts.push({ id: randomUUID(), label: 'Extra ' + c.accounts.length })
    c.seats.push(randomUUID())
  }
  c.server.links = c.accounts.map(a => ({ ...linked, accountLabel: a.label, subscriptionId: randomUUID() }))
  c.measure(-12)
  const closes: (() => void)[] = []
  c.server.usage = async (_dir, { holdSlot }) => {
    holdSlot(new Promise<void>(resolve => closes.push(resolve)))
    return { sample }
  }
  await c.run(0)
  assert.equal(c.posts().length, 1)
  assert.equal(closes.length, 1)
  closes.shift()!()
  await tick()
  assert.equal(c.posts().length, 5)
  assert.equal(closes.length, 4)
  closes.shift()!()
  await tick()
  assert.equal(c.posts().length, 6)
  for (const close of closes) close()
})

for (const shared of [false, true]) test('a plan due in exactly a minute joins this round at its deadline, shared ' + shared, async t => {
  const c = await computer(t)
  c.measure(-12)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start })
  if (shared) c.fs.writeFile(c.deadline(1), JSON.stringify({ until: start + minute }))
  else c.saveState({ usageProbes: { due: { [c.key(1)]: start + minute } } })
  await c.run(0)
  c.setTime(start + minute - 1)
  t.mock.timers.tick(minute - 1)
  await tick()
  assert.equal(c.probes.length, 0)
  c.setTime(start + minute)
  t.mock.timers.tick(1)
  await tick()
  assert.deepEqual(c.probes.map(p => p.at), [1])
})

test('a probe timer firing a millisecond early waits for the remaining time', async t => {
  const c = await computer(t)
  c.measure(-12)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start })
  c.fs.writeFile(c.deadline(1), JSON.stringify({ until: start + minute }))
  await c.run(0)
  c.setTime(start + minute - 1)
  t.mock.timers.tick(minute)
  await tick()
  assert.equal(c.probes.length, 0)
  c.setTime(start + minute)
  t.mock.timers.tick(1)
  await tick()
  assert.deepEqual(c.probes.map(p => p.at), [1])
})

test('a clock correction during a probe wait releases the pending post', async t => {
  const c = await computer(t)
  c.measure(-12)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start })
  c.fs.writeFile(c.deadline(1), JSON.stringify({ until: start + 181 * minute }))
  c.server.advance = async to => {
    c.setTime(to)
    t.mock.timers.tick(minute)
    await tick()
  }
  await c.run(180, 0, 5)
  assert.deepEqual(c.probes.map(p => p.at), [5])
})

test('a second shared wait is neither followed nor posted as a reading', async t => {
  const c = await computer(t)
  c.measure(-12)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start })
  const write = (delay: number) => c.fs.writeFile(c.deadline(1), JSON.stringify({ until: start + delay }))
  write(minute / 2)
  await c.run(0)
  write(minute)
  for (const delay of [minute / 2, minute]) {
    c.setTime(start + delay)
    t.mock.timers.tick(minute / 2)
    await tick()
  }
  assert.deepEqual(c.probes, [])
  assert.deepEqual(c.posts(), [])
})

test('a delayed post rechecks the link before reserving the plan', async t => {
  const c = await computer(t)
  await c.run(0)
  c.accounts[0]!.label = 'Changed'
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start + 4 * minute })
  c.server.onPoll = at => { if (at === 4) c.signOut(1) }
  await c.run(4, 5)
  t.mock.timers.tick(minute)
  await tick()
  assert.deepEqual(c.posts().map(p => p.at), [0])
  assert.equal(JSON.parse(c.state()).usageNextAt[id].until, start + 5 * minute)
})

test('a post timer firing a millisecond early waits for the remaining time', async t => {
  const c = await computer(t)
  await c.run(0)
  c.accounts[0]!.label = 'Changed'
  c.measure(4)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start + 4 * minute })
  await c.run(4)
  c.setTime(start + 5 * minute - 1)
  t.mock.timers.tick(minute)
  await tick()
  assert.deepEqual(c.posts().map(p => p.at), [0])
  c.setTime(start + 5 * minute)
  t.mock.timers.tick(1)
  await tick()
  assert.deepEqual(c.posts().map(p => p.at), [0, 5])
})

test('a lookup one minute before a post is due schedules it without another heartbeat', async t => {
  const c = await computer(t)
  await c.run(0)
  c.accounts[0]!.label = 'Changed'
  c.measure(4)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start + 4 * minute })
  await c.run(4)
  assert.deepEqual(c.posts().map(p => p.at), [0])
  c.setTime(start + 5 * minute)
  t.mock.timers.tick(minute)
  await tick()
  assert.deepEqual(c.reads(), [0, 4])
  assert.deepEqual(c.posts().map(p => p.at), [0, 5])
})

// Run the watcher, including its poll, registry, queue, discovery and state files.
// Only the CLI, clock and RPC server are simulated. Measure continuous blanks
// from observation expiry, including any trailing gap at the end of the run.
for (const situation of ['quick', 'slow last', '43 seconds old', '5 minutes old', 'new orphan lock'] as const) {
  test('six idle plans: ' + situation, async t => {
    const c = await computer(t)
    const { controlSample } = await usage()
    while (c.accounts.length < 6) {
      c.accounts.push({ id: randomUUID(), label: 'Plan ' + c.accounts.length })
      c.seats.push(randomUUID())
    }
    const plans = c.accounts.map((account, i) => ({
      dir: join(c.root, account.id), link: { ...linked, accountLabel: account.label, subscriptionId: randomUUID() },
      pct: 10 + i, first: 0, expires: start, gap: 0, lastProbe: 0,
    }))
    c.server.links = plans.map(p => p.link)
    c.measure(-12)
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start })
    if (situation === 'new orphan lock') {
      const lock = c.deadline(5) + '.lock'
      mkdirSync(lock, { recursive: true })
      utimesSync(lock, new Date(start), new Date(start))
    }
    const age = situation === '43 seconds old' ? 43_000 : situation === '5 minutes old' ? 5 * minute : 0
    const faults: string[] = []
    const last = new Map<string, number>()
    c.server.accept = (path, body) => {
      const at = Date.now()
      // One lookup per watcher and one post per subscription per minute.
      if (at - (last.get(path) ?? 0) < minute) { faults.push('throttled'); return false }
      last.set(path, at)
      if (!body) return true
      const { subscriptionId, windows, readAt } = JSON.parse(body)
      const p = plans.find(p => p.link.subscriptionId === subscriptionId)
      const observed = Date.parse(readAt)
      if (!p || path !== vault + '/' + subscriptionId + '/usage' || p.pct !== windows[0]?.usedPct) {
        faults.push('wrong plan')
        return false
      }
      if (!(observed > at - 10 * minute && observed <= at + minute)) {
        faults.push('invalid timestamp')
        return false
      }
      if (!p.first) p.first = at
      else p.gap = Math.max(p.gap, at - p.expires)
      p.expires = observed + 10 * minute
      return true
    }
    c.server.usage = async dir => {
      const p = plans.find(p => p.dir === dir)!
      const at = Date.now()
      if (at - p.lastProbe < 5 * minute) faults.push('early start')
      p.lastProbe = at
      const delay = situation === 'slow last' && p === plans.at(-1) ? 150_000 : 5_000
      await new Promise(resolve => setTimeout(resolve, delay))
      return { sample: controlSample({
        seven_day: { utilization: p.pct }, seven_day_breakdown: { as_of: new Date(at - age).toISOString() },
      }, new Date(at).toISOString()) }
    }
    c.server.advance = async to => {
      while (Date.now() < to) {
        c.setTime(Date.now() + 5000)
        t.mock.timers.tick(5000)
        await tick()
      }
    }
    const minutes = process.env.USAGE_LONG_SIMULATION ? 180 : 20
    await c.run(...Array.from({ length: minutes + 1 }, (_, i) => i))
    assert.deepEqual(faults, [])
    assert.ok(plans.every(p => p.first > 0 && p.lastProbe >= Date.now() - 5 * minute))
    const initial = Math.max(...plans.map(p => p.first - start))
    const later = Math.max(...plans.map(p => Math.max(p.gap, Date.now() - p.expires)))
    t.diagnostic(JSON.stringify({ situation, minutes, initial, later, posts: c.posts().length, lookups: c.reads().length }))
    assert.ok(initial <= (situation === 'new orphan lock' ? 315_000 : situation === 'slow last' ? 160_000 : 15_000))
    assert.ok(later <= (age === 5 * minute ? 5000 : 0))
  })
}
