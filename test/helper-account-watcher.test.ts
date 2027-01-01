import './helpers/real-os-sentinel.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs, { existsSync, mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createAccountWatcher, PRESSED_QUIET_MS, signedIn, switchSafe } from '../lib/helper-account-watcher.mjs'
import { handleFrame, runWatcher } from '../lib/watcher-core.mjs'
import { nodeFs } from '../lib/watcher-bundle.mjs'
import { buildLaunchRecipe, writeLaunchRecipe } from '../lib/agent-inventory.mjs'
import { observeMarketplaceInstall } from '../lib/plugin-cli.mjs'
import { startHookIntake, sessionSpoolPath } from '../lib/hook-intake.ts'
import { parseHookEvent } from '../lib/hook-events.ts'
import { applyHelperAccount } from '../lib/helper-account-launch.mjs'
import { createHelperAnswerRecorder } from '../lib/helper-account-answer.ts'
import { ACCOUNT_ANSWER_FILE, forkedFromPin, readAccountRegistry } from '../lib/helper-accounts.mjs'
import { SessionPinKeeper, SESSION_PIN_CHECK_MS } from '../lib/session-pin.ts'
import { sessionTranscriptPath, superviseClaude } from '../bin/hoai-core.mjs'
import { hookSpoolPathFor, transcriptPathFor } from '../lib/watcher-keepalive.mjs'
import { accountTokenFrom, createStatusReader, statusInput } from '../lib/claude-account-id.mjs'
import { seatStatus, seatToken } from './helpers/claude-auth-status.ts'
import { fakeBackend } from './helpers/watcher-self-refresh-harness.ts'
import { fakeWindowHost } from './helpers/fake-window-host.ts'

test('a watcher reports only fresh capkeeper windows from the matching signed-in profile', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'helper-statusline-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const now = Date.now()
  const credentials = { machineId: 'machine12345', pairingId: 9 }
  const watcher = createAccountWatcher({ home, credentials, now: () => now, env: {}, fs: nodeFs() }, {
    list: () => [], probe: async () => true,
  })
  for (const label of ['Studio', 'Work']) {
    await watcher.run(randomUUID(), {
      op: 'helper_accounts', requestedBy: 'owner', ...credentials, watcherPairingId: 9,
      ownerUserId: 'fixture', targets: [], accountCommand: { action: 'add', label },
    })
  }
  const ids = (await watcher.snapshot()).accounts.map((a) => a.id)
  const dirs = ids.map((id) => join(home, '.bgos-agent', 'helper-accounts', id, 'state', 'usage'))
  for (const dir of dirs) mkdirSync(dir, { recursive: true })
  const shortReset = Math.floor(now / 1000) + 3600
  const weekReset = shortReset + 86400
  const observed = new Date(Math.floor(now / 1000) * 1000 - 30000)
  const path = join(dirs[0], 'last-status.json')
  const publish = (value: Record<string, unknown>) => {
    writeFileSync(path, JSON.stringify({ rate_limits: value }))
    utimesSync(path, observed, observed)
  }
  publish({ five_hour: { used_percentage: 0, resets_at: shortReset }, seven_day: { used_percentage: 86.5, resets_at: weekReset },
    spend_limit: { used_percentage: 100 }, privateValue: 'never forward' })
  symlinkSync(path, join(dirs[1], 'last-status.json'))
  const [studio, work] = (await watcher.snapshot()).accounts
  const expected = {
    readAt: observed.toISOString(),
    fiveHour: { used: 0, resetAt: new Date(shortReset * 1000).toISOString() },
    week: { used: 86.5, resetAt: new Date(weekReset * 1000).toISOString() },
  }
  assert.deepEqual(studio.usageWindows, expected)
  assert.equal(studio.usage, null)
  assert.equal(work.usageWindows, undefined)
  publish({ five_hour: { used_percentage: 101, resets_at: shortReset }, seven_day: { used_percentage: 86.5, resets_at: weekReset } })
  assert.deepEqual((await watcher.snapshot()).accounts[0].usageWindows, { readAt: expected.readAt, week: expected.week })
  const stale = new Date(now - 11 * 60_000)
  utimesSync(path, stale, stale)
  assert.equal((await watcher.snapshot()).accounts[0].usageWindows, undefined)
})

test('authenticated watcher frame returns only after the selected child resumes its pinned transcript and answers', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'account-frame-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const write = (p: string, value: any) => {
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, JSON.stringify(value))
  }
  const credentials = { machineId: 'machine12345', pairingId: 9, backendUrl: 'http://127.0.0.1:1' }
  const stateDir = join(home, '.bgos-agent', '11'),
    cwd = join(home, 'agent'),
    id = randomUUID(),
    pin = randomUUID()
  const row: any = {
    assistantId: '11',
    stateDir,
    pluginStateDir: stateDir,
    cwd,
    sessionId: pin,
    credentialsPath: join(home, '.bgos-agent', 'credentials-11.json'),
    recipe: { claudeConfigDir: null, cwd, assistantId: '11' },
    launcherLive: true,
  }
  write(row.credentialsPath, { userId: 'user_fixture', assistantId: 11, pairingId: 19, backendUrl: `${credentials.backendUrl}/api/v1` })
  write(join(home, '.bgos-agent', 'watcher', 'credentials.json'), { ...credentials, token: 'fixture-token' })
  write(sessionTranscriptPath(home, cwd, pin), { uuid: pin, message: 'previous fixture turn' })
  const at = Date.now()
  let clock = at
  const agentState = {
    schemaVersion: 1,
    assistantId: '11',
    pid: 101,
    updatedAt: new Date(at).toISOString(),
    sessionId: pin,
    turnInFlight: false,
    pendingMessages: 0,
    pendingPermissions: 0,
    activeOperations: 0,
    turnSignal: 'hooks',
  }
  write(join(stateDir, 'agent-state.json'), agentState)
  let job: any
  let probes = 0
  const progress: any[] = [],
    steps: string[] = []
  const ctx: any = {
    home,
    env: {},
    credentials,
    fs: nodeFs(),
    now: () => clock,
    pidAlive: () => true,
    log: () => {},
    writeState: () => {},
    client: {
      ack: async () => ({ ok: true }),
      job: async () => ({ ok: true, json: job }),
      progress: async (_: string, p: any) => {
        progress.push(p)
        return { ok: true }
      },
    },
  }
  let nextAccount = id
  let childEnv: Record<string, string> = {}
  let bootAt = at
  let pid = agentState.pid
  const watcher = () => createAccountWatcher(ctx, {
    uuid: () => nextAccount,
    list: () => [row],
    probe: async () => { probes++; return true },
    eligible: async () => true,
    requestRestart: async (_row: any, { accountRestart }: any) => {
      if (accountRestart.publish() === false) return { ok: false }
      childEnv = {}
      bootAt = ctx.now() + 1
      applyHelperAccount({ home, cwd, env: childEnv, assistantId: '11', sessionId: pin, sessionTranscriptPath,
        previousConfigDir: row.recipe.claudeConfigDir, now: () => bootAt })
      assert.equal(
        JSON.parse(readFileSync(sessionTranscriptPath(home, cwd, pin, childEnv.CLAUDE_CONFIG_DIR), 'utf8')).uuid,
        pin,
      )
      row.recipe.claudeConfigDir = childEnv.CLAUDE_CONFIG_DIR
      write(join(stateDir, 'agent-state.json'), { ...agentState, pid: ++pid })
      steps.push('relaunched')
      return { ok: true }
    },
    verify: async () => {
      steps.push('new-boot-hello')
      return { ok: true }
    },
  })
  ctx.accounts = watcher()
  const frame = async (command: any, targets: any[], outcome = 'done') => {
    job = {
      op: 'helper_accounts',
      machineId: credentials.machineId,
      watcherPairingId: 9,
      ownerUserId: 'user_fixture',
      requestedBy: 'owner',
      targets,
      accountCommand: command,
    }
    const rpcId = randomUUID()
    await handleFrame(ctx, { op: job.op, rpcId })
    assert.equal(progress.at(-1).state, outcome)
    return rpcId
  }
  await frame({ action: 'add', label: 'Local fixture' }, [])
  const command = { action: 'assign', mode: 'now', accountId: id, assistantId: 11 }
  const targets = [{ assistantId: 11, pairingId: 19 }]
  const profile = join(home, '.bgos-agent', 'helper-accounts', id)
  rmSync(profile, { recursive: true })
  symlinkSync(join(home, '.claude'), profile, 'dir')
  await frame(command, targets)
  assert.equal((await ctx.accounts.snapshot()).status, 'needs_sign_in')
  assert.deepEqual(steps, [])
  assert.equal(probes, 0)
  rmSync(profile)
  await frame(command, targets)
  assert.equal(probes, 0)
  mkdirSync(profile)
  symlinkSync(join(home, '.claude', '.credentials.json'), join(profile, '.credentials.json'))
  await frame(command, targets)
  assert.equal(probes, 0)
  rmSync(join(profile, '.credentials.json'))
  rmSync(sessionTranscriptPath(home, cwd, pin))
  await frame(command, targets, 'failed')
  assert.equal((await ctx.accounts.snapshot()).status, 'failed')
  assert.deepEqual(steps, [])
  write(sessionTranscriptPath(home, cwd, pin), { uuid: pin, message: 'previous fixture turn' })
  const firstJob = await frame(command, targets)
  assert.deepEqual(steps, ['relaunched', 'new-boot-hello'])
  const snapshot = await ctx.accounts.snapshot()
  assert.equal(snapshot.status, 'back_online')
  assert.equal(snapshot.agents[0].accountId, id)
  assert.ok(!JSON.stringify(snapshot).includes(home))

  const answer = async () => (await ctx.accounts.snapshot()).agents[0].answer
  clock = bootAt + 10
  await t.test('a new watcher and a successful boot probe alone report no answer', async () => {
    ctx.accounts = watcher()
    assert.equal(await answer(), undefined)
  })

  const recorder = (env = childEnv) => createHelperAnswerRecorder({
    env, home, assistantId: 11, stateDir, cwd,
    projectDir: dirname(sessionTranscriptPath(home, cwd, pin, childEnv.CLAUDE_CONFIG_DIR)),
  })
  const hook = (event: string, prompt: string, folder = childEnv.CLAUDE_CONFIG_DIR) => ({
    hook_event_name: event, prompt_id: prompt, session_id: pin,
    transcript_path: sessionTranscriptPath(home, cwd, pin, folder),
    last_assistant_message: 'fixture answer stays private',
  })
  const prompt = randomUUID()
  const record = recorder()
  await t.test('a turn on the old hard-linked transcript reports no answer', async () => {
    record(hook('UserPromptSubmit', prompt, ''), bootAt + 1)
    record(hook('Stop', prompt, ''), bootAt + 2)
    const oldProcess = recorder({ ...childEnv, CLAUDE_CONFIG_DIR: join(home, '.claude') })
    oldProcess(hook('UserPromptSubmit', prompt), bootAt + 1)
    oldProcess(hook('Stop', prompt), bootAt + 2)
    assert.equal(await answer(), undefined)
  })
  await t.test('a turn that began before boot and a failed turn report no answer', async () => {
    record(hook('UserPromptSubmit', prompt), bootAt - 1)
    record(hook('Stop', prompt), bootAt + 3)
    // A turn that fails at the API fires no Stop (finding F5): its prompt is never matched. The
    // manifest forwards no StopFailure, and the recorder ignores one should it ever arrive.
    const failed = randomUUID()
    record(hook('UserPromptSubmit', failed), bootAt + 4)
    record(hook('StopFailure', failed), bootAt + 5)
    record(hook('Stop', randomUUID()), bootAt + 6)
    record(hook('UserPromptSubmit', prompt), bootAt + 6)
    record({ ...hook('Stop', prompt), is_interrupt: true }, bootAt + 6)
    assert.equal(await answer(), undefined)
  })
  await t.test('a sub agent Stop and a SubagentStop carrying the parent prompt id report no answer', async () => {
    // Finding F2: a sub agent's end names the parent's prompt and session, never the turn's end.
    const parent = randomUUID()
    record(hook('UserPromptSubmit', parent), bootAt + 4)
    record({ ...hook('SubagentStop', parent), agent_id: 'fixture-agent' }, bootAt + 5)
    record({ ...hook('Stop', parent), agent_id: 'fixture-agent' }, bootAt + 5)
    assert.equal(await answer(), undefined)
  })
  await t.test('the first successful turn on this job and account survives later turns and watcher restarts', async () => {
    const ok = randomUUID()
    const later = randomUUID()
    record(hook('UserPromptSubmit', ok), bootAt + 7)
    // The next prompt spools before the previous Stop's cold forwarder finishes.
    record(hook('UserPromptSubmit', later), bootAt + 9)
    record(hook('Stop', ok), bootAt + 8)
    const expected = { rpcId: firstJob, at: new Date(bootAt + 8).toISOString(), accountId: id }
    assert.deepEqual(await answer(), expected)
    record(hook('Stop', later), bootAt + 10)
    ctx.accounts = watcher()
    assert.deepEqual(await answer(), expected)
  })
  await t.test('a second job replaces the first answer only after its own successful turn', async () => {
    nextAccount = randomUUID()
    clock = at + 100
    ctx.accounts = watcher()
    await frame({ action: 'add', label: 'Second fixture' }, [])
    assert.equal((await answer()).rpcId, firstJob)
    const secondJob = await frame({ ...command, accountId: nextAccount }, targets)
    clock = bootAt + 2
    assert.equal(await answer(), undefined)
    const second = recorder()
    const ok = randomUUID()
    second(hook('Stop', ok), bootAt + 2)
    assert.equal(await answer(), undefined)
    second(hook('UserPromptSubmit', ok), bootAt + 1)
    const expected = { rpcId: secondJob, at: new Date(bootAt + 2).toISOString(), accountId: nextAccount }
    assert.deepEqual(await answer(), expected)

    const backend = fakeBackend()
    const host = fakeWindowHost()
    const exit = await runWatcher({
      ...ctx, once: true, platform: 'linux', fetch: backend.fetch, exec: host.exec, kill: host.kill,
      execSync: () => ({ code: 1, stdout: '' }), hasTmux: false, hasCommand: () => false,
      accountPorts: { list: () => [row], probe: async () => true },
    })
    assert.equal(exit, 0)
    assert.deepEqual(backend.beats()[0].env.watcherHealth.helperAccounts.agents[0].answer, expected)
  })
})

test('the watcher sees an agent whose saved address carries /api/v1, and never an agent of another server', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'account-address-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const credentials = { machineId: 'machine12345', pairingId: 9, backendUrl: 'https://api.fixture.test' }
  const row = (assistantId: number, backendUrl: string) => {
    const credentialsPath = join(home, `credentials-${assistantId}.json`)
    writeFileSync(credentialsPath, JSON.stringify({ userId: 'user_fixture', assistantId, pairingId: assistantId + 100, backendUrl }))
    return { assistantId, credentialsPath, pluginStateDir: join(home, String(assistantId)), sessionId: null, recipe: null }
  }
  const rows = [row(11, 'https://api.fixture.test/api/v1'), row(12, 'https://api.fixture.test'), row(13, 'https://another.fixture.test/api/v1')]
  const watcher = createAccountWatcher({ home, credentials, now: () => Date.now(), env: {}, fs: nodeFs(), pidAlive: () => false }, {
    list: () => rows as any, probe: async () => true,
  })
  await watcher.run(randomUUID(), {
    op: 'helper_accounts', requestedBy: 'owner', ...credentials, watcherPairingId: 9,
    ownerUserId: 'user_fixture', targets: [], accountCommand: { action: 'add', label: 'Spare' },
  })
  assert.deepEqual((await watcher.snapshot()).agents.map((a: any) => a.assistantId), [11, 12])
})

/** One computer with one running agent, 11, and a saved login. `press` sets that login as the default and says
 *  whether it was taken: it is refused while an agent that runs now cannot be noted. */
async function defaultRig(t: any) {
  const home = mkdtempSync(join(tmpdir(), 'account-unnoted-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const credentials = { machineId: 'machine12345', pairingId: 9, backendUrl: 'https://api.fixture.test' }
  const own = join(home, '.bgos-agent', 'credentials-11.json'),
    shared = join(home, '.bgos-agent', 'credentials.json'),
    record = join(home, '.bgos-agent', '11', 'launch.json')
  const pairing = { userId: 'user_fixture', assistantId: 11, pairingId: 19, backendUrl: `${credentials.backendUrl}/api/v1` }
  const startedAt = Date.now() - 60_000
  const recipe: any = buildLaunchRecipe({
    assistantId: 11, cwd: home, argv: [], claudeConfigDir: null, startedAt: new Date(startedAt).toISOString(), node: process.execPath, pluginRoot: home,
  } as any)
  const write = (path: string, value: unknown) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
  }
  const row: any = {}
  const watcher = createAccountWatcher({ home, credentials, now: () => Date.now(), env: {}, fs: nodeFs(), pidAlive: () => false } as any, {
    list: () => [row], probe: async () => true,
  } as any)
  const run = async (accountCommand: any) => {
    const rpcId = randomUUID()
    await watcher.run(rpcId, { op: 'helper_accounts', requestedBy: 'owner', ...credentials, watcherPairingId: 9, ownerUserId: 'user_fixture', targets: [], accountCommand })
    return rpcId
  }
  await run({ action: 'add', label: 'Spare' })
  const [{ id }] = (await watcher.snapshot()).accounts
  const registry = join(home, '.bgos-agent', 'helper-accounts', 'registry.json')
  const press = async (change: () => void) => {
    // The agent as it should be, and a computer with no default and no notes, before each change.
    Object.assign(row, {
      assistantId: '11', stateDir: dirname(record), pluginStateDir: dirname(record), cwd: home, sessionId: null,
      credentialsPath: own, recipe, launcherLive: true,
    })
    rmSync(shared, { force: true })
    write(own, pairing)
    write(record, recipe)
    write(registry, { ...JSON.parse(readFileSync(registry, 'utf8')), targets: {} })
    change()
    const rpcId = await run({ action: 'assign', mode: 'now', accountId: id })
    const snap = await watcher.snapshot()
    assert.equal(snap.statusRpcId, rpcId)
    if (snap.defaultAccountId === id) return 'taken'
    assert.equal(snap.statusReason, 'Switch cancelled because an agent that is running on this computer cannot be checked. Restart your agents there, then try again.')
    return 'refused'
  }
  const unread = (raw: unknown) => {
    row.recipe = null
    if (raw === undefined) rmSync(record)
    else write(record, raw)
  }
  return { row, own, shared, record, pairing, recipe, startedAt, write, unread, press }
}

test('unnoted names a live agent whose pairing file or start time cannot be read', async (t) => {
  const r = await defaultRig(t)
  assert.equal(await r.press(() => {}), 'taken', 'control: an agent that can be read')
  const cases: Array<[string, () => void]> = [
    ['a torn pairing file', () => r.write(r.own, '{"userId":')],
    ['an empty pairing file', () => r.write(r.own, '')],
    ['a pairing file that is no record', () => r.write(r.own, 'null')],
    ['a pairing file nothing can open', () => { rmSync(r.own); mkdirSync(r.own) }],
    ['a torn pairing file beside a shared one, which its launcher does not read then', () => { r.write(r.own, '{'); r.write(r.shared, r.pairing) }],
    ['a torn shared file, where it has none of its own', () => { rmSync(r.own); r.write(r.shared, '{') }],
    ['no launch record', () => r.unread(undefined)],
    ['a torn launch record', () => r.unread('{')],
    ['a launch record with no start time', () => r.unread({ ...r.recipe, startedAt: null })],
    ['a launch record of another agent', () => r.unread({ ...r.recipe, assistantId: '12' })],
    ['a launcher nobody could check', () => { r.unread(undefined); r.row.launcherLive = undefined }],
  ]
  for (const [name, change] of cases) {
    assert.equal(await r.press(change), 'refused', name)
    rmSync(r.own, { recursive: true, force: true })
  }
})

test('unnoted leaves out a stopped agent, another backend\'s agent, another owner\'s agent and one connected again since its start', async (t) => {
  const r = await defaultRig(t)
  const cases: Array<[string, () => void]> = [
    ['stopped, no launch record', () => { r.unread(undefined); r.row.launcherLive = false }],
    ['stopped, a torn pairing file', () => { r.write(r.own, '{'); r.row.launcherLive = false }],
    ['another backend', () => { r.unread(undefined); r.write(r.own, { ...r.pairing, backendUrl: 'https://another.fixture.test' }) }],
    ['another owner', () => { r.unread(undefined); r.write(r.own, { ...r.pairing, userId: 'someone_else' }) }],
    ['connected again since its start', () => r.write(r.own, { ...r.pairing, pairedAt: new Date(r.startedAt + 1000).toISOString() })],
    // Its launcher finds no pairing of this agent in the file it reads, so it never gives it the default.
    ['a pairing file with no pairing number', () => { r.unread(undefined); r.write(r.own, { ...r.pairing, pairingId: undefined }) }],
    ['an agent whose key is in its own folder', () => { r.unread(undefined); rmSync(r.own) }],
    ['the shared file of another agent', () => { r.unread(undefined); rmSync(r.own); r.write(r.shared, { ...r.pairing, assistantId: 12 }) }],
  ]
  for (const [name, change] of cases) assert.equal(await r.press(change), 'taken', name)
})

test('a pressed switch waits for the session to be quiet, not for the daemon to stop polling', () => {
  const at = Date.now()
  const state = { turnInFlight: false, turnSignal: 'hooks', pendingMessages: 0, pendingPermissions: 0, activeOperations: 0, threadWork: 0 }
  // An idle agent: its last turn ended two hours ago, its daemon polled the server 20 seconds ago.
  const idle = {
    claudeAlive: true, stateFresh: true, agentState: state, descendants: ['node server.ts'],
    activityMs: [at - 20_000, null, at - 7_200_000], progressMs: [at - 7_200_000, null],
  }
  assert.equal(switchSafe(idle, at, { pressed: true }), true)
  assert.equal(switchSafe(idle, at), false, 'a rule nobody just pressed keeps the ten quiet minutes')
  const held: Array<[string, any]> = [
    ['a turn', { agentState: { ...state, turnInFlight: true } }],
    ['a message owed', { agentState: { ...state, pendingMessages: 1 } }],
    ['an open question', { agentState: { ...state, pendingPermissions: 1 } }],
    ['a task thread', { agentState: { ...state, threadWork: 1 } }],
    ['a background job', { descendants: ['/bin/zsh -c source /x/shell-snapshots/snapshot-1'] }],
    ['processes nobody could read', { descendants: null }],
    ['a daemon that cannot see turns', { agentState: { ...state, turnSignal: 'none' } }],
    ['an old record', { stateFresh: false }],
    ['a session that wrote just now', { progressMs: [at - PRESSED_QUIET_MS + 1000, null] }],
    ['no record of the session', { progressMs: [null, null] }],
  ]
  for (const [why, change] of held) assert.equal(switchSafe({ ...idle, ...change }, at, { pressed: true }), false, why)
})

test('a job that throws in the real frame handler reaches the owner as refused, by its own id', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'account-throw-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const credentials = { machineId: 'machine12345', pairingId: 9, backendUrl: 'http://127.0.0.1:1' }
  const rpcId = randomUUID()
  // A Restore on a computer with no saved logins: the watcher refuses it.
  const job = { op: 'helper_accounts', requestedBy: 'owner', ...credentials, watcherPairingId: 9, ownerUserId: 'user_fixture', targets: [], accountCommand: { action: 'rebind' } }
  let published = 0
  const progress: any[] = []
  const ctx: any = {
    home, env: {}, credentials, fs: nodeFs(), now: () => Date.now(), pidAlive: () => true, log: () => {}, writeState: () => {},
    publishAccounts: async () => { published++ },
    client: {
      ack: async () => ({ ok: true }),
      job: async () => ({ ok: true, json: job }),
      progress: async (_: string, p: any) => { progress.push(p); return { ok: true } },
    },
  }
  ctx.accounts = createAccountWatcher(ctx, { list: () => [], probe: async () => true })
  await handleFrame(ctx, { op: job.op, rpcId })
  assert.deepEqual((await ctx.accounts.snapshot()).refusedRpcIds, [rpcId])
  assert.ok(published >= 1)
  assert.equal(progress.at(-1).state, 'failed')
})

test('the real watcher reads a stopped agent and saves the login for its next start, without a restart', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'account-stopped-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const write = (p: string, value: string) => {
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, value)
  }
  const credentials = { machineId: 'machine12345', pairingId: 9, backendUrl: 'http://127.0.0.1:1' }
  const stateDir = join(home, '.bgos-agent', '11'),
    cwd = join(home, 'agent'),
    pin = randomUUID()
  const row: any = {
    assistantId: '11', stateDir, pluginStateDir: stateDir, cwd, sessionId: pin,
    credentialsPath: join(home, '.bgos-agent', 'credentials-11.json'),
    recipe: { claudeConfigDir: null, cwd, assistantId: '11' },
    launcherLive: false, keepaliveDeclared: false,
  }
  write(row.credentialsPath, JSON.stringify({ userId: 'user_fixture', assistantId: 11, pairingId: 19, backendUrl: `${credentials.backendUrl}/api/v1` }))
  // The daemon's last word is an hour old: nothing runs this agent now.
  write(join(stateDir, 'agent-state.json'), JSON.stringify({
    schemaVersion: 1, assistantId: '11', pid: 101, updatedAt: new Date(Date.now() - 3600000).toISOString(), sessionId: pin,
    turnInFlight: true, pendingMessages: 0, pendingPermissions: 0, activeOperations: 0, turnSignal: 'hooks',
  }))
  let restarts = 0
  const watcher = createAccountWatcher({ home, credentials, now: () => Date.now(), env: {}, fs: nodeFs(), pidAlive: () => false, sleep: async () => {} }, {
    list: () => [row], probe: async () => true, eligible: async () => true,
    requestRestart: async () => { restarts++; return { ok: true } },
    verify: async () => ({ ok: true }),
  })
  const job = (accountCommand: any, targets: any[] = []) => watcher.run(randomUUID(), {
    op: 'helper_accounts', requestedBy: 'owner', ...credentials, watcherPairingId: 9, ownerUserId: 'user_fixture', targets, accountCommand,
  })
  await job({ action: 'add', label: 'Reserve' })
  const [b] = (await watcher.snapshot()).accounts.map((x: any) => x.id)
  await job({ action: 'assign', mode: 'now', accountId: b, assistantId: 11 }, [{ assistantId: 11, pairingId: 19 }])
  assert.equal(restarts, 0)
  assert.equal((await watcher.snapshot()).agents[0].status, 'saved')
  const registry = JSON.parse(readFileSync(join(home, '.bgos-agent', 'helper-accounts', 'registry.json'), 'utf8'))
  assert.equal(registry.targets['11'].choice, b)
})

test('without the pinned transcript the watcher never asks for a restart', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'account-pin-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const write = (p: string, value: string) => {
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, value)
  }
  const credentials = { machineId: 'machine12345', pairingId: 9, backendUrl: 'http://127.0.0.1:1' }
  const stateDir = join(home, '.bgos-agent', '11'),
    cwd = join(home, 'agent'),
    pin = randomUUID()
  const row: any = {
    assistantId: '11', stateDir, pluginStateDir: stateDir, cwd, sessionId: pin,
    credentialsPath: join(home, '.bgos-agent', 'credentials-11.json'),
    recipe: { claudeConfigDir: null, cwd, assistantId: '11' }, launcherLive: true,
  }
  write(row.credentialsPath, JSON.stringify({ userId: 'user_fixture', assistantId: 11, pairingId: 19, backendUrl: `${credentials.backendUrl}/api/v1` }))
  write(join(stateDir, 'agent-state.json'), JSON.stringify({
    schemaVersion: 1, assistantId: '11', pid: 101, updatedAt: new Date().toISOString(), sessionId: pin,
    turnInFlight: false, pendingMessages: 0, pendingPermissions: 0, activeOperations: 0, turnSignal: 'hooks',
  }))
  // The pinned conversation's transcript is NOT on disk.
  let restarts = 0
  const watcher = createAccountWatcher({ home, credentials, now: () => Date.now(), env: {}, fs: nodeFs(), pidAlive: () => true, sleep: async () => {} }, {
    list: () => [row], probe: async () => true, eligible: async () => true,
    requestRestart: async () => { restarts++; return { ok: true } },
    verify: async () => ({ ok: true }),
  })
  const job = (accountCommand: any, targets: any[] = []) => watcher.run(randomUUID(), {
    op: 'helper_accounts', requestedBy: 'owner', ...credentials, watcherPairingId: 9, ownerUserId: 'user_fixture', targets, accountCommand,
  })
  await job({ action: 'add', label: 'Reserve' })
  const [b] = (await watcher.snapshot()).accounts.map((x: any) => x.id)
  await job({ action: 'assign', mode: 'now', accountId: b, assistantId: 11 }, [{ assistantId: 11, pairingId: 19 }])
  assert.equal(restarts, 0)
  assert.equal((await watcher.snapshot()).agents[0].status, 'failed')
})

/** A saved login's folder names its Claude account: a fake status read, never the CLI. */
/** Each folder is another seat of one Team organization (the CLI's real key set: orgId and email). */
const folderAccount = (env: any) => seatToken(`seat-${String(env.CLAUDE_CONFIG_DIR ?? 'own').split(/[\\/]/).pop()}`)

type RigOptions = { copyOnRestart?: boolean; ownLogin?: boolean; env?: Record<string, string>; clock?: { skew: number }; exec?: (file: string, args: string[], opts: any) => Promise<any>; statusReader?: any }
async function limitSwitchRig(t: any, probe: (env: any) => Promise<any>, opts: RigOptions = {}) {
  const home = mkdtempSync(join(tmpdir(), 'account-limit-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const write = (p: string, value: string) => {
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, value)
  }
  const at = Date.now()
  const credentials = { machineId: 'machine12345', pairingId: 9, backendUrl: 'http://127.0.0.1:1' }
  const stateDir = join(home, '.bgos-agent', '11'),
    cwd = join(home, 'agent'),
    pin = randomUUID()
  // The watcher's clock (a test may move it on); the agent writes its state on the same clock.
  const clock = opts.clock ?? { skew: 0 }
  const state = (pid: number, extra: object = {}) =>
    write(join(stateDir, 'agent-state.json'), JSON.stringify({
      schemaVersion: 1, assistantId: '11', pid, updatedAt: new Date(Date.now() + clock.skew).toISOString(), sessionId: pin,
      turnInFlight: false, pendingMessages: 0, pendingPermissions: 0, activeOperations: 0, turnSignal: 'hooks', ...extra,
    }))
  const row: any = {
    assistantId: '11', stateDir, pluginStateDir: stateDir, cwd, sessionId: pin,
    credentialsPath: join(home, '.bgos-agent', 'credentials-11.json'),
    recipe: { claudeConfigDir: null, cwd, assistantId: '11', startedAt: new Date(at - 3600000).toISOString() },
    launcherLive: true,
  }
  write(row.credentialsPath, JSON.stringify({ userId: 'user_fixture', assistantId: 11, pairingId: 19, backendUrl: `${credentials.backendUrl}/api/v1` }))
  write(join(home, '.bgos-agent', 'watcher', 'credentials.json'), JSON.stringify(credentials))
  const calls = { eligible: 0, limitEligible: 0 }
  const watcher = createAccountWatcher({ home, credentials, now: () => Date.now() + clock.skew, env: opts.env ?? {}, fs: nodeFs(), pidAlive: () => true, sleep: async () => {} }, {
    list: () => [row],
    ...(opts.statusReader ? { statusReader: opts.statusReader } : opts.exec ? { exec: opts.exec } : { probe }),
    eligible: async () => { calls.eligible++; return false },
    limitEligible: async () => { calls.limitEligible++; return true },
    requestRestart: async (_row: any, { accountRestart }: any) => {
      if (accountRestart.publish() === false) return { ok: false }
      row.recipe = { ...row.recipe, claudeConfigDir: profileB }
      if (opts.copyOnRestart) {
        row.sessionId = randomUUID()
        write(transcriptPathFor({ configDir: profileB, cwd, sessionId: row.sessionId }),
          JSON.stringify({ sessionId: row.sessionId, forkedFrom: { sessionId: pin } }))
      }
      state(202, { sessionId: row.sessionId })
      return { ok: true }
    },
    verify: async () => ({ ok: true }),
  })
  const job = (accountCommand: any, targets: any[] = []) => watcher.run(randomUUID(), {
    op: 'helper_accounts', requestedBy: 'owner', ...credentials, watcherPairingId: 9, ownerUserId: 'user_fixture', targets, accountCommand,
  })
  // The logins are added well before the limit below: the add's own reads are not the first since it.
  const skew = clock.skew
  clock.skew = skew - 20 * 60_000
  await job({ action: 'add', label: 'Studio' })
  await job({ action: 'add', label: 'Reserve' })
  const [a, b] = (await watcher.snapshot()).accounts.map((x: any) => x.id)
  clock.skew = skew
  const profileA = join(home, '.bgos-agent', 'helper-accounts', a)
  const profileB = join(home, '.bgos-agent', 'helper-accounts', b)
  // On saved login A, or (ownLogin) on its own login: no config folder in its recipe, so ~/.claude.
  if (!opts.ownLogin) row.recipe.claudeConfigDir = profileA
  // At its limit: the owner's message is still owed and the picker holds the turn flag.
  state(101, { turnInFlight: true, pendingMessages: 1 })
  const transcript = transcriptPathFor({ configDir: opts.ownLogin ? join(home, '.claude') : profileA, cwd, sessionId: pin })
  const iso = (ms: number) => new Date(ms).toISOString()
  write(transcript, [
    JSON.stringify({ type: 'assistant', timestamp: iso(at - 600000), message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Earlier answer.' }] } }),
    JSON.stringify({ type: 'user', timestamp: iso(at - 120000), message: { role: 'user', content: '<channel chat_id="1" sender_type="user">next task</channel>' } }),
    JSON.stringify({ type: 'assistant', timestamp: iso(at - 60000), isApiErrorMessage: true, error: 'rate_limit',
      apiErrorParams: { rate_limit_info: { resetsAt: Math.floor((at + 3 * 3600000) / 1000) } },
      message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: "You've hit your Opus limit · resets 6pm (Asia/Dubai)" }] } }),
  ].join('\n') + '\n')
  /** The heartbeat before the limit (a minute before its line): every login, and an agent's own, read. */
  const beforeLimit = async () => {
    const back = clock.skew
    clock.skew = -120_000
    await watcher.snapshot()
    await watcher.tick()
    clock.skew = back
  }
  return { job, watcher, a, b, calls, transcript, cwd, pin, profileA, profileB, iso, at, clock, beforeLimit, home, row, credentials, write, state }
}

// The simulated launcher consumes the real restart marker on the clock's
// next step. Verification and the pin keeper share its scratch home.
async function pressedSwitchRig(t: any, liveAt: number, gate?: 'held' | 'asked' | 'old' | 'running' | 'newer write') {
  const rig = await limitSwitchRig(t, async () => true)
  const { home, row, credentials, cwd, pin, profileB, b, transcript, at, iso, write, state, clock } = rig
  const { assistantId, pairingId, userId } = JSON.parse(readFileSync(row.credentialsPath, 'utf8'))
  const pinPath = join(row.stateDir, 'session-id')
  write(pinPath, pin)
  row.supervisor = 'launcher-live'
  const marker = join(row.stateDir, 'restart-requested.json')
  row.liveMarkerPath = join(row.pluginStateDir, 'channel-live.json')
  const now = () => at + clock.skew
  const child = randomUUID()
  const childPath = sessionTranscriptPath(home, cwd, child, profileB)
  const env: Record<string, string> = {}
  const restarts: number[] = []
  const fs = nodeFs()
  const keeper = new SessionPinKeeper({
    home, cwd, assistantId, configDir: profileB, exists: existsSync, readFile: fs.readFile,
  })
  function stamp(sessionId: string, path: string, ms: number) {
    const hook = hookSpoolPathFor({ home, env: {}, sessionId })
    write(hook, '')
    const when = new Date(ms)
    for (const file of [hook, path]) utimesSync(file, when, when)
  }
  write(transcript, JSON.stringify({ type: 'assistant', timestamp: iso(at - 600_000) }) + '\n')
  stamp(pin, transcript, at - 600_000)
  state(101, { updatedAt: iso(at - 5000), lastActivityAt: iso(at - 5000) })
  const advance = async (ms: number) => {
    if (existsSync(marker)) {
      rmSync(marker)
      restarts.push(clock.skew)
      const session = readFileSync(pinPath, 'utf8')
      launch(session, env)
      row.recipe.claudeConfigDir = env.CLAUDE_CONFIG_DIR
      row.recipe.startedAt = iso(now())
      if (row.recipe.claudeConfigDir === rig.profileA) {
        state(303, { sessionId: session })
        write(row.liveMarkerPath, JSON.stringify({ bootedAt: iso(now() + 1), lastLiveAt: iso(now() + 2) }))
      } else if (!gate) {
        stamp(child, childPath, at + 3000)
        state(202, { sessionId: child, updatedAt: iso(at + 3000), lastActivityAt: iso(at + 3000) })
      }
    }
    clock.skew += ms
    if (gate && clock.skew === 66_000) {
      const status = join(row.stateDir, 'launch-status')
      write(status, gate === 'asked' ? 'outcome=gate-refused:account answered=[] compact=on\n' : 'outcome=gate-held:account\n')
      // its daemon is up beside the question, and knows the session
      if (gate === 'asked') state(202, { claudePid: 100, sessionId: pin, updatedAt: iso(now()), lastActivityAt: iso(at - 600_000) })
      const held = new Date(gate === 'old' ? at - 1000 : now())
      utimesSync(status, held, held)
      if (gate === 'newer write') stamp(pin, transcript, now() + 1)
    }
    if (!gate && clock.skew % SESSION_PIN_CHECK_MS === 0) {
      keeper.check({ sessionId: child, holdsChannel: true, homeConfirmed: true, printMode: false, seenAtMs: at + 3000 }, now())
    }
    if (clock.skew - restarts[0] === liveAt) {
      if (gate) state(202)
      write(row.liveMarkerPath, JSON.stringify({ bootedAt: iso(at + restarts[0] + 1), lastLiveAt: iso(now()) }))
    }
  }
  const launch = (sessionId: string, launchEnv: Record<string, string>) => applyHelperAccount({
    home, cwd, env: launchEnv, assistantId, sessionId, sessionTranscriptPath, previousConfigDir: row.recipe.claudeConfigDir, now,
  })
  const ctx = {
    home, credentials, now, env: {}, fs, pidAlive: (pid: number) => !gate || !restarts.length || pid !== 101,
    sleep: advance, platform: 'linux', uid: null,
    exec: async () => {
      const command = gate && gate !== 'running' && gate !== 'asked' && restarts.length ? '/sbin/init' : `claude --resume ${restarts.length && !gate ? child : pin}`
      return { code: 0, stdout: `100 1 501 Tue Aug 25 08:00:00 2026 ${command}\n`, stderr: '' }
    },
  }
  const ports = {
    list: () => [{ ...row, sessionId: fs.readFile(pinPath) }],
    probe: async (env: any) => ({ read: true, signedIn: true, account: folderAccount(env) }),
  }
  const watcher = createAccountWatcher(ctx, ports)
  const rpcId = randomUUID()
  const assign = (mode: string, accountId?: string, id = randomUUID()) => watcher.run(id, {
    op: 'helper_accounts', requestedBy: 'owner', ...credentials, watcherPairingId: credentials.pairingId,
    ownerUserId: userId, targets: [{ assistantId, pairingId }],
    accountCommand: { action: 'assign', mode, accountId, assistantId },
  })
  const press = () => assign('now', b, rpcId)
  const target = () => readAccountRegistry(home).targets[assistantId]
  function interrupt() {
    const registry = readAccountRegistry(home)
    registry.targets[assistantId] = {
      assistantId, pairingId, rpcId, choice: b, transition: { desired: b, previous: rig.a, pin },
    }
    write(join(dirname(profileB), 'registry.json'), JSON.stringify(registry))
  }
  return { ...rig, watcher, press, restarts, target, child, childPath, pinPath, env, launch, advance, rpcId, assistantId,
    ctx, ports, stamp, interrupt, assign }
}

// A person's launcher with a generation 2 service waiting behind it. The real
// inventory reads the files and restartAgent must list processes a second time
// to decide who owns this launcher. No restart, eligibility or verify port.
async function markerRig(t: any, stopped = false) {
  const r = await pressedSwitchRig(t, Infinity)
  const { row, write, home, cwd, at, iso, pin, transcript } = r
  mkdirSync(cwd, { recursive: true })
  const marker = join(row.stateDir, 'restart-requested.json')
  const probe = join(row.stateDir, 'probe-requested.json')
  const recipe = (dir: string, start: number) => write(join(row.stateDir, 'launch.json'),
    JSON.stringify(buildLaunchRecipe({ ...row.recipe, pid: 1001, claudeConfigDir: dir, startedAt: iso(start) })))
  recipe(r.profileA, at - 3_600_000)
  // A is both the running profile and the launcher's saved choice.
  const registry = readAccountRegistry(home)
  registry.targets[11] = { assistantId: 11, pairingId: 19, choice: r.a }
  write(join(dirname(r.profileA), 'registry.json'), JSON.stringify(registry))
  write(join(row.stateDir, 'supervisor.json'), JSON.stringify({ pid: 1001, capabilities: ['relaunch'], supervised: false }))
  write(join(row.stateDir, 'supervisor-generation'), '2')
  write(join(home, '.config/systemd/user/bgos-agent-11.service'), '[Service]\n')
  if (stopped) {
    r.state(101, { updatedAt: iso(at - 3_610_000) })
    write(transcript, JSON.stringify({
      type: 'queue-operation', operation: 'enqueue', timestamp: iso(at - 3_600_000),
      content: '<channel sender_type="user">old task</channel>',
    }) + '\n')
    r.stamp(pin, transcript, at - 3_600_000)
  } else {
    r.state(101, { lastActivityAt: iso(at - 600_001), updatedAt: iso(at - 5_000) })
  }
  const ps = {
    live: stopped ? 0 : 101, listings: 0, sessionId: pin,
    onList: (_n: number) => {},
  }
  const ctx = {
    ...r.ctx, env: { BGOS_PLUGIN_STATE_DIR: dirname(row.stateDir) }, modules: { observeMarketplaceInstall },
    pidAlive: (pid: number) => pid === 1001 || pid === ps.live,
    execSync: (file: string) => ({ code: 0, stdout: file === 'ps' ? '1001 01:00:00 node /bin/hoai-core.mjs\n' : '' }),
    exec: async (file: string) => {
      assert.equal(file, 'ps')
      const stdout = '1001 1 501 Tue Aug 25 08:00:00 2026 node /bin/hoai-core.mjs\n' +
        (ps.live ? `100 1001 501 Tue Aug 25 08:00:00 2026 claude --resume ${ps.sessionId}\n` : '')
      ps.onList(++ps.listings)
      return { code: 0, stdout, stderr: '' }
    },
    sleep: async (ms: number) => { r.clock.skew += ms },
  }
  // Recovery needs no sign-in read. A new owner press uses the rig's two signed-in fixture profiles.
  const recover = () => createAccountWatcher(ctx)
  const watcher = createAccountWatcher(ctx, { probe: r.ports.probe })
  const press = (mode = 'now', owner = watcher, id = r.rpcId, accountId = r.b) => owner.run(id, {
    op: 'helper_accounts', requestedBy: 'owner', ...r.credentials, watcherPairingId: 9,
    ownerUserId: 'user_fixture', targets: [{ assistantId: 11, pairingId: 19 }],
    accountCommand: { action: 'assign', mode, ...(mode !== 'auto' && { accountId }), assistantId: 11 },
  })
  return { ...r, marker, probe, recipe, ctx, ps, recover, watcher, press }
}

type MarkerRig = Awaited<ReturnType<typeof markerRig>>

function preferProfile(r: MarkerRig, profile = r.profileB) {
  const usage = join(profile, 'state', 'usage', 'last-status.json')
  r.write(usage, JSON.stringify({ rate_limits: { seven_day: { used_percentage: 5, resets_at: Math.floor(r.at / 1000) + 86400 } } }))
  utimesSync(usage, new Date(r.at - 1000), new Date(r.at - 1000))
}

function hitLimit(r: MarkerRig, at = r.ctx.now() - 30_000, scope = 'Opus', uuid?: string) {
  fs.appendFileSync(r.transcript, JSON.stringify({
    type: 'assistant', uuid, timestamp: r.iso(at), isApiErrorMessage: true, error: 'rate_limit',
    apiErrorParams: { rate_limit_info: { resetsAt: Math.floor((r.at + 3 * 3600_000) / 1000) } },
    message: { role: 'assistant', content: [{ type: 'text', text: `You've hit your ${scope} limit` }] },
  }) + '\n')
}

function idle(r: MarkerRig, fields = {}) {
  r.state(r.ps.live, { lastActivityAt: r.iso(r.at - 610_000), updatedAt: r.iso(r.ctx.now()), ...fields })
}

function resumePin(r: MarkerRig, sessionId: typeof r.pin) {
  r.clock.skew += 60_000
  r.write(r.pinPath, sessionId)
  r.ps.sessionId = sessionId
  idle(r, { sessionId })
}

function refuseMarkers(r: MarkerRig, count: number) {
  const attempts: string[] = []
  const { writeFile } = r.ctx.fs
  r.ctx.fs.writeFile = (path, text, opts) => {
    if (path === r.marker) {
      attempts.push(readFileSync(r.pinPath, 'utf8'))
      if (attempts.length <= count) throw new Error('marker write refused')
    }
    writeFile(path, text, opts)
  }
  return attempts
}

function answerRestart(r: MarkerRig) {
  const starts: number[] = []
  r.ctx.sleep = async ms => {
    if (existsSync(r.marker)) {
      starts.push(r.clock.skew)
      fs.unlinkSync(r.marker)
      r.recipe(join(dirname(r.profileA), r.target().choice), r.ctx.now() + 1)
      r.ps.live++
      idle(r, { sessionId: readFileSync(r.pinPath, 'utf8') })
      r.write(r.row.liveMarkerPath, JSON.stringify({ pid: r.ps.live, bootedAt: r.iso(r.ctx.now() + 2), lastLiveAt: r.iso(r.ctx.now() + ms) }))
    }
    r.clock.skew += ms
  }
  return starts
}

for (const change of ['conversation', 'daemon', 'source profile', 'stopped agent']) {
  test(`one shot N1: changing the ${change} during the login read invalidates the press`, async t => {
    const r = await markerRig(t)
    const session = change === 'conversation' ? randomUUID() : r.pin
    const starts = answerRestart(r)
    const list = r.ctx.exec
    r.ctx.exec = async file => {
      const result = await list(file)
      result.stdout = result.stdout.replace(r.pin, session).replace('100 1001', '200 1001')
      return result
    }
    if (change === 'stopped agent') {
      r.ps.live = 0
      fs.unlinkSync(join(r.row.stateDir, 'supervisor.json'))
      r.recipe(r.profileA, r.at - 3600_000)
    }
    let changed = false
    const watcher = createAccountWatcher(r.ctx, { probe: async (env: NodeJS.ProcessEnv) => {
      if (!changed && env.CLAUDE_CONFIG_DIR === r.profileB) {
        await new Promise(resolve => setImmediate(resolve))
        changed = true
        if (session !== r.pin) {
          const path = sessionTranscriptPath(r.home, r.cwd, session, r.profileA)
          r.write(r.pinPath, session)
          r.write(path, JSON.stringify({ type: 'assistant', timestamp: r.iso(r.at), sessionId: session }) + '\n')
          r.stamp(session, path, r.at)
        }
        if (change === 'source profile') {
          r.recipe(r.profileB, r.at - 1000)
          r.write(sessionTranscriptPath(r.home, r.cwd, session, r.profileB), readFileSync(r.transcript, 'utf8'))
        } else r.ps.live = 202
        idle(r, { sessionId: session })
      }
      return r.ports.probe(env)
    } })
    await r.press('now', watcher)
    const first = watcher.lastStatus()
    r.clock.skew = 60_000
    idle(r, { sessionId: session })
    await watcher.tick()
    assert.ok(changed)
    assert.deepEqual([first, watcher.lastStatus(), starts], ['failed', 'failed', []])
    assert.equal(r.target().choice, r.a)
    assert.equal(r.target().rule, undefined)
    assert.ok(!existsSync(r.marker) && !existsSync(r.probe))
    if (change !== 'source profile') assert.ok(!existsSync(sessionTranscriptPath(r.home, r.cwd, session, r.profileB)))
    const snap = await watcher.snapshot()
    assert.equal(snap.statusRpcId, r.rpcId)
    assert.match(snap.statusReason!, change === 'conversation' ? /another conversation/ : /changed|started/)
  })
}

for (const event of ['first pick', 'limit', 'throwing command']) {
  test(`one shot N2: Auto issues one service command across watcher reloads (${event})`, async t => {
    const r = await markerRig(t)
    r.clock.skew = -120_000
    await r.watcher.snapshot()
    await r.watcher.tick()
    r.clock.skew = 0
    if (event === 'limit') hitLimit(r)
    else preferProfile(r)
    const ps = r.ctx.exec
    r.write(join(r.row.stateDir, 'supervisor.json'), JSON.stringify({ pid: 1001, capabilities: ['relaunch'], supervised: true }))
    const unit = join(r.home, '.config/systemd/user/bgos-agent-11.service')
    r.write(unit, '[Service]\nEnvironment=HOME=' + r.home + '\nExecStart=' + join(r.row.stateDir, 'run.sh') + '\n')
    const calls: unknown[] = []
    r.ctx.exec = async (file, args?: readonly string[]) => {
      if (file === 'ps') return ps(file)
      assert.equal(file, 'systemctl')
      if (args?.[1] === 'show') return { code: 0, stdout: 'LoadState=loaded\nActiveState=active\nFragmentPath=' + unit + '\nEnvironment=HOME=' + r.home + '\n', stderr: '' }
      calls.push([args?.[1], r.clock.skew, r.target().choice, r.target().status])
      if (event === 'throwing command') throw new Error('permission denied')
      return { code: 1, stdout: '', stderr: 'permission denied' }
    }
    await r.press('auto')
    const reload = createAccountWatcher(r.ctx, { probe: r.ports.probe })
    for (const ms of [60_000, 120_000, 180_000, 3600_000]) {
      r.clock.skew = ms
      idle(r)
      await reload.tick()
    }
    assert.deepEqual(calls, [['restart', 0, r.b, 'restarting']])
    assert.equal(r.target().choice, r.a)
    assert.equal(r.target().armed, true)
    assert.equal(r.target().limitSeenAt, event === 'limit' ? r.at - 30_000 : undefined)
    const snap = await reload.snapshot()
    assert.deepEqual([snap.status, snap.agents[0].rule], ['failed', { mode: 'auto' }])
    assert.match(snap.statusReason!, /restart/)
    assert.doesNotMatch(snap.statusReason!, /permission denied/)
  })
}

for (const mode of ['auto', 'limit']) {
  test(`one shot N3: ${mode} refuses at the permission check, with no expiry during later failed reads`, async t => {
    const r = await markerRig(t)
    const watcher = createAccountWatcher(r.ctx, { probe: async (env: NodeJS.ProcessEnv) =>
      env.CLAUDE_CONFIG_DIR === r.profileB && r.clock.skew >= 60_000 && r.clock.skew < 1_920_000
        ? { read: false } : r.ports.probe(env) })
    const starts = answerRestart(r)
    r.clock.skew = -120_000
    await watcher.snapshot()
    await r.press(mode, watcher)
    assert.equal(watcher.lastStatus(), 'waiting_for_limit')
    r.clock.skew = 0
    hitLimit(r)
    const trace = []
    for (let i = 0; i <= 32; i++) {
      r.clock.skew = i * 60_000
      idle(r, { pendingPermissions: Number(i === 0) })
      await watcher.tick()
      const snap = await watcher.snapshot()
      if (i > 0) assert.equal(snap.accounts.find(a => a.id === r.b)?.signedIn, i === 32)
      if ([0, 1, 30, 31, 32].includes(i)) trace.push(snap.status)
    }
    assert.deepEqual(trace, Array(5).fill('failed'))
    assert.deepEqual(starts, [])
    assert.equal(r.target().rule?.mode, mode === 'auto' ? mode : undefined)
    assert.equal(r.target().rule?.hold, undefined)
    assert.match((await watcher.snapshot()).statusReason!, /^.*permission.*\.$/)
    assert.doesNotMatch((await watcher.snapshot()).statusReason!, /30 minutes/)
  })
}

test('one shot N4: a permission through minute 31 leaves Auto on for a distinct limit', async t => {
  const r = await markerRig(t)
  r.clock.skew = -120_000
  await r.watcher.snapshot()
  await r.press('auto')
  assert.equal(r.target().armed, true)
  const starts = answerRestart(r)
  hitLimit(r, r.at - 30_000)
  for (let i = 0; i <= 31; i++) {
    r.clock.skew = i * 60_000
    idle(r, { pendingPermissions: 1 })
    await r.watcher.tick()
  }
  const after = [r.target().rule?.mode, (await r.watcher.snapshot()).agents[0].rule?.mode]
  r.clock.skew = 1_920_000
  idle(r)
  fs.appendFileSync(r.transcript, JSON.stringify({ type: 'assistant', timestamp: r.iso(r.ctx.now()),
    message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'answered' }] } }) + '\n')
  await r.watcher.tick()
  await r.watcher.snapshot()
  r.clock.skew = 2_040_000
  hitLimit(r)
  idle(r, { turnInFlight: true, pendingMessages: 1 })
  await r.watcher.tick()
  assert.deepEqual(starts, [2_040_000])
  assert.deepEqual(after, ['auto', 'auto'])
  assert.deepEqual([r.watcher.lastStatus(), r.target().rule.mode], ['back_online', 'auto'])
})

test('one shot N5: a ninth session proven to be a fork cannot evict the launch pin’s earlier answer', async t => {
  const r = await markerRig(t)
  const { env, home, assistantId, row, cwd, childPath, child, at, iso, pin } = r
  const root = join(home, 'hook-rebinding')
  let stops = 0, delivered = ''
  let intake: ReturnType<typeof startHookIntake>
  const secondPrompt = randomUUID()
  function send(id: string, start: number, events = ['UserPromptSubmit', 'Stop', 'SessionEnd']) {
    const path = sessionTranscriptPath(home, cwd, id, r.profileB)
    if (!existsSync(path)) r.write(path, JSON.stringify({ sessionId: id, ...(id === child && { forkedFrom: { sessionId: pin } }) }) + '\n')
    const ended = events.includes('SessionEnd')
    const turn = { session_id: id, transcript_path: path, prompt_id: ended ? randomUUID() : secondPrompt }
    delivered = 'channel ' + turn.prompt_id
    const lines = events.map((event, i) => JSON.stringify({
      id: randomUUID(), receivedAt: start + i * 1000 + 5, startedAt: start + i * 1000, event,
      payload: { ...turn, prompt: delivered, hook_event_name: event },
    }))
    const file = sessionSpoolPath(root, id)
    r.write(file, (r.ctx.fs.readFile(file) ?? '') + lines.join('\n') + '\n')
    intake.pump()
    assert.equal(intake.bound(), ended ? null : pin)
    r.state(202, { sessionId: intake.bound(), turnSignal: ended ? 'none' : 'hooks' })
  }
  r.ctx.sleep = async ms => {
    const elapsed = r.clock.skew += ms
    if (elapsed === 3000) {
      fs.unlinkSync(r.marker)
      r.launch(pin, env)
      r.recipe(r.profileB, at + 1)
      r.ps.live = 202
      const record = createHelperAnswerRecorder({ env, home, assistantId, stateDir: row.pluginStateDir, projectDir: dirname(childPath), cwd })
      intake = startHookIntake({
        stateRoot: root, projectDir: dirname(childPath), baseDir: cwd, isArmed: () => true,
        watch: () => null, provesDelivery: prompt => prompt === delivered, now: r.ctx.now,
        onEvent(payload, line) {
          if (!parseHookEvent(payload)) return
          if (payload.hook_event_name === 'Stop') stops++
          record(payload, line.startedAt)
        },
      })
      t.after(() => intake.stop())
    }
    if (elapsed % 9000 === 0 && elapsed <= 81_000) send(elapsed === 9000 ? pin : elapsed === 81_000 ? child : randomUUID(), at + elapsed - 2500)
    if (elapsed === 90_000) send(pin, at + 89_500, ['UserPromptSubmit'])
    if (elapsed === 93_000) r.write(row.liveMarkerPath, JSON.stringify({ pid: 202, bootedAt: iso(at + 3001), lastLiveAt: iso(r.ctx.now()) }))
  }
  await r.press()
  assert.equal(r.watcher.lastStatus(), 'back_online')
  const answer = async () => (await r.watcher.snapshot()).agents[0].answer?.at
  const first = await answer()
  r.clock.skew = 102_000
  send(pin, at + 101_000, ['Stop'])
  assert.equal(stops, 10)
  assert.deepEqual([first, await answer()], [iso(at + 7500), iso(at + 7500)])
  const receipt = readFileSync(join(row.pluginStateDir, ACCOUNT_ANSWER_FILE))
  assert.ok(receipt.length <= 1024)
  const times = JSON.parse(receipt.toString()).firstBySession
  assert.equal(Object.keys(times).length, 8)
  assert.equal(times[child], at + 79_500)
})

test('one shot N6: Switch now records A’s Opus limit before Auto can pick A again', async t => {
  const r = await markerRig(t)
  const starts = answerRestart(r)
  preferProfile(r, r.profileA)
  hitLimit(r)
  // The press is the first look at the limit. Both launches have been quiet for ten minutes.
  r.clock.skew = 660_000
  idle(r)
  await r.press('now')
  assert.deepEqual([r.watcher.lastStatus(), r.target().choice], ['back_online', r.b])

  r.clock.skew = 1_320_000
  idle(r)
  const reload = createAccountWatcher(r.ctx, { probe: r.ports.probe })
  await r.press('auto', reload, randomUUID())
  await reload.tick()
  assert.deepEqual(starts, [660_000])
  assert.equal(r.target().choice, r.b)
  const { accounts } = await reload.snapshot()
  assert.deepEqual(accounts.find(a => a.id === r.a)?.limits,
    [{ model: 'opus', until: r.iso(Math.floor(r.at / 1000) * 1000 + 3 * 3600_000) }])
  assert.equal(accounts.find(a => a.id === r.b)?.limits, undefined)
})

test('one shot N7: a failed Switch at limit leaves Auto its first decision for that event', async t => {
  const r = await markerRig(t)
  const starts = answerRestart(r)
  r.clock.skew = -120_000
  await r.watcher.snapshot()
  r.clock.skew = 0
  hitLimit(r)
  const attempts = refuseMarkers(r, 1)
  await r.press('limit')
  assert.deepEqual([attempts.length, r.watcher.lastStatus(), r.target().choice, r.target().rule], [1, 'failed', r.a, undefined])

  r.clock.skew = 60_000
  idle(r)
  const reload = createAccountWatcher(r.ctx, { probe: r.ports.probe })
  await reload.tick()
  assert.equal(attempts.length, 1, 'the failed press cannot resume')
  await r.press('auto', reload, randomUUID())
  await reload.tick()
  assert.deepEqual(starts, [60_000])
  assert.deepEqual([attempts.length, reload.lastStatus(), r.target().choice], [2, 'back_online', r.b])
})

test('one shot N7: a manual refusal cannot restore an Auto decision already spent', async t => {
  const r = await markerRig(t)
  const attempts = refuseMarkers(r, 2)
  const starts = answerRestart(r)
  r.clock.skew = -120_000
  await r.watcher.snapshot()
  r.clock.skew = 0
  hitLimit(r)
  await r.press('auto')
  await r.press('limit', r.watcher, randomUUID())
  assert.deepEqual(attempts, [r.pin, r.pin])
  await r.press('auto', r.watcher, randomUUID())
  await r.watcher.tick()
  assert.deepEqual(starts, [])
})

for (const timing of ['earlier', 'equal']) {
  test(`one shot N8: another pin gets its own Auto decision at an ${timing} limit time`, async t => {
    const r = await markerRig(t)
    const starts = answerRestart(r)
    const attempts = refuseMarkers(r, timing === 'equal' ? 1 : 2)
    r.clock.skew = -120_000
    await r.watcher.snapshot()
    await r.press('auto')
    r.clock.skew = 0
    hitLimit(r, r.at - 30_000)
    await r.watcher.tick()
    assert.deepEqual(attempts, [r.pin])
    assert.equal(r.watcher.lastStatus(), 'failed')

    const other = randomUUID()
    const transcript = sessionTranscriptPath(r.home, r.cwd, other, r.profileA)
    hitLimit({ ...r, transcript }, r.at - (timing === 'earlier' ? 60_000 : 30_000))
    resumePin(r, other)
    await r.watcher.tick()
    assert.deepEqual(attempts, [r.pin, other])
    if (timing === 'equal') {
      assert.deepEqual(starts, [60_000])
      assert.deepEqual([r.watcher.lastStatus(), r.target().pin, r.target().choice], ['back_online', other, r.b])
      return
    }

    // Two refusals. Return with the original login reads available, then reload on the other pin.
    resumePin(r, r.pin)
    await r.watcher.tick()
    resumePin(r, other)
    await r.watcher.tick()
    const reload = createAccountWatcher(r.ctx, { probe: r.ports.probe })
    await r.press('auto', reload, randomUUID())
    await reload.tick()
    assert.deepEqual(attempts, [r.pin, other])
    assert.deepEqual(starts, [])
  })
}

test('one shot N8: equal times on different pins cannot transfer proof of the limited login', async t => {
  const r = await markerRig(t)
  const attempts = refuseMarkers(r, 1)
  const starts = answerRestart(r)
  r.clock.skew = -120_000
  await r.watcher.snapshot()
  r.clock.skew = 0
  hitLimit(r)
  await r.press('auto')
  assert.deepEqual(attempts, [r.pin])
  // The other transcript carries a limit from before this launch. Its login is unknown.
  const other = randomUUID()
  hitLimit({ ...r, transcript: sessionTranscriptPath(r.home, r.cwd, other, r.profileA) })
  r.recipe(r.profileA, r.at - 10_000)
  resumePin(r, other)
  await r.watcher.tick()
  assert.deepEqual(starts, [])
  assert.equal(r.watcher.lastStatus(), 'waiting_for_room')
})

function atSecond(r: MarkerRig, seconds: number, fields = {}) {
  r.clock.skew = seconds * 1000
  idle(r, { sessionId: r.ps.sessionId, ...fields })
}

async function observeOpusLimit(r: MarkerRig, watcher = r.watcher, withUuid = true) {
  atSecond(r, -120)
  await watcher.snapshot()
  atSecond(r, 0)
  hitLimit(r, r.at - 30_000, 'Opus', withUuid ? randomUUID() : undefined)
  await watcher.snapshot()
  await watcher.tick()
  assert.deepEqual(r.target().limitAccount, { atMs: r.at - 30_000, token: folderAccount({ CLAUDE_CONFIG_DIR: r.profileA }) })
}

function breakLaunchTime(r: MarkerRig, start: string) {
  const path = join(r.row.stateDir, 'launch.json')
  const recipe = JSON.parse(readFileSync(path, 'utf8'))
  if (start === 'missing') delete recipe.startedAt
  else recipe.startedAt = 'unknown'
  r.write(path, JSON.stringify(recipe))
}

for (const mode of ['auto', 'limit']) {
  for (const start of ['missing', 'unparseable']) {
    test(`R1: ${mode} cannot attribute a copied refusal to B when its launch time is ${start}`, async t => {
      const r = await markerRig(t)
      await r.job({ action: 'add', label: 'Third' })
      const c = readAccountRegistry(r.home).accounts[2].id
      preferProfile(r, join(dirname(r.profileA), c))
      // Keep the same reader, with reads of B on both sides of A's refusal.
      await observeOpusLimit(r)
      const pin = randomUUID()
      const copy = sessionTranscriptPath(r.home, r.cwd, pin, r.profileB)
      r.write(copy, readFileSync(r.transcript, 'utf8').trim().split('\n').map(line =>
        JSON.stringify({ ...JSON.parse(line), sessionId: pin, forkedFrom: { sessionId: r.pin } })).join('\n') + '\n')
      resumePin(r, pin)
      r.ps.live = 202
      r.recipe(r.profileB, r.ctx.now())
      breakLaunchTime(r, start)
      const starts = answerRestart(r)
      const attempts = refuseMarkers(r, 0)
      for (const seconds of [90, 150]) {
        atSecond(r, seconds, { turnInFlight: true, pendingMessages: 1, activeOperations: 1 })
        if (seconds === 90) await r.press(mode, r.watcher, r.rpcId, c)
        await r.watcher.tick()
      }
      assert.deepEqual(starts, [])
      assert.deepEqual(attempts, [])
      const snapshot = await r.watcher.snapshot()
      assert.equal(snapshot.agents[0].accountId, r.b)
      assert.equal(snapshot.accounts[1].limits, undefined)
      assert.equal(r.target().limitAccount.token, null)
      assert.equal(r.target().rule.mode, mode)
    })
  }

  test(`R1: ${mode} cannot use even a kept login without a launch time`, async t => {
    const r = await markerRig(t)
    await observeOpusLimit(r)
    const starts = answerRestart(r)
    breakLaunchTime(r, 'missing')
    atSecond(r, 120)
    await r.press(mode)
    assert.deepEqual(starts, [])
    assert.equal(r.target().status, 'waiting_for_room')
  })

  test(`R2: late ${mode} moves an idle agent immediately after restarting on the same login`, async t => {
    const r = await markerRig(t)
    await r.job({ action: 'add', label: 'Third' })
    const c = readAccountRegistry(r.home).accounts[2].id
    preferProfile(r, join(dirname(r.profileA), c))
    // Cover a refusal with a UUID and one without, with and without an intervening tick.
    await observeOpusLimit(r, r.watcher, mode === 'auto')
    const starts = answerRestart(r)
    r.ps.live = 202
    atSecond(r, 60)
    r.recipe(r.profileA, r.ctx.now())
    const watcher = createAccountWatcher(r.ctx, { probe: r.ports.probe })
    if (mode === 'auto') await watcher.tick()
    atSecond(r, 120)
    await r.press(mode, watcher, r.rpcId, c)
    assert.deepEqual(starts, [120_000])
    assert.equal(r.target().choice, c)
    assert.equal(r.target().status, 'back_online')
    atSecond(r, 240)
    await watcher.tick()
    assert.deepEqual(starts, [120_000])
  })

  for (const when of ['at press', 'during login read', 'before marker']) {
    test(`R2: late ${mode} refuses to interrupt the restarted login when busy ${when}`, async t => {
      const r = await markerRig(t)
      await observeOpusLimit(r)
      r.ps.live = 202
      r.recipe(r.profileA, r.at + 60_000)
      atSecond(r, 120)
      const busy = () => idle(r, { turnInFlight: true, pendingMessages: 1, activeOperations: 1 })
      if (when === 'at press') busy()
      const watcher = createAccountWatcher(r.ctx, { probe: async (env: NodeJS.ProcessEnv) => {
        if (when === 'during login read' && env.CLAUDE_CONFIG_DIR === r.profileB) busy()
        return r.ports.probe(env)
      } })
      r.ps.onList = n => { if (when === 'before marker' && n === 2) busy() }
      const attempts = refuseMarkers(r, 0)
      const starts = answerRestart(r)
      await r.press(mode, watcher)
      assert.deepEqual(attempts, [])
      assert.deepEqual(starts, [])
      assert.equal(r.target().choice, r.a)
      assert.equal(r.target().statusReason, 'turn_or_message_pending')
      if (when === 'before marker') assert.equal(r.ps.listings, 2)
    })
  }
}

for (const change of ['unbound record', 'different event', 'changed seat']) {
  test(`R2: no restart on the same saved profile with a conflict (${change})`, async t => {
    const r = await markerRig(t)
    await observeOpusLimit(r, r.watcher, change !== 'unbound record')
    const starts = answerRestart(r)
    const state = readAccountRegistry(r.home)
    if (change === 'unbound record') {
      // Round 8 knew the token and time, but did not record the source profile.
      const { atMs, token, until } = state.targets[11].limitsBySession[r.pin]
      state.targets[11].limitsBySession[r.pin] = { atMs, token, until }
      r.write(join(dirname(r.profileA), 'registry.json'), JSON.stringify(state))
    }
    if (change === 'different event') hitLimit(r, r.at - 30_000, 'Opus', randomUUID())
    r.ps.live = 202
    r.recipe(r.profileA, r.at + 60_000)
    atSecond(r, 120)
    const watcher = createAccountWatcher(r.ctx, { probe: async (env: NodeJS.ProcessEnv) =>
      change === 'changed seat' && env.CLAUDE_CONFIG_DIR === r.profileA
        ? { read: true, signedIn: true, account: seatToken('other') } : r.ports.probe(env) })
    await r.press('limit', watcher)
    await watcher.tick()
    assert.deepEqual(starts, [])
    assert.equal(r.target().choice, r.a)
  })
}

for (const mode of ['auto', 'limit']) for (const when of ['standing', 'new press']) {
  test(`one shot N9: ${when} ${mode} cannot interrupt B on returning to A's earlier conversation`, async t => {
    const r = await markerRig(t)
    const attempts = refuseMarkers(r, 0)
    const starts = answerRestart(r)
    const state = readAccountRegistry(r.home)
    delete state.targets[11]
    r.write(join(dirname(r.profileA), 'registry.json'), JSON.stringify(state))
    const { credentials: { machineId } } = r
    const computer = (accountId: string) => r.watcher.run(randomUUID(), {
      op: 'helper_accounts', requestedBy: 'owner', machineId, watcherPairingId: 9,
      ownerUserId: 'user_fixture', targets: [], accountCommand: { action: 'assign', mode: 'now', accountId },
    })
    atSecond(r, -120)
    await r.job({ action: 'add', label: 'Third' })
    const c = readAccountRegistry(r.home).accounts[2].id
    await computer(r.a)
    // Leave the standing rule waiting for another readable login.
    const watcher = createAccountWatcher(r.ctx, { probe: async (env: NodeJS.ProcessEnv) =>
      env.CLAUDE_CONFIG_DIR === r.profileA ? r.ports.probe(env) : { read: false } })
    if (when === 'standing') await r.press(mode, watcher, r.rpcId, c)
    await observeOpusLimit(r, watcher)
    const other = randomUUID()
    const transcript = sessionTranscriptPath(r.home, r.cwd, other, r.profileA)
    hitLimit({ ...r, transcript }, r.at + 30_000, 'weekly', randomUUID())
    resumePin(r, other)
    await watcher.snapshot()
    await watcher.tick()
    assert.equal(r.target().limitAccount.atMs, r.at + 30_000)
    if (when === 'standing') assert.equal(r.target().status, 'waiting_for_room')

    atSecond(r, 120)
    await computer(r.b)
    // A Helper from before agents kept their login changed this default: it wrote no note.
    const older = readAccountRegistry(r.home)
    delete older.targets[11].choice
    delete older.targets[11].kept
    r.write(join(dirname(r.profileA), 'registry.json'), JSON.stringify(older))
    assert.equal(r.target().choice, undefined)
    preferProfile(r)
    resumePin(r, r.pin)
    // At +180 s the launcher independently follows the computer default, carrying P to B.
    const env: Record<string, string> = {}
    r.launch(r.pin, env)
    assert.equal(env.CLAUDE_CONFIG_DIR, r.profileB)
    r.recipe(r.profileB, r.ctx.now())
    r.ps.live = 202
    const list = r.ctx.exec
    r.ctx.exec = async file => {
      const result = await list(file)
      result.stdout = result.stdout.replace('100 1001', '200 1001')
      return result
    }
    fs.appendFileSync(sessionTranscriptPath(r.home, r.cwd, r.pin, r.profileB), JSON.stringify({
      type: 'user', sessionId: r.pin, timestamp: r.iso(r.at + 238_000),
      message: { role: 'user', content: '<channel chat_id="1" sender_type="user">new turn on B</channel>' },
    }) + '\n')
    const reload = createAccountWatcher(r.ctx, { probe: r.ports.probe })
    for (const seconds of [240, 300, 360]) {
      atSecond(r, seconds, { claudePid: 200, turnInFlight: true, pendingMessages: 1, activeOperations: 1, lastActivityAt: r.iso(r.at + 238_000) })
      if (seconds === 240) {
        const snap = await reload.snapshot()
        assert.equal(snap.agents[0].accountId, r.b)
        assert.equal(snap.accounts[1].limits, undefined)
        if (when === 'new press') await r.press(mode, reload, r.rpcId, c)
      }
      await reload.tick()
    }
    assert.deepEqual(starts, [])
    assert.deepEqual(attempts, [])
    assert.equal((await reload.snapshot()).agents[0].accountId, r.b)
    assert.equal(r.target().rule.mode, mode)

    // B's own later refusal still authorizes the original rule.
    const onB = sessionTranscriptPath(r.home, r.cwd, r.pin, r.profileB)
    hitLimit({ ...r, transcript: onB }, r.at + 390_000, 'Opus', randomUUID())
    atSecond(r, 420, { claudePid: 200 })
    await reload.tick()
    assert.deepEqual(starts, [420_000])
    assert.equal(r.target().choice, c)
  })
}

for (const change of ['resume copy', 'keeper case', 'keeper copy', 'keeper chain']) {
  test(`one shot N10: ${change} cannot replay a refused Auto marker`, async t => {
    const r = await markerRig(t)
    const starts = answerRestart(r)
    const attempts = refuseMarkers(r, change === 'keeper chain' ? Infinity : 1)
    const keeper = new SessionPinKeeper({
      home: r.home, cwd: r.cwd, assistantId: 11, configDir: r.profileA, exists: existsSync, readFile: r.ctx.fs.readFile,
    })
    atSecond(r, -120)
    await r.watcher.snapshot()
    await r.press('auto')
    atSecond(r, 0, { claudePid: 100 })
    hitLimit(r, r.at - 30_000, 'Opus', randomUUID())
    await r.watcher.tick()
    assert.equal(r.target().status, 'failed')
    assert.deepEqual(attempts, [r.pin])
    const records = readFileSync(r.transcript, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    let prior = r.pin
    for (let i = 1; i <= (change === 'keeper chain' ? 3 : 1); i++) {
      const pin = change === 'keeper case' ? r.pin.toUpperCase() as typeof r.pin : randomUUID()
      const path = sessionTranscriptPath(r.home, r.cwd, pin, r.profileA)
      if (change === 'keeper case') {
        // On a case-sensitive volume make both spellings name the same file too.
        if (!existsSync(path)) fs.linkSync(r.transcript, path)
        assert.equal(fs.statSync(path, { bigint: true }).ino, fs.statSync(r.transcript, { bigint: true }).ino)
      } else {
        r.write(path, records.map(row => JSON.stringify({ ...row, sessionId: pin, forkedFrom: { sessionId: prior } })).join('\n') + '\n')
        assert.ok(forkedFromPin(r.profileA, pin, prior, r.cwd))
      }
      if (change === 'resume copy') resumePin(r, pin)
      else {
        atSecond(r, 90 * i, { sessionId: pin, claudePid: 100 })
        const result = keeper.check({ sessionId: pin, holdsChannel: true, homeConfirmed: true, printMode: false,
          seenAtMs: r.ctx.now() - 75_000 }, r.ctx.now())
        assert.equal(result.action, 'write')
      }
      assert.equal(readFileSync(r.pinPath, 'utf8'), pin)
      await r.watcher.tick()
      prior = pin
    }
    const reload = createAccountWatcher(r.ctx, { probe: r.ports.probe })
    for (const seconds of [360, 600, 3600]) {
      atSecond(r, seconds, { sessionId: prior, claudePid: 100 })
      await reload.tick()
    }
    assert.deepEqual(attempts, [r.pin])
    assert.deepEqual(starts, [])
    assert.equal(r.target().choice, r.a)
  })
}

for (const event of ['copy without a UUID', 'distinct UUID', 'later refusal']) {
  test(`Auto on a proven fork with a ${event}`, async t => {
    const r = await markerRig(t)
    const attempts = refuseMarkers(r, 1)
    const starts = answerRestart(r)
    atSecond(r, -120)
    await r.watcher.snapshot()
    atSecond(r, 0)
    const uuid = event === 'copy without a UUID' ? undefined : randomUUID()
    hitLimit(r, r.at - 30_000, 'Opus', uuid)
    await r.press('auto')
    assert.deepEqual(attempts, [r.pin])

    const pin = randomUUID()
    const transcript = sessionTranscriptPath(r.home, r.cwd, pin, r.profileA)
    r.write(transcript, JSON.stringify({ sessionId: pin, forkedFrom: { sessionId: r.pin } }) + '\n')
    hitLimit({ ...r, transcript }, r.at - 30_000, 'Opus', event === 'distinct UUID' ? randomUUID() : uuid)
    if (event === 'later refusal') hitLimit({ ...r, transcript }, r.at + 30_000, 'Opus', randomUUID())
    assert.ok(forkedFromPin(r.profileA, pin, r.pin, r.cwd))
    resumePin(r, pin)
    await r.watcher.tick()
    assert.deepEqual(starts, event === 'copy without a UUID' ? [] : [60_000])
  })
}

// Persist the older writers' on-disk shapes so these tests also run in a shallow checkout.
for (const writer of ['main', 'round 6']) {
  test(`one shot N11: ${writer} refusing Auto after a scoped read survives the return to this watcher`, async t => {
    const r = await markerRig(t)
    await observeOpusLimit(r)
    const state = readAccountRegistry(r.home)
    const target = state.targets[11]
    assert.equal(target.rule, undefined)
    assert.equal(target.limitsBySession[r.pin].autoSeenAt, undefined)
    // Both leave the newer map untouched. Only round 6 reports the refused destination and reason.
    state.receipts.push(r.rpcId)
    state.statusRpcId = target.rpcId = r.rpcId
    state.statusAssistantId = 11
    state.statusAccountId = writer === 'main' ? r.a : r.b
    state.status = target.status = 'failed'
    if (writer === 'round 6') state.statusReason = target.statusReason = 'restart_failed'
    target.armed = true
    target.rule = { mode: 'auto', pressedAt: r.at + 60_000 }
    target.limitSeenAt = target.limitAccount.atMs
    r.write(join(dirname(r.profileA), 'registry.json'), JSON.stringify(state))

    const starts = answerRestart(r)
    const attempts = refuseMarkers(r, 0)
    const reload = createAccountWatcher(r.ctx, { probe: r.ports.probe })
    for (const seconds of [120, 180, 240, 3600]) {
      atSecond(r, seconds)
      await reload.tick()
    }
    assert.deepEqual(starts, [])
    assert.deepEqual(attempts, [])
    assert.deepEqual([r.target().choice, r.target().rule.mode, r.target().rpcId, r.target().status], [r.a, 'auto', r.rpcId, 'failed'])
  })

  for (const mode of ['auto', 'limit']) {
    test(`one shot N12: ${writer} proof survives a direct upgrade and late ${mode} press`, async t => {
      const r = await markerRig(t)
      await observeOpusLimit(r)
      // Both versions kept just the verified limitAccount on this otherwise idle target.
      const state = readAccountRegistry(r.home)
      const { assistantId, pairingId, choice, limitAccount } = state.targets[11]
      state.targets[11] = { assistantId, pairingId, choice, limitAccount }
      r.write(join(dirname(r.profileA), 'registry.json'), JSON.stringify(state))
      const starts = answerRestart(r)
      const reload = createAccountWatcher(r.ctx, { probe: r.ports.probe })
      atSecond(r, 1200)
      // Exercise both entry points for the identical legacy format.
      if (writer === 'round 6') await reload.tick()
      await r.press(mode, reload)
      for (const seconds of [1260, 1320, 1380]) {
        atSecond(r, seconds)
        await reload.snapshot()
        await reload.tick()
      }
      assert.deepEqual(starts, [1_200_000])
      assert.equal(r.target().choice, r.b)
    })
  }
}

test('a failed Switch now cannot turn a prior manual limit refusal into a spent Auto decision', async t => {
  const r = await markerRig(t)
  await observeOpusLimit(r)
  const attempts = refuseMarkers(r, 1)
  const starts = answerRestart(r)
  await r.press('limit')
  assert.deepEqual(attempts, [r.pin])
  atSecond(r, 60)
  const waiting = createAccountWatcher(r.ctx, { probe: async (env: NodeJS.ProcessEnv) =>
    env.CLAUDE_CONFIG_DIR === r.profileA ? r.ports.probe(env) : { read: false } })
  await r.press('auto', waiting, randomUUID())
  assert.equal(r.target().status, 'waiting_for_room')
  await r.press('now', waiting, randomUUID())
  assert.deepEqual([r.target().status, r.target().rule.mode], ['failed', 'auto'])
  atSecond(r, 120)
  await createAccountWatcher(r.ctx, { probe: r.ports.probe }).tick()
  assert.deepEqual(starts, [120_000])
})

test('importing an older Auto refusal leaves a previously observed independent limit at the same time actionable', async t => {
  const r = await markerRig(t)
  await observeOpusLimit(r)
  const other = randomUUID()
  const transcript = sessionTranscriptPath(r.home, r.cwd, other, r.profileA)
  hitLimit({ ...r, transcript }, r.at - 30_000, 'weekly', randomUUID())
  resumePin(r, other)
  await r.watcher.tick()
  resumePin(r, r.pin)
  const state = readAccountRegistry(r.home)
  const target = state.targets[11]
  assert.equal(target.limitsBySession[other].atMs, target.limitsBySession[r.pin].atMs)
  Object.assign(target, { rpcId: r.rpcId, status: 'failed', armed: true, rule: { mode: 'auto', pressedAt: r.ctx.now() },
    limitSeenAt: r.at - 30_000 })
  r.write(join(dirname(r.profileA), 'registry.json'), JSON.stringify(state))
  const starts = answerRestart(r)
  const reload = createAccountWatcher(r.ctx, { probe: r.ports.probe })
  await reload.tick()
  assert.deepEqual(starts, [])
  resumePin(r, other)
  await reload.tick()
  assert.deepEqual(starts, [180_000])
  assert.equal(r.target().pin, other)
})

for (const mode of ['auto', 'limit']) {
  test(`an older watcher's waiting_for_turn without a hold cannot revive ${mode} on upgrade`, async t => {
    const r = await markerRig(t)
    await observeOpusLimit(r)
    const state = readAccountRegistry(r.home)
    const target = state.targets[11]
    delete target.limitsBySession
    target.rpcId = r.rpcId
    target.status = 'waiting_for_turn'
    target.rule = { mode, pressedAt: r.at, ...(mode === 'limit' && { accountId: r.b }) }
    if (mode === 'auto') target.armed = true
    r.write(join(dirname(r.profileA), 'registry.json'), JSON.stringify(state))
    const attempts = refuseMarkers(r, 0)
    const reload = createAccountWatcher(r.ctx, { probe: r.ports.probe })
    for (const seconds of [60, 120, 3600]) {
      atSecond(r, seconds)
      await reload.tick()
    }
    assert.deepEqual(attempts, [])
    assert.equal(r.target().rule?.mode, mode === 'auto' ? 'auto' : undefined)
  })
}

for (const conflict of ['launch', 'known pin', 'current seat', 'limit time']) {
  test(`an older watcher's unscoped proof cannot override a conflicting ${conflict}`, async t => {
    const r = await markerRig(t)
    await observeOpusLimit(r)
    const state = readAccountRegistry(r.home)
    const target = state.targets[11]
    delete target.limitsBySession
    if (conflict === 'known pin') target.pin = randomUUID()
    if (conflict === 'launch') r.recipe(r.profileA, target.limitAccount.atMs)
    if (conflict === 'limit time') target.limitAccount.atMs--
    r.write(join(dirname(r.profileA), 'registry.json'), JSON.stringify(state))
    const reload = createAccountWatcher(r.ctx, { probe: async (env: NodeJS.ProcessEnv) =>
      conflict === 'current seat' && env.CLAUDE_CONFIG_DIR === r.profileA
        ? { read: true, signedIn: true, account: seatToken('other') } : r.ports.probe(env) })
    const attempts = refuseMarkers(r, 0)
    atSecond(r, 1200, { turnInFlight: true, activeOperations: 1 })
    await r.press('limit', reload)
    await reload.tick()
    assert.deepEqual(attempts, [])
    assert.equal(r.target().choice, r.a)
  })
}

for (const change of ['unreadable', 'different login']) {
  test(`one shot: Auto cannot repeat a decision when the final read reports ${change}`, async t => {
    const r = await markerRig(t)
    preferProfile(r)
    let reads = 0
    const watcher = createAccountWatcher(r.ctx, { statusReader: {
      read: async ({ env }: any) => {
        const answer = await r.ports.probe(env)
        if (env.CLAUDE_CONFIG_DIR === r.profileB && ++reads === 2) {
          return change === 'unreadable' ? { read: false } : { ...answer, account: seatToken('different'), readAt: r.ctx.now() }
        }
        return { ...answer, readAt: r.ctx.now() }
      },
    } })
    const starts = answerRestart(r)
    await r.press('auto', watcher)
    r.clock.skew = 60_000
    idle(r)
    await watcher.tick()
    assert.equal(reads, 2)
    assert.deepEqual(starts, [])
    assert.equal(watcher.lastStatus(), 'failed')
    assert.equal(r.target().rule.mode, 'auto')
    assert.equal(r.target().choice, r.a)
  })
}

for (const change of ['daemon during checkup', 'Claude PID at publication']) {
  test(`one shot: a different ${change} invalidates the selected process`, async t => {
    const r = await markerRig(t)
    idle(r, { claudePid: 100 })
    if (change === 'daemon during checkup') {
      // The other daemon supplies the idle observation, then the original reappears.
      const observe = r.ctx.modules.observeMarketplaceInstall
      r.ctx.modules.observeMarketplaceInstall = async (...args) => {
        r.ps.live = 202
        idle(r, { claudePid: 100 })
        return observe(...args)
      }
      r.ps.onList = n => {
        if (n !== 1) return
        r.ps.live = 101
        idle(r, { claudePid: 100 })
      }
    } else {
      r.ps.onList = n => { if (n === 2) idle(r, { claudePid: 777 }) }
    }
    const starts = answerRestart(r)
    await r.press()
    assert.deepEqual(starts, [])
    assert.equal(r.watcher.lastStatus(), 'failed')
    assert.equal(r.target().choice, r.a)
  })
}

test('one shot: Auto cannot retry the same limit after its own final login check fails', async t => {
  const r = await markerRig(t)
  const starts = answerRestart(r)
  let reads = 0
  const watcher = createAccountWatcher(r.ctx, { statusReader: {
    read: async ({ env }: any) => {
      const answer = await r.ports.probe(env)
      if (r.clock.skew >= 0 && env.CLAUDE_CONFIG_DIR === r.profileA && ++reads === 2) return { read: false }
      return { ...answer, readAt: r.ctx.now() }
    },
  } })
  r.clock.skew = -120_000
  await watcher.snapshot()
  await r.press('auto', watcher)
  r.clock.skew = 0
  hitLimit(r)
  await watcher.tick()
  r.clock.skew = 60_000
  idle(r)
  await watcher.tick()
  assert.deepEqual(starts, [])
  assert.equal(reads, 2)
  assert.equal(r.target().limitSeenAt, r.at - 30_000)
  assert.equal(watcher.lastStatus(), 'failed')
})

test('one shot: enabling Auto again cannot spend the same refused limit twice', async t => {
  const r = await markerRig(t)
  r.clock.skew = -120_000
  await r.watcher.snapshot()
  await r.press('auto')
  r.clock.skew = 0
  hitLimit(r)
  r.ps.onList = n => { if (n === 2) idle(r, { pendingPermissions: 1 }) }
  const starts = answerRestart(r)
  await r.watcher.tick()
  assert.equal(r.ps.listings, 2)
  r.clock.skew = 60_000
  idle(r)
  await r.press('auto', r.watcher, randomUUID())
  await r.watcher.tick()
  assert.deepEqual(starts, [])
  assert.equal(r.target().limitSeenAt, r.at - 30_000)
  assert.equal(r.target().rule.mode, 'auto')
})

test('one shot: even a save of the current login must match the original pin', async t => {
  const r = await markerRig(t)
  const other = randomUUID()
  const watcher = createAccountWatcher(r.ctx, { probe: async (env: NodeJS.ProcessEnv) => {
    if (env.CLAUDE_CONFIG_DIR === r.profileA) {
      r.write(r.pinPath, other)
      idle(r, { sessionId: other })
    }
    return r.ports.probe(env)
  } })
  await r.press('now', watcher, r.rpcId, r.a)
  assert.equal(watcher.lastStatus(), 'failed')
  assert.match((await watcher.snapshot()).statusReason!, /another conversation/)
  assert.equal(r.ps.listings, 0)
})

test('one shot: retiring an old Auto hold cannot spend a later limit found on upgrade', async t => {
  const r = await markerRig(t)
  const state = readAccountRegistry(r.home)
  state.targets[11] = {
    ...r.target(), rpcId: r.rpcId, status: 'waiting_for_turn', armed: true,
    rule: { mode: 'auto', hold: { accountId: r.b, reason: 'session_changed', deadlineMs: r.at - 1 } },
    limitAccount: { atMs: r.at - 2_000_000, token: folderAccount({ CLAUDE_CONFIG_DIR: r.profileA }) },
  }
  r.write(join(dirname(r.profileA), 'registry.json'), JSON.stringify(state))
  r.clock.skew = -120_000
  await r.watcher.snapshot()
  r.clock.skew = 0
  hitLimit(r)
  await r.watcher.snapshot()
  const starts = answerRestart(r)
  await r.watcher.tick()
  await r.watcher.tick()
  assert.deepEqual(starts, [0])
  assert.equal(r.target().rule.mode, 'auto')
})

test('one shot: the watcher frame posts one plain reason for a refused restart', async t => {
  const r = await markerRig(t)
  const posted: unknown[] = []
  const { credentials: { machineId } } = r
  r.ps.onList = n => { if (n === 2) fs.appendFileSync(r.transcript, '{"unfinished":') }
  const job = {
    op: 'helper_accounts', requestedBy: 'owner', machineId, watcherPairingId: 9,
    ownerUserId: 'user_fixture', targets: [{ assistantId: 11, pairingId: 19 }],
    accountCommand: { action: 'assign', mode: 'now', accountId: r.b, assistantId: 11 },
  }
  await handleFrame({
    ...r.ctx, accounts: r.watcher, log: () => {}, writeState: () => {},
    client: { ack: async () => ({ ok: true }), job: async () => ({ ok: true, json: job }), progress: async () => ({ ok: true }) },
    publishAccounts: async () => {
      const snap = await r.watcher.snapshot()
      posted.push([snap.statusRpcId, snap.status, snap.statusReason])
    },
  }, { op: job.op, rpcId: r.rpcId })
  assert.equal(r.ps.listings, 2)
  assert.deepEqual(posted, [[r.rpcId, 'failed', 'Switch cancelled because the last record cannot be read.']])
  assert.ok(!existsSync(r.marker) && !existsSync(r.probe))
})

test('one shot: losing the live pin during an Auto login read invalidates its limit decision', async t => {
  const r = await markerRig(t)
  const watcher = createAccountWatcher(r.ctx, { probe: async (env: NodeJS.ProcessEnv) => {
    if (r.clock.skew === 0 && env.CLAUDE_CONFIG_DIR === r.profileB)
      idle(r, { sessionId: null, turnSignal: 'none' })
    return r.ports.probe(env)
  } })
  r.clock.skew = -120_000
  await watcher.snapshot()
  await r.press('auto', watcher)
  r.clock.skew = 0
  hitLimit(r)
  const starts = answerRestart(r)
  await watcher.tick()
  assert.deepEqual(starts, [])
  assert.equal(watcher.lastStatus(), 'failed')
  assert.equal(r.target().limitSeenAt, r.at - 30_000)
})

test('one shot: a replacement limit during the login read cannot authorize the original Auto decision', async t => {
  const r = await markerRig(t)
  let replaced = false
  const watcher = createAccountWatcher(r.ctx, { probe: async (env: NodeJS.ProcessEnv) => {
    if (!replaced && r.clock.skew === 0 && env.CLAUDE_CONFIG_DIR === r.profileB) {
      replaced = true
      hitLimit(r, r.at - 1)
    }
    return r.ports.probe(env)
  } })
  r.clock.skew = -120_000
  await watcher.snapshot()
  await r.press('auto', watcher)
  r.clock.skew = 0
  hitLimit(r)
  const starts = answerRestart(r)
  await watcher.tick()
  assert.ok(replaced)
  assert.deepEqual(starts, [])
  assert.equal(r.target().limitSeenAt, r.at - 30_000)
  assert.match((await watcher.snapshot()).statusReason!, /limit changed/)
})

test('one shot: a refused manual press leaves the existing Auto rule and its receipt alone', async t => {
  const r = await markerRig(t)
  await r.press('auto')
  const original = r.target()
  r.ps.onList = n => { if (n === 2) idle(r, { pendingPermissions: 1 }) }
  const rpcId = randomUUID()
  await r.press('now', r.watcher, rpcId)
  assert.equal(r.ps.listings, 2)
  assert.deepEqual(r.target().rule, original.rule)
  assert.equal(r.target().rpcId, original.rpcId)
  assert.ok(r.target().armed)
  const snap = await r.watcher.snapshot()
  assert.deepEqual([snap.status, snap.statusRpcId, snap.agents[0].rule], ['failed', rpcId, { mode: 'auto' }])
  const starts = answerRestart(r)
  r.clock.skew = 60_000
  idle(r)
  await r.press('now', r.watcher, rpcId)
  await r.watcher.tick()
  assert.deepEqual(starts, [])
  await r.press('now', r.watcher, randomUUID())
  assert.deepEqual(starts, [60_000])
})

for (const mode of ['now', 'auto', 'limit', 'rollback']) {
  test(`one shot: an older watcher's deferred ${mode} is never restarted after upgrade`, async t => {
    const r = await markerRig(t)
    const state = readAccountRegistry(r.home)
    const target = state.targets[11]
    target.rpcId = r.rpcId
    target.status = state.status = 'waiting_for_turn'
    if (mode === 'rollback') {
      target.transition = { desired: r.b, previous: r.a, pin: r.pin, rollback: 'pending', heldSince: r.at }
    } else {
      if (mode !== 'now') {
        hitLimit(r)
        target.limitAccount = { atMs: r.at - 30_000, token: folderAccount({ CLAUDE_CONFIG_DIR: r.profileA }) }
      }
      target.rule = { mode, ...(mode !== 'auto' && { accountId: r.b }),
        hold: { accountId: r.b, reason: 'session_changed', deadlineMs: r.at + 1_800_000 } }
    }
    r.write(join(dirname(r.profileA), 'registry.json'), JSON.stringify(state))
    const starts = answerRestart(r)
    await r.watcher.tick()
    await r.watcher.tick()
    assert.deepEqual(starts, [])
    assert.equal(r.watcher.lastStatus(), 'failed')
    assert.equal(r.target().choice, r.a)
    assert.equal(r.target().transition, undefined)
    assert.equal(r.target().rule?.mode, mode === 'auto' ? mode : undefined)
    assert.equal(r.target().rule?.hold, undefined)
  })
}

test('account publication: a concurrent launch keeps A when the second listing refuses B', async t => {
  const r = await markerRig(t)
  const env: Record<string, string> = {}
  r.ps.onList = n => {
    if (n !== 2) return
    r.launch(r.pin, env)
    r.recipe(env.CLAUDE_CONFIG_DIR, r.ctx.now())
    r.ps.live = 202
    r.state(202, { sessionId: null, turnSignal: 'none' })
  }
  await r.press()
  assert.equal(r.ps.listings, 2)
  assert.equal(env.CLAUDE_CONFIG_DIR, r.profileA)
  assert.equal(env.HOAI_HELPER_ACCOUNT_RESTART, undefined)
  r.clock.skew = 60_000
  r.state(202, { sessionId: null, turnSignal: 'none' })
  await r.watcher.tick()
  assert.equal(r.watcher.lastStatus(), 'failed')
  assert.equal(r.target().rule, undefined)
  assert.equal(r.target().choice, r.a)
  assert.equal(r.target().switchedAt, undefined)
  assert.equal((await r.watcher.snapshot()).agents[0].accountId, r.a)
  assert.ok(!existsSync(r.marker) && !existsSync(r.probe))
})

test('account publication: refusing the first Auto decision never retries it on a later tick', async t => {
  const r = await markerRig(t)
  preferProfile(r)
  r.ps.onList = n => { if (n === 2) idle(r, { pendingPermissions: 1 }) }
  await r.press('auto')
  assert.equal(r.ps.listings, 2)
  assert.equal(r.watcher.lastStatus(), 'failed')
  assert.equal(r.target().choice, r.a)
  assert.equal(r.target().armed, true)
  assert.ok(!existsSync(sessionTranscriptPath(r.home, r.cwd, r.pin, r.profileB)), 'a refusal leaves no link in B')
  r.clock.skew = 60_000
  idle(r)
  await r.watcher.tick()
  assert.equal(r.ps.listings, 2)
  assert.ok(!existsSync(r.marker) && !existsSync(r.probe))
})

test('account publication: Auto publishes only in the marker turn', async t => {
  const r = await markerRig(t)
  const { ctx, ps, iso } = r
  preferProfile(r)
  const order: string[] = []
  const { readFile, writeFile } = ctx.fs
  ctx.fs.readFile = path => {
    if (ps.listings === 2 && path === r.pinPath) {
      order.push(r.target().choice)
      queueMicrotask(() => order.push('microtask'))
    }
    return readFile(path)
  }
  ctx.fs.writeFile = (path, content) => {
    if (path === r.marker) {
      const target = r.target()
      order.push(target.choice, target.armed, target.transition.desired, target.status)
    }
    return writeFile(path, content)
  }
  ctx.sleep = async ms => {
    fs.unlinkSync(r.marker)
    r.recipe(r.profileB, ctx.now() + 1)
    ps.live = 404
    r.state(404)
    r.write(r.row.liveMarkerPath, JSON.stringify({ pid: 404, bootedAt: iso(ctx.now() + 2), lastLiveAt: iso(ctx.now() + ms) }))
    r.clock.skew += ms
  }
  await r.press('auto')
  assert.deepEqual(order.slice(0, 6), [r.a, r.b, true, r.b, 'restarting', 'microtask'])
  assert.equal(r.watcher.lastStatus(), 'back_online')
  assert.equal(r.target().choice, r.b)
})

for (const change of ['first child', 'another child', 'replacement', 'reused PID', 'nested job', 'unreadable listing']) {
  test(`restart activity: the second process listing refuses a restart for ${change}`, async t => {
    const stopped = change === 'first child'
    const r = await markerRig(t, stopped)
    const list = r.ctx.exec
    r.ctx.exec = async file => {
      const result = await list(file)
      if (r.ps.listings !== 2) return result
      const start = '501 Tue Aug 25 08:00:01 2026'
      if (change === 'first child') result.stdout += `100 1001 ${start} claude --resume ${r.pin}\n`
      if (change === 'another child') result.stdout += `777 1001 ${start} claude\n`
      if (change === 'replacement') result.stdout = result.stdout.replace('100 1001', '777 1001')
      if (change === 'reused PID') result.stdout = result.stdout.replace('08:00:00 2026 claude', '08:00:01 2026 claude')
      if (change === 'nested job') result.stdout += `776 100 ${start} /bin/sh\n777 776 ${start} /bin/bash -c source /home/test/.claude/shell-snapshots/snapshot-123.sh && sleep 600\n`
      if (change === 'unreadable listing') return { code: 1, stdout: '', stderr: 'ps failed' }
      return result
    }
    if (stopped) {
      r.interrupt()
      await r.recover().tick()
    } else await r.press()
    assert.equal(existsSync(r.marker), false)
    assert.equal(existsSync(r.probe), false)
    assert.equal(r.ps.listings, 2)
    assert.equal(r.watcher.lastStatus(), 'failed')
    assert.equal(r.clock.skew, 0)
  })
}

for (const event of ['UserPromptSubmit', 'PreToolUse']) {
  test(`restart activity: a new ${event} on the pinned spool alone blocks the marker`, async t => {
    const r = await markerRig(t)
    const path = hookSpoolPathFor({ home: r.home, env: r.ctx.env, sessionId: r.pin })
    r.ps.onList = n => {
      if (n !== 2) return
      const payload = { session_id: r.pin, hook_event_name: event, prompt: 'continue', prompt_id: randomUUID(), transcript_path: r.transcript }
      r.write(path, JSON.stringify({ id: randomUUID(), receivedAt: r.at, startedAt: r.at, event, payload }) + '\n')
      utimesSync(path, new Date(r.at), new Date(r.at))
    }
    await r.press()
    assert.equal(existsSync(r.marker), false)
    assert.equal(existsSync(r.probe), false)
    assert.equal(r.ps.listings, 2)
    assert.equal(r.watcher.lastStatus(), 'failed')
    assert.equal(r.target().choice, r.a)
    assert.equal(r.target().rule, undefined)
  })
}

test('restart activity: another agent’s Claude, job and hook do not block the pinned conversation', async t => {
  const r = await markerRig(t)
  const other = randomUUID()
  const list = r.ctx.exec
  r.ctx.exec = async file => {
    const result = await list(file)
    if (r.ps.listings === 2) {
      const path = hookSpoolPathFor({ home: r.home, env: r.ctx.env, sessionId: other })
      r.write(path, JSON.stringify({ event: 'UserPromptSubmit', receivedAt: r.at }) + '\n')
      result.stdout += `776 1 501 Tue Aug 25 08:00:00 2026 claude --resume ${other}\n` +
        '777 776 501 Tue Aug 25 08:00:01 2026 /bin/bash -c source /home/test/.claude/shell-snapshots/snapshot-123.sh\n'
    }
    return result
  }
  r.ctx.sleep = async ms => {
    fs.unlinkSync(r.marker)
    r.recipe(r.profileB, r.at + 1)
    r.ps.live = 404
    r.state(404)
    r.clock.skew += ms
    r.write(r.row.liveMarkerPath, JSON.stringify({ pid: 404, bootedAt: r.iso(r.at + 2), lastLiveAt: r.iso(r.ctx.now()) }))
  }
  await r.press()
  assert.equal(r.ps.listings, 2)
  assert.equal(r.watcher.lastStatus(), 'back_online')
})

for (const conflict of ['other conversation', 'torn record', 'oversized record', 'permission']) {
  test(`one shot: ${conflict} gives an immediate reason that survives a watcher reload`, async t => {
    const r = await markerRig(t)
    const other = randomUUID()
    const refresh = () => r.state(101, {
      lastActivityAt: r.iso(r.at - 610_000),
      sessionId: conflict === 'other conversation' ? other : r.pin,
      pendingPermissions: conflict === 'permission' ? 1 : 0,
    })
    r.ps.onList = n => {
      if (n !== 2) return
      refresh()
      if (conflict === 'torn record') fs.appendFileSync(r.transcript, '{"type":"queue-operation"')
      if (conflict === 'oversized record') fs.appendFileSync(r.transcript, JSON.stringify({ type: 'attachment', content: 'x'.repeat(262144) }) + '\n')
      r.stamp(r.pin, r.transcript, r.at)
    }
    await r.press()
    assert.equal(r.ps.listings, 2)
    const watcher = createAccountWatcher(r.ctx, { probe: r.ports.probe })
    assert.equal(r.watcher.lastStatus(), 'failed')
    r.clock.skew = 1_800_001
    refresh()
    await watcher.tick()
    assert.equal(watcher.lastStatus(), 'failed')
    assert.equal(r.target().rule, undefined)
    assert.equal(r.target().choice, r.a)
    const snapshot = await watcher.snapshot()
    const reason = conflict === 'other conversation' ? /another conversation is open/i :
      conflict === 'permission' ? /permission/i : /last record cannot be read/i
    assert.equal(snapshot.statusRpcId, r.rpcId)
    assert.equal(snapshot.statusAccountId, r.b)
    assert.equal(snapshot.agents[0].status, 'failed')
    assert.match(snapshot.statusReason!, reason)
    assert.doesNotMatch(snapshot.statusReason!, /30 minutes/)
    assert.equal(snapshot.agents[0].statusReason, snapshot.statusReason)
    assert.ok(!existsSync(r.marker) && !existsSync(r.probe))
    idle(r) // A new press after the conflict is gone.
    const { credentials: { machineId, pairingId } } = r
    await watcher.run(randomUUID(), {
      op: 'helper_accounts', requestedBy: 'owner', machineId, watcherPairingId: pairingId,
      ownerUserId: 'user_fixture', targets: [{ assistantId: 11, pairingId: 19 }],
      accountCommand: { action: 'assign', mode: 'now', assistantId: 11, accountId: r.a },
    })
    assert.equal(watcher.lastStatus(), 'saved')
    assert.equal((await watcher.snapshot()).statusReason, undefined)
  })
}

for (const during of ['first listing', 'checkup read', 'second listing']) {
  for (const change of ['busy 202', 'idle 202', 'live U', 'disk U', 'torn enqueue', 'null tail', 'enqueue after stop']) {
    test(`restart guard: ${change} during ${during}`, async t => {
      const stopped = change === 'busy 202' || change === 'idle 202' || change === 'enqueue after stop'
      const r = await markerRig(t, stopped)
      r.interrupt()
      const recovery = r.recover()
      const other = randomUUID()
      const { ps, transcript, ctx, at, iso } = r
      let injected = false
      const inject = () => {
        injected = true
        if (change === 'busy 202' || change === 'idle 202') {
          ps.live = 202
          r.state(202, change === 'idle 202' ? {} :
            { turnInFlight: true, pendingMessages: 1, pendingPermissions: 1, lastActivityAt: iso(at) })
        } else if (change === 'live U') {
          ps.live = 202
          r.state(202, { sessionId: other, lastActivityAt: iso(at - 600_001) })
        } else if (change === 'disk U') {
          r.write(r.pinPath, other)
          r.state(101, { sessionId: null, turnSignal: 'none' })
        } else {
          const enqueue = JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: iso(at),
            content: '<channel sender_type="user">next task</channel>' })
          fs.appendFileSync(transcript, change === 'torn enqueue' ? enqueue.slice(0, -1) : enqueue)
          if (change === 'null tail') fs.renameSync(transcript, transcript + '.moving')
        }
      }
      ps.onList = n => {
        if (!injected && during === (n === 1 ? 'first listing' : 'second listing')) inject()
      }
      const read = ctx.fs.readTail!
      ctx.fs.readTail = (path, bytes) => {
        if (path !== transcript || !ps.listings) return read(path, bytes)
        const checking = during === 'checkup read' && !injected
        if (checking && change === 'null tail') inject()
        const tail = read(path, bytes)
        if (checking && change !== 'null tail') inject()
        if (change === 'null tail' && tail === null) fs.renameSync(transcript + '.moving', transcript)
        return tail
      }
      await recovery.tick()
      assert.ok(injected)
      assert.equal(existsSync(r.marker), false, 'the launcher must receive no restart request')
      assert.equal(existsSync(r.probe), false, 'verification must not start')
      assert.equal(recovery.lastStatus(), 'failed')
      assert.equal(ps.listings, 2, 'the real restart refused after its own listing')
      assert.equal(r.target().transition, undefined)
      await recovery.tick()
      assert.equal(ps.listings, 2)
      assert.equal(r.clock.skew, 0)
    })
  }
}

for (const change of ['turnInFlight', 'pendingMessages', 'pendingPermissions', 'complete enqueue', 'replacement', 'disk pin alone', 'live session alone']) {
  test(`restart guard: Switch now refuses ${change} at the final listing without retrying`, async t => {
    const r = await markerRig(t)
    const { ps, at, iso } = r
    ps.onList = n => {
      if (n !== 2) return
      if (change === 'complete enqueue') {
        fs.appendFileSync(r.transcript, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: iso(at),
          content: '<channel sender_type="user">next task</channel>' }))
      } else if (change === 'replacement') {
        ps.live = 202
        r.state(202)
      } else if (change === 'disk pin alone') {
        r.write(r.pinPath, randomUUID())
      } else if (change === 'live session alone') {
        r.state(101, { sessionId: randomUUID() })
      } else r.state(101, { [change]: change === 'turnInFlight' ? true : 1 })
    }
    await r.press()
    assert.equal(existsSync(r.marker), false)
    assert.equal(existsSync(r.probe), false)
    assert.equal(ps.listings, 2)
    assert.equal(r.watcher.lastStatus(), 'failed')
    assert.equal(r.target().choice, r.a)
    assert.equal(r.target().transition, undefined)
    assert.equal(r.target().rule, undefined)
    r.clock.skew = 60_000
    r.write(r.pinPath, r.pin)
    r.state(ps.live, { lastActivityAt: iso(at - 600_001) })
    await r.watcher.tick()
    assert.equal(r.watcher.lastStatus(), 'failed')
    assert.equal(ps.listings, 2)
    assert.ok(!existsSync(r.marker) && !existsSync(r.probe))
  })
}

test('account recipe: a failed launch.json write during a switch stops the supervisor before spawn', async t => {
  const r = await markerRig(t)
  const recipe = join(r.row.stateDir, 'launch.json')
  let attempts = 0, spawns = 0, exit
  r.ctx.sleep = async ms => {
    r.clock.skew += ms
    if (r.clock.skew !== 3000) return
    fs.unlinkSync(r.marker)
    fs.unlinkSync(join(r.row.stateDir, 'supervisor.json'))
    r.write(join(r.cwd, '.bgos-agent-id'), '11')
    r.recipe(r.profileB, r.at + 1)
    exit = await superviseClaude([], {
      platform: 'darwin', home: r.home, cwd: r.cwd, scriptDir: join(r.home, 'bin'),
      env: { BGOS_ASSISTANT_ID: '11' }, now: r.ctx.now, hasExpect: false,
      probeIdentityFlag: () => null, pidAlive: () => false, pidProcess: () => null, listProcesses: () => [],
      fetchImpl: async () => { throw new Error('offline') }, print: () => {}, writeErr: () => {},
      writeFile: (path: string, content: string) => {
        if (path === recipe) { attempts++; return false }
        r.write(path, content)
        return true
      },
      spawnImpl: () => {
        spawns++
        const child = new EventEmitter()
        setImmediate(() => child.emit('exit', 0, null))
        return child
      },
    })
    r.state(101, { pendingPermissions: 1 })
  }
  await r.press()
  assert.equal(attempts, 1)
  assert.equal(spawns, 0)
  assert.equal(exit, 1)
  assert.notEqual(r.watcher.lastStatus(), 'back_online')
})

for (const ack of ['at 33s', 'never', 'wrong pid at 30s', 'failed recipe write']) {
  test(`channel proof: PID 404 cannot inherit PID 202's acknowledgement (${ack})`, async t => {
    const r = await markerRig(t)
    const { ctx, at, iso, ps, child } = r
    r.write(r.childPath, JSON.stringify({ sessionId: child, forkedFrom: { sessionId: r.pin } }) + '\n')
    ctx.sleep = async ms => {
      r.clock.skew += ms
      const elapsed = r.clock.skew
      if (elapsed === 3000) {
        assert.equal(readFileSync(r.marker, 'utf8'), '{}')
        fs.unlinkSync(r.marker)
        r.recipe(r.profileB, at + 1)
        ps.live = 202
        r.state(202, { sessionId: null, turnSignal: 'none' })
      }
      // A legacy marker has the daemon's boot time but no writer pid.
      if (elapsed === 12_000) r.write(r.row.liveMarkerPath, JSON.stringify({ bootedAt: iso(at + 2), lastLiveAt: iso(ctx.now()) }))
      if (elapsed === 15_000) ps.live = 0
      if (elapsed === 24_000) {
        if (ack === 'failed recipe write') {
          const recipe = buildLaunchRecipe({ ...r.row.recipe, pid: 1001, claudeConfigDir: r.profileB, startedAt: iso(ctx.now()) })
          assert.equal(writeLaunchRecipe({ home: r.home, assistantId: 11, recipe, writeFile: () => false }), false)
        } else r.recipe(r.profileB, ctx.now())
      }
      if (elapsed === 27_000) {
        ps.live = 404
        r.state(404, { sessionId: child })
        if (ack === 'wrong pid at 30s') rmSync(r.row.liveMarkerPath)
      }
      if (elapsed === 30_000 && ack === 'wrong pid at 30s')
        r.write(r.row.liveMarkerPath, JSON.stringify({ pid: 202, bootedAt: iso(at + 24_001), lastLiveAt: iso(ctx.now()) }))
      if (elapsed === 33_000 && ack !== 'never')
        r.write(r.row.liveMarkerPath, JSON.stringify({ pid: 404, bootedAt: iso(at + 24_001), lastLiveAt: iso(ctx.now()) }))
    }
    await r.press()
    if (ack === 'never') {
      assert.notEqual(r.watcher.lastStatus(), 'back_online')
      assert.equal(r.clock.skew, 120_000)
    } else {
      assert.equal(r.clock.skew, 33_000)
      assert.equal(r.watcher.lastStatus(), 'back_online')
      assert.equal(r.target().pin, child)
      assert.equal(r.target().choice, r.b)
    }
    assert.equal(ps.listings, 2)
  })
}

for (const changed of ['pid', 'launch time']) {
  test(`channel proof: a changed ${changed} between verification and completion cannot claim the answer`, async t => {
    const r = await markerRig(t)
    const { ctx, at, iso, ps } = r
    ctx.sleep = async ms => {
      r.clock.skew += ms
      if (r.clock.skew !== 3000) return
      fs.unlinkSync(r.marker)
      ps.live = 202
      r.recipe(r.profileB, at + 1)
      r.state(202)
      r.write(r.row.liveMarkerPath, JSON.stringify({ pid: 202, bootedAt: iso(at + 2), lastLiveAt: iso(ctx.now()) }))
    }
    let replaced = false
    const read = ctx.fs.readFile
    ctx.fs.readFile = path => {
      const text = read(path)
      if (!replaced && path === r.row.liveMarkerPath && text) {
        // After this synchronous verification poll and before the watcher's next inventory.
        queueMicrotask(() => {
          replaced = true
          if (changed === 'pid') ps.live = 404
          else r.recipe(r.profileB, at + 3001)
          r.state(ps.live, { turnInFlight: true })
        })
      }
      return text
    }
    await r.press()
    assert.ok(replaced)
    assert.equal(r.watcher.lastStatus(), 'failed')
    assert.equal(existsSync(r.marker), false)
  })
}

for (const copied of [true, false]) {
  test(`answer before proof: eight other sessions cannot displace the first answer on the ${copied ? 'copy' : 'pin'}`, async t => {
    const r = await markerRig(t)
    const { home, cwd, row, at, iso, child, childPath, assistantId, env } = r
    const session = copied ? child : r.pin
    if (copied) r.write(childPath, JSON.stringify({ sessionId: child, forkedFrom: { sessionId: r.pin } }) + '\n')
    const recorder = () => createHelperAnswerRecorder({ env, home, assistantId, stateDir: row.pluginStateDir, projectDir: dirname(childPath), cwd })
    function turn(id: string, start: number) {
      const record = recorder()
      const payload = { session_id: id, transcript_path: sessionTranscriptPath(home, cwd, id, r.profileB), prompt_id: randomUUID() }
      record({ ...payload, hook_event_name: 'UserPromptSubmit' }, start)
      record({ ...payload, hook_event_name: 'Stop' }, start + 1000)
    }
    r.ctx.sleep = async ms => {
      r.clock.skew += ms
      if (r.clock.skew === 3000) {
        fs.unlinkSync(r.marker)
        r.launch(r.pin, env)
        r.recipe(r.profileB, at + 1)
        r.ps.live = 202
      }
      if (r.clock.skew <= 72_000 && r.clock.skew % 9000 === 0) turn(randomUUID(), r.ctx.now() - 2500)
      if (r.clock.skew === 87_000) turn(session, at + 84_500)
      if (r.clock.skew === 93_000) {
        r.state(202, { sessionId: session })
        r.write(row.liveMarkerPath, JSON.stringify({ pid: 202, bootedAt: iso(at + 3001), lastLiveAt: iso(r.ctx.now()) }))
      }
    }
    await r.press()
    assert.equal(r.watcher.lastStatus(), 'back_online')
    const first = (await r.watcher.snapshot()).agents[0].answer?.at
    r.clock.skew = 101_000
    turn(session, at + 100_000)
    assert.deepEqual([first, (await r.watcher.snapshot()).agents[0].answer?.at], [iso(at + 85_500), iso(at + 85_500)])
    const receipt = readFileSync(join(row.pluginStateDir, ACCOUNT_ANSWER_FILE))
    assert.ok(receipt.length <= 1024)
    assert.equal(Object.keys(JSON.parse(receipt.toString()).firstBySession).length, 8)
  })
}

test('answer receipt: eight other sessions leave room for both turns on the verified copy', async t => {
  const r = await markerRig(t)
  const { home, cwd, row, at, iso, child, childPath, assistantId, env } = r
  r.write(childPath, JSON.stringify({ sessionId: child, forkedFrom: { sessionId: r.pin } }) + '\n')
  r.ctx.sleep = async ms => {
    if (!r.clock.skew) {
      assert.equal(readFileSync(r.marker, 'utf8'), '{}')
      fs.unlinkSync(r.marker)
      r.launch(r.pin, env)
      r.recipe(r.profileB, at + 1)
      r.ps.live = 202
      r.state(202, { sessionId: child })
    }
    await r.advance(ms)
    if (r.clock.skew === 93_000)
      r.write(row.liveMarkerPath, JSON.stringify({ pid: 202, bootedAt: iso(at + 2), lastLiveAt: iso(r.ctx.now()) }))
  }
  await r.press()
  assert.equal(r.watcher.lastStatus(), 'back_online')
  assert.equal(r.target().pin, child)
  const projectDir = dirname(childPath)
  const record = createHelperAnswerRecorder({ env, home, assistantId, stateDir: row.pluginStateDir, projectDir, cwd })
  const root = join(home, 'scratch-hooks')
  let delivered = ''
  let stops = 0
  const intake = startHookIntake({
    stateRoot: root, projectDir, baseDir: cwd, now: r.ctx.now, watch: () => null,
    isArmed: () => true, provesDelivery: prompt => prompt === delivered,
    onEvent(payload, line) {
      if (!parseHookEvent(payload)) return
      if (payload.hook_event_name === 'Stop') stops++
      record(payload, line.startedAt)
    },
  })
  t.after(() => intake.stop())
  function turn(session: string, start: number) {
    const path = sessionTranscriptPath(home, cwd, session, r.profileB)
    if (session !== child) r.write(path, JSON.stringify({ sessionId: session }) + '\n')
    const prompt = randomUUID()
    delivered = 'channel ' + prompt
    const lines = ['UserPromptSubmit', 'Stop', 'SessionEnd'].map((event, i) => JSON.stringify({
      id: randomUUID(), event, startedAt: start + i * 1000, receivedAt: start + i * 1000 + 5,
      payload: { hook_event_name: event, session_id: session, transcript_path: path, prompt_id: prompt, prompt: delivered },
    }))
    r.write(sessionSpoolPath(root, session), lines.join('\n') + '\n')
    r.clock.skew = start - at + 2500
    intake.pump()
    assert.equal(intake.bound(), null)
  }
  const answer = async () => (await r.watcher.snapshot()).agents[0].answer
  for (let i = 0; i < 8; i++) turn(randomUUID(), at + 100_000 + i * 20_000)
  assert.equal(await answer(), undefined)
  turn(child, at + 280_000)
  const first = await answer()
  turn(child, at + 290_000)
  assert.equal(stops, 10)
  const expected = { rpcId: r.rpcId, accountId: r.b, at: iso(at + 281_000) }
  assert.deepEqual([first, await answer()], [expected, expected])
  const receipt = readFileSync(join(row.pluginStateDir, ACCOUNT_ANSWER_FILE))
  assert.ok(receipt.length <= 1024)
  assert.ok(Object.keys(JSON.parse(receipt.toString()).firstBySession).length <= 8)
})

test('recovery immediately restores a stopped agent whose last state predates an old enqueue', async t => {
  const r = await markerRig(t, true)
  r.interrupt()
  const recovered = r.recover()
  const restarts: number[] = []
  r.ctx.sleep = async ms => {
    if (existsSync(r.marker)) {
      restarts.push(r.clock.skew)
      fs.unlinkSync(r.marker)
      r.recipe(r.profileA, r.at + 1)
      r.ps.live = 303
      r.state(303)
      r.write(r.row.liveMarkerPath, JSON.stringify({ pid: 303, bootedAt: r.iso(r.at + 2), lastLiveAt: r.iso(r.at + ms) }))
    }
    r.clock.skew += ms
  }
  await recovered.tick()
  assert.equal(recovered.lastStatus(), 'restored')
  assert.deepEqual(restarts, [0])
  assert.equal(r.ps.listings, 2)
  assert.equal(r.target().transition, undefined)
})

for (const scenario of ['limit', 'auto', 'limit with a concurrent pin write']) {
  test(`${scenario} cannot resume a refused decision when the verified copy becomes the disk pin`, async t => {
    const mode = scenario === 'auto' ? 'auto' : 'limit'
    const r = await pressedSwitchRig(t, 12_000)
    const copy = JSON.stringify({ sessionId: r.child, forkedFrom: { sessionId: r.pin } }) + '\n'
    r.write(r.childPath, copy)
    await r.press()
    assert.equal(r.watcher.lastStatus(), 'back_online')
    assert.equal(r.target().choice, r.b)
    await r.advance(6000)
    const limit = r.at + 17_000
    r.write(r.childPath, copy + JSON.stringify({
      type: 'assistant', timestamp: r.iso(limit), isApiErrorMessage: true, error: 'rate_limit',
      message: { role: 'assistant', content: [{ type: 'text', text: "You've hit your Opus limit" }] },
    }) + '\n')
    if (scenario !== mode) {
      // The keeper settles after the snapshot read and before the login check.
      const read = r.ctx.fs.readFile
      r.ctx.fs.readFile = path => {
        const value = read(path)
        if (path === r.pinPath) r.write(path, r.child)
        return value
      }
    }
    await r.assign(mode, mode === 'limit' ? r.a : undefined)
    if (scenario !== mode) assert.equal(readFileSync(r.pinPath, 'utf8'), r.child)
    assert.equal(r.watcher.lastStatus(), 'failed')
    while (r.clock.skew < 90_000) await r.advance(3000)
    assert.equal(readFileSync(r.pinPath, 'utf8'), r.child)
    await r.watcher.tick()
    await r.watcher.tick()
    assert.deepEqual(r.restarts, [0])
    assert.equal(r.target().choice, r.b)
    assert.equal(r.target().limitSeenAt, limit)
    assert.equal(r.target().rule?.mode, mode === 'auto' ? 'auto' : undefined)
  })
}

for (const liveAt of [12_000, 93_000]) {
  test(`a verified copy keeps its login when the first marker arrives at ${liveAt} ms`, async t => {
    const r = await pressedSwitchRig(t, liveAt)
    r.write(r.childPath, JSON.stringify({ sessionId: r.child, forkedFrom: { sessionId: r.pin } }) + '\n')
    await r.press()
    while (r.clock.skew < 90_000) await r.advance(3000)
    assert.equal(readFileSync(r.pinPath, 'utf8'), r.child)
    await r.watcher.tick()
    assert.equal(r.watcher.lastStatus(), 'back_online')
    assert.deepEqual(r.restarts, [0])
    assert.equal(r.target().choice, r.b)
    assert.equal(r.target().pin, r.child)
    const next: Record<string, string> = {}
    r.launch(r.child, next)
    assert.equal(next.CLAUDE_CONFIG_DIR, r.profileB)
  })
}

test('a live marker before session binding waits for the copy without rolling it back', async t => {
  const r = await pressedSwitchRig(t, 12_000)
  r.write(r.childPath, JSON.stringify({ sessionId: r.child, forkedFrom: { sessionId: r.pin } }) + '\n')
  r.ctx.sleep = async ms => {
    await r.advance(ms)
    if (r.clock.skew === 3000) r.state(202, { sessionId: null, turnSignal: 'none' })
    if (r.clock.skew === 15_000) r.state(202, { sessionId: r.child })
  }
  await r.press()
  const status = r.watcher.lastStatus()
  const completed = r.clock.skew
  while (r.clock.skew < 90_000) await r.ctx.sleep(3000)
  assert.equal(readFileSync(r.pinPath, 'utf8'), r.child)
  await r.watcher.tick()
  assert.deepEqual(r.restarts, [0])
  assert.equal(status, 'back_online')
  assert.equal(completed, 15_000)
  assert.equal(r.target().choice, r.b)
  assert.equal(r.target().pin, r.child)
})

for (const during of ['install observation', 'process listing', 'checkup only']) {
  test(`recovery refuses an unrelated session published during ${during}`, async t => {
    const r = await markerRig(t)
    r.interrupt()
    const other = randomUUID()
    const transcript = sessionTranscriptPath(r.home, r.cwd, other, r.profileA)
    r.write(transcript, JSON.stringify({ type: 'assistant', timestamp: r.iso(r.at - 600_000) }) + '\n')
    r.stamp(other, transcript, r.at - 600_000)
    const publish = () => {
      r.ps.live = 202
      r.state(202, { sessionId: other, lastActivityAt: r.iso(r.at - 600_000) })
    }
    let listed = false
    const recovered = createAccountWatcher({
      ...r.ctx,
      modules: { observeMarketplaceInstall: async () => {
        if (during !== 'process listing') publish()
      } },
      exec: async () => {
        const session = during === 'process listing' ? r.pin : other
        if (during === 'process listing') publish()
        // A later matching read cannot make the safety decision about the other session valid.
        if (during === 'checkup only') {
          r.ps.live = 101
          r.state(101)
        }
        listed = true
        return { code: 0, stdout: `100 1 501 Tue Aug 25 08:00:00 2026 claude --resume ${session}\n`, stderr: '' }
      },
    })
    await recovered.tick()
    assert.ok(listed)
    assert.equal(existsSync(r.marker), false)
    await recovered.tick()
    assert.equal(existsSync(r.marker), false)
    assert.equal(recovered.lastStatus(), 'failed')
    assert.equal(r.target().choice, r.a)
  })
}

test('a quiet unrelated live session at 42 seconds cannot be restarted through the old disk pin', async t => {
  const r = await pressedSwitchRig(t, 42_000)
  r.write(r.childPath, JSON.stringify({ sessionId: r.child }) + '\n')
  await r.press()
  assert.equal(readFileSync(r.pinPath, 'utf8'), r.pin)
  await r.watcher.tick()
  assert.deepEqual(r.restarts, [0])
  assert.equal(r.watcher.lastStatus(), 'failed')
  assert.equal(r.target().choice, r.a)
})

const forkLimit = 256 * 1024
for (const problem of ['wrong project', 'wrong child', 'conflicting parents', 'malformed line', 'truncated record']) {
  test(`${problem} cannot prove the move or authorize a rollback`, async t => {
    const r = await pressedSwitchRig(t, 93_000)
    const record = (sessionId = r.child, parent = r.pin) => JSON.stringify({ sessionId, forkedFrom: { sessionId: parent } })
    let content = record()
    switch (problem) {
      case 'wrong project':
        r.write(sessionTranscriptPath(r.home, join(r.cwd, 'other'), r.child, r.profileB), content + '\n')
        content = record(r.child, randomUUID())
        break
      case 'wrong child': content = record(randomUUID()); break
      case 'conflicting parents': content += '\n' + record(r.child, randomUUID()); break
      case 'malformed line': content = '{\n' + content; break
      case 'truncated record': content = content.padStart(forkLimit) + '!'; break
    }
    r.write(r.childPath, content + '\n')
    await r.press()
    assert.equal(r.watcher.lastStatus(), 'failed')
    assert.deepEqual(r.restarts, [0])
    assert.equal(r.target().choice, r.a)
  })
}

test('a complete copy record ending at the cap proves the move with one bounded prefix read', async t => {
  const r = await pressedSwitchRig(t, 93_000)
  const record = JSON.stringify({ sessionId: r.child, forkedFrom: { sessionId: r.pin } })
  r.write(r.childPath, record.padStart(forkLimit - 1) + '\n{}\n')
  const reads = t.mock.method(fs, 'readSync')
  await r.press()
  assert.equal(r.watcher.lastStatus(), 'back_online')
  const prefixes = reads.mock.calls.filter(call => call.arguments.at(4) === 0 && call.arguments[1].byteLength === forkLimit)
  assert.deepEqual(prefixes.map(call => call.result), [forkLimit])
})

for (const issue of ['unreadable', 'partial']) {
  test(`${issue} transcript tail cannot hide a recent owner enqueue from Switch now`, async t => {
    const r = await pressedSwitchRig(t, 12_000)
    r.write(r.childPath, JSON.stringify({ sessionId: r.child, forkedFrom: { sessionId: r.pin } }) + '\n')
    const lines = readFileSync(r.transcript, 'utf8') + JSON.stringify({
      type: 'queue-operation', operation: 'enqueue', timestamp: r.iso(r.at - 1000),
      content: '<channel sender_type="user">next task</channel>',
    })
    r.write(r.transcript, issue === 'partial' ? lines.slice(0, -1) : lines)
    const written = new Date(r.at - 1000)
    utimesSync(r.transcript, written, written)
    // Only checkup's read, just after the process listing, fails. Inventory still sees the enqueue.
    const { exec, fs } = r.ctx
    const read = fs.readTail!
    let checking = false
    r.ctx.exec = async () => {
      checking = true
      return exec()
    }
    fs.readTail = (path, bytes) => {
      if (issue === 'unreadable' && checking && path === r.transcript) {
        checking = false
        return null
      }
      return read(path, bytes)
    }
    await r.press()
    assert.deepEqual(r.restarts, [])
    assert.equal(r.watcher.lastStatus(), 'failed')
    fs.readTail = read
    r.write(r.transcript, lines)
    r.clock.skew = PRESSED_QUIET_MS
    await r.watcher.tick()
    await r.assign('now', r.b)
    assert.deepEqual(r.restarts, [], 'a complete record without a newline still postdates the idle state')
    r.state(101)
    await r.assign('now', r.b)
    assert.deepEqual(r.restarts, [PRESSED_QUIET_MS])
  })
}

for (const type of ['queue-operation', 'user']) {
  test(`a new owner ${type} blocks Switch now before the daemon publishes its pending count`, async t => {
    const r = await pressedSwitchRig(t, 12_000)
    r.write(r.childPath, JSON.stringify({ sessionId: r.child, forkedFrom: { sessionId: r.pin } }) + '\n')
    const content = '<channel sender_type="user">next task</channel>'
    const entry = { type, timestamp: r.iso(r.at - 1000), ...(type === 'user'
      ? { message: { role: 'user', content } }
      : { operation: 'enqueue', content }) }
    const lines = readFileSync(r.transcript, 'utf8') + JSON.stringify(entry) + '\n'
    r.write(r.transcript, lines)
    await r.press()
    assert.deepEqual(r.restarts, [])
    assert.equal(r.watcher.lastStatus(), 'failed')
    r.clock.skew = PRESSED_QUIET_MS
    await r.assign('now', r.b)
    assert.deepEqual(r.restarts, [], 'the idle state still predates delivery')
    r.state(101, { pendingMessages: 1 })
    await r.assign('now', r.b)
    assert.deepEqual(r.restarts, [])
    r.write(r.transcript, lines + JSON.stringify({ type: 'assistant', timestamp: r.iso(r.at + 1) }) + '\n')
    r.state(101)
    await r.assign('now', r.b)
    assert.deepEqual(r.restarts, [])
    r.clock.skew++
    await r.assign('now', r.b)
    assert.deepEqual(r.restarts, [PRESSED_QUIET_MS + 1])
  })
}

test('a dead child held by the gate at 66 seconds rolls back on that verification poll', async t => {
  const r = await pressedSwitchRig(t, Infinity, 'held')
  await r.press()
  assert.deepEqual(r.restarts, [0, 66_000])
  assert.equal(r.watcher.lastStatus(), 'restored')
  assert.equal(r.target().choice, r.a)
})

test('a move whose new session asks the owner about the account has arrived: it stays on the new account and is not started again', async t => {
  const r = await pressedSwitchRig(t, Infinity, 'asked')
  await r.press()
  assert.deepEqual(r.restarts, [0])
  assert.equal(r.watcher.lastStatus(), 'back_online')
  assert.equal(r.target().choice, r.b)
  assert.ok(r.clock.skew < 93_000, 'no wait for an answer only the owner can give')
})

test('a dead child held with no activity for an hour also rolls back on the confirming poll', async t => {
  const r = await pressedSwitchRig(t, Infinity, 'held')
  r.state(101, { lastActivityAt: r.iso(r.at - 3_600_000) })
  r.stamp(r.pin, r.transcript, r.at - 3_600_000)
  await r.press()
  assert.deepEqual(r.restarts, [0, 66_000])
  assert.equal(r.watcher.lastStatus(), 'restored')
})

for (const gate of ['old', 'running', 'newer write'] as const) {
  test(`gate observation (${gate}) keeps waiting for channel proof`, async t => {
    const r = await pressedSwitchRig(t, 93_000, gate)
    await r.press()
    assert.deepEqual(r.restarts, [0])
    assert.equal(r.clock.skew, 93_000)
    assert.equal(r.watcher.lastStatus(), 'back_online')
  })
}

for (const liveAt of [12_000, 93_000]) {
  test(`a copied turn completed before proof at ${liveAt} ms remains the first answer`, async t => {
    const r = await pressedSwitchRig(t, liveAt)
    const { env, home, assistantId, row, cwd, childPath, child, at, iso } = r
    r.write(childPath, JSON.stringify({ sessionId: child, forkedFrom: { sessionId: r.pin } }) + '\n')
    const answer = async () => (await r.watcher.snapshot()).agents[0].answer
    const recorder = () => createHelperAnswerRecorder({
      env, home, assistantId, stateDir: row.pluginStateDir, projectDir: dirname(childPath), cwd,
    })
    let record: ReturnType<typeof recorder>
    const turn = { session_id: child, transcript_path: childPath, prompt_id: randomUUID() }
    const ended = liveAt - 3000
    r.ctx.sleep = async ms => {
      await r.advance(ms)
      if (r.clock.skew === ended - 3000) {
        record = recorder()
        record({ ...turn, hook_event_name: 'UserPromptSubmit' }, at + r.clock.skew)
      }
      if (r.clock.skew === ended) {
        record({ ...turn, hook_event_name: 'Stop' }, at + ended)
        assert.equal(await answer(), undefined, 'the copy is still unverified')
      }
    }
    await r.press()
    assert.equal(r.watcher.lastStatus(), 'back_online')
    const expected = { rpcId: r.rpcId, accountId: r.b, at: iso(at + ended) }
    assert.deepEqual(await answer(), expected)
    const later = { ...turn, prompt_id: randomUUID() }
    r.clock.skew = liveAt + 12_000
    record!({ ...later, hook_event_name: 'UserPromptSubmit' }, at + r.clock.skew - 3000)
    record!({ ...later, hook_event_name: 'Stop' }, at + r.clock.skew)
    assert.deepEqual(await answer(), expected)
  })
}

test('a later hook retries a failed receipt write with the original answer time', async t => {
  const r = await pressedSwitchRig(t, 12_000)
  const { env, home, assistantId, row, cwd, childPath, child, at, iso } = r
  r.write(childPath, JSON.stringify({ sessionId: child, forkedFrom: { sessionId: r.pin } }) + '\n')
  await r.press()
  const record = createHelperAnswerRecorder({ env, home, assistantId, stateDir: row.pluginStateDir, projectDir: dirname(childPath), cwd })
  const receipt = join(row.pluginStateDir, ACCOUNT_ANSWER_FILE)
  const turn = { session_id: child, transcript_path: childPath, prompt_id: randomUUID() }
  mkdirSync(receipt)
  record({ ...turn, hook_event_name: 'UserPromptSubmit' }, at + 13_000)
  record({ ...turn, hook_event_name: 'Stop' }, at + 14_000)
  rmSync(receipt, { recursive: true })
  r.clock.skew = 15_000
  record({ ...turn, prompt_id: randomUUID(), hook_event_name: 'UserPromptSubmit' }, at + 15_000)
  assert.equal((await r.watcher.snapshot()).agents[0].answer?.at, iso(at + 14_000))
})

test('the first successful turn on a verified copy reports its answer on the original move', async t => {
  // Let the pin settle first to isolate answer reporting from early channel proof.
  const r = await pressedSwitchRig(t, 93_000)
  r.write(r.childPath, JSON.stringify({ sessionId: r.child, forkedFrom: { sessionId: r.pin } }) + '\n')
  await r.press()
  assert.equal(r.watcher.lastStatus(), 'back_online')
  const { home, cwd, assistantId, env, row, child, childPath, pin, rpcId, b, at, iso } = r
  assert.equal(JSON.parse(env.HOAI_HELPER_ACCOUNT_RESTART).sessionId, pin)
  const record = createHelperAnswerRecorder({ env, home, assistantId, stateDir: row.pluginStateDir, projectDir: dirname(childPath), cwd })
  const answer = async () => (await r.watcher.snapshot()).agents[0].answer
  const turn = (sessionId: string, transcript: string) => ({
    session_id: sessionId, transcript_path: transcript, prompt_id: randomUUID(),
  })
  const submit = (event: object) => record({ ...event, hook_event_name: 'UserPromptSubmit' }, at + 94_000)
  const stop = (event: object) => record({ ...event, hook_event_name: 'Stop' }, at + 95_000)
  r.clock.skew = 96_000
  const other = randomUUID()
  const wrong = turn(other, sessionTranscriptPath(home, cwd, other, r.profileB))
  r.write(wrong.transcript_path, JSON.stringify({ sessionId: other, forkedFrom: { sessionId: pin } }))
  submit(wrong)
  stop(wrong)
  const old = turn(child, sessionTranscriptPath(home, cwd, child, r.profileA))
  submit(old)
  stop(old)
  const mixed = turn(pin, sessionTranscriptPath(home, cwd, pin, r.profileB))
  submit(mixed)
  stop({ ...mixed, session_id: child, transcript_path: childPath })
  assert.equal(await answer(), undefined)
  const good = turn(child, childPath)
  submit(good)
  stop(good)
  assert.deepEqual(await answer(), { rpcId, accountId: b, at: iso(at + 95_000) })
})

/** A folder's answer in the CLI's real key set: the seat (email) of one Team organization it is signed
 *  in to, from a map of folder name to email (null: the CLI printed no email). */
const seatsByFolder = (emails: Record<string, string | null>) => async (env: any) => {
  const folder = String(env.CLAUDE_CONFIG_DIR ?? 'own').split(/[\\/]/).pop()!
  const email = folder in emails ? emails[folder] : `${folder}@seats.example.test`
  return { read: true, signedIn: true, account: accountTokenFrom(seatStatus(email)) }
}
const OTHER_ORG = '9e8d7c6b-5a49-4382-a716-151413121110'

test('end to end on fakes: two seats of one Team organization (different emails) are two accounts, so Switch at limit moves', async (t) => {
  const folders: Record<string, string | null> = {}
  const { job, watcher, a, b, clock, beforeLimit } = await limitSwitchRig(t, async (env) => seatsByFolder(folders)(env))
  folders[a] = 'ana@seats.example.test'
  folders[b] = 'ben@seats.example.test'
  await beforeLimit()
  clock.skew += 61_000 // the setup's reads stand for a minute: both are read again with this mapping
  await job({ action: 'assign', mode: 'limit', accountId: b, assistantId: 11 }, [{ assistantId: 11, pairingId: 19 }])
  await watcher.tick()
  assert.deepEqual((await watcher.snapshot()).agents, [{ assistantId: 11, accountId: b, status: 'back_online' }])
})

test('end to end on fakes: the same organization and the same email is one account, so nothing moves', async (t) => {
  const { job, watcher, a, b, calls } = await limitSwitchRig(t, async () => ({ read: true, signedIn: true, account: accountTokenFrom(seatStatus('ana@seats.example.test')) }))
  await job({ action: 'assign', mode: 'limit', accountId: b, assistantId: 11 }, [{ assistantId: 11, pairingId: 19 }])
  await watcher.tick()
  assert.deepEqual((await watcher.snapshot()).agents, [{ assistantId: 11, accountId: a, status: 'waiting_for_room', rule: { mode: 'limit', accountId: b } }])
  assert.deepEqual(calls, { eligible: 0, limitEligible: 0 })
})

test('end to end on fakes: a status with no email names no account (even in another organization): nothing moves, the rule waits', async (t) => {
  const target = { id: '\0none' }
  const { job, watcher, a, b, calls, clock, beforeLimit } = await limitSwitchRig(t, async (env) => {
    const isTarget = String(env.CLAUDE_CONFIG_DIR ?? '').endsWith(target.id)
    return { read: true, signedIn: true, account: accountTokenFrom(isTarget ? seatStatus(null, OTHER_ORG) : seatStatus('ana@seats.example.test')) }
  })
  await beforeLimit()
  target.id = b
  clock.skew += 61_000 // the setup's read of b stands for a minute: b is read again, now with no email
  await job({ action: 'assign', mode: 'limit', accountId: b, assistantId: 11 }, [{ assistantId: 11, pairingId: 19 }])
  await watcher.tick()
  assert.deepEqual((await watcher.snapshot()).agents, [{ assistantId: 11, accountId: a, status: 'waiting_for_room', rule: { mode: 'limit', accountId: b } }])
  assert.deepEqual(calls, { eligible: 0, limitEligible: 0 })
})

test('one status read per folder a minute whatever the path (snapshot, the limit, the target), failures included', async (t) => {
  const reads = new Map<string, number>()
  const clock = { skew: 0 }
  const { job, watcher, a, b, calls } = await limitSwitchRig(t, async (env) => {
    const folder = String(env.CLAUDE_CONFIG_DIR ?? 'own').split(/[\\/]/).pop()!
    reads.set(folder, (reads.get(folder) ?? 0) + 1)
    return { read: false } // a hung CLI: every read times out
  }, { clock })
  reads.clear() // the setup's adds read every login 20 minutes earlier: count from here
  await job({ action: 'assign', mode: 'limit', accountId: b, assistantId: 11 }, [{ assistantId: 11, pairingId: 19 }])
  for (let i = 0; i < 3; i++) {
    await watcher.snapshot()
    await watcher.tick()
  }
  assert.deepEqual([reads.get(a), reads.get(b)], [1, 1], 'a failure waits its minute too: one read each, not one per look')
  assert.deepEqual(calls, { eligible: 0, limitEligible: 0 }, 'and nothing switched on a failed read')
  clock.skew += 61_000
  await watcher.snapshot()
  await watcher.tick()
  assert.deepEqual([reads.get(a), reads.get(b)], [2, 2], 'a minute on, one more read each')
})

test("an agent on its own login is read from the folder its limit is read from (~/.claude), not the watcher's CLAUDE_CONFIG_DIR", async (t) => {
  const elsewhere = join(tmpdir(), 'not-this-agents-folder')
  const folders: Record<string, string | null> = { own: 'own@seats.example.test', 'not-this-agents-folder': 'elsewhere@seats.example.test' }
  const clock = { skew: 0 }
  const { job, watcher, b, calls, beforeLimit } = await limitSwitchRig(t, async (env) => seatsByFolder(folders)(env), { ownLogin: true, env: { CLAUDE_CONFIG_DIR: elsewhere }, clock })
  // The target saved login is signed in to the very seat the agent hit its limit on.
  folders[b] = 'own@seats.example.test'
  await job({ action: 'assign', mode: 'limit', accountId: b, assistantId: 11 }, [{ assistantId: 11, pairingId: 19 }])
  await beforeLimit()
  clock.skew += 61_000 // the setup's read of b stands for a minute: b is read again with this mapping
  await watcher.tick()
  assert.deepEqual((await watcher.snapshot()).agents, [{ assistantId: 11, accountId: null, status: 'waiting_for_room', rule: { mode: 'limit', accountId: b } }])
  assert.deepEqual(calls, { eligible: 0, limitEligible: 0 })
})

test('the watcher verifies a copied conversation when the fresh daemon and inventory agree', async (t) => {
  const { job, watcher, b, row, beforeLimit } = await limitSwitchRig(t, async env =>
    ({ read: true, signedIn: true, account: folderAccount(env) }), { copyOnRestart: true })
  const { assistantId, pairingId } = JSON.parse(readFileSync(row.credentialsPath, 'utf8'))
  await beforeLimit()
  await job({ action: 'assign', mode: 'limit', accountId: b, assistantId }, [{ assistantId, pairingId }])
  assert.equal(watcher.lastStatus(), 'back_online')
})

test('the real watcher reads the agent limit line from its transcript and switches at the limit with the conversation', async (t) => {
  const { job, watcher, a, b, calls, transcript, cwd, pin, profileB, iso, at, beforeLimit } = await limitSwitchRig(t, async (env) => ({ read: true, signedIn: true, account: folderAccount(env) }))
  await beforeLimit()
  await job({ action: 'assign', mode: 'limit', accountId: b, assistantId: 11 }, [{ assistantId: 11, pairingId: 19 }])
  const snap = await watcher.snapshot()
  assert.deepEqual(snap.agents, [{ assistantId: 11, accountId: b, status: 'back_online' }])
  assert.deepEqual(snap.accounts.find((x: any) => x.id === a).limits, [{ model: 'opus', until: iso(Math.floor((at + 3 * 3600000) / 1000) * 1000) }])
  assert.deepEqual(calls, { eligible: 0, limitEligible: 1 })
  // The same conversation, linked into the new login before the restart.
  assert.equal(readFileSync(transcriptPathFor({ configDir: profileB, cwd, sessionId: pin }), 'utf8'), readFileSync(transcript, 'utf8'))
})

for (const when of ['before the move', 'while the move is checked'] as const) {
  test(`Switch at limit never ends a session that asks its owner which account to go on with: the question comes up ${when}, and the move is refused and said`, async (t) => {
    const { job, watcher, b, calls, row, write, beforeLimit } = await limitSwitchRig(t, async (env) => ({ read: true, signedIn: true, account: folderAccount(env) }))
    const before = row.recipe.claudeConfigDir
    await beforeLimit()
    let checks = 0
    const ask = () => write(join(row.stateDir, 'account-stop.json'), '{}')
    Object.defineProperty(calls, 'limitEligible', { get: () => checks, set: (n: number) => { checks = n; ask() } })
    if (when === 'before the move') ask()
    await job({ action: 'assign', mode: 'limit', accountId: b, assistantId: 11 }, [{ assistantId: 11, pairingId: 19 }])
    await watcher.tick()
    assert.deepEqual([checks, row.recipe.claudeConfigDir], [when === 'before the move' ? 0 : 1, before])
    assert.equal((await watcher.snapshot()).agents[0].status, 'failed')
  })
}

test('end to end on fakes, rule A: a saved login on the SAME Claude account is never switched to at the limit', async (t) => {
  const same = seatToken('same')
  const { job, watcher, a, b, calls, beforeLimit } = await limitSwitchRig(t, async () => ({ read: true, signedIn: true, account: same }))
  await beforeLimit()
  await job({ action: 'assign', mode: 'limit', accountId: b, assistantId: 11 }, [{ assistantId: 11, pairingId: 19 }])
  await watcher.tick()
  const snap = await watcher.snapshot()
  assert.deepEqual(snap.agents, [{ assistantId: 11, accountId: a, status: 'waiting_for_room', rule: { mode: 'limit', accountId: b } }])
  assert.deepEqual(calls, { eligible: 0, limitEligible: 0 }, 'nothing is even checked for a restart')
})

test('end to end on fakes, rule C: a status read that times out at the limit switches nothing and keeps the rule', async (t) => {
  let timedOut = false
  const { job, watcher, a, b, calls, clock, beforeLimit } = await limitSwitchRig(t, async (env) => (timedOut ? { read: false } : { read: true, signedIn: true, account: folderAccount(env) }))
  await beforeLimit()
  timedOut = true
  await job({ action: 'assign', mode: 'limit', accountId: b, assistantId: 11 }, [{ assistantId: 11, pairingId: 19 }])
  await watcher.tick()
  assert.deepEqual((await watcher.snapshot()).agents, [{ assistantId: 11, accountId: a, status: 'waiting_for_room', rule: { mode: 'limit', accountId: b } }])
  assert.deepEqual(calls, { eligible: 0, limitEligible: 0 })
  timedOut = false
  clock.skew += 61_000 // a failed read stands for its minute (M2): the next read comes a minute on
  await watcher.tick()
  assert.deepEqual((await watcher.snapshot()).agents, [{ assistantId: 11, accountId: b, status: 'back_online' }])
})

test('end to end on fakes, rule C: only the target login times out (the limited one reads fine): the rule waits, never needs_sign_in', async (t) => {
  let timedOut = true
  let target = ''
  const { job, watcher, a, b, calls, clock, beforeLimit } = await limitSwitchRig(t, async (env) =>
    timedOut && target && String(env.CLAUDE_CONFIG_DIR ?? '').includes(target) ? { read: false } : { read: true, signedIn: true, account: folderAccount(env) },
  )
  await beforeLimit()
  target = b
  clock.skew += 61_000 // the setup's good read of b stands for a minute: the next read of b times out
  await job({ action: 'assign', mode: 'limit', accountId: b, assistantId: 11 }, [{ assistantId: 11, pairingId: 19 }])
  await watcher.tick()
  assert.deepEqual((await watcher.snapshot()).agents, [{ assistantId: 11, accountId: a, status: 'waiting_for_room', rule: { mode: 'limit', accountId: b } }])
  assert.deepEqual(calls, { eligible: 0, limitEligible: 0 })
  timedOut = false
  clock.skew += 61_000 // a failed read stands for its minute (M2): the next read comes a minute on
  await watcher.tick()
  assert.deepEqual((await watcher.snapshot()).agents, [{ assistantId: 11, accountId: b, status: 'back_online' }])
})

// -- M4: the switcher's real status reader (signedIn), on a fake CLI: never ports.probe, never the CLI ----

/** A fake `exec` (execFile's answers): resolves { stdout } or rejects with { code, stdout }. */
function fakeCli(version: any, status?: any) {
  const calls: Array<{ file: string; args: string[]; opts: any }> = []
  const exec = async (file: string, args: string[], opts: any) => {
    calls.push({ file, args, opts })
    const answer = args.includes('--version') ? version : args.includes('status') ? status : undefined
    if (answer === undefined) throw new Error(`the reader ran something it may not: ${args.join(' ')}`)
    if (answer instanceof Error || (answer && answer.code !== undefined)) throw answer
    return answer
  }
  return { exec, calls }
}
const fail = (fields: Record<string, unknown>) => Object.assign(new Error('fake'), fields)
const V = { stdout: '2.1.330 (Claude Code)\n' }
const ana = 'ana@seats.example.test'

test('the real status reader on a fake CLI: a failed or timed out read is no read, never "signed out"', async () => {
  const cases: Array<[string, any, any, any]> = [
    ['version timed out', fail({ code: 'ETIMEDOUT', killed: true, stdout: '' }), undefined, { read: false }],
    ['no CLI on any candidate', fail({ code: 'ENOENT' }), undefined, { read: false }],
    ['status timed out', V, fail({ code: 'ETIMEDOUT', killed: true, stdout: '' }), { read: false }],
    ['status exit 1 with no JSON', V, fail({ code: 1, stdout: 'error: something broke' }), { read: false }],
    ['status exit 2 with JSON', V, fail({ code: 2, stdout: seatStatus(ana) }), { read: false }],
    ['status prints garbage', V, { stdout: 'not json' }, { read: false }],
  ]
  for (const [name, version, status, want] of cases) {
    const { exec } = fakeCli(version, status)
    assert.deepEqual(await signedIn({ PATH: '/usr/bin' }, '/home/user', exec), want, name)
  }
})

test('the real status reader on a fake CLI: what the CLI does say', async () => {
  const cases: Array<[string, any, any, any]> = [
    ['an old CLI never runs auth status: signed out, as before', { stdout: '2.1.316 (Claude Code)\n' }, undefined, { read: true, signedIn: false, account: null }],
    ['exit 1 with JSON is the CLI saying logged out', V, fail({ code: 1, stdout: JSON.stringify({ loggedIn: false }) }), { read: true, signedIn: false, account: null }],
    ['a seat (2.1.330 key set)', V, { stdout: seatStatus(ana) }, { read: true, signedIn: true, account: seatToken('ana') }],
    ['no email: signed in, account unknown', V, { stdout: seatStatus(null) }, { read: true, signedIn: true, account: null }],
  ]
  for (const [name, version, status, want] of cases) {
    const { exec, calls } = fakeCli(version, status)
    assert.deepEqual(await signedIn({ PATH: '/usr/bin' }, '/home/user', exec), want, name)
    for (const c of calls) {
      assert.equal(c.opts.cwd, '/home/user', 'from home, never inside a saved login')
      assert.equal(c.opts.timeout, 5_000)
    }
  }
})

test('end to end through the real reader (fake CLI): a target whose version read times out keeps Switch at limit, waiting', async (t) => {
  // The second saved login (the target) answers nothing: its version read times out.
  const seen: string[] = []
  let hung = true
  const exec = async (_file: string, args: string[], opts: any) => {
    const dir = String(opts.env.CLAUDE_CONFIG_DIR ?? '')
    if (dir && !seen.includes(dir)) seen.push(dir)
    if (hung && dir && dir === seen[1]) throw fail({ code: 'ETIMEDOUT', killed: true, stdout: '' })
    if (args.includes('--version')) return V
    return { stdout: seatStatus(`${dir.split(/[\\/]/).pop() || 'own'}@seats.example.test`) }
  }
  const { job, watcher, a, b, calls, clock, beforeLimit } = await limitSwitchRig(t, async () => assert.fail('ports.probe is not used here'), { exec })
  await beforeLimit()
  await job({ action: 'assign', mode: 'limit', accountId: b, assistantId: 11 }, [{ assistantId: 11, pairingId: 19 }])
  await watcher.tick()
  assert.deepEqual((await watcher.snapshot()).agents, [{ assistantId: 11, accountId: a, status: 'waiting_for_room', rule: { mode: 'limit', accountId: b } }])
  assert.deepEqual(calls, { eligible: 0, limitEligible: 0 })
  hung = false
  clock.skew += 61_000
  await watcher.tick()
  assert.deepEqual((await watcher.snapshot()).agents, [{ assistantId: 11, accountId: b, status: 'back_online' }])
})

test('an agent on its own login is read again at its limit, never handed the read from just before it', async (t) => {
  const folders: Record<string, string | null> = { own: 'own@seats.example.test' }
  const clock = { skew: -61_000 } // a second before the limit line (a minute before the rig's now)
  const { job, watcher, b } = await limitSwitchRig(t, async (env) => seatsByFolder(folders)(env), { ownLogin: true, clock })
  // Pressed just before the limit: the press reads the own login, and the reader holds that read a minute.
  await job({ action: 'assign', mode: 'limit', accountId: b, assistantId: 11 }, [{ assistantId: 11, pairingId: 19 }])
  clock.skew = -30_000 // 30 s after the limit: the read from before it still stands in the reader
  await watcher.tick()
  await watcher.tick()
  assert.deepEqual((await watcher.snapshot()).agents, [{ assistantId: 11, accountId: b, status: 'back_online' }])
})

test('an agent on its own login, pressed after its limit, moves on the read the limit watch kept before it', async (t) => {
  const folders: Record<string, string | null> = { own: 'own@seats.example.test' }
  const clock = { skew: -120_000 } // a minute before the limit line
  // The one reader of the process, as lib/watcher-core.mjs shares it with the limit watch.
  const reader = createStatusReader({ now: () => Date.now() + clock.skew, read: async (input: any) => seatsByFolder(folders)(input.env) })
  const { job, watcher, b, home } = await limitSwitchRig(t, async () => ({ read: false }), { ownLogin: true, clock, statusReader: reader })
  // The limit watch's keepFresh of the agent's own folder while it had no limit (lib/watcher-limit.mjs).
  reader.keepFresh(statusInput({ env: {}, home, configDir: null }))
  await new Promise((d) => setTimeout(d, 20))
  clock.skew = 0 // a minute after the limit, no rule was armed; the owner presses Switch at limit now
  await job({ action: 'assign', mode: 'limit', accountId: b, assistantId: 11 }, [{ assistantId: 11, pairingId: 19 }])
  await watcher.tick()
  await watcher.tick()
  assert.deepEqual((await watcher.snapshot()).agents, [{ assistantId: 11, accountId: b, status: 'back_online' }])
})

test('with no rule and no keep-alive limit watch, the watcher itself keeps a read of an own-login agent before its limit, so a press after it moves', async (t) => {
  const folders: Record<string, string | null> = { own: 'own@seats.example.test' }
  const clock = { skew: 0 }
  const reader = createStatusReader({ now: () => Date.now() + clock.skew, read: async (input: any) => seatsByFolder(folders)(input.env) })
  const { job, watcher, b, transcript } = await limitSwitchRig(t, async () => ({ read: false }), { ownLogin: true, clock, statusReader: reader })
  // The switcher's own look two minutes before the limit, when the transcript has no limit line yet:
  // nothing else keeps a read of this folder. The read lands on that look, as a real one would.
  const lines = readFileSync(transcript, 'utf8')
  writeFileSync(transcript, lines.split('\n').slice(0, 2).join('\n') + '\n')
  clock.skew = -120_000
  await watcher.tick()
  await new Promise((d) => setTimeout(d, 20))
  writeFileSync(transcript, lines)
  clock.skew = 0
  // A minute after the limit, no rule was armed; the owner presses Switch at limit now.
  await job({ action: 'assign', mode: 'limit', accountId: b, assistantId: 11 }, [{ assistantId: 11, pairingId: 19 }])
  await watcher.tick()
  await watcher.tick()
  assert.deepEqual((await watcher.snapshot()).agents, [{ assistantId: 11, accountId: b, status: 'back_online' }])
})

test('with no rule and no keep-alive limit watch, the watcher itself asks a read of an own-login agent since its limit', async (t) => {
  const reader: any = createStatusReader({ now: () => Date.now(), read: async (input: any) => seatsByFolder({})(input.env) })
  const peeked: string[] = []
  const peek = reader.peek
  reader.peek = (input: any) => (peeked.push(input.key), peek(input))
  const { watcher, home } = await limitSwitchRig(t, async () => ({ read: false }), { ownLogin: true, statusReader: reader })
  await watcher.tick() // the agent hit its limit a minute ago; nothing reads its folder but this
  assert.deepEqual(peeked, [statusInput({ env: {}, home, configDir: null }).key])
})
