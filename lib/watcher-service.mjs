/**
 * watcher-service: the always-on OS service that keeps the per-machine
 * watcher (bin/hoai-watcher.mjs run) alive across reboots and crashes, plus
 * the watcher's own credentials file.
 *
 * Per platform (design 1.5 / 7.5), mirroring the per-agent service shapes in
 * bin/bgos-agent so an operator sees one familiar pattern:
 *   darwin  ~/Library/LaunchAgents/ai.bgos.watcher.plist, KeepAlive +
 *           RunAtLoad, ProgramArguments [node, <bundle>/bin/hoai-watcher.mjs,
 *           run]; install = launchctl bootout (rc ignored) then bootstrap,
 *           start = kickstart -k
 *   linux   ~/.config/systemd/user/bgos-watcher.service, Restart=always,
 *           RestartSec=5; install = daemon-reload, enable --now, plus a
 *           best-effort loginctl enable-linger so it survives logout
 *   win32   a logon Scheduled Task "HOAI Watcher" running wscript.exe //B
 *           <bundle>\run-hidden.vbs, which starts node hidden (no console);
 *           registered through the Task Scheduler API from a generated
 *           <bundle>\install-task.ps1 (Register-ScheduledTask works
 *           unelevated; schtasks /SC ONLOGON is admin-only), falling back to
 *           the per-user Run key. PATH independent: the absolute node path recorded
 *           at install time is baked into every service file.
 *
 * Scoped to the HOME it was installed from (board row dfafdfb6). Every name the
 * service is known by carries `home-<id>`, the first 8 hex chars of the SHA-256
 * of the normalized HOME (watcherHomeId): "HOAI Watcher home-<id>",
 * ai.bgos.watcher.home-<id>, bgos-watcher-home-<id>, HOAIWatcher-home-<id>. The
 * names used to be fixed per user account, so an install from a scratch HOME (a
 * test rig's daemon, BGOS #2432) or any second install replaced or stopped the
 * owner's real watcher: Register-ScheduledTask -Force, launchctl bootout,
 * systemctl restart. The registration records its HOME (the task description,
 * the launcher's pinned USERPROFILE, the plist and unit HOME), and before acting
 * the runners read that record back through the injected exec (probe): a
 * registration under this HOME's own name that records another HOME is refused,
 * never replaced or removed. A registration under the OLD unscoped name (0.69.x
 * and earlier) is renamed in place when it records this HOME, with no moment
 * without a registration on Windows and Linux and a rollback on macOS (see
 * installWatcherService). A pre-lock registration belonging to another HOME
 * blocks activation until its owner upgrades it.
 *
 * Side by side installs (design section 4): HOAI_SERVICE_NAMESPACE, read from
 * the env (validated ^[a-z0-9]{1,16}$, anything else means unset), moves every
 * name the service is known by into the namespace: ai.bgos.watcher.<ns>,
 * bgos-watcher-<ns>, "HOAI Watcher (<ns>)" and the Run key value. launchd
 * labels share ONE gui/<uid> domain and systemd --user units ONE user manager,
 * so before the HOME id a staging install (or the end to end proof of design
 * section 11) under a sandboxed HOME booted out the LIVE watcher with its very
 * first `launchctl bootout` unless it set a namespace; the HOME id now keeps
 * them apart by itself, and the namespace still does. The service env carries
 * the variable, so a reinstall from inside the namespaced watcher stays
 * namespaced. Unset, the namespace adds nothing (test/watcher-service.test.ts).
 * The namespace and the HOME id compose: "HOAI Watcher (<ns>) home-<id>".
 *
 * The spec builder is PURE (exact file contents + argv, table-tested); the
 * runners take an injected exec + fs so install/uninstall are testable with
 * a recording exec. Commands flagged ignoreFailure are best effort (a bootout
 * of a not-loaded label, enable-linger without polkit rights); any other
 * non-zero exit stops the ladder and is reported by name, never thrown.
 *
 * Plain JavaScript, node >= 18 builtins only, import-safe.
 */

import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { posix as posixPath, win32 as win32Path } from 'node:path'

import { assertWatcherBundleComplete, bundleFingerprint, joinDir, nodeExec, nodeFs, parseBundleManifest, stagedPublication, stageWatcherBundle, watcherHome, watcherInstallationRecordPath as journalPath, watcherInstallationResultPath as resultPath } from './watcher-bundle.mjs'
import { trySupervisorLock, withInstallationLock } from '../bin/hoai-watcher.mjs'
import { psString, vbsString } from './win32-script-text.mjs'

export const WATCHER_LAUNCHD_LABEL = 'ai.bgos.watcher'
export const WATCHER_SYSTEMD_UNIT = 'bgos-watcher'
export const WATCHER_TASK_NAME = 'HOAI Watcher'
export const WATCHER_HIDDEN_LAUNCHER_FILE = 'run-hidden.vbs'
/** The generated PowerShell task script (install / start / stop / uninstall / status). */
export const WATCHER_TASK_SCRIPT_FILE = 'install-task.ps1'
/** The per-user Run key value of the win32 fallback (Register-ScheduledTask refused). */
export const WATCHER_RUN_VALUE = 'HOAIWatcher'
/** Side by side installs: the env variable that namespaces every service name. */
export const SERVICE_NAMESPACE_ENV = 'HOAI_SERVICE_NAMESPACE'
/** Every name carries `home-<id>`; a namespace never holds a '-', so no scoped name can equal an old one. */
export const HOME_ID_PREFIX = 'home-'
/** The win32 task description; the HOME follows it (read back by recordedHomes). */
export const TASK_DESCRIPTION_PREFIX = 'HOAI per-machine watcher, installed from home='
export const CREDENTIALS_FILE_NAME = 'credentials.json'
export const CREDENTIALS_FILE_MODE = 0o600

/**
 * @typedef {{ file: string, args: string[], ignoreFailure: boolean, retry?: { attempts: number, delayMs: number } }} ServiceCommand
 * @typedef {{
 *   label: string,
 *   runValue?: string,
 *   probeCommand: ServiceCommand,
 *   retire: Record<string, ServiceCommand>,
 *   disableCommands?: ServiceCommand[],
 *   restoreCommands: ServiceCommand[],
 *   files: string[],
 * }} LegacyServiceSpec
 * @typedef {{
 *   kind: 'launchd' | 'systemd' | 'schtasks',
 *   platform: string,
 *   label: string,
 *   runValue?: string,
 *   home: string,
 *   homeId: string,
 *   uid: number | null,
 *   activation?: object,
 *   bundleDir: string,
 *   dirs: string[],
 *   files: Array<{ path: string, content: string, mode: number | null, role: 'service' | 'launcher' | 'script' }>,
 *   probeCommand: ServiceCommand,
 *   inventoryCommand: ServiceCommand,
 *   registerCommands: ServiceCommand[],
 *   unregisterCommands: ServiceCommand[],
 *   swapCommands?: ServiceCommand[],
 *   renameDropIn?: { path: string, content: string },
 *   installCommands: ServiceCommand[],
 *   startCommands: ServiceCommand[],
 *   stopCommands: ServiceCommand[],
 *   uninstallCommands: ServiceCommand[],
 *   statusCommands: ServiceCommand[],
 *   legacy: LegacyServiceSpec,
 * }} WatcherServiceSpec
 * @typedef {{ label: string, state: 'absent' | 'own' | 'migrated' | 'removed' | 'foreign' | 'unknown', home: string | null }} LegacyOutcome
 */

/** @typedef {{ pairingId: number | string, token: string, backendUrl: string, machineId: string }} WatcherCredentials */

// -- Small helpers ----------------------------------------------------------------

/**
 * The service namespace from the env, or '' when unset. Validated strictly
 * (^[a-z0-9]{1,16}$, no trimming): the value is spliced into a launchd label, a
 * systemd unit name, a task name and a registry value, and an invalid one is
 * treated as UNSET rather than repaired, because a guessed name is how a
 * staging install would end up addressing the live service.
 * @param {Record<string, string | undefined> | undefined} [env]
 * @returns {string}
 */
export function serviceNamespace(env = process.env) {
  const raw = env?.[SERVICE_NAMESPACE_ENV]
  return typeof raw === 'string' && /^[a-z0-9]{1,16}$/.test(raw) ? raw : ''
}

/**
 * A HOME as one string per directory, for hashing and comparing: whitespace
 * trimmed, '.' and '..' and doubled separators resolved, no trailing separator,
 * and on win32 (case-insensitive, either separator) backslashes and lower case.
 * Lexical on purpose: it is pure (the spec builder is), and a symlinked HOME is
 * then another spelling with its own name, which never replaces anything.
 * @param {string} home
 * @param {string} platform
 * @returns {string}
 */
export function canonicalHome(home, platform) {
  const raw = String(home ?? '').trim()
  if (!raw) return ''
  if (platform === 'win32') {
    let path = win32Path.normalize(raw.replace(/\//g, '\\')).replace(/\\+$/, '')
    if (/^[A-Za-z]:$/.test(path)) path += '\\'
    return path.toLowerCase()
  }
  const path = posixPath.normalize(raw)
  return path.length > 1 ? path.replace(/\/+$/, '') : path
}

/**
 * The stable id of the HOME a watcher service was installed from: the first 8
 * hex chars of the SHA-256 of canonicalHome. It is what every service name
 * carries, so two HOMEs on one user account never address the same service.
 * @param {string} home
 * @param {string} platform
 * @returns {string}
 */
export function watcherHomeId(home, platform) {
  return createHash('sha256').update(canonicalHome(home, platform), 'utf8').digest('hex').slice(0, 8)
}

/**
 * Every name the watcher service is known by, for a namespace and a HOME id.
 * Without a HOME id these are the OLD names, exactly as 0.69.x and earlier
 * registered them: what a same-HOME upgrade renames, and what this HOME must
 * otherwise never touch. With one, each name carries `home-<id>`.
 * @param {string} [namespace]
 * @param {string} [homeId]
 * @returns {{ namespace: string, homeId: string, launchdLabel: string, systemdUnit: string, taskName: string, runValue: string }}
 */
export function watcherServiceNames(namespace = '', homeId = '') {
  const ns = serviceNamespace({ [SERVICE_NAMESPACE_ENV]: namespace })
  const id = /^[0-9a-f]{8}$/.test(String(homeId ?? '')) ? String(homeId) : ''
  const base = ns
    ? {
        launchdLabel: `${WATCHER_LAUNCHD_LABEL}.${ns}`,
        systemdUnit: `${WATCHER_SYSTEMD_UNIT}-${ns}`,
        taskName: `${WATCHER_TASK_NAME} (${ns})`,
        runValue: `${WATCHER_RUN_VALUE}-${ns}`,
      }
    : { launchdLabel: WATCHER_LAUNCHD_LABEL, systemdUnit: WATCHER_SYSTEMD_UNIT, taskName: WATCHER_TASK_NAME, runValue: WATCHER_RUN_VALUE }
  if (!id) return { namespace: ns, homeId: '', ...base }
  const scope = `${HOME_ID_PREFIX}${id}`
  return {
    namespace: ns,
    homeId: id,
    launchdLabel: `${base.launchdLabel}.${scope}`,
    systemdUnit: `${base.systemdUnit}-${scope}`,
    taskName: `${base.taskName} ${scope}`,
    runValue: `${base.runValue}-${scope}`,
  }
}

export function xmlEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function command(file, args, ignoreFailure = false, retry = null) {
  return { file, args: [...args], ignoreFailure, ...(retry ? { retry: { ...retry } } : {}) }
}

/**
 * launchctl bootout returns before the old job has unloaded, so a bootstrap right behind it can
 * fail with `Bootstrap failed: 5: Input/output error` while the label is still registered.
 * Measured in the M6 end to end run (2026-10-07): "Set up the watcher" on a computer whose
 * watcher was running failed at the service step, every time. bin/bgos-agent's launchd_reload
 * has retried for exactly this since it was written; this is the same rule for the watcher:
 * up to 6 attempts, 500 ms apart (about the 3 s an unload takes in practice).
 */
export const LAUNCHD_BOOTSTRAP_RETRY = Object.freeze({ attempts: 6, delayMs: 500 })

/**
 * The PATH a headless service needs to find node, bun, hoai and the claude CLI.
 *
 * `found` are the directories where the installing process actually found its tools
 * (toolDirsFromPath). They go FIRST, ahead of the fixed defaults. Measured in the M6 end to
 * end run (2026-10-07): the keep-alive sweep runs `bgos-agent install` under THIS PATH, and with
 * bun outside the fixed list it died with "bun not found", so the agent never got its
 * supervisor. bin/bgos-agent has always baked the dirs of the tools it found into its own
 * service; the watcher's service now does the same. A dir already in the defaults is listed
 * once, in its default place, so a host with nothing off the defaults is byte for byte as before.
 *
 * `platform` ('darwin', 'linux', 'win32') drops what only exists on another OS: Homebrew's
 * /opt/homebrew/bin is left off a Linux unit. Omitted keeps the full list.
 * @param {string} home
 * @param {readonly string[]} [found]
 * @param {string | null} [platform]
 * @returns {string}
 */
export function servicePath(home, found = [], platform = null) {
  // The user's own directories come BEFORE the system ones. ~/.local/bin is where Claude
  // Code's native installer puts `claude` and keeps it updated; a stale /usr/local/bin/claude
  // (2.1.22 on kc-server) used to sit ahead of it, the keep-alive reinstall baked THAT one
  // and five agents crash-looped about 420 times (board row 84296679, 2026-10-12).
  const defaults = [
    joinDir(joinDir(home, '.local'), 'bin'),
    joinDir(joinDir(home, '.bun'), 'bin'),
    '/usr/local/bin',
    // Homebrew's prefix is a macOS directory: on a Linux unit it is noise that
    // names a path that cannot exist (board row 84296679, Nicole, kc-server).
    ...(platform === 'linux' || platform === 'win32' ? [] : ['/opt/homebrew/bin']),
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ]
  const extra = []
  for (const dir of Array.isArray(found) ? found : []) {
    const value = String(dir ?? '').trim().replace(/\/+$/, '')
    if (!value || value.includes(':') || defaults.includes(value) || extra.includes(value)) continue
    extra.push(value)
  }
  return [...extra, ...defaults].join(':')
}

/** The tools a supervisor install needs, looked up the way a shell would. */
export const SERVICE_TOOLS = Object.freeze(['bun', 'claude', 'tmux', 'expect', 'git'])

/**
 * The directories (first PATH hit per tool) where the installing process finds the tools a
 * supervisor install needs, the node dir first. Pure apart from the injected exists.
 * @param {{ nodePath?: string, pathVar?: string, exists?: (p: string) => boolean }} input
 * @returns {string[]}
 */
export function toolDirsFromPath({ nodePath = '', pathVar = '', exists = defaultExists } = {}) {
  const dirs = []
  const nodeDir = String(nodePath ?? '').replace(/\/[^/]*$/, '')
  if (nodeDir && nodeDir.startsWith('/')) dirs.push(nodeDir)
  const entries = String(pathVar ?? '').split(':').map((d) => d.trim()).filter((d) => d.startsWith('/'))
  for (const tool of SERVICE_TOOLS) {
    const hit = entries.find((dir) => {
      try {
        return exists(`${dir.replace(/\/+$/, '')}/${tool}`) === true
      } catch {
        return false
      }
    })
    if (hit && !dirs.includes(hit)) dirs.push(hit)
  }
  return dirs
}

function defaultExists(path) {
  try {
    return existsSync(path)
  } catch {
    return false
  }
}

export function watcherScriptPath(bundleDir) {
  return joinDir(joinDir(bundleDir, 'bin'), 'hoai-watcher.mjs')
}

// -- Spec builders --------------------------------------------------------------------

function launchdSpec({ home, nodePath, bundleDir, uid, username, names, legacyNames, toolDirs = [] }) {
  if (uid === null || uid === undefined || !Number.isInteger(uid) || uid < 0) {
    throw new Error('watcherServiceSpec: darwin needs the numeric uid (launchctl gui/<uid> domain)')
  }
  const label = names.launchdLabel
  const agentsDir = joinDir(joinDir(home, 'Library'), 'LaunchAgents')
  const plistPath = joinDir(agentsDir, `${label}.plist`)
  const logsDir = joinDir(bundleDir, 'logs')
  const user = String(username ?? '').trim()
  const content = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key><string>${label}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${xmlEscape(nodePath)}</string>`,
    `    <string>${xmlEscape(watcherScriptPath(bundleDir))}</string>`,
    '    <string>run</string>',
    '  </array>',
    `  <key>WorkingDirectory</key><string>${xmlEscape(bundleDir)}</string>`,
    '  <key>RunAtLoad</key><true/>',
    '  <key>KeepAlive</key><true/>',
    '  <key>ThrottleInterval</key><integer>10</integer>',
    '  <key>ProcessType</key><string>Background</string>',
    `  <key>StandardOutPath</key><string>${xmlEscape(joinDir(logsDir, 'service.out.log'))}</string>`,
    `  <key>StandardErrorPath</key><string>${xmlEscape(joinDir(logsDir, 'service.err.log'))}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>HOAI_HELPER_LOCK_PROTOCOL</key><string>1</string>',
    `    <key>PATH</key><string>${xmlEscape(servicePath(home, toolDirs, 'darwin'))}</string>`,
    `    <key>HOME</key><string>${xmlEscape(home)}</string>`,
    ...(user ? [`    <key>USER</key><string>${xmlEscape(user)}</string>`, `    <key>LOGNAME</key><string>${xmlEscape(user)}</string>`] : []),
    ...(names.namespace ? [`    <key>${SERVICE_NAMESPACE_ENV}</key><string>${names.namespace}</string>`] : []),
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
  const target = `gui/${uid}/${label}`
  const legacyTarget = `gui/${uid}/${legacyNames.launchdLabel}`
  const legacyPlist = joinDir(agentsDir, `${legacyNames.launchdLabel}.plist`)
  return {
    kind: 'launchd',
    label,
    bundleDir,
    dirs: [logsDir],
    files: [{ path: plistPath, content, mode: 0o644, role: 'service' }],
    // `launchctl print` names the plist the job was loaded from, its HOME and its program.
    probeCommand: command('launchctl', ['print', target], true),
    inventoryCommand: command('launchctl', ['list']),
    // launchd has no "registered, not started": a bootstrap loads AND (RunAtLoad) starts the job.
    registerCommands: [],
    unregisterCommands: [command('launchctl', ['bootout', target], true)],
    installCommands: [
      command('launchctl', ['bootout', target], true),
      command('launchctl', ['bootstrap', `gui/${uid}`, plistPath], false, LAUNCHD_BOOTSTRAP_RETRY),
    ],
    startCommands: [command('launchctl', ['kickstart', '-k', target])],
    stopCommands: [command('launchctl', ['bootout', target], true)],
    uninstallCommands: [command('launchctl', ['bootout', target], true)],
    statusCommands: [command('launchctl', ['print', target], true)],
    legacy: {
      label: legacyNames.launchdLabel,
      probeCommand: command('launchctl', ['print', legacyTarget], true),
      retire: { job: command('launchctl', ['bootout', legacyTarget]) },
      restoreCommands: [command('launchctl', ['bootstrap', `gui/${uid}`, legacyPlist], false, LAUNCHD_BOOTSTRAP_RETRY)],
      // In ~/Library/LaunchAgents it would load again at the next login, beside the renamed job.
      files: [legacyPlist],
    },
  }
}

/**
 * One `Environment=` line. systemd splits an unquoted assignment at whitespace, so a HOME with a
 * space ("/home/k c") loaded as HOME=/home/k: the whole assignment is quoted when it holds any.
 * Anything else is the line it always was.
 */
function unitEnvironment(key, value) {
  const assignment = `${key}=${value}`
  return /\s/.test(assignment) ? `Environment="${assignment.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : `Environment=${assignment}`
}

function systemdSpec({ home, nodePath, bundleDir, username, names, legacyNames, toolDirs = [] }) {
  const unit = names.systemdUnit
  const unitDir = joinDir(joinDir(joinDir(home, '.config'), 'systemd'), 'user')
  const unitPath = joinDir(unitDir, `${unit}.service`)
  const legacyUnit = legacyNames.systemdUnit
  const logsDir = joinDir(bundleDir, 'logs')
  const user = String(username ?? '').trim()
  const content = [
    '[Unit]',
    `Description=HOAI per-machine watcher (${unit})`,
    'StartLimitIntervalSec=0',
    '',
    '[Service]',
    'Type=exec',
    `WorkingDirectory=${bundleDir}`,
    `ExecStart="${nodePath}" "${watcherScriptPath(bundleDir)}" run`,
    'Restart=always',
    'RestartSec=5',
    unitEnvironment('PATH', servicePath(home, toolDirs, 'linux')),
    'Environment=HOAI_HELPER_LOCK_PROTOCOL=1',
    unitEnvironment('HOME', home),
    ...(user ? [unitEnvironment('USER', user), unitEnvironment('LOGNAME', user)] : []),
    ...(names.namespace ? [unitEnvironment(SERVICE_NAMESPACE_ENV, names.namespace)] : []),
    'StandardOutput=journal',
    'StandardError=journal',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n')
  const show = (name) => command('systemctl', ['--user', 'show', '--property=LoadState,ActiveState,FragmentPath,WorkingDirectory,Environment', name], true)
  return {
    kind: 'systemd',
    label: unit,
    bundleDir,
    dirs: [logsDir],
    files: [{ path: unitPath, content, mode: 0o644, role: 'service' }],
    // The LOADED unit's record (FragmentPath, WorkingDirectory, Environment HOME), never the file this install is about to write.
    probeCommand: show(unit),
    inventoryCommand: command('systemctl', ['--user', 'list-unit-files', '--no-legend', '--no-pager', 'bgos-watcher*.service']),
    // Enabled (starts at the next login) but not started: a rename registers the new unit before the old one goes.
    registerCommands: [command('systemctl', ['--user', 'daemon-reload']), command('systemctl', ['--user', 'enable', unit])],
    unregisterCommands: [command('systemctl', ['--user', 'disable', '--now', unit], true)],
    // The rename's swap is ONE job of the user manager: with renameDropIn in place, starting the new
    // unit stops the old one first (Conflicts= + After=). The manager finishes it even when the
    // caller dies on the way, as one that runs inside the old unit's cgroup does (an agent the
    // watcher started on the recipe tier, lib/watcher-core.mjs cgroupCotenants).
    swapCommands: [command('systemctl', ['--user', 'start', unit])],
    renameDropIn: {
      path: joinDir(joinDir(unitDir, `${unit}.service.d`), 'hoai-rename.conf'),
      content: ['# Written by lib/watcher-service.mjs for the rename from the old unit; removed once it is done.', '[Unit]', `Conflicts=${legacyUnit}.service`, `After=${legacyUnit}.service`, ''].join('\n'),
    },
    installCommands: [
      command('systemctl', ['--user', 'daemon-reload']),
      command('systemctl', ['--user', 'enable', '--now', unit]),
      ...(user ? [command('loginctl', ['enable-linger', user], true)] : []),
    ],
    startCommands: [command('systemctl', ['--user', 'restart', unit])],
    stopCommands: [command('systemctl', ['--user', 'stop', unit], true)],
    uninstallCommands: [
      command('systemctl', ['--user', 'disable', '--now', unit], true),
      command('systemctl', ['--user', 'daemon-reload'], true),
    ],
    statusCommands: [command('systemctl', ['--user', 'is-active', unit], true)],
    legacy: {
      label: legacyUnit,
      probeCommand: show(legacyUnit),
      retire: { unit: command('systemctl', ['--user', 'disable', '--now', legacyUnit]) },
      // The rename only takes the old unit out of the next login; the swap job stops it.
      disableCommands: [command('systemctl', ['--user', 'disable', legacyUnit])],
      restoreCommands: [command('systemctl', ['--user', 'enable', '--now', legacyUnit])],
      files: [joinDir(unitDir, `${legacyUnit}.service`)],
    },
  }
}

function schtasksSpec({ home, nodePath, bundleDir, names, legacyNames }) {
  const taskName = names.taskName
  for (const [name, value] of [['nodePath', nodePath], ['bundleDir', bundleDir]]) {
    if (String(value).includes('"') || String(value).includes("'")) {
      throw new Error(`watcherServiceSpec: ${name} contains a quote, which cannot be embedded in the vbs launcher or the task script`)
    }
  }
  const vbsPath = joinDir(bundleDir, WATCHER_HIDDEN_LAUNCHER_FILE)
  const taskScriptPath = joinDir(bundleDir, WATCHER_TASK_SCRIPT_FILE)
  const logsDir = joinDir(bundleDir, 'logs')
  // VBScript doubles embedded quotes inside a string literal; the whole
  // command line is one string so paths with spaces stay intact. Every path
  // goes through vbsString/psString (lib/win32-script-text.mjs, the agent
  // task's fix): wscript reads this .vbs as ANSI and PowerShell 5.1 the
  // BOM-less .ps1 too, so a non-ASCII profile wrote mojibake and the watcher
  // never started (and with it no agent task was ever installed). Pure ASCII
  // whatever the paths hold; an ASCII path is the literal it always was.
  const content = [
    "' HOAI Watcher: start the per-machine watcher with no console window.",
    `' Generated by lib/watcher-service.mjs; the Scheduled Task '${taskName}' runs this at logon.`,
    'Set shell = CreateObject("WScript.Shell")',
    `shell.CurrentDirectory = ${vbsString(bundleDir)}`,
    // The PROCESS environment of this shell is what the node it runs inherits.
    // node's os.homedir() reads USERPROFILE on Windows: pinned to the HOME this
    // task was installed from, so the watcher runs against that HOME's
    // credentials and agents, never the logon profile's (the plist and the
    // unit set HOME the same way).
    `shell.Environment("Process")("USERPROFILE") = ${vbsString(home)}`,
    ...(names.namespace ? [`shell.Environment("Process")("${SERVICE_NAMESPACE_ENV}") = "${names.namespace}"`] : []),
    `shell.Run ${vbsString(`"${nodePath}" "${watcherScriptPath(bundleDir)}" run`)}, 0, True`,
    '',
  ].join('\r\n')
  // The task is registered through the Task Scheduler API (Register-
  // ScheduledTask), which an unelevated user may do; `schtasks /Create /SC
  // ONLOGON` is admin-only and fails with "Access is denied" (measured
  // 2026-08-25). When even the API refuses, the per-user Run key keeps the
  // watcher starting at logon. Every action is idempotent.
  //
  // probe / probe-legacy print what a registration records, for the runner to
  // decide on (lib, not here, is where ownership is judged): one line for the
  // task, one for the Run key value, every recorded text base64 UTF-8 so a
  // non-ASCII HOME survives the console code page. retire-legacy-* remove the
  // OLD unscoped registration, and only ever run once the probe proved it was
  // installed from this HOME.
  const taskScript = [
    `# ${taskName}: logon task for the per-machine watcher (generated by lib/watcher-service.mjs).`,
    'param([Parameter(Mandatory = $true)][ValidateSet("install", "start", "stop", "uninstall", "status", "probe", "probe-legacy", "probe-others", "retire-legacy-task", "retire-legacy-run")][string]$Action, [switch]$Legacy, [string]$PreviousLaunch)',
    `$name = '${taskName}'`,
    `$legacyName = '${legacyNames.taskName}'`,
    `$description = ${psString(`${TASK_DESCRIPTION_PREFIX}${home}`)}`,
    `$vbs = ${psString(vbsPath)}`,
    `$watcherScript = ${psString(watcherScriptPath(bundleDir))}`,
    `$runKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'`,
    `$runValue = '${names.runValue}'`,
    `$legacyRunValue = '${legacyNames.runValue}'`,
    '$launcher = "wscript.exe //B `"$vbs`" hoai-supervisor-v1"',
    'function Register-Task {',
    '  $action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "//B `"$vbs`" hoai-supervisor-v1"',
    '  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME',
    '  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero)',
    '  $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited',
    '  Register-ScheduledTask -TaskName $name -Description $description -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force -ErrorAction Stop | Out-Null',
    '}',
    'function Encode-Text([string]$text) {',
    "  if ([string]::IsNullOrEmpty($text)) { return '-' }",
    '  return [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($text))',
    '}',
    'function Write-Probe([string]$taskName, [string]$valueName) {',
    "  $task = Get-ScheduledTask -TaskPath '\\' -TaskName $taskName -ErrorAction SilentlyContinue",
    '  if ($task) {',
    '    $actions = ($task.Actions | ForEach-Object { [string]$_.Execute + " " + [string]$_.Arguments }) -join "`n"',
    '    Write-Output ("task present " + [string]$task.State + " " + (Encode-Text ([string]$task.Description)) + " " + (Encode-Text $actions))',
    '  } else { Write-Output "task absent" }',
    '  $run = (Get-ItemProperty -Path $runKey -ErrorAction SilentlyContinue).$valueName',
    '  if ($run) { Write-Output ("run present " + (Encode-Text ([string]$run))) } else { Write-Output "run absent" }',
    '}',
    'switch ($Action) {',
    '  "install" {',
    '    try { Register-Task; Write-Output "task registered"; exit 0 }',
    '    catch {',
    '      Write-Output ("task registration refused: " + $_.Exception.Message + "; falling back to the Run key")',
    '      try { New-ItemProperty -Path $runKey -Name $runValue -Value $launcher -PropertyType String -Force -ErrorAction Stop | Out-Null; Write-Output "run key registered"; exit 0 }',
    '      catch { Write-Output ("run key refused: " + $_.Exception.Message); exit 1 }',
    '    }',
    '  }',
    '  "start" {',
    '    $taskName = if ($Legacy) { $legacyName } else { $name }',
    '    try { Start-ScheduledTask -TaskName $taskName -ErrorAction Stop; Write-Output "task started"; exit 0 }',
    '    catch { Start-Process -FilePath "wscript.exe" -ArgumentList @("//B", "`"$vbs`"") -WindowStyle Hidden; Write-Output "started via wscript"; exit 0 }',
    '  }',
    '  "stop" {',
    '    $ErrorActionPreference = "Stop"',
    '    $taskName = if ($Legacy) { $legacyName } else { $name }',
    '    $task = Get-ScheduledTask -TaskPath "\\" | Where-Object { $_.TaskName -eq $taskName }',
    '    if ($task -and $task.State -in @("Running","Queued")) {',
    '      Stop-ScheduledTask -InputObject $task',
    '      $until = [DateTime]::UtcNow.AddSeconds(15)',
    '      while ((Get-ScheduledTask -TaskPath "\\" -TaskName $taskName).State -in @("Running","Queued")) {',
    '        if ([DateTime]::UtcNow -ge $until) { throw "The registered Helper task is still running." }; Start-Sleep -Milliseconds 100',
    '      }',
    '    }',
    // A detached child can outlive the task. Query only the exact command
    // from the registered launcher and hold the process handle through exit.
    `    $serviceCommand = ${psString('"' + nodePath + '" "' + watcherScriptPath(bundleDir) + '" run')}`,
    '    if ($PreviousLaunch) { $serviceCommand = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($PreviousLaunch)) }',
    "    $escaped = $serviceCommand.Replace([string][char]92, ([string][char]92 * 2)).Replace([string][char]39, ([string][char]92 + [char]39))",
    "    $instances = Get-CimInstance Win32_Process -Filter (\"CommandLine = '\" + $escaped + \"'\")",
    '    foreach ($instance in $instances) {',
    '      if ($instance.CommandLine -ine $serviceCommand) { continue }',
    '      $proc = Get-Process -Id $instance.ProcessId -ErrorAction SilentlyContinue',
    '      if ($null -eq $proc) { continue }',
    '      try {',
    '        $null = $proc.Handle',
    '        if ($proc.HasExited -or [Math]::Abs(($proc.StartTime - $instance.CreationDate).TotalMilliseconds) -gt 1) { continue }',
    '        $proc.Kill(); if (-not $proc.WaitForExit(15000)) { throw "The registered Helper has not exited." }',
    '      } finally { $proc.Dispose() }',
    '    }',
    '    Write-Output "stopped"; exit 0',
    '  }',
    '  "uninstall" {',
    '    try { Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction Stop } catch {}',
    '    try { Remove-ItemProperty -Path $runKey -Name $runValue -ErrorAction Stop } catch {}',
    '    Write-Output "unregistered"; exit 0',
    '  }',
    '  "status" {',
    '    $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue',
    '    if ($task) { Write-Output ("task " + $task.State); exit 0 }',
    '    $run = (Get-ItemProperty -Path $runKey -ErrorAction SilentlyContinue).$runValue',
    '    if ($run) { Write-Output "run key registered"; exit 0 }',
    '    Write-Output "not registered"; exit 1',
    '  }',
    '  "probe" { Write-Probe $name $runValue; exit 0 }',
    '  "probe-others" {',
    '    $ErrorActionPreference = "Stop"',
    '    foreach ($other in Get-ScheduledTask -TaskPath "\\") {',
    '      if ($other.TaskName -notmatch "^HOAI Watcher(?: \\([a-z0-9]{1,16}\\))?(?: home-[a-f0-9]{8})?$" -or $other.TaskName -in @($name,$legacyName)) { continue }',
    '      if ($other.Actions.Count -ne 1 -or $other.Actions[0].Arguments -notlike "* hoai-supervisor-v1") { Write-Output $other.TaskName }',
    '    }',
    '    if (Test-Path $runKey) { foreach ($property in (Get-ItemProperty $runKey).PSObject.Properties) {',
    '      if ($property.Name -match "^HOAIWatcher(?:-[a-z0-9]{1,16})?(?:-home-[a-f0-9]{8})?$" -and $property.Name -notin @($runValue,$legacyRunValue) -and $property.Value -notlike "* hoai-supervisor-v1") { Write-Output $property.Name }',
    '    } }',
    '    exit 0',
    '  }',
    '  "probe-legacy" { Write-Probe $legacyName $legacyRunValue; exit 0 }',
    '  "retire-legacy-task" {',
    "    try { Unregister-ScheduledTask -TaskPath '\\' -TaskName $legacyName -Confirm:$false -ErrorAction Stop; Write-Output \"legacy task unregistered\"; exit 0 }",
    '    catch { Write-Output ("legacy task not unregistered: " + $_.Exception.Message); exit 1 }',
    '  }',
    '  "retire-legacy-run" {',
    '    try { Remove-ItemProperty -Path $runKey -Name $legacyRunValue -ErrorAction Stop; Write-Output "legacy run key removed"; exit 0 }',
    '    catch { Write-Output ("legacy run key not removed: " + $_.Exception.Message); exit 1 }',
    '  }',
    '}',
    '',
  ].join('\r\n')
  const ps = (action, ignoreFailure = action !== 'install' && action !== 'start') =>
    command('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', taskScriptPath, '-Action', action], ignoreFailure)
  return {
    kind: 'schtasks',
    label: taskName,
    runValue: names.runValue,
    bundleDir,
    dirs: [logsDir],
    files: [
      { path: vbsPath, content, mode: null, role: 'launcher' },
      { path: taskScriptPath, content: taskScript, mode: null, role: 'script' },
    ],
    probeCommand: ps('probe'),
    inventoryCommand: ps('probe-others', false),
    // Register-ScheduledTask only registers (a logon trigger): the install action IS the registration.
    registerCommands: [],
    unregisterCommands: [ps('uninstall')],
    installCommands: [ps('install')],
    // Repeat the stop barrier after registration to cover a racing logon.
    startCommands: [ps('stop', false), ps('start', false)],
    stopCommands: [ps('stop', false)],
    uninstallCommands: [ps('uninstall')],
    statusCommands: [ps('status')],
    legacy: {
      label: legacyNames.taskName,
      runValue: legacyNames.runValue,
      probeCommand: ps('probe-legacy'),
      retire: { task: ps('retire-legacy-task', false), run: ps('retire-legacy-run', false) },
      restoreCommands: [{ ...ps('start', false), args: [...ps('start').args, '-Legacy'] }],
      files: [],
    },
  }
}

/**
 * The pure service spec for a platform. `home` names the service (its
 * watcherHomeId) and is recorded in it; `legacy` is the same service under the
 * OLD unscoped name, which the runners rename in place when it records this
 * HOME and otherwise never touch. `env` is read for the service
 * namespace (HOAI_SERVICE_NAMESPACE) and for its PATH (the dirs where this
 * install finds bun, claude, tmux, expect and git go on the service PATH,
 * servicePath); it defaults to process.env so the call sites
 * (bin/hoai-watcher.mjs, server.ts) need no change to honour it. `exists` is
 * injected for the PATH lookup only.
 * @param {{ platform: string, home: string, nodePath: string, bundleDir?: string,
 *   uid?: number | null, localAppData?: string, username?: string,
 *   env?: Record<string, string | undefined>, exists?: (path: string) => boolean }} params
 * @returns {WatcherServiceSpec}
 */
export function watcherServiceSpec({ platform, home, nodePath, bundleDir, uid = null, localAppData, username = '', env = process.env, exists = defaultExists }) {
  void localAppData // reserved (the win32 layout keeps everything under the bundle dir today)
  const node = String(nodePath ?? '').trim()
  if (!node) throw new Error('watcherServiceSpec: nodePath is required (the absolute node binary recorded at install)')
  if (!String(home ?? '').trim()) throw new Error('watcherServiceSpec: home is required (the service is named after the HOME it is installed from)')
  const dir = String(bundleDir ?? '').trim() || watcherHome(home)
  const namespace = serviceNamespace(env)
  const homeId = watcherHomeId(home, platform)
  const names = watcherServiceNames(namespace, homeId)
  const legacyNames = watcherServiceNames(namespace, '')
  const toolDirs = platform === 'win32' ? [] : toolDirsFromPath({ nodePath: node, pathVar: env?.PATH ?? '', exists })
  const scoped = (spec) => ({ ...spec, platform, home, homeId, uid: uid ?? process.getuid?.() ?? null })
  const activation = { platform, home, nodePath: node, uid, username, env: { PATH: env?.PATH ?? '', [SERVICE_NAMESPACE_ENV]: namespace } }
  if (platform === 'darwin') return {
    ...scoped(launchdSpec({ home, nodePath: node, bundleDir: dir, uid, username, names, legacyNames, toolDirs })), activation,
  }
  if (platform === 'linux') return {
    ...scoped(systemdSpec({ home, nodePath: node, bundleDir: dir, username, names, legacyNames, toolDirs })),
    activation,
  }
  if (platform === 'win32') return scoped(schtasksSpec({ home, nodePath: node, bundleDir: dir, names, legacyNames }))
  throw new Error(`watcherServiceSpec: unsupported platform ${platform}`)
}

// -- Runners --------------------------------------------------------------------------

function firstLine(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0) ?? ''
}

function describeFailure(cmd, result) {
  const detail = firstLine(result.stderr) || firstLine(result.stdout) || String(result.error ?? '') || 'no output'
  return `${cmd.file} ${cmd.args.join(' ')} failed (rc ${result.code}${result.timedOut ? ', timed out' : ''}): ${detail}`
}

async function runLadder(commands, exec, ran, sleep = defaultSleep) {
  for (const cmd of commands) {
    // A command with a retry (the launchd bootstrap, see LAUNCHD_BOOTSTRAP_RETRY) is attempted
    // again after its delay while it fails; every attempt is recorded, and only the last
    // failure stops the ladder.
    const attempts = Math.max(1, Number(cmd.retry?.attempts) || 1)
    let result = null
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (attempt > 1) await sleep(Number(cmd.retry?.delayMs) || 0)
      result = await exec(cmd.file, cmd.args)
      ran.push({ file: cmd.file, args: [...cmd.args], code: result.code, ignored: Boolean(cmd.ignoreFailure) })
      if (result.code === 0) break
    }
    if (result.code !== 0 && !cmd.ignoreFailure) return describeFailure(cmd, result)
  }
  return null
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const lenient = (cmds) => cmds.map((c) => ({ ...c, ignoreFailure: true }))

// -- Which HOME a registration records ----------------------------------------------------

/** What a probe artifact is called in a message. */
const ARTIFACT_NOUN = Object.freeze({ task: 'Scheduled Task', run: 'Run key value', job: 'launchd job', unit: 'systemd unit' })
const KIND_ARTIFACT = Object.freeze({ schtasks: 'task', launchd: 'job', systemd: 'unit' })

function decodeField(value) {
  if (!value || value === '-') return ''
  try {
    return Buffer.from(value, 'base64').toString('utf8')
  } catch {
    return ''
  }
}

function xmlUnescape(value) {
  return String(value ?? '')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/** The launcher a command line (`wscript.exe //B "<home>\.bgos-agent\watcher\run-hidden.vbs"`) runs, and the HOME it sits in. */
function launcherOf(text) {
  const m = /([^"]*?)[\\/]\.bgos-agent[\\/]watcher[\\/]run-hidden\.vbs/i.exec(String(text ?? ''))
  const home = m ? m[1].trim() : ''
  return home ? { home, path: m[0].trim() } : null
}

/** The HOME= a systemd unit file sets (`Environment=HOME=...` or the quoted `Environment="HOME=..."`). */
export function unitFileHome(content) {
  for (const line of String(content ?? '').split(/\r?\n/)) {
    const quoted = /^Environment="HOME=((?:[^"\\]|\\.)*)"\s*$/.exec(line)
    if (quoted) return quoted[1].replace(/\\(.)/g, '$1')
    const plain = /^Environment=HOME=(.*)$/.exec(line)
    if (plain) return plain[1]
  }
  return null
}

/** Does a Windows launcher pin the HOME it was installed from (USERPROFILE, set before node starts)? */
export function launcherPinsHome(content) {
  return /^shell\.Environment\("Process"\)\("USERPROFILE"\) = /m.test(String(content ?? ''))
}

/**
 * @typedef {{
 *   noun: string,
 *   requireRun: boolean,
 *   taskHomes: (description: string, actions: string, taskState: string) => { homes: string[], path: string | null },
 *   runHomes: (value: string) => { homes: string[], path: string | null },
 *   launchdHomes: (printText: string) => string[],
 *   systemdHomes: (props: Record<string, string>, file: string | null) => string[],
 *   pinsHome: (launcherContent: string) => boolean,
 *   caveat?: boolean,
 * }} RegistrationRecord
 * What a registration of one service records beyond what every one does (a plist's path and its
 * HOME, a unit's fragment path and its HOME): readProbe asks it for the service's own records, so
 * the per-agent services (lib/agent-service.mjs) are read back with this same reader and judged by
 * the same classifyRegistration.
 */

/** The watcher's records: its task description and launcher, its program and working directory. */
export const WATCHER_RECORD = Object.freeze({
  noun: 'watcher',
  requireRun: true,
  taskHomes(description, actions) {
    const homes = []
    if (description.startsWith(TASK_DESCRIPTION_PREFIX)) homes.push(description.slice(TASK_DESCRIPTION_PREFIX.length).trim())
    const launcher = launcherOf(actions)
    if (launcher) homes.push(launcher.home)
    return { homes, path: launcher?.path ?? null }
  },
  runHomes(value) {
    const launcher = launcherOf(value)
    return { homes: launcher ? [launcher.home] : [], path: launcher?.path ?? null }
  },
  launchdHomes(text) {
    const homes = []
    const fromArgs = /^\s*(.+?)\/\.bgos-agent\/watcher\/bin\/hoai-watcher\.mjs\s*$/m.exec(text)?.[1]
    if (fromArgs) homes.push(fromArgs)
    const fromCwd = /^\s*working directory = (.+?)\/\.bgos-agent\/watcher\/?\s*$/m.exec(text)?.[1]
    if (fromCwd) homes.push(fromCwd)
    return homes
  },
  systemdHomes(props) {
    const fromCwd = /^(.+)\/\.bgos-agent\/watcher\/?$/.exec(props.WorkingDirectory ?? '')?.[1]
    return fromCwd ? [fromCwd] : []
  },
  pinsHome: launcherPinsHome,
})

/**
 * Read a probe's output: the artifacts it found, each with EVERY HOME it
 * records (a name, a description, a path, an environment), or null when the
 * output cannot be read. launchd: `launchctl print`, whose 113 ("Could not
 * find service") means the label is not loaded; any other failure is
 * unreadable. systemd: `systemctl --user show`, LoadState not-found means
 * absent; the HOME is read from the unit FILE the manager loaded (`readFile`,
 * injected) when it can be, since the manager splits an unquoted
 * `Environment=HOME=/home/k c` at the space. win32: the task script's probe
 * lines; `path` is the launcher the task or Run value starts. `record` says
 * what this service records beyond that (default: the watcher's own).
 * @param {string} kind
 * @param {{ code: number | null, stdout?: string, stderr?: string }} result
 * @param {((path: string) => string | null) | null} [readFile]
 * @param {RegistrationRecord} [record]
 * @returns {Array<{ what: string, homes: string[], active: boolean, path: string | null }> | null}
 */
export function readProbe(kind, result, readFile = null, record = WATCHER_RECORD) {
  const code = result?.code
  const text = String(result?.stdout ?? '')
  if (kind === 'launchd') {
    if (code === 113 || (code !== 0 && /could not find service/i.test(`${text}\n${result?.stderr ?? ''}`))) return []
    if (code !== 0) return null
    const homes = []
    const path = /^\s*path = (.+?)\s*$/m.exec(text)?.[1] ?? null
    const fromPlist = path ? /^(.+)\/Library\/LaunchAgents\/[^/]+\.plist$/.exec(path)?.[1] : null
    if (fromPlist) homes.push(fromPlist)
    // Only the job's own `environment` block (not `inherited` or `default environment`).
    const env = /^\s*environment = \{[ \t]*$([\s\S]*?)^\s*\}/m.exec(text)?.[1]
    const fromEnv = env ? /^\s*HOME => (.+?)\s*$/m.exec(env)?.[1] : null
    if (fromEnv) homes.push(fromEnv)
    homes.push(...record.launchdHomes(text))
    return [{ what: 'job', homes, active: true, path }]
  }
  if (kind === 'systemd') {
    if (code !== 0) return null
    /** @type {Record<string, string>} */
    const props = {}
    for (const line of text.split(/\r?\n/)) {
      const at = line.indexOf('=')
      if (at > 0) props[line.slice(0, at)] = line.slice(at + 1)
    }
    if (!props.LoadState) return null
    if (props.LoadState === 'not-found') return []
    const homes = []
    const fromFragment = /^(.+)\/\.config\/systemd\/user\/[^/]+\.service$/.exec(props.FragmentPath ?? '')?.[1]
    if (fromFragment) homes.push(fromFragment)
    let file = null
    try {
      file = props.FragmentPath && readFile ? readFile(props.FragmentPath) : null
    } catch {
      file = null
    }
    const env = /(?:^|\s)"HOME=([^"]*)"|(?:^|\s)HOME=(\S*)/.exec(props.Environment ?? '')
    const fromEnv = file != null ? unitFileHome(file) : env ? env[1] ?? env[2] : null
    if (fromEnv) homes.push(fromEnv)
    homes.push(...record.systemdHomes(props, file))
    return [{ what: 'unit', homes, active: props.ActiveState === 'active', path: props.FragmentPath || null }]
  }
  if (code !== 0) return null
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const task = lines.find((l) => /^task (present|absent)(\s|$)/.test(l))
  const run = lines.find((l) => /^run (present|absent)(\s|$)/.test(l))
  if (!task || (record.requireRun && !run)) return null
  const found = []
  if (task.startsWith('task present')) {
    const [, , taskState = '', description = '', actions = ''] = task.split(/\s+/)
    // The record may add facts of its own (an agent task's Ready / Running / Disabled state).
    found.push({ what: 'task', active: true, ...record.taskHomes(decodeField(description), decodeField(actions), taskState) })
  }
  if (run?.startsWith('run present')) {
    const { homes, path } = record.runHomes(decodeField(run.split(/\s+/)[2] ?? ''))
    found.push({ what: 'run', homes, active: true, path })
  }
  return found
}

/**
 * Judge a probe against this spec's HOME: 'own' only when every artifact
 * records a HOME and every HOME it records is this one; 'foreign' when one
 * records another; 'unknown' when one records none or the probe could not be
 * read (never acted on, like foreign); 'absent' when nothing is registered.
 * @param {{ home: string, platform: string, homeKey?: (home: string) => string }} spec
 * @param {ReturnType<typeof readProbe>} artifacts
 */
export function classifyRegistration(spec, artifacts) {
  if (artifacts === null) return { state: 'unknown', home: null, artifacts: [] }
  if (!artifacts.length) return { state: 'absent', home: null, artifacts: [] }
  // A spec may say how two spellings of a HOME compare (an agent's, by real path); the watcher's: lexically.
  const key = typeof spec.homeKey === 'function' ? spec.homeKey : (h) => canonicalHome(h, spec.platform)
  const mine = key(spec.home)
  const judged = artifacts.map((a) => {
    const homes = a.homes.filter(Boolean)
    const other = homes.find((h) => key(h) !== mine)
    const state = !homes.length ? 'unknown' : other === undefined ? 'own' : 'foreign'
    return { ...a, state, home: other ?? homes[0] ?? null }
  })
  const state = judged.every((a) => a.state === 'own') ? 'own' : judged.some((a) => a.state === 'foreign') ? 'foreign' : 'unknown'
  return { state, home: judged.find((a) => a.state !== 'own')?.home ?? judged[0].home, artifacts: judged }
}

/**
 * Run one probe command and judge what it read against the spec's HOME (the
 * spec's `record` says what its registration records; the watcher's by
 * default). Shared with the per-agent services (lib/agent-task-win32.mjs,
 * lib/agent-service.mjs).
 */
export async function probeRegistration(spec, cmd, exec, ran, fs = null) {
  const result = await exec(cmd.file, cmd.args, { timeoutMs: 10000, killSignal: 'SIGKILL' })
  ran.push({ file: cmd.file, args: [...cmd.args], code: result.code, ignored: true })
  const failed = result.error || result.timedOut || (result.code === 0 && !result.stdout?.trim() && result.stderr?.trim())
  const artifacts = failed ? null : readProbe(spec.kind, result, fs ? (path) => fs.readFile(path) : null, spec.record ?? WATCHER_RECORD)
  const judged = classifyRegistration(spec, artifacts)
  // An unreadable probe says why (a spawn failure, a user manager that does not answer).
  return artifacts === null ? { ...judged, detail: result.code === 0 && !failed ? 'unreadable output' : describeFailure(cmd, result) } : judged
}

/** `Scheduled Task "HOAI Watcher home-<id>"`: an artifact of this spec's own name (slot 'own') or its old one ('legacy'). */
export function artifactName(spec, slot, what) {
  const side = slot === 'legacy' ? spec.legacy : spec
  const name = what === 'run' ? side.runValue : side.label
  return `${ARTIFACT_NOUN[what] ?? 'service'} "${name}"`
}

/** The kind of artifact a spec's own registration is ('task', 'job', 'unit'). */
export function kindArtifact(kind) {
  return KIND_ARTIFACT[kind]
}

/** Why a registration under this HOME's own name is not acted on (it records another HOME, or none readable). */
export function refusal(spec, own) {
  const artifact = own.artifacts.find((a) => a.state !== 'own')
  const name = artifactName(spec, 'own', artifact?.what ?? KIND_ARTIFACT[spec.kind])
  if (own.state === 'foreign') return `refused: the ${name} records another HOME (${own.home}), not this one (${spec.home}); it is left as it is`
  if (own.detail) return `refused: which HOME the ${name} belongs to could not be read (${own.detail}); nothing was changed`
  return `refused: the ${name} exists but which HOME installed it could not be read; it is left as it is`
}

/**
 * What a Windows launcher another HOME installed really runs against. A launcher 0.69.x and earlier
 * wrote pins no HOME, so its watcher's os.homedir() is the logon profile, whichever HOME the
 * launcher sits in: a task an older install from another HOME re-pointed there still serves the
 * logon user's credentials and agents, beside this watcher. Said plainly, never acted on.
 */
function launcherCaveat(spec, artifact, fs) {
  if (spec.kind !== 'schtasks' || !artifact.path || !fs) return ''
  let content = null
  try {
    content = fs.readFile(artifact.path)
  } catch {
    content = null
  }
  const remove =
    artifact.what === 'run'
      ? `Remove-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name '${spec.legacy.runValue}'`
      : `Unregister-ScheduledTask -TaskName '${spec.legacy.label}' -Confirm:$false`
  const record = spec.record ?? WATCHER_RECORD
  if (record.caveat === false) return ''
  if (content == null) return `; its launcher ${artifact.path} could not be read`
  if (record.pinsHome(content)) return ''
  return `; its launcher pins no HOME, so at logon it serves the logon user's profile (perhaps the one this ${record.noun} serves), not necessarily ${artifact.home}; if it is not wanted: ${remove}`
}

/** One line per OLD artifact this HOME does not own: it is left alone, and said so. */
export function leftAlone(spec, old, fs = null) {
  if (old.state === 'unknown' && !old.artifacts.length) {
    return [`left the ${artifactName(spec, 'legacy', KIND_ARTIFACT[spec.kind])} alone: its record could not be read (${old.detail ?? 'unreadable'})`]
  }
  return old.artifacts
    .filter((a) => a.state !== 'own')
    .map((a) =>
      a.state === 'foreign'
        ? `left the ${artifactName(spec, 'legacy', a.what)} alone: it was installed from another HOME (${a.home})${launcherCaveat(spec, a, fs)}`
        : `left the ${artifactName(spec, 'legacy', a.what)} alone: which HOME installed it could not be read`,
    )
}

/** Does a service file's content (plist or unit) record this spec's HOME? */
function fileRecordsHome(spec, content) {
  if (content == null) return false
  const recorded =
    spec.kind === 'launchd'
      ? xmlUnescape(/<key>HOME<\/key><string>([^<]*)<\/string>/.exec(content)?.[1] ?? '')
      : spec.kind === 'systemd'
        ? unitFileHome(content) ?? ''
        : ''
  return recorded !== '' && canonicalHome(recorded, spec.platform) === canonicalHome(spec.home, spec.platform)
}

/** Remove the OLD service files in this HOME that record this HOME (a plist would load again at the next login). */
function removeLegacyFiles(spec, fs) {
  const removed = []
  for (const path of spec.legacy?.files ?? []) {
    try {
      if (fs.exists(path) && fileRecordsHome(spec, fs.readFile(path))) {
        fs.rm(path)
        removed.push(path)
      }
    } catch {
      // Left for the operator; nothing loads it until the next login.
    }
  }
  return removed
}

function writeFiles(spec, fs, roles) {
  for (const file of spec.files) {
    if (!roles.includes(file.role ?? 'service')) continue
    try {
      fs.writeFile(file.path, file.content, { mode: file.mode ?? undefined, atomic: file.role === 'service' })
    } catch (err) {
      return `write ${file.path} failed: ${String(err?.message ?? err)}`
    }
  }
  return null
}

function removeFiles(spec, fs, roles) {
  const removed = []
  for (const file of spec.files) {
    if (!roles.includes(file.role ?? 'service')) continue
    try {
      if (fs.exists(file.path)) {
        fs.rm(file.path)
        removed.push(file.path)
      }
    } catch {
      // A file we cannot remove is left for the operator; the ran list shows the unload happened.
    }
  }
  return removed
}

// Decode only literals emitted by vbsString. Never evaluate the launcher.
// This also recovers the previous runtime path when an update moves Node.
function registeredWindowsLaunch(spec, fs) {
  const path = spec.files.find(file => file.role === 'launcher').path
  const match = /^shell\.Run (.+), 0, (?:False|True)\r?$/im.exec(fs.readFile(path) ?? '')
  if (!match) return null
  const tokens = /("(?:[^"]|"")*"|ChrW\((\d{1,5})\))( & |$)/gy
  let command = '', end = 0, token
  while ((token = tokens.exec(match[1]))) {
    command += token[2] === undefined ? token[1].slice(1, -1).replace(/""/g, '"') : String.fromCharCode(Number(token[2]))
    end = tokens.lastIndex
  }
  const expected = '" "' + watcherScriptPath(spec.bundleDir) + '" run'
  if (end !== match[1].length || !command.endsWith(expected) || !/^"[^"]+$/.test(command.slice(0, -expected.length))) return null
  return Buffer.from(command, 'utf8').toString('base64')
}

// Inspect the conventional on-disk registrations as well as live managers.
// An unreadable directory can only be checked by its owner at login.
async function persistentRegistration(spec, fs, run) {
  const darwin = spec.kind === 'launchd'
  const homes = []
  if (darwin) {
    const accounts = await run(command('dscl', ['/Search', '-list', '/Users', 'NFSHomeDirectory']))
    for (const line of accounts.split(/\r?\n/)) {
      const match = /^(\S+)\s+(\/.*)$/.exec(line.trim())
      if (match) homes.push({ user: match[1], home: match[2] })
    }
  } else {
    const accounts = await run(command('getent', ['passwd']))
    for (const line of (accounts || fs.readFile('/etc/passwd') || '').split(/\r?\n/)) {
      const [user, , , , , home] = line.split(':')
      if (user && home?.startsWith('/')) homes.push({ user, home })
    }
  }
  const roots = darwin ? ['/Library/LaunchAgents', '/System/Library/LaunchAgents'] :
    ['/etc/systemd/user', '/usr/local/lib/systemd/user', '/usr/lib/systemd/user', '/usr/local/share/systemd/user', '/usr/share/systemd/user']
  const locations = roots.map(dir => ({ user: 'system', dir }))
  for (const { home, user } of homes) {
    locations.push({ user, dir: joinDir(home, darwin ? 'Library/LaunchAgents' : '.config/systemd/user') })
    if (!darwin) locations.push({ user, dir: joinDir(home, '.local/share/systemd/user') })
  }
  const own = [spec.files[0].path, ...spec.legacy.files]
  const pattern = darwin ? /^(ai\.bgos\.watcher(?:\.[a-z0-9]{1,16})?(?:\.home-[a-f0-9]{8})?)\.plist$/ :
    /^(bgos-watcher(?:-[a-z0-9]{1,16})?(?:-home-[a-f0-9]{8})?)\.service$/
  const seen = new Set()
  for (const { user, dir } of locations) {
    if (seen.has(dir)) continue
    seen.add(dir)
    const dirs = darwin ? [dir] : fs.listDir(dir).filter(name => /\.(?:wants|requires)$/.test(name)).map(name => joinDir(dir, name))
    for (const enabled of dirs) {
      for (const name of fs.listDir(enabled)) {
        const path = joinDir(enabled, name)
        const standardLabel = pattern.exec(name)?.[1]
        if (!standardLabel && !(darwin && name.endsWith('.plist'))) continue
        if (own.includes(joinDir(dir, name))) continue
        const content = fs.readFile(path) ?? ''
        // Binary plists store an ASCII label as ASCII or UTF-16. Decode
        // candidate records with the platform reader, including renamed files.
        let binary
        if (darwin && content.startsWith('bplist')) {
          if (!standardLabel && !content.replaceAll('\0', '').includes('ai.bgos.watcher')) continue
          binary = JSON.parse(await run(command('plutil', ['-convert', 'json', '-o', '-', '--', path])))
        }
        let label = standardLabel
        if (!label) {
          const declared = binary?.Label ??
            /<key>\s*Label\s*<\/key>\s*<string>([^<]+)<\/string>/.exec(content)?.[1]
          label = declared && pattern.exec(declared + '.plist')?.[1]
        }
        if (!label) continue
        const upgraded = darwin ? (binary ? binary.EnvironmentVariables?.HOAI_HELPER_LOCK_PROTOCOL === '1' :
          /<key>EnvironmentVariables<\/key>\s*<dict>((?!<\/dict>)[\s\S])*<key>HOAI_HELPER_LOCK_PROTOCOL<\/key>\s*<string>1<\/string>/.test(content)) :
          /^Environment=HOAI_HELPER_LOCK_PROTOCOL=1\s*$/m.test(content)
        if (!upgraded) return { user, label }
      }
    }
  }
  return null
}

// A second HOME or namespace may still have a pre-lock service. Its
// registration belongs to its owner. Block activation until they upgrade.
async function checkOtherRegistrations(spec, exec, ran, fs) {
  const run = async (cmd, { filteredUnits = false, absentDomain = false } = {}) => {
    const result = await exec(cmd.file, cmd.args, { timeoutMs: 10000, killSignal: 'SIGKILL' })
    ran.push({ file: cmd.file, args: [...cmd.args], code: result.code, ignored: false })
    if (!result.timedOut && !result.error) {
      if (filteredUnits && result.code === 1 && !result.stdout?.trim() && !result.stderr?.trim()) return ''
      if (absentDomain && result.code !== 0 && /could not find domain for|domain does not exist/i.test(result.stderr ?? '')) return ''
    }
    if (result.code !== 0 || result.timedOut || result.error || (!result.stdout?.trim() && result.stderr?.trim()))
      throw Error(describeFailure(cmd, result))
    return String(result.stdout ?? '').trim()
  }
  const list = await run(spec.inventoryCommand, { filteredUnits: spec.kind === 'systemd' })
  const blocked = name => 'Upgrade the registered Helper "' + name + '" from its own HOME before starting this one.'
  if (spec.kind === 'schtasks') return list ? blocked(list.split(/\r?\n/)[0]) : null
  const darwin = spec.kind === 'launchd'
  // User managers have disjoint namespaces, even when a label is identical.
  // Inspect foreign domains by read-only manager commands. Refuse if the OS
  // hides one from this account, naming the account that needs to coordinate.
  const accounts = await run(darwin ? command('dscl', ['/Search', '-list', '/Users', 'UniqueID'])
    : command('systemctl', ['list-units', '--no-legend', '--no-pager', '--plain', 'user@*.service']))
  for (const line of accounts.split(/\r?\n/).filter(Boolean)) {
    const fields = line.trim().split(/\s+/)
    const uid = darwin ? fields.at(-1) : /^user@(\d+)\.service$/.exec(fields[0])?.[1]
    // Directory Services also lists pseudo-accounts such as nobody (UID -2).
    if (darwin && /^-\d+$/.test(uid)) continue
    if (!/^\d+$/.test(uid)) throw Error('Cannot read the service manager account list.')
    if (Number(uid) === spec.uid) continue
    let user = darwin ? fields[0] : uid
    try {
      if (!darwin) {
        user = await run(command('id', ['-nu', uid]))
        if (!user || /[\s@]/.test(user)) throw Error('Cannot resolve the account for this manager.')
      }
      if (darwin) {
        for (const domain of ['user/' + uid, 'gui/' + uid]) {
          const details = await run(command('launchctl', ['print', domain]), { absentDomain: true })
          const labels = new Set(details.match(/\bai\.bgos\.watcher(?:\.[a-z0-9]{1,16})?(?:\.home-[a-f0-9]{8})?(?=["\s;]|$)/g))
          for (const label of labels) {
            const record = await run(command('launchctl', ['print', domain + '/' + label]))
            if (!/^\s*HOAI_HELPER_LOCK_PROTOCOL => 1\s*$/m.test(record)) return blocked(label) + ' Service owner: ' + user + '.'
          }
        }
      } else {
        const args = ['--user', '--machine=' + user + '@.host']
        const units = await run(command('systemctl', [...args, ...spec.inventoryCommand.args.slice(1)]), { filteredUnits: true })
        for (const unit of units.split(/\r?\n/).filter(Boolean)) {
          const label = unit.trim().split(/\s+/)[0]
          const record = await run(command('systemctl', [...args, 'show', '--property=LoadState,Environment', label]))
          if (!/(?:^|[\s=])HOAI_HELPER_LOCK_PROTOCOL=1(?:\s|$)/m.test(record)) return blocked(label) + ' Service owner: ' + user + '.'
        }
      }
    } catch (error) { throw Error('Cannot verify registered Helpers for user ' + user + ' (UID ' + uid + '). ' + error.message) }
  }
  const persistent = await persistentRegistration(spec, fs, run)
  if (persistent) return blocked(persistent.label) + ' Service owner: ' + persistent.user + '.'
  for (const line of list.split(/\r?\n/)) {
    const words = line.trim().split(/\s+/)
    const label = darwin ? words.at(-1) : words[0].replace(/\.service$/, '')
    if (!(darwin ? /^ai\.bgos\.watcher(?:\.[a-z0-9]{1,16})?(?:\.home-[a-f0-9]{8})?$/ :
        /^bgos-watcher(?:-[a-z0-9]{1,16})?(?:-home-[a-f0-9]{8})?$/).test(label) ||
        label === spec.label || label === spec.legacy.label) continue
    const cmd = spec.probeCommand
    const target = darwin ? cmd.args.at(-1).replace(/[^/]+$/, label) : label
    const registration = await run({ ...cmd, args: [...cmd.args.slice(0, -1), target] })
    if (!(darwin ? /^\s*HOAI_HELPER_LOCK_PROTOCOL => 1\s*$/m : /(?:^|[\s=])HOAI_HELPER_LOCK_PROTOCOL=1(?:\s|$)/m).test(registration)) return blocked(label)
  }
  return null
}

// An existing registration can relaunch its entry while the installer is
// copying it. Verify the upgrade path before replacing that entry on disk.
/** @param {WatcherServiceSpec} spec @param {{exec?: import("./watcher-bundle.mjs").Exec, fs?: import("./watcher-bundle.mjs").WatcherFs}} deps */
export async function verifyWatcherInstall(spec, { exec = nodeExec(), fs = nodeFs() } = {}) {
  if (readTransaction(spec.bundleDir, fs)) throw Error('Another Helper installation is in progress.')
  const failure = writeFiles(spec, fs, ['script'])
  if (failure) throw Error(failure)
  const ran = []
  for (const command of [spec.probeCommand, spec.legacy.probeCommand]) {
    const job = await probeRegistration(spec, command, exec, ran, fs)
    if (job.state === 'unknown' || job.state === 'foreign') throw Error(refusal(spec, job))
  }
  const blocked = await checkOtherRegistrations(spec, exec, ran, fs)
  if (blocked) throw Error(blocked)
}

// An older POSIX watcher also executes the staged entry's help command
// before swapping its bundle. Its own service manager serializes replacement
// on exit. Refuse that update when a second pre-lock registration needs an
// installer handoff. Windows upgrades run the installer from the old VBS.
export async function verifyStagedWatcherUpgrade(spec, { exec, fs }) {
  const ran = []
  const own = await probeRegistration(spec, spec.probeCommand, exec, ran, fs)
  const old = await probeRegistration(spec, spec.legacy.probeCommand, exec, ran, fs)
  if ([own, old].some(job => job.state === 'foreign' || job.state === 'unknown') ||
      [own, old].filter(job => job.state === 'own').length !== 1)
    throw Error('Install the registered Helper before updating this bundle.')
  const blocked = await checkOtherRegistrations(spec, exec, ran, fs)
  if (blocked) throw Error(blocked)
}

/** How long a rename waits for the old launchd job to be gone (bootout returns before it has unloaded). */
export const LAUNCHD_UNLOAD_WAIT = Object.freeze({ attempts: 10, delayMs: 500 })

/**
 * macOS rollback: the OLD job is loaded again, and only once it is listed is
 * the new plist removed, so the next login loads exactly one of them. A
 * bootout that succeeded may still be unloading, so the restore bootstrap
 * retries (LAUNCHD_BOOTSTRAP_RETRY) instead of trusting a listing. When the
 * old job cannot be loaded again, its plist goes and the new one stays: the
 * next login starts the watcher from it, once.
 */
async function restoreLegacyJob(spec, { exec, fs, sleep, ran }, retired) {
  let old = await probeRegistration(spec, spec.legacy.probeCommand, exec, ran, fs)
  if (retired || old.state === 'absent') {
    await runLadder(lenient(spec.legacy.restoreCommands), exec, ran, sleep)
    old = await probeRegistration(spec, spec.legacy.probeCommand, exec, ran, fs)
  }
  if (old.state === 'absent') {
    removeLegacyFiles(spec, fs)
    return false
  }
  removeFiles(spec, fs, ['service'])
  return true
}

/** macOS: poll until the old job is no longer listed; true once it is gone. */
async function waitUntilUnloaded(spec, { exec, fs, sleep, ran }, probe = spec.legacy.probeCommand) {
  for (let attempt = 1; attempt <= LAUNCHD_UNLOAD_WAIT.attempts; attempt++) {
    const job = await probeRegistration(spec, probe, exec, ran, fs)
    if (job.state === 'absent') return true
    if (attempt < LAUNCHD_UNLOAD_WAIT.attempts) await sleep(LAUNCHD_UNLOAD_WAIT.delayMs)
  }
  return false
}

/**
 * Rename this HOME's OLD registration (`retire`: its artifacts the probe proved
 * this HOME's) to the scoped one. Returns null, or the failure. Never two
 * watchers of this HOME at once, and the old registration goes only once the
 * new one is in place (or, on macOS, is put back when the new one does not
 * come up).
 *
 * win32: register the new task (a logon trigger, it starts nothing), retire the
 * old Run value then the old task, then stop this bundle's watcher and start
 * it under the new name. A failed retire unregisters the new task again.
 *
 * linux: the new unit is enabled (not started) with a drop-in that makes it
 * conflict with the old one, the old one is disabled (not stopped), then ONE
 * `start` of the new unit: the user manager stops the old unit and starts the
 * new one as one job. An installer running inside the old unit's cgroup (the
 * daemon of an agent the watcher started on the recipe tier) dies when the old
 * unit stops; the manager still finishes the job, so the watcher comes back
 * under the new name, as it always came back from a `restart`.
 *
 * macOS cannot register without starting (bootstrap + RunAtLoad): the old job
 * is booted out, the rename waits until it is no longer listed (bootout returns
 * before it has unloaded), then the new job is bootstrapped; when it does not
 * come up the old one is bootstrapped again.
 */
async function migrate(spec, retire, ctx) {
  const { exec, fs, sleep, ran } = ctx
  const ladder = (cmds) => runLadder(cmds, exec, ran, sleep)
  if (spec.kind === 'launchd') {
    await ladder(lenient(spec.unregisterCommands))
    const bootout = await ladder([spec.legacy.retire.job])
    const gone = bootout ? false : await waitUntilUnloaded(spec, ctx)
    const failure = bootout ?? (gone ? await ladder(spec.installCommands) : `the old job "${spec.legacy.label}" was still loaded after ${LAUNCHD_UNLOAD_WAIT.attempts} checks`)
    if (failure) {
      const back = await restoreLegacyJob(spec, ctx, !bootout)
      return back
        ? `migration rolled back (the old job "${spec.legacy.label}" is loaded again): ${failure}`
        : `migration failed and the old job "${spec.legacy.label}" could not be loaded again; its plist is removed and the new one stays, so the next login starts the watcher once: ${failure}`
    }
    removeLegacyFiles(spec, fs)
    return ladder(spec.startCommands)
  }
  if (spec.kind === 'systemd') {
    const dropIn = spec.renameDropIn
    try {
      fs.writeFile(dropIn.path, dropIn.content)
    } catch (err) {
      return `write ${dropIn.path} failed: ${String(err?.message ?? err)}`
    }
    const removeDropIn = () => {
      try {
        if (fs.exists(dropIn.path)) fs.rm(dropIn.path)
      } catch {
        // A drop-in left behind only orders the new unit after the old one; harmless.
      }
    }
    const registered = await ladder(spec.registerCommands)
    if (registered) {
      removeDropIn()
      return registered
    }
    const disabled = await ladder(spec.legacy.disableCommands)
    if (disabled) {
      await ladder(lenient(spec.unregisterCommands))
      removeDropIn()
      await ladder(lenient(spec.registerCommands.slice(0, 1)))
      return `migration rolled back (the new unit was disabled again, the old "${spec.legacy.label}" stays): ${disabled}`
    }
    const swapped = await ladder(spec.swapCommands)
    if (swapped) {
      await ladder(lenient([...spec.unregisterCommands, ...spec.legacy.restoreCommands]))
      removeDropIn()
      await ladder(lenient(spec.registerCommands.slice(0, 1)))
      return `migration rolled back (the old unit "${spec.legacy.label}" is enabled and started again): ${swapped}`
    }
    removeDropIn()
    removeLegacyFiles(spec, fs)
    return ladder(spec.installCommands)
  }
  const registered = await ladder(spec.installCommands)
  if (registered) return registered
  // A Run key value before the task: whichever fails, an old registration is still there for the rollback.
  for (const artifact of [...retire].sort((a, b) => (a.what === 'run' ? -1 : b.what === 'run' ? 1 : 0))) {
    const failure = await ladder([spec.legacy.retire[artifact.what]])
    if (failure) {
      await ladder(lenient(spec.unregisterCommands))
      const restored = await ladder(spec.legacy.restoreCommands)
      if (restored) return 'Could not restart the old registered Helper: ' + restored
      return `migration rolled back (the new task was unregistered again, the old "${spec.legacy.label}" stays): ${failure}`
    }
  }
  return ladder(spec.startCommands)
}

const INSTALL_TRANSACTION = 'install-transaction.json'
const saveRecord = (fs, path, value) => fs.writeFile(path, JSON.stringify(value), { atomic: true, durable: true, mode: 0o600 })
const readRecord = (fs, path) => {
  const raw = fs.readFile(path)
  if (raw == null && fs.exists(path)) throw Error('Cannot read Helper installation record ' + path)
  return raw == null ? null : JSON.parse(raw)
}
const outcome = (ok, message, ran = []) => ({ ok, message, ran, notes: [], legacy: null })

const validId = id => typeof id === 'string' && /^\.install-[a-f0-9-]{36}$/.test(id)
const objectRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const optionalBool = (record, key) => !(key in record) || typeof record[key] === 'boolean'
const validUid = uid => Number.isSafeInteger(uid) && uid >= 0 && uid <= 0xffffffff

function installId(stage) {
  const id = posixPath.basename(stage)
  if (!validId(id)) throw Error('Invalid Helper installation directory.')
  return id
}

function pendingInstallation(id) {
  return { ...outcome(false, 'Helper installation pending: ' + id), pending: true, id }
}

function recoveryRequired(id, record) {
  return { ...outcome(false, 'Inspect the ' + record + ' and restore a verified copy before retrying the Helper installation.'),
    id, recoveryRequired: true }
}

// An absent file and an unreadable, truncated or misdirected record have
// different meanings. A bad file stays in place for inspection and fences
// admission and reclamation for its own ID.
function checkedRecord(fs, path, id, name, valid) {
  try {
    const raw = fs.readFile(path)
    if (raw == null && !fs.exists(path) && !fs.stat(path, true)) return null
    const value = JSON.parse(raw)
    if (objectRecord(value) && valid(value)) return value
  } catch { /* Surface the same recovery state through status and admission. */ }
  return recoveryRequired(id, name)
}

// The shared file is a registration fence and a trial signal for older binaries.
// New workers obtain every rollback input from the record named by the install ID.
const activePhases = ['preparing', 'prepared', 'trial', 'restoring']
const validMode = mode => Number.isInteger(mode) && mode >= 0 && mode <= 0o7777
const enablements = ['enabled', 'enabled-runtime', 'disabled']

function validRegistration(saved, target, path) {
  return objectRecord(saved) && saved.label === target.label && saved.path === path &&
    (typeof saved.original === 'string' || saved.original === null && !saved.active) &&
    validMode(saved.mode) && typeof saved.active === 'boolean' &&
    (enablements.includes(saved.enabled) || target.kind === 'launchd' && saved.enabled === null)
}

function validSnapshot(value, spec) {
  if (!objectRecord(value) || !validMode(value.mode)) return false
  if (value.legacy || value.scoped) {
    if (!validRegistration(value.legacy, { ...spec, ...spec.legacy }, spec.legacy.files[0]) ||
        !validRegistration(value.scoped, spec, spec.files[0].path) ||
        value.original !== value.scoped.original) return false
  } else if (typeof value.original !== 'string') return false
  return value.refreshEnablement == null || enablements.includes(value.refreshEnablement)
}

function validInventory(files) {
  const validFile = name => typeof name === 'string' && !name.includes('\\') &&
    !name.split('/').some(part => !part || part === '.' || part === '..') &&
    (name.startsWith('bin/') || name.startsWith('lib/') || name === 'manifest.json' || name === CREDENTIALS_FILE_NAME)
  return objectRecord(files) && ['prior', 'next'].every(key =>
    Array.isArray(files[key]) && files[key].every(validFile) && new Set(files[key]).size === files[key].length)
}

function readTransaction(dir, fs) {
  const fence = checkedRecord(fs, joinDir(dir, INSTALL_TRANSACTION), null, 'active installation transaction',
    value => validId(value.id) && activePhases.includes(value.phase))
  if (fence && !fence.recoveryRequired) {
    const saved = readInstallRecord(dir, fence.id, fs)
    return activePhases.includes(saved?.phase) ? { id: fence.id, phase: saved.phase, format: 1 } : fence
  }
  // Power can fail between the authoritative write and publication of the fence.
  for (const id of recordIds(dir, fs)) {
    const saved = readInstallRecord(dir, id, fs)
    if (activePhases.includes(saved?.phase)) return { id, phase: saved.phase, format: 1 }
  }
  return fence
}

function managerIdentity(value) {
  return objectRecord(value) && (value.platform === 'darwin' && validUid(value.uid) ||
    value.platform === 'linux' && (validUid(value.uid) || value.uid === null))
}

function validCompletion(plan, decision, dir) {
  if (!objectRecord(plan) || !(plan.after === null || validId(plan.after) || plan.after === 'damaged')) return false
  if (decision.canceled) {
    const worker = plan.worker
    return plan.action === 'cancel' && managerIdentity(worker) && typeof worker.home === 'string' &&
      posixPath.isAbsolute(worker.home) && watcherHome(worker.home) === dir && typeof worker.receiptAware === 'boolean'
  }
  return plan.worker === undefined && (plan.action === 'worker' || (plan.action === 'rejected' && !decision.ok))
}

function validDecision(value, id, dir) {
  return validId(id) && value.id === id && typeof value.ok === 'boolean' &&
    (typeof value.message === 'string' || (value.canceled === true && value.message === undefined)) &&
    optionalBool(value, 'canceled') && !(value.canceled && value.ok) &&
    ['version', 'fingerprint'].every(key => value[key] === undefined || typeof value[key] === 'string') &&
    (value.notes === undefined || Array.isArray(value.notes) && value.notes.every(note => typeof note === 'string')) &&
    (value.ran === undefined || Array.isArray(value.ran)) &&
    !('pending' in value || 'recoveryRequired' in value) &&
    (value.completion === undefined || validCompletion(value.completion, value, dir))
}

function validInput(value, dir, id, platform) {
  return managerIdentity(value) && (!platform || platform === value.platform) &&
    (value.installationId === undefined || value.installationId === id && value.receiptAware === true) &&
    typeof value.home === 'string' && posixPath.isAbsolute(value.home) && watcherHome(value.home) === dir &&
    typeof value.nodePath === 'string' && posixPath.isAbsolute(value.nodePath) &&
    !('bundleDir' in value || 'canceled' in value || 'recoveryRequired' in value || 'exists' in value) &&
    typeof value.username === 'string' && objectRecord(value.env) && typeof value.env.PATH === 'string' &&
    value.env[SERVICE_NAMESPACE_ENV] === serviceNamespace(value.env) &&
    ['refresh', 'canceling', 'receiptAware'].every(key => optionalBool(value, key))
}

function validJournal(value, id, dir) {
  if (value.format !== 1 || value.id !== id || !validInput(value.input, dir, id) ||
      value.input.installationId !== id || typeof value.input.refresh !== 'boolean' ||
      !Number.isSafeInteger(value.submittedAt) || !(value.checkedAt === null || Number.isSafeInteger(value.checkedAt)) ||
      !(value.baseManifest === null || typeof value.baseManifest === 'string' && /^[a-f0-9]{64}$/.test(value.baseManifest)) ||
      !(value.predecessor === null || validId(value.predecessor)) || !Number.isSafeInteger(value.sequence)) return false
  if (activePhases.includes(value.phase)) {
    const undo = value.snapshot
    return validSnapshot(undo, watcherServiceSpec(value.input)) &&
      ['legacy', 'scoped', 'refreshEnablement', 'failure', 'files'].every(key => Object.hasOwn(undo, key)) &&
      (undo.pid === null || typeof undo.pid === 'string' && /^[1-9][0-9]*$/.test(undo.pid)) &&
      (undo.failure === null || typeof undo.failure === 'string') &&
      (value.phase === 'preparing' ? undo.files === null : validInventory(undo.files)) &&
      value.decision === null
  }
  if (value.snapshot !== null) return false
  if (value.phase === 'submitted' || value.phase === 'canceling') return value.decision === null
  return ['terminal', 'done'].includes(value.phase) && objectRecord(value.decision) &&
    validDecision(value.decision, id, dir) && typeof value.decision.message === 'string' &&
    Array.isArray(value.decision.ran) && Array.isArray(value.decision.notes) && 'legacy' in value.decision &&
    (value.phase === 'terminal' ? !!value.decision.completion : !value.decision.completion)
}

function readInstallRecord(dir, id, fs) {
  const current = checkedRecord(fs, journalPath(dir, id), id, 'per-ID installation record', value => {
    const { digest, ...body } = value
    return digest === journalDigest(body) && validJournal(body, id, dir)
  })
  return current ?? checkedRecord(fs, resultPath(dir, id), id, 'per-ID decision',
    value => !value.recordFormat && validDecision(value, id, dir))
}

function readDecision(dir, id, fs) {
  const value = readInstallRecord(dir, id, fs)
  return value?.format === 1 ? value.decision : value
}

function journalDigest(body) {
  return createHash('sha256').update(JSON.stringify(body)).digest('hex')
}

function writeJournal(dir, value, fs) {
  if (!validJournal(value, value.id, dir)) throw Error('Incomplete Helper installation record for ' + value.id)
  const { digest: previousDigest, ...body } = value
  saveRecord(fs, journalPath(dir, value.id), { ...body, digest: journalDigest(body) })
}

function recordIds(dir, fs) {
  return [...new Set([...fs.listDir(joinDir(dir, 'install-records')), ...fs.listDir(joinDir(dir, 'install-results'))])].filter(name => name.endsWith('.json'))
    .map(name => name.slice(0, -5)).filter(validId)
}

// The atomic writer appends one randomUUID to its destination.
function tempRecordId(name) {
  const match = /^(\.install-[a-f0-9-]{36})\.json\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.exec(name)
  return match?.[1]
}

function newestInstallation(dir, fs, committedOnly = false) {
  let newest = null
  for (const id of recordIds(dir, fs)) {
    const record = readInstallRecord(dir, id, fs)
    if (record?.decision && (!committedOnly || record.decision.ok) && (!newest || newest.sequence < record.sequence)) newest = record
  }
  return newest
}

function installedManifestDigest(dir, fs) {
  const path = joinDir(dir, 'manifest.json')
  const manifest = fs.readFile(path)
  if (manifest == null && fs.exists(path)) throw Object.assign(Error('Cannot read the registered Helper manifest.'), { code: 'EIO' })
  return manifest == null ? null : createHash('sha256').update(manifest).digest('hex')
}

function newJournal(dir, id, input, fs) {
  return { format: 1, id, phase: 'submitted', submittedAt: Date.now(), checkedAt: null,
    predecessor: newestInstallation(dir, fs, true)?.id ?? null, baseManifest: installedManifestDigest(dir, fs), sequence: 0,
    input: { ...input, installationId: id, receiptAware: true, refresh: input.refresh === true },
    snapshot: null, decision: null }
}

function publicDecision(record) {
  if (!record?.completion) return record
  const { completion, ...decision } = record
  return decision
}

function readLatest(dir, fs) {
  return checkedRecord(fs, joinDir(dir, 'install-result.json'), null, 'latest installation pointer',
    value => validId(value.id) && (Object.keys(value).length === 1 || !('completion' in value) && validDecision(value, value.id, dir)))
}

function latestId(dir, fs) {
  const pointer = readLatest(dir, fs)
  return pointer?.recoveryRequired ? 'damaged' : pointer?.id ?? null
}

function activationInput(dir, id, fs, platform, value) {
  if (!validId(id)) throw Error('Invalid Helper installation ID.')
  if (value?.recoveryRequired) return value
  if (value?.format === 1) return (!platform || platform === value.input.platform) ? value.input : recoveryRequired(id, 'worker platform')
  return checkedRecord(fs, joinDir(joinDir(dir, id), 'activation.json'), id, 'activation journal', value =>
    value.canceled === true ? managerIdentity(value) && (!platform || platform === value.platform) &&
      Object.keys(value).every(key => ['platform', 'uid', 'canceled'].includes(key)) : validInput(value, dir, id, platform))
}

export function watcherActivationInput(dir, id, fs, platform) {
  if (!validId(id)) throw Error('Invalid Helper installation ID.')
  return activationInput(dir, id, fs, platform, readInstallRecord(dir, id, fs))
}

function installationRecords(dir, id, fs, platform = undefined) {
  if (!validId(id)) throw Error('Invalid Helper installation ID.')
  const saved = readInstallRecord(dir, id, fs)
  const journal = saved?.format === 1 ? saved : null
  const record = journal ? journal.decision : saved
  const activation = activationInput(dir, id, fs, platform, saved)
  const worker = record?.completion?.worker
  let problem
  if (record?.recoveryRequired) problem = record
  else if (activation?.recoveryRequired) problem = activation
  else if (worker && ((platform && worker.platform !== platform) ||
      (activation && (worker.platform !== activation.platform || worker.uid !== activation.uid))))
    problem = recoveryRequired(id, 'conflicting worker identities')
  else if ((activation?.canceled && !record?.canceled) || (activation?.canceling && record && !record.canceled))
    problem = recoveryRequired(id, 'conflicting cancellation and decision records')
  else if (!record && !activation && fs.exists(joinDir(joinDir(dir, id), 'owner')))
    problem = recoveryRequired(id, 'missing activation journal')
  let previous = null
  const fence = readTransaction(dir, fs)
  if (journal && activePhases.includes(journal.phase)) {
    previous = { ...journal.snapshot, phase: journal.phase, id }
    if (fence && fence.id !== id) problem = recoveryRequired(id, 'conflicting active installation')
  } else if (fence?.id === id && (!record || record.canceled)) {
    if (!activation || activation.canceled || journal || !validSnapshot(fence, watcherServiceSpec(activation))) problem = recoveryRequired(id, 'incomplete active installation transaction')
    else previous = fence
  }
  return { dir, id, platform, fs, record, activation, problem, journal, previous, fence }
}

// A crash can leave a receipt to finalize after the stage itself was removed.
export function watcherInstallationsToReconcile(dir, fs) {
  const ids = new Set()
  const unrecorded = new Set(fs.listDir(dir).filter(validId))
  for (const id of recordIds(dir, fs)) {
    const record = readInstallRecord(dir, id, fs)
    if (record) unrecorded.delete(id)
    if (record?.phase !== 'done' && (record?.format || record?.completion || record?.recoveryRequired || record?.canceled)) ids.add(id)
  }
  for (const name of fs.listDir(joinDir(dir, 'install-records'))) {
    const id = tempRecordId(name)
    if (id) ids.add(id)
  }
  for (const id of unrecorded) ids.add(id)
  const active = readTransaction(dir, fs)
  if (validId(active?.id)) ids.add(active.id)
  return ids
}

export function watcherInstallationById(dir, id, fs) {
  const { record, activation, problem } = installationRecords(dir, id, fs)
  return problem ?? publicDecision(record) ?? (activation && pendingInstallation(id))
}

export function lastWatcherInstallation(dir, fs) {
  const latest = readLatest(dir, fs)
  if (!latest) {
    const newest = newestInstallation(dir, fs)
    if (newest && recordIds(dir, fs).every(id => readInstallRecord(dir, id, fs)?.format === 1))
      return publicDecision(newest.decision)
    const terminals = recordIds(dir, fs).map(id => readDecision(dir, id, fs)).filter(Boolean)
    if (terminals.some(record => record.recoveryRequired)) return recoveryRequired(null, 'unreadable installation history')
    if (terminals.length === 1) return publicDecision(terminals[0])
    return terminals.length ? recoveryRequired(null, 'ambiguous latest installation order') : null
  }
  if (latest.recoveryRequired) return latest
  for (const id of recordIds(dir, fs)) {
    if (id === latest.id) continue
    const receipt = readInstallRecord(dir, id, fs)
    if (receipt?.canceled && !receipt.completion) {
      const input = activationInput(dir, id, fs, undefined, receipt)
      if (input && !input.canceled && !input.recoveryRequired) return recoveryRequired(id, 'ambiguous order of legacy installation decisions')
    }
  }
  const decision = watcherInstallationById(dir, latest.id, fs)
  if (!decision || decision.pending) return recoveryRequired(latest.id, 'missing per-ID decision')
  if (latest.ok !== undefined && (latest.ok !== decision.ok || latest.canceled !== decision.canceled))
    return recoveryRequired(latest.id, 'conflicting latest installation pointer')
  return decision
}

// The per-ID decision is both the fence existing workers understand and a
// write-ahead record for latest publication and cleanup. Compare its saved
// predecessor by ID, so replay cannot displace a later (even legacy) writer.
function publishLatest(dir, record, fs) {
  const latest = latestId(dir, fs)
  if (latest === 'damaged' && record.completion.after !== 'damaged') return false
  if (latest === record.completion.after || latest === null) {
    saveRecord(fs, joinDir(dir, 'install-result.json'), publicDecision(record))
  }
  return true
}

function beginDecision(dir, decision, action, fs, worker = undefined) {
  // Serialize pointer publication across two issuers that both lose power
  // immediately after writing their receipts. Admission holds the install lock.
  for (const id of recordIds(dir, fs)) {
    const older = readDecision(dir, id, fs)
    if (older?.completion) publishLatest(dir, older, fs)
  }
  const record = { ...decision, completion: { after: latestId(dir, fs), action, worker } }
  const journal = readInstallRecord(dir, decision.id, fs)
  if (journal?.format === 1) {
    writeJournal(dir, { ...journal, phase: 'terminal', snapshot: null, decision: record,
      sequence: (newestInstallation(dir, fs)?.sequence ?? 0) + 1 }, fs)
  } else saveRecord(fs, resultPath(dir, decision.id), record)
  return record
}

// A previously installed manager may start this entry on its own. Only the
// canonical entry admitted after publication participates in the trial.
export function watcherInstallTrial(dir, fs, sleep = defaultSleep) {
  const fence = readTransaction(dir, fs)
  if (!fence || fence.recoveryRequired) return null
  const records = installationRecords(dir, fence.id, fs)
  if (records.problem) return null
  const transaction = records.previous
  if (!transaction || !['trial', 'restoring'].includes(transaction.phase)) return null
  const trial = transaction.phase === 'trial'
  const stage = joinDir(dir, installId(transaction.id))
  const manifest = parseBundleManifest(fs.readFile(joinDir(trial ? stage : dir, 'manifest.json')))
  if (trial && !manifest) throw Error('Cannot read the trial Helper manifest.')
  return {
    manifest,
    /** @param {import('./watcher-bundle.mjs').Exec} [exec] */
    async ready(exec = nodeExec()) {
      if (trial) {
        if (bundleFingerprint(dir, fs, manifest.files) !== manifest.fingerprint) throw Error('The initialized Helper does not match the staged installation.')
        saveRecord(fs, joinDir(stage, 'ready.json'), { id: transaction.id, pid: process.pid, fingerprint: manifest.fingerprint })
      }
      // Admit jobs only after this installation's decision. A rollback stops
      // the trial process before restoring the registered service.
      let nextCheck = 0
      for (;;) {
        const result = publicDecision(readDecision(dir, transaction.id, fs))
        if (result) {
          if (result.recoveryRequired || (trial && !result.ok)) throw Error(result.message)
          return result
        }
        if (performance.now() >= nextCheck) {
          const { home, platform } = records.activation
          await withInstallationLock({ fs }, () => reconcileWatcherSubmission(home, platform, transaction.id, { fs, exec }))
          nextCheck = performance.now() + 5000
        }
        await sleep(100)
      }
    },
  }
}

const workerLabel = id => 'hoai-helper-install-' + id.slice(9)
export const AUTO_REFRESH_RETRY_MS = 60 * 60_000

async function workerStatus(platform, uid, id, exec, active = false) {
  const label = workerLabel(id)
  const darwin = platform === 'darwin'
  const cmd = darwin ? command('launchctl', ['print', 'gui/' + uid + '/' + label]) :
    command('systemctl', ['--user', 'show', active ? '--property=LoadState,ActiveState' : '--property=LoadState', label + '.service'])
  try {
    const result = await exec(cmd.file, cmd.args, { timeoutMs: 5000, killSignal: 'SIGKILL' })
    if (!result.error && !result.timedOut) {
      if (darwin ? result.code === 113 : [0, 4].includes(result.code) && /^LoadState=not-found$/m.test(result.stdout ?? '')) return 'absent'
      if (result.code === 0) {
        const text = result.stdout ?? ''
        const state = /^\s*state = (.+)$/m.exec(text)?.[1].trim()
        const exited = active ? /^\s*last exit code = -?\d+\s*$/m : /^\s*last exit code = 0\s*$/m
        if (darwin && ['not running', 'exited'].includes(state) && exited.test(text) &&
            !/^\s*pid = [1-9]\d*\s*$/m.test(text)) return 'launchd-stopped'
        // Only an active transaction needs redelivery. A submitted transient
        // unit is collected on exit and its confirmed absence cancels the request.
        if (!darwin && active && /^ActiveState=(?:inactive|failed)$/m.test(text)) return 'systemd-inactive'
        return 'present'
      }
    }
  } catch { /* A failed lookup leaves ownership unresolved. */ }
  return 'unknown'
}

function workerPlist(label, args, retry, interval = 2) {
  return '<plist version="1.0"><dict><key>Label</key><string>' + label +
    '</string><key>ProgramArguments</key><array>' + args.map(arg => '<string>' + xmlEscape(arg) + '</string>').join('') +
    '</array><key>RunAtLoad</key><true/>' + (retry ?
      '<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>' + interval + '</integer>' : '') +
    '</dict></plist>'
}

async function kickstartWorker(uid, id, exec) {
  await exec('launchctl', ['kickstart', 'gui/' + uid + '/' + workerLabel(id)], { timeoutMs: 10000 })
}

function retainCanceledInputs(stage, activation, fs) {
  const journal = joinDir(stage, 'activation.json')
  const entry = watcherScriptPath(joinDir(stage, 'owner')), stub = '// Installation canceled.\n'
  const options = { mode: 0o600, atomic: true, durable: true }
  // An already-read command still names this entry. A later bootstrap reads
  // the replacement plist and can run even after the submitting Node is gone.
  if (fs.readFile(entry) !== stub) fs.writeFile(entry, stub, options)
  if (activation.platform === 'darwin') {
    const plist = joinDir(stage, 'owner.plist'), noop = workerPlist(workerLabel(installId(stage)), ['/usr/bin/true'], false)
    if (fs.readFile(plist) !== noop) {
      // A previous release may already have compacted the stage. Restore
      // the marker its suspended caller understands before upgrading its plist.
      if (activation.canceled && !fs.exists(journal)) saveRecord(fs, journal, activation)
      fs.writeFile(plist, noop, options)
    }
  }
}

async function reclaimCanceledPayload(stage, activation, fs, exec) {
  const { platform, uid } = activation, id = installId(stage)
  let status = await workerStatus(platform, uid, id, exec)
  if (status === 'launchd-stopped') {
    try {
      const removed = await exec('launchctl', ['bootout', 'gui/' + uid + '/' + workerLabel(id)], { timeoutMs: 10000 })
      if (removed.error || removed.timedOut || ![0, 113].includes(removed.code)) return
    } catch { return }
    status = await workerStatus(platform, uid, id, exec)
  }
  // A running or unidentified worker might still be importing its modules.
  if (status !== 'absent') return false
  if (activation.canceled) return true
  const owner = joinDir(stage, 'owner'), bin = joinDir(owner, 'bin'), journal = joinDir(stage, 'activation.json')
  for (const name of fs.listDir(bin)) if (name !== 'hoai-watcher.mjs') fs.rm(joinDir(bin, name))
  for (const name of fs.listDir(owner)) if (name !== 'bin') fs.rm(joinDir(owner, name))
  for (const name of fs.listDir(stage)) if (!['owner', 'owner.plist', 'activation.json'].includes(name)) fs.rm(joinDir(stage, name))
  if (activation.receiptAware) fs.rm(journal)
  // Older callers only recognize this filename as a transfer of ownership.
  else saveRecord(fs, journal, { canceled: true, platform, uid })
  return true
}

function canceledDecision(id) {
  return { ...outcome(false, 'Canceled the installation after the manager reported its worker absent.'), id, canceled: true }
}

function compactedWorker(stage, platform, uid, fs) {
  if (platform !== 'darwin' || !validUid(uid)) return null
  // Old receipts did not retain the submitter's identity. Check the complete
  // bootstrap for this exact stage before using the installer's GUI domain.
  const plist = fs.readFile(joinDir(stage, 'owner.plist'))
  const label = workerLabel(installId(stage))
  const runtime = xmlUnescape(/<key>ProgramArguments<\/key><array><string>([^<]+)<\/string>/.exec(plist ?? '')?.[1] ?? '')
  const entry = watcherScriptPath(joinDir(stage, 'owner'))
  if (plist !== workerPlist(label, ['/usr/bin/true'], false) &&
      !(posixPath.isAbsolute(runtime) && [1, 2].some(interval =>
        plist === workerPlist(label, [runtime, entry, 'activate-staged'], true, interval)))) return null
  return { canceled: true, platform, uid }
}

async function finishDecision(dir, record, activation, fs, exec) {
  const { id, completion } = record
  const owner = readTransaction(dir, fs)
  if (owner?.recoveryRequired || (record.canceled && owner?.id === id)) return recoveryRequired(id, 'active installation transaction')
  const stage = joinDir(dir, id)
  // Older trial binaries wait on a plain receipt. It is a projection written only
  // after the authoritative decision, and can be regenerated after any interruption.
  if (completion && fs.exists(journalPath(dir, id)))
    saveRecord(fs, resultPath(dir, id), { ...publicDecision(record), recordFormat: 1 })
  if (record.canceled && activation) {
    if (completion && !activation.receiptAware && !fs.exists(joinDir(stage, 'activation.json'))) {
      saveRecord(fs, joinDir(stage, 'activation.json'), { canceled: true, platform: activation.platform, uid: activation.uid })
    }
    retainCanceledInputs(stage, activation, fs)
  }
  if (completion && !publishLatest(dir, record, fs)) return recoveryRequired(id, 'latest installation pointer')
  // Upgrade a torn receipt from an older writer without ordering metadata.
  if (!completion && record.canceled) {
    const latest = latestId(dir, fs)
    if (latest === null && lastWatcherInstallation(dir, fs)?.id === id) saveRecord(fs, joinDir(dir, 'install-result.json'), record)
    else if (latest !== id && activation && !activation.canceled)
      return recoveryRequired(id, 'ambiguous order of legacy installation decisions')
  }
  if (record.canceled) {
    if (activation && !await reclaimCanceledPayload(stage, activation, fs, exec)) return publicDecision(record)
  } else if (completion?.action === 'rejected') {
    fs.rm(stage)
  } else {
    const path = joinDir(dir, INSTALL_TRANSACTION)
    if (owner?.id === id) fs.rm(path)
    for (const name of ['previous', CREDENTIALS_FILE_NAME, 'bin', 'lib']) fs.rm(joinDir(stage, name))
  }
  const decision = publicDecision(record)
  if (completion) {
    const journal = readInstallRecord(dir, id, fs)
    if (journal?.format === 1) writeJournal(dir, { ...journal, phase: 'done', decision }, fs)
    else saveRecord(fs, resultPath(dir, id), decision)
  }
  return decision
}

async function recoverInstallation(records, ctx) {
  try {
    const decision = await applyRecovery(records, ctx)
    if (ctx.cleanupSpec && decision && !decision.pending && !decision.canceled && !decision.recoveryRequired)
      await releaseFinishedWorker(ctx.cleanupSpec, records.id, records.fs, ctx.exec)
    return decision
  } catch (error) {
    if (!['EACCES', 'EROFS', 'EPERM', 'ENOSPC', 'EIO'].includes(error.code)) throw error
    const { id, fs, activation } = records
    const failed = { ...outcome(false, 'Helper installation ' + id + ' failed: ' + error.message), id }
    // Persist outside the read-only stage. An active rollback keeps all its evidence.
    const current = installationRecords(records.dir, id, fs, records.platform)
    if (!activation || current.previous || current.record || current.problem) return { ...failed, recoveryRequired: true }
    try {
      const { home, platform, uid, receiptAware = false } = activation
      const record = beginDecision(records.dir, { ...failed, canceled: true }, 'cancel', fs, { home, platform, uid, receiptAware })
      publishLatest(records.dir, record, fs)
      return publicDecision(record)
    } catch (writeError) {
      return { ...failed, recoveryRequired: true, message: failed.message + '. ' + writeError.message }
    }
  }
}

function rollbackProblem({ dir, id, previous, journal, fs }) {
  if (previous.phase === 'preparing') return null
  const stage = joinDir(dir, id)
  const files = journal ? previous.files : checkedRecord(fs, joinDir(stage, 'publication.json'), id, 'rollback inventory', validInventory)
  // Old rollback code unlinked the inventory only after restoring the bundle.
  if (!files && !journal && previous.phase === 'restoring' && fs.exists(joinDir(stage, 'previous'))) return null
  if (!validInventory(files) || files.prior.some(name => fs.readFile(joinDir(joinDir(stage, 'previous'), name)) === null))
    return recoveryRequired(id, 'rollback inventory or previous Helper files')
  return null
}

// All entry points use this table under the installation lock. A delivery owns
// the lifetime lease while it runs. An observer cannot stop its own service.
const recoveryTable = Object.freeze({
  //                       manager worker                heartbeat / status / submitter
  damaged:                 { delivery: 'report',          observer: 'report' },
  active:                  { delivery: 'restore',         observer: 'check worker' },
  terminal:                { delivery: 'finish decision', observer: 'finish decision' },
  canceling:               { delivery: 'cancel',          observer: 'cancel' },
  superseded:              { delivery: 'cancel',          observer: 'cancel' },
  rejected:                { delivery: 'refuse',          observer: 'refuse' },
  submitted:               { delivery: 'activate',        observer: 'check submission' },
})

async function applyRecovery(records, ctx) {
  const { dir, id, platform, fs, record, activation, journal, previous, fence } = records
  const { exec, worker, rejection, cleanupUid } = ctx
  const problem = records.problem ?? (previous && rollbackProblem(records))
  let state
  if (problem) state = 'damaged'
  else if (previous) state = 'active'
  else if (record) state = 'terminal'
  else if (journal?.phase === 'canceling' || activation?.canceling) state = 'canceling'
  else if (journal && (journal.predecessor !== (newestInstallation(dir, fs, true)?.id ?? null) ||
      !fence && journal.baseManifest !== installedManifestDigest(dir, fs))) state = 'superseded'
  else state = rejection ? 'rejected' : 'submitted'

  switch (recoveryTable[state][worker ? 'delivery' : 'observer']) {
    case 'report': return problem
    case 'restore': return executeActivation(records, ctx, previous)
    case 'check worker': {
      const status = await workerStatus(platform, activation.uid, id, exec, true)
      if (status === 'absent') {
        const cmd = submissionCommand(watcherServiceSpec(activation), joinDir(dir, id))
        await exec(cmd.file, cmd.args, { timeoutMs: 10000 })
      } else if (status === 'systemd-inactive') {
        await exec('systemctl', ['--user', 'restart', workerLabel(id) + '.service'], { timeoutMs: 10000 })
      } else if (status === 'launchd-stopped') await kickstartWorker(activation.uid, id, exec)
      return pendingInstallation(id)
    }
    case 'finish decision':
      if (journal?.phase === 'done') return record
      if (record.canceled) {
        const stage = joinDir(dir, id)
        const input = record.completion?.worker ?? activation ?? compactedWorker(stage, platform, cleanupUid, fs)
        if (!record.completion && !input && latestId(dir, fs) !== null) return record
        return finishDecision(dir, record, input, fs, exec)
      }
      if (record.completion) return finishDecision(dir, record, activation, fs, exec)
      if (fence?.id === id) return finishDecision(dir, beginDecision(dir, record, 'worker', fs), activation, fs, exec)
      return record
    case 'cancel':
      return finishCancellation(dir, id, activation, fs, exec, state === 'superseded' ? 'A newer Helper installation superseded this request.' : undefined)
    case 'refuse':
      return finishDecision(dir, beginDecision(dir, rejection, 'rejected', fs), activation, fs, exec)
    case 'activate':
      return ctx.adopt ? ctx.adopt() : executeActivation(records, ctx, null)
    case 'check submission':
      if (!activation || cleanupUid !== undefined) return null
      return ctx.submission ? pendingInstallation(id) : reconcilePending(records, ctx)
  }
}

async function finishCancellation(dir, id, activation, fs, exec, message = undefined) {
  // Only this generation checks intent before a competing transaction. For
  // every earlier admission path the receipt must be the first durable fence.
  if (activation.installationId === id) retainCanceledInputs(joinDir(dir, id), activation, fs)
  const { home, platform, uid } = activation
  const worker = { home, platform, uid, receiptAware: activation.receiptAware === true }
  const decision = canceledDecision(id)
  if (message) decision.message = message
  const record = beginDecision(dir, decision, 'cancel', fs, worker)
  return finishDecision(dir, record, activation, fs, exec)
}

export async function reconcileWatcherSubmission(home, platform, id, { fs, exec, checkedAt = Date.now(), submitted = NaN }) {
  if (!validId(id)) throw Error('Invalid Helper installation ID.')
  const dir = watcherHome(home), stage = joinDir(dir, id)
  const records = installationRecords(dir, id, fs, platform)
  // The submitter holds the installation lock from stage creation to journal publication.
  const journals = joinDir(dir, 'install-records')
  for (const name of fs.listDir(journals)) {
    if (tempRecordId(name) === id && fs.stat(journals, true)?.isDirectory &&
        fs.stat(joinDir(journals, name), true)?.isDirectory === false) fs.rm(joinDir(journals, name))
  }
  if (!records.activation && !records.record && !records.problem && !records.fence?.recoveryRequired &&
      !records.previous && fs.stat(stage, true)?.isDirectory && !fs.stat(joinDir(stage, 'publication.json'), true)) {
    const backup = joinDir(stage, 'previous')
    if (!fs.stat(backup, true) || !fs.listDir(backup, true).length) fs.rm(stage)
  }
  return recoverInstallation(records, { exec, checkedAt, submitted })
}

async function reconcilePending({ dir, id, platform, fs, journal, activation }, { exec, checkedAt = Date.now(), submitted = NaN }) {
  const path = joinDir(joinDir(dir, id), 'activation.json')
  if (journal) {
    const stamp = journal.checkedAt ?? journal.submittedAt
    if (checkedAt >= stamp && checkedAt - stamp < AUTO_REFRESH_RETRY_MS) return pendingInstallation(id)
    writeJournal(dir, { ...journal, checkedAt }, fs)
    const status = await workerStatus(platform, activation.uid, id, exec)
    if (status === 'launchd-stopped') await kickstartWorker(activation.uid, id, exec)
    if (status !== 'absent') return pendingInstallation(id)
    writeJournal(dir, { ...journal, checkedAt, phase: 'canceling' }, fs)
    return finishCancellation(dir, id, activation, fs, exec)
  }
  const next = activation.nextCheckAt
  const bounded = Number.isSafeInteger(next) && next > checkedAt && next <= checkedAt + AUTO_REFRESH_RETRY_MS
  if (bounded && (activation.lastCheckedAt === undefined || activation.lastCheckedAt === next - AUTO_REFRESH_RETRY_MS)) return
  if (next === undefined) {
    const modified = fs.stat(path)?.mtimeMs
    const stamp = Number.isFinite(submitted) ? submitted : modified
    if (stamp - checkedAt <= AUTO_REFRESH_RETRY_MS && modified - checkedAt <= AUTO_REFRESH_RETRY_MS &&
        checkedAt - stamp < AUTO_REFRESH_RETRY_MS) return
  }
  // An out-of-range deadline, a corrected clock, or an invalid file time
  // permits one new bounded reservation. The manager sees it before lookup.
  activation.lastCheckedAt = checkedAt
  activation.nextCheckAt = checkedAt + AUTO_REFRESH_RETRY_MS
  saveRecord(fs, path, activation)
  if (await workerStatus(platform, activation.uid, id, exec) !== 'absent') return
  if (activation.installationId === id) {
    activation.canceling = true
    saveRecord(fs, path, activation)
  }
  return finishCancellation(dir, id, activation, fs, exec)
}

async function removeFinishedWorkers(spec, fs, exec) {
  for (const id of fs.listDir(spec.bundleDir)) {
    if (!validId(id)) continue
    const records = installationRecords(spec.bundleDir, id, fs, spec.platform)
    if (!records.record || records.previous) continue
    await recoverInstallation(records, { exec, cleanupUid: spec.uid, cleanupSpec: spec })
  }
}

async function releaseFinishedWorker(spec, id, fs, exec) {
  const label = workerLabel(id)
  if (spec.kind === 'launchd') {
    const removed = await exec('launchctl', ['bootout', 'gui/' + spec.uid + '/' + label], { timeoutMs: 10000 })
    if (![0, 113].includes(removed.code) || removed.error || removed.timedOut) return
  } else {
    const job = await exec('systemctl', ['--user', 'show', '--property=LoadState', label + '.service'], { timeoutMs: 10000 })
    if (!/^LoadState=not-found$/m.test(job.stdout) || job.error || job.timedOut) return
  }
  fs.rm(joinDir(spec.bundleDir, id))
}

function submissionCommand(spec, stage) {
  const label = workerLabel(installId(stage))
  if (spec.kind === 'launchd') return command('launchctl', ['bootstrap', 'gui/' + spec.uid, joinDir(stage, 'owner.plist')])
  // During rollback this worker may be the only process left to restart the Helper.
  return command('systemd-run', ['--user', '--collect', '--quiet', '--unit=' + label,
    '--property=Restart=on-failure', '--property=RestartSec=2', '--property=StartLimitIntervalSec=0',
    '--property=RestartForceExitStatus=SIGHUP SIGINT SIGTERM SIGPIPE', process.execPath, watcherScriptPath(joinDir(stage, 'owner')), 'activate-staged'])
}

function resumeSubmission(spec, stage, fs, exec, rejection = undefined) {
  const id = installId(stage)
  return recoverInstallation(installationRecords(spec.bundleDir, id, fs, spec.platform), { exec, submission: true, rejection })
}

async function submitActivation(spec, bundle, { fs, exec, sleep, unlock, wait = true }) {
  const stage = bundle.stage, id = installId(stage)
  const label = workerLabel(id)
  await removeFinishedWorkers(spec, fs, exec)
  const journal = newJournal(spec.bundleDir, id, { ...spec.activation, refresh: !wait }, fs)
  writeJournal(spec.bundleDir, journal, fs)
  const owner = joinDir(stage, 'owner')
  // Copy the executing installer's recovery code independently of the trial.
  const source = fileURLToPath(new URL('../', import.meta.url))
  const reader = nodeFs()
  for (const rel of assertWatcherBundleComplete(source, ['bin/hoai-watcher.mjs'], reader)) {
    const content = reader.readFile(joinDir(source, rel))
    if (content == null) throw Error('Cannot retain the Helper installation worker.')
    fs.writeFile(joinDir(owner, rel), content, { mode: 0o600, durable: true })
  }
  const cmd = submissionCommand(spec, stage)
  if (spec.kind === 'launchd') {
    const content = workerPlist(label, [process.execPath, watcherScriptPath(owner), 'activate-staged'], true)
    fs.writeFile(joinDir(stage, 'owner.plist'), content, { mode: 0o600, atomic: true, durable: true })
  }
  await unlock?.()
  const settle = (rejection = undefined) => withInstallationLock({ fs }, () => resumeSubmission(spec, stage, fs, exec, rejection))
  let result
  let dispatched
  try {
    const submission = exec(cmd.file, cmd.args, { timeoutMs: 30000, killSignal: 'SIGKILL', env: { ...process.env, LC_ALL: 'C' } })
    dispatched = submission.dispatched
    result = await submission
  }
  catch (error) { result = { code: null, error: error.message } }
  if (result.code !== 0 || result.timedOut || result.error) {
    const status = await workerStatus(spec.platform, spec.uid, id, exec)
    if (readDecision(spec.bundleDir, id, fs)) return settle()
    // Unknown client diagnostics can describe a lost reply. Reclaim the
    // stage only for a proven non-start or an explicit rejection.
    const rejected = typeof result.code === 'number' && result.code !== 0 && !result.timedOut && !result.error &&
      /^(?:(?:Failed to start transient (?:service )?unit|Bootstrap failed: \d+):\s*)?(?:Access denied|Permission denied|Operation not permitted)\.?$/i.test(result.stderr?.trim() ?? '')
    if (dispatched === false || (status === 'absent' && rejected)) {
      return settle({ ...outcome(false, describeFailure(cmd, result)), id })
    }
    if (status === 'unknown' || status === 'absent') return settle()
  }
  if (wait) {
    for (let i = 0; i < 1800; ++i) {
      if (readDecision(spec.bundleDir, id, fs)) return settle()
      await sleep(100)
    }
  }
  return settle()
}

// A running Helper delegates its own replacement and continues serving until
// the independent worker stops it. Waiting for that worker here would also
// hold the active job's response open through the stop.
export async function submitWatcherRefresh(spec, bundle, { fs, exec, unlock }) {
  const existing = await resumeSubmission(spec, bundle.stage, fs, exec)
  if (existing) return existing
  if (readTransaction(spec.bundleDir, fs)) throw Error('Another Helper installation is in progress.')
  await verifyStagedWatcherUpgrade(spec, { fs, exec })
  return submitActivation(spec, bundle, { fs, exec, unlock, sleep: defaultSleep, wait: false })
}

async function systemdEnablement(label, exec) {
  const result = await exec('systemctl', ['--user', 'is-enabled', label])
  const enabled = result.stdout?.trim()
  if (!result.error && !result.timedOut && (result.code === 0 && ['enabled', 'enabled-runtime'].includes(enabled) ||
      result.code === 1 && enabled === 'disabled')) return enabled
  throw Error('Cannot verify enablement of ' + label)
}

// Retain the manager's registration as well as the file. A running disabled
// legacy unit must be running but still disabled after a failed upgrade.
async function migrationRegistration(spec, registration, path, ctx) {
  const artifact = registration.artifacts[0]
  const original = ctx.fs.readFile(path)
  const mode = ctx.fs.stat(path)?.mode ?? 0o644
  if (!artifact) {
    if (original != null && !fileRecordsHome(spec, original)) throw Error('Cannot verify the existing Helper definition.')
    return { label: spec.label, path, original, mode, active: false, enabled: 'disabled' }
  }
  if (artifact.path !== path || original == null) throw Error('Cannot retain the registered Helper definition.')
  const enabled = spec.kind === 'systemd' ? await systemdEnablement(spec.label, ctx.exec) : null
  return { label: spec.label, path, original, mode, active: artifact.active, enabled }
}

async function activateReplacement(spec, stage, ctx, previous, own, legacy) {
  const { fs, sleep, unlock } = ctx
  const exec = (file, args, opts = {}) => ctx.exec(file, args, { timeoutMs: 20000, ...opts, killSignal: 'SIGKILL' })
  const dir = spec.bundleDir, id = installId(stage), ran = []
  const path = joinDir(dir, INSTALL_TRANSACTION)
  const bundle = stagedPublication(dir, stage, fs)
  const definition = spec.files.find(file => file.role === 'service')
  const darwin = spec.kind === 'launchd'
  const refresh = ctx.refresh
  const context = { fs, exec, sleep, ran }
  const ladder = async commands => {
    const failure = await runLadder(commands, exec, ran, sleep)
    if (failure) throw Error(failure)
  }
  const stop = async () => {
    if (darwin) {
      await ladder(lenient(spec.stopCommands))
      if (!await waitUntilUnloaded(spec, context, spec.probeCommand)) throw Error('The registered Helper is still unloading.')
    } else await ladder(spec.stopCommands.map(c => ({ ...c, ignoreFailure: false })))
  }
  const start = async () => {
    if (darwin) await ladder(spec.installCommands.filter(c => c.args[0] === 'bootstrap'))
    else {
      if (transaction.refreshEnablement || (refresh && !transaction.legacy)) {
        // Stopping and starting leaves persistent and runtime links intact.
        // The activation also identifies refresh journals from before the snapshot.
        await ladder([unit('daemon-reload')])
      } else {
        await ladder(spec.registerCommands)
        await ladder(spec.installCommands.filter(cmd => cmd.file === 'loginctl'))
      }
      await ladder([command('systemctl', ['--user', 'start', spec.label])])
    }
  }
  const oldSpec = { ...spec, ...spec.legacy }
  const oldPath = spec.legacy.files[0]
  const unit = (...args) => command('systemctl', ['--user', ...args])
  async function stopRegistered(target) {
    const job = await probeRegistration(target, target.probeCommand, exec, ran, fs)
    if (job.state === 'absent') return
    if (job.state !== 'own') throw Error(refusal(target, job))
    if (darwin) {
      await ladder([command('launchctl', ['bootout', target.probeCommand.args.at(-1)])])
      if (!await waitUntilUnloaded(target, context, target.probeCommand)) throw Error('The Helper is still unloading.')
    } else await ladder([unit('stop', target.label)])
  }
  async function restoreRegistration(target, path, saved) {
    if (saved.original == null) fs.rm(path)
    else fs.writeFile(path, saved.original, { mode: saved.mode, atomic: true, durable: true })
    if (!darwin) {
      await ladder([unit('daemon-reload')])
      if (saved.original != null) {
        if (saved.enabled === 'enabled-runtime') await ladder([unit('enable', '--runtime', target.label)])
        else await ladder([unit(saved.enabled === 'enabled' ? 'enable' : 'disable', target.label)])
      }
    }
    if (saved.active) {
      await ladder(darwin ? [command('launchctl', ['bootstrap', 'gui/' + spec.uid, path], false, LAUNCHD_BOOTSTRAP_RETRY)] :
        [unit('start', target.label)])
      await verifyRunningService(target, context)
    }
  }
  let transaction = previous
  let journal = ctx.journal
  // Commit the whole per-ID snapshot before exposing its phase to older services.
  function checkpoint() {
    if (journal) {
      const { phase, id, ...snapshot } = transaction
      journal = { ...journal, phase, snapshot }
      writeJournal(dir, journal, fs)
      saveRecord(fs, path, { id, phase, format: 1 })
    } else saveRecord(fs, path, transaction)
  }
  if (!transaction) {
    const original = fs.readFile(definition.path)
    if (original == null && legacy.state !== 'own') throw Error('Cannot retain the registered Helper definition.')
    transaction = { id, phase: 'preparing', original, legacy: null, scoped: null, failure: null, files: null,
      refreshEnablement: null, mode: fs.stat(definition.path)?.mode ?? definition.mode }
    transaction.pid = own.state === 'own' ? await runningServicePid(spec, context) || null : null
    if (legacy.state === 'own') {
      transaction.legacy = await migrationRegistration(oldSpec, legacy, oldPath, context)
      transaction.scoped = await migrationRegistration(spec, own, definition.path, context)
    } else if (!darwin && refresh) {
      transaction.refreshEnablement = await systemdEnablement(spec.label, exec)
    }
    checkpoint()
    transaction.files = bundle.prepare([CREDENTIALS_FILE_NAME], true)
    transaction.phase = 'prepared'
    checkpoint()
    const prepared = installationRecords(dir, id, fs, spec.platform)
    const invalid = prepared.problem ?? (!prepared.previous ? recoveryRequired(id, 'prepared installation') : rollbackProblem(prepared))
    if (invalid) throw Error(invalid.message)
    // A same-label bundle refresh keeps the owner's service environment.
    if (transaction.legacy || !refresh) {
      fs.writeFile(definition.path, definition.content, { mode: definition.mode, atomic: true, durable: true })
    }
    if (transaction.legacy) {
      if (transaction.scoped.active) await stopRegistered(spec)
      await stopRegistered(oldSpec)
      if (!darwin) await ladder([unit('disable', ...(transaction.legacy.enabled === 'enabled-runtime' ? ['--runtime'] : []), oldSpec.label)])
    } else await stop()
    bundle.publish([CREDENTIALS_FILE_NAME], true, transaction.files)
    transaction.phase = 'trial'
    checkpoint()
    await unlock()
    await start()
    const manifest = parseBundleManifest(fs.readFile(joinDir(stage, 'manifest.json')))
    const deadline = performance.now() + 15000
    let observedPid = null
    for (let i = 0; i < 150 && performance.now() < deadline; ++i) {
      const remaining = Math.floor(deadline - performance.now())
      if (remaining <= 0) break
      const pid = await runningServicePid(spec, context, Math.min(5000, remaining))
      if (observedPid && pid !== observedPid) throw Error('The trial Helper exited before acknowledging initialization.')
      observedPid = pid
      const ack = readRecord(fs, joinDir(stage, 'ready.json'))
      if (ack?.id === id && ack.fingerprint === manifest?.fingerprint &&
          String(ack.pid) === pid && performance.now() < deadline) {
        if (transaction.legacy) {
          fs.rm(oldPath)
          if (!darwin) await ladder([unit('daemon-reload')])
        }
        bundle.commit()
        const installed = { ...outcome(true, 'installed', ran), version: manifest.version, fingerprint: manifest.fingerprint }
        if (transaction.legacy) {
          installed.legacy = { label: spec.legacy.label, state: 'migrated', home: spec.home }
          installed.notes.push('Renamed the registered Helper from ' + spec.legacy.label + ' to ' + spec.label + '.')
        }
        return installed
      }
      await sleep(Math.max(0, Math.min(100, deadline - performance.now())))
    }
    throw Error('Timed out waiting for the admitted Helper to acknowledge initialization.')
  }
  transaction.failure ??= ctx.failure
  if (transaction.phase === 'preparing') return outcome(false, transaction.failure ?? 'Installation stopped before publication.', ran)
  // At a prepared cut the old process may never have been stopped. Its PID, the
  // registered definition and the live bytes must all agree with the snapshot.
  if (transaction.phase === 'prepared' && !transaction.legacy && transaction.pid && transaction.files &&
      fs.readFile(definition.path) === transaction.original && await runningServicePid(spec, context) === transaction.pid &&
      transaction.files.prior.every(name => fs.readFile(joinDir(dir, name)) === fs.readFile(joinDir(joinDir(stage, 'previous'), name))) &&
      transaction.files.next.every(name => transaction.files.prior.includes(name) || !fs.exists(joinDir(dir, name)))) {
    return outcome(false, (transaction.failure ?? 'The installation worker was interrupted.') + ' The previous Helper is running.', ran)
  }
  transaction.phase = 'restoring'
  transaction.failure ??= 'The installation worker was interrupted.'
  checkpoint()
  // Retried from the durable snapshot on every worker restart, including a
  // second interruption in this recovery path. Never discard undo data here.
  if (transaction.legacy) {
    await stopRegistered(spec)
    await stopRegistered(oldSpec)
    // Remove the candidate's login link while its definition still exists.
    if (!darwin && fs.exists(definition.path)) await ladder([unit('disable', spec.label)])
    bundle.rollback(transaction.files)
    await unlock()
    await restoreRegistration(spec, definition.path, transaction.scoped)
    await restoreRegistration(oldSpec, oldPath, transaction.legacy)
  } else {
    await stopRegistered(spec)
    bundle.rollback(transaction.files)
    fs.writeFile(definition.path, transaction.original, { mode: transaction.mode, atomic: true, durable: true })
    await unlock()
    await start()
    await verifyRunningService(spec, context)
  }
  return outcome(false, transaction.failure + ' Restored the previous Helper.', ran)
}

// Older installers launch the staged entry itself in a one-shot systemd
// service and may delete that stage when their pipe closes. Give the new
// manager its own copy before accepting that handoff.
export async function adoptWatcherActivation(spec, source, { fs, exec, unlock }) {
  const id = installId(source)
  if (source !== joinDir(spec.bundleDir, id)) throw Error('Invalid staged Helper installation.')
  return admitWorker(spec, source, { fs, exec, unlock, adopt: () => adoptStage(spec, source, { fs, exec, unlock }) })
}

async function adoptStage(spec, source, { fs, exec, unlock }) {
  const manifestBytes = fs.readFile(joinDir(source, 'manifest.json'))
  const manifest = parseBundleManifest(manifestBytes)
  if (!manifest) throw Error('Invalid staged Helper installation.')
  const bundle = await stageWatcherBundle({ home: spec.home, pluginRoot: source, pluginVersion: manifest.version, fs })
  let result
  try {
    fs.writeFile(joinDir(bundle.stage, 'manifest.json'), manifestBytes, { atomic: true, durable: true })
    const credentials = joinDir(source, CREDENTIALS_FILE_NAME)
    if (fs.exists(credentials)) fs.copyFile(credentials, joinDir(bundle.stage, CREDENTIALS_FILE_NAME))
    result = await installWatcherService(spec, { bundle, fs, exec, unlock })
    return result
  } finally { bundle.close(result?.ok) }
}

export async function deliverWatcherInstallation(home, platform, id, deps, adopt = false) {
  const dir = watcherHome(home)
  const records = installationRecords(dir, id, deps.fs, platform)
  if (records.problem || !records.activation || records.activation.canceled)
    return await recoverInstallation(records, deps) ?? recoveryRequired(id, 'missing activation journal')
  const spec = watcherServiceSpec(records.activation), stage = joinDir(dir, id)
  return adopt ? adoptWatcherActivation(spec, stage, deps) : runWatcherActivation(spec, stage, deps)
}

export async function runWatcherActivation(spec, stage, deps) {
  return admitWorker(spec, stage, deps)
}

async function admitWorker(spec, stage, deps) {
  const { fs } = deps
  const id = installId(stage), dir = spec.bundleDir
  if (stage !== joinDir(dir, id)) throw Error('The installation worker is outside the registered bundle.')
  const records = installationRecords(dir, id, fs, spec.platform)
  const worker = { ...deps, spec: records.journal ? watcherServiceSpec(records.journal.input) : spec, worker: true }
  if (records.record && !records.previous || records.problem || deps.adopt && !records.previous)
    return recoverInstallation(records, worker)
  // This lease outlives unlock() while the trial process proves readiness. The kernel
  // releases it on worker death. Duplicate deliveries cannot roll back a live trial.
  const lease = joinDir(stage, 'worker.lock')
  const release = fs.lockEngineSwap ? await fs.lockEngineSwap(lease) : await trySupervisorLock(lease)
  if (!release) return pendingInstallation(id)
  try { return await recoverInstallation(records, worker) }
  finally { await release() }
}

async function executeActivation(records, { spec, fs, exec, unlock, sleep = defaultSleep, failure }, previous) {
  const { dir, id, fence } = records, stage = joinDir(dir, id), transactionPath = joinDir(dir, INSTALL_TRANSACTION)
  if (fence?.recoveryRequired) return recoveryRequired(id, 'active installation transaction')
  if (fence && fence.id !== id) {
    const refused = { ...outcome(false, 'Another Helper installation is in progress.'), id }
    return finishDecision(dir, beginDecision(dir, refused, 'worker', fs), null, fs, exec)
  }
  let released = false
  const release = async () => { await unlock(); released = true }
  let result
  try {
    if (!previous) await verifyWatcherInstall(spec, { fs, exec })
    const own = previous ? null : await probeRegistration(spec, spec.probeCommand, exec, [], fs)
    const legacy = previous ? null : await probeRegistration(spec, spec.legacy.probeCommand, exec, [], fs)
    if (!previous) {
      for (const job of [own, legacy]) {
        if (job.state === 'unknown' || job.state === 'foreign') throw Error(refusal(spec, job))
      }
    }
    if (previous || legacy.state === 'own' || own.state === 'own') {
      if (!previous && !records.journal) {
        records.journal = newJournal(dir, id, records.activation ?? spec.activation, fs)
        writeJournal(dir, records.journal, fs)
      }
      result = await activateReplacement(spec, stage, { fs, exec, unlock: release, sleep, failure, journal: records.journal, refresh: records.activation?.refresh === true }, previous, own, legacy)
    } else if (records.activation?.refresh) {
      result = outcome(false, 'The registered Helper disappeared during refresh.')
    } else {
      result = await installWatcherService(spec, { fs, exec, sleep, bundle: stagedPublication(dir, stage, fs), manager: true })
    }
  } catch (error) {
    if (previous) throw error
    const recover = async releaseLock => {
      const surviving = installationRecords(dir, id, fs, spec.platform)
      if (surviving.problem || surviving.previous) return recoverInstallation(surviving, {
        spec, fs, exec, sleep, unlock: releaseLock, failure: error.message, worker: true,
      })
      if (fs.exists(transactionPath)) throw error
      return null
    }
    const recovered = released ? await withInstallationLock({ fs }, recover) : await recover(unlock)
    if (recovered) return recovered
    result = outcome(false, error.message)
  }
  const complete = () => {
    const record = readDecision(dir, id, fs)
    if (record && !(previous && record.canceled)) return recoverInstallation(installationRecords(dir, id, fs, spec.platform), { exec })
    return finishDecision(dir, beginDecision(dir, { ...result, id }, 'worker', fs), null, fs, exec)
  }
  return released ? withInstallationLock({ fs }, complete) : complete()
}

// A successful start job alone can mean systemd is already in auto-restart.
async function runningServicePid(spec, { exec, ran }, timeoutMs = 5000) {
  const cmd = spec.kind === 'launchd' ? spec.probeCommand
    : command('systemctl', ['--user', 'show', '--property=ActiveState,SubState,MainPID', spec.label])
  const result = await exec(cmd.file, cmd.args, { timeoutMs })
  ran.push({ file: cmd.file, args: cmd.args, code: result.code, ignored: false })
  if (result.code !== 0 || result.timedOut || result.error) return null
  const text = result.stdout ?? ''
  if (spec.kind === 'launchd') return /^\s*state = running\s*$/m.test(text) && /^\s*pid = ([1-9]\d*)\s*$/m.exec(text)?.[1]
  return /^ActiveState=active$/m.test(text) && /^SubState=running$/m.test(text) && /^MainPID=([1-9]\d*)$/m.exec(text)?.[1]
}

async function verifyRunningService(spec, ctx, replacedPid = null) {
  let previous
  for (let i = 0; i < 6; i++) {
    const pid = await runningServicePid(spec, ctx)
    if (pid && pid !== replacedPid && pid === previous) return
    previous = pid
    if (i < 5) await ctx.sleep(100)
  }
  throw Error('The service manager did not confirm a running Helper process.')
}

async function replacePosixService(spec, ctx) {
  const { exec, fs, sleep, ran, bundle } = ctx
  const file = spec.files.find(file => file.role === 'service')
  const original = fs.readFile(file.path)
  if (original == null) return 'Cannot retain the registered Helper definition before replacement.'
  const mode = fs.stat(file.path)?.mode ?? file.mode
  const ladder = async commands => {
    const problem = await runLadder(commands, exec, ran, sleep)
    if (problem) throw Error(problem)
  }
  const darwin = spec.kind === 'launchd'
  const bootstrap = spec.installCommands.filter(cmd => cmd.args[0] === 'bootstrap')
  let bootoutAccepted = false
  const unload = async () => {
    const result = await runLadder(spec.stopCommands.map(cmd => ({ ...cmd, ignoreFailure: false })), exec, ran, sleep)
    if (!result) bootoutAccepted = true
    if (!await waitUntilUnloaded(spec, ctx, spec.probeCommand)) throw Error(result ?? 'The registered Helper is still unloading.')
  }
  // Write atomically while the old process still runs. A disk error here
  // cannot interrupt the old job or expose any replacement code.
  const previousPid = await runningServicePid(spec, ctx)
  const failure = writeFiles(spec, fs, ['service'])
  if (failure) return failure
  let started = false
  try {
    if (darwin) await unload()
    bundle?.publish([CREDENTIALS_FILE_NAME])
    if (!darwin) await ladder([...spec.registerCommands, ...spec.installCommands.filter(cmd => cmd.file === 'loginctl')])
    started = true
    await ladder(darwin ? bootstrap : spec.startCommands)
    await verifyRunningService(spec, ctx, previousPid)
    return null
  } catch (error) {
    const failures = []
    const restore = async work => {
      try { await work() } catch (problem) { failures.push(problem.message) }
    }
    // Even an accepted bootout can still print a PID while it is unloading.
    // In that case always submit the restored definition to launchd again.
    if (started && darwin) await restore(unload)
    if (started && !darwin) await restore(() => ladder(spec.stopCommands))
    await restore(() => bundle?.rollback())
    await restore(() => fs.writeFile(file.path, original, { mode, atomic: true }))
    if (darwin) {
      await restore(async () => {
        // Allow a full manager recovery interval for the last known runnable job.
        if (bootoutAccepted || !await runningServicePid(spec, ctx)) await ladder(bootstrap.map(cmd => ({ ...cmd, retry: { attempts: 30, delayMs: 1000 } })))
      })
    } else {
      await restore(() => ladder([spec.registerCommands[0]]))
      await restore(async () => {
        const remainingPid = await runningServicePid(spec, ctx)
        const verb = remainingPid && remainingPid !== previousPid ? 'restart' : 'start'
        await ladder([command('systemctl', ['--user', verb, spec.label])])
        if (verb === 'restart') await verifyRunningService(spec, ctx, remainingPid)
      })
    }
    await restore(() => verifyRunningService(spec, ctx))
    if (failures.length) return error.message + '. Helper rollback encountered an error: ' + failures.join('. ')
    return error.message + '. Restored the previous Helper and verified its running process.'
  }
}

/**
 * Install this HOME's watcher service. In order: the task script (win32 probes
 * through it); the probe of this HOME's own name, refused when it records
 * another HOME or cannot be read; the probe of the OLD unscoped name; the
 * service files; then either the rename of a same-HOME old registration
 * (migrate) or the install and start ladders. An old registration from another
 * HOME blocks activation and is named in `notes`. Never throws.
 * @param {WatcherServiceSpec} spec
 * @param {{ exec?: import('./watcher-bundle.mjs').Exec, fs?: import('./watcher-bundle.mjs').WatcherFs, sleep?: (ms: number) => Promise<unknown>, bundle?: {stage?: string, publish: (serviceEntries?: string[]) => void, rollback: () => void}, manager?: boolean, unlock?: () => Promise<void> }} deps
 * @returns {Promise<{ ok: boolean, id?: string, pending?: boolean, message: string, ran: Array<{ file: string, args: string[], code: number | null, ignored: boolean }>, legacy: LegacyOutcome | null, notes: string[] }>}
 */
export async function installWatcherService(spec, { exec = nodeExec(), fs = nodeFs(), sleep = defaultSleep, bundle, unlock, manager = false } = {}) {
  const ran = []
  /** @type {string[]} */
  const notes = []
  /** @type {LegacyOutcome | null} */
  let legacy = null
  const done = (ok, message) => ({ ok, message, ran, legacy, notes })
  if (!manager && spec.kind !== 'schtasks' && bundle?.stage && validId(posixPath.basename(bundle.stage))) {
    const existing = await resumeSubmission(spec, bundle.stage, fs, exec)
    if (existing) return existing
  }
  if (readTransaction(spec.bundleDir, fs)) return done(false, 'Another Helper installation is in progress.')
  if (!manager && spec.kind === 'systemd') {
    const groups = fs.readFile('/proc/self/cgroup')?.split(/[/\n]/) ?? []
    if (groups.includes(spec.label + '.service') || groups.includes(spec.legacy.label + '.service')) {
      // Restarting this unit kills the caller and its children. Transfer the
      // private stage to a separate user service before touching the live files.
      if (!bundle?.stage || !unlock) return done(false, 'This Helper must be replaced by an installer outside its service cgroup.')
      return submitActivation(spec, bundle, { fs, exec, sleep, unlock })
    }
  }
  for (const dir of spec.dirs ?? []) {
    try {
      fs.mkdir(dir)
    } catch (err) {
      return done(false, `mkdir ${dir} failed: ${String(err?.message ?? err)}`)
    }
  }
  const scriptFailure = writeFiles(spec, fs, ['script'])
  if (scriptFailure) return done(false, scriptFailure)
  const own = await probeRegistration(spec, spec.probeCommand, exec, ran, fs)
  if (own.state === 'foreign' || own.state === 'unknown') return done(false, refusal(spec, own))
  const old = await probeRegistration(spec, spec.legacy.probeCommand, exec, ran, fs)
  legacy = { label: spec.legacy.label, state: old.state, home: old.home }
  notes.push(...leftAlone(spec, old, fs))
  if (old.state === 'unknown' || old.state === 'foreign')
    return done(false, 'Resolve the old registered Helper before starting this one.')
  try {
    const blocked = await checkOtherRegistrations(spec, exec, ran, fs)
    if (blocked) return done(false, blocked)
  } catch (error) { return done(false, 'Cannot verify the registered Helpers: ' + error.message) }
  const retire = old.artifacts.filter(a => a.state === 'own')
  // When an earlier rename left both names, migrate finishes its drop-in
  // and legacy registration clean-up before reporting success.
  if (spec.kind !== 'schtasks' && bundle?.stage && (own.state === 'own' || retire.length)) {
    if (manager) return done(false, 'The Helper registration changed during handoff. Retry installation.')
    return submitActivation(spec, bundle, { fs, exec, sleep, unlock })
  }
  if (own.state === 'own' && spec.kind !== 'schtasks' && !retire.length) {
    const failure = await replacePosixService(spec, { exec, fs, sleep, ran, bundle })
    if (!failure) for (const path of removeLegacyFiles(spec, fs)) notes.push(`removed ${path}, an old service file of this HOME that would start a second watcher at the next login`)
    return done(!failure, failure ?? 'installed')
  }
  if (spec.kind === 'schtasks' && (own.state === 'own' || old.artifacts.some(a => a.state === 'own'))) {
    // Retire detached instances from the recorded launcher before replacing
    // the task or its files. A refused stop must block every start path.
    const previous = registeredWindowsLaunch(spec, fs)
    if (!previous) return done(false, 'Cannot verify the registered Helper launcher for replacement.')
    const cmd = spec.stopCommands[0]
    const stop = { ...cmd, args: [...cmd.args, '-PreviousLaunch', previous] }
    if (old.artifacts.some(a => a.what === 'task' && a.state === 'own')) {
      const failure = await runLadder([{ ...stop, args: [...stop.args, '-Legacy'] }], exec, ran, sleep)
      if (failure) return done(false, failure)
    }
    if (own.state === 'own' || old.artifacts.some(a => a.what === 'run' && a.state === 'own')) {
      const failure = await runLadder([stop], exec, ran, sleep)
      if (failure) return done(false, failure)
    }
  }
  const fileFailure = writeFiles(spec, fs, ['service', 'launcher'])
  if (fileFailure) return done(false, fileFailure)
  try { bundle?.publish([CREDENTIALS_FILE_NAME]) } catch (error) {
    bundle?.rollback()
    return done(false, 'Cannot publish the Helper bundle: ' + error.message)
  }
  const failedInstall = message => { bundle?.rollback(); return done(false, message) }
  const installed = async () => {
    if (spec.kind !== 'schtasks') {
      try { await verifyRunningService(spec, { exec, ran, sleep }) }
      catch (error) { return failedInstall(error.message) }
    }
    return done(true, 'installed')
  }
  if (retire.length) {
    const failure = await migrate(spec, retire, { exec, fs, sleep, ran })
    if (failure) return failedInstall(failure)
    // Renamed; an old artifact another HOME owns (a mixed win32 record) keeps the state it was judged.
    if (old.state === 'own') legacy = { ...legacy, state: 'migrated' }
    for (const artifact of retire) {
      notes.push(`renamed the ${artifactName(spec, 'legacy', artifact.what)} (installed from this HOME by an older version) to ${artifactName(spec, 'own', artifact.what)}`)
    }
    return installed()
  }
  const installFailure = await runLadder(spec.installCommands, exec, ran, sleep)
  if (installFailure) return failedInstall(installFailure)
  const startFailure = await runLadder(spec.startCommands, exec, ran, sleep)
  if (startFailure) return failedInstall(startFailure)
  for (const path of removeLegacyFiles(spec, fs)) notes.push(`removed ${path}, an old service file of this HOME that would start a second watcher at the next login`)
  return installed()
}

/**
 * Stop + unregister this HOME's service (every command best effort, all
 * recorded), and this HOME's OLD unscoped registration when the probe proves it
 * is this HOME's; then remove the service files. A registration under this
 * HOME's own name that records ANOTHER HOME is refused (ok false) and nothing
 * of it, files included, is touched. One whose record cannot be read is not
 * unregistered by name (that is not proof it is this HOME's), but this HOME's
 * own files still go and the uninstall goes on (ok true, said in `notes`). An
 * old registration from another HOME is left alone and named in `notes`. The
 * task script is rewritten first, so a stale one an older version left (with
 * the old name in it) never runs. Never throws.
 * @param {WatcherServiceSpec} spec
 * @param {{ exec?: import('./watcher-bundle.mjs').Exec, fs?: import('./watcher-bundle.mjs').WatcherFs }} deps
 */
export async function uninstallWatcherService(spec, { exec = nodeExec(), fs = nodeFs() } = {}) {
  const ran = []
  /** @type {string[]} */
  const notes = []
  const scriptFailure = writeFiles(spec, fs, ['script'])
  if (scriptFailure) {
    return { ok: false, message: `${scriptFailure}; nothing was stopped or unregistered`, ran, removed: [], legacy: null, notes }
  }
  const own = await probeRegistration(spec, spec.probeCommand, exec, ran, fs)
  const refused = own.state === 'foreign'
  if (own.state === 'unknown') {
    notes.push(`did not unregister the ${artifactName(spec, 'own', KIND_ARTIFACT[spec.kind])} by name: ${refusal(spec, own).replace(/^refused: /, '')}; this HOME's own files are removed`)
  } else if (!refused) {
    await runLadder(lenient(spec.stopCommands), exec, ran)
    await runLadder(lenient(spec.uninstallCommands), exec, ran)
  }
  const old = await probeRegistration(spec, spec.legacy.probeCommand, exec, ran, fs)
  notes.push(...leftAlone(spec, old, fs))
  let retired = 0
  const retire = old.artifacts.filter(a => a.state === 'own')
  for (const artifact of retire) {
    const failure = await runLadder([spec.legacy.retire[artifact.what]], exec, ran)
    if (failure) {
      notes.push(`could not remove the ${artifactName(spec, 'legacy', artifact.what)} (installed from this HOME by an older version): ${failure}`)
    } else {
      retired += 1
      notes.push(`removed the ${artifactName(spec, 'legacy', artifact.what)} (installed from this HOME by an older version)`)
    }
  }
  /** @type {LegacyOutcome} */
  const legacy = { label: spec.legacy.label, state: old.state === 'own' && retired === retire.length ? 'removed' : old.state, home: old.home }
  const removed = refused ? [] : removeFiles(spec, fs, ['service', 'launcher', 'script'])
  removed.push(...removeLegacyFiles(spec, fs))
  if (refused) return { ok: false, message: refusal(spec, own), ran, removed, legacy, notes }
  return { ok: true, message: 'uninstalled', ran, removed, legacy, notes }
}

/**
 * This HOME's service state (best effort): its own registration's status
 * commands, or, while a same-HOME OLD registration is not renamed yet, that
 * one's. Another HOME's registration is never reported as this HOME's. On
 * win32 the task script is refreshed first when it differs (a stale one has no
 * probe), and only into a bundle folder that exists: status never creates one.
 * @param {WatcherServiceSpec} spec
 * @param {{ exec?: import('./watcher-bundle.mjs').Exec, fs?: import('./watcher-bundle.mjs').WatcherFs }} [deps]
 */
export async function watcherServiceStatus(spec, { exec = nodeExec(), fs = nodeFs() } = {}) {
  const ran = []
  const lines = []
  const stale = fs.exists(spec.bundleDir) ? spec.files.filter((f) => f.role === 'script' && fs.readFile(f.path) !== f.content) : []
  const scriptFailure = stale.length ? writeFiles({ ...spec, files: stale }, fs, ['script']) : null
  if (scriptFailure) lines.push(scriptFailure)
  const own = await probeRegistration(spec, spec.probeCommand, exec, ran, fs)
  const old = await probeRegistration(spec, spec.legacy.probeCommand, exec, ran, fs)
  let active = false
  let label = spec.label
  if (own.state === 'own') {
    const statusRan = []
    for (const cmd of spec.statusCommands) {
      const result = await exec(cmd.file, cmd.args)
      statusRan.push({ file: cmd.file, args: [...cmd.args], code: result.code, ignored: true })
      lines.push(String(result.stdout ?? '').trim() || String(result.stderr ?? '').trim() || String(result.error ?? ''))
    }
    ran.push(...statusRan)
    active = statusRan.length > 0 && statusRan.every((r) => r.code === 0)
  } else if (own.state === 'absent' && old.state === 'own') {
    label = spec.legacy.label
    active = old.artifacts.some((a) => a.active)
    lines.push(`${artifactName(spec, 'legacy', old.artifacts[0]?.what ?? KIND_ARTIFACT[spec.kind])} (installed from this HOME by an older version; the next install renames it to "${spec.label}")`)
  } else if (own.state === 'absent') {
    lines.push(`${artifactName(spec, 'own', KIND_ARTIFACT[spec.kind])} is not registered`)
  } else {
    lines.push(refusal(spec, own).replace(/^refused: /, ''))
  }
  lines.push(...leftAlone(spec, old, fs))
  /** @type {LegacyOutcome} */
  const legacy = { label: spec.legacy.label, state: old.state, home: old.home }
  return { active, output: lines.join('\n').trim(), ran, label, legacy }
}

// -- Credentials ----------------------------------------------------------------------

export function watcherCredentialsPath(home) {
  return joinDir(watcherHome(home), CREDENTIALS_FILE_NAME)
}

function validateCredentials(creds) {
  const pairingId = creds?.pairingId
  const pairingOk =
    (typeof pairingId === 'number' && Number.isInteger(pairingId) && pairingId > 0) ||
    (typeof pairingId === 'string' && /^\d+$/.test(pairingId))
  if (!pairingOk) return 'pairingId must be a positive integer'
  if (typeof creds.token !== 'string' || !creds.token.trim()) return 'token must be a non-empty string'
  if (typeof creds.backendUrl !== 'string' || !creds.backendUrl.trim()) return 'backendUrl must be a non-empty string'
  if (typeof creds.machineId !== 'string' || !creds.machineId.trim()) return 'machineId must be a non-empty string'
  return null
}

/**
 * Write <watcherHome>/credentials.json at mode 0600. On win32 the mode is a
 * no-op; call applyWin32CredentialsAcl afterwards (icacls, like bgos-pair).
 * Throws on incomplete credentials BEFORE writing anything.
 * @param {string} home
 * @param {WatcherCredentials} creds
 * @param {import('./watcher-bundle.mjs').WatcherFs} [fs]
 * @param {string} [path]
 * @returns {string} the path written
 */
export function writeWatcherCredentials(home, creds, fs = nodeFs(), path = watcherCredentialsPath(home)) {
  const problem = validateCredentials(creds)
  if (problem) throw new Error(`writeWatcherCredentials: ${problem}`)
  const body = {
    pairingId: creds.pairingId,
    token: creds.token,
    backendUrl: creds.backendUrl,
    machineId: creds.machineId,
  }
  fs.writeFile(path, `${JSON.stringify(body, null, 2)}\n`, { mode: CREDENTIALS_FILE_MODE })
  fs.chmod(path, CREDENTIALS_FILE_MODE)
  return path
}

/**
 * Read + validate the watcher credentials; null when absent, junk, or
 * incomplete (the watcher then waits, it never runs half-authenticated).
 * @returns {WatcherCredentials | null}
 */
export function readWatcherCredentials(home, fs = nodeFs()) {
  const raw = fs.readFile(watcherCredentialsPath(home))
  if (raw == null) return null
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  if (validateCredentials(parsed)) return null
  return {
    pairingId: parsed.pairingId,
    token: parsed.token,
    backendUrl: parsed.backendUrl,
    machineId: parsed.machineId,
  }
}

/**
 * Lock a credentials file to the current Windows user with icacls (the exact
 * argv bgos-pair uses: strip inheritance, then grant the user full control).
 * Reports honestly: a failed lock says UNPROTECTED so the operator knows.
 * @param {string} path
 * @param {{ username: string, exec?: import('./watcher-bundle.mjs').Exec, executable?: string }} deps
 */
export async function applyWin32CredentialsAcl(path, { username, exec = nodeExec(), executable = 'icacls' }) {
  const user = String(username ?? '').trim()
  if (!user) {
    return { ok: false, message: 'UNPROTECTED, no Windows username to grant to; restrict the credentials file by hand' }
  }
  const result = await exec(executable, [String(path), '/inheritance:r', '/grant:r', `${user}:F`])
  if (result.code === 0) return { ok: true, message: 'locked to your Windows user' }
  const detail = firstLine(result.stderr) || firstLine(result.stdout) || String(result.error ?? `rc ${result.code}`)
  return { ok: false, message: `UNPROTECTED, the Windows ACL could not be applied, restrict it by hand: ${detail}` }
}
