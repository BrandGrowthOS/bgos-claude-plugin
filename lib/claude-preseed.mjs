/**
 * claude-preseed: pre-seed Claude Code's one-time prompts for an agent folder
 * so an UNATTENDED first launch never stops on a hidden question.
 *
 * A verbatim port (behaviour, not just intent) of the preseed snippet both
 * bootstraps embed (bin/hoai-bootstrap.sh ~544-581, bin/hoai-bootstrap.ps1
 * ~400-445), kept as a library so the per-machine watcher can create an agent
 * with no terminal at all:
 *   the config file            hasCompletedOnboarding (default true) and theme
 *                              (default "dark") for the first-run wizard, and
 *                              projects[<cwd>] = the FULL entry shape Claude
 *                              Code itself writes on a real trust accept. A
 *                              minimal {hasTrustDialogAccepted:true} entry is
 *                              NOT honoured (verified live 2026-08-22 on
 *                              2.1.239: the dialog still rendered until the
 *                              sibling fields existed), and the key must match
 *                              process.cwd() byte for byte, so a win32 cwd is
 *                              seeded under both slash spellings (the ps1 rule).
 *   <configDir>/settings.json  skipDangerousModePermissionPrompt = true: the
 *                              bypass warning's DEFAULT answer is exit, so it
 *                              must never be blind-Entered (landmine 2).
 *
 * THE TWO FILES DO NOT LIVE IN THE SAME PLACE, and assuming they did is the
 * defect this module shipped with. settings.json really is inside the config
 * dir. The config file is NOT: Claude Code reads $CLAUDE_CONFIG_DIR/.claude.json
 * when that variable is set, and $HOME/.claude.json when it is not. See
 * claudeConfigFilePath.
 *
 * Merge rule per project entry, exactly the snippet's:
 *   Object.assign({defaults}, existing, {hasTrustDialogAccepted: true})
 * so a user's own allowedTools survive and the trust flag always wins.
 * Idempotent: a second run rewrites identical bytes.
 *
 * Plain JavaScript, node >= 18 builtins only, import-safe; the fs is injected
 * (readFile -> string|null, writeFile(path, text)) so tests run in memory.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
  renameSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

/** The default entry fields, in the bootstrap's key order (the trust flag is
 *  applied last, on top, so it is not part of the defaults object). */
export const TRUST_ENTRY_DEFAULTS = Object.freeze({
  allowedTools: [],
  disabledMcpjsonServers: [],
  enabledMcpjsonServers: [],
  hasClaudeMdExternalIncludesApproved: false,
  hasClaudeMdExternalIncludesWarningShown: false,
  mcpContextUris: [],
  projectOnboardingSeenCount: 1,
  hasCompletedProjectOnboarding: true,
})

/** @typedef {{ readFile: (path: string) => string | null, writeFile: (path: string, text: string) => void,
 *   exists?: (path: string) => boolean, rename?: (from: string, to: string) => void
 * }} PreseedFs */

/** @returns {PreseedFs} */
function defaultPreseedFs() {
  return {
    rename: (from, to) => renameSync(from, to),
    readFile: (path) => {
      try {
        return readFileSync(path, 'utf8')
      } catch {
        return null
      }
    },
    // `exclusive`: the file is made new or not at all ('wx'), never written through a file or link already there.
    writeFile: (path, text, opts) => {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, text, { ...(opts?.mode === undefined ? {} : { mode: opts.mode }), ...(opts?.exclusive ? { flag: 'wx' } : {}) })
    },
    // Tells "there is no file yet" apart from "there is one and it could not be read". Optional on
    // the injected shape: without it, a null read means absent, which is what a test fs means by it.
    exists: (path) => existsSync(path),
    // The mode of the file being replaced, so a rename never widens it. Claude Code keeps
    // ~/.claude.json at 0600; a fresh temp file under umask 022 is 0644.
    modeOf: (path) => {
      try {
        return statSync(path).mode & 0o777
      } catch {
        return null
      }
    },
    chmod: (path, mode) => chmodSync(path, mode),
    // Only ever used to clear a temp file whose rename failed. Optional on the injected shape, so a
    // test fs without it stays valid; writeJsonAtomic calls it with ?. for that reason.
    remove: (path) => {
      try {
        unlinkSync(path)
      } catch {
        // Never existed, or already gone.
      }
    },
  }
}

/** The snippet's load(): parse JSON, or {} for absent / empty / corrupt. */
/**
 * Load the owner's Claude Code config for a read-modify-write, or REFUSE.
 *
 * This file is not ours. It holds the owner's account, every project entry and
 * their MCP servers, live Claude Code sessions rewrite it constantly, and this
 * seed runs on every pairing and every hoai launch. loadJsonOrEmpty's rule
 * ("unreadable means empty, then write") was measured on 2026-09-22 replacing a
 * 0600 file it could not parse with a five line config, no backup, no log line,
 * and the callers printed success. Every way of failing to read it did the
 * same: a parse error, a zero byte file, a non-object, EACCES. A torn read of a
 * file another process is mid-way through writing is one of those.
 *
 * So: no file yet is an empty config (a brand new machine, creating it is the
 * job). A file that is there and cannot be read as a JSON object is left
 * EXACTLY as it is and the seed throws; every caller already turns that into a
 * note. Skipping a seed is cheap now, because the startup gate block answers
 * the trust and bypass screens itself when they do appear.
 */
function loadOwnerConfigOrRefuse(fs, path) {
  const raw = fs.readFile(path)
  const present = typeof fs.exists === 'function' ? fs.exists(path) : raw != null
  if (!present) return {}
  let parsed
  try {
    parsed = JSON.parse(String(raw ?? ''))
  } catch {
    parsed = null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `${path} exists but could not be read as a JSON object, so it was left untouched ` +
        '(it holds your Claude Code account and projects; replacing it is not worth one skipped prompt)',
    )
  }
  return parsed
}

function loadJsonOrEmpty(readFile, path) {
  const raw = readFile(path)
  if (raw == null) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** Join preserving the directory's separator style (a win32 config dir stays win32). */
function joinDir(dir, name) {
  const base = String(dir ?? '').replace(/[\\/]+$/, '')
  const sep = base.includes('\\') || /^[A-Za-z]:$/.test(base) ? '\\' : '/'
  return `${base}${sep}${name}`
}

/** The file name of Claude Code's own config file, in both places it can live. */
export const CLAUDE_CONFIG_FILE_NAME = '.claude.json'

/**
 * WHERE Claude Code actually keeps .claude.json.
 *
 * NOT inside the config dir, unless CLAUDE_CONFIG_DIR says so. The rule the CLI
 * itself follows is:
 *   CLAUDE_CONFIG_DIR set    -> $CLAUDE_CONFIG_DIR/.claude.json
 *   CLAUDE_CONFIG_DIR unset  -> $HOME/.claude.json        (NOT $HOME/.claude/.claude.json)
 *
 * WHY THIS IS ITS OWN FUNCTION, and the fact that cost a real install: the
 * config dir resolver (bin/bgos-install-method.mjs claudeConfigDir) answers
 * "$CLAUDE_CONFIG_DIR, else $HOME/.claude", and settings.json genuinely does
 * live in there. Joining '.claude.json' onto that same directory is therefore
 * right exactly half the time, and the wrong half is the DEFAULT one: with the
 * variable unset it writes $HOME/.claude/.claude.json, a file Claude Code never
 * opens, while the live $HOME/.claude.json keeps its untouched trust state.
 * Nothing fails. The seed simply does not take, and the first launch still
 * stops on the trust dialog with every log line reporting success. Measured on
 * this machine 2026-09-21: $HOME/.claude.json 143,684 bytes with numStartups,
 * firstStartTime and 34 projects; $HOME/.claude/.claude.json absent.
 *
 * The two spellings cannot be told apart from the config dir alone (an unset
 * variable with home /home/you and CLAUDE_CONFIG_DIR=/home/you/.claude both
 * produce '/home/you/.claude', and they want DIFFERENT files), which is why the
 * environment is read here rather than inferred from a path.
 *
 * @param {{ env?: Record<string, string | undefined>, home?: string }} [params]
 * @returns {string}
 */
export function claudeConfigFilePath({ env = process.env, home = homedir() } = {}) {
  const override = String(env?.CLAUDE_CONFIG_DIR ?? '').trim()
  if (override) return joinDir(override, CLAUDE_CONFIG_FILE_NAME)
  const base = String(home ?? '').trim()
  if (!base) {
    throw new Error(
      'claudeConfigFilePath: no CLAUDE_CONFIG_DIR and no home directory, so Claude Code\'s ' +
        '.claude.json cannot be located. Refusing to guess: a seed written to the wrong file ' +
        'reports success and changes nothing.',
    )
  }
  return joinDir(base, CLAUDE_CONFIG_FILE_NAME)
}

/**
 * One seeded project entry: defaults, then the existing entry, then the trust
 * flag forced on. Pure.
 * @param {Record<string, unknown> | undefined | null} existing
 */
export function seedProjectEntry(existing) {
  const current = existing && typeof existing === 'object' ? existing : {}
  return Object.assign(
    { ...TRUST_ENTRY_DEFAULTS, allowedTools: [], disabledMcpjsonServers: [], enabledMcpjsonServers: [], mcpContextUris: [] },
    current,
    { hasTrustDialogAccepted: true },
  )
}

/** The ps1 rule: the other slash spelling of a path (every separator flipped). */
export function alternateSlashSpelling(path) {
  const value = String(path ?? '')
  return value.includes('\\') ? value.split('\\').join('/') : value.split('/').join('\\')
}

/** A win32-shaped cwd (drive letter or a backslash) gets both spellings seeded. */
function looksWin32(path) {
  const value = String(path ?? '')
  return /^[A-Za-z]:[\\/]/.test(value) || value.includes('\\')
}

/**
 * The path with every symlink resolved, or null when it cannot be resolved.
 *
 * WHY THIS EXISTS, measured 2026-09-21 on a fresh folder. Claude Code keys
 * `projects` on the RESOLVED cwd, and this function seeds the cwd AS GIVEN.
 * `/var` is a symlink to `/private/var` on every Mac, so a seed for a folder
 * under `/tmp` or `/var` lands on a key the CLI never looks up:
 *
 *   seeded /var/folders/.../x          -> the trust dialog STILL APPEARED
 *   seeded /private/var/folders/.../x  -> the dialog was GONE
 *
 * That is F4's shape one level down. F4 fixed the FILE this writes to; this is
 * the KEY inside it, and it fails the same way, by reporting success while
 * changing nothing. `~/hoai-agents/<name>` is unaffected because no component
 * of that path is a symlink, which is why it survived every existing test.
 *
 * Returns null rather than throwing: an unresolvable path (it does not exist
 * yet, or a permission refuses the walk) must leave the literal seed in place,
 * never cost the caller the seed it asked for.
 *
 * @param {string} path
 * @param {(p: string) => string} resolve
 *   injected so a test can describe a symlink without making one. Typed as a
 *   plain function rather than `typeof realpathSync`, whose `.native` member a
 *   test double would otherwise have to fake for no behavioural reason.
 * @returns {string | null}
 */
export function resolvedPathOrNull(path, resolve = /** @type {(p: string) => string} */ (realpathSync)) {
  const value = String(path ?? '').trim()
  if (!value) return null
  try {
    const resolved = String(resolve(value) ?? '')
    return resolved && resolved !== value ? resolved : null
  } catch {
    return null
  }
}

/**
 * Pre-seed trust + prompt acceptance for `cwd`.
 *
 * `configDir` locates settings.json only. The config file is located from the
 * ENVIRONMENT (claudeConfigFilePath), because those two answers differ whenever
 * CLAUDE_CONFIG_DIR is unset, which is every default install.
 * @param {{ configDir: string, cwd: string, fs?: PreseedFs,
 *   env?: Record<string, string | undefined>, home?: string }} params
 * @returns {{ configPath: string, settingsPath: string, seededKeys: string[] }}
 */
/** Write-then-rename when the fs offers rename, so a concurrent reader (a live
 *  claude process) never sees a half-written .claude.json / settings.json. */
function writeJsonAtomic(fs, path, value) {
  const text = JSON.stringify(value, null, 2)
  if (typeof fs.rename !== 'function') {
    fs.writeFile(path, text)
    return
  }
  const tmp = `${path}.${process.pid}.tmp`
  // Keep the mode of the file being replaced, and give a file that is being CREATED the mode
  // Claude Code itself uses for it. Measured 2026-09-22: a 0600 ~/.claude.json came back 0644.
  const mode = fs.modeOf?.(path) ?? 0o600
  fs.writeFile(tmp, text, { mode })
  try {
    fs.chmod?.(tmp, mode)
  } catch {
    // A filesystem with no modes. The write itself is what matters.
  }
  try {
    fs.rename(tmp, path)
  } catch (err) {
    // A failed rename used to leave the temp file on disk forever. That matters here more than it
    // looks: this path runs on every daemon boot, in the user's ~/.claude, and the residue sits
    // beside the file Claude Code itself reads. Cross-device renames and a locked target are the
    // two ways it actually fails on Windows. Clean up, then rethrow: the caller's try/catch turns
    // this into a log line, which is right, because the write genuinely did not happen.
    try {
      fs.remove?.(tmp)
    } catch {
      // Never existed, or already gone. Either way there is nothing left to do about it.
    }
    throw err
  }
}

/**
 * Write, then read back, and only report success if the change survived.
 *
 * WHY A PLAIN WRITE IS NOT ENOUGH. Two separate OS processes write these files: this daemon, and
 * the `claude` binary itself. Neither takes a lock, and the CLI does not, so a lock on our side
 * would protect nothing. The sequence that loses our key is ordinary: we read settings.json, claude
 * reads it too, we write, claude writes its own copy from the snapshot it read before ours. Our
 * change is gone, and the old code had already logged that the machine now self-updates.
 *
 * The retry is immediate and deliberately has no delay: this is a synchronous function on a daemon
 * boot path, so a delay would have to be a busy wait. It still helps, because by the time we observe
 * that we lost, the writer that beat us has FINISHED its write; re-reading and writing again lands
 * unless it writes twice in a row. What matters more than the retry is the READ BACK: after this
 * returns null the caller knows the key is not on disk, and can say so instead of claiming a state
 * that does not exist. The windows for context: ours is about 2.5 ms, claude's 80 to 300 ms.
 *
 * @param {PreseedFs} fs
 * @param {string} path
 * @param {(current: Record<string, unknown>) => Record<string, unknown> | null} mutate
 *   returns the value to write, or null to abandon the attempt entirely
 * @param {(reread: Record<string, unknown>) => boolean} holds
 *   given the file as it now reads, did our change survive?
 * @param {number} attempts
 * @returns {Record<string, unknown> | null} the written value, or null if it never held
 */
// `load` decides what an unreadable file means. The default keeps this module's old rule (empty,
// then write), which is deliberate for files the PLUGIN owns, such as an agent folder's
// settings.local.json: a corrupt one is replaced rather than failing the install. A caller
// touching a file the OWNER owns passes loadOwnerConfigOrRefuse instead.
function mutateJsonVerified(fs, path, mutate, holds, attempts = 3, load = (f, p) => loadJsonOrEmpty(f.readFile, p)) {
  let last = null
  for (let i = 0; i < attempts; i++) {
    const current = load(fs, path)
    const next = mutate(current)
    if (next === null) return null
    writeJsonAtomic(fs, path, next)
    last = next
    if (holds(loadJsonOrEmpty(fs.readFile, path))) return next
  }
  return null
}

export function preseedClaudeTrust({
  configDir,
  cwd,
  fs = defaultPreseedFs(),
  env = process.env,
  home = homedir(),
  realpath = /** @type {(p: string) => string} */ (realpathSync),
}) {
  const dir = String(configDir ?? '').trim()
  const workdir = String(cwd ?? '')
  if (!dir) throw new Error('preseedClaudeTrust: configDir is required')
  if (!workdir.trim()) throw new Error('preseedClaudeTrust: cwd is required')

  // NOT joinDir(dir, '.claude.json'). See claudeConfigFilePath: with
  // CLAUDE_CONFIG_DIR unset the config file sits BESIDE the config dir, not in
  // it, and seeding the wrong one is a silent no-op that still reports success.
  const configPath = claudeConfigFilePath({ env, home })
  const cfg = loadOwnerConfigOrRefuse(fs, configPath)
  // Checked BEFORE anything is written, so an unreadable settings.json cannot leave a half-made seed.
  loadOwnerConfigOrRefuse(fs, joinDir(dir, 'settings.json'))
  if (cfg.hasCompletedOnboarding === undefined) cfg.hasCompletedOnboarding = true
  if (cfg.theme === undefined) cfg.theme = 'dark'
  cfg.projects = cfg.projects && typeof cfg.projects === 'object' ? cfg.projects : {}
  // BOTH spellings, always: the literal cwd the caller gave us AND the resolved
  // one, because we cannot tell from here which the CLI will look up, and a
  // key that is never read is a seed that reported success and did nothing.
  const seededKeys = [workdir]
  const resolved = resolvedPathOrNull(workdir, realpath)
  if (resolved) seededKeys.push(resolved)
  if (looksWin32(workdir)) seededKeys.push(alternateSlashSpelling(workdir))
  for (const key of seededKeys) cfg.projects[key] = seedProjectEntry(cfg.projects[key])
  writeJsonAtomic(fs, configPath, cfg)

  const settingsPath = joinDir(dir, 'settings.json')
  // Same race as the marketplace key, same fix: a concurrent `claude` can write its own snapshot
  // over ours between our read and our write, and the old code could not tell.
  mutateJsonVerified(
    fs,
    settingsPath,
    (settings) => {
      settings.skipDangerousModePermissionPrompt = true
      return settings
    },
    (reread) => reread.skipDangerousModePermissionPrompt === true,
    3,
    // The owner's settings.json (permissions, hooks, env) is no more ours to replace than their
    // config file: present and unreadable means leave it exactly as it is, and say so.
    loadOwnerConfigOrRefuse,
  )

  return { configPath, settingsPath, seededKeys }
}

/**
 * The hook events a HOAI clone install registers in its workspace settings.
 *
 * Byte-for-byte the same list hooks/hooks.json registers for a marketplace
 * install, because both shapes end in the same forwarder and the mapper is one
 * module. A test pins the two lists equal.
 */
export const HOOK_EVENT_NAMES = Object.freeze([
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'Stop',
  'SubagentStop',
  'PreCompact',
  'PostCompact',
  'SessionEnd',
])

/** Seconds. The forwarder appends one line and exits; five is generous. */
/**
 * Claude Code's own AskUserQuestion tool stops the session at a terminal
 * nobody watches: the agent waits for a keypress that never comes while its
 * daemon still reports online. Vexa sat at one for 2h49m on 2026-09-07 with
 * four of the owner's messages queued behind it (board row 01a07b28).
 * Questions reach the owner through the app instead (ask_user_input).
 */
export const DENIED_TOOLS = Object.freeze(['AskUserQuestion'])

/** Does this settings object already deny every tool in DENIED_TOOLS? */
function deniedToolsHold(settings) {
  const perms = settings && typeof settings === 'object' ? settings.permissions : null
  if (!perms || typeof perms !== 'object' || Array.isArray(perms)) return false
  const deny = Array.isArray(perms.deny) ? perms.deny : []
  return DENIED_TOOLS.every((tool) => deny.includes(tool))
}

/**
 * Deny the tools in DENIED_TOOLS in ONE agent folder's settings.local.json.
 *
 * WHY THIS EXISTS AT ALL. Both bootstraps write this deny, and a bootstrap
 * runs once, at first install, so every agent installed before the deny
 * existed never receives it and nothing revisits them. Measured 2026-10-02 on
 * a nine agent machine: ONE carried it. The fix has to land on a path an
 * EXISTING agent takes, which is install and restart.
 *
 * WHY IT IS SEPARATE FROM ensureHookEntries, which writes the same file. That
 * function is called from `bgos-agent`'s restart path only when the settings
 * file ALREADY names hoai-hook.mjs, because stacking a second hook entry on a
 * workspace that gets its hooks elsewhere leaves a dead one firing. **A
 * permission cannot duplicate anything**, so it must not inherit that gate.
 *
 * Never the owner's own settings.json: with CLAUDE_CONFIG_DIR unset that file
 * is read by every Claude Code session they run themselves.
 *
 * Idempotent, and it keeps every other permission key (allow, ask,
 * defaultMode) and every entry a person or another tool put in deny.
 */
export function ensureDeniedTools({ settingsPath, fs = defaultPreseedFs() }) {
  const path = String(settingsPath ?? '').trim()
  if (!path) throw new Error('ensureDeniedTools: settingsPath is required')

  // MISSING and UNPARSEABLE are different answers and `loadJsonOrEmpty` gives
  // the same {} for both. A file we cannot parse is somebody's settings, so it
  // is left exactly as it is: guessing at it would overwrite content, and one
  // tool staying allowed is the smaller harm. A file that is absent is ours to
  // create.
  const raw = fs.readFile(path)
  if (raw !== null && raw !== undefined) {
    let parsed = null
    try {
      parsed = JSON.parse(raw)
    } catch {
      return { changed: false, reason: 'unparseable' }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { changed: false, reason: 'unparseable' }
    }
  }

  const before = loadJsonOrEmpty(fs.readFile, path)
  if (deniedToolsHold(before)) return { changed: false, reason: 'already' }

  // Same race as every other key here: a concurrent `claude` can write its own
  // snapshot over ours between the read and the write. Write, read back, and
  // only then report success.
  const written = mutateJsonVerified(
    fs,
    path,
    (settings) => {
      const perms =
        settings.permissions &&
        typeof settings.permissions === 'object' &&
        !Array.isArray(settings.permissions)
          ? settings.permissions
          : {}
      const deny = Array.isArray(perms.deny) ? [...perms.deny] : []
      for (const tool of DENIED_TOOLS) {
        if (!deny.includes(tool)) deny.push(tool)
      }
      perms.deny = deny
      settings.permissions = perms
      return settings
    },
    deniedToolsHold,
  )

  if (!written) return { changed: false, reason: 'not_persisted' }
  return { changed: true, reason: 'set' }
}

export const HOOK_TIMEOUT_SECONDS = 5
/** The private turn hook's timeout, as hooks/hooks.json registers it (0.68.4; it was 3). The hook bounds its own wait
 *  to 3 s from its process start (bin/hoai-private-turn-hook.mjs PRIVATE_TURN_HOOK_DEADLINE_MS); a test pins both. */
export const PRIVATE_HOOK_TIMEOUT_SECONDS = 5
/** The mission turn check's timeout, as hooks/hooks.json registers it (missions that stay true). The hook bounds its
 *  own wait for the daemon's answer to 4 s from its process start (lib/mission-turn.mjs MISSION_TURN_ASK_WAIT_MS). */
export const MISSION_TURN_HOOK_TIMEOUT_SECONDS = 8

/** The floor hook's own entry, exactly as hooks/hooks.json writes it (a test pins the two). */
export const FLOOR_HOOK_MATCHER = '^(Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit|mcp__.*)$'
export const FLOOR_HOOK_TIMEOUT_SECONDS = 3
/** The private turn hook's helper guard, the same string as lib/private-turn.mjs
 *  (test/private-turn.test.ts pins both installs to it). Not imported: this
 *  file ships in the watcher bundle and must not grow its import closure. */
export const PRIVATE_TOOL_MATCHER = '^mcp__(.*_)?(hoai-browser__.+|bgos__(schedule|list_schedules|cancel_schedule|loops_due|loop_set|loop_close|loop_open|watch_service|trigger_event_read|boards_.+|artifact_.+|vault_.+|apps_.+|super_agent_.+|subscriptions_list|subscription_move|make_assigned_image|email_send|email_draft|call_owner|create_mission|tick_mini_goal|set_mission_goals|add_mission_goals|cancel_mission_goal|set_goal_working|set_goal_waiting|complete_mission|list_chats|send_to_peer|add_to_meeting|complete_peer_thread|peer_status|meeting_reply|reply|list_peers))$'

/**
 * Hook sources a clone can share with a marketplace install. Only an enabled
 * plugin's installed path counts. A checkout's own manifest, old versions
 * still in the cache and another project's install are not evidence.
 * Keep this lookup shared with the daemon's presence checks, or removing a
 * redundant local entry would make a healthy clone report a missing hook.
 */
function hookSources({ configDir, workdir, readFile, local = undefined }) {
  const read = (path) => {
    try { return loadJsonOrEmpty(readFile, path) } catch { return {} }
  }
  const dir = joinDir(workdir, '.claude')
  const user = configDir ? read(joinDir(configDir, 'settings.json')) : {}
  const project = read(joinDir(dir, 'settings.json'))
  const settings = local ?? read(joinDir(dir, 'settings.local.json'))
  const enabled = { ...user.enabledPlugins, ...project.enabledPlugins, ...settings.enabledPlugins }
  const sources = [{ hooks: user.hooks }, { hooks: project.hooks }]
  if (!configDir) return sources
  let installed
  for (const [id, active] of Object.entries(enabled)) {
    if (active !== true || !/^hoai@.+$/.test(id)) continue
    installed ??= read(joinDir(joinDir(configDir, 'plugins'), 'installed_plugins.json')).plugins ?? {}
    const entries = installed[id]
    const records = Array.isArray(entries) ? entries : [entries]
    const record = records.find(r => r?.scope === 'user') ??
      records.find(r => r?.projectPath === workdir || (r?.scope == null && r?.projectPath == null))
    const root = record?.installPath
    if (typeof root !== 'string' || !isAbsolute(root)) continue
    const manifest = joinDir(joinDir(root, 'hooks'), 'hooks.json')
    sources.push({ hooks: read(manifest).hooks, root, manifest })
  }
  return sources
}

/** Additional manifests that a clone's CLI loads alongside its workspace settings. */
export function installedHookFiles({ folders, configDir, readFile, exists }, script) {
  const files = new Set()
  for (const workdir of folders) {
    if (!workdir) continue
    for (const { root, manifest } of hookSources({ workdir, configDir, readFile })) {
      if (root && exists(joinDir(joinDir(root, 'bin'), script))) files.add(manifest)
    }
  }
  return [...files]
}

// The installer has always used Node with one script argument. An echo,
// wrapper or extra argument mentioning a filename is somebody else's hook.
function nodeScript(hook, nodePath) {
  if (hook?.type !== 'command' || !Array.isArray(hook.args) || hook.args.length !== 1) return ''
  const command = hook.command
  if (typeof command !== 'string') return ''
  if (command !== nodePath && !/^(?:node|node\.exe)$/i.test(command) &&
      !(absolutePath(command) && /[\\/]node(?:\.exe)?$/i.test(command))) return ''
  return typeof hook.args[0] === 'string' ? hook.args[0] : ''
}

const absolutePath = path => isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path)
const hookName = path => /[\\/]bin[\\/](hoai-(?:(?:private-turn|mission-turn|floor)-)?hook\.mjs)$/.exec(path)?.[1]

/** Only manage the exact exec shape the writer emits, on events where it emits that script. */
function managedCommand(hook, matcher, groups, nodePath) {
  const script = nodeScript(hook, nodePath)
  if (!script || typeof hook.async !== 'boolean' || typeof hook.timeout !== 'number') return false
  if (Object.keys(hook).some(key => !['type', 'command', 'args', 'timeout', 'async'].includes(key))) return false
  const name = absolutePath(script) && hookName(script)
  return groups.some(group => {
    // Older private guards match a shorter list of tools. A different
    // user-selected matcher, even for the same command, stays in place.
    if (matcher !== group.matcher && !(group.matcher === PRIVATE_TOOL_MATCHER &&
        typeof matcher === 'string' && matcher.startsWith('^mcp__(.*_)?(hoai-browser__.+|bgos__(schedule|'))) return false
    const target = group.hooks[0].args[0]
    return script === target || (name && name === hookName(target))
  })
}

// Settings can also use a single shell command. Recognize just a direct
// invocation with one literal path. The writer never owns this spelling.
function inheritedScript(hook, nodePath) {
  if (hook?.type !== 'command' || typeof hook.command !== 'string') return ''
  if (hook.args !== undefined) return nodeScript(hook, nodePath)
  const direct = /^node(?:\.exe)?\s+(?:"([^"]+)"|'([^']+)'|([^\s"']+))$/.exec(hook.command.trim())
  return direct?.[1] ?? direct?.[2] ?? direct?.[3] ?? ''
}

/** A broken path or a nonblocking copy cannot take over a blocking hook. */
function suppliedBy(sources, event, group, fs) {
  const wanted = group.hooks[0]
  const name = hookName(wanted.args[0])
  if (!name) return false
  for (const { hooks, root } of sources) {
    if (!Array.isArray(hooks?.[event])) continue
    for (const other of hooks[event]) {
      if (!Array.isArray(other?.hooks) || other.matcher !== group.matcher || other.if) continue
      for (const hook of other.hooks) {
        const script = inheritedScript(hook, wanted.command)
        if (hookName(script) !== name || (!wanted.async && hook.async === true) || hook.once || hook.if) continue
        if (absolutePath(hook.command) && !fs.exists?.(hook.command)) continue
        const path = root ? script.replace('${CLAUDE_PLUGIN_ROOT}', () => root) : script
        if (isAbsolute(path) && fs.exists?.(path)) return true
      }
    }
  }
  return false
}

/**
 * A clone needs the hooks an installed plugin supplies via hooks/hooks.json.
 * Reconcile only the generated entries in the agent's settings.local.json.
 * On a marketplace launch only retire copies now supplied by the plugin.
 *
 * @param {{ settingsPath: string, forwarderPath: string, floorHookPath?: string | null,
 *   nodePath?: string, fs?: PreseedFs, configDir?: string, marketplace?: boolean }} params
 * @returns {{ changed: boolean, reason: 'set'|'already'|'not_persisted'|'no_path' }}
 */
export function ensureHookEntries({
  settingsPath,
  forwarderPath,
  floorHookPath,
  nodePath = 'node',
  fs = defaultPreseedFs(),
  configDir = process.env.CLAUDE_CONFIG_DIR?.trim() || joinDir(homedir(), '.claude'),
  marketplace = false,
}) {
  const path = String(settingsPath ?? '').trim()
  const forwarder = String(forwarderPath ?? '').trim()
  if (!path) throw new Error('ensureHookEntries: settingsPath is required')
  if (!forwarder) return { changed: false, reason: 'no_path' }
  const floorHook = floorHookPath === null ? '' : String(floorHookPath ?? floorHookBesideForwarder(forwarder)).trim()
  const privateHook = forwarder.replace(/hoai-hook\.mjs$/, 'hoai-private-turn-hook.mjs')
  const missionHook = forwarder.replace(/hoai-hook\.mjs$/, 'hoai-mission-turn-hook.mjs')
  const workdir = /^(.*)[\\/]\.claude[\\/]settings\.local\.json$/.exec(path)?.[1]

  const group = (script, timeout, async, matcher = undefined) => ({
    ...(matcher ? { matcher } : {}),
    hooks: [{ type: 'command', command: String(nodePath), args: [script], timeout, async }],
  })
  const boundary = group(privateHook, PRIVATE_HOOK_TIMEOUT_SECONDS, false)
  const mission = group(missionHook, MISSION_TURN_HOOK_TIMEOUT_SECONDS, false)
  const telemetry = group(forwarder, HOOK_TIMEOUT_SECONDS, true)
  const template = {}
  for (const event of HOOK_EVENT_NAMES) {
    const groups = []
    if (['UserPromptSubmit', 'Stop', 'SessionEnd'].includes(event)) groups.push(boundary)
    if (['UserPromptSubmit', 'Stop'].includes(event) && missionHook !== forwarder) groups.push(mission)
    groups.push(telemetry)
    if (event === 'PreToolUse') {
      if (floorHook) groups.push(group(floorHook, FLOOR_HOOK_TIMEOUT_SECONDS, false, FLOOR_HOOK_MATCHER))
      groups.push(group(privateHook, PRIVATE_HOOK_TIMEOUT_SECONDS, false, PRIVATE_TOOL_MATCHER))
    }
    template[event] = groups
  }

  template.SubagentStart = [boundary]

  // Use the very same reconciliation for the fast path and the readback.
  // "Some current entry exists" also holds for a current AND a stale entry.
  function reconcile(settings) {
    if (marketplace && (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks))) return settings
    const sources = workdir ? hookSources({ configDir, workdir, readFile: fs.readFile, local: settings }) : []
    const hooks = settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks)
      ? { ...settings.hooks }
      : {}
    for (const [event, groups] of Object.entries(template)) {
      const managed = marketplace ? groups.filter(group => suppliedBy(sources, event, group, fs)) : groups
      const existing = Array.isArray(hooks[event]) ? hooks[event] : []
      const kept = existing.flatMap(matcher => {
        if (!Array.isArray(matcher?.hooks) || Object.keys(matcher).some(key => key !== 'hooks' && key !== 'matcher')) return [matcher]
        const remaining = matcher.hooks.filter(hook => !managedCommand(hook, matcher.matcher, managed, nodePath))
        if (remaining.length === matcher.hooks.length) return [matcher]
        return remaining.length ? [{ ...matcher, hooks: remaining }] : []
      })
      // A user may have registered the script with extra options in this
      // very file. Leave their invocation in place and do not add ours.
      const other = [...sources, { hooks: { [event]: kept } }]
      const wanted = marketplace ? [] : groups.filter(group => !suppliedBy(other, event, group, fs))
      if (wanted.length || kept.length) hooks[event] = [...kept, ...wanted]
      else if (existing.length) delete hooks[event]
    }
    return isDeepStrictEqual(hooks, settings.hooks ?? {}) ? settings : { ...settings, hooks }
  }
  const holds = settings => reconcile(settings) === settings
  if (holds(loadJsonOrEmpty(fs.readFile, path))) return { changed: false, reason: 'already' }
  const written = mutateJsonVerified(fs, path, reconcile, holds)
  if (!written) return { changed: false, reason: 'not_persisted' }
  return { changed: true, reason: 'set' }
}

// A separate entry point for bootstrap scripts that can meet an older
// installed writer. An older ensureHookEntries would ignore "marketplace"
// and install a second set of commands pointed at a versioned cache.
export function retireCloneHooks({ settingsPath, configDir, fs }) {
  return ensureHookEntries({
    settingsPath, configDir, fs, marketplace: true,
    forwarderPath: '${CLAUDE_PLUGIN_ROOT}/bin/hoai-hook.mjs',
  })
}

/** The floor hook script beside a forwarder path (the same bin folder). */
export function floorHookBesideForwarder(forwarderPath) {
  const forwarder = String(forwarderPath ?? '')
  const at = forwarder.lastIndexOf('hoai-hook.mjs')
  if (at < 0 || at !== forwarder.length - 'hoai-hook.mjs'.length) return ''
  return `${forwarder.slice(0, at)}hoai-floor-hook.mjs`
}

/**
 * Enrol a marketplace in Claude Code's own plugin auto-update.
 *
 * WHY THIS EXISTS. Claude Code refreshes marketplaces and updates their plugins by itself, on
 * startup, with nothing typed. That behaviour is opt-in per marketplace: it defaults ON for a fixed
 * list of Anthropic's own marketplace names and OFF for everybody else. Ours is not on that list, so
 * without this key a machine stays on whatever version it first installed, forever, while every
 * check reports success.
 *
 * The cost is not hypothetical. On the author's own machine, openai-codex, the most-used plugin
 * there by a wide margin, had not been refreshed once since the day it was installed four months
 * earlier, for exactly this reason, and nothing anywhere said a word about it.
 *
 * The setting is confirmed in the shipped Claude Code binary, whose own schema describes it as
 * "Whether to automatically update this marketplace and its installed plugins on startup". There is
 * no CLI flag for it: `claude plugin marketplace add --help` offers only --scope and --sparse, and
 * `marketplace list` does not report it. So writing the key ourselves is the only route.
 *
 * ORDER MATTERS AT THE CALL SITES. `claude plugin marketplace add` rewrites the entry to just its
 * source, on both the "added" and the "already on disk" branches. Ensuring BEFORE an add is silently
 * undone. Every caller must ensure AFTER.
 *
 * WHAT THIS DELIBERATELY WILL NOT DO. It never creates a marketplace entry. If the user has not
 * declared this marketplace, writing one would silently register a source on their machine that they
 * never asked for. Absent entry means we do nothing and say so.
 *
 * @param {object} opts
 * @param {string} opts.configDir      the Claude config dir holding settings.json
 * @param {string} [opts.marketplace]  the marketplace NAME as registered on THIS machine. Callers
 *   should pass the detected name rather than assuming 'hoai': a machine that added the marketplace
 *   by another route can hold a different name, which has already confused an external tester twice.
 * @param {boolean} [opts.enabled]     false turns enrolment back off
 * @param {boolean} [opts.reclaim]     true takes back a false THIS plugin wrote: the idle update's
 *   rollback holds Claude Code's own update off and records that it did (lib/idle-update-host.mjs);
 *   only the caller holding that record passes it. A person's false is never reclaimed.
 * @param {object} [opts.fs]
 * @returns {{changed: boolean, reason: 'set'|'already'|'no_entry'|'declined'|'not_persisted'}}
 */
export function ensureMarketplaceAutoUpdate({
  configDir,
  marketplace = 'hoai',
  enabled = true,
  reclaim = false,
  fs = defaultPreseedFs(),
}) {
  const dir = String(configDir ?? '').trim()
  if (!dir) throw new Error('ensureMarketplaceAutoUpdate: configDir is required')

  const name = String(marketplace ?? '').trim()
  if (!name) throw new Error('ensureMarketplaceAutoUpdate: marketplace is required')

  const settingsPath = joinDir(dir, 'settings.json')

  /** Read the marketplace's own entry, or undefined. Shared by the mutate and the verify. */
  const readEntry = (settings) => {
    const entries = settings.extraKnownMarketplaces
    const haveEntries = entries && typeof entries === 'object' && !Array.isArray(entries)
    // Own-property only. The marketplace name is read off the FILESYSTEM (a cache directory name),
    // so a machine with a directory called __proto__ would otherwise reach Object.prototype here:
    // the lookup returns a truthy object and the write lands on the prototype, not on settings.
    const entry =
      haveEntries && Object.prototype.hasOwnProperty.call(entries, name) ? entries[name] : undefined
    return entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : undefined
  }

  // Corrupt or absent parses to {}, so a half-written settings.json can never fail a daemon boot.
  const entry = readEntry(loadJsonOrEmpty(fs.readFile, settingsPath))

  if (!entry) return { changed: false, reason: 'no_entry' }

  if (entry.autoUpdate === enabled) return { changed: false, reason: 'already' }

  // An explicit false is a DECISION, and this function runs at every daemon boot. Turning it back on
  // would override a user who deliberately opted out, silently, on a schedule they cannot see. Only
  // an ABSENT key means "never asked", which is the case this exists to fix.
  if (enabled && entry.autoUpdate === false && reclaim !== true) {
    return { changed: false, reason: 'declined' }
  }

  // Write, then read back. A plain write here reported success for a key that a concurrent `claude`
  // process had already overwritten from an older snapshot, and the caller then logged that the
  // machine self-updates when it does not. See mutateJsonVerified for why a lock is not the answer.
  const written = mutateJsonVerified(
    fs,
    settingsPath,
    (settings) => {
      const current = readEntry(settings)
      // Re-checked inside the attempt, not just before it: between attempts a competing writer may
      // have removed the entry entirely, and recreating it here would invent a marketplace the CLI
      // never registered.
      if (!current) return null
      current.autoUpdate = enabled
      return settings
    },
    (reread) => readEntry(reread)?.autoUpdate === enabled,
  )

  if (!written) return { changed: false, reason: 'not_persisted' }
  return { changed: true, reason: 'set' }
}

/**
 * Is this marketplace enrolled in Claude Code's plugin auto-update?
 *
 * Read-only, and deliberately three-valued: null means we could not tell, which /status must report
 * as "could not tell" rather than as either answer. A machine wrongly told it self-updates is the
 * exact silent failure this whole release exists to end, so guessing here would undo the work.
 *
 * Shares the writer's own-property rule, because a reader and a writer that disagree about what
 * counts as an entry would report a state nobody wrote.
 *
 * @param {{configDir: string, marketplace?: string, fs?: PreseedFs}} params
 * @returns {boolean | null}
 */
export function readMarketplaceAutoUpdate({ configDir, marketplace = 'hoai', fs = defaultPreseedFs() }) {
  const dir = String(configDir ?? '').trim()
  const name = String(marketplace ?? '').trim()
  if (!dir || !name) return null

  const raw = fs.readFile(joinDir(dir, 'settings.json'))
  // Absent is not "not enrolled": we never saw the file, so we do not know.
  if (raw == null) return null
  let settings
  try {
    settings = JSON.parse(raw)
  } catch {
    return null
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return null

  const entries = settings.extraKnownMarketplaces
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return null
  if (!Object.prototype.hasOwnProperty.call(entries, name)) return null
  const entry = entries[name]
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null

  // An absent key IS a real answer here, unlike an absent file: Claude Code defaults it off for
  // every marketplace that is not one of its own, so an entry without the key does not self-update.
  // Only an exact true counts, so a truthy non-boolean is not read as enrolment either.
  return entry.autoUpdate === true
}

// -- Claude Code's memory of a failed connect -------------------------------------------------
//
// When an MCP server does not connect in time, Claude Code writes the server's key with the time
// into <config dir>/mcp-needs-auth-cache.json, one file every session on the computer shares, and
// for 15 minutes no session starts that server at all ("Skipping connection (recent failure
// cached; ...)"). One slow plugin start right after a boot so left every HOAI agent there deaf, and
// a restart inside the 15 minutes met the same entry (measured with Claude Code 2.1.353). The entry
// only holds a start back, so taking HOAI's own away costs nothing: the next start tries again.

export const CONNECT_FAILURE_FILE_NAME = 'mcp-needs-auth-cache.json'
/** The HOAI plugin's channel, by the key Claude Code gives it. No other entry is ever touched. */
export const CONNECT_FAILURE_KEY = 'plugin:hoai:bgos'
export const CONNECT_FAILURE_KEEP_MS = 15 * 60_000

/** @typedef {{ atMs: number, untilMs: number, fresh: boolean }} ConnectFailure */

/** The file's text and object, and HOAI's failure in it; null for no file, no entry, or JSON that does not read. */
function connectFailureIn(text, now) {
  let all
  try {
    all = JSON.parse(String(text ?? ''))
  } catch {
    return null
  }
  if (!all || typeof all !== 'object' || Array.isArray(all) || !Object.hasOwn(all, CONNECT_FAILURE_KEY)) return null
  const stamp = all[CONNECT_FAILURE_KEY]?.timestamp
  // 1e999 reads as Infinity, which a session leaves the plugin out for, for good: read as now, like any time ahead.
  if (typeof stamp !== 'number' || Number.isNaN(stamp) || stamp === Number.NEGATIVE_INFINITY) return null
  // A time later than now, up to one no clock can show, is read as now: the note then ends 15 minutes on,
  // and every time here stays one a Date can hold.
  const atMs = Math.min(stamp, now)
  const untilMs = atMs + CONNECT_FAILURE_KEEP_MS
  return { all, failure: { atMs, untilMs, fresh: now < untilMs } }
}

/**
 * The failed connect of the HOAI plugin that Claude Code remembers, or null. `fresh`: it still
 * keeps every session on the computer from starting the plugin. Reads only.
 * @param {{ configDir: string, now: number, fs?: Pick<PreseedFs, 'readFile'> }} params
 * @returns {ConnectFailure | null}
 */
export function readConnectFailure({ configDir, now, fs = defaultPreseedFs() }) {
  return connectFailureIn(fs.readFile(joinDir(configDir, CONNECT_FAILURE_FILE_NAME)), now)?.failure ?? null
}

function readsAsJson(text) {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/**
 * For whoever waits until such a failure is over: the one that stands now, or null once it ran out or is gone.
 * `last` is what the look before this one answered: a file that cannot be read for a moment, or is half written,
 * changes nothing. On Windows two processes wait for the same failure with a restart marker on disk, the
 * launcher that holds the marker (bin/hoai-core.mjs) and the daemon that takes over one left unanswered
 * (lib/marker-takeover.mjs). Both ask this, so neither acts while the other waits.
 * @param {ConnectFailure | null} last
 * @param {{ configDir: string, now: number, fs?: { readFile: (path: string) => string | null, exists?: (path: string) => boolean } }} params
 * @returns {ConnectFailure | null}
 */
export function connectFailureStanding(last, { configDir, now, fs = defaultPreseedFs() }) {
  const path = joinDir(configDir, CONNECT_FAILURE_FILE_NAME)
  const text = fs.readFile(path)
  const unread = text === null ? fs.exists?.(path) === true : !readsAsJson(text)
  const failure = unread ? last : (connectFailureIn(text, now)?.failure ?? null)
  return failure !== null && now < failure.untilMs ? failure : null
}

/** Where the next character that is not white space is, from `i`. */
function skipSpace(text, i) {
  while (i < text.length && /\s/.test(text[i])) i++
  return i
}

/** One past the end of the JSON value that starts at `i`, or -1. Only strings and nesting are followed: a parse checks what is cut. */
function valueEnd(text, i) {
  let depth = 0
  for (let j = i; j < text.length; j++) {
    const c = text[j]
    if (c === '"') {
      for (j++; j < text.length && text[j] !== '"'; j++) if (text[j] === '\\') j++
      if (j >= text.length) return -1
      if (depth === 0) return j + 1
    } else if (c === '{' || c === '[') depth++
    else if (c === '}' || c === ']') {
      if (depth === 0) return j
      if (--depth === 0) return j + 1
    } else if (depth === 0 && (c === ',' || /\s/.test(c))) return j
  }
  return -1
}

/**
 * The file's own text with HOAI's entry cut out and every other byte as it was: another server's entry keeps
 * its spacing and its way of writing numbers. The cut is kept only when what is left reads as exactly the other
 * entries; otherwise they are written out afresh.
 */
function withoutOwnEntry(text, rest) {
  const fresh = JSON.stringify(rest)
  const name = JSON.stringify(CONNECT_FAILURE_KEY)
  const at = text.indexOf(name)
  const colon = at < 0 ? -1 : skipSpace(text, at + name.length)
  if (at < 0 || text[colon] !== ':') return fresh
  const end = valueEnd(text, skipSpace(text, colon + 1))
  if (end < 0) return fresh
  const after = skipSpace(text, end)
  let before = at - 1
  while (before >= 0 && /\s/.test(text[before])) before--
  // With the comma after it, or else the one before it: the rest stays a list.
  const cut =
    text[after] === ','
      ? text.slice(0, at) + text.slice(skipSpace(text, after + 1))
      : text[before] === ','
        ? text.slice(0, before) + text.slice(end)
        : text.slice(0, at) + text.slice(end)
  try {
    return JSON.stringify(JSON.parse(cut)) === fresh ? cut : fresh
  } catch {
    return fresh
  }
}

function pauseSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Takes a FRESH failure of the HOAI plugin out of that file, so the next start tries the plugin.
 * Every other entry stays as it was written, a file that does not read as JSON is left alone, and the file is replaced
 * by a rename: Claude Code reads the old one or the new one, never half of one. What another session
 * wrote since the read is read again, never written over. A file another program holds for a moment (a
 * scanner on Windows) is tried again for under half a second, and one that cannot be read any more is
 * not taken for clear. Never throws.
 *   none     nothing holds the plugin back
 *   cleared  the entry is gone
 *   blocked  it could not be taken away: a start before `untilMs` would come up deaf
 * @param {{ configDir: string, now: number, fs?: Record<string, any>, pause?: (ms: number) => void, tempSuffix?: () => string }} params
 * @returns {{ state: 'none' } | { state: 'cleared', atMs: number, untilMs: number } | { state: 'blocked', atMs: number, untilMs: number, why: string }}
 */
export function clearConnectFailure({ configDir, now, fs = defaultPreseedFs(), pause = pauseSync, tempSuffix = () => randomBytes(6).toString('hex') }) {
  const path = joinDir(configDir, CONNECT_FAILURE_FILE_NAME)
  /** @type {ConnectFailure | null} */
  let first = null
  let why = 'written again'
  const unreadable = (text) => first !== null && text === null && fs.exists?.(path) === true
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) pause(150)
    const text = fs.readFile(path)
    if (unreadable(text)) continue
    const found = connectFailureIn(text, now)
    if (!found?.failure.fresh) return first ? { state: 'cleared', atMs: first.atMs, untilMs: first.untilMs } : { state: 'none' }
    first ??= found.failure
    const { [CONNECT_FAILURE_KEY]: _ours, ...rest } = found.all
    // A new name every time, and a file made new or not at all: nothing put at that path beforehand is written through.
    const temp = `${path}.${process.pid}.${tempSuffix()}.tmp`
    let wrote = false
    try {
      fs.writeFile(temp, withoutOwnEntry(text, rest), { mode: 0o600, exclusive: true })
      wrote = true
      if (fs.readFile(path) !== text) continue
      fs.rename(temp, path)
      wrote = false
    } catch (err) {
      why = String(err?.code ?? err?.message ?? err)
    } finally {
      // Only the file this made, and only while it is still there: never what was at that path before.
      if (wrote) {
        try {
          ;(fs.remove ?? fs.rm)?.(temp)
        } catch {
          // Gone already.
        }
      }
    }
  }
  const text = fs.readFile(path)
  const left = unreadable(text) ? first : connectFailureIn(text, now)?.failure
  if (!left?.fresh) return first ? { state: 'cleared', atMs: first.atMs, untilMs: first.untilMs } : { state: 'none' }
  return { state: 'blocked', atMs: left.atMs, untilMs: left.untilMs, why }
}

/**
 * Was a claude started while that failure stood? Then it never tried the plugin: such a start says
 * nothing about the plugin, and counts against no restart limit. The start whose own connect failed
 * began before the entry, so it is not one of these.
 * @param {{ startedAtMs: number | null | undefined, failure: ConnectFailure | null }} input
 */
export function launchSkippedConnect({ startedAtMs, failure }) {
  return failure !== null && typeof startedAtMs === 'number' && startedAtMs >= failure.atMs && startedAtMs < failure.untilMs
}

// -- Which chat a running claude is in ---------------------------------------------------------

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** One folder whatever its spelling: Windows minds neither the case nor the slash. */
function folderKey(path) {
  const text = String(path ?? '').replace(/[\\/]+$/, '')
  return /^(?:[A-Za-z]:|\\\\)/.test(text) ? text.replace(/\\/g, '/').toLowerCase() : text
}

/**
 * What Claude Code says of the chat the claude with this number is in, or null: none, or left by a claude from before
 * `startedAt` that had the same number.
 * @param {{ pid: number, startedAt: number, sessionsDir: string, readFile: (path: string) => string | null }} input
 * @returns {{ sessionId: string, cwd?: string, startedAt: number } | null}
 */
export function namedSession({ pid, startedAt, sessionsDir, readFile }) {
  let one = null
  try {
    one = JSON.parse(readFile(joinDir(sessionsDir, `${pid}.json`)) ?? 'null')
  } catch {
    one = null
  }
  return SESSION_ID.test(String(one?.sessionId)) && typeof one.startedAt === 'number' && one.startedAt >= startedAt ? one : null
}

/**
 * When the session of an agent whose channel is dead was last written to, as times: is somebody typing in it?
 *
 * The pin alone does not answer that: `/clear` and `/resume` move a session to another transcript, only the
 * agent's daemon moves the pin after it, and a deaf session has none. Claude Code itself says which session each
 * claude at a terminal runs, in `<config>/sessions/<pid>.json` ({ sessionId, cwd, startedAt }), and rewrites the
 * id in place at once (measured: /clear with 2.1.353 and 2.1.355, /resume with 2.1.355). A `claude -p` run beside
 * it is not named there, and holds nothing.
 *
 * `/cd`, and `/resume` of a chat another worktree has, move the session to another folder: its chat goes on in that
 * folder's store, and the file names that folder (measured with 2.1.358, /cd also with 2.1.353). So a chat that is not
 * under its own folder is looked for under the others (`projectsDir`). Only a copy of the pinned chat that another claude
 * names is that one's: hoai starts an agent again in its own folder, and its owner may go on over there with the chat
 * `/cd` took along. That can be told only where the agent's own claude is known (`pids`).
 *
 * Which of them is the agent's: `pids`, its own claudes, whatever folder they are in; a file older than those is one a
 * claude before them left under the same number. The Helper reads them from the process table, the launcher
 * (bin/hoai-core.mjs) knows which one it started (lib/deaf-relaunch.mjs launchedClaudePids). Without them it is the
 * first in the agent's folder to start after the launch began.
 *
 * A Claude Code that names none is older: then every transcript of the folder counts. Another claude in the same
 * folder also holds the restart then, which is the safe error.
 * @param {{ cwd: string | null | undefined, pinnedId: string | null, startedAt: number, pids?: number[] | null, sessionsDir: string, transcriptsDir: string,
 *   projectsDir: string, transcriptPath: (sessionId: string, folder: string | null | undefined) => string, listDir: (dir: string) => string[],
 *   readFile: (path: string) => string | null, mtimeMs: (path: string) => number | null }} input
 * @returns {Array<number | null>}
 */
export function sessionActivityMs({ cwd, pinnedId, startedAt, pids = null, sessionsDir, transcriptsDir, projectsDir, transcriptPath, listDir, readFile, mtimeMs }) {
  const names = (dir) => {
    try {
      return listDir(dir) ?? []
    } catch {
      return []
    }
  }
  // `<pid>.json`; whatever else lies there gives a number that has no such file.
  const open = names(sessionsDir).map((name) => Number.parseInt(name, 10))
  const named = []
  for (const pid of pids ?? open) {
    const one = namedSession({ pid, startedAt, sessionsDir, readFile })
    if (!one) continue
    const here = folderKey(one.cwd) === folderKey(cwd)
    if (pids || here) named.push({ ...one, folder: here ? cwd : one.cwd })
  }
  named.sort((a, b) => a.startedAt - b.startedAt)
  const own = pids ? named : named.slice(0, 1)
  const running = own.length > 0 ? own : names(transcriptsDir).filter((name) => name.endsWith('.jsonl')).map((name) => ({ sessionId: name.slice(0, -'.jsonl'.length), folder: cwd }))
  const chats = new Map([...(pinnedId ? [{ sessionId: pinnedId, folder: cwd }] : []), ...running].map((one) => [transcriptPath(one.sessionId, one.folder), one.sessionId]))
  const pinned = pids && own.length > 0 ? open.map((pid) => namedSession({ pid, startedAt: 0, sessionsDir, readFile })).filter((one) => one?.sessionId === pinnedId) : []
  const theirs = new Set(pinned.map((one) => folderKey(transcriptPath(one.sessionId, one.cwd))))
  const elsewhere = (sessionId) => {
    const copies = names(projectsDir).map((dir) => joinDir(joinDir(projectsDir, dir), `${sessionId}.jsonl`))
    const found = copies.filter((path) => !theirs.has(folderKey(path))).map((path) => mtimeMs(path)).filter((ms) => ms !== null)
    return found.length > 0 ? Math.max(...found) : null
  }
  return [...chats].map(([path, sessionId]) => mtimeMs(path) ?? elsewhere(sessionId))
}
