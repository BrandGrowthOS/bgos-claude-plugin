import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  appendFileSync,
  chmodSync,
  cpSync,
  symlinkSync,
  existsSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { applyHelperAccount } from '../lib/helper-account-launch.mjs'
import { sessionTranscriptPath, superviseClaude } from '../bin/hoai-core.mjs'
import { detectInstallMethod } from '../bin/bgos-install-method.mjs'
import { createAccountWatcher } from '../lib/helper-account-watcher.mjs'
import { readAccountRegistry } from '../lib/helper-accounts.mjs'
import { buildLaunchRecipe, listAgents, readLaunchRecipe, writeLaunchRecipe } from '../lib/agent-inventory.mjs'
import { buildDeclaredSupervisorBody } from '../lib/update-readiness.ts'
import { nodeFs } from '../lib/watcher-bundle.mjs'

test('the ordinary supervisor starts its pinned conversation using the computer default and the current HOAI install', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'launch-account-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const id = randomUUID(),
    pin = randomUUID()
  const cwd = join(home, 'work'),
    root = join(home, '.bgos-agent', 'helper-accounts'),
    dest = join(root, id)
  mkdirSync(dest, { recursive: true, mode: 0o700 })
  const write = (file: string, content: string) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  write(
    join(root, 'registry.json'),
    JSON.stringify({
      version: 1,
      machineId: 'machine-12345',
      pairingId: 23,
      backendUrl: 'http://127.0.0.1:1',
      ownerUserId: 'owner',
      accounts: [{ id, label: 'Fixture A' }],
      targets: { computer: { choice: id } },
    }),
  )
  write(
    join(home, '.bgos-agent', 'watcher', 'credentials.json'),
    JSON.stringify({ machineId: 'machine-12345', pairingId: 23, backendUrl: 'http://127.0.0.1:1' }),
  )
  write(
    join(home, '.bgos-agent', 'credentials-41.json'),
    JSON.stringify({ assistantId: 41, userId: 'owner', pairingId: 13, backendUrl: 'http://127.0.0.1:1/api/v1' }),
  )
  const source = sessionTranscriptPath(home, cwd, pin)
  write(source, 'first turn\n')
  const plugin = join(home, '.claude', 'plugins', 'cache', 'hoai', 'hoai', '0.90.11')
  write(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'hoai' }))
  write(
    join(home, '.claude', 'plugins', 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: {
        'hoai@hoai': [{ scope: 'user', installPath: plugin, version: '0.90.11' }],
        'other@else': [{ scope: 'user', installPath: home }],
      },
    }),
  )
  const scriptDir = join(plugin, 'bin')
  mkdirSync(scriptDir)
  const tap = join(home, '.claude', 'scripts', 'capkeeper-usage-tap.sh')
  write(tap, '#!/bin/sh\nexit 0\n')
  const statusLine = { type: 'command', command: 'bash "$HOME/.claude/scripts/capkeeper-usage-tap.sh"' }
  write(join(home, '.claude', 'settings.json'), JSON.stringify({ statusLine, env: { privateFixture: true } }))
  const env: any = { CLAUDE_CODE_OAUTH_TOKEN: 'fixture-ambient-credential', HOAI_HELPER_ACCOUNT_RESTART: 'previous fixture job' }
  applyHelperAccount({ home, cwd, env, assistantId: '41', sessionId: pin, sessionTranscriptPath, scriptDir })
  assert.equal(env.CLAUDE_CONFIG_DIR, dest)
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined)
  assert.equal(env.HOAI_HELPER_ACCOUNT_RESTART, undefined)
  const settingsPath = join(dest, 'settings.json')
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8'))
  assert.deepEqual(settings.statusLine, statusLine)
  assert.equal(settings.env, undefined)
  delete settings.statusLine
  write(settingsPath, JSON.stringify(settings))
  write(join(home, '.claude', 'settings.json'), JSON.stringify({
    statusLine: { ...statusLine, command: statusLine.command + ' && echo private' },
  }))
  applyHelperAccount({ home, cwd, env, assistantId: '41', sessionId: pin, sessionTranscriptPath })
  assert.equal(JSON.parse(readFileSync(settingsPath, 'utf8')).statusLine, undefined)
  write(join(home, '.claude', 'settings.json'), JSON.stringify({ statusLine }))
  settings.statusLine = { type: 'command', command: 'echo fixture' }
  write(settingsPath, JSON.stringify(settings))
  const resumed = sessionTranscriptPath(home, cwd, pin, dest)
  assert.equal(readFileSync(resumed, 'utf8'), 'first turn\n')
  appendFileSync(resumed, 'second turn\n')
  assert.equal(readFileSync(source, 'utf8'), 'first turn\nsecond turn\n')
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dest, 'plugins', 'installed_plugins.json'), 'utf8')).plugins), [
    'hoai@hoai',
  ])
  assert.equal(
    detectInstallMethod({ env, home, scriptPath: join(scriptDir, 'bgos-install-method.mjs') }).channelSpec,
    'plugin:hoai@hoai',
  )
  mkdirSync(cwd, { recursive: true })
  mkdirSync(join(home, '.bgos-agent', '41'), { recursive: true })
  writeFileSync(join(cwd, '.bgos-agent-id'), '41')
  writeFileSync(join(home, '.bgos-agent', '41', 'session-id'), pin)
  const launches: any[] = []
  const exit = await superviseClaude(['--dangerously-load-development-channels', 'plugin:hoai@hoai'], {
    platform: 'darwin',
    home,
    cwd,
    scriptDir,
    env: { BGOS_ASSISTANT_ID: '41' },
    hasExpect: false,
    probeIdentityFlag: () => null,
    pidAlive: () => false,
    pidProcess: () => null,
    listProcesses: () => [],
    fetchImpl: async () => {
      throw new Error('no network in this fixture')
    },
    print: () => {},
    writeErr: () => {},
    spawnImpl: (name: string, args: string[], opts: any) => {
      launches.push({ name, args, dir: opts.env.CLAUDE_CONFIG_DIR })
      const fake = new EventEmitter()
      setImmediate(() => fake.emit('exit', 0, null))
      return fake
    },
  })
  assert.equal(exit, 0)
  assert.deepEqual(JSON.parse(readFileSync(settingsPath, 'utf8')).statusLine, settings.statusLine)
  assert.deepEqual(
    launches.map((x) => x.dir),
    [dest],
  )
  assert.deepEqual(launches[0].args.slice(-2), ['--resume', pin])
  const oldSlot = join(home, '.bgos-agent', 'credentials.json')
  write(oldSlot, readFileSync(join(home, '.bgos-agent', 'credentials-41.json'), 'utf8'))
  rmSync(join(home, '.bgos-agent', 'credentials-41.json'))
  const legacy: any = {}
  applyHelperAccount({ home, cwd, env: legacy, assistantId: '41', sessionId: pin, sessionTranscriptPath })
  assert.equal(legacy.CLAUDE_CONFIG_DIR, dest)
  const outsider = join(home, 'elsewhere')
  mkdirSync(outsider)
  const project = dirname(resumed)
  rmSync(project, { recursive: true })
  symlinkSync(outsider, project, 'dir')
  assert.throws(() => applyHelperAccount({ home, cwd, env: {}, assistantId: '41', sessionId: pin, sessionTranscriptPath }))
  assert.equal(existsSync(join(outsider, pin + '.jsonl')), false)
  write(
    join(home, '.bgos-agent', 'credentials-41.json'),
    JSON.stringify({ assistantId: 41, userId: 'another', pairingId: 13, backendUrl: 'http://127.0.0.1:1/api/v1' }),
  )
  const other: any = {}
  applyHelperAccount({ home, cwd, env: other, assistantId: '41', sessionId: pin, sessionTranscriptPath })
  assert.equal(other.CLAUDE_CONFIG_DIR, undefined)
  assert.throws(() => applyHelperAccount({
    home, cwd, env: { CLAUDE_CONFIG_DIR: dest }, assistantId: '41', sessionId: pin, sessionTranscriptPath,
  }), /account_profile_unavailable/)
})

test('hoai writes down which pairing file it was started with, and nothing when it was given none', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'launch-pairing-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cwd = join(home, 'work')
  mkdirSync(cwd)
  writeFileSync(join(cwd, '.bgos-agent-id'), '41')
  const record = async (env: Record<string, string>) => {
    const exit = await superviseClaude([], {
      platform: 'darwin', home, cwd, scriptDir: join(home, 'bin'), env: { BGOS_ASSISTANT_ID: '41', ...env }, hasExpect: false,
      probeIdentityFlag: () => null, pidAlive: () => false, pidProcess: () => null, listProcesses: () => [],
      fetchImpl: async () => { throw new Error('no network in this fixture') },
      print: () => {}, writeErr: () => {},
      spawnImpl: () => {
        const fake = new EventEmitter()
        setImmediate(() => fake.emit('exit', 0, null))
        return fake
      },
    } as any)
    assert.equal(exit, 0)
    return readLaunchRecipe({ home, assistantId: 41 })!
  }
  const path = join(home, 'elsewhere.json')
  assert.equal((await record({ BGOS_CREDENTIALS_PATH: path })).credentialsPath, path)
  // As the launcher reads it: from the folder it was started in.
  assert.equal((await record({ BGOS_CREDENTIALS_PATH: 'elsewhere.json' })).credentialsPath, join(cwd, 'elsewhere.json'))
  assert.equal('credentialsPath' in await record({}), false)
})

/** A computer with two saved logins, `a` and `b`, where `b` is the default for new starts. `launch` starts one
 *  of its agents (all on pairing 13) and says which folder it got; `agents` are the ones with a pairing here. */
function savedLogins(t: any, agents = [41]) {
  const home = mkdtempSync(join(tmpdir(), 'launch-kept-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const a = randomUUID(),
    b = randomUUID()
  const agentHome = join(home, '.bgos-agent')
  const folder = (id: string) => join(agentHome, 'helper-accounts', id)
  for (const id of [a, b]) mkdirSync(folder(id), { recursive: true, mode: 0o700 })
  const write = (file: string, value: object) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(value))
  }
  const backendUrl = 'http://127.0.0.1:1'
  const credentials = { machineId: 'machine-12345', pairingId: 23, backendUrl }
  write(join(agentHome, 'watcher', 'credentials.json'), credentials)
  for (const id of agents) write(join(agentHome, `credentials-${id}.json`), { assistantId: id, userId: 'owner', pairingId: 13, backendUrl })
  const registry = (targets: object) =>
    write(join(agentHome, 'helper-accounts', 'registry.json'), {
      version: 1, machineId: credentials.machineId, pairingId: 23, backendUrl, ownerUserId: 'owner',
      accounts: [{ id: a, label: 'Fixture A' }, { id: b, label: 'Fixture B' }], targets: { computer: { choice: b }, ...targets },
    })
  const launch = (env: Record<string, string> = {}, assistantId = 41) => {
    const child: any = { ...env }
    const chosen = applyHelperAccount({
      home, cwd: join(home, 'work'), env: child, launchEnv: { ...env }, assistantId: String(assistantId), sessionId: null, sessionTranscriptPath,
    } as any)
    return { chosen, child }
  }
  /** What a start leaves on disk: the launch record of this agent, in a folder that names it as `names` says. */
  const started = (assistantId: number, configDir: string | null, { at = Date.now() - 60_000, names = 'pin', credentialsPath = null as string | null } = {}) => {
    const cwd = join(home, `work-${assistantId}`)
    mkdirSync(cwd, { recursive: true })
    if (names === 'pin') writeFileSync(join(cwd, '.bgos-agent-id'), String(assistantId))
    if (names === 'mcp') write(join(cwd, '.mcp.json'), { mcpServers: { hoai: { command: 'node', env: { BGOS_ASSISTANT_ID: String(assistantId) } } } })
    writeLaunchRecipe({ home, assistantId, recipe: buildLaunchRecipe({
      assistantId, cwd, argv: [], claudeConfigDir: configDir, startedAt: new Date(at).toISOString(), node: process.execPath, pluginRoot: home,
      credentialsPath,
    } as any) })
  }
  const connect = (assistantId: number, pairingId: number, pairedAt: number) => write(join(agentHome, `credentials-${assistantId}.json`),
    { assistantId, userId: 'owner', pairingId, backendUrl, pairedAt: new Date(pairedAt).toISOString() })
  /** The Helper over the real inventory of this computer, with every saved login signed in. `alive`: every
   *  process a supervisor.json names is running. */
  const helper = ({ alive = false } = {}) => {
    const fs = nodeFs()
    const pidAlive = () => alive
    const watcher = createAccountWatcher({ home, credentials, fs, env: {}, now: Date.now, pidAlive } as any, {
      list: (more = {}) => listAgents({ home, env: {}, platform: 'linux', fs, pidAlive, execSync: () => ({ code: 1, stdout: '' }), ...more } as any),
      requestRestart: async () => assert.fail('nothing here restarts an agent'),
      probe: async () => true,
    } as any)
    const setDefault = (accountId: string) => watcher.run(randomUUID(), {
      op: 'helper_accounts', machineId: credentials.machineId, watcherPairingId: 23, ownerUserId: 'owner', requestedBy: 'owner', targets: [],
      accountCommand: { action: 'assign', mode: 'now', accountId },
    })
    return { ...watcher, setDefault }
  }
  const targets = () => readAccountRegistry(home)!.targets
  /** The one pairing file from before each agent had its own. */
  const shared = (assistantId: number, pairingId = 13) =>
    write(join(agentHome, 'credentials.json'), { assistantId, userId: 'owner', pairingId, backendUrl })
  /** A pairing file somewhere else, for an agent started with BGOS_CREDENTIALS_PATH. */
  const elsewhere = (assistantId: number, pairingId = 13) => {
    const path = join(home, 'elsewhere', `pairing-${assistantId}.json`)
    write(path, { assistantId, userId: 'owner', pairingId, backendUrl })
    return path
  }
  const supervisedBy = (assistantId: number, body: string) => {
    mkdirSync(join(agentHome, String(assistantId)), { recursive: true })
    writeFileSync(join(agentHome, String(assistantId), 'supervisor.json'), body)
  }
  return { home, a, b, folder, registry, launch, started, connect, shared, elsewhere, supervisedBy, helper, targets }
}
const note = (choice: string | null) => ({ assistantId: 41, pairingId: 13, choice, kept: true })

test('a kept own login ignores the computer default', (t) => {
  const f = savedLogins(t)
  f.registry({ '41': note(null) })
  assert.deepEqual(f.launch(), { chosen: false, child: {} })
  // Exactly as launched: a folder and a key of its own stay, also a folder this computer reaches by a link.
  mkdirSync(join(f.home, 'real'))
  symlinkSync(join(f.home, 'real'), join(f.home, 'linked'), 'dir')
  const own = { CLAUDE_CONFIG_DIR: join(f.home, 'linked'), ANTHROPIC_API_KEY: 'fixture-key' }
  assert.deepEqual(f.launch(own), { chosen: false, child: own })
})

test('a kept own login started from inside a saved login leaves that login', (t) => {
  const f = savedLogins(t)
  f.registry({ '41': note(null) })
  // For example `hoai` run for this agent from the shell of another agent, which runs on a saved login.
  assert.deepEqual(f.launch({ CLAUDE_CONFIG_DIR: f.folder(f.a) }).child, {})
})

test('a kept saved login starts on it, not on the default', (t) => {
  const f = savedLogins(t)
  f.registry({ '41': note(f.a) })
  assert.equal(f.launch().child.CLAUDE_CONFIG_DIR, f.folder(f.a))
})

test('a kept login whose folder is gone starts on its own login', (t) => {
  const f = savedLogins(t)
  f.registry({ '41': note(f.a) })
  rmSync(f.folder(f.a), { recursive: true })
  assert.deepEqual(f.launch(), { chosen: false, child: {} })
  // The same when this computer no longer lists that login, though its folder is still there.
  const unlisted = randomUUID()
  mkdirSync(f.folder(unlisted), { mode: 0o700 })
  f.registry({ '41': note(unlisted) })
  assert.deepEqual(f.launch(), { chosen: false, child: {} })
})

test('a kept login that is gone starts on its own login also when the restart still names it', (t) => {
  const f = savedLogins(t)
  // The Helper restarts an agent with the folder its launch record names (lib/agent-restart.mjs envForRecipe).
  const env = { CLAUDE_CONFIG_DIR: f.folder(f.a), ANTHROPIC_API_KEY: 'fixture-key' }
  f.registry({ '41': note(f.a) })
  rmSync(f.folder(f.a), { recursive: true })
  assert.deepEqual(f.launch(env).child, { ANTHROPIC_API_KEY: 'fixture-key' })
})

test('an owner\'s choice whose folder is gone still refuses to start', (t) => {
  const f = savedLogins(t)
  f.registry({ '41': { assistantId: 41, pairingId: 13, choice: f.a } })
  rmSync(f.folder(f.a), { recursive: true })
  assert.throws(() => f.launch(), /account_profile_unavailable/)
})

test('a note of an earlier pairing keeps nothing: an agent connected again is a new start', (t) => {
  const f = savedLogins(t)
  f.registry({ '41': { ...note(f.a), pairingId: 12 } })
  assert.equal(f.launch().child.CLAUDE_CONFIG_DIR, f.folder(f.b))
})

// Many computers have agents whose folder has no pin file: the inventory then offers no restart from the
// launch record, but the agent did start and must keep its login all the same.
for (const [names, folder] of [['pin', 'a pin file'], ['mcp', 'only .mcp.json'], ['nothing', 'nothing in the folder']] as const) {
  test(`the default changes, then the computer reboots: every agent that was there comes back on the login it had (${folder} names it)`, async (t) => {
    const f = savedLogins(t, [41, 42, 43])
    f.registry({ computer: { choice: f.a } })
    // 41 ran on its own login before any default, 42 took the first default, 43 has never started.
    f.started(41, null, { names })
    f.started(42, f.folder(f.a), { names })
    const helper = f.helper()
    await helper.setDefault(f.b)
    assert.equal((await helper.snapshot()).defaultAccountId, f.b)
    assert.deepEqual([41, 42, 43].map((id) => f.launch({}, id).child.CLAUDE_CONFIG_DIR), [undefined, f.folder(f.a), f.folder(f.b)])
  })
}

test('an agent that uses the shared credentials file keeps its login too', async (t) => {
  // 42 has its own file and a folder that does not name it; 41 has only the shared file, and no service runs it.
  const f = savedLogins(t, [42])
  f.shared(41)
  f.registry({ computer: { choice: f.a } })
  f.started(41, f.folder(f.a))
  f.started(42, f.folder(f.a), { names: 'nothing' })
  assert.equal(f.launch({}, 41).child.CLAUDE_CONFIG_DIR, f.folder(f.a), 'it follows the default from that file')
  const helper = f.helper()
  await helper.setDefault(f.b)
  assert.equal((await helper.snapshot()).defaultAccountId, f.b)
  assert.deepEqual(f.targets()['41'], note(f.a))
  assert.deepEqual([41, 42].map((id) => f.launch({}, id).child.CLAUDE_CONFIG_DIR), [f.folder(f.a), f.folder(f.a)])
  // The report shows both on that login: 41 did not cost 42 the launch record a sole paired agent may use.
  assert.deepEqual(Object.fromEntries((await helper.snapshot()).agents.map((r: any) => [r.assistantId, r.accountId])), { 41: f.a, 42: f.a })
})

test('the shared credentials file never stands in for an agent\'s own', async (t) => {
  const f = savedLogins(t)
  f.shared(41, 7)
  f.registry({ computer: { choice: f.a } })
  f.started(41, f.folder(f.a))
  await f.helper().setDefault(f.b)
  assert.deepEqual(f.targets()['41'], note(f.a), 'the pairing is the one its launcher reads')
  assert.equal(f.launch().child.CLAUDE_CONFIG_DIR, f.folder(f.a))
})

test('an agent started with BGOS_CREDENTIALS_PATH keeps its login too', async (t) => {
  // 41 has no pairing file where the Helper looks, 42 has an older one there that its launcher does not read,
  // and 43 is an ordinary agent beside them.
  const f = savedLogins(t, [42, 43])
  const paths: Record<number, string> = { 41: f.elsewhere(41), 42: f.elsewhere(42, 14) }
  const start = (id: number) => f.launch(paths[id] ? { BGOS_CREDENTIALS_PATH: paths[id] } : {}, id).child.CLAUDE_CONFIG_DIR
  f.registry({ computer: { choice: f.a } })
  for (const id of [41, 42, 43]) {
    assert.equal(start(id), f.folder(f.a), `${id} follows the default`)
    f.started(id, f.folder(f.a), { credentialsPath: paths[id] ?? null })
  }
  const helper = f.helper()
  await helper.setDefault(f.b)
  assert.equal((await helper.snapshot()).defaultAccountId, f.b)
  assert.deepEqual(f.targets()['41'], note(f.a))
  assert.deepEqual(f.targets()['42'], { ...note(f.a), assistantId: 42, pairingId: 14 }, 'the pairing is the one its launcher reads')
  assert.deepEqual([41, 42, 43].map(start), [f.folder(f.a), f.folder(f.a), f.folder(f.a)])
  assert.deepEqual(Object.fromEntries((await helper.snapshot()).agents.map((r: any) => [r.assistantId, r.accountId])), { 41: f.a, 42: f.a, 43: f.a })
})

test('a running agent whose BGOS_CREDENTIALS_PATH file cannot be read refuses the default change, and one whose file is gone does not', async (t) => {
  const f = savedLogins(t, [])
  const path = f.elsewhere(41)
  f.started(41, f.folder(f.a), { credentialsPath: path })
  f.supervisedBy(41, JSON.stringify({ pid: 4941, capabilities: ['relaunch'], startedAt: new Date().toISOString() }))
  // The shared file names it too: its launcher never falls back to that one.
  f.shared(41)
  f.registry({ computer: { choice: f.a } })
  writeFileSync(path, '{"userId":')
  const helper = f.helper({ alive: true })
  await helper.setDefault(f.b)
  assert.equal((await helper.snapshot()).defaultAccountId, f.a)
  rmSync(path)
  await helper.setDefault(f.b)
  assert.equal((await helper.snapshot()).defaultAccountId, f.b)
  assert.equal(f.targets()['41'], undefined, 'no pairing its launcher reads, so nothing to note')
})

test('an agent run by a custom launcher never blocks a default change: that launcher does not apply the default', async (t) => {
  const f = savedLogins(t)
  const startedAt = new Date().toISOString()
  f.registry({ computer: { choice: f.a } })
  const helper = f.helper({ alive: true })
  // Control: hoai runs it, and nothing says when it started.
  f.supervisedBy(41, JSON.stringify({ pid: 4941, capabilities: ['relaunch'], startedAt }))
  await helper.setDefault(f.b)
  assert.equal((await helper.snapshot()).defaultAccountId, f.a)
  // Its own daemon declared the custom launcher (BGOS_SUPERVISOR_KIND=launcher): it never gets a launch record.
  f.supervisedBy(41, buildDeclaredSupervisorBody({ declared: { kind: 'launcher', handle: null, restartCommand: null }, pid: 4941, startedAt }))
  for (const id of [f.b, f.a, f.b]) {
    await helper.setDefault(id)
    await helper.tick()
    assert.equal((await helper.snapshot()).defaultAccountId, id)
  }
  assert.equal(f.targets()['41'], undefined)
  // Also when its pairing file cannot be read.
  writeFileSync(join(f.home, '.bgos-agent', 'credentials-41.json'), '{')
  await helper.setDefault(f.a)
  assert.equal((await helper.snapshot()).defaultAccountId, f.a)
})

test('a launch record of another agent is no start of this one', async (t) => {
  const f = savedLogins(t)
  f.started(42, f.folder(f.a))
  mkdirSync(join(f.home, '.bgos-agent', '41'), { recursive: true })
  cpSync(join(f.home, '.bgos-agent', '42', 'launch.json'), join(f.home, '.bgos-agent', '41', 'launch.json'))
  f.registry({})
  await f.helper().tick()
  assert.equal(f.targets()['41'], undefined)
})

test('one agent whose own folder cannot be read never stops the look at the others', async (t) => {
  const f = savedLogins(t, [41, 42])
  const closed = join(f.home, 'closed')
  mkdirSync(join(closed, 'own'), { recursive: true })
  f.registry({})
  f.started(41, join(closed, 'own'))
  f.started(42, f.folder(f.a))
  chmodSync(closed, 0)
  try {
    await f.helper().tick()
  } finally {
    chmodSync(closed, 0o700)
  }
  assert.equal(f.targets()['41'].kept, true)
  assert.deepEqual(f.targets()['42'], { ...note(f.a), assistantId: 42 })
})

test('an agent connected again counts as new until it starts, however often the Helper looks', async (t) => {
  const f = savedLogins(t)
  f.registry({ '41': note(f.a) })
  const now = Date.now()
  f.started(41, f.folder(f.a), { at: now - 60_000 })
  f.connect(41, 14, now - 30_000)
  const helper = f.helper()
  await helper.tick()
  await helper.tick()
  assert.equal(f.launch().child.CLAUDE_CONFIG_DIR, f.folder(f.b))
  // It started, on the default: from then on it stays there.
  f.started(41, f.folder(f.b), { at: now })
  await helper.tick()
  assert.deepEqual(f.targets()['41'], { ...note(f.b), pairingId: 14 })
})

test('a launcher from before this version is never given a note it would refuse to start on', async (t) => {
  const f = savedLogins(t)
  const real = join(f.home, 'real'),
    linked = join(f.home, 'linked'),
    settings = join(f.home, 'settings')
  mkdirSync(real)
  symlinkSync(real, linked, 'dir')
  mkdirSync(settings)
  writeFileSync(join(f.home, 'dotfile.json'), '{}')
  symlinkSync(join(f.home, 'dotfile.json'), join(settings, 'settings.json'))
  // That launcher starts nothing on `choice: null` when the agent's own folder, or its settings file, is a link.
  for (const dir of [linked, settings]) {
    f.registry({})
    f.started(41, dir)
    const helper = f.helper()
    await helper.tick()
    // That launcher reads no choice there and still takes the default, once: the note goes on naming its own login.
    f.started(41, f.folder(f.b))
    await helper.tick()
    assert.deepEqual(f.targets()['41'], { assistantId: 41, pairingId: 13, kept: true })
    assert.deepEqual(f.launch({ CLAUDE_CONFIG_DIR: dir }), { chosen: false, child: { CLAUDE_CONFIG_DIR: dir } })
  }
  // Control: an ordinary folder of its own gets the full note, which keeps it under that launcher too.
  f.registry({})
  f.started(41, real)
  await f.helper().tick()
  assert.deepEqual(f.targets()['41'], note(null))
})

test('F4: a move open for session P never hands its restart env to a launch of session Q', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'launch-pin-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const id = randomUUID(),
    rpcId = randomUUID(),
    pinned = randomUUID(),
    other = randomUUID()
  const cwd = join(home, 'work'),
    root = join(home, '.bgos-agent', 'helper-accounts'),
    dest = join(root, id)
  mkdirSync(dest, { recursive: true, mode: 0o700 })
  const write = (file: string, content: string) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  const switchedAt = Date.UTC(2026, 11, 7, 1)
  write(
    join(root, 'registry.json'),
    JSON.stringify({
      version: 1,
      machineId: 'machine-12345',
      pairingId: 23,
      backendUrl: 'http://127.0.0.1:1',
      ownerUserId: 'owner',
      accounts: [{ id, label: 'Fixture A' }],
      targets: {
        '41': { assistantId: 41, pairingId: 13, rpcId, choice: id, switchedAt, transition: { desired: id, previous: null, pin: pinned } },
      },
    }),
  )
  write(
    join(home, '.bgos-agent', 'watcher', 'credentials.json'),
    JSON.stringify({ machineId: 'machine-12345', pairingId: 23, backendUrl: 'http://127.0.0.1:1' }),
  )
  write(
    join(home, '.bgos-agent', 'credentials-41.json'),
    JSON.stringify({ assistantId: 41, userId: 'owner', pairingId: 13, backendUrl: 'http://127.0.0.1:1/api/v1' }),
  )
  for (const session of [pinned, other]) write(sessionTranscriptPath(home, cwd, session), 'first turn\n')
  const launchedAt = switchedAt + 5000
  // The launcher starts another conversation (session Q) while the move pinned to P is open.
  const env: any = {}
  applyHelperAccount({ home, cwd, env, assistantId: '41', sessionId: other, sessionTranscriptPath, now: () => launchedAt })
  assert.equal(env.CLAUDE_CONFIG_DIR, dest)
  assert.equal(env.HOAI_HELPER_ACCOUNT_RESTART, undefined)
  // The pinned conversation (session P) is the one start that carries it.
  const own: any = {}
  applyHelperAccount({ home, cwd, env: own, assistantId: '41', sessionId: pinned, sessionTranscriptPath, now: () => launchedAt })
  assert.deepEqual(JSON.parse(own.HOAI_HELPER_ACCOUNT_RESTART), {
    assistantId: 41, rpcId, switchedAt, accountId: id, sessionId: pinned, launchedAt,
  })
})

test('F6: an inherited restart env never reaches a child when the supervisor reads no selection', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'launch-inherit-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cwd = join(home, 'work')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(join(home, '.bgos-agent', '41'), { recursive: true })
  writeFileSync(join(cwd, '.bgos-agent-id'), '41')
  writeFileSync(join(home, '.bgos-agent', '41', 'session-id'), randomUUID())
  // For example `hoai` relaunched from the agent's own Bash tool, whose env is the child's.
  const inherited = JSON.stringify({ assistantId: 41, rpcId: randomUUID(), switchedAt: 1, accountId: randomUUID(), sessionId: randomUUID(), launchedAt: 2 })
  // Each early return of the selection read: helper accounts turned off, and no registry on this computer.
  for (const off of [{ HOAI_HELPER_ACCOUNTS: 'false' }, {}]) {
    const launches: any[] = []
    const exit = await superviseClaude([], {
      platform: 'darwin',
      home,
      cwd,
      scriptDir: join(home, 'bin'),
      env: { BGOS_ASSISTANT_ID: '41', HOAI_HELPER_ACCOUNT_RESTART: inherited, ...off },
      hasExpect: false,
      probeIdentityFlag: () => null,
      pidAlive: () => false,
      pidProcess: () => null,
      listProcesses: () => [],
      fetchImpl: async () => {
        throw new Error('no network in this fixture')
      },
      print: () => {},
      writeErr: () => {},
      spawnImpl: (_name: string, _args: string[], opts: any) => {
        launches.push(opts.env)
        const fake = new EventEmitter()
        setImmediate(() => fake.emit('exit', 0, null))
        return fake
      },
    })
    assert.equal(exit, 0)
    assert.equal(launches.length, 1)
    assert.equal(launches[0].HOAI_HELPER_ACCOUNT_RESTART, undefined, JSON.stringify(off))
  }
})

test('the desktop status command runs only in the registered login with ambient auth removed', { skip: process.platform === 'win32' }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'account-cli-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const bin = join(home, '.local', 'bin')
  mkdirSync(bin, { recursive: true })
  const id = randomUUID()
  const profile = join(home, '.bgos-agent', 'helper-accounts', id)
  writeFileSync(join(bin, 'claude'), [
    '#!' + process.execPath,
    'const args = process.argv.slice(2).join(" ")',
    'if (args === "--version") console.log("2.1.317 (Claude Code)")',
    'else if (args === "auth status --json") console.log(JSON.stringify({',
    '  loggedIn: process.env.CLAUDE_CONFIG_DIR === ' + JSON.stringify(profile) + ' &&',
    '    !process.env.CLAUDE_CODE_OAUTH_TOKEN && !process.env.anthropic_api_key,',
    '  authMethod: "claude.ai", email: "discarded@fixture.invalid"',
    '}))',
    'else process.exit(2)',
  ].join('\n'), { mode: 0o700 })
  const machineId = 'machine12345'
  const watcher = createAccountWatcher({
    home, now: Date.now, credentials: { machineId, pairingId: 9 }, fs: nodeFs(),
    env: { HOME: home, PATH: bin, CLAUDE_CODE_OAUTH_TOKEN: 'fixture', anthropic_api_key: 'fixture' },
  }, { uuid: () => id, list: () => [] })
  await watcher.run(randomUUID(), {
    op: 'helper_accounts', requestedBy: 'owner', ownerUserId: 'fixture', machineId, watcherPairingId: 9,
    targets: [], accountCommand: { action: 'add', label: 'Fixture' },
  })
  const snapshot = await watcher.snapshot()
  assert.deepEqual(snapshot.accounts, [{ id, label: 'Fixture', signedIn: true, signInRead: 'read', usage: null }])
  assert.ok(!JSON.stringify(snapshot).includes('discarded'))
})
