import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { main } from '../bin/hoai-core.mjs'
import { spoolPath } from '../bin/hoai-hook.mjs'
import { ensureHookEntries } from '../lib/claude-preseed.mjs'
import { floorKey, markFloorAttached } from '../lib/floor-state.mjs'
import { floorHookPresence } from '../lib/floor-hook-presence.ts'
import { startHookIntake } from '../lib/hook-intake.ts'
import { privateHookPresence } from '../lib/private-hook-presence.ts'
import { createPrivateTurnTracker, privateContextPath, privateMarkerPath, privateRepeatLine, publishPrivateContext } from '../lib/private-turn.mjs'
import { linkFolder } from './helpers/links.ts'
import { scratchDir } from './helpers/scratch-dirs.ts'

const repo = join(import.meta.dirname, '..')
const scripts = ['hoai-private-turn-hook.mjs', 'hoai-mission-turn-hook.mjs', 'hoai-hook.mjs']
type Hook = { type: string, command: string, args: string[], async: boolean, timeout: number }
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
function write(path: string, doc: unknown) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(doc))
}
function prompts(path: string): Hook[] {
  return (read(path).hooks?.UserPromptSubmit ?? []).flatMap((group: { hooks: Hook[] }) => group.hooks)
}

// The prompt entries shipped in 0.91.35 and 0.92.21 are identical. Give the two
// versions separate executable paths, as they have on a machine after an update.
function install() {
  const home = realpathSync(scratchDir('hook-once-'))
  const cwd = join(home, 'agent')
  const config = join(home, 'cli')
  const local = join(cwd, '.claude', 'settings.local.json')
  const user = join(config, 'settings.json')
  const project = join(cwd, '.claude', 'settings.json')
  const cache = join(config, 'plugins', 'cache', 'hoai', 'hoai')
  const old = join(cache, '0.91.35')
  const current = join(cache, '0.92.21')
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config }
  for (const root of [old, current]) {
    mkdirSync(join(root, 'bin'), { recursive: true })
    for (const script of [...scripts, 'hoai-floor-hook.mjs']) copyFileSync(join(repo, 'bin', script), join(root, 'bin', script))
    linkFolder(join(repo, 'lib'), join(root, 'lib'))
    write(join(root, 'hooks', 'hooks.json'), read(join(repo, 'hooks', 'hooks.json')))
  }
  write(join(cwd, '.mcp.json'), { mcpServers: { bgos: { command: 'bun', args: [join(repo, 'server.ts')] } } })
  writeFileSync(join(cwd, '.bgos-agent-id'), '42\n')
  function marketplace(root: string, enabled = true) {
    write(user, { enabledPlugins: { 'hoai@hoai': enabled } })
    write(join(config, 'plugins', 'installed_plugins.json'), {
      version: 2, plugins: { 'hoai@hoai': [{ scope: 'user', installPath: root, version: basename(root) }] },
    })
  }
  function register() {
    // The child the self-updater and watcher run from the new checkout before restart.
    const child = spawnSync(process.execPath, [join(repo, 'bin', 'hoai-register-hooks.mjs'), '--plugin-dir', repo, '--workdir', cwd], { env, encoding: 'utf8' })
    assert.equal(child.status, 0, child.stderr)
    assert.match(child.stdout, /^(registered|already) /)
    return child.stdout
  }
  function marketPrompts() {
    return prompts(join(current, 'hooks', 'hooks.json')).map(h => ({
      ...h, args: h.args.map(arg => arg.replace('${CLAUDE_PLUGIN_ROOT}', current)),
    }))
  }
  ensureHookEntries({ settingsPath: local, forwarderPath: join(old, 'bin', 'hoai-hook.mjs'), configDir: config })
  return { home, cwd, config, env, old, current, local, user, project, register, marketplace, marketPrompts }
}

test('update with an enabled marketplace plugin and a clone registers each prompt handler once', () => {
  const f = install()
  f.register() // Install the durable clone before enabling the plugin.
  f.marketplace(f.old)
  f.marketplace(f.current)
  f.register()
  const all = [...f.marketPrompts(), ...prompts(f.local)]
  assert.deepEqual(all.map(h => basename(h.args[0])), scripts)
  assert.match(f.register(), /^already /)
  const boot = {
    installMethod: 'clone' as const, pluginRoot: repo, folders: [f.cwd], configDir: f.config,
    env: {}, readFile: (p: string) => readFileSync(p, 'utf8'), exists: existsSync, join,
  }
  assert.equal(privateHookPresence(boot).where, join(f.current, 'hooks', 'hooks.json'))
  assert.equal(floorHookPresence(boot).where, join(f.current, 'hooks', 'hooks.json'))
  // An enabled plugin with a missing script cannot replace the clone's boundary.
  unlinkSync(join(f.current, 'bin', scripts[0]))
  f.register()
  assert.deepEqual(prompts(f.local).map(h => h.args[0]), [join(repo, 'bin', scripts[0])])
  assert.equal(privateHookPresence(boot).where, f.local)
  // A disabled plugin and a second cache folder are not hook sources.
  f.marketplace(f.current, false)
  f.register()
  assert.deepEqual(prompts(f.local).map(h => h.args[0]), scripts.map(s => join(repo, 'bin', s)))
})

test('another project and locally disabled plugins cannot displace the workspace hooks', () => {
  const f = install()
  f.marketplace(f.current)
  write(join(f.config, 'plugins', 'installed_plugins.json'), {
    version: 2, plugins: { 'hoai@hoai': [{ scope: 'project', installPath: f.current, projectPath: join(f.home, 'other') }] },
  })
  f.register()
  assert.equal(prompts(f.local).length, 3)
  f.marketplace(f.current)
  write(f.local, { ...read(f.local), enabledPlugins: { 'hoai@hoai': false } })
  assert.match(f.register(), /^already /)
  assert.equal(prompts(f.local).length, 3)
})

test('the updater repairs a complete current block with old and identical entries beside it', () => {
  const f = install()
  const old = read(f.local)
  f.register()
  const current = read(f.local)
  const combined = structuredClone(current)
  for (const [name, groups] of Object.entries(old.hooks)) {
    combined.hooks[name].push(...(groups as unknown[]), ...current.hooks[name])
  }
  combined.hooks.UserPromptSubmit.push({ hooks: [
    { ...prompts(f.local)[0], command: 'C:\\runtime\\node.exe', args: ['C:\\old\\bin\\hoai-private-turn-hook.mjs'], timeout: 3 },
  ] })
  write(f.local, combined)
  f.register()
  assert.deepEqual(read(f.local), current)
  assert.match(f.register(), /^already /)
})

test('a competing writer restoring just one duplicate fails verification', () => {
  let saved = ''
  const settingsPath = '/agent/.claude/settings.local.json'
  const fs = {
    readFile: (path: string) => path === settingsPath ? saved : null,
    writeFile: (_path: string, text: string) => {
      const doc = JSON.parse(text)
      const groups = doc.hooks.UserPromptSubmit
      groups[0].hooks.push(groups[0].hooks[0])
      saved = JSON.stringify(doc)
    },
  }
  assert.equal(ensureHookEntries({ settingsPath, forwarderPath: '/clone/bin/hoai-hook.mjs', fs }).reason, 'not_persisted')
})

test('a moved checkout leaves commands mentioning hook names and mixed matcher siblings untouched', () => {
  const f = install()
  const settings = read(f.local)
  const mine = [
    { ...prompts(f.local)[2], statusMessage: 'My hook' },
    { type: 'command', command: 'echo hoai-private-turn-hook.mjs' },
    { type: 'command', command: 'cat', args: [join(f.old, 'bin', 'hoai-hook.mjs')] },
    { type: 'command', command: 'node', args: ['/me/my-hoai-hook.mjs'] },
    { type: 'command', command: 'node', args: ['/me/bin/hoai-hook.mjs.backup'] },
    { type: 'command', command: 'node', args: ['/me/check.js', 'hoai-mission-turn-hook.mjs'] },
  ]
  settings.hooks.UserPromptSubmit[0].hooks.push(...mine)
  const custom = { matcher: 'resume', hooks: [prompts(f.local)[2]] }
  settings.hooks.SessionStart.unshift(custom, { matcher: 'startup', hooks: [] })
  settings.permissions = { allow: ['Read'] }
  write(f.local, settings)
  f.register()
  const after = read(f.local)
  assert.deepEqual(after.hooks.UserPromptSubmit[0], { hooks: mine })
  assert.deepEqual(after.hooks.SessionStart.slice(0, 2), [custom, { matcher: 'startup', hooks: [] }])
  assert.deepEqual(after.permissions, settings.permissions)
  assert.equal(prompts(f.local).filter(h => h.command === 'node' && h.args?.[0] === join(f.old, 'bin', 'hoai-hook.mjs')).length, 1)
  assert.ok(!prompts(f.local).some(h => h.args?.[0] === join(repo, 'bin', 'hoai-hook.mjs')))
  assert.match(f.register(), /^already /)
})

test('the bootstrap scripts retire old workspace entries when switching to marketplace', () => {
  for (const script of ['hoai-bootstrap.sh', 'hoai-bootstrap.ps1']) {
    const f = install()
    f.marketplace(f.current)
    const source = readFileSync(join(repo, 'bin', script), 'utf8').replace(/\r\n/g, '\n')
    const start = source.indexOf('const { pathToFileURL }', source.indexOf('HOAI_FORWARDER'))
    const end = source.indexOf('\n', source.indexOf('.catch(', start))
    assert.ok(start > 0 && end > start)
    const run = spawnSync(process.execPath, ['-e', source.slice(start, end), script, 'marketplace'], {
      encoding: 'utf8', env: {
        ...f.env, HOAI_HOOK_MODE: 'marketplace', HOAI_PRESEED: join(repo, 'lib', 'claude-preseed.mjs'),
        HOAI_SETTINGS: f.local, HOAI_FORWARDER: join(f.current, 'bin', 'hoai-hook.mjs'),
      },
    })
    assert.equal(run.status, 0, run.stderr)
    assert.equal(prompts(f.local).length, 0, script)
  }
})

test('inherited user and project commands cover only their own events and never get edited', () => {
  const f = install()
  const [boundary, , forwarder] = read(f.local).hooks.UserPromptSubmit
  const user = { hooks: { UserPromptSubmit: [forwarder] } }
  const project = { hooks: { UserPromptSubmit: [boundary] } }
  write(f.user, user)
  write(f.project, project)
  f.register()
  assert.deepEqual(prompts(f.local).map(h => basename(h.args[0])), ['hoai-mission-turn-hook.mjs'])
  assert.equal(read(f.local).hooks.Stop.length, 3)
  assert.equal(readFileSync(f.user, 'utf8'), JSON.stringify(user))
  assert.equal(readFileSync(f.project, 'utf8'), JSON.stringify(project))
  assert.match(f.register(), /^already /)
})

test('an inherited shell command can supply the forwarder, a missing or async boundary cannot', () => {
  const f = install()
  const [boundary, , forwarder] = prompts(f.local)
  const user = { hooks: { UserPromptSubmit: [{ hooks: [
    { type: 'command', command: `node "${forwarder.args[0]}"` },
    { ...boundary, async: true },
    { ...boundary, args: [join(f.home, 'missing', 'bin', scripts[0])] },
  ] }] } }
  write(f.user, user)
  f.register()
  assert.deepEqual(prompts(f.local).map(h => basename(h.args[0])), scripts.slice(0, 2))
  assert.equal(readFileSync(f.user, 'utf8'), JSON.stringify(user))
  assert.match(f.register(), /^already /)
})

test('a marketplace launch removes the settings copy left by an earlier install before spawning the CLI', async () => {
  const f = install()
  f.marketplace(f.current)
  unlinkSync(join(f.cwd, '.mcp.json'))
  const seen: Hook[][] = []
  const code = await main([], {
    home: f.home, env: f.env, cwd: f.cwd, scriptDir: join(f.current, 'bin'), platform: 'linux',
    listProcesses: () => [],
    spawnImpl: (() => {
      seen.push([...f.marketPrompts(), ...prompts(f.local)])
      const child = new EventEmitter()
      setImmediate(() => child.emit('exit', 0, null))
      return child
    }) as never,
  })
  assert.equal(code, 0)
  assert.deepEqual(seen.map(list => list.map(h => basename(h.args[0]))), [scripts])
})

test('keep-alive rechecks the active hook sources before the second child starts', async () => {
  const f = install()
  const signals = new EventEmitter()
  const seen: number[] = []
  await main(['--keep-alive'], {
    home: f.home, env: f.env, cwd: f.cwd, scriptDir: join(repo, 'bin'), platform: 'linux',
    listProcesses: () => [], sleep: async () => {}, signals,
    spawnImpl: (() => {
      seen.push(prompts(f.local).length)
      const child = new EventEmitter()
      setImmediate(() => {
        if (seen.length === 1) f.marketplace(f.current)
        else signals.emit('SIGTERM')
        child.emit('exit', 0, null)
      })
      return child
    }) as never,
  })
  assert.deepEqual(seen, [3, 0])
})

// Feed every registered command the same submission on stdin in parallel.
// Only a delivered message has the token needed to exercise the repeat warning.
for (const source of ['typed', 'delivered']) test(`one ${source} submission after update reaches the real intake once with no repeat`, async t => {
  const f = install()
  f.register() // Install the durable clone before enabling the plugin.
  f.marketplace(f.old)
  f.marketplace(f.current)
  f.register()
  const root = join(f.home, 'state')
  const env = { ...f.env, BGOS_PLUGIN_STATE_DIR: root, CLAUDE_PROJECT_DIR: f.cwd }
  const session = randomUUID()
  const transcript = join(f.cwd, session + '.jsonl')
  writeFileSync(transcript, '')
  markFloorAttached({ root, folders: [f.cwd], projectDir: f.cwd })
  const markerPaths = [privateMarkerPath(root, floorKey(f.cwd))]
  const repeats: string[] = []
  const tracker = createPrivateTurnTracker({
    ownerUserId: 'owner', markerPaths, onRepeat: repeat => repeats.push(privateRepeatLine(repeat)),
  })
  const prompt = source === 'typed' ? 'List my tasks' : tracker.deliver({ content: 'List my tasks', actingUserId: 'owner', chatId: '10' })
  const payload = { session_id: session, prompt_id: randomUUID(), cwd: f.cwd, transcript_path: transcript, hook_event_name: 'UserPromptSubmit', prompt }
  const begins: string[] = []
  const intake = startHookIntake({
    stateRoot: root, projectDir: f.cwd, isArmed: () => true, provenTranscript: () => transcript,
    onEvent: (event, line) => begins.push(tracker.beginHook(event, line.startedAt)),
  })
  const pump = () => {
    intake.pump()
    const turn = tracker.current({ markerPaths })
    if (turn) publishPrivateContext({ path: privateContextPath(root, '42'), secret: 'fixture', assistantId: '42', ownerUserId: 'owner', claudePid: process.pid, turn })
  }
  const timer = setInterval(pump, 20)
  t.after(() => { clearInterval(timer); intake.stop() })
  const commands = [...f.marketPrompts(), ...prompts(f.local)]
  await Promise.all(commands.map(h => new Promise<void>((resolve, reject) => {
    const child = spawn(h.command, h.args, { env, cwd: f.cwd, timeout: h.timeout * 1000, windowsHide: true })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(new Error(h.args[0] + ' exited ' + code + ' ' + stderr)))
    child.stdin.end(JSON.stringify(payload))
  })))
  pump()
  const records = readFileSync(spoolPath(session, env), 'utf8').trim().split('\n')
  assert.deepEqual({ records: records.length, begins, repeats }, { records: 1, begins: [source === 'typed' ? 'no-token' : 'opened'], repeats: [] })
  const marker = read(markerPaths[0])
  assert.equal(marker.promptId, payload.prompt_id)
  if (source === 'delivered') {
    assert.equal(tracker.current({ markerPaths })?.actingUserId, 'owner')
    assert.equal(read(markerPaths[0] + '.ready').turnId, marker.turnId)
  }
})
