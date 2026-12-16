/**
 * lib/agent-restart.mjs: restart one agent through the strongest authority
 * it has (design 1.5 / 7.4): a live hoai supervisor -> the restart marker; a
 * per-agent service -> launchctl kickstart -k / systemctl --user restart; a
 * validated launch recipe -> relaunch hoai-core in the recipe cwd, HIDDEN: under a
 * pty (tmux, script) on posix, in a style 0 console started by wscript on win32,
 * never a visible terminal or console (board row d133ddb2); nothing -> named as
 * manual.
 * Every argv is pinned per platform and mechanism, and NO mechanism ever
 * passes --resume / --continue / --session-id or a session id (hoai-core
 * resumes the agent's OWN pinned session by itself; landmine 3).
 *
 * Run: npx tsx --test test/agent-restart.test.ts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  HIDDEN_LAUNCHER_FILE_NAME,
  RESTART_EXEC_TIMEOUT_MS,
  hiddenLauncherVbs,
  hoaiCorePath,
  recipeLaunchCommand,
  restartAgent,
  serviceRestartCommand,
  shellQuote,
  envForRecipe,
} from '../lib/agent-restart.mjs'
import { isOwnerRestartMarker } from '../bin/hoai-core.mjs'
import { memoryFs, type MemoryFs } from './helpers/memory-fs.ts'
import { fakeAgentTasks } from './helpers/fake-agent-tasks.ts'

const SESSION = '11111111-1111-4111-8111-111111111111'
const ROOT = '/home/kc/.claude/plugins/cache/hoai/hoai/0.38.3'
const WIN_ROOT = 'C:\\Users\\kc\\.claude\\plugins\\cache\\hoai\\hoai\\0.38.3'

function agentRow(overrides: Record<string, unknown> = {}) {
  return {
    assistantId: '912',
    cwd: '/home/kc/hoai-agents/ava',
    recipe: {
      schemaVersion: 1,
      assistantId: '912',
      cwd: '/home/kc/hoai-agents/ava',
      argv: ['--dangerously-skip-permissions', '--dangerously-load-development-channels', 'plugin:hoai@hoai'],
      installMethod: 'marketplace',
      pluginRoot: '/home/kc/.claude/plugins/cache/hoai/hoai/0.38.2',
      node: '/usr/local/bin/node',
      startedAt: '2026-08-25T00:00:00.000Z',
      launcher: 'hoai',
      pid: 4242,
    },
    supervisor: 'none',
    running: false,
    serviceFile: null,
    sessionId: SESSION,
    stateDir: '/home/kc/.bgos-agent/912',
    pluginStateDir: '/home/kc/.bgos-plugin-state/912',
    liveMarkerPath: '/home/kc/.bgos-plugin-state/912/channel-live.json',
    credentialsPath: '/home/kc/.bgos-agent/credentials-912.json',
    notes: [],
    ...overrides,
  }
}

/** Assert an argv carries no session identity (landmine 3). */
function assertNoSessionArgs(argv: readonly string[]) {
  const joined = argv.join(' ')
  for (const flag of ['--resume', '--continue', '--session-id']) {
    assert.equal(joined.includes(flag), false, `argv must not carry ${flag}: ${joined}`)
  }
  assert.equal(joined.includes(SESSION), false, `argv must not carry the session id: ${joined}`)
}

function recordingSpawn() {
  const spawns: Array<{ file: string; args: string[]; opts: any }> = []
  const spawnDetached = (file: string, args: readonly string[], opts: any) => {
    spawns.push({ file, args: [...args], opts })
    return { pid: 999 }
  }
  return { spawns, spawnDetached }
}

type ExecAnswer = { code: number | null; stdout: string; stderr: string; error: string | null; timedOut: boolean }

/** `readBack` answers the read-only probes a canonical service restart makes first (ownServiceReadBack); every other command gets `code`. */
function recordingExec(code = 0, stderr = '', readBack: ((file: string, args: readonly string[]) => ExecAnswer | null) | null = null) {
  const calls: Array<{ file: string; args: string[] }> = []
  const exec = async (file: string, args: readonly string[]) => {
    calls.push({ file, args: [...args] })
    return readBack?.(file, args) ?? { code, stdout: '', stderr, error: null, timedOut: false }
  }
  return { calls, exec }
}

/**
 * What a real host answers when a canonical agent service is read back before its restart
 * (lib/agent-service.mjs readBackAgentService, board row d6198bb6): THIS HOME's (/home/kc, the
 * rows' state dir) own registration of agent 912 under the name asked for. darwin: the
 * `launchctl print gui/<uid>/<label>` shape test/helpers/fake-service-host.ts prints (its plist
 * path, HOME and run.sh name the HOME); linux: `systemctl --user show` (its fragment under
 * ~/.config/systemd/user and its HOME). Anything else: null (the command's own answer).
 */
function ownServiceReadBack(file: string, args: readonly string[]): ExecAnswer | null {
  const ok = (stdout: string): ExecAnswer => ({ code: 0, stdout, stderr: '', error: null, timedOut: false })
  if (file === 'launchctl' && args[0] === 'print') {
    const target = String(args[1])
    const label = target.slice(target.lastIndexOf('/') + 1)
    return ok(
      [
        `${target} = {`,
        '\tactive count = 1',
        `\tpath = /home/kc/Library/LaunchAgents/${label}.plist`,
        '\ttype = LaunchAgent',
        '\tstate = running',
        '',
        '\tprogram = /bin/bash',
        '\targuments = {',
        '\t\t/bin/bash',
        '\t\t/home/kc/.bgos-agent/912/run.sh',
        '\t}',
        '',
        '\tworking directory = /home/kc/hoai-agents/ava',
        '',
        '\tenvironment = {',
        '\t\tHOME => /home/kc',
        `\t\tXPC_SERVICE_NAME => ${label}`,
        '\t}',
        '}',
        '',
      ].join('\n'),
    )
  }
  if (file === 'systemctl' && args[0] === '--user' && args[1] === 'show') {
    const unit = String(args.at(-1))
    return ok(['LoadState=loaded', 'ActiveState=active', `FragmentPath=/home/kc/.config/systemd/user/${unit}.service`, 'WorkingDirectory=/home/kc/hoai-agents/ava', 'Environment=HOME=/home/kc', ''].join('\n'))
  }
  return null
}

/**
 * The unit file bin/bgos-agent writes (install_systemd) for agent 912 installed from /home/kc, at
 * the FragmentPath ownServiceReadBack names for `unit`: the read-back reads the HOME and run.sh from
 * this file (readProbe, agentServiceRecord), as on a real host, not from the Environment= property.
 */
function ownUnitFile(unit: string): Record<string, string> {
  return {
    [`/home/kc/.config/systemd/user/${unit}.service`]: [
      '[Unit]',
      'Description=BGOS Claude Code agent 912',
      'StartLimitIntervalSec=0',
      '',
      '[Service]',
      'Type=simple',
      'WorkingDirectory=/home/kc/hoai-agents/ava',
      'ExecStart=/bin/bash "/home/kc/.bgos-agent/912/run.sh"',
      'Restart=always',
      'RestartSec=10',
      'Environment=PATH=/usr/local/bin:/usr/bin:/bin',
      'Environment=HOME=/home/kc',
      'Environment=TERM=xterm-256color',
      'Environment=USER=kc',
      'Environment=LOGNAME=kc',
      'Environment=CLAUDE_CODE_ENABLE_TODO_TOOLS=1',
      'StandardOutput=journal',
      'StandardError=journal',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n'),
  }
}

/** A memoryFs that also records every path read, so a test can prove the read-back read the unit file the manager loaded. */
function readRecordingFs(files: Record<string, string> = {}): MemoryFs & { reads: string[] } {
  const fs = memoryFs(files)
  const reads: string[] = []
  const readFile = fs.readFile
  fs.readFile = (path: string) => {
    reads.push(path)
    return readFile(path)
  }
  return Object.assign(fs, { reads })
}

/** The read-back a canonical service restart makes first, then the restart itself, by full argv (uid 501). */
function readBackThenRestart(platform: string, handle: string): Array<{ file: string; args: string[] }> {
  return platform === 'darwin'
    ? [{ file: 'launchctl', args: ['print', `gui/501/${handle}`] }, { file: 'launchctl', args: ['kickstart', '-k', `gui/501/${handle}`] }]
    : [{ file: 'systemctl', args: ['--user', 'show', '--property=LoadState,ActiveState,FragmentPath,WorkingDirectory,Environment', handle] }, { file: 'systemctl', args: ['--user', 'restart', handle] }]
}

const BASE_DEPS = {
  pluginRoot: ROOT,
  nodePath: '/usr/local/bin/node',
  env: {},
  now: () => 1_700_000_000_000,
  uid: 501,
}

// -- pure builders --------------------------------------------------------------------

test('hoaiCorePath + shellQuote', () => {
  assert.equal(hoaiCorePath(ROOT), `${ROOT}/bin/hoai-core.mjs`)
  assert.equal(hoaiCorePath(WIN_ROOT), `${WIN_ROOT}\\bin\\hoai-core.mjs`)
  assert.equal(shellQuote('/usr/local/bin/node'), "'/usr/local/bin/node'")
  assert.equal(shellQuote("/Users/o'brien/node"), "'/Users/o'\\''brien/node'")
})

test('serviceRestartCommand: immediate kickstart -k (darwin) / systemctl --user restart (linux); none on win32 or without a uid', () => {
  assert.deepEqual(serviceRestartCommand({ platform: 'darwin', assistantId: '912', uid: 501 }), {
    file: 'launchctl',
    args: ['kickstart', '-k', 'gui/501/ai.bgos.agent.912'],
  })
  assert.deepEqual(serviceRestartCommand({ platform: 'linux', assistantId: '912', uid: null }), {
    file: 'systemctl',
    args: ['--user', 'restart', 'bgos-agent-912'],
  })
  assert.equal(serviceRestartCommand({ platform: 'darwin', assistantId: '912', uid: null }), null)
  assert.equal(serviceRestartCommand({ platform: 'win32', assistantId: '912', uid: null }), null)
  assert.equal(serviceRestartCommand({ platform: 'linux', assistantId: 'x; rm', uid: null }), null)
})

test('recipeLaunchCommand posix: tmux when available (detached session named hoai-<id>, -c cwd, one shell-quoted command)', () => {
  const cmd = recipeLaunchCommand({ platform: 'linux', assistantId: '912', cwd: '/home/kc/hoai-agents/ava', nodePath: '/usr/local/bin/node', pluginRoot: ROOT, hasTmux: true, hasScript: true })
  assert.deepEqual(cmd, {
    how: 'recipe-tmux',
    file: 'tmux',
    args: ['new-session', '-d', '-s', 'hoai-912', '-c', '/home/kc/hoai-agents/ava', `'/usr/local/bin/node' '${ROOT}/bin/hoai-core.mjs'`],
    spawnOpts: { cwd: '/home/kc/hoai-agents/ava', windowsHide: true },
  })
  assertNoSessionArgs(cmd!.args)
})

test('recipeLaunchCommand darwin: script -q /dev/null node core when no tmux', () => {
  const cmd = recipeLaunchCommand({ platform: 'darwin', assistantId: '912', cwd: '/Users/kc/ava', nodePath: '/opt/homebrew/bin/node', pluginRoot: ROOT, hasTmux: false, hasScript: true })
  assert.deepEqual(cmd, {
    how: 'recipe-script',
    file: 'script',
    args: ['-q', '/dev/null', '/opt/homebrew/bin/node', `${ROOT}/bin/hoai-core.mjs`],
    spawnOpts: { cwd: '/Users/kc/ava', windowsHide: true },
  })
})

test('recipeLaunchCommand linux: script -qc "<node> <core>" /dev/null when no tmux', () => {
  const cmd = recipeLaunchCommand({ platform: 'linux', assistantId: '912', cwd: '/home/kc/ava', nodePath: '/usr/bin/node', pluginRoot: ROOT, hasTmux: false, hasScript: true })
  assert.deepEqual(cmd, {
    how: 'recipe-script',
    file: 'script',
    args: ['-qc', `'/usr/bin/node' '${ROOT}/bin/hoai-core.mjs'`, '/dev/null'],
    spawnOpts: { cwd: '/home/kc/ava', windowsHide: true },
  })
})

test('recipeLaunchCommand posix: no tmux and no script is null, never a visible Terminal or terminal emulator (every agent starts hidden)', () => {
  for (const platform of ['darwin', 'linux']) {
    assert.equal(
      recipeLaunchCommand({ platform, assistantId: '912', cwd: '/home/kc/ava', nodePath: '/usr/bin/node', pluginRoot: ROOT, hasTmux: false, hasScript: false, hasCommand: () => true } as any),
      null,
      platform,
    )
  }
})

const WIN_STATE = 'C:\\Users\\kc\\.bgos-agent\\912'

test('recipeLaunchCommand win32: wscript //B <statedir>\\launch-hidden.vbs starts node <core> once in a HIDDEN console (style 0, no wait), unattended as this agent; never cmd /k', () => {
  const cmd = recipeLaunchCommand({
    platform: 'win32',
    assistantId: '912',
    cwd: 'C:\\Users\\kc\\hoai-agents\\ava',
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    pluginRoot: WIN_ROOT,
    stateDir: WIN_STATE,
  } as any)
  const launcher = `${WIN_STATE}\\${HIDDEN_LAUNCHER_FILE_NAME}`
  assert.equal(HIDDEN_LAUNCHER_FILE_NAME, 'launch-hidden.vbs')
  assert.deepEqual(cmd, {
    how: 'recipe-hidden',
    file: 'wscript.exe',
    args: ['//B', launcher],
    spawnOpts: { cwd: 'C:\\Users\\kc\\hoai-agents\\ava', windowsHide: true },
    files: [
      {
        path: launcher,
        content: hiddenLauncherVbs({ assistantId: '912', cwd: 'C:\\Users\\kc\\hoai-agents\\ava', nodePath: 'C:\\Program Files\\nodejs\\node.exe', corePath: `${WIN_ROOT}\\bin\\hoai-core.mjs` }),
      },
    ],
  })
  assertNoSessionArgs(cmd!.args)
  // The one launch file, exact: window style 0 (hidden), and nothing waits on it.
  assert.equal(
    cmd!.files![0]!.content,
    [
      "' HOAI agent 912: start this agent's hoai launcher once, in a hidden console (no window).",
      "' Generated by lib/agent-restart.mjs for an agent with no supervisor; wscript runs it with //B and nothing waits on it.",
      'Set shell = CreateObject("WScript.Shell")',
      "' Unattended, and for this agent only (bin/hoai-core.mjs SUPERVISED_ENV): nobody can answer a prompt in a hidden console.",
      'Set env = shell.Environment("PROCESS")',
      'env("HOAI_SUPERVISED") = "1"',
      'env("HOAI_SUPERVISED_ASSISTANT_ID") = "912"',
      'shell.CurrentDirectory = "C:\\Users\\kc\\hoai-agents\\ava"',
      `shell.Run """C:\\Program Files\\nodejs\\node.exe"" ""${WIN_ROOT}\\bin\\hoai-core.mjs""", 0, False`,
      '',
    ].join('\r\n'),
  )
  for (const visible of ['cmd', '/k', 'start']) assert.equal(cmd!.args.includes(visible), false, `no ${visible}`)
  // A double quote cannot be embedded in the launch line; a percent sign in it would be expanded by WshShell.Run.
  for (const bad of [{ cwd: 'C:\\x"y' }, { nodePath: 'C:\\x"y\\node.exe' }, { nodePath: 'C:\\%TEMP%\\node.exe' }, { pluginRoot: 'C:\\a%b' }]) {
    assert.equal(
      recipeLaunchCommand({ platform: 'win32', assistantId: '912', cwd: 'C:\\Users\\kc\\ava', nodePath: 'node', pluginRoot: WIN_ROOT, stateDir: WIN_STATE, ...bad } as any),
      null,
      JSON.stringify(bad),
    )
  }
  // No state dir to hold the launch file: no launch.
  assert.equal(recipeLaunchCommand({ platform: 'win32', assistantId: '912', cwd: 'C:\\Users\\kc\\ava', nodePath: 'node', pluginRoot: WIN_ROOT } as any), null)
})

test('hiddenLauncherVbs: a non-ASCII folder or plugin root is written as pure ASCII (WSH reads a .vbs as ANSI)', () => {
  const vbs = hiddenLauncherVbs({ assistantId: '912', cwd: 'C:\\Users\\Jos\u00e9\\\u0648\u0643\u064a\u0644', nodePath: 'C:\\Program Files\\nodejs\\node.exe', corePath: 'C:\\Users\\Jos\u00e9\\root\\bin\\hoai-core.mjs' })
  assert.deepEqual([...vbs].filter((ch) => ch.charCodeAt(0) > 0x7e), [])
  assert.match(vbs, /ChrW\(233\)/)
})

// -- restartAgent --------------------------------------------------------------------

test('restartAgent: launcher-live writes the restart marker ({}) and nothing else', async () => {
  const fs = memoryFs()
  const { spawns, spawnDetached } = recordingSpawn()
  const { calls, exec } = recordingExec()
  const result = await restartAgent(agentRow({ supervisor: 'launcher-live', running: true }), { ...BASE_DEPS, platform: 'linux', fs, exec, spawnDetached })
  assert.deepEqual(result, { ok: true, how: 'marker', message: 'restart marker written; the live hoai launcher relaunches the agent as itself', detail: { path: '/home/kc/.bgos-agent/912/restart-requested.json' } })
  assert.equal(fs.files.get('/home/kc/.bgos-agent/912/restart-requested.json'), '{}')
  assert.equal(spawns.length, 0)
  assert.equal(calls.length, 0)
})

test("restartAgent: the owner's Restart writes a marker that says so, whole at once, and the launcher reads it as the owner's", async () => {
  const fs = memoryFs()
  const path = '/home/kc/.bgos-agent/912/restart-requested.json'
  // The launcher polls this path: it must never see a half written marker, which reads as a self update.
  const written: string[] = []
  const write = fs.writeFile
  fs.writeFile = (p, text, opts) => {
    written.push(p)
    write(p, text, opts)
  }
  const now = () => Date.parse('2026-12-15T19:48:00.000Z')
  const result = await restartAgent(agentRow({ supervisor: 'launcher-live', running: true }), { ...BASE_DEPS, platform: 'linux', fs, now, exec: recordingExec().exec, spawnDetached: recordingSpawn().spawnDetached, requestedBy: 'owner' })
  assert.equal(result.ok, true)
  assert.equal(result.how, 'marker')
  assert.equal(isOwnerRestartMarker(fs.files.get(path)), true)
  assert.equal(written.includes(path), false, 'written beside it, then renamed onto it')
  assert.deepEqual([...fs.files.keys()].filter((p) => p.includes('restart-requested')), [path], 'nothing left beside it')
})

test('restartAgent: a marker write failure is reported, not thrown', async () => {
  const fs = memoryFs()
  fs.writeFile = () => {
    throw new Error('EROFS')
  }
  const result = await restartAgent(agentRow({ supervisor: 'launcher-live' }), { ...BASE_DEPS, platform: 'linux', fs, exec: recordingExec().exec, spawnDetached: recordingSpawn().spawnDetached })
  assert.equal(result.ok, false)
  assert.equal(result.how, 'marker')
  assert.match(result.message, /EROFS/)
})

test('restartAgent: service on darwin runs launchctl kickstart -k; on linux systemctl --user restart; a non-zero rc is a named failure', async () => {
  const { calls, exec } = recordingExec()
  const mac = await restartAgent(agentRow({ supervisor: 'service', serviceFile: '/x.plist' }), { ...BASE_DEPS, platform: 'darwin', fs: memoryFs(), exec, spawnDetached: recordingSpawn().spawnDetached })
  assert.deepEqual(calls, [{ file: 'launchctl', args: ['kickstart', '-k', 'gui/501/ai.bgos.agent.912'] }])
  assert.equal(mac.ok, true)
  assert.equal(mac.how, 'service')
  const linux = recordingExec()
  await restartAgent(agentRow({ supervisor: 'service', serviceFile: '/x.service' }), { ...BASE_DEPS, platform: 'linux', fs: memoryFs(), exec: linux.exec, spawnDetached: recordingSpawn().spawnDetached })
  assert.deepEqual(linux.calls, [{ file: 'systemctl', args: ['--user', 'restart', 'bgos-agent-912'] }])
  const failing = recordingExec(5, 'Failed to restart bgos-agent-912.service: Unit not found.')
  const bad = await restartAgent(agentRow({ supervisor: 'service', serviceFile: '/x.service' }), { ...BASE_DEPS, platform: 'linux', fs: memoryFs(), exec: failing.exec, spawnDetached: recordingSpawn().spawnDetached })
  assert.equal(bad.ok, false)
  assert.equal(bad.how, 'service')
  assert.equal(bad.message, 'systemctl --user restart bgos-agent-912 failed (rc 5): Failed to restart bgos-agent-912.service: Unit not found.')
})

test('restartAgent: service on darwin without a uid falls through to the recipe (never a blind service call)', async () => {
  const { spawns, spawnDetached } = recordingSpawn()
  const { calls, exec } = recordingExec()
  const result = await restartAgent(agentRow({ supervisor: 'service', serviceFile: '/x.plist' }), { ...BASE_DEPS, platform: 'darwin', uid: null, fs: memoryFs(), exec, spawnDetached, hasTmux: true })
  assert.equal(calls.length, 0)
  assert.equal(result.how, 'recipe-tmux')
  assert.equal(spawns.length, 1)
})

test('restartAgent: recipe-only on linux launches node <CURRENT pluginRoot>/bin/hoai-core.mjs in the recipe cwd under tmux (never the stale recipe root)', async () => {
  const { spawns, spawnDetached } = recordingSpawn()
  const result = await restartAgent(agentRow(), { ...BASE_DEPS, platform: 'linux', fs: memoryFs(), exec: recordingExec().exec, spawnDetached, hasTmux: true, hasScript: true })
  assert.equal(result.ok, true)
  assert.equal(result.how, 'recipe-tmux')
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0]!.file, 'tmux')
  assert.deepEqual(spawns[0]!.args, ['new-session', '-d', '-s', 'hoai-912', '-c', '/home/kc/hoai-agents/ava', `'/usr/local/bin/node' '${ROOT}/bin/hoai-core.mjs'`])
  assert.equal(spawns[0]!.opts.cwd, '/home/kc/hoai-agents/ava')
  assert.equal(spawns[0]!.args.join(' ').includes('0.38.2'), false, 'the recipe plugin root (old version) must not be used')
  assertNoSessionArgs(spawns[0]!.args)
})

test('restartAgent: recipe-only on win32 writes the hidden launcher into the agent state dir and starts it with wscript //B, hidden; no console window, no cmd.exe', async () => {
  const { spawns, spawnDetached } = recordingSpawn()
  const fs = memoryFs()
  const agent = agentRow({
    cwd: 'C:\\Users\\kc\\hoai-agents\\ava',
    recipe: { ...agentRow().recipe, cwd: 'C:\\Users\\kc\\hoai-agents\\ava', pluginRoot: WIN_ROOT, node: 'C:\\Program Files\\nodejs\\node.exe' },
    stateDir: WIN_STATE,
  })
  const deps = { ...BASE_DEPS, platform: 'win32', pluginRoot: WIN_ROOT, nodePath: 'C:\\Program Files\\nodejs\\node.exe', exec: recordingExec().exec }
  const result = await restartAgent(agent, { ...deps, fs, spawnDetached })
  assert.equal(result.ok, true, result.message)
  assert.equal(result.how, 'recipe-hidden')
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0]!.file, 'wscript.exe')
  assert.deepEqual(spawns[0]!.args, ['//B', `${WIN_STATE}\\launch-hidden.vbs`])
  assert.deepEqual(spawns[0]!.opts, { cwd: 'C:\\Users\\kc\\hoai-agents\\ava', windowsHide: true, env: {} })
  const vbs = fs.files.get(`${WIN_STATE}\\launch-hidden.vbs`)!
  const code = vbs.split('\r\n').filter((l) => !l.startsWith("'"))
  assert.equal(code.at(-2), `shell.Run """C:\\Program Files\\nodejs\\node.exe"" ""${WIN_ROOT}\\bin\\hoai-core.mjs""", 0, False`, 'style 0, no wait')
  assertNoSessionArgs(spawns[0]!.args)
  // The launcher could not be written: a named failure, nothing started.
  const ro = memoryFs()
  ro.writeFile = () => {
    throw new Error('EACCES')
  }
  const blocked = recordingSpawn()
  const failed = await restartAgent(agent, { ...deps, fs: ro, spawnDetached: blocked.spawnDetached })
  assert.equal(failed.ok, false)
  assert.equal(failed.how, 'recipe-hidden')
  assert.match(failed.message, /EACCES/)
  assert.equal(blocked.spawns.length, 0)
})

test('restartAgent: recipe-only falls back to the recipe node/pluginRoot when deps carry none', async () => {
  const { spawns, spawnDetached } = recordingSpawn()
  const result = await restartAgent(agentRow(), { platform: 'darwin', env: {}, now: Date.now, uid: 501, fs: memoryFs(), exec: recordingExec().exec, spawnDetached, hasTmux: false, hasScript: true })
  assert.equal(result.how, 'recipe-script')
  assert.deepEqual(spawns[0]!.args, ['-q', '/dev/null', '/usr/local/bin/node', '/home/kc/.claude/plugins/cache/hoai/hoai/0.38.2/bin/hoai-core.mjs'])
})

test('restartAgent: a spawn failure is a named failure; no pty or terminal is a named failure', async () => {
  const boom = () => {
    throw new Error('spawn tmux ENOENT')
  }
  const failed = await restartAgent(agentRow(), { ...BASE_DEPS, platform: 'linux', fs: memoryFs(), exec: recordingExec().exec, spawnDetached: boom, hasTmux: true })
  assert.equal(failed.ok, false)
  assert.equal(failed.how, 'recipe-tmux')
  assert.match(failed.message, /spawn tmux ENOENT/)
  const nothing = await restartAgent(agentRow(), { ...BASE_DEPS, platform: 'linux', fs: memoryFs(), exec: recordingExec().exec, spawnDetached: recordingSpawn().spawnDetached, hasTmux: false, hasScript: false, hasCommand: () => false })
  assert.deepEqual(nothing, { ok: false, how: 'none', message: 'no_pty_available: install tmux (preferred) or script, or start the agent by hand: cd /home/kc/hoai-agents/ava && hoai' })
})

type Pane = { pid: number; dead?: boolean; command: string }
type TmuxSession = { id: string; name: string; path: string; panes: Pane[] }

/** A tmux that holds these sessions: `new-session` answers as tmux does, a name in use is refused (exit 1). */
function fakeTmux(sessions: TmuxSession[], over: { missing?: boolean; broken?: boolean } = {}) {
  const calls: string[] = []
  const spawns: Array<{ file: string; args: string[] }> = []
  const answer = (code: number, stdout = '') => ({ code, stdout, stderr: '', error: null, timedOut: false })
  const lines = (rows: string[]) => answer(0, `${rows.join('\n')}\n`)
  const exec = async (file: string, argv: readonly string[]) => {
    const args = argv.filter((a) => a !== '-u')
    calls.push(`${file} ${args[0]}`)
    const target = args[args.indexOf('-t') + 1]
    const at = sessions.findIndex((s) => s.id === target)
    if (args[0] === 'list-sessions') return sessions.length ? lines(sessions.map((s) => `${s.id}:${s.name}:${s.path}`)) : answer(1)
    if (args[0] === 'list-panes') return at < 0 ? answer(1) : lines(sessions[at]!.panes.map((p) => `${p.dead ? '' : p.pid}:${p.dead ? 1 : 0}:"${p.command}"`))
    if (args[0] === 'kill-session') return at < 0 ? answer(1) : (sessions.splice(at, 1), answer(0))
    if (args[0] === 'rename-session') return at < 0 ? answer(1) : ((sessions[at]!.name = args.at(-1)!), answer(0))
    return answer(1)
  }
  const spawnDetached = (file: string, args: readonly string[]) => {
    spawns.push({ file, args: [...args] })
    if (file !== 'tmux') return { pid: 9, exited: new Promise<never>(() => {}) }
    if (over.missing) return { pid: null, exited: Promise.resolve(null) }
    const name = args[args.indexOf('-s') + 1]!
    if (over.broken || sessions.some((s) => s.name === name)) return { pid: 9, exited: Promise.resolve(1) }
    sessions.push({ id: '$99', name, path: '/home/kc/hoai-agents/ava', panes: [{ pid: 99, command: args.at(-1)! }] })
    return { pid: 9, exited: Promise.resolve(0) }
  }
  return { sessions, calls, spawns, exec, spawnDetached, names: () => sessions.map((s) => s.name).sort() }
}

const AVA_FOLDER = '/home/kc/hoai-agents/ava'
const OLD_LAUNCHER = "'/usr/local/bin/node' '/old/bin/hoai-core.mjs'"
const startIn = (tmux: ReturnType<typeof fakeTmux>, over: Record<string, unknown> = {}) =>
  restartAgent(agentRow(), { ...BASE_DEPS, platform: 'linux', fs: memoryFs(), exec: tmux.exec, spawnDetached: tmux.spawnDetached, hasTmux: true, hasScript: false, pidAlive: () => true, ...over } as any)

test('RESTARTFIX3 finding 2: a start tmux accepts asks tmux nothing else', async () => {
  const tmux = fakeTmux([{ id: '$1', name: 'hoai-913', path: '/home/kc/hoai-agents/bob', panes: [{ pid: 5, command: 'x' }] }])
  assert.equal((await startIn(tmux)).ok, true)
  assert.deepEqual([tmux.calls, tmux.spawns.length, tmux.names()], [[], 1, ['hoai-912', 'hoai-913']])
})

test("RESTARTFIX3 finding 2: the agent's own leftover tmux session is cleared or put aside, and the agent starts under its usual name", async () => {
  const other = { id: '$7', name: 'hoai-913', path: '/home/kc/hoai-agents/bob', panes: [{ pid: 5, dead: true, command: OLD_LAUNCHER }] }
  const rows: Array<[string, Pane[], string[]]> = [
    ['only dead panes: cleared', [{ pid: 10, dead: true, command: OLD_LAUNCHER }], ['hoai-912', 'hoai-913']],
    ['a job still runs in it: kept, under another name', [{ pid: 10, dead: true, command: OLD_LAUNCHER }, { pid: 11, command: 'npm run dev' }], ['hoai-912', 'hoai-912-old', 'hoai-913']],
    // tmux still shows the pane of a launcher that has just ended while something it started holds the terminal.
    ["its launcher's number is one that was just ended", [{ pid: 40, command: OLD_LAUNCHER }], ['hoai-912', 'hoai-912-old', 'hoai-913']],
  ]
  for (const [name, panes, names] of rows) {
    const tmux = fakeTmux([structuredClone(other), { id: '$1', name: 'hoai-912', path: AVA_FOLDER, panes }])
    const out = await startIn(tmux, { gone: { pids: [40], atMs: 0 } })
    assert.equal(out.ok, true, `${name}: ${out.message}`)
    assert.deepEqual(tmux.names(), names, name)
    assert.equal(tmux.sessions.find((s) => s.name === 'hoai-912')!.id, '$99', `${name}: the new one has the name`)
  }
  // The name it would be put aside under is taken by an earlier one.
  const again = fakeTmux([
    { id: '$1', name: 'hoai-912', path: AVA_FOLDER, panes: [{ pid: 11, command: 'npm run dev' }] },
    { id: '$2', name: 'hoai-912-old', path: AVA_FOLDER, panes: [{ pid: 12, command: 'vim' }] },
  ])
  assert.equal((await startIn(again)).ok, true)
  assert.deepEqual(again.names(), ['hoai-912', 'hoai-912-old', 'hoai-912-old-2'])
})

test('RESTARTFIX3 finding 2: a session of that name in another folder is not this agent\'s: untouched, and the agent starts beside it', async () => {
  for (const path of ['/home/kc/other', '']) {
    const theirs = { id: '$1', name: 'hoai-912', path, panes: [{ pid: 10, dead: true, command: 'x' }] }
    const tmux = fakeTmux([theirs])
    const out = await startIn(tmux)
    assert.equal(out.ok, true, out.message)
    assert.deepEqual(tmux.names(), ['hoai-912', 'hoai-912-2'])
    assert.equal(tmux.sessions.find((s) => s.name === 'hoai-912')!.id, '$1')
  }
})

test("RESTARTFIX3 finding 2: a session whose hoai still runs is never put aside: no second one, and it is said plainly", async () => {
  const tmux = fakeTmux([{ id: '$1', name: 'hoai-912', path: AVA_FOLDER, panes: [{ pid: 10, command: OLD_LAUNCHER }] }])
  const out = await startIn(tmux, { hasScript: true })
  assert.deepEqual([out.ok, out.how, out.plain], [false, 'recipe-tmux', 'its old session still runs in tmux'])
  assert.deepEqual(tmux.names(), ['hoai-912'])
  assert.deepEqual(tmux.spawns.map((s) => s.file), ['tmux'])
})

test('RESTARTFIX3 finding 2: a tmux that cannot start anything is never taken for a start: script is used, else it is a failure', async () => {
  for (const over of [{ missing: true }, { broken: true }]) {
    const alone = fakeTmux([], over)
    const failed = await startIn(alone)
    assert.deepEqual([failed.ok, failed.how, failed.plain], [false, 'recipe-tmux', 'tmux did not start it'], JSON.stringify(over))
    const second = fakeTmux([], over)
    const out = await startIn(second, { hasScript: true })
    assert.deepEqual([out.ok, out.how], [true, 'recipe-script'], JSON.stringify(over))
    assert.equal(second.spawns.at(-1)!.file, 'script')
  }
})

test('restartAgent: no supervisor and no usable recipe is manual_restart_required, nothing spawned', async () => {
  const { spawns, spawnDetached } = recordingSpawn()
  const result = await restartAgent(agentRow({ recipe: null, cwd: null, notes: ['recipe_cwd_missing:/gone'] }), { ...BASE_DEPS, platform: 'linux', fs: memoryFs(), exec: recordingExec().exec, spawnDetached, hasTmux: true })
  assert.deepEqual(result, { ok: false, how: 'none', message: 'manual_restart_required: no live launcher, no service, no usable launch recipe (recipe_cwd_missing:/gone)' })
  assert.equal(spawns.length, 0)
})

test("envForRecipe: the relaunch carries the AGENT's claudeConfigDir, and drops the watcher's when the recipe has none", () => {
  assert.deepEqual(envForRecipe({ CLAUDE_CONFIG_DIR: '/home/kc/.claude-a', PATH: 'x' }, { claudeConfigDir: '/home/kc/.claude-b' }), { CLAUDE_CONFIG_DIR: '/home/kc/.claude-b', PATH: 'x' })
  assert.deepEqual(envForRecipe({ CLAUDE_CONFIG_DIR: '/home/kc/.claude-a', PATH: 'x' }, { claudeConfigDir: null }), { PATH: 'x' })
  assert.deepEqual(envForRecipe({ PATH: 'x' }, null), { PATH: 'x' })
})

test("restartAgent: a recipe relaunch runs under the recipe's CLAUDE_CONFIG_DIR, never the watcher's", async () => {
  const { spawns, spawnDetached } = recordingSpawn()
  const agent = agentRow({ recipe: { ...agentRow().recipe, claudeConfigDir: '/home/kc/.claude-b' } })
  const result = await restartAgent(agent, { ...BASE_DEPS, env: { CLAUDE_CONFIG_DIR: '/home/kc/.claude-a', PATH: '/usr/bin' }, platform: 'linux', fs: memoryFs(), exec: recordingExec().exec, spawnDetached, hasTmux: true, hasScript: true })
  assert.equal(result.ok, true, result.message)
  assert.equal(spawns[0]!.opts.env.CLAUDE_CONFIG_DIR, '/home/kc/.claude-b')
  assert.equal(spawns[0]!.opts.env.PATH, '/usr/bin')
})

test('recipeLaunchCommand win32: no cmd.exe is involved any more, so & | ^ % and parentheses in a FOLDER launch; a quote anywhere is refused (null)', () => {
  for (const cwd of ['C:\\Users\\kc\\R&D Agent', 'C:\\Users\\kc\\a|b', 'C:\\Users\\kc\\a^b', 'C:\\Users\\kc\\hoai agents (2)', 'C:\\Users\\kc\\100%']) {
    assert.notEqual(recipeLaunchCommand({ platform: 'win32', assistantId: '912', cwd, nodePath: 'C:\\Program Files\\nodejs\\node.exe', pluginRoot: WIN_ROOT, stateDir: WIN_STATE } as any), null, cwd)
  }
  assert.equal(recipeLaunchCommand({ platform: 'win32', assistantId: '912', cwd: 'C:\\Users\\kc\\a"b', nodePath: 'C:\\Program Files\\nodejs\\node.exe', pluginRoot: WIN_ROOT, stateDir: WIN_STATE } as any), null)
})

test('restartAgent: a DISCOVERED supervisor is kickstarted by ITS label, never the canonical one', async () => {
  // The row lib/agent-inventory.mjs produced for an agent launchd supervises
  // under a label bin/bgos-agent never wrote. Addressing the restart to
  // ai.bgos.agent.912 here would fail (no such job) and, worse, would be a
  // guess: only the resolved label restarts the process that IS this agent.
  const { calls, exec } = recordingExec()
  const mac = await restartAgent(
    agentRow({
      supervisor: 'service',
      serviceFile: '/home/kc/Library/LaunchAgents/ai.bgos.session.912.plist',
      service: {
        kind: 'launchd',
        handle: 'ai.bgos.session.912',
        via: 'working-directory',
        file: '/home/kc/Library/LaunchAgents/ai.bgos.session.912.plist',
      },
    }),
    { ...BASE_DEPS, platform: 'darwin', fs: memoryFs(), exec, spawnDetached: recordingSpawn().spawnDetached },
  )
  assert.deepEqual(calls, [{ file: 'launchctl', args: ['kickstart', '-k', 'gui/501/ai.bgos.session.912'] }])
  assert.equal(mac.ok, true)
  assert.equal(mac.how, 'service')
  const linux = recordingExec()
  await restartAgent(
    agentRow({
      supervisor: 'service',
      serviceFile: '/home/kc/.config/systemd/user/vexa-agent.service',
      service: { kind: 'systemd', handle: 'vexa-agent.service', via: 'state-dir', file: null },
    }),
    { ...BASE_DEPS, platform: 'linux', fs: memoryFs(), exec: linux.exec, spawnDetached: recordingSpawn().spawnDetached },
  )
  assert.deepEqual(linux.calls, [{ file: 'systemctl', args: ['--user', 'restart', 'vexa-agent.service'] }])
})

test('restartAgent: a service row whose handle is not command-line safe runs NO command', async () => {
  const { spawns, spawnDetached } = recordingSpawn()
  const { calls, exec } = recordingExec()
  const result = await restartAgent(
    agentRow({
      supervisor: 'service',
      serviceFile: '/x.plist',
      service: { kind: 'launchd', handle: 'evil label; rm -rf /', via: 'working-directory', file: null },
    }),
    { ...BASE_DEPS, platform: 'darwin', fs: memoryFs(), exec, spawnDetached, hasTmux: true },
  )
  assert.equal(calls.length, 0)
  // No service command is runnable, so it falls through to the recipe exactly
  // as a darwin service with no uid does: never a blind or a built command.
  assert.equal(result.how, 'recipe-tmux')
  assert.equal(spawns.length, 1)
})

// -- the keepalive tier and the Windows agent task (design 5, G7, G11) ----------------------------

const KEEPALIVE = { pid: 33108, claudePid: 33200, tmuxSession: 'agent-912' }
const BESPOKE = { kind: 'launchd', handle: 'ai.bgos.session.912', via: 'working-directory', file: '/home/kc/Library/LaunchAgents/ai.bgos.session.912.plist' }

function recordingKill(error: NodeJS.ErrnoException | null = null) {
  const kills: Array<[number, string]> = []
  const kill = (pid: number, signal: string) => {
    kills.push([pid, signal])
    if (error) throw error
    return true
  }
  return { kills, kill }
}

test('restartAgent: a verified keepalive.json is restarted by SIGTERM to its claudePid ONLY (never a kickstart of the bespoke job, which kills the script and not the session)', async () => {
  const { kills, kill } = recordingKill()
  const { calls, exec } = recordingExec()
  const { spawns, spawnDetached } = recordingSpawn()
  const fs = memoryFs()
  const result = await restartAgent(agentRow({ supervisor: 'service', service: BESPOKE, keepalive: KEEPALIVE }), { ...BASE_DEPS, platform: 'darwin', fs, exec, spawnDetached, kill })
  assert.deepEqual(kills, [[33200, 'SIGTERM']])
  assert.deepEqual(calls, [], 'no launchctl')
  assert.deepEqual(spawns, [], 'no relaunch of our own')
  assert.equal(fs.files.size, 0, 'no marker')
  assert.equal(result.ok, true)
  assert.equal(result.how, 'keepalive')
  assert.deepEqual(result.detail, { pid: 33200, keepalivePid: 33108 })
  // Even with no visible service at all, the keepalive is the authority.
  const bare = recordingKill()
  const alone = await restartAgent(agentRow({ supervisor: 'none', keepalive: KEEPALIVE }), { ...BASE_DEPS, platform: 'linux', fs: memoryFs(), exec, spawnDetached, kill: bare.kill })
  assert.equal(alone.how, 'keepalive')
  assert.deepEqual(bare.kills, [[33200, 'SIGTERM']])
})

test('restartAgent: the ladder order is marker, keepalive, service, recipe', async () => {
  const { kills, kill } = recordingKill()
  const fs = memoryFs()
  const live = await restartAgent(agentRow({ supervisor: 'launcher-live', keepalive: KEEPALIVE }), { ...BASE_DEPS, platform: 'linux', fs, exec: recordingExec().exec, spawnDetached: recordingSpawn().spawnDetached, kill })
  assert.equal(live.how, 'marker')
  assert.deepEqual(kills, [])
  const svc = recordingExec()
  const noKeepalive = await restartAgent(agentRow({ supervisor: 'service', service: BESPOKE, keepalive: null }), { ...BASE_DEPS, platform: 'darwin', fs: memoryFs(), exec: svc.exec, spawnDetached: recordingSpawn().spawnDetached, kill })
  assert.equal(noKeepalive.how, 'service')
  assert.deepEqual(svc.calls, [{ file: 'launchctl', args: ['kickstart', '-k', 'gui/501/ai.bgos.session.912'] }])
})

test('restartAgent: a SIGTERM that fails (the session already gone) is a named keepalive failure, never a fall through to another tier', async () => {
  const gone = Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
  const { kill } = recordingKill(gone)
  const { calls, exec } = recordingExec()
  const result = await restartAgent(agentRow({ supervisor: 'service', service: BESPOKE, keepalive: KEEPALIVE }), { ...BASE_DEPS, platform: 'darwin', fs: memoryFs(), exec, spawnDetached: recordingSpawn().spawnDetached, kill })
  assert.equal(result.ok, false)
  assert.equal(result.how, 'keepalive')
  assert.match(result.message, /ESRCH/)
  assert.deepEqual(calls, [])
})

// The win32 agent task as lib/agent-inventory.mjs now names it (board row d6198bb6): this HOME's
// name, the old one carried for the read-back. 66ede649 = watcherHomeId('C:\\Users\\kc', 'win32')
// (hashed as c:\users\kc), the HOME the win32 rows' state dir is under.
const TASK_NAME = 'HOAI Agent 912 home-66ede649'
const TASK = { kind: 'schtasks', handle: TASK_NAME, legacyHandle: 'HOAI Agent 912', via: 'canonical-file', file: 'C:\\Users\\kc\\.bgos-agent\\912\\run-agent.vbs' }
const WIN_ROW = { stateDir: 'C:\\Users\\kc\\.bgos-agent\\912', cwd: 'C:\\Users\\kc\\hoai-agents\\ava' }
/** The read-back the task tier runs first (lib/agent-task-win32.mjs runAgentTask): the task script's probe of this HOME's name. */
const TASK_PROBE = { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\Users\\kc\\.bgos-agent\\912\\install-agent-task.ps1', '-Action', 'probe'] }

/**
 * This HOME's own agent task, registered as the current install registers it (its description and
 * its launcher name C:\Users\kc), on a faked Task Scheduler that answers the read-back from the task
 * script the restart writes into `fs` (test/helpers/fake-agent-tasks.ts). `fail` makes the matching
 * commands fail; calls are recorded as { file, args } like recordingExec.
 */
function ownTaskHost(fs: MemoryFs, fail: Array<{ match: string; code?: number; stderr?: string }> = []) {
  const host = fakeAgentTasks({ fs, fail })
  host.seed.task(TASK_NAME, TASK.file, { description: 'HOAI agent 912, installed from home=C:\\Users\\kc' })
  const calls: Array<{ file: string; args: string[] }> = []
  const exec = async (file: string, args: readonly string[]) => {
    calls.push({ file, args: [...args] })
    return host.exec(file, args)
  }
  return { host, calls, exec }
}

test('restartAgent win32: the agent task with a LIVE launcher restarts through the marker; a dead launcher is started with schtasks /Run /TN "HOAI Agent <id>"', async () => {
  const fs = memoryFs()
  const live = await restartAgent(agentRow({ ...WIN_ROW, supervisor: 'service', service: TASK, launcherLive: true }), { ...BASE_DEPS, platform: 'win32', fs, exec: recordingExec().exec, spawnDetached: recordingSpawn().spawnDetached })
  assert.equal(live.how, 'marker')
  assert.equal(fs.files.get('C:\\Users\\kc\\.bgos-agent\\912\\restart-requested.json'), '{}')
  const deadFs = memoryFs()
  const { calls, exec } = ownTaskHost(deadFs)
  const { spawns, spawnDetached } = recordingSpawn()
  const dead = await restartAgent(agentRow({ ...WIN_ROW, supervisor: 'service', service: TASK, launcherLive: false }), { ...BASE_DEPS, platform: 'win32', fs: deadFs, exec, spawnDetached })
  // Read back first (this HOME's own task), then started by this HOME's name.
  assert.deepEqual(calls, [TASK_PROBE, { file: 'schtasks.exe', args: ['/Run', '/TN', TASK_NAME] }])
  assert.deepEqual(spawns, [], 'never a cmd /k console beside the task')
  assert.equal(dead.ok, true)
  assert.equal(dead.how, 'task')
  const failFs = memoryFs()
  const failing = ownTaskHost(failFs, [{ match: 'schtasks.exe /Run', code: 1, stderr: 'ERROR: The system cannot find the file specified.' }])
  const bad = await restartAgent(agentRow({ ...WIN_ROW, supervisor: 'service', service: TASK, launcherLive: false }), { ...BASE_DEPS, platform: 'win32', fs: failFs, exec: failing.exec, spawnDetached })
  assert.equal(bad.ok, false)
  assert.equal(bad.how, 'task')
  assert.match(bad.message, /rc 1/)
  assert.deepEqual(failing.calls, [TASK_PROBE, { file: 'schtasks.exe', args: ['/Run', '/TN', TASK_NAME] }], 'the /Run itself failed (read back as this HOME\'s first)')
})

// systemctl --user restart blocks until the unit has stopped (SIGTERM to the
// whole cgroup, then up to TimeoutStopSec, 90 s by default) and started; a
// hung user bus blocks it for ever. nodeExec's default timeout is 0 (none),
// and the watcher's whole job loop and heartbeat wait on this call.
test('restartAgent: the service and task commands are BOUNDED (RESTART_EXEC_TIMEOUT_MS); one that times out is a named failure', async () => {
  const seen: Array<{ file: string; args: string[]; opts: any }> = []
  const HUNG: ExecAnswer = { code: null, stdout: '', stderr: '', error: 'Command failed: killed', timedOut: true }
  const OK: ExecAnswer = { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
  // `tasks` answers the task tier's read-back (powershell.exe ... -Action probe) as this HOME's own
  // task, so the command under test is the schtasks /Run after it. `readBack` answers a canonical
  // service's read-back (launchctl print, systemctl --user show) before its restart.
  const exec =
    (timedOut: boolean, tasks: ReturnType<typeof ownTaskHost> | null = null, readBack: ((file: string, args: readonly string[]) => ExecAnswer | null) | null = null) =>
    async (file: string, args: readonly string[], opts?: any) => {
      seen.push({ file, args: [...args], opts })
      if (tasks && file === 'powershell.exe') return tasks.exec(file, args)
      return readBack?.(file, args) ?? (timedOut ? HUNG : OK)
    }
  const argv = (calls: Array<{ file: string; args: string[] }>) => calls.map((c) => [c.file, ...c.args])
  const spawnDetached = recordingSpawn().spawnDetached
  // This HOME's own canonical service of agent 912 (its new name, home-dc88e57d = the home id of
  // /home/kc on darwin and linux), on a row that carries that HOME.
  const SYSTEMD_OWN = { kind: 'systemd', handle: 'bgos-agent-912-home-dc88e57d', via: 'canonical-file', file: '/home/kc/.config/systemd/user/bgos-agent-912-home-dc88e57d.service' }
  const LAUNCHD_OWN = { kind: 'launchd', handle: 'ai.bgos.agent.912.home-dc88e57d', via: 'canonical-file', file: '/home/kc/Library/LaunchAgents/ai.bgos.agent.912.home-dc88e57d.plist' }
  const canonicalRow = (service: Record<string, string>) => agentRow({ home: '/home/kc', supervisor: 'service', service })
  await restartAgent(agentRow({ supervisor: 'service', serviceFile: '/x.service' }), { ...BASE_DEPS, platform: 'linux', fs: memoryFs(), exec: exec(false), spawnDetached })
  await restartAgent(agentRow({ supervisor: 'service', serviceFile: '/x.plist' }), { ...BASE_DEPS, platform: 'darwin', fs: memoryFs(), exec: exec(false), spawnDetached })
  const linuxOwn = await restartAgent(canonicalRow(SYSTEMD_OWN), { ...BASE_DEPS, platform: 'linux', fs: memoryFs(ownUnitFile(SYSTEMD_OWN.handle)), exec: exec(false, null, ownServiceReadBack), spawnDetached })
  assert.deepEqual(linuxOwn, { ok: true, how: 'service', message: `systemctl --user restart ${SYSTEMD_OWN.handle} ok`, detail: { command: { file: 'systemctl', args: ['--user', 'restart', SYSTEMD_OWN.handle] } } })
  const macOwn = await restartAgent(canonicalRow(LAUNCHD_OWN), { ...BASE_DEPS, platform: 'darwin', fs: memoryFs(), exec: exec(false, null, ownServiceReadBack), spawnDetached })
  assert.deepEqual(macOwn, { ok: true, how: 'service', message: `launchctl kickstart -k gui/501/${LAUNCHD_OWN.handle} ok`, detail: { command: { file: 'launchctl', args: ['kickstart', '-k', `gui/501/${LAUNCHD_OWN.handle}`] } } })
  const winFs = memoryFs()
  await restartAgent(agentRow({ ...WIN_ROW, supervisor: 'service', service: TASK, launcherLive: false }), { ...BASE_DEPS, platform: 'win32', fs: winFs, exec: exec(false, ownTaskHost(winFs)), spawnDetached })
  // Every command, the read-backs included, by full argv.
  assert.deepEqual(argv(seen), [
    ['systemctl', '--user', 'restart', 'bgos-agent-912'],
    ['launchctl', 'kickstart', '-k', 'gui/501/ai.bgos.agent.912'],
    ...argv(readBackThenRestart('linux', SYSTEMD_OWN.handle)),
    ...argv(readBackThenRestart('darwin', LAUNCHD_OWN.handle)),
    [TASK_PROBE.file, ...TASK_PROBE.args],
    ['schtasks.exe', '/Run', '/TN', TASK_NAME],
  ])
  assert.ok(RESTART_EXEC_TIMEOUT_MS > 90_000 && RESTART_EXEC_TIMEOUT_MS <= 5 * 60_000, 'past systemd\'s default 90 s stop, never unbounded')
  const hung = await restartAgent(agentRow({ supervisor: 'service', serviceFile: '/x.service' }), { ...BASE_DEPS, platform: 'linux', fs: memoryFs(), exec: exec(true), spawnDetached })
  assert.equal(hung.ok, false)
  assert.equal(hung.how, 'service')
  assert.match(hung.message, /^systemctl --user restart bgos-agent-912 failed \(rc null, timed out\)/)
  const hungFs = memoryFs()
  const task = await restartAgent(agentRow({ ...WIN_ROW, supervisor: 'service', service: TASK, launcherLive: false }), { ...BASE_DEPS, platform: 'win32', fs: hungFs, exec: exec(true, ownTaskHost(hungFs)), spawnDetached })
  assert.equal(task.ok, false)
  assert.equal(task.how, 'task')
  assert.match(task.message, /^schtasks\.exe \/Run \/TN HOAI Agent 912 home-66ede649 failed \(rc null, timed out\)/)
  // The read-back itself hangs (a user bus or launchd that never answers): it is cut at the bound and
  // read as unknown, so the restart is a named refusal and no kickstart or restart is sent.
  const readBackHangs = (file: string, args: readonly string[]) => ((file === 'launchctl' && args[0] === 'print') || (file === 'systemctl' && args[1] === 'show') ? HUNG : null)
  const refusals: Array<[string, Record<string, string>, Record<string, string>, string]> = [
    [
      'linux',
      SYSTEMD_OWN,
      ownUnitFile(SYSTEMD_OWN.handle),
      `refused: which HOME the systemd unit "${SYSTEMD_OWN.handle}" belongs to could not be read (systemctl --user show --property=LoadState,ActiveState,FragmentPath,WorkingDirectory,Environment ${SYSTEMD_OWN.handle} failed (rc null, timed out): Command failed: killed); nothing was changed`,
    ],
    [
      'darwin',
      LAUNCHD_OWN,
      {},
      `refused: which HOME the launchd job "${LAUNCHD_OWN.handle}" belongs to could not be read (launchctl print gui/501/${LAUNCHD_OWN.handle} failed (rc null, timed out): Command failed: killed); nothing was changed`,
    ],
  ]
  for (const [platform, service, files, refusal] of refusals) {
    const from = seen.length
    const out = await restartAgent(canonicalRow(service), { ...BASE_DEPS, platform, fs: memoryFs(files), exec: exec(false, null, readBackHangs), spawnDetached })
    assert.deepEqual(out, { ok: false, how: 'service', message: refusal }, platform)
    assert.deepEqual(argv(seen.slice(from)), [argv(readBackThenRestart(platform, service.handle))[0]], `${platform}: the read-back only, no kickstart or restart`)
  }
  // Every command above, the read-backs that answered and the ones that hung included, carried the bound.
  for (const call of seen) assert.equal(call.opts?.timeoutMs, RESTART_EXEC_TIMEOUT_MS, `${call.file} ${call.args.join(' ')}`)
})

test('restartAgent win32 (F4): a dead launcher whose agent session is still live (an orphaned claude, a person\'s) is never started beside it: no schtasks /Run, a named refusal', async () => {
  const NOW = BASE_DEPS.now()
  const state = JSON.stringify({
    schemaVersion: 1,
    assistantId: '912',
    pid: 4912,
    claudePid: null,
    runningVersion: '0.38.2',
    pendingRestartVersion: null,
    turnInFlight: false,
    pendingMessages: 0,
    pendingPermissions: 0,
    activeOperations: 0,
    lastActivityAt: null,
    sessionId: null,
    updatedAt: new Date(NOW - 5_000).toISOString(),
    turnSignal: 'hooks',
  })
  const row = agentRow({ ...WIN_ROW, supervisor: 'service', service: TASK, launcherLive: false })
  const cases: Array<[string, Record<string, string>]> = [
    ['a fresh agent-state.json from a live daemon', { '/home/kc/.bgos-plugin-state/912/agent-state.json': state }],
    ['a daemon too old to publish state, holding the pairing lock', { '/home/kc/.bgos-agent/credentials-912.json.lock': JSON.stringify({ pid: 4912, heartbeatAt: NOW - 3_000 }) }],
  ]
  for (const [name, files] of cases) {
    const { calls, exec } = recordingExec()
    const out = await restartAgent(row, { ...BASE_DEPS, platform: 'win32', fs: memoryFs(files), exec, spawnDetached: recordingSpawn().spawnDetached, pidAlive: (pid: number) => pid === 4912 } as any)
    assert.deepEqual(calls, [], `${name}: no second session`)
    assert.equal(out.ok, false, name)
    assert.equal(out.how, 'task', name)
    assert.match(out.message, /^session_without_launcher/, name)
  }
  // The daemon is gone (its pid dead, the lock stale): the task starts as before (read back first, this HOME's own).
  const goneFs = memoryFs(Object.assign({}, ...cases.map(([, f]) => f)))
  const { calls, exec } = ownTaskHost(goneFs)
  const gone = await restartAgent(row, { ...BASE_DEPS, platform: 'win32', fs: goneFs, exec, spawnDetached: recordingSpawn().spawnDetached, pidAlive: () => false } as any)
  assert.equal(gone.ok, true)
  assert.deepEqual(calls, [TASK_PROBE, { file: 'schtasks.exe', args: ['/Run', '/TN', TASK_NAME] }])
})

test('restartAgent posix: a LIVE hoai launcher restarts through the marker even when a canonical service exists (a run.sh waiting behind it would restart nothing)', async () => {
  const CANONICAL: Record<string, Record<string, string>> = {
    darwin: { kind: 'launchd', handle: 'ai.bgos.agent.912', via: 'canonical-file', file: '/home/kc/Library/LaunchAgents/ai.bgos.agent.912.plist' },
    linux: { kind: 'systemd', handle: 'bgos-agent-912', via: 'canonical-file', file: '/home/kc/.config/systemd/user/bgos-agent-912.service' },
  }
  for (const platform of ['darwin', 'linux']) {
    const fs = memoryFs()
    const { calls, exec } = recordingExec()
    const { spawns, spawnDetached } = recordingSpawn()
    const live = await restartAgent(agentRow({ supervisor: 'service', service: CANONICAL[platform], launcherLive: true, running: true }), { ...BASE_DEPS, platform, fs, exec, spawnDetached })
    assert.equal(live.ok, true, platform)
    assert.equal(live.how, 'marker', platform)
    assert.equal(fs.files.get('/home/kc/.bgos-agent/912/restart-requested.json'), '{}', platform)
    assert.deepEqual(calls, [], `${platform}: no kickstart -k / systemctl restart`)
    assert.deepEqual(spawns, [], platform)
    // A dead launcher leaves the service as the authority, exactly as before: read back first (this
    // HOME's own registration, under the old name of an agent not renamed yet), then restarted.
    const svc = recordingExec(0, '', ownServiceReadBack)
    // Linux: the unit file the read-back's FragmentPath names, as bgos-agent wrote it (read, not the Environment= fallback).
    const deadFs = readRecordingFs(platform === 'linux' ? ownUnitFile('bgos-agent-912') : {})
    const dead = await restartAgent(agentRow({ supervisor: 'service', service: CANONICAL[platform], launcherLive: false }), { ...BASE_DEPS, platform, fs: deadFs, exec: svc.exec, spawnDetached })
    assert.equal(dead.how, 'service', platform)
    assert.equal(dead.ok, true, `${platform}: ${dead.message}`)
    if (platform === 'linux') assert.ok(deadFs.reads.includes('/home/kc/.config/systemd/user/bgos-agent-912.service'), `the unit file was read: ${deadFs.reads.join(', ')}`)
    assert.deepEqual(
      svc.calls,
      platform === 'darwin'
        ? [{ file: 'launchctl', args: ['print', 'gui/501/ai.bgos.agent.912'] }, { file: 'launchctl', args: ['kickstart', '-k', 'gui/501/ai.bgos.agent.912'] }]
        : [{ file: 'systemctl', args: ['--user', 'show', '--property=LoadState,ActiveState,FragmentPath,WorkingDirectory,Environment', 'bgos-agent-912'] }, { file: 'systemctl', args: ['--user', 'restart', 'bgos-agent-912'] }],
      platform,
    )
  }
})

test('restartAgent posix (design): a live hoai that is the canonical v2 service\'s OWN child is restarted through the SERVICE (run.sh resolves the current root, so hoai itself moves onto the installed code); a hand-run hoai keeps the marker', async () => {
  const LAUNCHD = { kind: 'launchd', handle: 'ai.bgos.agent.912', via: 'canonical-file', file: '/home/kc/Library/LaunchAgents/ai.bgos.agent.912.plist' }
  const SYSTEMD = { kind: 'systemd', handle: 'bgos-agent-912', via: 'canonical-file', file: '/home/kc/.config/systemd/user/bgos-agent-912.service' }
  const SUP = '/home/kc/.bgos-agent/912/supervisor.json'
  const STATUS = '/home/kc/.bgos-agent/912/launch-status'
  const row = (service: any, extra: Record<string, unknown> = {}) => agentRow({ supervisor: 'service', service, launcherLive: true, running: true, supervisorGeneration: 2, ...extra })
  const proc = (pid: number, ppid: number, command: string) => ({ pid, ppid, uid: 501, startedAtMs: null, command })
  const underTmux = [proc(1, 0, '/sbin/launchd'), proc(2900, 1, 'tmux -L hoai-912 new-session -d -s hoai-912 -x 200 -y 50 -c /home/kc/hoai-agents/ava /usr/bin/env HOAI_SUPERVISED=1 node /x/bin/hoai-core.mjs'), proc(3000, 2900, 'node /x/bin/hoai-core.mjs'), proc(3100, 3000, 'claude --resume x')]
  const underRunSh = [proc(1, 0, '/sbin/launchd'), proc(2800, 1, '/bin/bash /home/kc/.bgos-agent/912/run.sh'), proc(3000, 2800, 'node /x/bin/hoai-core.mjs')]
  const byHand = [proc(1, 0, '/sbin/launchd'), proc(2700, 1, '-zsh'), proc(3000, 2700, 'node /x/bin/hoai-core.mjs')]
  // Linux shows a tmux server by the title tmux gives it, which names its socket path.
  const titled = [proc(1, 0, '/sbin/init'), proc(2900, 1, 'tmux: server (/tmp/tmux-501/hoai-912)'), proc(3000, 2900, 'node /x/bin/hoai-core.mjs')]
  const otherSocket = [proc(1, 0, '/sbin/init'), proc(2900, 1, 'tmux: server (/tmp/tmux-501/default)'), proc(3000, 2900, 'node /x/bin/hoai-core.mjs')]
  const supervisorFile = { [SUP]: JSON.stringify({ pid: 3000, capabilities: ['relaunch'], startedAt: 'x' }) }
  const cases: Array<[string, any, Record<string, string>, any[] | undefined, string]> = [
    ['darwin: its parent is the agent\'s own tmux server (socket hoai-912)', LAUNCHD, supervisorFile, underTmux, 'service'],
    ['linux: the same, systemd', SYSTEMD, supervisorFile, underTmux, 'service'],
    ['linux: its tmux server as Linux titles it (socket hoai-912)', SYSTEMD, supervisorFile, titled, 'service'],
    ['linux: a person\'s own tmux (the default socket) is not the service', SYSTEMD, supervisorFile, otherSocket, 'marker'],
    ['no tmux: it runs under the agent\'s run.sh', LAUNCHD, supervisorFile, underRunSh, 'service'],
    ['supervisor.json says it is supervised', LAUNCHD, { [SUP]: JSON.stringify({ pid: 3000, capabilities: ['relaunch'], startedAt: 'x', supervised: true }) }, [], 'service'],
    ['a person\'s own hoai in a terminal: the marker (a service restart restarts only the waiting run.sh)', LAUNCHD, supervisorFile, byHand, 'marker'],
    ['no process table at all: the marker (never a guess)', LAUNCHD, supervisorFile, [], 'marker'],
  ]
  // Every exec answers the read-back a canonical service restart makes first (lib/agent-service.mjs)
  // as this HOME's own registration (an agent not renamed yet, under its old name), so the tier
  // chosen is what acts.
  for (const [name, service, files, processes, how] of cases) {
    const platform = service.kind === 'systemd' ? 'linux' : 'darwin'
    // Linux: the unit file the read-back's FragmentPath names is there, as bgos-agent wrote it.
    const fs = readRecordingFs({ ...files, ...(platform === 'linux' ? ownUnitFile(service.handle) : {}) })
    const { calls, exec } = recordingExec(0, '', ownServiceReadBack)
    const out = await restartAgent(row(service), { ...BASE_DEPS, platform, fs, exec, spawnDetached: recordingSpawn().spawnDetached, processes } as any)
    assert.equal(out.how, how, name)
    assert.equal(out.ok, true, name)
    if (how === 'service') {
      // The read-back and the restart, of the same name, by full argv.
      assert.deepEqual(calls, readBackThenRestart(platform, service.handle), name)
      if (platform === 'linux') assert.ok(fs.reads.includes(`/home/kc/.config/systemd/user/${service.handle}.service`), `${name}: the unit file was read`)
      assert.equal(fs.files.has('/home/kc/.bgos-agent/912/restart-requested.json'), false, name)
    } else {
      assert.deepEqual(calls, [], name)
      assert.equal(fs.files.get('/home/kc/.bgos-agent/912/restart-requested.json'), '{}', name)
    }
  }
  // launch-status written by the supervised launch AFTER this launcher armed says so too.
  const statusFs = memoryFs({ ...supervisorFile, [STATUS]: '2026-10-06 19:00:00 outcome=live answered=[]\n' })
  statusFs.touch(SUP, 1_000)
  statusFs.touch(STATUS, 2_000)
  const viaStatus = await restartAgent(row(LAUNCHD), { ...BASE_DEPS, platform: 'darwin', fs: statusFs, exec: recordingExec(0, '', ownServiceReadBack).exec, spawnDetached: recordingSpawn().spawnDetached, processes: [] } as any)
  assert.equal(viaStatus.how, 'service')
  assert.equal(viaStatus.ok, true, viaStatus.message)
  // A wait behind a hand-run hoai, or an older status than the launcher, is not.
  for (const [outcome, statusAt] of [['waiting-for-incumbent pids=3100', 2_000], ['live', 500]] as Array<[string, number]>) {
    const f = memoryFs({ ...supervisorFile, [STATUS]: `2026-10-06 19:00:00 outcome=${outcome}\n` })
    f.touch(SUP, 1_000)
    f.touch(STATUS, statusAt)
    const out = await restartAgent(row(LAUNCHD), { ...BASE_DEPS, platform: 'darwin', fs: f, exec: recordingExec().exec, spawnDetached: recordingSpawn().spawnDetached, processes: [] } as any)
    assert.equal(out.how, 'marker', `${outcome} at ${statusAt}`)
  }
  // A generation 1 service runs run.expect, never hoai: a live hoai there is a person's.
  const gen1 = await restartAgent(row(LAUNCHD, { supervisorGeneration: 1 }), { ...BASE_DEPS, platform: 'darwin', fs: memoryFs(supervisorFile), exec: recordingExec().exec, spawnDetached: recordingSpawn().spawnDetached, processes: underTmux } as any)
  assert.equal(gen1.how, 'marker')
  // With no table handed in, the ladder reads one itself (the owner's Restart now path).
  const listing = underTmux.map((p) => ` ${p.pid} ${p.ppid} 501 Tue Oct  6 18:00:00 2026 ${p.command}`).join('\n')
  const self = { calls: [] as any[], exec: async (file: string, args: readonly string[]) => {
    self.calls.push([file, ...args])
    return file === 'ps' ? { code: 0, stdout: listing, stderr: '', error: null, timedOut: false } : ownServiceReadBack(file, args) ?? { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
  } }
  const own = await restartAgent(row(LAUNCHD), { ...BASE_DEPS, platform: 'darwin', fs: memoryFs(supervisorFile), exec: self.exec, spawnDetached: recordingSpawn().spawnDetached } as any)
  assert.equal(own.how, 'service')
  assert.equal(own.ok, true, own.message)
  assert.deepEqual(self.calls.map((c: any) => (c[0] === 'ps' ? ['ps'] : c)), [['ps'], ...readBackThenRestart('darwin', 'ai.bgos.agent.912').map((c) => [c.file, ...c.args])])
})

test('restartAgent posix (design): the service\'s own hoai still restarts through the MARKER while its tmux server holds anything else (run.sh\'s trap kills that whole server), or when no process table can be read', async () => {
  const LAUNCHD = { kind: 'launchd', handle: 'ai.bgos.agent.912', via: 'canonical-file', file: '/home/kc/Library/LaunchAgents/ai.bgos.agent.912.plist' }
  const SYSTEMD = { kind: 'systemd', handle: 'bgos-agent-912', via: 'canonical-file', file: '/home/kc/.config/systemd/user/bgos-agent-912.service' }
  const SUP = '/home/kc/.bgos-agent/912/supervisor.json'
  const row = (service: any) => agentRow({ supervisor: 'service', service, launcherLive: true, running: true, supervisorGeneration: 2 })
  const proc = (pid: number, ppid: number, command: string) => ({ pid, ppid, uid: 501, startedAtMs: null, command })
  const server = proc(2900, 1, 'tmux -L hoai-912 new-session -d -s hoai-912 -x 200 -y 50 -c /home/kc/hoai-agents/ava /usr/bin/env HOAI_SUPERVISED=1 node /x/bin/hoai-core.mjs')
  const hoai = [proc(3000, 2900, 'node /x/bin/hoai-core.mjs'), proc(3100, 3000, 'claude --resume x')]
  const supervisorFile = { [SUP]: JSON.stringify({ pid: 3000, capabilities: ['relaunch'], startedAt: 'x' }) }
  const cases: Array<[string, any, Record<string, string>, any[], string]> = [
    // The agent's Bash tool ran `tmux new-session -d -s dev 'npm run dev'`: its $TMUX names hoai-912, so the job lands on that server.
    ['darwin: a job in another session of the agent\'s tmux server', LAUNCHD, supervisorFile, [proc(1, 0, '/sbin/launchd'), server, ...hoai, proc(6100, 2900, 'npm run dev')], 'marker'],
    ['linux: the same, the server as Linux titles it', SYSTEMD, supervisorFile, [proc(1, 0, '/sbin/init'), proc(2900, 1, 'tmux: server (/tmp/tmux-501/hoai-912)'), ...hoai, proc(6100, 2900, 'python monitor.py')], 'marker'],
    ['supervisor.json says supervised, but the server holds a person\'s shell too', LAUNCHD, { [SUP]: JSON.stringify({ pid: 3000, capabilities: ['relaunch'], startedAt: 'x', supervised: true }) }, [proc(1, 0, '/sbin/launchd'), server, ...hoai, proc(6200, 2900, '-zsh')], 'marker'],
    // The pane's own shell (`sh -c` before it execs hoai) is the pane, not another job.
    ['the pane shell above hoai is the pane itself', LAUNCHD, supervisorFile, [proc(1, 0, '/sbin/launchd'), server, proc(2950, 2900, 'sh -c /usr/bin/env HOAI_SUPERVISED=1 node /x/bin/hoai-core.mjs'), proc(3000, 2950, 'node /x/bin/hoai-core.mjs'), proc(3100, 3000, 'claude --resume x')], 'service'],
    ['linux: the pane shell above hoai, the server as Linux titles it', SYSTEMD, supervisorFile, [proc(1, 0, '/sbin/init'), proc(2900, 1, 'tmux: server (/tmp/tmux-501/hoai-912)'), proc(2950, 2900, 'sh -c /usr/bin/env HOAI_SUPERVISED=1 node /x/bin/hoai-core.mjs'), proc(3000, 2950, 'node /x/bin/hoai-core.mjs'), proc(3100, 3000, 'claude --resume x')], 'service'],
  ]
  for (const [name, service, files, processes, how] of cases) {
    const platform = service.kind === 'systemd' ? 'linux' : 'darwin'
    // Linux: the unit file the read-back's FragmentPath names is there, as bgos-agent wrote it.
    const fs = readRecordingFs({ ...files, ...(platform === 'linux' ? ownUnitFile(service.handle) : {}) })
    // The read-back a service restart makes first answers this HOME's own registration (ownServiceReadBack).
    const { calls, exec } = recordingExec(0, '', ownServiceReadBack)
    const out = await restartAgent(row(service), { ...BASE_DEPS, platform, fs, exec, spawnDetached: recordingSpawn().spawnDetached, processes } as any)
    assert.equal(out.how, how, name)
    if (how === 'service') {
      assert.equal(out.ok, true, `${name}: ${out.message}`)
      assert.deepEqual(calls, readBackThenRestart(platform, service.handle), name)
      // Linux: the read-back judged the unit file its FragmentPath names (read, not the Environment= fallback).
      if (platform === 'linux') assert.ok(fs.reads.includes(`/home/kc/.config/systemd/user/${service.handle}.service`), `${name}: the unit file was read: ${fs.reads.join(', ')}`)
    }
    if (how === 'marker') {
      assert.deepEqual(calls, [], `${name}: no service restart`)
      assert.equal(fs.files.get('/home/kc/.bgos-agent/912/restart-requested.json'), '{}', name)
    }
  }
  // supervisor.json says supervised, but ps cannot answer: what else the server holds is unknown, so the marker.
  const blind = memoryFs({ [SUP]: JSON.stringify({ pid: 3000, capabilities: ['relaunch'], startedAt: 'x', supervised: true }) })
  const { calls, exec } = recordingExec(1, 'ps: denied')
  const out = await restartAgent(row(LAUNCHD), { ...BASE_DEPS, platform: 'darwin', fs: blind, exec, spawnDetached: recordingSpawn().spawnDetached } as any)
  assert.equal(out.how, 'marker')
  assert.deepEqual(calls.map((c) => c.file), ['ps'])
})

test('restartAgent win32: a task handle that is not the canonical "HOAI Agent <digits>" runs nothing', async () => {
  const { calls, exec } = recordingExec()
  const result = await restartAgent(agentRow({ ...WIN_ROW, supervisor: 'service', service: { ...TASK, handle: 'HOAI Agent 912 & calc' }, launcherLive: false, recipe: null }), { ...BASE_DEPS, platform: 'win32', fs: memoryFs(), exec, spawnDetached: recordingSpawn().spawnDetached })
  assert.deepEqual(calls, [])
  assert.equal(result.ok, false)
})

test('restartAgent win32 (review, F4 for the one shot): a session this agent still runs with no launcher is never joined by a hidden one shot: no launcher file, no wscript, a named refusal', async () => {
  const NOW = BASE_DEPS.now()
  const lock = JSON.stringify({ pid: 4912, heartbeatAt: NOW - 3_000 })
  const agent = agentRow({
    cwd: 'C:\\Users\\kc\\hoai-agents\\ava',
    recipe: { ...agentRow().recipe, cwd: 'C:\\Users\\kc\\hoai-agents\\ava', pluginRoot: WIN_ROOT, node: 'C:\\Program Files\\nodejs\\node.exe' },
    stateDir: WIN_STATE,
  })
  const fs = memoryFs({ '/home/kc/.bgos-agent/credentials-912.json.lock': lock })
  const { spawns, spawnDetached } = recordingSpawn()
  const out = await restartAgent(agent, { ...BASE_DEPS, platform: 'win32', pluginRoot: WIN_ROOT, nodePath: 'C:\\Program Files\\nodejs\\node.exe', fs, exec: recordingExec().exec, spawnDetached, pidAlive: (pid: number) => pid === 4912 } as any)
  assert.equal(out.ok, false)
  assert.equal(out.how, 'recipe-hidden')
  assert.match(out.message, /^session_without_launcher: agent 912 still runs \(daemon pid 4912\)/)
  assert.deepEqual(spawns, [])
  assert.equal(fs.files.has(`${WIN_STATE}\\launch-hidden.vbs`), false)
  // The same agent with no live daemon starts, hidden.
  const free = await restartAgent(agent, { ...BASE_DEPS, platform: 'win32', pluginRoot: WIN_ROOT, nodePath: 'C:\\Program Files\\nodejs\\node.exe', fs: memoryFs(), exec: recordingExec().exec, spawnDetached: recordingSpawn().spawnDetached, pidAlive: () => false } as any)
  assert.equal(free.ok, true, free.message)
})

test('recipeLaunchCommand win32: an id that is not digits is never written into the launcher (null)', () => {
  assert.equal(recipeLaunchCommand({ platform: 'win32', assistantId: '9"12', cwd: 'C:\\a', nodePath: 'node', pluginRoot: WIN_ROOT, stateDir: WIN_STATE } as any), null)
  assert.equal(recipeLaunchCommand({ platform: 'win32', assistantId: '', cwd: 'C:\\a', nodePath: 'node', pluginRoot: WIN_ROOT, stateDir: WIN_STATE } as any), null)
})
