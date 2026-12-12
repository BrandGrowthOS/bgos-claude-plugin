/**
 * lib/watcher-service.mjs: the always-on service that keeps the per-machine
 * watcher running, per platform: launchd (darwin), systemd --user (linux),
 * a logon Scheduled Task + hidden vbs launcher (win32). Pure spec builders
 * are table-tested for exact file contents and argv; the install/uninstall
 * runners are tested with a recording exec and an in-memory fs (order,
 * ignore-rc commands, a failing start reported by name, mode 0600 on the
 * credentials file).
 *
 * Run: npx tsx --test test/watcher-service.test.ts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  servicePath,
  WATCHER_LAUNCHD_LABEL,
  WATCHER_SYSTEMD_UNIT,
  WATCHER_TASK_NAME,
  applyWin32CredentialsAcl,
  installWatcherService,
  readWatcherCredentials,
  uninstallWatcherService,
  watcherCredentialsPath,
  watcherHomeId,
  watcherServiceSpec,
  writeWatcherCredentials,
  xmlEscape,
} from '../lib/watcher-service.mjs'
import { memoryFs } from './helpers/memory-fs.ts'

// An explicit EMPTY env: watcherServiceSpec reads process.env when none is passed, and
// every expectation below is the un-namespaced service (HOAI_SERVICE_NAMESPACE unset).
// Every name carries the HOME id (board row dfafdfb6): the first 8 hex chars of the SHA-256 of the
// normalized HOME, pinned here as literals because an id that drifted between versions would orphan
// every installed watcher under its old name. '/home/kc' -> dc88e57d, 'C:\Users\kc' (as c:\users\kc) -> 66ede649.
const POSIX_ID = 'dc88e57d'
const WIN_ID = '66ede649'
const POSIX = { home: '/home/kc', nodePath: '/usr/local/bin/node', bundleDir: '/home/kc/.bgos-agent/watcher', uid: 501, username: 'kc', env: {} }
const WIN = {
  home: 'C:\\Users\\kc',
  nodePath: 'C:\\Program Files\\nodejs\\node.exe',
  bundleDir: 'C:\\Users\\kc\\.bgos-agent\\watcher',
  uid: null,
  username: 'kc',
  localAppData: 'C:\\Users\\kc\\AppData\\Local',
  env: {},
}

/** A recording exec: every call is logged; outcomes come from a script keyed
 *  by `<file> <first arg>` (default rc 0). */
function recordingExec(outcomes: Record<string, { code: number; stderr?: string; stdout?: string }> = {}) {
  const calls: Array<{ file: string; args: string[] }> = []
  const exec = async (file: string, args: readonly string[]) => {
    calls.push({ file, args: [...args] })
    if (file === 'launchctl' && args[0] === 'print' && calls.some(c => c.args[0] === 'kickstart'))
      return { code: 0, stdout: 'state = running\npid = 456\n', stderr: '', error: null, timedOut: false }
    const key = `${file} ${args[0] ?? ''}`.trim()
    const hit = outcomes[key] ?? outcomes[file] ?? { code: 0 }
    return { code: hit.code, stdout: hit.stdout ?? '', stderr: hit.stderr ?? '', error: null, timedOut: false }
  }
  return { calls, exec }
}

test('constants', () => {
  assert.equal(WATCHER_LAUNCHD_LABEL, 'ai.bgos.watcher')
  assert.equal(WATCHER_SYSTEMD_UNIT, 'bgos-watcher')
  assert.equal(WATCHER_TASK_NAME, 'HOAI Watcher')
  assert.equal(xmlEscape('a<b>&"c"'), 'a&lt;b&gt;&amp;&quot;c&quot;')
})

test('watcherCredentialsPath: <watcherHome>/credentials.json', () => {
  assert.equal(watcherCredentialsPath('/home/kc'), '/home/kc/.bgos-agent/watcher/credentials.json')
  assert.equal(watcherCredentialsPath('C:\\Users\\kc'), 'C:\\Users\\kc\\.bgos-agent\\watcher\\credentials.json')
})

test('the HOME ids these fixtures pin are the ones watcherHomeId computes', () => {
  assert.equal(watcherHomeId('/home/kc', 'darwin'), POSIX_ID)
  assert.equal(watcherHomeId('/home/kc', 'linux'), POSIX_ID)
  assert.equal(watcherHomeId('C:\\Users\\kc', 'win32'), WIN_ID)
})

test('the fixtures carry an explicit empty env, so a HOAI_SERVICE_NAMESPACE exported in the shell cannot move the names these tests pin', () => {
  // watcherServiceSpec reads process.env when no env is passed (the side by side
  // install, design section 4). Every expectation in this file is the
  // un-namespaced service, byte for byte, so a developer or a staging proof that
  // ran `export HOAI_SERVICE_NAMESPACE=...` must not turn the suite red.
  const before = process.env.HOAI_SERVICE_NAMESPACE
  try {
    process.env.HOAI_SERVICE_NAMESPACE = 'stage1'
    assert.equal(watcherServiceSpec({ platform: 'darwin', ...POSIX }).label, `ai.bgos.watcher.home-${POSIX_ID}`)
    assert.equal(watcherServiceSpec({ platform: 'linux', ...POSIX }).label, `bgos-watcher-home-${POSIX_ID}`)
    assert.equal(watcherServiceSpec({ platform: 'win32', ...WIN }).label, `HOAI Watcher home-${WIN_ID}`)
  } finally {
    if (before === undefined) delete process.env.HOAI_SERVICE_NAMESPACE
    else process.env.HOAI_SERVICE_NAMESPACE = before
  }
})

// -- darwin ---------------------------------------------------------------------------

test('darwin spec: launchd plist (KeepAlive, RunAtLoad, node + watcher run, logs, PATH env) and the launchctl ladder', () => {
  const spec = watcherServiceSpec({ platform: 'darwin', ...POSIX })
  const label = `ai.bgos.watcher.home-${POSIX_ID}`
  const plistPath = `/home/kc/Library/LaunchAgents/${label}.plist`
  assert.equal(spec.kind, 'launchd')
  assert.equal(spec.label, label)
  assert.deepEqual(spec.dirs, ['/home/kc/.bgos-agent/watcher/logs'])
  assert.equal(spec.files.length, 1)
  assert.equal(spec.files[0]!.path, plistPath)
  assert.equal(spec.files[0]!.mode, 0o644)
  assert.equal(
    spec.files[0]!.content,
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      `  <key>Label</key><string>${label}</string>`,
      '  <key>ProgramArguments</key>',
      '  <array>',
      '    <string>/usr/local/bin/node</string>',
      '    <string>/home/kc/.bgos-agent/watcher/bin/hoai-watcher.mjs</string>',
      '    <string>run</string>',
      '  </array>',
      '  <key>WorkingDirectory</key><string>/home/kc/.bgos-agent/watcher</string>',
      '  <key>RunAtLoad</key><true/>',
      '  <key>KeepAlive</key><true/>',
      '  <key>ThrottleInterval</key><integer>10</integer>',
      '  <key>ProcessType</key><string>Background</string>',
      '  <key>StandardOutPath</key><string>/home/kc/.bgos-agent/watcher/logs/service.out.log</string>',
      '  <key>StandardErrorPath</key><string>/home/kc/.bgos-agent/watcher/logs/service.err.log</string>',
      '  <key>EnvironmentVariables</key>',
      '  <dict>',
      '    <key>HOAI_HELPER_LOCK_PROTOCOL</key><string>1</string>',
      '    <key>PATH</key><string>/home/kc/.local/bin:/home/kc/.bun/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>',
      '    <key>HOME</key><string>/home/kc</string>',
      '    <key>USER</key><string>kc</string>',
      '    <key>LOGNAME</key><string>kc</string>',
      '  </dict>',
      '</dict>',
      '</plist>',
      '',
    ].join('\n'),
  )
  assert.deepEqual(spec.installCommands, [
    { file: 'launchctl', args: ['bootout', `gui/501/${label}`], ignoreFailure: true },
    { file: 'launchctl', args: ['bootstrap', 'gui/501', plistPath], ignoreFailure: false, retry: { attempts: 6, delayMs: 500 } },
  ])
  assert.deepEqual(spec.startCommands, [
    { file: 'launchctl', args: ['kickstart', '-k', `gui/501/${label}`], ignoreFailure: false },
  ])
  assert.deepEqual(spec.stopCommands, [
    { file: 'launchctl', args: ['bootout', `gui/501/${label}`], ignoreFailure: true },
  ])
  assert.deepEqual(spec.uninstallCommands, [
    { file: 'launchctl', args: ['bootout', `gui/501/${label}`], ignoreFailure: true },
  ])
  assert.deepEqual(spec.statusCommands, [
    { file: 'launchctl', args: ['print', `gui/501/${label}`], ignoreFailure: true },
  ])
  // The registration's record is read back with print, under this HOME's name and under the OLD one.
  assert.deepEqual(spec.probeCommand, { file: 'launchctl', args: ['print', `gui/501/${label}`], ignoreFailure: true })
  assert.deepEqual(spec.legacy, {
    label: 'ai.bgos.watcher',
    probeCommand: { file: 'launchctl', args: ['print', 'gui/501/ai.bgos.watcher'], ignoreFailure: true },
    retire: { job: { file: 'launchctl', args: ['bootout', 'gui/501/ai.bgos.watcher'], ignoreFailure: false } },
    restoreCommands: [
      { file: 'launchctl', args: ['bootstrap', 'gui/501', '/home/kc/Library/LaunchAgents/ai.bgos.watcher.plist'], ignoreFailure: false, retry: { attempts: 6, delayMs: 500 } },
    ],
    files: ['/home/kc/Library/LaunchAgents/ai.bgos.watcher.plist'],
  })
})

test('darwin spec: xml-escapes a hostile home and refuses to build without a uid', () => {
  const spec = watcherServiceSpec({ platform: 'darwin', ...POSIX, home: '/Users/a&b', bundleDir: '/Users/a&b/.bgos-agent/watcher' })
  assert.equal(spec.files[0]!.content.includes('/Users/a&amp;b/.bgos-agent/watcher'), true)
  assert.equal(spec.files[0]!.content.includes('/Users/a&b'), false)
  assert.throws(() => watcherServiceSpec({ platform: 'darwin', ...POSIX, uid: null }), /uid/)
})

// -- linux -----------------------------------------------------------------------------

test('linux spec: systemd --user unit (Restart=always, RestartSec=5, quoted ExecStart, PATH env) and the systemctl ladder with best-effort linger', () => {
  const spec = watcherServiceSpec({ platform: 'linux', ...POSIX })
  const unit = `bgos-watcher-home-${POSIX_ID}`
  assert.equal(spec.kind, 'systemd')
  assert.equal(spec.label, unit)
  assert.equal(spec.files[0]!.path, `/home/kc/.config/systemd/user/${unit}.service`)
  assert.equal(spec.files[0]!.mode, 0o644)
  assert.equal(
    spec.files[0]!.content,
    [
      '[Unit]',
      `Description=HOAI per-machine watcher (${unit})`,
      'StartLimitIntervalSec=0',
      '',
      '[Service]',
      'Type=exec',
      'WorkingDirectory=/home/kc/.bgos-agent/watcher',
      'ExecStart="/usr/local/bin/node" "/home/kc/.bgos-agent/watcher/bin/hoai-watcher.mjs" run',
      'Restart=always',
      'RestartSec=5',
      'Environment=PATH=/home/kc/.local/bin:/home/kc/.bun/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      'Environment=HOAI_HELPER_LOCK_PROTOCOL=1',
      'Environment=HOME=/home/kc',
      'Environment=USER=kc',
      'Environment=LOGNAME=kc',
      'StandardOutput=journal',
      'StandardError=journal',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n'),
  )
  assert.deepEqual(spec.installCommands, [
    { file: 'systemctl', args: ['--user', 'daemon-reload'], ignoreFailure: false },
    { file: 'systemctl', args: ['--user', 'enable', '--now', unit], ignoreFailure: false },
    { file: 'loginctl', args: ['enable-linger', 'kc'], ignoreFailure: true },
  ])
  assert.deepEqual(spec.startCommands, [
    { file: 'systemctl', args: ['--user', 'restart', unit], ignoreFailure: false },
  ])
  assert.deepEqual(spec.stopCommands, [
    { file: 'systemctl', args: ['--user', 'stop', unit], ignoreFailure: true },
  ])
  assert.deepEqual(spec.uninstallCommands, [
    { file: 'systemctl', args: ['--user', 'disable', '--now', unit], ignoreFailure: true },
    { file: 'systemctl', args: ['--user', 'daemon-reload'], ignoreFailure: true },
  ])
  assert.deepEqual(spec.statusCommands, [
    { file: 'systemctl', args: ['--user', 'is-active', unit], ignoreFailure: true },
  ])
  // A rename registers the new unit (enabled, not started) before the old one is disabled.
  assert.deepEqual(spec.registerCommands, [
    { file: 'systemctl', args: ['--user', 'daemon-reload'], ignoreFailure: false },
    { file: 'systemctl', args: ['--user', 'enable', unit], ignoreFailure: false },
  ])
  const show = (name: string) => ({ file: 'systemctl', args: ['--user', 'show', '--property=LoadState,ActiveState,FragmentPath,WorkingDirectory,Environment', name], ignoreFailure: true })
  assert.deepEqual(spec.probeCommand, show(unit))
  assert.deepEqual(spec.legacy, {
    label: 'bgos-watcher',
    probeCommand: show('bgos-watcher'),
    retire: { unit: { file: 'systemctl', args: ['--user', 'disable', '--now', 'bgos-watcher'], ignoreFailure: false } },
    disableCommands: [{ file: 'systemctl', args: ['--user', 'disable', 'bgos-watcher'], ignoreFailure: false }],
    restoreCommands: [{ file: 'systemctl', args: ['--user', 'enable', '--now', 'bgos-watcher'], ignoreFailure: false }],
    files: ['/home/kc/.config/systemd/user/bgos-watcher.service'],
  })
  // The rename's swap is one manager job: start the new unit, whose drop-in conflicts with (and orders after) the old one.
  assert.deepEqual(spec.swapCommands, [{ file: 'systemctl', args: ['--user', 'start', unit], ignoreFailure: false }])
  assert.deepEqual(spec.renameDropIn, {
    path: `/home/kc/.config/systemd/user/${unit}.service.d/hoai-rename.conf`,
    content: '# Written by lib/watcher-service.mjs for the rename from the old unit; removed once it is done.\n[Unit]\nConflicts=bgos-watcher.service\nAfter=bgos-watcher.service\n',
  })
})

test('linux spec: an Environment assignment holding whitespace is quoted (systemd splits an unquoted one); every other line is unchanged', () => {
  const spec = watcherServiceSpec({ platform: 'linux', ...POSIX, home: '/home/k c', bundleDir: '/home/k c/.bgos-agent/watcher' })
  const lines = spec.files[0]!.content.split('\n')
  assert.ok(lines.includes('Environment="HOME=/home/k c"'), spec.files[0]!.content)
  assert.ok(lines.some((l) => l.startsWith('Environment="PATH=/home/k c/.local/bin:')), spec.files[0]!.content)
  assert.ok(lines.includes('Environment=USER=kc'))
  assert.ok(lines.includes('WorkingDirectory=/home/k c/.bgos-agent/watcher'))
})

test('linux spec: no username means no linger command (never enable-linger for an empty principal)', () => {
  const spec = watcherServiceSpec({ platform: 'linux', ...POSIX, username: '' })
  assert.equal(spec.installCommands.some((c) => c.file === 'loginctl'), false)
  assert.equal(spec.files[0]!.content.includes('Environment=USER='), false)
})

// -- win32 -------------------------------------------------------------------------------

test('win32 spec: run-hidden.vbs plus a generated install-task.ps1 driven through the Task Scheduler API (never schtasks /SC ONLOGON)', () => {
  const spec = watcherServiceSpec({ platform: 'win32', ...WIN })
  assert.equal(spec.kind, 'schtasks')
  assert.equal(spec.label, `HOAI Watcher home-${WIN_ID}`)
  assert.deepEqual(spec.dirs, ['C:\\Users\\kc\\.bgos-agent\\watcher\\logs'])
  assert.equal(spec.files.length, 2)
  assert.equal(spec.files[0]!.path, 'C:\\Users\\kc\\.bgos-agent\\watcher\\run-hidden.vbs')
  assert.equal(spec.files[0]!.mode, null)
  assert.equal(
    spec.files[0]!.content,
    [
      "' HOAI Watcher: start the per-machine watcher with no console window.",
      `' Generated by lib/watcher-service.mjs; the Scheduled Task 'HOAI Watcher home-${WIN_ID}' runs this at logon.`,
      'Set shell = CreateObject("WScript.Shell")',
      'shell.CurrentDirectory = "C:\\Users\\kc\\.bgos-agent\\watcher"',
      'shell.Environment("Process")("USERPROFILE") = "C:\\Users\\kc"',
      'shell.Run """C:\\Program Files\\nodejs\\node.exe"" ""C:\\Users\\kc\\.bgos-agent\\watcher\\bin\\hoai-watcher.mjs"" run", 0, True',
      '',
    ].join('\r\n'),
  )
  const script = spec.files[1]!
  assert.equal(script.path, 'C:\\Users\\kc\\.bgos-agent\\watcher\\install-task.ps1')
  assert.match(script.content, /Register-ScheduledTask -TaskName \$name/)
  assert.match(script.content, /New-ScheduledTaskTrigger -AtLogOn/)
  assert.match(script.content, /-RunLevel Limited/)
  assert.match(script.content, /ExecutionTimeLimit \(\[TimeSpan\]::Zero\)/)
  assert.match(script.content, /HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run/)
  assert.match(script.content, /\$vbs = 'C:\\Users\\kc\\\.bgos-agent\\watcher\\run-hidden\.vbs'/)
  assert.ok(!/schtasks/.test(script.content), 'schtasks.exe is never used')
  // The stop action targets THIS bundle's node process by exact script path;
  // matching the bare file name killed any process that merely mentioned it.
  assert.ok(script.content.includes("$watcherScript = 'C:\\Users\\kc\\.bgos-agent\\watcher\\bin\\hoai-watcher.mjs'"), 'the exact script path is pinned')
  assert.ok(script.content.includes('$proc.WaitForExit(15000)'))
  assert.ok(script.content.includes('$instance.CommandLine -ine'))
  assert.ok(script.content.includes('Stop-ScheduledTask -InputObject $task'))
  assert.ok(!script.content.includes('-match \"hoai-watcher.mjs\"'), 'never a bare file-name match')
  const ps = (action: string, ignoreFailure: boolean) => ({
    file: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\Users\\kc\\.bgos-agent\\watcher\\install-task.ps1', '-Action', action],
    ignoreFailure,
  })
  assert.deepEqual(spec.installCommands, [ps('install', false)])
  // Stop first (allowed to fail), then start: a re-install must not leave a
  // second watcher running under the old token.
  assert.deepEqual(spec.startCommands, [ps('stop', false), ps('start', false)])
  assert.deepEqual(spec.stopCommands, [ps('stop', false)])
  assert.deepEqual(spec.uninstallCommands, [ps('uninstall', true)])
  assert.deepEqual(spec.statusCommands, [ps('status', true)])
  // The record is read back through the same script, under this HOME's name and under the OLD one;
  // the OLD registration is retired only by its own actions, which fail loudly.
  assert.deepEqual(spec.probeCommand, ps('probe', true))
  assert.deepEqual(spec.legacy, {
    label: 'HOAI Watcher',
    runValue: 'HOAIWatcher',
    probeCommand: ps('probe-legacy', true),
    retire: { task: ps('retire-legacy-task', false), run: ps('retire-legacy-run', false) },
    restoreCommands: [{ ...ps('start', false), args: [...ps('start', false).args, '-Legacy'] }],
    files: [],
  })
  assert.ok(script.content.includes(`$name = 'HOAI Watcher home-${WIN_ID}'`))
  assert.ok(script.content.includes("$legacyName = 'HOAI Watcher'"))
  assert.ok(script.content.includes(`$runValue = 'HOAIWatcher-home-${WIN_ID}'`))
  assert.ok(script.content.includes("$legacyRunValue = 'HOAIWatcher'"))
  // The probe prints every recorded text as base64 UTF-8 (a non-ASCII HOME survives the console code page).
  assert.ok(script.content.includes('[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($text))'))
  // Retiring touches ONLY the old name, and says so when it fails.
  assert.match(script.content, /"retire-legacy-task" \{\r\n {4}try \{ Unregister-ScheduledTask -TaskPath '\\' -TaskName \$legacyName -Confirm:\$false -ErrorAction Stop;/)
  assert.match(script.content, /"retire-legacy-run" \{\r\n {4}try \{ Remove-ItemProperty -Path \$runKey -Name \$legacyRunValue -ErrorAction Stop;/)
})

test('win32 spec: a double quote inside a path is refused (it would break the vbs string and the /TR line)', () => {
  assert.throws(() => watcherServiceSpec({ platform: 'win32', ...WIN, bundleDir: 'C:\\x"y' }), /quote/)
})

/** Evaluate a VBScript string expression of "literal" and ChrW(n) parts joined by &. */
function evalVbs(expr: string) {
  let out = ''
  for (const part of expr.split(' & ')) {
    const chr = /^ChrW\((\d+)\)$/.exec(part)
    if (chr) out += String.fromCharCode(Number(chr[1]))
    else if (/^"(?:[^"]|"")*"$/.test(part)) out += part.slice(1, -1).replace(/""/g, '"')
    else throw new Error(`not a vbs string part: ${part}`)
  }
  return out
}

/** Evaluate a PowerShell expression of 'literal' and [char]0xNNNN parts joined by +, optionally parenthesized. */
function evalPs(expr: string) {
  const body = expr.startsWith('(') && expr.endsWith(')') ? expr.slice(1, -1) : expr
  const parts = body.split(' + ')
  // A leading [char] would make PowerShell ADD the parts as numbers.
  assert.equal(parts[0]!.startsWith('[char]'), false, `${expr} starts with a [char]`)
  let out = ''
  for (const part of parts) {
    const chr = /^\[char\]0x([0-9A-F]{4})$/.exec(part)
    if (chr) out += String.fromCharCode(parseInt(chr[1]!, 16))
    else if (/^'(?:[^']|'')*'$/.test(part)) out += part.slice(1, -1).replace(/''/g, "'")
    else throw new Error(`not a ps string part: ${part}`)
  }
  return out
}

test('win32 spec (the agent task F7 twin): a non-ASCII profile is written as pure ASCII (WSH reads a .vbs as ANSI, PowerShell 5.1 a BOM-less .ps1 too), and decodes back to the exact paths', () => {
  // Read as ANSI, the UTF-8 bytes of these were mojibake: the watcher never
  // started, so the agent task it installs never existed either.
  const home = 'C:\\Users\\Jos\u00e9 \u0648\u0643\u064a\u0644'
  const bundleDir = `${home}\\.bgos-agent\\watcher`
  const nodePath = `${home}\\nvm\\n\u00f6de \ud83d\ude80\\node.exe`
  const spec = watcherServiceSpec({ platform: 'win32', ...WIN, home, bundleDir, nodePath })
  for (const file of spec.files) {
    const wide = [...file.content].filter((ch) => ch.charCodeAt(0) > 0x7e && ch !== '\r' && ch !== '\n')
    assert.deepEqual(wide, [], `${file.path} is pure ASCII`)
  }
  const vbs = spec.files[0]!.content.split('\r\n')
  const cd = vbs.find((l) => l.startsWith('shell.CurrentDirectory = '))!
  assert.equal(evalVbs(cd.slice('shell.CurrentDirectory = '.length)), bundleDir)
  const run = /^shell\.Run (.*), 0, True$/.exec(vbs.find((l) => l.startsWith('shell.Run '))!)![1]!
  assert.equal(evalVbs(run), `"${nodePath}" "${bundleDir}\\bin\\hoai-watcher.mjs" run`)
  const ps1 = spec.files[1]!.content.split('\r\n')
  const decl = (name: string) => ps1.find((l) => l.startsWith(`$${name} = `))!.slice(`$${name} = `.length)
  assert.equal(evalPs(decl('vbs')), `${bundleDir}\\run-hidden.vbs`)
  assert.equal(evalPs(decl('watcherScript')), `${bundleDir}\\bin\\hoai-watcher.mjs`)
})

test('unsupported platform is refused by name', () => {
  assert.throws(() => watcherServiceSpec({ platform: 'freebsd', ...POSIX }), /freebsd/)
})

// -- the service PATH carries the tools this install actually found ----------------------------

test('service PATH: the dirs where node, bun, claude, tmux, expect and git were FOUND at install come first; a host with none of them off the defaults is unchanged', () => {
  // Measured in the M6 end to end run: the watcher's sweep ran `bgos-agent install` and it died
  // with "bun not found", because the service PATH was a fixed list and bun lived elsewhere.
  // bin/bgos-agent bakes the dirs of the tools it found into its own service; so does this now.
  const found = new Set(['/opt/tools/bun/bin/bun', '/opt/tools/claude/bin/claude', '/usr/bin/expect'])
  const env = { PATH: '/opt/tools/bun/bin:/opt/tools/claude/bin:/usr/bin:/bin' }
  const exists = (p: string) => found.has(p)
  const mac = watcherServiceSpec({ ...POSIX, platform: 'darwin', nodePath: '/opt/node-22/bin/node', env, exists })
  const plist = mac.files[0]!.content
  const pathLine = plist.split('\n').find((l) => l.includes('<key>PATH</key>'))!
  assert.match(pathLine, /<string>\/opt\/node-22\/bin:\/opt\/tools\/bun\/bin:\/opt\/tools\/claude\/bin:\/home\/kc\/\.local\/bin:/)
  const linux = watcherServiceSpec({ ...POSIX, platform: 'linux', nodePath: '/opt/node-22/bin/node', env, exists })
  assert.match(linux.files[0]!.content, /Environment=PATH=\/opt\/node-22\/bin:\/opt\/tools\/bun\/bin:\/opt\/tools\/claude\/bin:\/home\/kc\/\.local\/bin:/)
  // /usr/bin (expect) is already a default: listed once, in its default place.
  assert.equal(pathLine.split('/usr/bin:').length - 1, 1)
  // Nothing found off the defaults (the fixture's node is /usr/local/bin/node): byte for byte as before.
  const plain = watcherServiceSpec({ ...POSIX, platform: 'darwin', env: {}, exists: () => false })
  assert.equal(plain.files[0]!.content, watcherServiceSpec({ ...POSIX, platform: 'darwin' }).files[0]!.content)
})

// -- installWatcherService --------------------------------------------------------------------

const NOT_LOADED = { code: 113, stderr: 'Could not find service in domain for user gui: 501' }

test('installWatcherService (darwin): mkdirs logs, reads back both names (print), writes the plist, runs bootout (rc ignored) then bootstrap then kickstart, in order', async () => {
  const spec = watcherServiceSpec({ platform: 'darwin', ...POSIX })
  const label = `ai.bgos.watcher.home-${POSIX_ID}`
  const fs = memoryFs()
  const { calls, exec } = recordingExec({ 'launchctl bootout': { code: 3, stderr: 'Boot-out failed: 3: No such process' }, 'launchctl print': NOT_LOADED })
  const result = await installWatcherService(spec, { exec, fs })
  assert.equal(result.ok, true, result.message)
  assert.equal(result.message, 'installed')
  assert.deepEqual(result.legacy, { label: 'ai.bgos.watcher', state: 'absent', home: null })
  assert.deepEqual(result.notes, [])
  assert.equal(fs.dirs.has('/home/kc/.bgos-agent/watcher/logs'), true)
  assert.equal(fs.files.get(`/home/kc/Library/LaunchAgents/${label}.plist`), spec.files[0]!.content)
  assert.equal(fs.modes.get(`/home/kc/Library/LaunchAgents/${label}.plist`), 0o644)
  assert.deepEqual(
    calls.map((c) => `${c.file} ${c.args.join(' ')}`),
    [
      `launchctl print gui/501/${label}`,
      'launchctl print gui/501/ai.bgos.watcher',
      'launchctl list',
      'dscl /Search -list /Users UniqueID',
      'dscl /Search -list /Users NFSHomeDirectory',
      `launchctl bootout gui/501/${label}`,
      `launchctl bootstrap gui/501 /home/kc/Library/LaunchAgents/${label}.plist`,
      `launchctl kickstart -k gui/501/${label}`,
      `launchctl print gui/501/${label}`,
      `launchctl print gui/501/${label}`,
    ],
  )
  assert.deepEqual(
    result.ran.map((r) => [r.args[0], r.code, r.ignored]),
    [
      ['print', 113, true],
      ['print', 113, true],
      ['list', 0, false],
      ['/Search', 0, false],
      ['/Search', 0, false],
      ['bootout', 3, true],
      ['bootstrap', 0, false],
      ['kickstart', 0, false],
      ['print', 0, false],
      ['print', 0, false],
    ],
  )
})

test('installWatcherService (darwin): a bootstrap that loses the race with the async bootout (rc 5, Input/output error) is retried, then succeeds', async () => {
  // Measured in the M6 end to end run: "Set up the watcher" on a computer whose watcher was
  // running failed at the service step with `Bootstrap failed: 5: Input/output error`, because
  // launchctl bootout returns before the old job has unloaded. bin/bgos-agent's launchd_reload
  // already retries for exactly this; the watcher's own installer did not.
  const spec = watcherServiceSpec({ platform: 'darwin', ...POSIX })
  const fs = memoryFs()
  const calls: string[] = []
  let bootstraps = 0
  const exec = async (file: string, args: readonly string[]) => {
    calls.push(`${file} ${args[0]}`)
    if (args[0] === 'print' && bootstraps >= 3) return { code: 0, stdout: 'state = running\npid = 456\n', stderr: '', error: null, timedOut: false }
    if (args[0] === 'print') return { ...NOT_LOADED, stdout: '', error: null, timedOut: false }
    if (args[0] === 'bootstrap') {
      bootstraps += 1
      if (bootstraps <= 2) return { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error', error: null, timedOut: false }
    }
    return { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
  }
  const slept: number[] = []
  const result = await installWatcherService(spec, { exec, fs, sleep: async (ms: number) => { slept.push(ms) } })
  assert.equal(result.ok, true, result.message)
  assert.deepEqual(calls, ['launchctl print', 'launchctl print', 'launchctl list', 'dscl /Search', 'dscl /Search', 'launchctl bootout', 'launchctl bootstrap', 'launchctl bootstrap', 'launchctl bootstrap', 'launchctl kickstart', 'launchctl print', 'launchctl print'])
  assert.deepEqual(slept, [500, 500, 100])
  assert.deepEqual(result.ran.filter((r) => r.args[0] === 'bootstrap').map((r) => r.code), [5, 5, 0])
})

test('installWatcherService (darwin): a bootstrap that keeps failing is reported by name after its last attempt, and nothing is started', async () => {
  const spec = watcherServiceSpec({ platform: 'darwin', ...POSIX })
  const fs = memoryFs()
  const calls: string[] = []
  const exec = async (file: string, args: readonly string[]) => {
    calls.push(`${file} ${args[0]}`)
    if (args[0] === 'print') return { ...NOT_LOADED, stdout: '', error: null, timedOut: false }
    if (args[0] === 'bootstrap') return { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error', error: null, timedOut: false }
    return { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
  }
  const result = await installWatcherService(spec, { exec, fs, sleep: async () => {} })
  assert.equal(result.ok, false)
  assert.match(result.message, /bootstrap/)
  assert.equal(calls.filter((c) => c === 'launchctl bootstrap').length, 6)
  assert.equal(calls.includes('launchctl kickstart'), false)
})

test('installWatcherService (linux): a failing START command is reported by name with the stderr line; files stay written', async () => {
  const spec = watcherServiceSpec({ platform: 'linux', ...POSIX })
  const fs = memoryFs()
  const { calls, exec } = recordingExec({
    'systemctl --user': { code: 0 },
    'loginctl enable-linger': { code: 1, stderr: 'Could not enable linger: Access denied' },
  })
  // Make only the restart fail: same file + first arg as the others, so key on the full argv.
  // Neither name is loaded: `systemctl --user show` answers LoadState=not-found.
  const unit = `bgos-watcher-home-${POSIX_ID}`
  const failingExec = async (file: string, args: readonly string[]) => {
    if (file === 'systemctl' && args[1] === 'show') {
      calls.push({ file, args: [...args] })
      return { code: 0, stdout: 'LoadState=not-found\nActiveState=inactive\nFragmentPath=\n', stderr: '', error: null, timedOut: false }
    }
    if (file === 'systemctl' && args[1] === 'restart') {
      calls.push({ file, args: [...args] })
      return { code: 5, stdout: '', stderr: `Failed to restart ${unit}.service: Unit not found.\nmore`, error: null, timedOut: false }
    }
    return exec(file, args)
  }
  const result = await installWatcherService(spec, { exec: failingExec, fs })
  assert.equal(result.ok, false)
  assert.equal(
    result.message,
    `systemctl --user restart ${unit} failed (rc 5): Failed to restart ${unit}.service: Unit not found.`,
  )
  assert.equal(fs.files.has(`/home/kc/.config/systemd/user/${unit}.service`), true)
  const show = '--user show --property=LoadState,ActiveState,FragmentPath,WorkingDirectory,Environment'
  assert.deepEqual(
    calls.map((c) => `${c.file} ${c.args.join(' ')}`),
    [
      `systemctl ${show} ${unit}`,
      `systemctl ${show} bgos-watcher`,
      'systemctl --user list-unit-files --no-legend --no-pager bgos-watcher*.service',
      'systemctl list-units --no-legend --no-pager --plain user@*.service',
      'getent passwd',
      'systemctl --user daemon-reload',
      `systemctl --user enable --now ${unit}`,
      'loginctl enable-linger kc',
      `systemctl --user restart ${unit}`,
    ],
  )
  // The best-effort linger failure was recorded as ignored, not fatal.
  assert.deepEqual(result.ran.find((r) => r.args[0] === 'enable-linger'), { file: 'loginctl', args: ['enable-linger', 'kc'], code: 1, ignored: true })
})

/** A task-script exec keyed on `-Action <action>`: probes say nothing is registered, `fail` names the actions that fail. */
function taskScriptExec(fail: Record<string, { code: number; stdout?: string }> = {}) {
  const actions: string[] = []
  const exec = async (_file: string, args: readonly string[]) => {
    const action = args[args.indexOf('-Action') + 1]!
    actions.push(action)
    const hit = fail[action]
    if (hit) return { code: hit.code, stdout: hit.stdout ?? '', stderr: '', error: null, timedOut: false }
    const stdout = ['probe', 'probe-legacy'].includes(action) ? 'task absent\r\nrun absent\r\n' : ''
    return { code: 0, stdout, stderr: '', error: null, timedOut: false }
  }
  return { actions, exec }
}

test('installWatcherService (win32): writes the vbs + task script, reads back both names, registers then starts; a refused install stops before start', async () => {
  const spec = watcherServiceSpec({ platform: 'win32', ...WIN })
  const fs = memoryFs()
  const refused = taskScriptExec({ install: { code: 1, stdout: 'run key refused: Access is denied.' } })
  const result = await installWatcherService(spec, { exec: refused.exec, fs })
  assert.equal(result.ok, false)
  assert.match(result.message, /-Action install failed \(rc 1\): run key refused: Access is denied\./)
  assert.deepEqual(refused.actions, ['probe', 'probe-legacy', 'probe-others', 'install'])
  assert.equal(fs.files.get('C:\\Users\\kc\\.bgos-agent\\watcher\\run-hidden.vbs'), spec.files[0]!.content)
  assert.equal(fs.files.get('C:\\Users\\kc\\.bgos-agent\\watcher\\install-task.ps1'), spec.files[1]!.content)
  const fine = taskScriptExec()
  const ok = await installWatcherService(spec, { exec: fine.exec, fs })
  assert.equal(ok.ok, true, ok.message)
  assert.deepEqual(fine.actions, ['probe', 'probe-legacy', 'probe-others', 'install', 'stop', 'start'])
})

test('installWatcherService: a spawn failure (command not found) is reported, never thrown; with no readable record nothing is installed', async () => {
  const spec = watcherServiceSpec({ platform: 'linux', ...POSIX })
  const calls: string[] = []
  const exec = async (_file: string, args: readonly string[]) => {
    calls.push(args[1]!)
    return { code: null, stdout: '', stderr: '', error: 'spawn systemctl ENOENT', timedOut: false }
  }
  const result = await installWatcherService(spec, { exec, fs: memoryFs() })
  assert.equal(result.ok, false)
  assert.equal(
    result.message,
    `refused: which HOME the systemd unit "bgos-watcher-home-${POSIX_ID}" belongs to could not be read (systemctl --user show --property=LoadState,ActiveState,FragmentPath,WorkingDirectory,Environment bgos-watcher-home-${POSIX_ID} failed (rc null): spawn systemctl ENOENT); nothing was changed`,
  )
  assert.deepEqual(calls, ['show'])
})

test('installWatcherService: a file write failure is reported before any command that changes anything runs (only the read-only probes ran)', async () => {
  const spec = watcherServiceSpec({ platform: 'linux', ...POSIX })
  const fs = memoryFs()
  fs.writeFile = () => {
    throw new Error('EACCES: permission denied')
  }
  const { calls, exec } = recordingExec({ 'systemctl --user': { code: 0, stdout: 'LoadState=not-found\n' } })
  const result = await installWatcherService(spec, { exec, fs })
  assert.equal(result.ok, false)
  assert.match(result.message, /write .*bgos-watcher-home-[0-9a-f]{8}\.service failed: EACCES/)
  assert.deepEqual(calls.map((c) => c.args[1] ?? c.args[0]), ['show', 'show', 'list-unit-files', '--no-legend', 'passwd'])
})

// -- uninstallWatcherService ------------------------------------------------------------------

test('uninstallWatcherService: stop + uninstall commands (failures recorded, never fatal), then service files removed', async () => {
  const spec = watcherServiceSpec({ platform: 'linux', ...POSIX })
  const unit = `bgos-watcher-home-${POSIX_ID}`
  const fs = memoryFs({ [`/home/kc/.config/systemd/user/${unit}.service`]: 'x' })
  const calls: string[] = []
  const exec = async (_file: string, args: readonly string[]) => {
    calls.push(args.join(' '))
    if (args[1] === 'show') return { code: 0, stdout: 'LoadState=not-found\n', stderr: '', error: null, timedOut: false }
    return { code: 5, stdout: '', stderr: 'not loaded', error: null, timedOut: false }
  }
  const result = await uninstallWatcherService(spec, { exec, fs })
  assert.equal(result.ok, true)
  const show = '--user show --property=LoadState,ActiveState,FragmentPath,WorkingDirectory,Environment'
  assert.deepEqual(calls, [`${show} ${unit}`, `--user stop ${unit}`, `--user disable --now ${unit}`, '--user daemon-reload', `${show} bgos-watcher`])
  assert.equal(fs.files.has(`/home/kc/.config/systemd/user/${unit}.service`), false)
  assert.deepEqual(result.removed, [`/home/kc/.config/systemd/user/${unit}.service`])
})

// -- credentials ---------------------------------------------------------------------------------

const CREDS = { pairingId: 77, token: 'bgp_' + 'a'.repeat(40), backendUrl: 'https://api.example.test/api/v1', machineId: '0f3b3c1e-7d3a-4d0c-9a4c-1f2e3d4c5b6a' }

test('writeWatcherCredentials: exact JSON, mode 0600, returns the path; readWatcherCredentials round trips', () => {
  const fs = memoryFs()
  const path = writeWatcherCredentials('/home/kc', CREDS, fs)
  assert.equal(path, '/home/kc/.bgos-agent/watcher/credentials.json')
  assert.equal(fs.files.get(path), `${JSON.stringify(CREDS, null, 2)}\n`)
  assert.equal(fs.modes.get(path), 0o600)
  assert.deepEqual(readWatcherCredentials('/home/kc', fs), CREDS)
})

test('writeWatcherCredentials: refuses incomplete credentials (no half-written secret file)', () => {
  const fs = memoryFs()
  assert.throws(() => writeWatcherCredentials('/home/kc', { ...CREDS, token: '' }, fs), /token/)
  assert.throws(() => writeWatcherCredentials('/home/kc', { ...CREDS, backendUrl: '' }, fs), /backendUrl/)
  assert.throws(() => writeWatcherCredentials('/home/kc', { ...CREDS, machineId: '' }, fs), /machineId/)
  assert.throws(() => writeWatcherCredentials('/home/kc', { ...CREDS, pairingId: 'x' }, fs), /pairingId/)
  assert.equal(fs.files.size, 0)
})

test('readWatcherCredentials: null for absent, junk, or incomplete; a numeric-string pairingId is kept as given', () => {
  assert.equal(readWatcherCredentials('/home/kc', memoryFs()), null)
  assert.equal(readWatcherCredentials('/home/kc', memoryFs({ '/home/kc/.bgos-agent/watcher/credentials.json': 'junk' })), null)
  assert.equal(
    readWatcherCredentials('/home/kc', memoryFs({ '/home/kc/.bgos-agent/watcher/credentials.json': JSON.stringify({ ...CREDS, token: 1 }) })),
    null,
  )
  assert.deepEqual(
    readWatcherCredentials('/home/kc', memoryFs({ '/home/kc/.bgos-agent/watcher/credentials.json': JSON.stringify({ ...CREDS, pairingId: '77' }) })),
    { ...CREDS, pairingId: '77' },
  )
})

test('applyWin32CredentialsAcl: the exact icacls argv from bgos-pair (inheritance:r + grant:r user:F), reported honestly', async () => {
  const { calls, exec } = recordingExec()
  const ok = await applyWin32CredentialsAcl('C:\\Users\\kc\\.bgos-agent\\watcher\\credentials.json', { username: 'kc', exec })
  assert.deepEqual(ok, { ok: true, message: 'locked to your Windows user' })
  assert.deepEqual(calls, [
    { file: 'icacls', args: ['C:\\Users\\kc\\.bgos-agent\\watcher\\credentials.json', '/inheritance:r', '/grant:r', 'kc:F'] },
  ])
  const denied = recordingExec({ icacls: { code: 5, stderr: 'Access is denied.' } })
  const bad = await applyWin32CredentialsAcl('C:\\x', { username: 'kc', exec: denied.exec })
  assert.equal(bad.ok, false)
  assert.match(bad.message, /UNPROTECTED.*Access is denied/)
  const noUser = await applyWin32CredentialsAcl('C:\\x', { username: '', exec })
  assert.equal(noUser.ok, false)
  assert.match(noUser.message, /UNPROTECTED/)
})

// -- the user's own directories lead the service PATH (board row 84296679) ----------------------

test('servicePath: ~/.local/bin and ~/.bun/bin come before /usr/local/bin, so a stale system claude never shadows the native one', () => {
  // kc-server, 2026-10-12: /usr/local/bin/claude 2.1.22 sat ahead of ~/.local/bin/claude, the
  // keep-alive reinstall baked it, and five agents crash-looped about 420 times.
  const parts = servicePath('/home/kc').split(':')
  assert.ok(parts.indexOf('/home/kc/.local/bin') >= 0)
  assert.ok(parts.indexOf('/home/kc/.local/bin') < parts.indexOf('/usr/local/bin'))
  assert.ok(parts.indexOf('/home/kc/.bun/bin') < parts.indexOf('/usr/local/bin'))
  assert.ok(parts.indexOf('/usr/local/bin') < parts.indexOf('/usr/bin'))
})

test('servicePath: a directory is listed once even when it is found and is also a default', () => {
  const parts = servicePath('/home/kc', ['/home/kc/.local/bin', '/usr/local/bin', '/opt/x/bin']).split(':')
  assert.equal(new Set(parts).size, parts.length)
  assert.equal(parts[0], '/opt/x/bin')
})

// -- the baked PATH is correct for its OS (board row 84296679, Nicole: /opt/homebrew/bin on Linux) --------------

test('servicePath: /opt/homebrew/bin is on a macOS service PATH and never on a Linux one', () => {
  assert.ok(servicePath('/home/kc', [], 'darwin').split(':').includes('/opt/homebrew/bin'))
  assert.equal(servicePath('/home/kc', [], 'linux').split(':').includes('/opt/homebrew/bin'), false)
  // The user's own and the shared system directories are on both.
  for (const platform of ['darwin', 'linux']) {
    const parts = servicePath('/home/kc', [], platform).split(':')
    for (const dir of ['/home/kc/.local/bin', '/usr/local/bin', '/usr/bin', '/bin']) assert.ok(parts.includes(dir), `${platform} ${dir}`)
  }
})

test('the watcher unit carries the PATH of its own OS: the launchd plist keeps Homebrew, the systemd unit has none', () => {
  const mac = watcherServiceSpec({ ...POSIX, platform: 'darwin' }).files[0]!.content
  assert.match(mac, /<key>PATH<\/key><string>[^<]*\/opt\/homebrew\/bin/)
  const linux = watcherServiceSpec({ ...POSIX, platform: 'linux' }).files[0]!.content
  const line = linux.split('\n').find((l) => l.startsWith('Environment=PATH='))!
  assert.ok(line, 'the systemd unit sets PATH')
  assert.doesNotMatch(line, /\/opt\/homebrew\/bin/)
})

test('Reinstall waits for the registered launchd job to disappear before bootstrap', async () => {
  const spec = watcherServiceSpec({ platform: 'darwin', ...POSIX })
  let unloading = false, remaining = 2, starts = 0
  const exec = async (_file: string, args: readonly string[]) => {
    if (args[0] === 'print') {
      const present = args[1]?.endsWith(spec.label) && (starts > 0 || !unloading || remaining-- > 0)
      return { code: present ? 0 : 113, stdout: present ? 'state = running\npid = ' + (123 + starts) + '\npath = ' + spec.files[0]!.path : '' }
    }
    if (args[0] === 'bootout') unloading = true
    if (args[0] === 'bootstrap') {
      starts++
      assert.ok(unloading && remaining < 0, 'new service started before the old job exited')
    }
    return { code: 0, stdout: '' }
  }
  const result = await installWatcherService(spec, { fs: memoryFs({ [spec.files[0]!.path]: spec.files[0]!.content }), exec: exec as any, sleep: async () => {} })
  assert.ok(result.ok, result.message)
  assert.equal(starts, 1)
})

test('A Windows task stop failure prevents replacement dispatch', async () => {
  const spec = watcherServiceSpec({ platform: 'win32', ...WIN })
  const host = taskScriptExec({ stop: { code: 1, stdout: 'still running' } })
  const result = await installWatcherService(spec, { fs: memoryFs(), exec: host.exec })
  assert.equal(result.ok, false)
  assert.equal(host.actions.includes('start'), false)
})
