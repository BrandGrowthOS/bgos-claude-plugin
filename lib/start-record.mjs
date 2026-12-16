/**
 * start-record: how an agent was started, written by the agent itself (RESTARTFIX5).
 *
 * The Helper's Restart used to work out, from outside, how an agent had been started: its shell's start
 * files, the text `ps` prints, what launchctl says of a job, the lines of a run.sh. Each of those is a
 * guess, and four rounds of fixes each met a new way for the guess to be wrong (another account, a key
 * read wrong, a service of another account, a saved login losing its key). So the rule is turned round:
 *
 *   1. The agent RECORDS its own start, from inside its own process (bin/hoai-core.mjs, at every start
 *      of its claude): the exact argv, the folder, the node it runs on and the claude it starts, and the
 *      account it runs as. One file per agent, ~/.bgos-agent/<id>/start-record.json, for its owner only.
 *   2. Restart uses ONLY that record (lib/watcher-core.mjs runOwnerRestartJob). No record, or one older
 *      than the agent that runs now: it says so and does nothing (startRecordGate).
 *   3. Before anything is ended the record is proven to work now (lib/agent-restart.mjs
 *      proveStartRecord), the account by COMPARING the one the start will have with the one recorded.
 *   4. After the start, `done` only when the new process has recorded the same folder and account
 *      (afterStartDifferences).
 *
 * An account here is ids and paths only: its Claude folder, and for every login or provider setting
 * its NAME and a one way hash of its value. Never a value. The hash is what lets the Helper hand a key
 * on at all: it holds no key of the agent's, so it can only pass one of its own whose hash is the
 * record's, which is then the same key. One it does not hold is a difference, and the agent is left as
 * it is.
 *
 * Plain JavaScript, node >= 18 builtins only, import-safe: the launcher imports it, and so does the
 * watcher's bundle.
 */

import { createHash } from 'node:crypto'

export const START_RECORD_FILE_NAME = 'start-record.json'
export const START_RECORD_SCHEMA_VERSION = 1

/** Set by the Helper on the start it makes from a record, so the launcher records who started it. */
export const STARTED_FROM_RECORD_ENV = 'HOAI_STARTED_FROM_RECORD'

/** What the owner reads when there is no record of how the running agent was started. */
export const NO_START_RECORD = 'This agent started before the Helper could record how; restart it once by hand'

const UNSURE_LAUNCHER = 'the Helper could not be sure which program is its launcher, so it did nothing'
const UNSURE_SESSION = 'the Helper could not be sure that what runs now is what its record started, so it did nothing'
const LIST_UNREADABLE = "the list of this computer's processes could not be read, so the Helper did nothing"

/**
 * The login and provider settings that decide which account a claude runs as, besides its folder
 * (CLAUDE_CONFIG_DIR, which is recorded as a path). The union of lib/claude-account-id.mjs
 * LOGIN_ENV_KEYS and lib/helper-account-launch.mjs PROFILE_ENV_KEYS (test/start-record.test.ts).
 */
export const ACCOUNT_KEY_NAMES = Object.freeze([
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_IDENTITY_TOKEN',
  'CLAUDE_CODE_GATEWAY_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_VERTEX',
])

/** What belongs to one session or one supervisor, and is never handed on to the next start. */
export const SESSION_ENV_NAMES = Object.freeze([
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_PROJECT_DIR', 'CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA',
  'HOAI_SUPERVISED', 'HOAI_SUPERVISED_ASSISTANT_ID', 'HOAI_HELPER_ACCOUNT_RESTART', 'BGOS_TMUX_SESSION', 'BGOS_TMUX_SOCKET',
  'TMUX', 'TMUX_PANE', 'PWD', 'OLDPWD', 'SHLVL', '_',
])

/** ps and the Windows process list give a start to the second; a stamp may be that much off. */
const START_SLACK_MS = 2_000

const STARTED_BY = new Set(['person', 'service', 'helper'])
const HASH_RE = /^[0-9a-f]{64}$/
const NAME_RE = /^[A-Z][A-Z0-9_]*$/

const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null)
const sha256 = (value) => createHash('sha256').update(value).digest('hex')

/** The value of `name` in an environment, whatever its case there (Windows spells PATH `Path`). */
function envValue(env, name) {
  for (const [key, value] of Object.entries(env ?? {})) {
    if (key.toUpperCase() === name && typeof value === 'string') return value
  }
  return undefined
}

/**
 * The account an environment runs claude as: its Claude folder, and the name and hash of every login
 * or provider setting in it. The hash covers the name too, so one value under two names is two keys.
 * @param {Record<string, string | undefined> | null | undefined} env
 * @returns {{ configDir: string | null, keys: Array<{ name: string, hash: string }> }}
 */
export function accountIdentityOf(env) {
  const keys = []
  for (const name of ACCOUNT_KEY_NAMES) {
    const value = envValue(env, name)
    if (value) keys.push({ name, hash: sha256(`${name}\n${value}`) })
  }
  return { configDir: text(envValue(env, 'CLAUDE_CONFIG_DIR')), keys }
}

const folderName = (dir) => dir ?? 'the default one'
const sameFolder = (a, b, platform) => {
  const norm = (dir) => (dir === null ? null : platform === 'win32' ? dir.replace(/[\\/]+$/, '').toLowerCase() : dir.replace(/\/+$/, '') || '/')
  return norm(a ?? null) === norm(b ?? null)
}

/**
 * How the account `is` differs from the one that `was`, in words: folders and names, never a value.
 * Empty when they are the same account.
 * @param {ReturnType<typeof accountIdentityOf>} was
 * @param {ReturnType<typeof accountIdentityOf>} is
 * @param {{ platform?: string }} [opts]
 * @returns {string[]}
 */
export function accountDifferences(was, is, { platform = process.platform } = {}) {
  const out = []
  if (!sameFolder(was.configDir, is.configDir, platform)) out.push(`its Claude folder is ${folderName(is.configDir)}, not ${folderName(was.configDir)}`)
  const now = new Map(is.keys.map((k) => [k.name, k.hash]))
  const before = new Set(was.keys.map((k) => k.name))
  for (const key of was.keys) {
    if (!now.has(key.name)) out.push(`${key.name} is missing`)
    else if (now.get(key.name) !== key.hash) out.push(`${key.name} is another one`)
  }
  for (const key of is.keys) if (!before.has(key.name)) out.push(`${key.name} was not there before`)
  return out
}

/** Who started this launcher: the Helper marks its own start, a service its own (HOAI_SUPERVISED). */
export function startedByOf(env) {
  if (String(env?.[STARTED_FROM_RECORD_ENV] ?? '') === '1') return 'helper'
  return String(env?.HOAI_SUPERVISED ?? '') === '1' ? 'service' : 'person'
}

/**
 * The files among `paths` that can be read, each with a hash of what it holds. A service is the one
 * that started an agent only while the files it starts from still read the same.
 * @param {readonly string[]} paths
 * @param {(path: string) => string | null} readFile
 * @returns {Array<{ path: string, hash: string }>}
 */
export function fingerprintFiles(paths, readFile) {
  const out = []
  for (const path of paths ?? []) {
    let body = null
    try {
      body = readFile(path)
    } catch {
      body = null
    }
    if (typeof body === 'string') out.push({ path, hash: sha256(body) })
  }
  return out
}

const pidOf = (value) => (typeof value === 'number' && Number.isInteger(value) && value > 1 ? value : null)
const strings = (value) => Array.isArray(value) && value.every((v) => typeof v === 'string')

function identityOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (value.configDir !== null && text(value.configDir) === null) return null
  if (!Array.isArray(value.keys)) return null
  const keys = []
  for (const key of value.keys) {
    if (!key || typeof key.name !== 'string' || !NAME_RE.test(key.name) || typeof key.hash !== 'string' || !HASH_RE.test(key.hash)) return null
    keys.push({ name: key.name, hash: key.hash })
  }
  return { configDir: value.configDir === null ? null : text(value.configDir), keys }
}

function serviceOf(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.files)) return null
  const files = []
  for (const file of value.files) {
    if (!file || typeof file.path !== 'string' || !file.path || typeof file.hash !== 'string' || !HASH_RE.test(file.hash)) return null
    files.push({ path: file.path, hash: file.hash })
  }
  return { files }
}

/**
 * The record of one start, from what the launcher knows of itself. `ownEnv` is the environment the
 * launcher was started with, `sessionEnv` the one its claude gets (a saved login replaces the account
 * there): only their account identity is kept. `again` is what follows the launcher file when it is
 * started again: its own arguments without the ones that pick a session (--new, --resume) or skip a
 * check (--force). `serviceFiles`: the fingerprint of the service that started it, when one did.
 */
export function buildStartRecord(input) {
  const startedBy = STARTED_BY.has(input?.startedBy) ? input.startedBy : 'person'
  return {
    schemaVersion: START_RECORD_SCHEMA_VERSION,
    assistantId: String(input?.assistantId ?? '').trim(),
    pid: pidOf(input?.pid),
    childPid: pidOf(input?.childPid),
    writtenAt: text(input?.writtenAt),
    argv: strings(input?.argv) ? [...input.argv] : [],
    again: strings(input?.again) ? [...input.again] : [],
    cwd: String(input?.cwd ?? ''),
    node: text(input?.node),
    claude: text(input?.claude),
    path: typeof input?.path === 'string' && input.path ? input.path : null,
    home: text(input?.home),
    supervised: input?.supervised === true,
    startedBy,
    service: startedBy === 'service' && Array.isArray(input?.serviceFiles) ? serviceOf({ files: input.serviceFiles }) : null,
    own: accountIdentityOf(input?.ownEnv),
    session: accountIdentityOf(input?.sessionEnv ?? input?.ownEnv),
  }
}

/**
 * A record file's body, or null for anything that is not a whole record of this agent: a record that
 * cannot be read is no record, and Restart does nothing on it.
 * @param {string | null | undefined} raw
 * @param {string | number} [assistantId] the agent it has to be of
 */
export function parseStartRecord(raw, assistantId) {
  if (typeof raw !== 'string' || !raw) return null
  let p
  try {
    p = JSON.parse(raw)
  } catch {
    return null
  }
  if (!p || typeof p !== 'object' || Array.isArray(p) || p.schemaVersion !== START_RECORD_SCHEMA_VERSION) return null
  if (typeof p.assistantId !== 'string' || !/^\d+$/.test(p.assistantId)) return null
  if (assistantId !== undefined && p.assistantId !== String(assistantId)) return null
  const own = identityOf(p.own)
  const session = identityOf(p.session)
  if (!own || !session || pidOf(p.pid) === null) return null
  if (typeof p.writtenAt !== 'string' || !Number.isFinite(Date.parse(p.writtenAt))) return null
  if (!strings(p.argv) || !strings(p.again) || typeof p.cwd !== 'string' || !p.cwd || text(p.node) === null) return null
  if (!STARTED_BY.has(p.startedBy)) return null
  return {
    schemaVersion: START_RECORD_SCHEMA_VERSION,
    assistantId: p.assistantId,
    pid: p.pid,
    childPid: pidOf(p.childPid),
    writtenAt: p.writtenAt,
    argv: [...p.argv],
    again: [...p.again],
    cwd: p.cwd,
    node: text(p.node),
    claude: text(p.claude),
    path: typeof p.path === 'string' && p.path ? p.path : null,
    home: text(p.home),
    supervised: p.supervised === true,
    startedBy: p.startedBy,
    service: p.startedBy === 'service' ? serviceOf(p.service) : null,
    own,
    session,
  }
}

/**
 * Rule 2. Is this the record of the agent as it runs now? Null when it is, else what the owner is told,
 * and then nothing is done. Unknown never counts as yes.
 *   its launcher runs   the record is that launcher's: the same process, proven, started before the
 *                       record was written (a number handed out again started after it);
 *   only its claude     the record started that claude: it is the child the launcher noted, or that
 *                       child's (expect, the Windows shim), and no older than the record;
 *   nothing runs        its last record, unless an older hoai, which writes none, started it since
 *                       (its launch record is then the newer one).
 * @param {{ record: ReturnType<typeof parseStartRecord>,
 *   launcher: { pid: number, proven: boolean, startedAtMs: number | null } | null,
 *   claudes: Array<{ pid: number, ppid?: number | null, startedAtMs: number | null }>,
 *   daemonAlive: boolean, listed: boolean, recipe: { startedAt?: string | null, pid?: number | null } | null }} p
 * `launcher` is the live process its supervisor.json names (lib/launcher-takeover.mjs readLauncher).
 * @returns {string | null}
 */
export function startRecordGate({ record, launcher, claudes, daemonAlive, listed, recipe }) {
  if (!record) return NO_START_RECORD
  const at = Date.parse(record.writtenAt)
  if (launcher) {
    if (launcher.pid !== record.pid) return NO_START_RECORD
    if (!launcher.proven || typeof launcher.startedAtMs !== 'number') return UNSURE_LAUNCHER
    return at < launcher.startedAtMs - START_SLACK_MS ? NO_START_RECORD : null
  }
  const recipeAt = Date.parse(String(recipe?.startedAt ?? ''))
  if (Number.isFinite(recipeAt) && recipeAt > at + START_SLACK_MS) return NO_START_RECORD
  if (claudes.length === 0 && !daemonAlive) return null
  if (!listed) return LIST_UNREADABLE
  if (claudes.length === 0) return UNSURE_SESSION
  const child = record.childPid
  const ours = (c) => child !== null && (c.pid === child || c.ppid === child) && typeof c.startedAtMs === 'number' && c.startedAtMs >= at - START_SLACK_MS
  return claudes.every(ours) ? null : NO_START_RECORD
}

/**
 * The environment of the start the Helper makes from a record. The Helper's own, without anything of
 * its own account or of a session, and then of the record:
 *   its Claude folder   the one recorded, and none when it recorded none;
 *   its keys            only one the Helper itself holds under that name with the recorded hash, which
 *                       is then the same key. Any other is left out, and proveStartRecord's compare
 *                       names it: a key never comes from a guess.
 *   its PATH            the one it was started with, so it finds what it found before.
 * A key only ever travels in here: never on a command line, in a file or in a log.
 * @param {{ record: NonNullable<ReturnType<typeof parseStartRecord>>, env?: Record<string, string | undefined> }} p
 * @returns {Record<string, string>}
 */
export function startEnvFromRecord({ record, env = {} }) {
  const drop = new Set([...ACCOUNT_KEY_NAMES, ...SESSION_ENV_NAMES, 'CLAUDE_CONFIG_DIR', STARTED_FROM_RECORD_ENV])
  if (record.path) drop.add('PATH')
  const next = {}
  for (const [key, value] of Object.entries(env ?? {})) {
    if (typeof value === 'string' && !drop.has(key.toUpperCase())) next[key] = value
  }
  if (record.own.configDir) next.CLAUDE_CONFIG_DIR = record.own.configDir
  for (const key of record.own.keys) {
    const held = envValue(env, key.name)
    if (held && sha256(`${key.name}\n${held}`) === key.hash) next[key.name] = held
  }
  if (record.path) next.PATH = record.path
  next[STARTED_FROM_RECORD_ENV] = '1'
  return next
}

/**
 * Rule 4. How the agent that came back differs from the record it was restarted from, in words. Empty
 * only when a start made since `sinceMs` recorded the same folder and the same account, for the
 * launcher and for its claude. No record since then is a difference too: an agent that says nothing
 * of how it runs has not shown that it runs as before.
 * @param {{ before: NonNullable<ReturnType<typeof parseStartRecord>>, after: ReturnType<typeof parseStartRecord>,
 *   sinceMs: number, platform?: string }} p
 * @returns {string[]}
 */
export function afterStartDifferences({ before, after, sinceMs, platform = process.platform }) {
  if (!after || !(Date.parse(after.writtenAt) >= sinceMs)) return ['it did not report how it was started']
  const out = []
  if (!sameFolder(before.cwd, after.cwd, platform)) out.push(`its folder is ${after.cwd}, not ${before.cwd}`)
  const own = accountDifferences(before.own, after.own, { platform })
  out.push(...own)
  const session = accountDifferences(before.session, after.session, { platform })
  if (session.length > 0 && session.join('\n') !== own.join('\n')) out.push(`its claude runs with: ${session.join('; ')}`)
  return out
}
