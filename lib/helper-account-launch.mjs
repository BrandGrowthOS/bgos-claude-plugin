import { randomUUID } from 'node:crypto'
import {
  accessSync,
  constants,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { claudeConfigDir, readInstalledHoaiPlugins } from '../bin/bgos-install-method.mjs'
import { claudeConfigFilePath, preseedClaudeTrust, readSeedFiles } from './claude-preseed.mjs'
import { accountsRoot, profileDirectory, readAccountRegistry } from './helper-accounts.mjs'

function json(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** Only the identity of the local pairing is used. Never return its credential. */
export function localPairing(path) {
  const entry = json(path)
  if (!entry || typeof entry.userId !== 'string' || !Number.isSafeInteger(entry.pairingId)) return null
  return {
    userId: entry.userId,
    pairingId: entry.pairingId,
    assistantId: Number(entry.assistantId),
    backendUrl: entry.backendUrl,
  }
}

const PROFILE_ENV_KEYS = new Set([
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
])

/** Of those, the ones that ARE the login. */
const OWN_SIGN_IN_KEYS = new Set([
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
])

/** The login and provider settings a launch carried, kept so a return to that login restores them. */
export function profileEnvOf(env) {
  const kept = {}
  for (const key of Object.keys(env)) {
    if (PROFILE_ENV_KEYS.has(key.toUpperCase()) && typeof env[key] === 'string') kept[key] = env[key]
  }
  return kept
}

/** Put the launch login back: drop any login setting a saved account added, restore the launch's own. */
export function restoreProfileEnv(env, launchEnv) {
  for (const key of Object.keys(env)) {
    if (PROFILE_ENV_KEYS.has(key.toUpperCase())) delete env[key]
  }
  for (const [key, value] of Object.entries(launchEnv)) {
    if (PROFILE_ENV_KEYS.has(key.toUpperCase()) && typeof value === 'string') env[key] = value
  }
}

const denied = () => refused('login', 'the Claude login it is meant to use is not on this computer')

/**
 * A start that is refused because of the login it takes: that login is gone, or something that has to go
 * with it cannot be carried. The code stays the launcher's own. `part` says what it is about (a token:
 * lib/restart-notice.mjs has the owner's words for each) and `words` names the file and what is wrong
 * with it, never what it holds.
 *   login                the login itself is not on this computer;
 *   login_settings       the settings.json of the login the owner set up, whose rules every start carries;
 *   login_instructions   the CLAUDE.md beside it;
 *   login_files          a file or folder of the login the start takes: one it cannot read or write;
 *   login_conversation   the agent's conversation, which is linked into the saved login.
 */
const refused = (part, words, code = 'account_profile_unavailable') => {
  throw Object.assign(new Error(code), { part, words })
}
const NOT_PLAIN = 'is a link or a folder, not a plain file'

/** Asked before anything is written into a folder, by a start and by its check alike, so that a folder
 *  nobody may write in is a refusal that names it. One that is still to be made: the one it is made in. */
function mustWrite(folder) {
  let dir = folder
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir)
  try {
    accessSync(dir, constants.W_OK | constants.X_OK)
  } catch {
    refused('login_files', `${dir} cannot be written`)
  }
}

/** The settings that limit what an agent may do. Agents run with --dangerously-skip-permissions,
 *  so these are the only checks left: a saved login must never run without them. */
const GUARDRAIL_KEYS = ['permissions', 'hooks', 'sandbox', 'disableAllHooks']
const MAX_INSTRUCTIONS_BYTES = 1024 * 1024

/** Mirror the source login's guardrail settings and its global CLAUDE.md into a saved login, at
 *  every start, so a rule the owner adds or removes takes effect there too. Source settings that
 *  cannot be read stop the start: an agent never runs without the owner's guardrails.
 *  `dry`: refuses exactly as it would, and writes nothing (checkAccountStart). */
export function carryGuardrails(source, profile, dry = false) {
  if (resolve(source) === resolve(profile)) return
  const settingsPath = join(source, 'settings.json')
  let settings = {}
  const entry = lstatSync(settingsPath, { throwIfNoEntry: false })
  if (entry) {
    if (!entry.isFile()) refused('login_settings', `${settingsPath} ${NOT_PLAIN}`)
    try {
      settings = JSON.parse(readFileSync(settingsPath, 'utf8'))
    } catch {
      refused('login_settings', `${settingsPath} cannot be read as settings`)
    }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) refused('login_settings', `${settingsPath} cannot be read as settings`)
  }
  writeProfileJson(profile, join(profile, 'settings.json'), (doc) => {
    const next = { ...doc }
    for (const key of GUARDRAIL_KEYS) {
      if (Object.hasOwn(settings, key)) next[key] = settings[key]
      else delete next[key]
    }
    return next
  }, dry)
  const instructions = join(source, 'CLAUDE.md')
  const target = join(profile, 'CLAUDE.md')
  const found = lstatSync(instructions, { throwIfNoEntry: false })
  const present = lstatSync(target, { throwIfNoEntry: false })
  if (present && !present.isFile()) refused('login_files', `${target} ${NOT_PLAIN}`)
  if (!found) {
    if (present) mustWrite(profile)
    if (present && !dry) unlinkSync(target)
    return
  }
  if (!found.isFile()) refused('login_instructions', `${instructions} ${NOT_PLAIN}`)
  if (found.size > MAX_INSTRUCTIONS_BYTES) refused('login_instructions', `${instructions} is larger than 1 MB`)
  let text
  try {
    text = readFileSync(instructions)
  } catch {
    refused('login_instructions', `${instructions} cannot be read`)
  }
  if (present && bytesOf(target)?.equals(text)) return
  mustWrite(profile)
  if (dry) return
  const temp = join(profile, randomUUID() + '.tmp')
  writeFileSync(temp, text, { mode: 0o600, flag: 'wx' })
  renameSync(temp, target)
}

/** What the copy in the saved login holds, or null when it may not be read: it is then made again. */
function bytesOf(path) {
  try {
    return readFileSync(path)
  } catch {
    return null
  }
}

export function isolateProfileEnv(env, configDir) {
  for (const key of Object.keys(env)) {
    if (PROFILE_ENV_KEYS.has(key.toUpperCase())) delete env[key]
  }
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir
}

export function isManagedProfile(home, dir) {
  return Boolean(dir && resolve(dir).startsWith(resolve(accountsRoot(home)) + sep))
}

export function isLocalProfile(dir) {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false
  return ['.credentials.json', '.claude.json', 'settings.json', 'settings.local.json'].every((name) => {
    const entry = lstatSync(join(dir, name), { throwIfNoEntry: false })
    return !entry || entry.isFile()
  })
}

/** The folder `path` goes into, made where it is missing. With `dry` nothing is made. Returns the
 *  deepest folder of them that is there. */
function ensurePrivateParent(base, path, dry = false) {
  let parent = base
  if (!lstatSync(base).isDirectory()) throw new Error('account_profile_unavailable')
  for (const part of relative(base, dirname(path)).split(sep).filter(Boolean)) {
    if (part === '..') throw new Error('account_profile_unavailable')
    const next = join(parent, part)
    if (!existsSync(next)) {
      mustWrite(parent)
      // A folder a start would make: nothing can stand in the way below it.
      if (dry) return parent
      mkdirSync(next, { mode: 0o700 })
    }
    parent = next
    if (!lstatSync(parent).isDirectory()) refused('login_files', `${parent} is not a folder`)
  }
  return parent
}

function writeProfileJson(base, path, change, dry = false) {
  const folder = ensurePrivateParent(base, path, dry)
  let before = {}
  if (existsSync(path)) {
    if (!lstatSync(path).isFile()) refused('login_files', `${path} ${NOT_PLAIN}`)
    try {
      before = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      refused('login_files', `${path} cannot be read`)
    }
  }
  const next = change(before)
  if (JSON.stringify(next) === JSON.stringify(before)) return
  mustWrite(folder)
  if (dry) return
  const temp = join(dirname(path), randomUUID() + '.tmp')
  writeFileSync(temp, JSON.stringify(next, null, 2), { mode: 0o600, flag: 'wx' })
  renameSync(temp, path)
}

// Reuse the machine's existing tap only when its owner selected that command.
// Other status lines can run arbitrary programs and stay in their own profile.
function inheritUsageTap(home, profile) {
  const script = '.claude/scripts/capkeeper-usage-tap.sh'
  const installed = join(home, script)
  try {
    if (!lstatSync(installed, { throwIfNoEntry: false })?.isFile()) return
    const source = json(join(home, '.claude', 'settings.json'))?.statusLine
    if (source?.type !== 'command' || typeof source.command !== 'string') return
    const path = source.command.trim().replace(/^(?:\/bin\/)?bash\s+/, '')
    if (![`~/${script}`, `$HOME/${script}`, `"$HOME/${script}"`, installed, `"${installed}"`, `'${installed}'`].includes(path)) return
    writeProfileJson(profile, join(profile, 'settings.json'), (doc) =>
      Object.hasOwn(doc, 'statusLine') ? doc : {
        ...doc, statusLine: { type: 'command', command: `bash "$HOME/${script}"` },
      })
  } catch {
    // Telemetry is optional. A profile whose settings cannot be read still launches.
  }
}

// A new login has no plugin inventory. For an already-installed HOAI
// marketplace launcher register exactly its existing code and marketplace
// name. The target keeps its own settings and all its login material.
function carryMarketplace(from, to, scriptDir, dry = false) {
  if (!scriptDir) return
  const root = resolve(scriptDir, '..')
  const entry = readInstalledHoaiPlugins({ configDir: from }).find((p) => resolve(p.installPath) === root)
  if (!entry) return
  const record = { scope: 'user', version: entry.version, installPath: entry.installPath }
  writeProfileJson(to, join(to, 'plugins', 'installed_plugins.json'), (doc) => ({
    ...doc,
    version: 2,
    plugins: { ...doc.plugins, [entry.id]: [record] },
  }), dry)
  writeProfileJson(to, join(to, 'settings.json'), (doc) => ({
    ...doc,
    enabledPlugins: { ...doc.enabledPlugins, [entry.id]: true },
  }), dry)
}

const knownNumber = (value) => typeof value === 'bigint' && value > 0n

export function fileIdentityFromStat({ dev, ino }) {
  return knownNumber(dev) && knownNumber(ino) ? `${dev}:${ino}` : null
}

/** "dev:ino" from a bigint stat, or null when either number is unknown. Never throws. */
function fileIdentOf(path, follow) {
  try {
    const stat = follow ? statSync(path, { bigint: true }) : lstatSync(path, { bigint: true })
    return fileIdentityFromStat(stat)
  } catch {
    return null
  }
}

/** Two "dev:ino" identities name the same file only when both are known and equal. */
export function sameKnownFile(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a === b
}

/** Are these two (bigint stats) on two disks? Only when both disk numbers are known: an unknown one says nothing. */
export function onOtherDisks({ dev: a }, { dev: b }) {
  return knownNumber(a) && knownNumber(b) && a !== b
}

function continueTranscript(source, destination, base, required, dry = false) {
  if (!existsSync(source)) {
    if (required) throw new Error('account_session_unavailable')
    return
  }
  if (!lstatSync(source).isFile()) throw new Error('account_session_unavailable')
  const parent = ensurePrivateParent(base, destination, dry)
  if (existsSync(destination)) {
    // The same file only when both file numbers are known and equal: an unknown number (0 on
    // some drives) or a large id a plain number would round is never taken as the conversation.
    const old = fileIdentOf(source, true),
      next = fileIdentOf(destination, false)
    if (!lstatSync(destination).isFile() || !sameKnownFile(old, next)) throw new Error('account_session_conflict')
    return
  }
  mustWrite(parent)
  if (dry) {
    // The link below cannot reach another disk.
    if (onOtherDisks(statSync(source, { bigint: true }), statSync(parent, { bigint: true }))) throw new Error('account_session_unavailable')
    return
  }
  // Link only this conversation. The old profile and the new profile continue
  // to see the same append-only transcript, including after a rollback.
  linkSync(source, destination)
}

/** Verify and link this one session before requesting a stop, then check the
 * same paths again after exit in the supervisor. This also checks that the
 * file systems actually support the required hard link. `dry`: checks, and links nothing. */
export function prepareHelperTranscript({ home, cwd, sessionId, from, to, sessionTranscriptPath, required, dry = false }) {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(sessionId) || !cwd) throw new Error('account_session_invalid')
  const oldDir = from || join(home, '.claude')
  const newDir = to || join(home, '.claude')
  const source = sessionTranscriptPath(home, cwd, sessionId, from)
  const destination = sessionTranscriptPath(home, cwd, sessionId, to)
  if (existsSync(source) && !realpathSync(source).startsWith(realpathSync(oldDir) + sep))
    throw new Error('account_session_invalid')
  continueTranscript(source, destination, newDir, required, dry)
}

const unmanagedDir = (home, dir) => (dir && !isManagedProfile(home, dir) ? dir : null)

/** Which login the next start of this agent takes: its registry target and choice, or null when no
 *  saved login is assigned and it runs on the one in `env` (the launch's own, already put back).
 *  Reads only. A different OS home, HOAI owner or pairing never inherits this computer's default. */
function selectedLogin({ home, env, assistantId, launchEnv }) {
  const unassigned = () => (isManagedProfile(home, env.CLAUDE_CONFIG_DIR) ? denied() : null)
  if (!/^\d+$/.test(String(assistantId))) return unassigned()
  let registry
  try {
    registry = readAccountRegistry(home)
  } catch {
    // A registry that cannot be read names no agent: only an agent already
    // running in a saved login stops (unassigned throws for it). Finding F3.
    return unassigned()
  }
  if (!registry) return unassigned()
  const agentHome = join(home, '.bgos-agent')
  const watcher = json(join(agentHome, 'watcher', 'credentials.json'))
  if (watcher?.machineId !== registry.machineId || Number(watcher?.pairingId) !== registry.pairingId) return unassigned()
  // Review #4: a registry another backend issued never chooses a login (pairing numbers are per database).
  if (typeof watcher?.backendUrl !== 'string' || (registry.backendUrl ?? null) !== watcher.backendUrl) return unassigned()
  const ownPath = join(agentHome, `credentials-${assistantId}.json`)
  const owner = localPairing(env.BGOS_CREDENTIALS_PATH || (existsSync(ownPath) ? ownPath : join(agentHome, 'credentials.json')))
  if (
    !owner ||
    typeof owner.backendUrl !== 'string' || !owner.backendUrl ||
    owner.backendUrl !== watcher.backendUrl ||
    owner.assistantId !== Number(assistantId) ||
    registry.ownerUserId !== owner.userId
  )
    return unassigned()
  const target = registry.targets[String(assistantId)]
  const override = target?.pairingId === owner.pairingId && Object.hasOwn(target, 'choice')
  const choice = override ? target.choice : registry.targets.computer?.choice
  if (choice === undefined) return unassigned()
  // The computer default is a preference: when its saved login is gone, agents start
  // on their own login. The owner's choice for THIS agent is never silently replaced.
  const missing = () => (override ? denied() : unassigned())
  if (choice !== null && !registry.accounts.some((a) => a.id === choice)) return missing()
  const launchDir = launchEnv ? launchEnv.CLAUDE_CONFIG_DIR || null : null
  const configDir = choice
    ? profileDirectory(home, choice)
    : target?.originalDir || unmanagedDir(home, launchDir)
  if (configDir && !isLocalProfile(configDir)) return choice ? missing() : denied()
  return { owner, target, override, choice, configDir, launchDir }
}

/** The config folder the next start of this agent runs on (null: the default one), without changing
 *  anything. Throws when that start would refuse its login (ACCTLOOP2: the launcher asks before it
 *  gives up a conversation that only this login refuses). */
export function nextAccountConfigDir({ home, env, assistantId, launchEnv }) {
  const next = { ...env }
  restoreProfileEnv(next, launchEnv)
  const selected = selectedLogin({ home, env: next, assistantId, launchEnv })
  return (selected ? selected.configDir : next.CLAUDE_CONFIG_DIR) || null
}

/** Does this environment carry its own sign in, so that the account in .claude.json is not the login? */
export function carriesOwnSignIn(env) {
  return Object.keys(env).some((key) => OWN_SIGN_IN_KEYS.has(key.toUpperCase()) && String(env[key] ?? '').trim() !== '')
}

/** Where Claude Code keeps a conversation (mirror of bin/hoai-core.mjs sessionTranscriptPath, which the
 *  Helper's bundle does not carry). */
export function accountTranscriptPath(home, cwd, sessionId, configDir) {
  return join(configDir || join(home, '.claude'), 'projects', String(cwd ?? '').replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`)
}

/** How often a file that cannot be read is read, and how long to wait in between. */
const READS = 5
const READ_AGAIN_MS = 50

/**
 * A claude that runs on a login rewrites its .claude.json all the time, so one read of it may meet half a
 * file. Read again before that is taken for a damaged one: it would refuse a Restart for nothing, or stop
 * a launcher whose old session has already been ended. Synchronous, as the launcher's start is.
 */
function readPatiently(run) {
  for (let read = 1; ; read += 1) {
    try {
      return run()
    } catch (err) {
      if (!err?.unreadable || read >= READS) throw err
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, READ_AGAIN_MS)
    }
  }
}

const sameFolder = (a, b) => (a && b ? resolve(a) === resolve(b) : !a && !b)

/**
 * The last step of a start that moves to another Claude folder than it ran in (`dir`, null for the
 * computer's own): the agent's folder is marked as trusted there, so that a claude nobody sees does not
 * stop at a question (lib/claude-preseed.mjs). A .claude.json or settings.json that cannot be read there
 * is left as it is and refuses the start: claude itself would start on it as a login that knows nothing.
 * `carried`: the settings.json there was written by the steps before this one, or with `dry` would have
 * been, so the check does not judge it as it is now. `dry`: refuses exactly as it would, writes nothing.
 */
function trustFolder({ dir, carried, home, cwd, dry = false }) {
  const env = dir ? { CLAUDE_CONFIG_DIR: dir } : {}
  const configDir = claudeConfigDir({ env, home })
  mustWrite(dirname(claudeConfigFilePath({ env, home })))
  mustWrite(configDir)
  try {
    readPatiently(() => (dry ? readSeedFiles({ configDir, env, home, settings: !carried }) : preseedClaudeTrust({ configDir, cwd, env, home })))
  } catch (err) {
    refused('login_files', err?.unreadable ? `${err.unreadable} cannot be read` : `${configDir} cannot be written (${err?.code ?? err?.message ?? err})`)
  }
}

/** Everything that goes with the login `selected` gives this start. Any part of it can refuse the start. */
function carryToLogin(selected, { home, cwd, sessionId, from, sessionTranscriptPath, scriptDir, dry = false }) {
  const { target, choice, configDir, launchDir } = selected
  const oldDir = from || join(home, '.claude'),
    newDir = configDir || join(home, '.claude')
  if (choice) {
    // The saved login runs with the guardrails of the login the owner set up (finding F1).
    const source = unmanagedDir(home, launchDir) || unmanagedDir(home, target?.originalDir) || unmanagedDir(home, from) || join(home, '.claude')
    carryGuardrails(source, newDir, dry)
  }
  if (choice && resolve(oldDir) !== resolve(newDir)) carryMarketplace(oldDir, newDir, scriptDir, dry)
  if (choice && !dry) inheritUsageTap(home, newDir)
  if (sessionId && resolve(oldDir) !== resolve(newDir)) {
    try {
      prepareHelperTranscript({ home, cwd, sessionId, from, to: configDir, sessionTranscriptPath, required: Boolean(target?.transition), dry })
    } catch (err) {
      throw Object.assign(err, { part: 'login_conversation', words: 'its conversation cannot be carried over' })
    }
  }
}

/**
 * Can the next start of this agent use the login it takes? Throws as that start would
 * (applyHelperAccount), and changes nothing: the same steps, with nothing written. For whoever is about
 * to end what runs so that this start can follow (the Helper's Restart; RESTARTFIX8, the review's
 * finding 2). This is the ONE place that says it: that the login is there, that the owner's rules and the
 * conversation can be carried to it, and that its .claude.json can be read. A launcher asks nothing more
 * of a login than applyHelperAccount does (RESTARTFIX9: it read that last file on its own afterwards, so
 * an agent was ended for a start that then stopped; test/helper-account-check.test.ts runs the launcher).
 * `previousConfigDir`: the folder its claude ran in last, as the launcher's own note has it. The start
 * may be made by that launcher, which moves from there, or by a new one, which moves from its own
 * folder: what either of them would refuse is a refusal here.
 */
export function checkAccountStart({ home, cwd, env, assistantId, sessionId = null, sessionTranscriptPath = accountTranscriptPath, previousConfigDir = undefined, scriptDir = '', launchEnv }) {
  const next = { ...env }
  const from = previousConfigDir === undefined ? next.CLAUDE_CONFIG_DIR || null : previousConfigDir
  restoreProfileEnv(next, launchEnv)
  const selected = selectedLogin({ home, env: next, assistantId, launchEnv })
  if (selected) carryToLogin(selected, { home, cwd, sessionId, from, sessionTranscriptPath, scriptDir, dry: true })
  const dir = selected ? selected.configDir : next.CLAUDE_CONFIG_DIR
  if (![from, next.CLAUDE_CONFIG_DIR].every((ranIn) => sameFolder(ranIn, dir))) trustFolder({ dir, carried: Boolean(selected?.choice), home, cwd, dry: true })
}

/** Called in the launcher after the previous child has stopped. */
export function applyHelperAccount({
  home,
  cwd,
  env,
  assistantId,
  sessionId,
  sessionTranscriptPath,
  previousConfigDir = undefined,
  scriptDir = '',
  launchEnv = undefined,
  now = Date.now,
}) {
  delete env.HOAI_HELPER_ACCOUNT_RESTART
  const ranIn = env.CLAUDE_CONFIG_DIR
  // The folder the previous child ran with, read before the launch login is put back.
  const from = previousConfigDir === undefined ? ranIn || null : previousConfigDir
  // Every decision starts from the login this supervisor was launched with. A saved
  // login applied earlier must never leak into a later start that is not assigned one,
  // and a return to the launch login gets its provider settings back (finding F2).
  if (launchEnv) restoreProfileEnv(env, launchEnv)
  const selected = selectedLogin({ home, env, assistantId, launchEnv })
  if (selected) carryToLogin(selected, { home, cwd, sessionId, from, sessionTranscriptPath, scriptDir })
  const dir = selected ? selected.configDir : env.CLAUDE_CONFIG_DIR
  if (!sameFolder(ranIn, dir)) trustFolder({ dir, carried: Boolean(selected?.choice), home, cwd })
  if (!selected) return false
  const { owner, target, override, choice, configDir } = selected
  if (choice) isolateProfileEnv(env, configDir)
  else if (configDir) env.CLAUDE_CONFIG_DIR = configDir
  else delete env.CLAUDE_CONFIG_DIR
  if (override && choice && target.transition?.desired === choice && !target.transition.rollback &&
      target.transition.pin === sessionId) {
    // The previous child has exited. Only the child starting on this saved profile
    // can report a turn for this move, including one begun before its daemon is ready.
    env.HOAI_HELPER_ACCOUNT_RESTART = JSON.stringify({
      assistantId: owner.assistantId, rpcId: target.rpcId, switchedAt: target.switchedAt,
      accountId: choice, sessionId, launchedAt: now(),
    })
  }
  return target?.transition ? 'switching' : true
}
