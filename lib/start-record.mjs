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
 *   4. After the start, `done` only when the new process has recorded the same folder and the account
 *      it is MEANT to run as now (afterStartDifferences): its launcher's own account as recorded, what
 *      it read of the saved logins as recorded, and for its claude the login or the provider the
 *      owner's choice names at this moment. Never the login that happened to run before: the owner
 *      choosing another one and pressing Restart is the commonest reason to press it (RESTARTFIX6).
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

/**
 * What decides WHICH account of a cloud provider a claude runs as, ONCE THAT PROVIDER'S SWITCH IS ON
 * (RESTARTFIX6): another AWS profile, another Google project or another Foundry resource is another
 * customer's account, with the switch itself unchanged. Each switch with the settings that are its
 * own. Compared the way the keys are, by name and hash, and handed on by the same rule: only one the
 * Helper itself holds.
 *
 * With its switch off a setting picks no account at all (RESTARTFIX7, the review's finding 1). People
 * set AWS_REGION, AWS_PROFILE or GOOGLE_CLOUD_PROJECT in their shell for other tools; round 6 compared
 * all of them for every agent, and so an agent on a normal Claude account, started from such a shell,
 * could not be started by a Helper that runs in the background without them.
 */
export const PROVIDER_SWITCH_SETTINGS = Object.freeze({
  CLAUDE_CODE_USE_BEDROCK: Object.freeze([
    'ANTHROPIC_BEDROCK_BASE_URL',
    'AWS_ACCESS_KEY_ID', 'AWS_BEARER_TOKEN_BEDROCK', 'AWS_CONFIG_FILE', 'AWS_DEFAULT_REGION', 'AWS_PROFILE', 'AWS_REGION', 'AWS_ROLE_ARN',
    'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_WEB_IDENTITY_TOKEN_FILE',
    'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
  ]),
  CLAUDE_CODE_USE_VERTEX: Object.freeze([
    'ANTHROPIC_VERTEX_BASE_URL', 'ANTHROPIC_VERTEX_PROJECT_ID',
    'CLAUDE_CODE_SKIP_VERTEX_AUTH', 'CLOUD_ML_REGION', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT',
  ]),
  CLAUDE_CODE_USE_FOUNDRY: Object.freeze([
    'ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_BASE_URL', 'ANTHROPIC_FOUNDRY_RESOURCE',
    'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET', 'AZURE_TENANT_ID',
    'CLAUDE_CODE_SKIP_FOUNDRY_AUTH',
  ]),
})

/** Every setting of PROVIDER_SWITCH_SETTINGS, whichever switch it belongs to. */
export const PROVIDER_SETTING_NAMES = Object.freeze(Object.values(PROVIDER_SWITCH_SETTINGS).flat().sort())

/** The switch each provider setting belongs to. */
const SWITCH_OF = new Map(Object.entries(PROVIDER_SWITCH_SETTINGS).flatMap(([flag, names]) => names.map((name) => [name, flag])))

/**
 * The values that plainly mean "not on" for one of these switches. Anything else that is set counts as
 * on HERE, which is the careful way round, whatever a Claude Code of some version takes for on: a
 * setting compared once too often refuses a Restart and ends nothing, and one not compared could start
 * the agent as another customer.
 */
const SWITCH_OFF_VALUES = new Set(['', '0', 'false', 'no', 'off'])

/**
 * How much of an environment an identity covers: 1 is the keys alone (RESTARTFIX5), 3 the settings of
 * every provider whose switch is on as well. 2 was round 6's, which noted every provider setting
 * whatever the switches said: a record of that kind is read as a 3, less the settings whose switch it
 * does not have on (identityOf).
 */
const IDENTITY_COVERS = 3
const KEY_NAMES_1 = new Set(ACCOUNT_KEY_NAMES)

/**
 * What a launcher reads of this computer's saved logins off its own environment (bin/hoai-core.mjs
 * readSelection, lib/helper-account-launch.mjs selectedLogin): whether they are switched off for it,
 * and the pairing file it is pointed at. A start from a record sets both from the record, and never
 * hands the Helper's own on (RESTARTFIX7, the review's finding 2): round 6 recorded them and started
 * the agent with whatever the Helper happened to have, so an agent started with the saved logins off
 * came back on this computer's default login, and one started by a Helper that has them off for
 * itself lost the login chosen for it. Both times the Restart said done.
 */
export const LOGINS_OFF_ENV = 'HOAI_HELPER_ACCOUNTS'
export const PAIRING_PATH_ENV = 'BGOS_CREDENTIALS_PATH'

/**
 * A launcher that runs its claude on a provider the owner chose (lib/claude-code-brain.mjs, 0.92.32)
 * hands that claude this mark, the loopback address of a bridge inside the launcher itself, and a
 * random token for it. Address and token are new with every launcher: they are nobody's account, so
 * they are never part of one (RESTARTFIX6: with them in, a provider agent that came back was always
 * "not as it was started"). What IS compared is the provider, as the fingerprint the launcher keeps.
 */
export const PROVIDER_BRIDGE_ENV = 'HOAI_PROVIDER_BRIDGE'
const BRIDGE_TOKEN_PREFIX = 'hoai-local-'
const BRIDGE_NAMES = new Set(['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'])
/** The launcher's record of what its last start ran on: a fingerprint, no key and no address. */
export const BRAIN_APPLIED_FILE_NAME = 'brain-applied.json'
/** A bridge whose provider the launcher could not name. */
const PROVIDER_UNNAMED = 'provider:unnamed'
const PROVIDER_RE = /^provider:[0-9a-z]{1,64}$/

/** What belongs to one session or one supervisor, and is never handed on to the next start. */
export const SESSION_ENV_NAMES = Object.freeze([
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_PROJECT_DIR', 'CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA',
  'HOAI_SUPERVISED', 'HOAI_SUPERVISED_ASSISTANT_ID', 'HOAI_HELPER_ACCOUNT_RESTART', 'BGOS_TMUX_SESSION', 'BGOS_TMUX_SOCKET',
  'TMUX', 'TMUX_PANE', 'PWD', 'OLDPWD', 'SHLVL', '_',
])

/**
 * The Helper's own, which would tell a launcher it starts something that is not this agent's: which
 * agent it is (a launcher believes that before it counts the agents paired here), and a bridge.
 */
const NEVER_HANDED_ON = Object.freeze(['BGOS_ASSISTANT_ID', PROVIDER_BRIDGE_ENV])

/**
 * The model names a launcher's bridge sets beside its address and token (lib/claude-code-brain.mjs
 * MODEL_KEYS, pinned by test/restart-provider-brain.test.ts). A Helper that itself runs inside a
 * provider agent's session holds them, and they are that agent's provider's, not this agent's: handed
 * on without the bridge they would start an account agent asking its own account for a model it does
 * not have. Without a bridge in the Helper's environment they are the person's own choice, and stay.
 */
export const BRIDGE_MODEL_NAMES = Object.freeze([
  'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL',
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
 * Does this environment hold a launcher's own bridge to a provider? The mark, or the token alone (a
 * host can filter the mark out, and older launchers set only the token): the rule of
 * lib/claude-code-brain.mjs hasProviderBridge, kept the same by test/hoai-start-record.test.ts.
 * @param {Record<string, string | undefined> | null | undefined} env
 */
export function hasProviderBridge(env) {
  return envValue(env, PROVIDER_BRIDGE_ENV) === '1' || envValue(env, 'ANTHROPIC_AUTH_TOKEN')?.startsWith(BRIDGE_TOKEN_PREFIX) === true
}

/**
 * The provider a launcher's own record says its last start ran on (BRAIN_APPLIED_FILE_NAME), as its
 * fingerprint: null for the person's Claude account (and for a launcher that keeps no such record),
 * undefined when the file is there and cannot be read as either.
 * @param {string | null | undefined} raw
 * @returns {string | null | undefined}
 */
export function providerOfBrainRecord(raw) {
  if (raw == null) return null
  try {
    const p = JSON.parse(raw)
    const fingerprint = typeof p?.fingerprint === 'string' ? p.fingerprint.trim() : ''
    if (fingerprint === 'account' && (p.source === undefined || p.source === 'account')) return null
    return p?.source === 'provider' && PROVIDER_RE.test(fingerprint) ? fingerprint : undefined
  } catch {
    return undefined
  }
}

/** Is this provider switch on in an environment? Set, and not to one of the values that mean off. */
export function providerSwitchOn(env, flag) {
  const value = envValue(env, flag)
  return typeof value === 'string' && !SWITCH_OFF_VALUES.has(value.trim().toLowerCase())
}

/**
 * The account an environment runs claude as: its Claude folder, and the name and hash of every login
 * setting in it, and of every setting of a provider whose switch is on there (PROVIDER_SWITCH_SETTINGS).
 * A switch that is set to off is no setting at all: it is the same account as without it. The hash
 * covers the name too, so one value under two names is two keys.
 * A launcher's own bridge is left out (PROVIDER_BRIDGE_ENV says why), and what stands for it is
 * `provider`: the fingerprint of the provider behind it, which only the launcher knows and passes in
 * for the environment it hands its claude. Null without a bridge, and for a launcher's own account.
 * @param {Record<string, string | undefined> | null | undefined} env
 * @param {{ provider?: string | null }} [opts] `provider` only for the environment of a claude
 * @returns {{ configDir: string | null, keys: Array<{ name: string, hash: string }>, provider: string | null, covers: number }}
 */
export function accountIdentityOf(env, { provider } = {}) {
  const bridge = hasProviderBridge(env)
  const keys = []
  for (const name of [...ACCOUNT_KEY_NAMES, ...PROVIDER_SETTING_NAMES]) {
    if (bridge && BRIDGE_NAMES.has(name)) continue
    // A provider's switch counts when it is on, and its settings only then.
    const flag = Object.hasOwn(PROVIDER_SWITCH_SETTINGS, name) ? name : SWITCH_OF.get(name)
    if (flag && !providerSwitchOn(env, flag)) continue
    const value = envValue(env, name)
    if (value) keys.push({ name, hash: sha256(`${name}\n${value}`) })
  }
  const named = typeof provider === 'string' && PROVIDER_RE.test(provider.trim()) ? provider.trim() : PROVIDER_UNNAMED
  return { configDir: text(envValue(env, 'CLAUDE_CONFIG_DIR')), keys, provider: bridge && provider !== undefined ? named : null, covers: IDENTITY_COVERS }
}

const folderName = (dir) => dir ?? 'the default one'
const sameFolder = (a, b, platform) => {
  const norm = (dir) => (dir === null ? null : platform === 'win32' ? dir.replace(/[\\/]+$/, '').toLowerCase() : dir.replace(/\/+$/, '') || '/')
  return norm(a ?? null) === norm(b ?? null)
}

/** The keys two identities can be compared on: one written by RESTARTFIX5 knows nothing of the provider settings. */
function comparableKeys(a, b) {
  const narrow = (a.covers ?? 1) < IDENTITY_COVERS || (b.covers ?? 1) < IDENTITY_COVERS
  const keep = (identity) => (narrow ? identity.keys.filter((k) => KEY_NAMES_1.has(k.name)) : identity.keys)
  return [keep(a), keep(b)]
}

function keyDifferences(wasKeys, isKeys) {
  const out = []
  const now = new Map(isKeys.map((k) => [k.name, k.hash]))
  const before = new Set(wasKeys.map((k) => k.name))
  for (const key of wasKeys) {
    if (!now.has(key.name)) out.push(`${key.name} is missing`)
    else if (now.get(key.name) !== key.hash) out.push(`${key.name} is another one`)
  }
  for (const key of isKeys) if (!before.has(key.name)) out.push(`${key.name} was not there before`)
  return out
}

function providerDifference(was, is) {
  if ((was ?? null) === (is ?? null)) return null
  if (!is) return 'it does not run on its provider any more'
  return was ? 'its provider is another one' : 'it runs on a provider, which it did not before'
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
  out.push(...keyDifferences(...comparableKeys(was, is)))
  const provider = providerDifference(was.provider, is.provider)
  if (provider) out.push(provider)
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
  // A record RESTARTFIX5 wrote has neither: it covers the keys alone, and knows of no provider.
  if (value.provider != null && !(typeof value.provider === 'string' && PROVIDER_RE.test(value.provider))) return null
  const configDir = value.configDir === null ? null : text(value.configDir)
  // One of RESTARTFIX6 (covers 2) noted every cloud setting whatever the switches said: read by this
  // round's rule, so the agent it could not restart for an AWS_REGION in its shell is restarted now,
  // and one on Bedrock is still never started as another customer.
  if (value.covers === 2) return { configDir, keys: underItsSwitch(keys), provider: value.provider ?? null, covers: IDENTITY_COVERS }
  return { configDir, keys, provider: value.provider ?? null, covers: value.covers === IDENTITY_COVERS ? IDENTITY_COVERS : 1 }
}

/**
 * The keys of an identity that noted every provider setting (RESTARTFIX6), as this round would have
 * noted them: a setting only where the switch of its provider is among them and on. No value is kept,
 * so a switch that was set to off is told by its hash.
 */
function underItsSwitch(keys) {
  const offHash = (flag) => new Set([...SWITCH_OFF_VALUES].flatMap((v) => [v, v.toUpperCase(), `${v.charAt(0).toUpperCase()}${v.slice(1)}`]).map((v) => sha256(`${flag}\n${v}`)))
  const on = new Set(keys.filter((key) => Object.hasOwn(PROVIDER_SWITCH_SETTINGS, key.name) && !offHash(key.name).has(key.hash)).map((key) => key.name))
  return keys.filter((key) => {
    const flag = Object.hasOwn(PROVIDER_SWITCH_SETTINGS, key.name) ? key.name : SWITCH_OF.get(key.name)
    return !flag || on.has(flag)
  })
}

/** A `boot` stamp of the Linux boot clock, {id, uptimeMs}, or null (lib/agent-inventory.mjs parseBootStamp). */
function bootOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { id, uptimeMs } = value
  if (typeof id !== 'string' || !id || id.length > 64) return null
  return typeof uptimeMs === 'number' && Number.isFinite(uptimeMs) && uptimeMs >= 0 ? { id, uptimeMs } : null
}

/**
 * What the saved logins of this computer need to know of a launcher, to say which login its next start
 * takes (lib/helper-account-launch.mjs nextAccountConfigDir): whether they are switched off for it, and
 * the pairing file it was pointed at. Null from a launcher that did not say.
 */
function loginsOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.off !== 'boolean') return null
  return { off: value.off, pairingPath: text(value.pairingPath) }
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
 * check (--force). `serviceFiles`: the fingerprint of the service that started it, when one did, as
 * its files read when the LAUNCHER started (read again at a later start of its claude, a service file
 * rewritten in between would pass for the one that made this start).
 * RESTARTFIX6 adds: `boot` (the Linux boot clock at the writing, which setting the time does not
 * move), `provider` (the fingerprint of the provider its claude runs on, for a launcher with a bridge)
 * and `logins` (loginsOf). Round 6 also noted the version of the node (`nodeVersion`) and never read
 * it: a node that stands in for a recorded one is held to the oldest the plugin runs on
 * (lib/agent-restart.mjs nodeThatRuns), not to the one that ran, so RESTARTFIX7 notes it no more.
 */
export function buildStartRecord(input) {
  const startedBy = STARTED_BY.has(input?.startedBy) ? input.startedBy : 'person'
  const sessionEnv = input?.sessionEnv ?? input?.ownEnv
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
    boot: bootOf(input?.boot),
    logins: loginsOf(input?.logins),
    own: accountIdentityOf(input?.ownEnv),
    session: accountIdentityOf(sessionEnv, { provider: input?.provider ?? null }),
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
    boot: bootOf(p.boot),
    logins: loginsOf(p.logins),
    // A launcher's own account never has a provider: that is its claude's.
    own: { ...own, provider: /** @type {string | null} */ (null) },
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
 *   daemonAlive: boolean, listed: boolean, recipe: { startedAt?: string | null, pid?: number | null } | null,
 *   clock?: { nowMs: number, boot: { id: string, uptimeMs: number } | null } | null }} p
 * `launcher` is the live process its supervisor.json names (lib/launcher-takeover.mjs readLauncher).
 * `clock` is this computer's clock now, with its Linux boot clock when it has one. A record is a time
 * of day, and what it is held to are the starts the process list reports, which Linux works out from
 * the time of day NOW. So after the clock was set (a board with no clock battery comes up in the past,
 * and its time is set minutes later) every start reads later than the record written before, and each
 * Restart was refused as "started before the Helper could record how". With a boot stamp on both sides
 * the record is placed on the clock of now by how long ago the boot clock says it was written; a
 * record of another boot describes nothing that runs.
 * @returns {string | null}
 */
export function startRecordGate({ record, launcher, claudes, daemonAlive, listed, recipe, clock = null }) {
  if (!record) return NO_START_RECORD
  const wall = Date.parse(record.writtenAt)
  const sameClock = Boolean(record.boot && clock?.boot && typeof clock.nowMs === 'number')
  const otherBoot = sameClock && record.boot.id !== clock.boot.id
  const at = sameClock && !otherBoot ? clock.nowMs - (clock.boot.uptimeMs - record.boot.uptimeMs) : wall
  if (launcher) {
    if (launcher.pid !== record.pid || otherBoot) return NO_START_RECORD
    if (!launcher.proven || typeof launcher.startedAtMs !== 'number') return UNSURE_LAUNCHER
    return at < launcher.startedAtMs - START_SLACK_MS ? NO_START_RECORD : null
  }
  // Two notes written by launchers, each at its own time of day: compared as written.
  const recipeAt = Date.parse(String(recipe?.startedAt ?? ''))
  if (Number.isFinite(recipeAt) && recipeAt > wall + START_SLACK_MS) return NO_START_RECORD
  if (claudes.length === 0 && !daemonAlive) return null
  if (!listed) return LIST_UNREADABLE
  if (claudes.length === 0) return UNSURE_SESSION
  if (otherBoot) return NO_START_RECORD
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
 *   its PATH            the one it was started with, so it finds what it found before;
 *   its saved logins    switched off when the record says they were, and pointed at the pairing file
 *                       the record names. Never the Helper's own switch or pairing file (LOGINS_OFF_ENV
 *                       says what that cost). A record that says nothing of them (RESTARTFIX5) sets
 *                       neither.
 * A setting of a provider goes by the rule of the keys when the record has that provider's switch on
 * (PROVIDER_SWITCH_SETTINGS). Of a provider that is not switched on it picks no account, and stays the
 * Helper's like any other setting. Nothing of the Helper's own that names an agent or a bridge is
 * handed on (NEVER_HANDED_ON).
 * A key only ever travels in here: never on a command line, in a file or in a log.
 * @param {{ record: NonNullable<ReturnType<typeof parseStartRecord>>, env?: Record<string, string | undefined> }} p
 * @returns {Record<string, string>}
 */
export function startEnvFromRecord({ record, env = {} }) {
  // A record that knows nothing of the provider settings (RESTARTFIX5) is started as it was then: with the Helper's.
  const recorded = new Set(record.own.keys.map((key) => key.name))
  const wide = (record.own.covers ?? 1) >= IDENTITY_COVERS
  const settings = wide ? Object.entries(PROVIDER_SWITCH_SETTINGS).flatMap(([flag, names]) => (recorded.has(flag) ? names : [])) : []
  const bridged = hasProviderBridge(env ?? {}) ? BRIDGE_MODEL_NAMES : []
  const drop = new Set([...ACCOUNT_KEY_NAMES, ...settings, ...SESSION_ENV_NAMES, ...NEVER_HANDED_ON, ...bridged, 'CLAUDE_CONFIG_DIR', STARTED_FROM_RECORD_ENV, LOGINS_OFF_ENV, PAIRING_PATH_ENV])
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
  if (record.logins?.off) next[LOGINS_OFF_ENV] = 'false'
  if (record.logins?.pairingPath) next[PAIRING_PATH_ENV] = record.logins.pairingPath
  next[STARTED_FROM_RECORD_ENV] = '1'
  return next
}

/**
 * How the claude of the start `after` records differs from the one it is meant to be, in words.
 *   provider   the one the owner's choice names now (`meant.provider`), which the Helper asked of the
 *              server the way a launcher does (lib/agent-restart.mjs chosenBrainNow). Round 6 took it
 *              from the launcher's own note of its last start, the same note the launcher's record is
 *              written from: a file compared with itself, which could never differ (RESTARTFIX7, the
 *              review's point 5). Where the server did not say, the provider it ran on before, from
 *              the record it was restarted from. A claude on a provider has no Claude login, so none
 *              is compared for it: the provider is its whole account.
 *   login      the Claude folder the owner's choice gives its next start (`meant.configDir`, from
 *              lib/helper-account-launch.mjs nextAccountConfigDir: the one source of truth for which
 *              login is current, the account switch's own). NOT the folder it ran in before.
 *   keys       its launcher's own and no other: all of them where nothing replaced the login, and
 *              never one its launcher did not have.
 * A side of `meant` that is undefined could not be told. Then, and for a launcher that did not say what
 * the saved logins need (`logins`: one older than RESTARTFIX6), what it had before passes as well.
 */
function sessionFindings({ before, after, meant, platform }) {
  const is = after.session
  const provider = meant.provider !== undefined ? meant.provider : before.session.provider
  if ((is.provider ?? null) !== (provider ?? null)) {
    const words = !is.provider
      ? 'its claude does not run on the provider chosen for it'
      : provider ? 'its claude runs on another provider than the one chosen for it' : 'its claude runs on a provider, and none is chosen for it'
    return [{ what: 'provider', words, names: [] }]
  }
  if (is.provider) return []
  const out = []
  const chosen = meant.configDir !== undefined
  const folders = chosen && after.logins ? [meant.configDir] : [before.session.configDir, ...(chosen ? [meant.configDir] : [])]
  // Where nobody can say what is chosen, a claude that follows its launcher to another account is one
  // difference, the launcher's, and that one is told already.
  const follows = !(chosen && after.logins) && sameFolder(is.configDir, after.own.configDir, platform) && !sameFolder(before.own.configDir, after.own.configDir, platform)
  if (!follows && !folders.some((dir) => sameFolder(is.configDir, dir, platform))) {
    out.push({ what: 'login', words: `its claude runs in the Claude folder ${folderName(is.configDir)}, not ${folderName(folders.at(-1))}${chosen ? ', the login chosen for it' : ''}`, names: [] })
  }
  const [ownKeys, keys] = comparableKeys(after.own, is)
  const own = new Map(ownKeys.map((k) => [k.name, k.hash]))
  const replaced = !sameFolder(is.configDir, after.own.configDir, platform)
  const differs = replaced ? keys.filter((k) => own.get(k.name) !== k.hash).map((k) => `${k.name} is not its launcher's`) : keyDifferences(ownKeys, keys)
  if (differs.length > 0) out.push({ what: 'keys', words: `its claude runs with: ${differs.join('; ')}`, names: settingNamesIn(differs) })
  return out
}

/**
 * How what the launcher that came back read of the saved logins differs from what the record it was
 * restarted from says (RESTARTFIX7, the review's finding 2): the switch, and the pairing file. These
 * two decide which login its claude takes, now and at every later start, so a launcher that came back
 * without them is another start than the one recorded, whatever login its claude happens to be on.
 * Compared only where both sides say (a launcher of RESTARTFIX5 says nothing of them).
 */
function loginsFindings(was, is, platform) {
  if (!was || !is) return []
  const out = []
  if (was.off !== is.off) {
    out.push({ what: 'logins', words: is.off ? 'the saved logins are switched off for it, which they were not before' : 'the saved logins are not switched off for it any more', names: [LOGINS_OFF_ENV] })
  }
  if (!sameFolder(was.pairingPath, is.pairingPath, platform)) {
    const words = !is.pairingPath ? 'it is not pointed at its own pairing file any more' : was.pairingPath ? 'it is pointed at another pairing file than before' : 'it is pointed at a pairing file, which it was not before'
    out.push({ what: 'logins', words, names: [PAIRING_PATH_ENV] })
  }
  return out
}

/** The settings a list of differences names (each starts with the name of one, or names none). */
export function settingNamesIn(differences) {
  return [...new Set((differences ?? []).map((line) => /^([A-Z][A-Z0-9_]*) /.exec(String(line))?.[1]).filter(Boolean))]
}

/**
 * Rule 4. How the agent that came back differs from what it is meant to run as. Empty only when a start
 * made since `sinceMs` recorded the same folder, the same account for its launcher as the record it was
 * restarted from, and for its claude the login or provider it is meant to use NOW (sessionFindings). No
 * record since then is a difference too: an agent that says nothing of how it runs has not shown how it
 * runs. Each difference in words, with what it is about (`what`) and the settings it names, which is
 * all the owner's note carries (lib/restart-notice.mjs).
 * @param {{ before: NonNullable<ReturnType<typeof parseStartRecord>>, after: ReturnType<typeof parseStartRecord>,
 *   sinceMs: number, platform?: string, meant?: { configDir?: string | null, provider?: string | null } }} p
 * @returns {Array<{ what: 'no_report' | 'folder' | 'account' | 'logins' | 'provider' | 'login' | 'keys', words: string, names: string[] }>}
 */
export function afterStartFindings({ before, after, sinceMs, platform = process.platform, meant = {} }) {
  if (!after || !(Date.parse(after.writtenAt) >= sinceMs)) return [{ what: 'no_report', words: 'it did not report how it was started', names: [] }]
  const out = []
  if (!sameFolder(before.cwd, after.cwd, platform)) out.push({ what: 'folder', words: `its folder is ${after.cwd}, not ${before.cwd}`, names: [] })
  for (const words of accountDifferences(before.own, after.own, { platform })) out.push({ what: 'account', words, names: settingNamesIn([words]) })
  out.push(...loginsFindings(before.logins, after.logins, platform))
  out.push(...sessionFindings({ before, after, meant, platform }))
  return out
}

/** afterStartFindings in words alone. */
export function afterStartDifferences(p) {
  return afterStartFindings(p).map((finding) => finding.words)
}
